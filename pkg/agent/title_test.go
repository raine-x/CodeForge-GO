package agent

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"codeforge/config"
	"codeforge/pkg/llm"
	"codeforge/pkg/security"
	"codeforge/pkg/store"
	"codeforge/pkg/tools"
)

type titleMockProvider struct {
	mu       sync.Mutex
	requests []llm.Request
	reply    string
	titleOut string
	titleErr error
	gate     chan struct{} // 非 nil 时阻塞标题请求，便于测试「手动改名优先」
}

func (p *titleMockProvider) Name() string { return "title-mock" }

func (p *titleMockProvider) Stream(ctx context.Context, req llm.Request) (<-chan llm.StreamEvent, error) {
	p.mu.Lock()
	p.requests = append(p.requests, req)
	isTitle := strings.Contains(req.System, "会话标题生成器")
	gate := p.gate
	reply := p.reply
	titleOut := p.titleOut
	titleErr := p.titleErr
	p.mu.Unlock()

	if isTitle && gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if isTitle && titleErr != nil {
		return nil, titleErr
	}

	ch := make(chan llm.StreamEvent, 2)
	if isTitle {
		ch <- llm.StreamEvent{Type: llm.EventTextDelta, Text: titleOut}
	} else {
		ch <- llm.StreamEvent{Type: llm.EventTextDelta, Text: reply}
	}
	ch <- llm.StreamEvent{Type: llm.EventMessageStop}
	close(ch)
	return ch, nil
}

func (p *titleMockProvider) titleCallCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	n := 0
	for _, r := range p.requests {
		if strings.Contains(r.System, "会话标题生成器") {
			n++
		}
	}
	return n
}

func newTitleTestAgent(t *testing.T, p llm.Provider) (*Agent, *History) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("打开测试数据库失败: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	h := NewHistory(st)
	reg := tools.NewRegistry()
	pol := security.NewPolicy(config.SecurityConfig{PermissionMode: "auto"})
	exec := tools.NewExecutor(reg, pol, nil, nil, 5*time.Second, 8192)
	ag := New(config.AgentConfig{MaxSteps: 4}, config.LLMConfig{Model: "mock", MaxTokens: 512}, p, exec, h, t.TempDir())
	ag.SetAutoTitle(true)
	return ag, h
}

func TestSilentAutoTitleFirstTurnOnly(t *testing.T) {
	mp := &titleMockProvider{reply: "你好！有什么我可以帮你的？", titleOut: "「打招呼」"}
	ag, h := newTitleTestAgent(t, mp)

	updated := make(chan string, 2)
	ag.SetTitleUpdatedCallback(func(sid, title string) {
		updated <- sid + ":" + title
	})

	sess, err := h.Create("", "")
	if err != nil {
		t.Fatalf("创建会话失败: %v", err)
	}

	var emitted []Event
	if err := ag.Run(context.Background(), sess.ID, "hi", func(ev Event) {
		emitted = append(emitted, ev)
	}); err != nil {
		t.Fatalf("首轮 Run 失败: %v", err)
	}

	select {
	case got := <-updated:
		want := sess.ID + ":打招呼"
		if got != want {
			t.Fatalf("静默标题回调结果=%q，期望 %q", got, want)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("超时未收到静默标题更新回调")
	}

	if got := sess.TitleSnapshot(); got != "打招呼" {
		t.Fatalf("内存会话标题=%q，期望「打招呼」", got)
	}
	// 验证已持久化到 SQLite，且对话历史未被污染（仅 1 条用户 + 1 条助手）。
	items := h.List("", false)
	if len(items) != 1 || items[0].Title != "打招呼" {
		t.Fatalf("持久化列表标题未更新: %+v", items)
	}
	if _, msgs := sess.SnapshotForRender(); len(msgs) != 2 {
		t.Fatalf("静默请求不应污染会话历史，期望 2 条消息，实际 %d", len(msgs))
	}
	// 验证静默请求未泄露标题文本到主对话流。
	for _, ev := range emitted {
		if strings.Contains(ev.Text, "打招呼") {
			t.Fatalf("静默标题不应出现在主对话事件流中: %+v", ev)
		}
	}

	// 第二轮不应再次触发静默命名。
	if err := ag.Run(context.Background(), sess.ID, "今天天气怎么样", func(Event) {}); err != nil {
		t.Fatalf("第二轮 Run 失败: %v", err)
	}
	time.Sleep(150 * time.Millisecond)
	if calls := mp.titleCallCount(); calls != 1 {
		t.Fatalf("第二轮不应再请求静默命名，实际调用次数=%d", calls)
	}
}

func TestSilentAutoTitleDoesNotOverwriteManualRename(t *testing.T) {
	gate := make(chan struct{})
	mp := &titleMockProvider{reply: "收到", titleOut: "打招呼", gate: gate}
	ag, h := newTitleTestAgent(t, mp)

	sess, err := h.Create("", "")
	if err != nil {
		t.Fatalf("创建会话失败: %v", err)
	}
	if err := ag.Run(context.Background(), sess.ID, "hi", func(Event) {}); err != nil {
		t.Fatalf("首轮 Run 失败: %v", err)
	}
	// 模拟用户在后台静默命名完成前手动重命名了会话。
	if err := h.Rename(sess.ID, "我的自定义标题"); err != nil {
		t.Fatalf("手动重命名失败: %v", err)
	}
	close(gate)
	time.Sleep(150 * time.Millisecond)

	if got := sess.TitleSnapshot(); got != "我的自定义标题" {
		t.Fatalf("静默命名覆盖了用户手动标题：实际 %q", got)
	}
}

func TestSanitizeGeneratedTitle(t *testing.T) {
	cases := map[string]string{
		"打招呼":               "打招呼",
		"「打招呼」。\n补充说明":      "打招呼",
		`标题："重构登录接口"！`:      "重构登录接口",
		"Title: `Fix Bug`.": "Fix Bug",
		"   ":               "",
	}
	for in, want := range cases {
		if got := sanitizeGeneratedTitle(in); got != want {
			t.Errorf("sanitizeGeneratedTitle(%q) = %q, want %q", in, got, want)
		}
	}
}
