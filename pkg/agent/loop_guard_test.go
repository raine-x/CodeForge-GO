package agent

import (
	"context"
	"strings"
	"testing"

	"codeforge/pkg/llm"
	"codeforge/pkg/tools"
)

func TestRepeatedToolFailureStops(t *testing.T) {
	p := &scriptProvider{scripts: []func() <-chan llm.StreamEvent{maxStepsToolStream}}
	a := newEmitTestAgent(t, p)
	a.SetMaxSteps(9)
	s, err := a.History().Create("", "guard")
	if err != nil {
		t.Fatal(err)
	}
	err = a.Run(context.Background(), s.ID, "try", func(Event) {})
	if p.calls != 5 || err == nil || !strings.Contains(err.Error(), "连续") || len(s.Messages) != 11 {
		t.Fatalf("calls=%d messages=%d err=%v", p.calls, len(s.Messages), err)
	}
}

func TestGuardCommandProgress(t *testing.T) {
	var g failureGuard
	call := llm.ToolCall{Name: "run_command", Input: []byte(`{"command":"go test","cwd":"."}`)}
	result := func(exit, ms int, out string) *tools.ToolResult {
		return tools.OkMeta(map[string]any{"output": out, "exit_code": exit}, map[string]any{"exit_code": exit, "duration_ms": ms})
	}
	g.observe(call, result(1, 10, "fail"))
	call.Input = []byte(`{"cwd":".", "command":"go test"}`)
	g.observe(call, result(1, 80, "fail"))
	if hint, err := g.feedback(call.Name); g.count != 2 || hint == "" || err != nil {
		t.Fatal(g.count, hint, err)
	}
	g.observe(call, result(1, 80, "other"))
	if g.count != 1 {
		t.Fatal("new result must reset streak")
	}
	g.observe(call, result(0, 80, "ok"))
	if g.count != 0 {
		t.Fatal("success must reset streak")
	}
	g.observe(call, result(-1, 50, "timeout"))
	if g.count != 1 {
		t.Fatal("timeout missing")
	}
	g.observe(llm.ToolCall{Name: "read_file"}, tools.Ok("fresh"))
	if g.count != 0 {
		t.Fatal("successful read must reset streak")
	}
}
