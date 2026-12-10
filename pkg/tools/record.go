package tools

import (
	"context"
	"encoding/json"
	"strings"

	"codeforge/pkg/security"
)

// DiffStats 是一次文件编辑的行数统计。
type DiffStats struct {
	Added   int `json:"added"`
	Removed int `json:"removed"`
}

// ExecutionRecord 是单次工具调用的权威执行记录：
// 策略判定、审批、预览 Diff、WS 界面事件、审计日志均从此派生，消除双重判定与字段脱钩。
type ExecutionRecord struct {
	SessionID   string
	AgentID     string
	ModelID     string
	Step        int
	ToolCallID  string
	ToolName    string
	Action      string
	SideEffect  SideEffect
	Args        json.RawMessage
	Decision    security.Decision
	Reason      string
	OutOfScope  bool
	Diff        string
	DiffStats   *DiffStats
	Approved    *bool
	ApprovalErr string
	Result      *ToolResult
	AuditErr    error
	DurationMs  int64
}

// ToolHookAction 描述前置工具钩子的控制动作。
type ToolHookAction int

const (
	// HookContinue 允许继续执行（参数可能已被钩子原地修改）。
	HookContinue ToolHookAction = iota
	// HookDeny 直接拒绝本次工具调用。
	HookDeny
	// HookForceAsk 将原本 Allow 的调用升级为人工审批（Deny 不可降级）。
	HookForceAsk
)

// ToolHook 允许内核或插件在工具执行前后介入。
type ToolHook interface {
	BeforeTool(ctx context.Context, rec *ExecutionRecord) (ToolHookAction, string)
	AfterTool(ctx context.Context, rec *ExecutionRecord)
}

// diffPreviewMaxLines 是随事件下发的 diff 行数上限。
const diffPreviewMaxLines = 400

// computeDiffStats 从 unified diff 文本统计新增/删除行数并按行数限幅。
func computeDiffStats(diff string) (string, *DiffStats) {
	if diff == "" {
		return "", nil
	}
	st := &DiffStats{}
	lines := strings.Split(diff, "\n")
	for _, line := range lines {
		switch {
		case strings.HasPrefix(line, "+") && !strings.HasPrefix(line, "+++"):
			st.Added++
		case strings.HasPrefix(line, "-") && !strings.HasPrefix(line, "---"):
			st.Removed++
		}
	}
	if len(lines) > diffPreviewMaxLines {
		kept := make([]string, 0, diffPreviewMaxLines+1)
		kept = append(kept, lines[:diffPreviewMaxLines]...)
		kept = append(kept, "…（改动过大，仅显示前 400 行；完整内容请直接打开该文件查看）")
		diff = strings.Join(kept, "\n")
	}
	return diff, st
}
