package agent

import (
	"strings"
	"testing"
)

// 启用后 System Prompt 注入插件段（名称/调用时机/工作流提醒）；关闭则不注入。
func TestBuiltinPluginSection(t *testing.T) {
	a := &Agent{}

	if a.builtinPluginSection() != "" {
		t.Error("未启用任何插件时不应有注入段")
	}

	a.SetSkillCreatorEnabled(true)
	sec := a.builtinPluginSection()
	for _, want := range []string{"Skill Creator", "调用时机", "技能创建工具", "使用插件 Skill Creator"} {
		if !strings.Contains(sec, want) {
			t.Errorf("注入段缺少 %q：%q", want, sec)
		}
	}
	// P0.5 防泄露：注入段不得含工具 ID（create_skill 等内部代号）
	for _, banned := range []string{"create_skill", "delegate_subagents"} {
		if strings.Contains(sec, banned) {
			t.Errorf("注入段泄露了工具 ID %q：%q", banned, sec)
		}
	}

	// 再关掉：段消失
	a.SetSkillCreatorEnabled(false)
	if a.builtinPluginSection() != "" {
		t.Error("关闭后不应有注入段")
	}
}

// systemPrompt 整链路：启用插件后基础提示词之外多出插件段。
func TestSystemPromptWithPlugin(t *testing.T) {
	a := &Agent{workDir: t.TempDir()}
	base := a.systemPrompt("")
	if strings.Contains(base, "内置插件") {
		t.Fatal("未启用时不应包含插件段")
	}
	a.SetSkillCreatorEnabled(true)
	if !strings.Contains(a.systemPrompt(""), "内置插件：Skill Creator") {
		t.Error("启用后 systemPrompt 应包含 Skill Creator 插件段")
	}
}

// Plan 插件：启用后注入段出现计划模式说明与计划书结构；不含工具 ID（防泄露）；关闭后消失。
func TestBuiltinPlanPluginSection(t *testing.T) {
	a := &Agent{}
	a.SetPlanEnabled(true)
	sec := a.builtinPluginSection()
	for _, want := range []string{"Plan（计划模式）", "只读规划模式", "项目计划书"} {
		if !strings.Contains(sec, want) {
			t.Errorf("Plan 注入段缺少 %q：%q", want, sec)
		}
	}
	for _, id := range []string{"read_file", "write_file", "edit_file", "run_command", "web_fetch", "save_memory", "todo_write"} {
		if strings.Contains(sec, id) {
			t.Errorf("Plan 注入段泄露了工具 ID %q：%q", id, sec)
		}
	}
	a.SetPlanEnabled(false)
	if a.builtinPluginSection() != "" {
		t.Error("关闭后不应有 Plan 注入段")
	}
	// 默认（新 Agent）builtinOn 未设置 → 不注入
	if (&Agent{}).builtinPluginSection() != "" {
		t.Error("未启用任何插件时不应有注入段")
	}
}

func TestSecurityPluginsAreExplicitAndScoped(t *testing.T) {
	a := &Agent{}
	a.SetVulnerabilityResearchEnabled(true)
	a.SetReverseAnalysisEnabled(true)
	if got := a.builtinPluginSection(); strings.Contains(got, "漏洞挖掘") || strings.Contains(got, "逆向分析") {
		t.Fatal("漏洞挖掘与逆向指南不应常驻注入")
	}
	for _, tc := range []struct {
		input, name string
	}{
		{"请做 @vuln_hunt", "漏洞挖掘"},
		{"请做 @security_audit", "漏洞挖掘"},
		{"进行 @漏洞挖掘", "漏洞挖掘"},
		// 壳侧 @ 面板插入的是插件 id 形态（老壳不认识 triggers 字段时仍插它），
		// 必须能命中 —— 历史上这里断过：壳插 @vulnerability_research，
		// 内核只认 @vuln_hunt，选了等于没选。
		{"请做 @vulnerability_research", "漏洞挖掘"},
		{"开始 @reverse_analysis", "逆向分析"},
		{"进行 @逆向分析", "逆向分析"},
	} {
		sec := a.triggeredPluginSection(map[string]BuiltinPlugin{
			"漏洞挖掘": BuiltinVulnerabilityResearch,
			"逆向分析": BuiltinReverseAnalysis,
		}[tc.name], tc.input)
		for _, want := range []string{"授权范围", "证据", "禁止"} {
			if !strings.Contains(sec, want) {
				t.Errorf("%q 的 %s 注入缺少 %q：%q", tc.input, tc.name, want, sec)
			}
		}
	}
	if a.triggeredPluginSection(BuiltinVulnerabilityResearch, "普通代码问题") != "" ||
		a.triggeredPluginSection(BuiltinReverseAnalysis, "普通代码问题") != "" {
		t.Fatal("普通输入不应触发安全插件注入")
	}
	a.SetVulnerabilityResearchEnabled(false)
	if a.triggeredPluginSection(BuiltinVulnerabilityResearch, "@vuln_hunt") != "" {
		t.Fatal("关闭漏洞挖掘插件后不应注入")
	}
}

// 漏洞挖掘/逆向分析的会话态（engaged）：触发轮全量指南、之后每轮精简版、
// 关闭词结束、关闭后可再次触发、插件开关关闭时触发词开不了会话态。
// 修复「@漏洞挖掘 第二轮说继续，注入就消失」的多轮断裂（2026-11-08）。
func TestSecurityEngagementPersistsAcrossTurns(t *testing.T) {
	a := &Agent{}
	a.SetVulnerabilityResearchEnabled(true)
	a.SetReverseAnalysisEnabled(true)
	sess := &Session{}

	// 第 1 轮：触发词开启会话态，注入全量指南
	a.updateEngagements(sess, "请做 @vuln_hunt 目标是本地测试环境")
	if !sess.Engaged(BuiltinVulnerabilityResearch.ID) {
		t.Fatal("触发词应开启会话态")
	}
	full := a.engagedPluginSection(BuiltinVulnerabilityResearch, "请做 @vuln_hunt 目标是本地测试环境", sess)
	for _, want := range []string{"漏洞挖掘", "授权范围", "证据", "禁止"} {
		if !strings.Contains(full, want) {
			t.Errorf("触发轮全量注入缺少 %q：%q", want, full)
		}
	}

	// 第 2 轮：说「继续」，无触发词 —— 仍注入精简版（多轮不断）
	a.updateEngagements(sess, "继续")
	if !sess.Engaged(BuiltinVulnerabilityResearch.ID) {
		t.Fatal("无触发词的后续轮不应关闭会话态")
	}
	cont := a.engagedPluginSection(BuiltinVulnerabilityResearch, "继续", sess)
	if !strings.Contains(cont, "漏洞挖掘") || !strings.Contains(cont, "进行中") {
		t.Errorf("进行中的轮次应注入精简版：%q", cont)
	}
	if strings.Contains(cont, "资产清单") {
		t.Errorf("精简版不应携带全量 Instructions：%q", cont)
	}

	// 未开启的插件不受影响：逆向分析没触发过，不注入
	if sec := a.engagedPluginSection(BuiltinReverseAnalysis, "继续", sess); sec != "" {
		t.Errorf("未触发的插件不应注入：%q", sec)
	}

	// 关闭词：结束会话态，当轮不注入
	a.updateEngagements(sess, "@结束审计 输出报告")
	if sess.Engaged(BuiltinVulnerabilityResearch.ID) {
		t.Fatal("关闭词应结束会话态")
	}
	if sec := a.engagedPluginSection(BuiltinVulnerabilityResearch, "@结束审计 输出报告", sess); sec != "" {
		t.Errorf("关闭轮不应注入：%q", sec)
	}

	// 关闭后可再次触发（重新开启）
	a.updateEngagements(sess, "再来一轮 @漏洞挖掘")
	if !sess.Engaged(BuiltinVulnerabilityResearch.ID) {
		t.Fatal("关闭后再次命中触发词应重新开启")
	}

	// 插件开关关闭时：触发词开不了会话态，也不注入
	a.SetVulnerabilityResearchEnabled(false)
	a.updateEngagements(sess, "@vuln_hunt")
	if sec := a.engagedPluginSection(BuiltinVulnerabilityResearch, "@vuln_hunt", sess); sec != "" {
		t.Errorf("插件关闭后不应注入：%q", sec)
	}
	a.SetVulnerabilityResearchEnabled(true)
	if !a.builtinOnSnapshot()[BuiltinVulnerabilityResearch.ID] {
		t.Fatal("重新开启后开关应为真")
	}

	// 触发词与关闭词同时出现：关闭优先
	a.updateEngagements(sess, "@漏洞挖掘 @结束审计")
	if sess.Engaged(BuiltinVulnerabilityResearch.ID) {
		t.Fatal("关闭词与触发词同时命中时应以关闭为准")
	}
}
