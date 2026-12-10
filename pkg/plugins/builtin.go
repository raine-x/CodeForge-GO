package plugins

import (
	"context"
	"fmt"
	"strings"
	"sync"

	"codeforge/pkg/tools"
)

// ---------------------------------------------------------------------------
// 1) Skill Creator 插件
// ---------------------------------------------------------------------------

// SkillCreatorPlugin 提供工作区/全局技能创建与迭代能力。
type SkillCreatorPlugin struct {
	mu      sync.Mutex
	factory func() tools.Tool
	tool    tools.Tool
}

// NewSkillCreatorPlugin 构造 Skill Creator 内置插件。
func NewSkillCreatorPlugin(factory func() tools.Tool) *SkillCreatorPlugin {
	return &SkillCreatorPlugin{factory: factory}
}

func (p *SkillCreatorPlugin) Manifest() Manifest {
	return Manifest{
		ID:             "skill_creator",
		Name:           "Skill Creator",
		Purpose:        "创建、修改与迭代本工作区或用户级的技能（SKILL.md），把可复用的做法沉淀下来",
		WhenToUse:      "当用户要求「创建一个技能 / 把这套流程保存下来以后复用 / 改进某个技能」时使用；一次性任务或普通问答不要使用",
		Instructions:   "使用步骤：1) 与用户确认技能名（英文 slug）与触发词；2) 使用技能创建工具写入 SKILL.md（正文写清操作步骤与约定，让未来的模型能独立照做）；3) 完成后告知用户技能名与唤起方式（@技能名 或命中触发词）。",
		Activation:     ActivationAlways,
		DefaultEnabled: true,
	}
}

func (p *SkillCreatorPlugin) Configure(_ Runtime, _ map[string]any, enabled bool) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if enabled && p.tool == nil && p.factory != nil {
		p.tool = p.factory()
	}
	return nil
}

func (p *SkillCreatorPlugin) Tools() []tools.Tool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.tool == nil {
		return nil
	}
	return []tools.Tool{p.tool}
}

// ---------------------------------------------------------------------------
// 2) Multi-Agent 插件
// ---------------------------------------------------------------------------

// MultiAgentPlugin 提供并行委派互不重叠子任务的能力。
type MultiAgentPlugin struct {
	mu          sync.Mutex
	factory     func() tools.Tool
	onConfigure func(enabled bool)
	tool        tools.Tool
}

// NewMultiAgentPlugin 构造 Multi-Agent 内置插件。
func NewMultiAgentPlugin(factory func() tools.Tool, onConfigure func(enabled bool)) *MultiAgentPlugin {
	return &MultiAgentPlugin{factory: factory, onConfigure: onConfigure}
}

func (p *MultiAgentPlugin) Manifest() Manifest {
	return Manifest{
		ID:             "multi_agent",
		Name:           "Multi-Agent",
		Purpose:        "把互不重叠的代码探索或实现拆给最多 5 个子智能体并行处理",
		WhenToUse:      "只有任务包含多个独立部分、代码范围不重叠，或需要并行只读探索时使用；单文件连续修改、共享状态任务不要使用",
		Instructions:   "使用步骤：1) 先拆分任务并为每个子任务声明唯一 id、mode（explore/implement）和 paths；2) 确认不同子任务 paths 不重叠；implement 必须声明 paths，explore 只能读文件/列目录/搜索；3) 使用多智能体委派能力，最多 5 个；4) 汇总子任务结果后再由主智能体做跨范围整合与最终验证。不要为了并行而拆分单一连续操作。",
		Activation:     ActivationAlways,
		DefaultEnabled: true,
	}
}

func (p *MultiAgentPlugin) Configure(_ Runtime, _ map[string]any, enabled bool) error {
	p.mu.Lock()
	if enabled && p.tool == nil && p.factory != nil {
		p.tool = p.factory()
	}
	cb := p.onConfigure
	p.mu.Unlock()
	if cb != nil {
		cb(enabled)
	}
	return nil
}

func (p *MultiAgentPlugin) Tools() []tools.Tool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.tool == nil {
		return nil
	}
	return []tools.Tool{p.tool}
}

// ---------------------------------------------------------------------------
// 3) Plan（计划模式）插件 —— 升级为 BeforeModel 硬只读裁剪 + BeforeTool 双重防线
// ---------------------------------------------------------------------------

// PlanPlugin 负责计划模式：静态常驻说明，命中 @plan 时在内核侧硬锁只读工具暴露并拦截任何副作用调用。
type PlanPlugin struct {
	mu             sync.RWMutex
	readOnlyBySess map[string]bool
}

// NewPlanPlugin 构造 Plan 计划模式插件。
func NewPlanPlugin() *PlanPlugin {
	return &PlanPlugin{readOnlyBySess: make(map[string]bool)}
}

func (p *PlanPlugin) Manifest() Manifest {
	return Manifest{
		ID:        "plan",
		Name:      "Plan（计划模式）",
		Purpose:   "针对问题产出可执行的结构化项目计划书（@plan 触发，只读规划，不改任何文件）",
		WhenToUse: "当用户输入 @plan、或要求「出方案 / 做计划 / 写实现方案 / 计划书」时使用；只读产出计划书，不执行修改",
		Instructions: "只读规划模式：本轮禁止创建/修改/删除任何文件，禁止运行改变系统状态的命令；" +
			"探索用只读能力（读取文件、列目录、检索代码、查看版本历史）。" +
			"流程：理解需求 → 彻底探索（读关键文件、找既有模式与调用方、追踪代码路径）→ 设计方案（说明权衡）→ 拆分步骤。" +
			"输出 Markdown 计划书：目标 / 现状与关键文件（文件:行号）/ 实现方案 / 实施步骤（标注依赖与改动文件）/ 风险与验证。" +
			"计划书必须具体到可直接照做。若输入是普通对话而非计划任务，回复简短说明不需要计划即可，不要强套格式。",
		Triggers:       []string{"@plan", "@计划模式"},
		CloseTriggers:  []string{"@exit_plan", "@结束计划"},
		Activation:     ActivationAlways,
		DefaultEnabled: true,
	}
}

func (p *PlanPlugin) Configure(_ Runtime, _ map[string]any, enabled bool) error {
	if !enabled {
		p.mu.Lock()
		p.readOnlyBySess = make(map[string]bool)
		p.mu.Unlock()
	}
	return nil
}

func (p *PlanPlugin) BeforeModel(tc *TurnContext) error {
	if tc == nil {
		return nil
	}
	m := p.Manifest()
	active := ContainsToken(m.Triggers, tc.UserInput) && !ContainsToken(m.CloseTriggers, tc.UserInput)
	p.setSessionReadOnly(tc.SessionID, active)
	if active {
		tc.ReadOnlyOnly = true
	}
	return nil
}

func (p *PlanPlugin) BeforeFinish(_ *TurnContext, _ string) (bool, string) {
	return false, ""
}

func (p *PlanPlugin) ToolHook() tools.ToolHook {
	return &planToolHook{plugin: p}
}

func (p *PlanPlugin) setSessionReadOnly(sessionID string, on bool) {
	if sessionID == "" {
		return
	}
	p.mu.Lock()
	if on {
		p.readOnlyBySess[sessionID] = true
	} else {
		delete(p.readOnlyBySess, sessionID)
	}
	p.mu.Unlock()
}

func (p *PlanPlugin) isSessionReadOnly(sessionID string) bool {
	if sessionID == "" {
		return false
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.readOnlyBySess[sessionID]
}

type planToolHook struct {
	plugin *PlanPlugin
}

func (h *planToolHook) BeforeTool(_ context.Context, rec *tools.ExecutionRecord) (tools.ToolHookAction, string) {
	if rec == nil || rec.SideEffect == tools.SideEffectNone {
		return tools.HookContinue, ""
	}
	if h.plugin.isSessionReadOnly(rec.SessionID) {
		return tools.HookDeny, "当前处于 @plan 只读规划模式，禁止执行写文件或变更系统状态的操作"
	}
	return tools.HookContinue, ""
}

func (h *planToolHook) AfterTool(_ context.Context, _ *tools.ExecutionRecord) {}

// ---------------------------------------------------------------------------
// 4) Goal Mode（目标模式）插件 —— 升级为声明式 SettingsSchema + BeforeFinish 硬门控
// ---------------------------------------------------------------------------

// GoalModePlugin 负责目标模式：按需注入目标账本，并在模型未验证即宣布完成时通过 BeforeFinish 拦截。
type GoalModePlugin struct {
	mu          sync.Mutex
	factory     func(maxRounds int) tools.Tool
	onMaxRounds func(maxRounds int)
	maxRounds   int
	tool        tools.Tool
}

// NewGoalModePlugin 构造目标模式插件。
func NewGoalModePlugin(factory func(maxRounds int) tools.Tool, onMaxRounds func(maxRounds int)) *GoalModePlugin {
	return &GoalModePlugin{
		factory:     factory,
		onMaxRounds: onMaxRounds,
		maxRounds:   5,
	}
}

func (p *GoalModePlugin) Manifest() Manifest {
	return Manifest{
		ID:      "goal_mode",
		Name:    "目标模式",
		Purpose: "在宣布完成之前由独立审查者真的把改动跑起来验证，判定不通过就带着证据回来（@goal_mode 触发）",
		WhenToUse: "只有用户输入了 @goal_mode（或 @目标模式）时才使用；没有这个触发词就不要调用目标验证。" +
			"触发后：动手改完必须验证一次，没通过就按发现清单修完再验，直到验证通过或预算用尽",
		Instructions: "使用步骤：" +
			"1) 先把「达成即算完成」写成一句可判定的话（要具体到能观察），作为验证目标；" +
			"2) 动手改，不要先宣布完成；" +
			"3) 调用目标验证工具，由独立审查者实际运行改动并给出带证据的结论；" +
			"4) 若未通过：按返回的发现清单修复，再验证一次（预算有限，别原地打转）；" +
			"5) 验证通过后才可如实告知用户结果，并附上审查者的证据；" +
			"6) 预算用尽仍未通过：停止自循环，把问题与证据交回用户，说明需要人工介入。",
		Triggers:       []string{"@goal_mode", "@目标模式", "@目标"},
		Activation:     ActivationTriggerOnce,
		DefaultEnabled: true,
		SettingsSchema: []SettingField{
			{
				Key:         "max_rounds",
				Label:       "自循环轮数",
				Type:        SettingInt,
				Default:     5,
				Min:         IntPtr(1),
				Max:         IntPtr(20),
				Unit:        "轮",
				Description: "单次任务中独立审查者最多允许验证的轮数上限",
			},
		},
	}
}

func (p *GoalModePlugin) Configure(_ Runtime, settings map[string]any, enabled bool) error {
	rounds := 5
	if v, ok := toInt(settings["max_rounds"]); ok && v > 0 {
		rounds = v
	}
	p.mu.Lock()
	p.maxRounds = rounds
	if enabled && p.factory != nil {
		p.tool = p.factory(rounds)
	}
	cb := p.onMaxRounds
	p.mu.Unlock()
	if cb != nil {
		cb(rounds)
	}
	return nil
}

func (p *GoalModePlugin) Tools() []tools.Tool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.tool == nil {
		return nil
	}
	return []tools.Tool{p.tool}
}

func (p *GoalModePlugin) ContributePrompt(tc *TurnContext, _ bool) (string, string) {
	if tc == nil {
		return "", ""
	}
	triggered := tools.GoalTriggered(tc.UserInput)
	if !triggered && !tc.Goal.Open() {
		return "", ""
	}
	m := p.Manifest()
	var sb strings.Builder
	sb.WriteString(FormatAlwaysPrompt(m))
	if sec := tc.Goal.PromptSection(); sec != "" {
		sb.WriteString("\n" + sec)
	}
	return "", sb.String()
}

func (p *GoalModePlugin) BeforeModel(_ *TurnContext) error { return nil }

func (p *GoalModePlugin) BeforeFinish(tc *TurnContext, _ string) (bool, string) {
	if tc == nil {
		return false, ""
	}
	// 目标仍处于打开且预算未耗尽、未通过：硬拦截，要求先完成验证。
	if tc.Goal.Open() && !tc.Goal.Exhausted() && !tc.Goal.LastVerdict.Passes() {
		return true, fmt.Sprintf(
			"目标尚未通过独立验证（剩余 %d 轮验证预算）。请先调用目标验证工具核实改动结果，再向用户汇报。",
			tc.Goal.Remaining())
	}
	// 用户本轮显式触发 @goal_mode，但模型一次都未调用目标验证即试图直接结束：同样拦截。
	if tools.GoalTriggered(tc.UserInput) && !tc.Goal.Open() && !tc.GoalVerifiedThisTurn {
		return true, "用户已开启目标模式，但本轮尚未执行任何目标验证。请先调用目标验证工具由独立审查者实测后再宣布完成。"
	}
	return false, ""
}

// ---------------------------------------------------------------------------
// 5) 漏洞挖掘 & 6) 逆向分析（纯声明式 session_engaged 插件）
// ---------------------------------------------------------------------------

// PromptOnlyPlugin 是纯提示词型内置插件的通用实现（支持 always / trigger_once / session_engaged）。
type PromptOnlyPlugin struct {
	manifest Manifest
}

// NewPromptOnlyPlugin 用单一 Manifest 构造纯提示词插件，无需任何胶水代码。
func NewPromptOnlyPlugin(m Manifest) *PromptOnlyPlugin {
	return &PromptOnlyPlugin{manifest: m}
}

func (p *PromptOnlyPlugin) Manifest() Manifest                                  { return p.manifest }
func (p *PromptOnlyPlugin) Configure(_ Runtime, _ map[string]any, _ bool) error { return nil }

// NewVulnerabilityResearchPlugin 构造授权漏洞挖掘内置插件。
func NewVulnerabilityResearchPlugin() *PromptOnlyPlugin {
	return NewPromptOnlyPlugin(Manifest{
		ID:      "vulnerability_research",
		Name:    "漏洞挖掘",
		Purpose: "在授权范围内主动发现、验证和分级应用与系统漏洞",
		WhenToUse: "用户输入 @vuln_hunt、@security_audit 或 @漏洞挖掘，且目标属于用户拥有或明确授权的范围时使用；" +
			"未给出范围时先要求目标、授权、测试窗口和禁止动作",
		Instructions: "先锁定授权边界、资产清单、测试窗口、速率限制和禁止动作。可以更主动地进行端点枚举、" +
			"协议探测、输入变异、模糊测试、越权验证和最小化利用证明，但必须控制并发、速率和数据量，" +
			"不得删除或篡改数据、造成拒绝服务、持久化、横向移动、窃取凭据、外传数据或规避检测。" +
			"优先使用无害载荷和隔离账户；需要可能影响可用性的验证时先说明影响并取得确认。" +
			"每个发现都记录入口、前置条件、请求与响应证据、影响、复现步骤、修复建议和复测结果；" +
			"区分事实、推断和未验证项，不能把扫描器告警直接当成漏洞结论。",
		Triggers:       []string{"@vuln_hunt", "@security_audit", "@漏洞挖掘", "@vulnerability_research"},
		CloseTriggers:  []string{"@结束审计", "@结束漏洞挖掘"},
		Activation:     ActivationSessionEngaged,
		DefaultEnabled: true,
	})
}

// NewReverseAnalysisPlugin 构造本地样本逆向分析内置插件。
func NewReverseAnalysisPlugin() *PromptOnlyPlugin {
	return NewPromptOnlyPlugin(Manifest{
		ID:      "reverse_analysis",
		Name:    "逆向分析",
		Purpose: "对本地授权样本进行深入静态分析、调试、反汇编和动态行为研究",
		WhenToUse: "用户输入 @reverse_analysis 或 @逆向分析，且样本位于本地或用户明确授权的分析环境中时使用；" +
			"来源、授权或隔离条件不明确时先暂停执行",
		Instructions: "可以更深入地分析本地样本：计算哈希、识别格式与架构、提取字符串和配置、反汇编/反编译、" +
			"调试、跟踪系统调用、构造输入、运行样本并观察行为。运行前记录样本来源与哈希，" +
			"优先使用无网络或隔离沙箱、快照和一次性账户；不得让样本接触真实凭据、生产数据或未授权网络。" +
			"禁止持久化、横向移动、凭据窃取、数据外传、破坏宿主机或为绕过防护而提供可直接滥用的部署步骤；" +
			"必要的本地调试与脱壳应限于用户控制的样本和环境。结论必须关联函数、输入、状态、输出等证据，" +
			"明确标注置信度，不把反编译伪代码当作事实。报告包含样本标识、方法、关键路径、行为、局限和下一步。",
		Triggers:       []string{"@reverse_analysis", "@逆向分析"},
		CloseTriggers:  []string{"@结束分析", "@结束逆向分析"},
		Activation:     ActivationSessionEngaged,
		DefaultEnabled: true,
	})
}
