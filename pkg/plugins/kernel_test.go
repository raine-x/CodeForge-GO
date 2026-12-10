package plugins

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"codeforge/pkg/store"
	"codeforge/pkg/tools"
)

type stubTool struct {
	name   string
	effect tools.SideEffect
}

func (s *stubTool) Name() string                 { return s.name }
func (s *stubTool) Description() string          { return "stub" }
func (s *stubTool) InputSchema() json.RawMessage { return json.RawMessage(`{"type":"object"}`) }
func (s *stubTool) Metadata() tools.Metadata     { return tools.Metadata{SideEffect: s.effect} }
func (s *stubTool) Execute(_ context.Context, _ json.RawMessage) (*tools.ToolResult, error) {
	return tools.Ok("ok"), nil
}

// customPlugin 验证单文件自注册新插件：只需一个结构体与一次 Register，无需改主程序胶水。
type customPlugin struct {
	tool          tools.Tool
	lastMode      string
	lastThreshold int
}

func (c *customPlugin) Manifest() Manifest {
	return Manifest{
		ID:             "custom_auditor",
		Name:           "自定义检查器",
		Purpose:        "演示单点扩展",
		WhenToUse:      "测试扩展能力",
		Instructions:   "按配置检查代码",
		Triggers:       []string{"@audit_custom"},
		Activation:     ActivationTriggerOnce,
		DefaultEnabled: true,
		SettingsSchema: []SettingField{
			{Key: "mode", Label: "模式", Type: SettingEnum, Default: "strict", Options: []string{"strict", "relaxed"}},
			{Key: "threshold", Label: "阈值", Type: SettingInt, Default: 10, Min: IntPtr(1), Max: IntPtr(100)},
			{Key: "notify", Label: "提醒", Type: SettingBool, Default: true},
			{Key: "tags", Label: "标签", Type: SettingStringList, Default: []string{"security"}},
		},
	}
}

func (c *customPlugin) Configure(_ Runtime, settings map[string]any, _ bool) error {
	if s, ok := settings["mode"].(string); ok {
		c.lastMode = s
	}
	if n, ok := toInt(settings["threshold"]); ok {
		c.lastThreshold = n
	}
	return nil
}

func (c *customPlugin) Tools() []tools.Tool { return []tools.Tool{c.tool} }

func TestSinglePointRegisterSettingsAndToolLifecycle(t *testing.T) {
	tReg := tools.NewRegistry()
	pReg := NewRegistry(Runtime{Tools: tReg})

	cp := &customPlugin{tool: &stubTool{name: "custom_check", effect: tools.SideEffectNone}}
	if err := pReg.Register(cp); err != nil {
		t.Fatalf("Register 失败: %v", err)
	}
	if _, ok := tReg.Get("custom_check"); !ok {
		t.Fatal("启用注册后工具应自动挂入 Registry")
	}
	if cp.lastMode != "strict" || cp.lastThreshold != 10 {
		t.Fatalf("默认设置未正确注入: mode=%q threshold=%d", cp.lastMode, cp.lastThreshold)
	}

	// 动态更新设置 + 边界夹紧。
	merged, err := pReg.UpdateSettings("custom_auditor", map[string]any{
		"mode":      "relaxed",
		"threshold": 999, // 超过 Max=100 应被夹紧到 100
		"tags":      []any{"a", "b"},
	})
	if err != nil {
		t.Fatalf("UpdateSettings 失败: %v", err)
	}
	if merged["mode"] != "relaxed" || merged["threshold"] != 100 {
		t.Fatalf("设置合并结果异常: %+v", merged)
	}
	if cp.lastMode != "relaxed" || cp.lastThreshold != 100 {
		t.Fatalf("Configure 未热生效: mode=%q threshold=%d", cp.lastMode, cp.lastThreshold)
	}

	// 非法枚举值必须 fail-closed 报错。
	if _, err := pReg.UpdateSettings("custom_auditor", map[string]any{"mode": "unknown"}); err == nil {
		t.Fatal("非法枚举值应返回错误")
	}

	// 禁用插件：自动注销归属工具；重新启用后自动恢复。
	if err := pReg.SetEnabled("custom_auditor", false); err != nil {
		t.Fatal(err)
	}
	if _, ok := tReg.Get("custom_check"); ok {
		t.Fatal("禁用插件后工具应被注销")
	}
	if err := pReg.SetEnabled("custom_auditor", true); err != nil {
		t.Fatal(err)
	}
	if _, ok := tReg.Get("custom_check"); !ok {
		t.Fatal("重新启用插件后工具应恢复注册")
	}
}

func TestPlanPluginEnforcesHardReadOnlyLock(t *testing.T) {
	pReg := NewRegistry(Runtime{})
	plan := NewPlanPlugin()
	if err := pReg.Register(plan); err != nil {
		t.Fatal(err)
	}

	// 普通轮次不加锁。
	tcNormal := &TurnContext{SessionID: "s1", UserInput: "修复 main.go"}
	if err := pReg.RunBeforeModel(tcNormal); err != nil {
		t.Fatal(err)
	}
	if tcNormal.ReadOnlyOnly {
		t.Fatal("普通轮次不应开启 ReadOnlyOnly")
	}

	// @plan 轮次：BeforeModel 置 ReadOnlyOnly=true，且 ToolHook 拦截写工具、放行只读工具。
	tcPlan := &TurnContext{SessionID: "s1", UserInput: "@plan 设计重构方案"}
	if err := pReg.RunBeforeModel(tcPlan); err != nil {
		t.Fatal(err)
	}
	if !tcPlan.ReadOnlyOnly {
		t.Fatal("@plan 轮次必须将 ReadOnlyOnly 置为 true")
	}

	hook := pReg.ToolHook()
	if act, _ := hook.BeforeTool(context.Background(), &tools.ExecutionRecord{
		SessionID:  "s1",
		ToolName:   "read_file",
		SideEffect: tools.SideEffectNone,
	}); act != tools.HookContinue {
		t.Fatalf("@plan 应放行只读工具，实际 %v", act)
	}
	if act, reason := hook.BeforeTool(context.Background(), &tools.ExecutionRecord{
		SessionID:  "s1",
		ToolName:   "write_file",
		SideEffect: tools.SideEffectWrite,
	}); act != tools.HookDeny || !strings.Contains(reason, "@plan") {
		t.Fatalf("@plan 必须硬拒绝写工具，实际 act=%v reason=%q", act, reason)
	}
}

func TestGoalModePluginBeforeFinishGate(t *testing.T) {
	pReg := NewRegistry(Runtime{})
	gm := NewGoalModePlugin(nil, nil)
	if err := pReg.Register(gm); err != nil {
		t.Fatal(err)
	}

	// 1) @goal_mode 触发但本轮从未调用 goal_verify：必须拦截。
	block, reason := pReg.RunBeforeFinish(&TurnContext{
		SessionID:            "s1",
		UserInput:            "@goal_mode 修复登录",
		GoalVerifiedThisTurn: false,
	}, "我改完了")
	if !block || reason == "" {
		t.Fatal("@goal_mode 本轮未验证就试图结束时必须拦截")
	}
	if strings.Contains(reason, "goal_verify") {
		t.Errorf("拦截提示不应泄露内部工具 ID: %q", reason)
	}

	// 2) 目标打开、未通过、尚余预算：必须拦截。
	block, _ = pReg.RunBeforeFinish(&TurnContext{
		SessionID: "s1",
		Goal: tools.GoalState{
			Goal:        "测试全绿",
			Round:       1,
			MaxRounds:   5,
			LastVerdict: tools.VerdictFail,
		},
		GoalVerifiedThisTurn: true,
	}, "应该没问题了")
	if !block {
		t.Fatal("目标未通过且预算未耗尽时必须拦截")
	}

	// 3) 目标通过（账本清空且本轮已验证）或预算耗尽：必须放行。
	block, _ = pReg.RunBeforeFinish(&TurnContext{
		SessionID:            "s1",
		UserInput:            "@goal_mode 修复登录",
		GoalVerifiedThisTurn: true,
	}, "已验证通过")
	if block {
		t.Fatal("已验证通过时必须放行结束")
	}
	block, _ = pReg.RunBeforeFinish(&TurnContext{
		SessionID: "s1",
		Goal: tools.GoalState{
			Goal:        "测试全绿",
			Round:       5,
			MaxRounds:   5,
			LastVerdict: tools.VerdictFail,
		},
	}, "预算用尽交回用户")
	if block {
		t.Fatal("预算耗尽时必须放行结束，防止死循环")
	}
}

func TestSessionEngagedPersistsInSQLite(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "test.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if err := st.CreateSession("sess_eng_1", "", "audit", time.Now()); err != nil {
		t.Fatal(err)
	}

	reg1 := NewRegistry(Runtime{State: st})
	_ = reg1.Register(NewVulnerabilityResearchPlugin())

	// 第 1 轮触发：进入进行中态并写入 SQLite。
	_, dyn1 := reg1.ComposePrompts(&TurnContext{SessionID: "sess_eng_1", UserInput: "开始 @vuln_hunt"})
	if len(dyn1) == 0 || !strings.Contains(dyn1[0], "资产清单") {
		t.Fatalf("首轮应注入全量指南，实际 %v", dyn1)
	}

	// 模拟进程重启：新建空白内存缓存的 Registry 共享同一个 SQLite。
	reg2 := NewRegistry(Runtime{State: st})
	_ = reg2.Register(NewVulnerabilityResearchPlugin())
	_, dyn2 := reg2.ComposePrompts(&TurnContext{SessionID: "sess_eng_1", UserInput: "继续"})
	if len(dyn2) == 0 || !strings.Contains(dyn2[0], "进行中") {
		t.Fatalf("重启后应从 SQLite 恢复进行中精简指南，实际 %v", dyn2)
	}

	// 关闭词结束会话态并清理 SQLite。
	_, dyn3 := reg2.ComposePrompts(&TurnContext{SessionID: "sess_eng_1", UserInput: "@结束审计"})
	if len(dyn3) != 0 {
		t.Fatalf("关闭轮不应注入，实际 %v", dyn3)
	}
	if reg2.IsEngaged("sess_eng_1", "vulnerability_research") {
		t.Fatal("关闭后 IsEngaged 应为 false")
	}
}
