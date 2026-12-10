package agent

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"codeforge/config"
	"codeforge/pkg/llm"
	"codeforge/pkg/plugins"
	"codeforge/pkg/security"
	"codeforge/pkg/store"
	"codeforge/pkg/tools"
)

type phase2TestTool struct {
	name   string
	effect tools.SideEffect
	runs   int
}

func (t *phase2TestTool) Name() string                 { return t.name }
func (t *phase2TestTool) Description() string          { return "test tool" }
func (t *phase2TestTool) InputSchema() json.RawMessage { return json.RawMessage(`{"type":"object"}`) }
func (t *phase2TestTool) Metadata() tools.Metadata     { return tools.Metadata{SideEffect: t.effect} }
func (t *phase2TestTool) Execute(_ context.Context, _ json.RawMessage) (*tools.ToolResult, error) {
	t.runs++
	return tools.Ok("ok"), nil
}

type capturingProvider struct {
	mu       sync.Mutex
	requests []llm.Request
	replies  []func(step int) []llm.StreamEvent
}

func (p *capturingProvider) Name() string { return "capture" }
func (p *capturingProvider) Stream(_ context.Context, req llm.Request) (<-chan llm.StreamEvent, error) {
	p.mu.Lock()
	p.requests = append(p.requests, req)
	idx := len(p.requests) - 1
	var evs []llm.StreamEvent
	if idx < len(p.replies) {
		evs = p.replies[idx](idx + 1)
	} else {
		evs = []llm.StreamEvent{
			{Type: llm.EventTextDelta, Text: "done"},
			{Type: llm.EventMessageStop},
		}
	}
	p.mu.Unlock()

	ch := make(chan llm.StreamEvent, len(evs))
	for _, ev := range evs {
		ch <- ev
	}
	close(ch)
	return ch, nil
}

func TestAgentPlanHardReadOnlyExposureAndHook(t *testing.T) {
	reg := tools.NewRegistry()
	readTool := &phase2TestTool{name: "read_only_tool", effect: tools.SideEffectNone}
	writeTool := &phase2TestTool{name: "write_mut_tool", effect: tools.SideEffectWrite}
	reg.Register(readTool)
	reg.Register(writeTool)

	pol := security.NewPolicy(config.SecurityConfig{PermissionMode: "auto"})
	exec := tools.NewExecutor(reg, pol, nil, nil, 0, 0)
	pReg := plugins.NewRegistry(plugins.Runtime{Tools: reg})
	if err := pReg.Register(plugins.NewPlanPlugin()); err != nil {
		t.Fatal(err)
	}
	exec.AddHook(pReg.ToolHook())

	prov := &capturingProvider{
		replies: []func(int) []llm.StreamEvent{
			// 即使模型强行幻觉调用被隐藏的写工具，ToolHook 也会将其拦下。
			func(int) []llm.StreamEvent {
				return []llm.StreamEvent{
					{Type: llm.EventToolUseStart, ToolUseID: "c1", ToolName: "write_mut_tool"},
					{Type: llm.EventToolUseDelta, ToolUseID: "c1", InputDelta: `{}`},
					{Type: llm.EventToolUseStop, ToolUseID: "c1"},
					{Type: llm.EventMessageStop},
				}
			},
			func(int) []llm.StreamEvent {
				return []llm.StreamEvent{
					{Type: llm.EventTextDelta, Text: "只读计划书已完成"},
					{Type: llm.EventMessageStop},
				}
			},
		},
	}

	st, err := store.Open(filepath.Join(t.TempDir(), "plan.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	hist := NewHistory(st)
	sess, err := hist.Create("", "plan test")
	if err != nil {
		t.Fatal(err)
	}
	ag := New(config.AgentConfig{MaxSteps: 5}, config.LLMConfig{Model: "m1"}, prov, exec, hist, t.TempDir())
	ag.SetPluginRegistry(pReg)

	if err := ag.Run(context.Background(), sess.ID, "@plan 给个方案", func(Event) {}); err != nil {
		t.Fatalf("Run 失败: %v", err)
	}
	if len(prov.requests) < 1 {
		t.Fatal("未发出模型请求")
	}
	// 检查下发给模型的工具列表：只能有只读工具，不能包含写工具。
	for _, td := range prov.requests[0].Tools {
		if td.Name == "write_mut_tool" {
			t.Fatalf("@plan 模式下不应暴露写工具: %+v", prov.requests[0].Tools)
		}
	}
	if writeTool.runs != 0 {
		t.Fatalf("@plan 模式下幻觉调用的写工具不得真正执行，实际执行 %d 次", writeTool.runs)
	}
}

func TestAgentGoalModeBeforeFinishGateAndCleanHistory(t *testing.T) {
	reg := tools.NewRegistry()
	gvTool := &phase2TestTool{name: "goal_verify", effect: tools.SideEffectNone}
	reg.Register(gvTool)

	pol := security.NewPolicy(config.SecurityConfig{PermissionMode: "auto"})
	exec := tools.NewExecutor(reg, pol, nil, nil, 0, 0)
	pReg := plugins.NewRegistry(plugins.Runtime{Tools: reg})
	if err := pReg.Register(plugins.NewGoalModePlugin(nil, nil)); err != nil {
		t.Fatal(err)
	}

	prov := &capturingProvider{
		replies: []func(int) []llm.StreamEvent{
			// 第 1 步：模型没调用 goal_verify 就想直接宣布完成 → 被 BeforeFinish 拦截。
			func(int) []llm.StreamEvent {
				return []llm.StreamEvent{
					{Type: llm.EventTextDelta, Text: "我觉得改完了"},
					{Type: llm.EventMessageStop},
				}
			},
			// 第 2 步：收到瞬态检查提示后，乖乖调用 goal_verify。
			func(int) []llm.StreamEvent {
				return []llm.StreamEvent{
					{Type: llm.EventToolUseStart, ToolUseID: "g1", ToolName: "goal_verify"},
					{Type: llm.EventToolUseDelta, ToolUseID: "g1", InputDelta: `{}`},
					{Type: llm.EventToolUseStop, ToolUseID: "g1"},
					{Type: llm.EventMessageStop},
				}
			},
			// 第 3 步：验证完毕，正式汇报。
			func(int) []llm.StreamEvent {
				return []llm.StreamEvent{
					{Type: llm.EventTextDelta, Text: "已通过验证"},
					{Type: llm.EventMessageStop},
				}
			},
		},
	}

	st, err := store.Open(filepath.Join(t.TempDir(), "goal.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	hist := NewHistory(st)
	sess, err := hist.Create("", "goal test")
	if err != nil {
		t.Fatal(err)
	}
	ag := New(config.AgentConfig{MaxSteps: 6}, config.LLMConfig{Model: "m1"}, prov, exec, hist, t.TempDir())
	ag.SetPluginRegistry(pReg)

	if err := ag.Run(context.Background(), sess.ID, "@goal_mode 修好 bug", func(Event) {}); err != nil {
		t.Fatalf("Run 失败: %v", err)
	}
	if gvTool.runs != 1 {
		t.Fatalf("BeforeFinish 拦截后应触发 1 次 goal_verify，实际 %d 次", gvTool.runs)
	}
	// 验证持久化历史干净：不包含 [系统检查] 伪用户消息，且无连续两条 assistant 消息。
	s2, _ := hist.Get(sess.ID)
	for i, m := range s2.Messages {
		if i > 0 && m.Role == llm.RoleAssistant && s2.Messages[i-1].Role == llm.RoleAssistant {
			t.Fatalf("持久化历史出现连续两条 assistant 消息: %+v", s2.Messages)
		}
		for _, b := range m.Content {
			if strings.Contains(b.Text, "[系统检查]") {
				t.Fatalf("瞬态纠偏提示不应落入持久化历史: %q", b.Text)
			}
		}
	}
}
