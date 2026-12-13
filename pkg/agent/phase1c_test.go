package agent

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"codeforge/config"
	"codeforge/pkg/llm"
	"codeforge/pkg/security"
	"codeforge/pkg/store"
	"codeforge/pkg/tools"
)

type slowReadTool struct {
	name      string
	delay     time.Duration
	active    *atomic.Int32
	maxActive *atomic.Int32
}

func (s *slowReadTool) Name() string        { return s.name }
func (s *slowReadTool) Description() string { return "slow read" }
func (s *slowReadTool) InputSchema() json.RawMessage {
	return json.RawMessage(`{"type":"object"}`)
}
func (s *slowReadTool) Metadata() tools.Metadata {
	return tools.Metadata{SideEffect: tools.SideEffectNone}
}
func (s *slowReadTool) Execute(_ context.Context, args json.RawMessage) (*tools.ToolResult, error) {
	cur := s.active.Add(1)
	for {
		prev := s.maxActive.Load()
		if cur <= prev || s.maxActive.CompareAndSwap(prev, cur) {
			break
		}
	}
	time.Sleep(s.delay)
	s.active.Add(-1)
	return tools.Ok(string(args)), nil
}

type orderWriteTool struct {
	name string
	mu   *sync.Mutex
	log  *[]string
}

func (w *orderWriteTool) Name() string        { return w.name }
func (w *orderWriteTool) Description() string { return "write" }
func (w *orderWriteTool) InputSchema() json.RawMessage {
	return json.RawMessage(`{"type":"object"}`)
}
func (w *orderWriteTool) Metadata() tools.Metadata {
	return tools.Metadata{SideEffect: tools.SideEffectWrite}
}
func (w *orderWriteTool) Execute(_ context.Context, _ json.RawMessage) (*tools.ToolResult, error) {
	w.mu.Lock()
	*w.log = append(*w.log, "write")
	w.mu.Unlock()
	return tools.Ok("written"), nil
}

func TestReadOnlyBatchRunsConcurrentlyAndPreservesOrder(t *testing.T) {
	reg := tools.NewRegistry()
	var active, maxActive atomic.Int32
	reg.Register(&slowReadTool{name: "r1", delay: 80 * time.Millisecond, active: &active, maxActive: &maxActive})
	var mu sync.Mutex
	var log []string
	reg.Register(&orderWriteTool{name: "w1", mu: &mu, log: &log})

	pol := security.NewPolicy(config.SecurityConfig{PermissionMode: security.ModeAuto, AutoApproveReadOnly: true})
	exec := tools.NewExecutor(reg, pol, nil, nil, 0, 0)
	st, err := store.Open(filepath.Join(t.TempDir(), "data.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	hist := NewHistory(st)
	sess, err := hist.Create("", "batch")
	if err != nil {
		t.Fatal(err)
	}
	ag := New(config.AgentConfig{MaxSteps: 5}, config.LLMConfig{}, nil, exec, hist, "")

	calls := []llm.ToolCall{
		{ID: "c1", Name: "r1", Input: json.RawMessage(`{"i":1}`)},
		{ID: "c2", Name: "r1", Input: json.RawMessage(`{"i":2}`)},
		{ID: "c3", Name: "r1", Input: json.RawMessage(`{"i":3}`)},
		{ID: "c4", Name: "w1", Input: json.RawMessage(`{}`)},
		{ID: "c5", Name: "r1", Input: json.RawMessage(`{"i":5}`)},
	}

	start := time.Now()
	if err := ag.executeToolBatch(context.Background(), sess, 1, "m1", calls, false, func(Event) {}, nil); err != nil {
		t.Fatalf("executeToolBatch: %v", err)
	}
	elapsed := time.Since(start)
	if maxActive.Load() < 2 {
		t.Fatalf("3 个连续只读工具应并发执行，maxActive=%d", maxActive.Load())
	}
	// 3 并行 (80ms) + 1 写 + 1 读 (80ms) ≈ 160ms，应远小于 4*80ms=320ms
	if elapsed >= 300*time.Millisecond {
		t.Fatalf("批并发未生效，耗时过高: %v", elapsed)
	}
	if len(sess.Messages) != 5 {
		t.Fatalf("消息回填条数不对: %d", len(sess.Messages))
	}
	for i, wantID := range []string{"c1", "c2", "c3", "c4", "c5"} {
		gotID := sess.Messages[i].Content[0].ToolUseID
		if gotID != wantID {
			t.Fatalf("第 %d 条 tool_result 顺序错位: got=%s want=%s", i, gotID, wantID)
		}
	}
}

type tagProvider struct {
	name  string
	reply string
	got   []llm.Request
	mu    sync.Mutex
}

func (p *tagProvider) Name() string { return p.name }
func (p *tagProvider) Stream(_ context.Context, req llm.Request) (<-chan llm.StreamEvent, error) {
	p.mu.Lock()
	p.got = append(p.got, req)
	p.mu.Unlock()
	ch := make(chan llm.StreamEvent, 3)
	ch <- llm.StreamEvent{Type: llm.EventTextDelta, Text: p.reply}
	ch <- llm.StreamEvent{Type: llm.EventUsage, Usage: &llm.Usage{InputTokens: 100, CachedTokens: 60, OutputTokens: 20}}
	ch <- llm.StreamEvent{Type: llm.EventMessageStop}
	close(ch)
	return ch, nil
}

func TestThreeLevelModelResolutionAndIsolation(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "data.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	hist := NewHistory(st)
	s1, _ := hist.Create("", "sess-A")
	s2, _ := hist.Create("", "sess-B")
	if err := hist.SetSessionModel(s2.ID, "model-b"); err != nil {
		t.Fatal(err)
	}

	provDefault := &tagProvider{name: "openai", reply: "from-default"}
	provB := &tagProvider{name: "anthropic", reply: "from-B"}
	provC := &tagProvider{name: "openai", reply: "from-override"}

	pool := llm.NewModelPool(func(id string) (config.LLMConfig, int, int, error) {
		return config.LLMConfig{Model: id, Provider: "openai", APIKey: "k", MaxTokens: 2048}, 64000, 2048, nil
	})
	pool.SetFactory(func(cfg config.LLMConfig) (llm.Provider, error) {
		switch cfg.Model {
		case "model-b":
			return provB, nil
		case "model-c":
			return provC, nil
		default:
			return provDefault, nil
		}
	})

	reg := tools.NewRegistry()
	pol := security.NewPolicy(config.SecurityConfig{PermissionMode: security.ModeAuto})
	exec := tools.NewExecutor(reg, pol, nil, nil, 0, 0)
	ag := New(config.AgentConfig{MaxSteps: 3}, config.LLMConfig{Model: "model-default"}, provDefault, exec, hist, "")
	ag.SetMemoryStore(st)
	ag.SetModelPool(pool)

	// 1. s1 未绑定模型 -> 走默认 model-default
	var out1 strings.Builder
	if err := ag.Run(context.Background(), s1.ID, "hi", func(ev Event) {
		if ev.Type == EventText {
			out1.WriteString(ev.Text)
		}
	}); err != nil {
		t.Fatalf("s1 Run: %v", err)
	}
	if out1.String() != "from-default" {
		t.Fatalf("s1 应走默认模型，实得 %q", out1.String())
	}

	// 2. s2 绑定 model-b -> 走 provB，不影响 s1
	var out2 strings.Builder
	if err := ag.Run(context.Background(), s2.ID, "hi", func(ev Event) {
		if ev.Type == EventText {
			out2.WriteString(ev.Text)
		}
	}); err != nil {
		t.Fatalf("s2 Run: %v", err)
	}
	if out2.String() != "from-B" {
		t.Fatalf("s2 应走 model-b，实得 %q", out2.String())
	}

	// 3. s2 带单轮覆盖 model-c -> 走 provC，不改 s2.ModelID
	var out3 strings.Builder
	ctxC := WithModelOverride(context.Background(), "model-c")
	if err := ag.Run(ctxC, s2.ID, "hi override", func(ev Event) {
		if ev.Type == EventText {
			out3.WriteString(ev.Text)
		}
	}); err != nil {
		t.Fatalf("s2 override Run: %v", err)
	}
	if out3.String() != "from-override" {
		t.Fatalf("单轮覆盖应走 model-c，实得 %q", out3.String())
	}
	if s2.ModelIDSnapshot() != "model-b" {
		t.Fatalf("单轮覆盖不应改写会话绑定模型: %q", s2.ModelIDSnapshot())
	}

	// 验证持久化按模型用量账本
	usageRows, err := st.ListModelUsage(s2.ID)
	if err != nil || len(usageRows) != 2 {
		t.Fatalf("s2 应记录 model-b 与 model-c 两条分模型用量，实得 %+v err=%v", usageRows, err)
	}
}

func TestAdaptMessagesForModelLosslessCrossSwitch(t *testing.T) {
	noVision := false
	orig := []llm.Message{
		{
			Role: llm.RoleUser,
			Content: []llm.ContentBlock{
				{Type: llm.BlockText, Text: "看这张图"},
				{Type: llm.BlockImage, MediaType: "image/png", Data: "AAAA"},
				{Type: llm.BlockVideo, MediaType: "video/mp4", Data: "BBBB"},
			},
		},
		{
			Role: llm.RoleAssistant,
			Content: []llm.ContentBlock{
				{Type: llm.BlockToolUse, ID: "t1", Name: "read_file", Input: json.RawMessage(`{}`), ThoughtSig: "GEMINI-SIG"},
			},
		},
		llm.ToolResultMessage("t1", "ok", false),
		llm.TextMessage(llm.RoleUser, "切到纯文本模型继续"),
	}

	target := config.LLMConfig{Provider: "anthropic", Model: "claude-sonnet", Vision: &noVision}
	adapted := AdaptMessagesForModel(context.Background(), orig, target, nil)

	// 原历史绝不能被修改
	if orig[0].Content[1].Type != llm.BlockImage || orig[0].Content[2].Type != llm.BlockVideo {
		t.Fatal("AdaptMessagesForModel 不得改写原始历史")
	}
	if orig[1].Content[0].ThoughtSig != "GEMINI-SIG" {
		t.Fatal("原始历史 ThoughtSig 被意外修改")
	}

	// 适配后的送模视图应已降级历史图片/视频并剥离 ThoughtSig
	if adapted[0].Content[1].Type != llm.BlockText || !strings.Contains(adapted[0].Content[1].Text, "历史图片") {
		t.Fatalf("历史图片应降级为占位文本: %+v", adapted[0].Content[1])
	}
	if adapted[0].Content[2].Type != llm.BlockText || !strings.Contains(adapted[0].Content[2].Text, "历史视频") {
		t.Fatalf("历史视频应降级为占位文本: %+v", adapted[0].Content[2])
	}
	if adapted[1].Content[0].ThoughtSig != "" {
		t.Fatalf("切到 Anthropic 后视图层应剥离 ThoughtSig: %q", adapted[1].Content[0].ThoughtSig)
	}
}

func TestMicrocompactPreservesSpillRefAndOriginalHistory(t *testing.T) {
	big := "前缀内容\n已外置到 tr_deadbeef1234，请用 tool_result_read 取回\n" + strings.Repeat("x", 2000)
	msgs := make([]llm.Message, 0, compressKeepTail+4)
	msgs = append(msgs, llm.TextMessage(llm.RoleUser, "q"))
	msgs = append(msgs, llm.ToolResultMessage("c1", big, false))
	for i := 0; i < compressKeepTail+1; i++ {
		msgs = append(msgs, llm.TextMessage(llm.RoleAssistant, "step"))
	}

	out, changed := Microcompact(msgs)
	if !changed {
		t.Fatal("Microcompact 应折叠早期超大 tool_result")
	}
	if msgs[1].Content[0].Content != big {
		t.Fatal("Microcompact 不得改写原消息切片")
	}
	got := out[1].Content[0].Content
	if !strings.Contains(got, "tr_deadbeef1234") {
		t.Fatalf("折叠后应保留外置引用 ID: %q", got)
	}
	if len(got) >= len(big)/2 {
		t.Fatalf("折叠后体积未显著缩小: %d vs %d", len(got), len(big))
	}
}

func TestPromptBundleSeparatesStaticAndDynamic(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "data.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	hist := NewHistory(st)
	sess, _ := hist.Create("", "prompt-split")
	reg := tools.NewRegistry()
	pol := security.NewPolicy(config.SecurityConfig{})
	exec := tools.NewExecutor(reg, pol, nil, nil, 0, 0)
	ag := New(config.AgentConfig{}, config.LLMConfig{}, nil, exec, hist, "")

	b1 := ag.systemPromptPartsFor(sess)
	if err := ag.SaveTodos(sess.ID, []store.TodoRow{{Sort: 0, Content: "写单测", Status: "in_progress"}}); err != nil {
		t.Fatal(err)
	}
	b2 := ag.systemPromptPartsFor(sess)

	if b1.Static != b2.Static {
		t.Fatal("任务清单变化不应改变 Static 缓存前缀")
	}
	if !strings.Contains(b2.Dynamic, "写单测") {
		t.Fatalf("任务清单应落在 Dynamic 段: %q", b2.Dynamic)
	}
}
