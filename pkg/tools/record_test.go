package tools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"codeforge/config"
	"codeforge/pkg/security"
)

type stubScopedWriteTool struct {
	name     string
	withDiff bool
}

func (s stubScopedWriteTool) Name() string        { return s.name }
func (s stubScopedWriteTool) Description() string { return "stub" }
func (s stubScopedWriteTool) InputSchema() json.RawMessage {
	return json.RawMessage(`{"type":"object"}`)
}
func (s stubScopedWriteTool) Metadata() Metadata { return Metadata{SideEffect: SideEffectWrite} }
func (s stubScopedWriteTool) OutsideScope(json.RawMessage) bool {
	return false
}
func (s stubScopedWriteTool) Execute(_ context.Context, args json.RawMessage) (*ToolResult, error) {
	return Ok(string(args)), nil
}

type stubHook struct {
	before func(context.Context, *ExecutionRecord) (ToolHookAction, string)
	after  func(context.Context, *ExecutionRecord)
}

func (h stubHook) BeforeTool(ctx context.Context, rec *ExecutionRecord) (ToolHookAction, string) {
	if h.before != nil {
		return h.before(ctx, rec)
	}
	return HookContinue, ""
}

func (h stubHook) AfterTool(ctx context.Context, rec *ExecutionRecord) {
	if h.after != nil {
		h.after(ctx, rec)
	}
}

func TestRegistryRegisterStrictRejectsMissingDiff(t *testing.T) {
	reg := NewRegistry()
	if err := reg.RegisterStrict(stubScopedWriteTool{name: "bad_write"}); err == nil {
		t.Fatal("缺少 DiffProvider 的工作区写工具应被 RegisterStrict 拒绝")
	}
	reg.Register(stubScopedWriteTool{name: "bad_write"})
	if missing := reg.MissingDiffTools(); len(missing) != 1 || missing[0] != "bad_write" {
		t.Fatalf("MissingDiffTools 应检出 bad_write，实得 %v", missing)
	}
}

func TestExecuteRecordSingleDecisionHooksAndAudit(t *testing.T) {
	reg := NewRegistry()
	reg.Register(stubScopedWriteTool{name: "demo_write"})

	auditPath := filepath.Join(t.TempDir(), "audit.jsonl")
	audit, err := security.NewAuditLogger(auditPath)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	defer audit.Close()

	pol := security.NewPolicy(config.SecurityConfig{PermissionMode: security.ModeAcceptEdits})
	exec := NewExecutor(reg, pol, audit, nil, 0, 0)
	afterCalled := false
	exec.AddHook(stubHook{
		before: func(_ context.Context, rec *ExecutionRecord) (ToolHookAction, string) {
			rec.Args = json.RawMessage(`{"mutated":true}`)
			return HookContinue, ""
		},
		after: func(_ context.Context, rec *ExecutionRecord) {
			afterCalled = true
		},
	})

	ctx := WithSession(context.Background(), SessionScope{SessionID: "sess-1", Step: 3, ModelID: "claude-sonnet"})
	var seenBefore *ExecutionRecord
	rec, err := exec.ExecuteRecord(ctx, "call-9", "demo_write", json.RawMessage(`{"x":1}`), func(r *ExecutionRecord) {
		seenBefore = r
	})
	if err != nil {
		t.Fatalf("ExecuteRecord: %v", err)
	}
	if seenBefore != rec || !afterCalled {
		t.Fatal("onBeforeRun 与 AfterTool 钩子应收到同一权威记录")
	}
	if rec.Decision != security.Allow || rec.Result == nil || !rec.Result.Success {
		t.Fatalf("accept_edits 下 write 工具应执行成功: %+v", rec)
	}
	if got, _ := rec.Result.Data.(string); got != `{"mutated":true}` {
		t.Fatalf("BeforeTool 改参未生效: %q", got)
	}

	raw, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("读审计日志失败: %v", err)
	}
	line := string(raw)
	for _, want := range []string{`"session_id":"sess-1"`, `"model_id":"claude-sonnet"`, `"step":3`, `"tool_call_id":"call-9"`} {
		if !strings.Contains(line, want) {
			t.Errorf("审计日志缺少字段 %s，实得: %s", want, line)
		}
	}
}
