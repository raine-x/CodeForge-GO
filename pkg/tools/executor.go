package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"codeforge/pkg/errs"
	"codeforge/pkg/logx"
	"codeforge/pkg/security"
)

// Decision 描述一次工具调用的安全判定结果（供上层推送 HITL 事件）。
type Decision struct {
	Tool     string            `json:"tool"`
	Action   string            `json:"action"`
	Decision security.Decision `json:"decision"`
	Reason   string            `json:"reason,omitempty"`
}

// Executor 是工具安全执行器：统一执行超时控制、panic 恢复、输出截断、策略校验与审计落盘。
type Executor struct {
	registry  *Registry
	policy    *security.Policy
	audit     *security.AuditLogger
	approver  Approver
	timeout   time.Duration
	maxOutput int
	// approvalTimeout 是**人工审批自己的**等待上界，与 timeout（工具执行超时）
	// 是两件事，不能互相借用。
	approvalTimeout time.Duration
	// toolOut 是工具结果外置存储；nil = 关闭，退回纯截断行为。
	//
	// 可选而非必需：外置是优化，缺了它系统仍然正确（只是超限结果会被丢弃），
	// 不该因为它没装配上就让整条工具链不可用。
	toolOut *ToolOutStore

	// hooks 是工具执行前后介入的确定性钩子链（供内置插件内核等注册）。
	hooksMu sync.RWMutex
	hooks   []ToolHook
}

// defaultMaxOutput 是 maxOutput 的兜底默认值（构造与限幅两条路径共用同一个数）。
const defaultMaxOutput = 32 * 1024

// DefaultApprovalTimeout 审批默认等待上限。
//
// 定这个值的依据：审批要等真人读完 diff 再决定，所以必须容得下正常的思考时间；
// 但又必须明显短于「连接一直挂着」这种无主场景，否则一个被遗忘的审批卡片会
// 永久占住执行器与 goroutine（此前正是这个状态：审批只受调用方 ctx 约束，
// 而生产链路的 ctx 由 WebSocket 连接生命周期决定，没有 deadline）。
const DefaultApprovalTimeout = 15 * time.Minute

// NewExecutor 构造安全执行器。
func NewExecutor(registry *Registry, policy *security.Policy, audit *security.AuditLogger, approver Approver, timeout time.Duration, maxOutput int) *Executor {
	if timeout <= 0 {
		timeout = 120 * time.Second
	}
	if maxOutput <= 0 {
		maxOutput = defaultMaxOutput
	}
	return &Executor{
		registry:        registry,
		policy:          policy,
		audit:           audit,
		approver:        approver,
		timeout:         timeout,
		maxOutput:       maxOutput,
		approvalTimeout: DefaultApprovalTimeout,
	}
}

// SetApprovalTimeout 覆盖审批等待上限。<=0 时回落到 DefaultApprovalTimeout。
func (e *Executor) SetApprovalTimeout(d time.Duration) {
	if d <= 0 {
		d = DefaultApprovalTimeout
	}
	e.approvalTimeout = d
}

// Registry 返回底层工具注册中心。
func (e *Executor) Registry() *Registry { return e.registry }

// Timeout 返回工具执行的默认超时（单条工具可用 Schema 覆盖）。
func (e *Executor) Timeout() time.Duration { return e.timeout }

// Approver 返回当前的人工审批通道，可能为 nil（表示无法弹审批）。
func (e *Executor) Approver() Approver { return e.approver }

// ApprovalTimeout 返回审批等待上限。
func (e *Executor) ApprovalTimeout() time.Duration { return e.approvalTimeout }

// MaxOutput 返回输出截断阈值。
func (e *Executor) MaxOutput() int { return e.maxOutput }

// ToolOut 返回工具结果外置存储（nil = 未启用）。
func (e *Executor) ToolOut() *ToolOutStore { return e.toolOut }

// SetToolOut 装配工具结果外置存储。
//
// 为什么是「装配」而不是构造参数：外置只需要一个落盘根目录，与策略、审批、
// 审计都无关，塞进 NewExecutor 的七个参数里只会让那串参数更难读
// （它已经长到需要 role.go 专门解释其中两个了）。
func (e *Executor) SetToolOut(s *ToolOutStore) { e.toolOut = s }

// SetApprover 在服务启动后注入审批实现。
func (e *Executor) SetApprover(a Approver) { e.approver = a }

// Policy 返回当前安全策略引擎（供 /api/perm 查询与热切换）。
func (e *Executor) Policy() *security.Policy { return e.policy }

// Audit 返回底层审计日志器（可能为 nil）。
//
// 存在的理由：派生执行器时要能**继承真审计**。子智能体那套传的是 nil
// （pkg/agent/subagent.go），因为子任务的动作都由主智能体在别处留痕；
// 但目标模式的审查者会**自主执行命令**（起服务、跑测试），那些命令必须
// 进 audit.jsonl —— 否则「智能体自己跑了什么」无从追溯。
func (e *Executor) Audit() *security.AuditLogger { return e.audit }

// AddHook 追加一个工具生命周期钩子（线程安全）。
func (e *Executor) AddHook(h ToolHook) {
	if h == nil {
		return
	}
	e.hooksMu.Lock()
	e.hooks = append(e.hooks, h)
	e.hooksMu.Unlock()
}

// SetHooks 整体替换工具钩子链（线程安全）。
func (e *Executor) SetHooks(hooks []ToolHook) {
	e.hooksMu.Lock()
	cp := make([]ToolHook, 0, len(hooks))
	for _, h := range hooks {
		if h != nil {
			cp = append(cp, h)
		}
	}
	e.hooks = cp
	e.hooksMu.Unlock()
}

func (e *Executor) hooksSnapshot() []ToolHook {
	e.hooksMu.RLock()
	defer e.hooksMu.RUnlock()
	if len(e.hooks) == 0 {
		return nil
	}
	out := make([]ToolHook, len(e.hooks))
	copy(out, e.hooks)
	return out
}

// EffectiveSideEffect 返回本次调用的有效副作用等级（用于批并发分桶；未知工具按最严处理）。
func (e *Executor) EffectiveSideEffect(name string, args json.RawMessage) SideEffect {
	tool, ok := e.registry.Get(name)
	if !ok {
		return SideEffectDestructive
	}
	eff, declared := SideEffectFor(tool, args)
	if !declared {
		return SideEffectDestructive
	}
	return eff
}

// Evaluate 仅做安全判定，不执行工具。
func (e *Executor) Evaluate(name string, args json.RawMessage) Decision {
	return e.EvaluateCtx(context.Background(), name, args)
}

// EvaluateCtx 带上下文做安全判定（优先使用 SessionScope.Workspace 判越界），不执行工具。
func (e *Executor) EvaluateCtx(ctx context.Context, name string, args json.RawMessage) Decision {
	action := extractAction(name, args)
	tool, hasTool := e.registry.Get(name)
	effect := SideEffectDestructive.String()
	if hasTool {
		eff, declared := SideEffectFor(tool, args)
		if declared {
			effect = eff.String()
		}
	}
	d, reason := e.policy.EvaluateWithEffect(name, action, string(args), effect)
	if hasTool {
		d, reason, _ = e.escalate(ctx, tool, name, args, d, reason)
	}
	return Decision{Tool: name, Action: action, Decision: d, Reason: reason}
}

// decide 是 Execute 用的完整判定：策略引擎 + 按模式的越界处理，二者结论一致。
// 第三个返回值是「本次调用是否指向工作区之外」，Execute 用它决定要不要给这一次
// 执行注入围栏豁免（见 Execute 里 ScopeApproved 的两处注入）。
func (e *Executor) decide(ctx context.Context, tool Tool, name, action string, args json.RawMessage) (security.Decision, string, bool) {
	eff, declared := SideEffectFor(tool, args)
	effect := SideEffectDestructive.String()
	if declared {
		effect = eff.String()
	}
	d, reason := e.policy.EvaluateWithEffect(name, action, string(args), effect)
	return e.escalate(ctx, tool, name, args, d, reason)
}

// scopeNote 是越界时对用户披露的说明。
//
// ⚠️ 它必须出现在**每一次**越界审批的 reason 里。早先 escalate 在判定非 Allow 时
// 直接返回，于是默认配置（permission_mode=ask + write_file/edit_file/delete_file/
// run_command/web_* 都在 ask 规则里）下这些工具**先**拿到 Ask、越界检查压根没跑，
// 审批弹窗只说「命中规则：write_file」—— 用户完全看不出这一步要跳出工作区，
// 而批准后 ScopeApproved 又会让工具内部的 checkScope 一并跳过。
const scopeNote = "目标越出工作区范围，需人工审批（任何权限模式下越界访问都必须手动批准）"

// escalate 处理「目标越出工作区」的情况，按权限模式分流：
//   - auto（自主）：全部自动通过，不弹审批 —— 自主模式不请求人工确认；
//   - readonly（只读）：只读工具（含声明 IsReadOnly 的探索/搜索类工具）
//     区内外都放行；非只读工具维持拒绝，不升级为审批；
//   - 其余模式（ask 等）：越界强制升级为 Ask。
//
// 第三个返回值是「是否越界」，与「是否放行」**刻意分开**：前者决定要不要给这一次
// 执行注入围栏豁免，后者只决定策略结论。
//
// Deny 维持原判（黑名单优先级最高，审批不能解锁）。
//
// ⚠️ 越界检查**必须对任何 incoming decision 都跑**。早先写成
// `if d != Allow { return }`，而默认配置下危险的那批工具本来就是 Ask ——
// 于是 ScopeChecker 从未被问，越界披露与围栏收紧双双失效。
func (e *Executor) escalate(ctx context.Context, tool Tool, name string, args json.RawMessage, d security.Decision, reason string) (security.Decision, string, bool) {
	outOfScope := IsOutsideScope(ctx, tool, args)
	if !outOfScope {
		return d, reason, false
	}
	if d == security.Deny {
		return d, reason, true
	}
	switch e.policy.Mode() {
	case security.ModeAuto:
		// 自主模式不弹审批：放行本次调用，Execute 会一并注入围栏豁免。
		return security.Allow, "自主模式自动放行（越界访问不再请求审批）", true
	case security.ModeReadOnly:
		// 只认工具**自己**的声明，不看名字。
		//
		// 早先这里查 security.IsReadOnlyTool(name) —— 一张按名字硬编码的表。
		// 两个方向都出过事：声明了只读但不在表里的 find_files / web_fetch
		// 被误拒；只在表里却没有任何声明的 git_status / git_log 被凭名字放行，
		// 而工具名是插件/MCP 可控的。
		//
		// 未声明 = 不知道 = 拒绝。这是 fail-closed，也是「漏实现」不再是
		// 静默降级的关键。
		if meta, ok := MetadataOf(tool); ok && meta.SideEffect == SideEffectNone {
			return security.Allow, "只读模式放行只读工具：" + name, true
		}
		return security.Deny, "只读模式禁止非只读工具：" + name, true
	default:
		if d == security.Allow {
			return security.Ask, scopeNote, true
		}
		// 原本就是 Ask（多半命中了 ask 规则）：**并入**越界说明而不是丢掉原原因。
		// 两段都在弹窗里，用户既知道「为什么需要审批」，也知道「它要跳出工作区」。
		return security.Ask, reason + "；" + scopeNote, true
	}
}

// Execute 按安全策略执行一次工具调用（ExecuteRecord 的兼容包装）。
func (e *Executor) Execute(ctx context.Context, name string, args json.RawMessage) (*ToolResult, error) {
	rec, err := e.ExecuteRecord(ctx, "", name, args, nil)
	if rec == nil {
		return Err("工具无返回"), err
	}
	return rec.Result, err
}

// ExecuteRecord 执行一次工具调用并返回权威 ExecutionRecord。
// 策略判定与 Diff 预览只执行一次，onBeforeRun 在判定完成、进入审批/执行前回调，
// 使界面事件、审批卡片与实际执行看到同一份决策快照，彻底消除双重判定。
func (e *Executor) ExecuteRecord(ctx context.Context, callID, name string, args json.RawMessage, onBeforeRun func(*ExecutionRecord)) (*ExecutionRecord, error) {
	start := time.Now()
	rec := &ExecutionRecord{
		ToolCallID: callID,
		ToolName:   name,
		Args:       args,
		SideEffect: SideEffectDestructive,
	}
	if sc, ok := SessionFrom(ctx); ok {
		rec.SessionID = sc.SessionID
		rec.Step = sc.Step
		rec.ModelID = sc.ModelID
	}
	if id, _, ok := SubagentIdentityFrom(ctx); ok {
		rec.AgentID = id
	}

	tool, ok := e.registry.Get(name)
	if !ok {
		rec.Decision = security.Deny
		rec.Reason = "未知工具"
		rec.Result = Err("未知工具: %s", name)
		rec.DurationMs = time.Since(start).Milliseconds()
		return rec, nil
	}

	if eff, declared := SideEffectFor(tool, args); declared {
		rec.SideEffect = eff
	}
	rec.Action = extractAction(name, args)
	rec.Decision, rec.Reason, rec.OutOfScope = e.decide(ctx, tool, name, rec.Action, args)

	// 前置工具钩子：允许在判定后进一步收紧（Deny / ForceAsk）或原地调整参数；
	// 已是 Deny 的调用不可被钩子降级放行。
	hooks := e.hooksSnapshot()
	for _, h := range hooks {
		act, hookReason := h.BeforeTool(ctx, rec)
		if act == HookDeny {
			rec.Decision = security.Deny
			if strings.TrimSpace(hookReason) != "" {
				rec.Reason = hookReason
			} else if rec.Reason == "" {
				rec.Reason = "操作被前置钩子拒绝"
			}
			break
		}
		if act == HookForceAsk && rec.Decision == security.Allow {
			rec.Decision = security.Ask
			if strings.TrimSpace(hookReason) != "" {
				rec.Reason = hookReason
			}
		}
	}
	// 钩子可能更新了 rec.Args，统一以 rec.Args 作为后续预览与执行的入参。
	args = rec.Args

	// 一次性计算 unified diff 与统计：同时服务于前端工具卡片和审批弹窗。
	var rawDiff string
	var diffErr error
	if dpc, ok := tool.(DiffProviderCtx); ok {
		rawDiff, diffErr = dpc.PreviewDiffCtx(ctx, args)
	} else if dp, ok := tool.(DiffProvider); ok {
		rawDiff, diffErr = dp.PreviewDiff(args)
	}
	if diffErr == nil && rawDiff != "" {
		rec.Diff, rec.DiffStats = computeDiffStats(rawDiff)
	}

	if onBeforeRun != nil {
		onBeforeRun(rec)
	}

	writeAudit := func(success bool, errMsg string) {
		rec.DurationMs = time.Since(start).Milliseconds()
		entry := security.AuditEntry{
			SessionID:  rec.SessionID,
			AgentID:    rec.AgentID,
			ModelID:    rec.ModelID,
			Step:       rec.Step,
			ToolCallID: rec.ToolCallID,
			Tool:       rec.ToolName,
			Action:     rec.Action,
			Decision:   string(rec.Decision),
			Approved:   rec.Approved,
			Success:    success,
			Error:      errMsg,
			DurationMs: rec.DurationMs,
		}
		if aerr := e.audit.Log(entry); aerr != nil {
			rec.AuditErr = aerr
			logx.Errorf("审计日志写入失败（会话=%s 工具=%s）：%v", rec.SessionID, rec.ToolName, aerr)
		}
	}
	runAfterHooks := func() {
		for _, h := range hooks {
			h.AfterTool(ctx, rec)
		}
	}

	switch rec.Decision {
	case security.Deny:
		rec.Result = Err("操作被安全策略拒绝：%s", rec.Reason)
		writeAudit(false, "denied")
		runAfterHooks()
		return rec, nil

	case security.Ask:
		approver := e.approver
		if a, ok := ApproverFrom(ctx); ok && a != nil {
			approver = a
		}
		if approver == nil {
			rec.ApprovalErr = "no-approver"
			rec.Result = Err("该操作需要人工审批，但当前无可用审批通道")
			writeAudit(false, "no-approver")
			runAfterHooks()
			return rec, nil
		}
		req := ApprovalRequest{
			Tool:   name,
			Action: rec.Action,
			Reason: rec.Reason,
			Detail: string(args),
			Diff:   rec.Diff,
		}
		if id, mode, ok := SubagentIdentityFrom(ctx); ok {
			req.SubagentID = id
			req.SubagentMode = mode
		}
		approvalTimeout := e.approvalTimeout
		if approvalTimeout <= 0 {
			approvalTimeout = DefaultApprovalTimeout
		}
		actx, cancelApproval := context.WithTimeout(ctx, approvalTimeout)
		approved, err := approver.RequestApproval(actx, req)
		timedOut := errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil
		cancelApproval()
		if err != nil {
			rec.ApprovalErr = err.Error()
			if timedOut {
				rec.Result = Err("请求操作审批超时（超过 %s 无人处理，该操作未执行）", approvalTimeout)
			} else {
				rec.Result = Err("%s", errs.FriendlyOr("请求操作审批", err))
			}
			writeAudit(false, "approval-error: "+err.Error())
			runAfterHooks()
			return rec, nil
		}
		rec.Approved = &approved
		if !approved {
			rec.ApprovalErr = "rejected"
			rec.Result = Err("用户拒绝了该操作")
			writeAudit(false, "rejected")
			runAfterHooks()
			return rec, nil
		}
		if rec.OutOfScope {
			ctx = WithScopeApproved(ctx)
		}
	}

	if rec.OutOfScope && rec.Decision == security.Allow {
		ctx = WithScopeApproved(ctx)
	}

	res, err := e.run(ctx, tool, args)
	if err != nil {
		if res != nil {
			rec.Result = e.truncate(ctx, res)
		} else {
			rec.Result = Err("%s", errs.FriendlyOr("执行工具 "+name, err))
		}
		writeAudit(false, err.Error())
		runAfterHooks()
		return rec, nil
	}
	res = e.truncate(ctx, res)
	rec.Result = res
	runAfterHooks()

	res = rec.Result
	success := res == nil || res.Success
	errMsg := ""
	if res != nil && !res.Success {
		errMsg = res.Error
	}
	writeAudit(success, errMsg)
	return rec, nil
}

type runOutcome struct {
	res *ToolResult
	err error
}

// timeoutFor 决定本次执行的兜底超时。
//
// 默认对所有工具都是 e.timeout（120s）。工具若实现 TimeoutPolicy，可以按入参
// 申请更长的阈值 —— 目前只有 goal_verify 需要：它一次调用内部要跑一整轮审查者
// 子智能体（多次 LLM 往返，还可能起服务等它起来），120s 必然砍断。
//
// 三条纪律：
//   - 只允许**放宽**，不允许收紧。收紧留给工具自己（轮数/步数），
//     统一在这里收紧会让「默认 120s 防失控」这条兜底被单个工具悄悄拆掉。
//   - 拿不到正数就回落默认值，不返回 0 —— context.WithTimeout(0) 是立即超时，
//     一次误判就会让工具秒失败，比超时更难查。
//   - cctx 仍然派生自 ctx，用户点停止照样立刻中断（见 TimeoutPolicy 的注释）。
func (e *Executor) timeoutFor(tool Tool, args json.RawMessage) time.Duration {
	tp, ok := tool.(TimeoutPolicy)
	if !ok {
		return e.timeout
	}
	d := tp.ToolTimeout(args)
	if d <= 0 {
		return e.timeout
	}
	if d < e.timeout {
		return e.timeout
	}
	return d
}

// run 在独立 goroutine 中执行工具，实现超时控制与 panic 恢复。
func (e *Executor) run(ctx context.Context, tool Tool, args json.RawMessage) (*ToolResult, error) {
	cctx, cancel := context.WithTimeout(ctx, e.timeoutFor(tool, args))
	defer cancel()

	ch := make(chan runOutcome, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				ch <- runOutcome{res: Err("工具执行 panic: %v", r)}
			}
		}()
		res, err := tool.Execute(cctx, args)
		ch <- runOutcome{res: res, err: err}
	}()

	select {
	case out := <-ch:
		return out.res, out.err
	case <-cctx.Done():
		return Err("工具执行超时或被取消"), cctx.Err()
	}
}

// truncatedEnvelope 是大结果被限幅时的**合法 JSON 替身**。
//
// 为什么不能沿用「按字节硬切 + 拼一句提示」：结构化结果硬切出来的是半个对象
// （`{"a":1,"b":[1,2,`），引号与括号都不闭合。模型拿到的内容在语法上就是坏的，
// 它一旦把这段抄进下一次 tool_call 的 arguments，上游 json.Unmarshal 直接失败。
// AGENTS.md 硬规则 6 要求：超限时**输出必须仍是合法 JSON**。
type truncatedEnvelope struct {
	Truncated     bool   `json:"truncated"`
	OriginalBytes int    `json:"original_bytes"`
	Preview       string `json:"preview"`
	Hint          string `json:"hint,omitempty"`
}

const truncateHint = "结果过大已被限幅。请缩小范围（更窄的 pattern / 更小的目录 / 更少的结果条数）后重试。"

// truncate 对超大输出做限幅，避免撑爆上下文。
//
// 三条纪律：
//  1. **绝不按字节硬切结构化结果** —— 切出来的非法 JSON 比超限更糟。
//     超限就换成一个合法的信封，preview 只是给人看的线索。
//  2. 纯文本结果保留原形态。截断后的字符串作为 JSON 字符串值仍然合法，
//     而且 read_file 这类工具的输出形态不能因为兜底逻辑而改变
//     （有测试钉住，见 executor_truncate_test.go）。
//  3. 这是**兜底**。大结果该由工具自己分页/限流 —— 见 read_file 的
//     maxReadBytes 注释：工具不收尾，执行器硬切会让模型拿着残本重写文件。
//
// 超过 spillThreshold 时**先外置再限幅**（见 spill.go）：外置时内容零丢失，
// 只有外置不可用/失败才落到下面的硬切。外置不可用是常态而非异常 ——
// 单测里绝大多数用例都没装配存储，而那条路径必须与改动前逐字节一致。
func (e *Executor) truncate(ctx context.Context, res *ToolResult) *ToolResult {
	if res == nil {
		return res
	}
	max := e.maxOutput
	if max <= 0 {
		max = defaultMaxOutput
	}
	sessionID := ""
	if sc, ok := SessionFrom(ctx); ok {
		sessionID = sc.SessionID
	}

	// ① 纯文本：形态不变，只在尾部挂标记。
	if s, ok := res.Data.(string); ok {
		if len(s) <= max {
			return res
		}
		if e.toolOut.ShouldSpill(s) {
			if ref, preview, ok := e.toolOut.Store(sessionID, s); ok {
				e.noteSpill(res, ref)
				res.Data = preview
				return res
			}
		}
		res.Data = truncateString(s, max) + fmt.Sprintf("\n... [输出已截断，原始长度 %d 字节]", len(s))
		return res
	}

	// ② 结构化：未超限原样返回（Data==nil 的失败结果也走这里）。
	raw, err := json.Marshal(res.Data)
	if err != nil || len(raw) <= max {
		return res
	}

	// ③ 超限：结构化结果同样优先外置 —— 外置的是**完整 JSON**，
	// 预览只是给人看的线索，回取时拿到的是原样。
	if e.toolOut.ShouldSpill(string(raw)) {
		if ref, preview, ok := e.toolOut.Store(sessionID, string(raw)); ok {
			e.noteSpill(res, ref)
			env, mErr := json.Marshal(map[string]any{
				"spilled": true, "id": ref.ID, "bytes": ref.Bytes,
				"lines": ref.Lines, "preview": preview,
				"hint": "完整内容未丢失，用 tool_result_read(id, start_line) 分段读取；不要凭预览猜测。",
			})
			if mErr == nil {
				res.Data = json.RawMessage(env)
				return res
			}
			// 理论上不可达（全是基础类型）。真发生就退回下面的硬切信封，
			// 绝不能把未经转义的 preview 直接塞进 Data —— 那会产出非法 JSON。
		}
	}

	// ④ 兜底：换成合法 JSON 替身。
	//
	// preview 取原文**前缀** —— 结构化结果的信息密度在开头（首条命中、首个错误）。
	//
	// 预算只给一半：preview 是 JSON 文本的切片，里面的 " 和 \ 在内嵌进外层 JSON
	// 时还要再转义一次，膨胀可达约 2 倍。给满预算会二次超限。
	env := truncatedEnvelope{
		Truncated:     true,
		OriginalBytes: len(raw),
		Hint:          truncateHint,
	}
	env.Preview = truncateString(string(raw), max/2)
	out, mErr := json.Marshal(env)
	if mErr == nil && len(out) > max {
		// 一次回砍必然够：转义只会把字节变长、不会变短，
		// 所以砍掉 N 个成品字节至少让成品少 N 字节。
		if over := len(out) - max; over < len(env.Preview) {
			env.Preview = truncateString(env.Preview, len(env.Preview)-over)
		} else {
			env.Preview = ""
		}
		out, mErr = json.Marshal(env)
	}
	if mErr != nil {
		// 理论上不可达（struct 全是基础类型）。真发生也不能放行超限内容，
		// 退到一个手写的定长合法 JSON。
		res.Data = json.RawMessage(
			fmt.Sprintf(`{"truncated":true,"original_bytes":%d,"preview":"","hint":%q}`,
				len(raw), truncateHint))
		return res
	}
	res.Data = json.RawMessage(out)
	return res
}

// noteSpill 把外置句柄记进结果元数据。
//
// 目的有两个：界面能显示「已外置，可回取」，以及将来若有按 id 清理/导出的
// 需求不必改截断逻辑。元数据是既有字段（ToolResult.Metadata），不新增概念。
func (e *Executor) noteSpill(res *ToolResult, ref ToolOutRef) {
	if res.Metadata == nil {
		res.Metadata = map[string]any{}
	}
	res.Metadata["tool_out"] = map[string]any{
		"id": ref.ID, "bytes": ref.Bytes, "lines": ref.Lines,
	}
}

// truncateString 在 rune 边界安全截断字符串。
func truncateString(s string, max int) string {
	if len(s) <= max {
		return s
	}
	cut := max
	for cut > 0 && !isRuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

func isRuneStart(b byte) bool { return b&0xC0 != 0x80 }

// extractAction 从参数中提取语义动作（命令 / 路径等），用于安全判定。
func extractAction(name string, args json.RawMessage) string {
	var m map[string]any
	if err := json.Unmarshal(args, &m); err != nil {
		return name
	}
	for _, k := range []string{"command", "path", "file_path", "pattern", "query"} {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return v
		}
	}
	return name
}
