// Package agent 实现 Agent 核心引擎：ReAct 循环、上下文管理与会话历史。
package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"sync"
	"sync/atomic"

	"codeforge/config"
	"codeforge/pkg/errs"
	"codeforge/pkg/llm"
	"codeforge/pkg/logx"
	"codeforge/pkg/plugins"
	"codeforge/pkg/skills"
	"codeforge/pkg/store"
	"codeforge/pkg/tools"
)

// 事件类型（推送给前端）。
const (
	EventUser        = "user"
	EventStep        = "step"
	EventText        = "text"
	EventToolPending = "tool_pending" // 工具调用参数流式生成中（尚未执行）
	EventToolCall    = "tool_call"
	EventToolResult  = "tool_result"
	EventHitlRequest = "hitl_request"
	EventRetry       = "retry"    // 上游瞬时故障自动重试中
	EventCompress    = "compress" // 上下文超阈值，已自动摘要压缩
	EventEdit        = "edit"     // 历史被编辑重发截断（前端据此丢弃下方旧内容）
	EventSteer       = "steer"    // 运行中收到的转向指令已并入上下文（下一个步骤边界生效）
	EventRewind      = "rewind"   // 文件已按检查点回滚
	EventInfo        = "info"     // 一般性提示（纯告知，不改变任何状态）
	EventDone        = "done"
	EventError       = "error"
	// EventWarn 是**本轮没能完成、但不是用户的错**的提示（目前只有限流）。
	//
	// 为什么不用 EventError：error 帧在前端会做一串「收尾」动作 ——
	// 清运行视觉、折叠原因、删乐观气泡。限流恰恰**不该**这么狠：
	// 用户的问题还挂在界面上、什么都没产出，删掉乐观气泡等于让那句话凭空消失。
	// 而红色报错又会让人以为是自己那句提问写错了。
	//
	// 语义差异（前端据此区分呈现）：
	//   error —— 请求本身有问题（格式错、鉴权失败），改了才能好；
	//   warn  —— 稍后重试就好（被限流），现在无需改动任何东西。
	EventWarn = "warn"
)

// Event 是 Agent 推送给前端的统一事件。
type Event struct {
	Type string `json:"type"`
	// SessionID 是本事件所属的会话。
	//
	// ⚠️ 它由 WS 层在 emit 闭包里统一填写（见 ws_handler.run），Agent 自己不填。
	// 之前 Event 没有这个字段，于是前端**无法判断一帧事件是不是当前视图的**：
	// `case 'history'` 只能无条件重建视图，而 `ws_handler` 在 EventEdit 时会
	// **主动**补一帧 history（非请求触发）—— 运行中切会话的话，那一帧会把
	// 整屏拽回旧会话（loadSession 是允许运行中调用的）。
	SessionID   string            `json:"session_id,omitempty"`
	ModelID     string            `json:"model_id,omitempty"`
	Seq         int64             `json:"event_seq,omitempty"`
	Step        int               `json:"step,omitempty"`
	Text        string            `json:"text,omitempty"`
	ToolCallID  string            `json:"tool_call_id,omitempty"`
	ToolName    string            `json:"tool_name,omitempty"`
	ToolInput   json.RawMessage   `json:"tool_input,omitempty"`
	Decision    string            `json:"decision,omitempty"`
	Reason      string            `json:"reason,omitempty"`
	Result      *tools.ToolResult `json:"result,omitempty"`
	Error       string            `json:"error,omitempty"`
	Attempt     int               `json:"attempt,omitempty"`      // 重试类事件：即将进行的第几次尝试（1-based）
	MaxAttempts int               `json:"max_attempts,omitempty"` // 重试类事件：含首次请求在内的总尝试次数
	DiffStats   *DiffStats        `json:"diff_stats,omitempty"`   // 编辑类工具的 +/- 行数（供前端绿增红减展示）
	Diff        string            `json:"diff,omitempty"`         // 编辑类工具的 unified diff（供前端「点击查看改动位置」）
	Compress    *CompressInfo     `json:"compress,omitempty"`     // 上下文压缩明细（仅 EventCompress 携带）
	Rewind      *RewindResult     `json:"rewind,omitempty"`       // 文件回滚结果（仅 EventRewind 携带）
}

// DiffStats 是一次文件编辑的行数统计。
type DiffStats struct {
	Added   int `json:"added"`   // 新增行数（+）
	Removed int `json:"removed"` // 删除行数（-）
}

// CompressInfo 描述一次自动上下文压缩的结果。
type CompressInfo struct {
	Summarized  int    `json:"summarized"`       // 累计被摘要覆盖的消息条数
	Added       int    `json:"added"`            // 本次新并入摘要的条数
	Before      int    `json:"before"`           // 压缩前「实际送模」估算 tokens
	After       int    `json:"after"`            // 压缩后「实际送模」估算 tokens
	Budget      int    `json:"budget"`           // 触发压缩的预算（阈值）
	Window      int    `json:"window"`           // 模型上下文窗口（0 = 未配置）
	Incremental bool   `json:"incremental"`      // 是否在既有摘要基础上增量合并
	Degraded    bool   `json:"degraded"`         // 摘要不可用，已回退机械压缩
	Reason      string `json:"reason,omitempty"` // 回退原因（Degraded 时）
}

// diffPreviewMaxLines 是随 tool_call 事件下发的 diff 行数上限。
//
// 整份文件重写时 diff 可能上千行，不能无上限地塞进 WS 帧；超出部分截断并**明确标注**，
// 而不是静默丢掉（用户点开面板时要看得出「这里还有更多」）。
const diffPreviewMaxLines = 400

// previewFor 对支持 PreviewDiff 的工具调用算出 unified diff 与 +/- 统计。
//
// 一次算两用：统计供卡片的「+N/-M」徽标，diff 文本供「点击查看改动位置」的面板。
// 此前只留统计、把已经算好的 diff 丢掉，于是想看改动就得让前端再猜一次
// （2026-09-22：卡片只显示「运行 xxx」，鼠标放上去是一堆原始参数）。
//
// 返回 (diff, stats)；该工具不支持 diff 或本次无差异时返回 ("", nil)。
func (a *Agent) previewFor(tc llm.ToolCall) (string, *DiffStats) {
	tool, ok := a.registry.Get(tc.Name)
	if !ok {
		return "", nil
	}
	dp, ok := tool.(tools.DiffProvider)
	if !ok {
		return "", nil
	}
	diff, err := dp.PreviewDiff(tc.Input)
	if err != nil || diff == "" {
		return "", nil
	}
	st := &DiffStats{}
	for _, line := range strings.Split(diff, "\n") {
		switch {
		case strings.HasPrefix(line, "+") && !strings.HasPrefix(line, "+++"):
			st.Added++
		case strings.HasPrefix(line, "-") && !strings.HasPrefix(line, "---"):
			st.Removed++
		}
	}
	return clipDiff(diff, diffPreviewMaxLines), st
}

// clipDiff 按行数截断 diff；被截掉时补一行说明，绝不静默丢内容。
func clipDiff(diff string, maxLines int) string {
	if maxLines <= 0 {
		return diff
	}
	lines := strings.Split(diff, "\n")
	if len(lines) <= maxLines {
		return diff
	}
	kept := make([]string, 0, maxLines+1)
	kept = append(kept, lines[:maxLines]...)
	kept = append(kept, fmt.Sprintf("…（改动过大，仅显示前 %d 行；完整内容请直接打开该文件查看）", maxLines))
	return strings.Join(kept, "\n")
}

// Emitter 是事件发送回调。
type Emitter func(Event)

// Agent 是 ReAct 主循环引擎。
type Agent struct {
	cfg         config.AgentConfig
	maxSteps    atomic.Int64
	executor    *tools.Executor
	registry    *tools.Registry
	history     *History
	memoryStore *store.Store // 用户记忆存储（与 History 共用同一 SQLite 库）

	// rtMu 守护「运行期可替换」的状态：provider / llmCfg / workDir / builtinOn。
	//
	// 这四者都由设置页的 HTTP 处理器热更新（应用模型 → SetProvider + SetLLMConfig；
	// 切换工作区 → SetWorkDir；切换内置插件开关 → Set*Enabled），而运行中的循环会
	// 在同一个进程里读它们（provider.Stream、请求参数、System Prompt 组装、
	// 技能与记忆的落盘路径）。没有这把锁的后果与 History.cache 同级：
	// builtinOn 是 map，设置页切一下插件开关撞上运行中的提示词组装就是
	// `fatal error: concurrent map read and map write`，整个进程直接死、无法 recover；
	// provider 是接口值（两字宽），撕裂读会让 Stream 调到野指针上。
	//
	// 写者只有 Set* 系列，读者一律走下面的快照方法（llmCfgSnapshot /
	// providerSnapshot / WorkDir / builtinOnSnapshot），**不要直接读字段**。
	//
	// 注：subMu / exposeMu 是同因的旧锁（各自只守一个字段），新加的热更新字段
	// 请统一挂到 rtMu，不要再开第三把。
	rtMu sync.RWMutex

	provider       llm.Provider                  // 见 rtMu
	workDir        string                        // 见 rtMu
	llmCfg         config.LLMConfig              // 请求参数（MaxTokens/Temperature 等），见 rtMu
	builtinOn      map[string]bool               // 内置插件启用表（key = 插件 ID），见 rtMu
	modelPool      *llm.ModelPool                // 进程级模型热池（按 modelID 独立缓存 Provider），见 rtMu
	mediaAdapter   MediaAdapter                  // 跨模型切换时的可选媒体转译回调，见 rtMu
	pluginReg      *plugins.Registry             // 内置插件内核 v2 注册表（含 Prompt/TurnHook/ToolHook），见 rtMu
	skillEngine    *skills.Engine                // 四层技能引擎 v2，见 rtMu
	onTitleUpdated func(sessionID, title string) // 首次请求静默更新会话标题后的通知回调，见 rtMu
	autoTitle      atomic.Bool                   // 是否启用首次请求静默自动命名

	// 子智能体运行策略（并发上限 / 能力限制），设置页可热更新；
	// nil 表示使用 DefaultSubagentPolicy()。用锁保护是因为它会在
	// Agent 运行期间被 HTTP 处理器改写，而子智能体调度是并发的。
	subMu          sync.RWMutex
	subagentPolicy *SubagentPolicy

	// contextWindow 是当前生效模型的输入上下文窗口（tokens，来自模型库的
	// CtxIn 字段），0 表示未知（此时压缩线回退 agent.context_token_budget）。
	// 由 HTTP 处理器在模型应用时改写、由运行中的循环读取，故用原子量。
	contextWindow atomic.Int64

	// exposure 决定「每一轮 LLM 能看到哪些工具」（工具可见面过滤）。
	// nil = 暴露全部（等价于不设置）。只影响 Tools 定义下发，不改变
	// 工具的注册、执行、权限与审计链路。用锁保护因为它可能在 Agent
	// 运行期间被配置热更新改写，而 runLoop 是并发的。
	// 安全边界：Exposure 只回答「模型能不能收到这个工具的定义」（收不到
	// 自然就不会去调用）；「模型实际上能执行什么」由 Executor 的 Policy/
	// HITL 判定 —— 隐藏 ≠ 禁止执行，若需隐藏即禁用应在 Executor 层加规则。
	exposeMu sync.RWMutex
	exposure func(name string) bool

	// promptOverride 非空时**整体替换**系统提示词的基础部分（见 systemPrompt）。
	// 只给「角色完全不同的子智能体」用 —— 目标模式的审查者不是「主智能体 +
	// 一点额外约束」，而是一个独立 judge。
	//
	// 刻意**不加锁**、只能在 child 尚未共享时写死：目前唯一使用者是
	// newGoalVerifier（建好即设，之后只被它自己那个 goroutine 用）。
	// 与 subagent.go 里 child.builtinOn 同一档约定 —— 那种「建好即写」是安全的；
	// 真正需要持锁的是会被设置页并发写的字段（那才是 rtMu 的由来）。
	promptOverride string

	// 中途转向（steering）：按会话暂存「运行中新收到的用户指令」，
	// 在下一个步骤边界并入历史。见 steer.go。
	// 三个字段都由 runMu 保护；map 延迟建表，因为部分调用方直接构造 Agent 字面量。
	runMu   sync.Mutex
	running map[string]bool
	steers  map[string]*steerQueue
}

// New 构造 Agent 引擎。llmCfg 提供请求级参数（MaxTokens/Temperature），
// 与 AgentConfig（循环行为）分开传：前者随「应用/保存」模型热切换更新。
func New(cfg config.AgentConfig, llmCfg config.LLMConfig, provider llm.Provider, executor *tools.Executor, history *History, workDir string) *Agent {
	a := &Agent{
		cfg:      cfg,
		llmCfg:   llmCfg,
		provider: provider,
		executor: executor,
		registry: executor.Registry(),
		history:  history,
		workDir:  workDir,
	}
	a.SetMaxSteps(cfg.MaxSteps)
	return a
}

func (a *Agent) SetMaxSteps(n int) { a.maxSteps.Store(int64(n)) }

func (a *Agent) MaxSteps() int { return int(a.maxSteps.Load()) }

// SetLLMConfig 热更新请求参数（MaxTokens/Temperature 等，随模型应用/保存切换）。
func (a *Agent) SetLLMConfig(c config.LLMConfig) {
	a.rtMu.Lock()
	a.llmCfg = c
	a.rtMu.Unlock()
}

// llmCfgSnapshot 返回请求参数的快照。
//
// 取值必须成对：MaxTokens 与 Temperature 要来自**同一个**配置版本，
// 逐字段读两次会读到两次热更新的中间态（比如新模型的输出上限配旧模型的温度）。
func (a *Agent) llmCfgSnapshot() config.LLMConfig {
	a.rtMu.RLock()
	defer a.rtMu.RUnlock()
	return a.llmCfg
}

// History 返回会话历史管理器。
func (a *Agent) History() *History { return a.history }

// SetProvider 热替换 LLM 适配器（用于前端修改配置后即时生效）。
func (a *Agent) SetProvider(p llm.Provider) {
	a.rtMu.Lock()
	a.provider = p
	a.rtMu.Unlock()
}

// providerSnapshot 返回当前 LLM 适配器。
//
// 必须整体取接口值：接口是「类型指针 + 数据指针」两字宽，边写边读会撕裂成
// 一个不存在的组合，Stream 调用随之崩在野指针上。取值只做一次，别在同一个
// 请求里读两遍（中途被热替换会让两次调用落到不同适配器上）。
func (a *Agent) providerSnapshot() llm.Provider {
	a.rtMu.RLock()
	defer a.rtMu.RUnlock()
	return a.provider
}

// SetWorkDir 热切换工作目录（用于前端切换工作区后即时生效）。
func (a *Agent) SetWorkDir(dir string) {
	a.rtMu.Lock()
	a.workDir = dir
	a.rtMu.Unlock()
}

// SetSubagentPolicy 热更新子智能体运行策略（设置 → 子智能体改动即时生效）。
// 策略会在下一个子智能体被创建 / 下一次委派校验时生效。
func (a *Agent) SetSubagentPolicy(p SubagentPolicy) {
	p = p.Normalize()
	a.subMu.Lock()
	a.subagentPolicy = &p
	a.subMu.Unlock()
}

// SubagentPolicy 返回当前子智能体运行策略（未设置时返回默认策略）。
func (a *Agent) SubagentPolicy() SubagentPolicy {
	a.subMu.RLock()
	defer a.subMu.RUnlock()
	if a.subagentPolicy == nil {
		return DefaultSubagentPolicy()
	}
	return *a.subagentPolicy
}

// WorkDir 返回当前默认工作目录（未绑定工作区的会话与界面默认视图回退项）。
// 切工作区会在运行期间改写它，因此取值要持锁（读者一律走这里）。
func (a *Agent) WorkDir() string {
	a.rtMu.RLock()
	defer a.rtMu.RUnlock()
	return a.workDir
}

// workDirFor 返回该会话的有效工作目录：优先取会话自身绑定的 Workspace，空时回退默认 WorkDir。
func (a *Agent) workDirFor(sess *Session) string {
	if sess != nil {
		if ws := strings.TrimSpace(sess.WorkspaceSnapshot()); ws != "" {
			return ws
		}
	}
	return a.WorkDir()
}

// workDirForSessionID 按会话 ID 解析有效工作目录。
func (a *Agent) workDirForSessionID(sessionID string) string {
	if sessionID != "" && a.history != nil {
		if sess, ok := a.history.Get(sessionID); ok {
			if ws := strings.TrimSpace(sess.WorkspaceSnapshot()); ws != "" {
				return ws
			}
		}
	}
	return a.WorkDir()
}

// workDirFromCtx 从工具执行上下文解析有效工作目录（SessionScope.Workspace → 会话绑定 → 默认 WorkDir）。
func (a *Agent) workDirFromCtx(ctx context.Context) string {
	if ctx != nil {
		if sc, ok := tools.SessionFrom(ctx); ok {
			if ws := strings.TrimSpace(sc.Workspace); ws != "" {
				return ws
			}
			if sc.SessionID != "" {
				return a.workDirForSessionID(sc.SessionID)
			}
		}
	}
	return a.WorkDir()
}

// SetExposure 设定工具可见面过滤：pick 返回 true 的工具会被下发给 LLM，
// false 的工具隐藏（模型收不到定义，通常也不会去调用）。nil 恢复为暴露全部。
// 注意：隐藏只影响「可见面」，不等于禁止执行 —— 执行放行由 Executor/Policy
// 判定。只改变每轮 Tools 定义，不改变注册/执行/权限/审计链路。
func (a *Agent) SetExposure(pick func(name string) bool) {
	a.exposeMu.Lock()
	a.exposure = pick
	a.exposeMu.Unlock()
}

// exposureFn 返回当前工具可见面过滤（nil = 暴露全部）。返回的函数引用
// 在多次调用间可能被 SetExposure 替换，属预期：每次 runLoop 取一次。
// 只读路径直接内联函数值（无 CLOSURE 开销），不需要复制接口的全部字段。
func (a *Agent) exposureFn() func(name string) bool {
	a.exposeMu.RLock()
	defer a.exposeMu.RUnlock()
	return a.exposure
}

// SetContextWindow 设置当前生效模型的输入上下文窗口（tokens，来自模型库条目
// 的 ctx_in 字段）。传 0 表示未知，压缩线回退 agent.context_token_budget。
// 模型热切换（设置页「应用」）后由服务端同步，压缩阈值随之即时生效。
func (a *Agent) SetContextWindow(n int) {
	if n < 0 {
		n = 0
	}
	a.contextWindow.Store(int64(n))
}

// ContextWindow 返回当前生效模型的上下文窗口（0 = 未知）。
func (a *Agent) ContextWindow() int { return int(a.contextWindow.Load()) }

// inputWindow 返回「可供输入使用的窗口」（tokens）。
//
// 必须先从模型窗口里扣掉输出预留：一次请求的总量是「输入 + 输出」，
// 而压缩线只管住输入。若按窗口的 95% 直接当输入预算，在
// 「窗口 262144、输出上限 131072」这类配置下会算出 249k 输入，
// 加上输出必然超窗 —— 压缩反而变成了超窗的帮凶。
//
// 预留 = min(输出上限, 窗口/2)：至少保证输入占一半窗口，
// 避免输出上限设得比窗口还大时把输入挤成 0。
func (a *Agent) inputWindow() int {
	w := a.ContextWindow()
	if w <= 0 {
		return 0
	}
	reserve := a.llmCfgSnapshot().MaxTokens
	if reserve <= 0 {
		reserve = summaryFallbackMaxTokens
	}
	if limit := w / 2; reserve > limit {
		reserve = limit
	}
	return w - reserve
}

// ContextReserve 返回为「输出」预留的 token 数（0 表示窗口未知）。
// 供前端明细解释「压缩线为什么小于模型窗口」。
func (a *Agent) ContextReserve() int {
	w := a.ContextWindow()
	if w <= 0 {
		return 0
	}
	return w - a.inputWindow()
}

// compressBudget 返回上下文压缩的触发线（tokens）。
//
// 优先按模型窗口算：(窗口 − 输出预留) × context_compress_ratio（缺省 0.95），
// 即「可用输入空间的占用达到 95% 就自动摘要压缩」。
// 模型窗口未知时回退到 agent.context_token_budget（缺省 120000），
// 保证任何配置下都存在一条有效的压缩线。
func (a *Agent) compressBudget() int {
	if iw := a.inputWindow(); iw > 0 {
		r := a.cfg.ContextCompressRatio
		if r < minCompressRatio || r > maxCompressRatio {
			r = defaultCompressRatio
		}
		// 四舍五入而非截断：0.95 在 float64 下是 0.9499999...，
		// 直接截断会算出 170999 这种差一 token 的别扭数字。
		return int(math.Round(float64(iw) * r))
	}
	if a.cfg.ContextTokenBudget > 0 {
		return a.cfg.ContextTokenBudget
	}
	return defaultContextBudget
}

// ContextStat 是一次「上下文占用」快照。
//
// 这是进度条与压缩判定共用的唯一口径：Used/Budget 就是压缩的输入，
// 因此进度条到 100% 的含义精确等于「下次请求前会触发压缩」，不会骗人。
type ContextStat struct {
	Used       int  // 实际送模的估算 tokens（已被摘要替换掉的部分不再计入）
	Raw        int  // 原始历史的估算 tokens（未压缩口径，用于对比展示）
	Budget     int  // 压缩触发线
	Window     int  // 模型上下文窗口（0 = 未配置）
	Reserve    int  // 输出预留（压缩线小于窗口的原因）
	Messages   int  // 原始历史消息条数
	Summarized int  // 已被摘要覆盖的消息条数
	Compressed bool // 是否处于压缩态（存在摘要）
	OverBudget bool // Used 是否已越过压缩线

	// ---- 用量统计（来自 LLM 上游的真实计费口径，进程内存态、重启归零）----
	TotalTokens int // 累计消耗 tokens（输入 + 输出）
	CacheHit    int // 累计命中上游提示缓存的输入 tokens
	CacheMiss   int // 累计未命中缓存的输入 tokens
}

// ContextStat 汇总指定会话的上下文占用。
// RequestViewTokens 返回会话「实际会送进模型」的估算 tokens（含校准系数）。
//
// 与 ContextStat().Raw 的区别：Raw 是**原始历史**总量，这个是**压缩后**的送模量。
// 服务端提示文案要说「压缩后还占多少」，用这个才不误导。
func (a *Agent) RequestViewTokens(sess *Session) int {
	if sess == nil {
		return 0
	}
	return sess.calibratedEstimate(a.requestView(sess))
}

// SessionOverflowFor 报告会话在**目标窗口** ctxIn 下是否放不下，
// 放不下时返回超出量（tokens），放得下返回 0。
//
// 判定口径是**压缩后的实际送模量**（requestView + 校准系数），不是原始历史。
//
// 为什么不能用原始历史：压缩过的会话原始历史仍然很大，用原始量判会把
// 「已经压好、本来完全跑得动」的会话也判成超窗 —— 服务端据此拦住切换，
// 用户就会遇到「明明刚压缩过，一切换又说超限」（2026-09-21 反馈）。
//
// 供服务端在切换模型前判断要不要先压缩。
func (a *Agent) SessionOverflowFor(sess *Session, ctxIn int) int {
	if sess == nil || ctxIn <= 0 {
		return 0
	}
	used := sess.calibratedEstimate(a.requestView(sess))
	if used > ctxIn {
		return used - ctxIn
	}
	return 0
}

func (a *Agent) ContextStat(sess *Session) ContextStat {
	_, _, window, maxTokens := a.EffectiveModelFor(sess)
	budget := a.compressBudgetFor(window, maxTokens)
	reserve := 0
	if window > 0 {
		reserve = window - a.inputWindowFor(window, maxTokens)
	}
	st := ContextStat{
		Budget:  budget,
		Window:  window,
		Reserve: reserve,
	}
	if sess == nil {
		return st
	}
	// 可能被任意 goroutine 调用（其它连接的占用刷新、REST）：读快照要持锁。
	// 注意不要在持锁期间再调带锁的方法（如 compressionState），读锁不可重入。
	sess.mu.RLock()
	defer sess.mu.RUnlock()
	st.Raw = EstimateTokens(sess.Messages)
	st.Messages = len(sess.Messages)
	if sess.compressedUpTo > 0 && strings.TrimSpace(sess.summaryText) != "" &&
		sess.compressedUpTo <= len(sess.Messages) {
		st.Compressed, st.Summarized = true, sess.compressedUpTo
	}
	st.Used = EstimateTokens(a.requestView(sess))
	st.OverBudget = st.Used > budget
	st.TotalTokens = sess.usageIn + sess.usageOut
	st.CacheHit = sess.usageHit
	if miss := sess.usageIn - sess.usageHit; miss > 0 {
		st.CacheMiss = miss
	}
	return st
}

// prepareMessages 构造本步真正送给模型的消息序列，必要时先做摘要压缩。
//
// 与历史版本的关键区别：**sess.Messages 永远是完整、不可变的历史**，
// 压缩只影响「送模视图」。这样用户回看、Regenerate、界面回放都拿到完整对话，
// 不会再出现「发一次请求就少一段历史」。
func (a *Agent) prepareMessages(ctx context.Context, sess *Session, emit Emitter) []llm.Message {
	return a.prepareMessagesBudget(ctx, sess, emit, a.compressBudget())
}

func (a *Agent) prepareMessagesBudget(ctx context.Context, sess *Session, emit Emitter, budget int) []llm.Message {
	return a.prepareMessagesBudgetFor(ctx, sess, emit, budget, "")
}

func (a *Agent) prepareMessagesBudgetFor(ctx context.Context, sess *Session, emit Emitter, budget int, modelID string) []llm.Message {

	// 会话历史可能被回退（Regenerate 截断）或被整体替换，先自愈压缩状态。
	sess.normalizeCompression()

	view := a.requestView(sess)
	// 用**校准后**的估算判定，而不是裸估算：估算器对代码/JSON 会低估
	//（代码约 3–3.5 字符/token，估算按 4 计），只用裸估算会漏压，
	// 请求带着超窗的体量发出去被上游拒绝。校准系数见 Session.tokenFactor / modelFactors。
	used := sess.calibratedEstimateFor(modelID, view)
	if used <= budget {
		// 达到压缩线 60% 以上时，先用零 LLM 成本的 L0 Microcompact 折叠早期大工具输出，
		// 延迟触发昂贵的摘要压缩（保留 tr_xxx 外置引用，不改原历史）。
		if budget > 0 && used*10 >= budget*6 {
			if micro, changed := Microcompact(view); changed {
				return micro
			}
		}
		return view
	}

	// 保留段预算：留一半给摘要与后续几轮，避免刚压完立刻又触发。
	keepBudget := budget * keepRatioNum / keepRatioDen
	split := chooseSplit(sess.Messages, keepBudget)
	if split <= sess.compressedUpTo {
		// 没有可用的前进空间（整段历史是一个无法切分的巨轮，或切点已经压过）。
		return a.degradedCompress(sess, view, used, budget, split, emit)
	}

	prev := sess.summaryText
	added := split - sess.compressedUpTo
	summary, err := a.summarizeRange(ctx, prev, sess.Messages, sess.compressedUpTo, split)
	if err != nil || strings.TrimSpace(summary) == "" {
		logx.Errorf("会话=%s 摘要压缩失败（已摘要 %d→%d 条）：%v",
			sess.ID, sess.compressedUpTo, split, err)
		return a.degradedCompress(sess, view, used, budget, split, emit)
	}

	sess.mu.Lock()
	sess.summaryText = summary
	sess.compressedUpTo = split
	sess.mu.Unlock()
	a.forgetReads(sess.ID)

	next := a.requestView(sess)
	after := EstimateTokens(next)
	logx.Debugf("会话=%s 阈值=%d 摘要累计 %d 条（本次新增 %d）%d → %d tokens",
		sess.ID, budget, split, added, used, after)

	if emit != nil {
		emit(Event{Type: EventCompress, Compress: &CompressInfo{
			Summarized:  split,
			Added:       added,
			Before:      used,
			After:       after,
			Budget:      budget,
			Window:      a.ContextWindow(),
			Incremental: strings.TrimSpace(prev) != "",
		}})
	}
	return next
}

// forgetReads 在压缩生效后作废该会话的文件阅读登记。
//
// 压缩掉的段落里往往就有 read_file 的原文：此后模型对那份文件的了解只剩摘要，
// 再让它直接覆盖写入，写出来的就是「凭印象重排的一整份文件」。
// 登记一清，模型必须重读那一段才能落笔 —— 多一次定向读取，换回内容不被抹掉。
func (a *Agent) forgetReads(sessionID string) {
	// 只做摘要的轻量 Agent 没有注册表，压缩照常发生，闸门自然无需维护。
	if a.registry == nil {
		return
	}
	for _, tool := range a.registry.List() {
		if g, ok := tool.(tools.ReadGate); ok {
			g.ForgetReads(sessionID)
		}
	}
}

// degradedCompress 是压缩的兜底路径：摘要不可用（调用失败 / 无安全切点 /
// 适配器未就绪）时退回机械压缩，保证请求一定不超窗。
//
// 刻意**不推进 compressedUpTo**：机械压缩是有损的临时手段，不应当被记成
// 「已摘要」。下一轮只要摘要恢复可用，仍会正常走摘要路径。
func (a *Agent) degradedCompress(sess *Session, view []llm.Message, used, budget, split int, emit Emitter) []llm.Message {
	out := Compress(view, budget)
	a.forgetReads(sess.ID)
	after := EstimateTokens(out)
	logx.Debugf("会话=%s 摘要不可用，回退机械压缩（阈值=%d 候选切点=%d）%d → %d tokens",
		sess.ID, budget, split, used, after)
	if emit != nil {
		emit(Event{Type: EventCompress, Compress: &CompressInfo{
			Summarized: sess.compressedUpTo,
			Before:     used,
			After:      after,
			Budget:     budget,
			Window:     a.ContextWindow(),
			Degraded:   true,
			Reason:     "摘要不可用，已回退机械压缩",
		}})
	}
	return out
}

// requestView 返回「实际送模」的消息视图：
// 已压缩时 = 摘要消息 + 保留段原文；未压缩时 = 原始历史。
//
// 未压缩分支直接返回 sess.Messages（共享底层数组），这是安全的：
// 唯一的消费者是 llm 适配器，它只读；所有压缩路径都产出新切片。
func (a *Agent) requestView(sess *Session) []llm.Message {
	if sess.compressedUpTo <= 0 || strings.TrimSpace(sess.summaryText) == "" {
		return sess.Messages
	}
	tail := sess.Messages[sess.compressedUpTo:]
	out := make([]llm.Message, 0, len(tail)+1)
	out = append(out, summaryMessage(sess.summaryText))
	out = append(out, tail...)
	return out
}

// systemPrompt 返回本轮使用的 System Prompt。
// 在基础提示词之后动态拼装：用户记忆 / 项目说明（AGENTS.md、CLAUDE.md）/
// 技能索引与命中内容 —— 均按当前工作区隔离，无内容则整段省略。
//
// lastInput 是本会话最近一条用户输入（技能触发词匹配用）：按会话传入，
// 不放在 Agent 字段上 —— 并发会话会互相覆盖。
// systemPrompt 组装本步的系统提示词。
//
// promptOverride 非空时**整体替换**基础提示词（技能正文、项目记忆、内置插件段
// 一律不再拼）。它只给「角色完全不同的子智能体」用 —— 目标模式的审查者
// 不是「主智能体 + 一点额外约束」，而是一个独立 judge：它不该看到
// 「你可以创建技能 / 可以委派子智能体」这类与它实授工具集不符的说明
// （措辞与工具不一致会让模型反复尝试调用不存在的工具直到步数耗尽）。
func (a *Agent) systemPrompt(lastInput string) string {
	if p := a.promptOverride; p != "" {
		return p
	}
	base := LoadSystemPrompt(a.cfg.SystemPromptFile, a.WorkDir())

	var extras []string
	if sec := MemorySection(a.loadMemories()); sec != "" {
		extras = append(extras, sec)
	}
	if sec := a.projectMemorySection(); sec != "" {
		extras = append(extras, sec)
	}
	if sec := a.builtinPluginSection(); sec != "" {
		extras = append(extras, sec)
	}
	if secs := a.skillSections(lastInput); len(secs) > 0 {
		extras = append(extras, secs...)
	}
	if len(extras) == 0 {
		return base
	}
	return base + "\n\n" + strings.Join(extras, "\n")
}

// Run 执行一轮完整的用户交互（含 ReAct 迭代）：追加用户消息后进入循环。
func (a *Agent) Run(ctx context.Context, sessionID, input string, emit Emitter) error {
	return a.RunWithMedia(ctx, sessionID, input, nil, emit)
}

// RunWithMedia 执行一轮对话，media 是本轮随消息送出的媒体块（图片 / 视频）。
//
// 三处刻意的设计（细节见 capability.go 的文件头）：
//  1. 媒体块过能力门后才**入历史** —— 送不出去的附件不该留下痕迹；
//  2. 图片送不出去时**中止**整轮，理由写成人话，不再让上游的 400 变成
//     「数据格式不对」；
//  3. 上游拒收后把已入历史的媒体块**摘掉**并落盘，否则该会话之后
//     每轮都会被同一面墙挡住。
func (a *Agent) RunWithMedia(ctx context.Context, sessionID, input string, media []llm.ContentBlock, emit Emitter) error {
	limit := a.MaxSteps()
	// 同会话互斥（跨连接）：WS 的 stop 只能停本连接的旧任务，两个标签页可同时
	// 驱动同一会话。后到者等前者在步骤边界退出，拿不到就报错 —— 否则两个循环
	// 并发改写同一份历史并各自全量覆盖写库（docs/修改.md 记录的 cancel-不-join 隐患）。
	if err := a.beginRunWait(ctx, sessionID); err != nil {
		return err
	}
	defer a.endRun(sessionID)

	sess, ok := a.history.Get(sessionID)
	if !ok {
		return fmt.Errorf("会话不存在: %s", sessionID)
	}

	// 能力门：必须在拼消息**之前**判，否则被丢掉的块已经进了历史。
	// 按三级解析（单轮覆盖 > 会话绑定 > 全局默认）拿到本轮实际模型配置再做能力判定。
	rm, err := a.resolveModelFor(ctx, sess)
	if err != nil {
		return fmt.Errorf("解析会话模型失败: %w", err)
	}
	llmCfg := rm.Config
	kept, droppedImages, reason := a.filterMedia(llmCfg, media)
	if droppedImages > 0 {
		// 图片是提问的本体，丢掉它继续答等于给一个自信的错误答案。
		// 中止，并明确告诉用户换模型或改成文字描述。
		emit(Event{Type: EventInfo, Text: reason + "，本轮已中止（图片通常就是问题本身，继续答只会给出错误答案）"})
		return errs.NewUnsupportedMedia("%s。请在「设置 → 模型」里确认该模型是否支持视觉输入，或改用支持的模型；也可以直接把内容用文字描述出来", reason)
	}
	if reason != "" {
		// 只掉了视频：跳过即可，问题本身还在，答案不因少一段视频而失效。
		emit(Event{Type: EventInfo, Text: reason + "，已跳过该视频继续回答本轮问题"})
	}

	// 续跑前的历史自愈：上一轮若在「工具执行到一半」被强杀，末尾会挂着一条
	// 没有结果的 tool_use，上游对消息序列有硬约束，带着它请求会被 400 拒绝。
	// 补一条说明性结果（而不是删掉调用记录）——见 Session.repairDanglingToolUse。
	if fixed := sess.repairDanglingToolUse(); len(fixed) > 0 {
		logx.Debugf("会话=%s 补上 %d 条没有结果的工具调用记录（上一轮在工具执行中被中断）",
			sessionID, len(fixed))
		emit(Event{Type: EventInfo,
			Text: fmt.Sprintf("已补上 %d 条被打断的工具调用记录，接着往下跑", len(fixed))})
		a.save(sess, true, emit)
	}

	needAutoTitle, fallbackTitle := a.shouldAutoTitle(sess, input)

	message := llm.TextMessage(llm.RoleUser, input)
	message.Content = append(message.Content, kept...)
	sess.appendMessages(message)
	emit(Event{Type: EventUser, Text: input})
	sess.SetLastUserInput(input) // 供 systemPrompt 里技能触发词匹配

	// 上游拒收媒体后的「记住 + 回滚」不在这里做：那是 runLoopWithLimit 的职责，
	// 因为重新生成 / 编辑重发 / 断点重试同样会撞上同一件事，且只有那里能拿到
	// 「真正发出去的那份请求视图」。详见 onMediaRejected。
	runErr := a.runLoopWithLimit(ctx, sess, emit, true, limit)
	if runErr == nil && ctx.Err() == nil && needAutoTitle {
		a.triggerSilentAutoTitle(sessionID, fallbackTitle, input, rm.Provider)
	}
	return runErr
}

// Regenerate 重新生成最后一轮回复：把会话回退到最近一条用户消息
// （丢弃其后的助手回复与工具结果），随后基于同一条提问重跑循环。
func (a *Agent) Regenerate(ctx context.Context, sessionID string, emit Emitter) error {
	limit := a.MaxSteps()
	if err := a.beginRunWait(ctx, sessionID); err != nil {
		return err
	}
	defer a.endRun(sessionID)

	sess, ok := a.history.Get(sessionID)
	if !ok {
		return fmt.Errorf("会话不存在: %s", sessionID)
	}

	sess.mu.Lock()
	// 只认「真正的提问」：steer 插话不是这一轮的提问，按它重跑等于把
	// 用户的「重新生成」落到一句中途指令上。
	idx := lastUserQuestionIndex(sess.Messages)
	if idx < 0 {
		sess.mu.Unlock()
		return fmt.Errorf("没有可重新生成的用户消息")
	}
	sess.Messages = sess.Messages[:idx+1]
	if sess.compressedUpTo > idx {
		sess.compressedUpTo = 0
		sess.summaryText = ""
	}
	var input strings.Builder
	for _, block := range sess.Messages[idx].Content {
		if block.Type == llm.BlockText {
			input.WriteString(block.Text)
		}
	}
	sess.mu.Unlock()
	sess.SetLastUserInput(input.String())

	return a.runLoopWithLimit(ctx, sess, emit, true, limit)
}

// EditAndResend 编辑一条历史用户消息并重跑（newText 不可为空）。
//
// 语义（与「重新生成」同族，但可指定目标消息并改写其内容）：
//
//  1. 在**最近的 msgs 条用户纯文本消息**范围内定位第 back 条（back=0 即最后一条），
//     避免误改很早以前、上下文早已被摘要覆盖的历史；
//  2. 把会话截断到该条用户消息（含），丢弃其后全部助手回复与工具结果；
//  3. 内部回退上下文压缩态 —— compressedUpTo / summaryText 若越过截断点即复位，
//     相当于把「送模视图」也一并退回。⚠️ 刻意**不动** usageIn/usageHit/usageOut：
//     那是上游真实计费口径的累计量（左下角窗口统计的来源），回退历史并不等于
//     这些 token 没花过，抹掉就是伪造账目；
//  4. 用新文本替换该条消息（仅替换文本块，图片等其它块原样保留）；
//  5. 重新跑循环，新回复自然追加在截断点之后 —— 界面上就是「覆盖掉下面的内容」。
//
// 返回被替换消息在历史中的下标与**实际生效的文本**，供 WS 层回报前端。
func (a *Agent) EditAndResend(ctx context.Context, sessionID string, back int, newText string, emit Emitter) (int, error) {
	if strings.TrimSpace(newText) == "" {
		// 「编辑」却没给新内容 = 无效操作（RerunFrom 会把它当成「保留原文」，
		// 那是断点重试的语义，不该被编辑入口误触）。
		return -1, fmt.Errorf("编辑后的内容不能为空")
	}
	idx, _, err := a.RerunFrom(ctx, sessionID, back, newText, emit)
	return idx, err
}

// RerunFrom 是 EditAndResend 的底层实现，也是「断点重试」的服务端入口。
//
// 与 EditAndResend 的唯一差别：newText 为空时**保留原用户消息原文**，只把其后
// 的助手回复与工具结果截掉重跑。被打断 / 报错 / 刷新页面后「没有完整结束」的
// 轮次都走这条路径——用户的提问本身没错，不需要改，也不该被覆盖。
//
// 返回的 text 永远是实际送进历史的那段文本（重试时即原文），WS 层要靠它
// 重建前端视图。
//
// 会在截断之后、跑循环之前 emit 一次 EventEdit（前端据此把视图退到截断点）。
// 顺序很关键：晚于新一轮内容发出的话，前端重建视图会把新回复一起清掉。
func (a *Agent) RerunFrom(ctx context.Context, sessionID string, back int, newText string, emit Emitter) (int, string, error) {
	limit := a.MaxSteps()
	if err := a.beginRunWait(ctx, sessionID); err != nil {
		return -1, "", err
	}
	defer a.endRun(sessionID)

	sess, ok := a.history.Get(sessionID)
	if !ok {
		return -1, "", fmt.Errorf("会话不存在: %s", sessionID)
	}
	keepOriginal := strings.TrimSpace(newText) == ""
	if back < 0 {
		back = 0
	}

	sess.mu.Lock()
	// back 序号与 EditableUserMessages 同源（都只数「真正的提问」），
	// 前端点第 back 条必然落到同一条消息上。
	idx := nthLastUserQuestionIndex(sess.Messages, back)
	if idx < 0 {
		sess.mu.Unlock()
		return -1, "", fmt.Errorf("找不到可编辑的用户消息（仅支持最近 %d 条纯文本提问）", back+1)
	}

	// 截断到该条用户消息：其后的一切（助手回复 / 工具调用与结果）全部丢弃。
	sess.Messages = sess.Messages[:idx+1]
	sess.mu.Unlock()

	// 内部回退压缩态：游标落在截断点之外时整段复位（与 Regenerate 同一处理）。
	// normalizeCompression 自带锁，不能在持锁状态下调用。
	sess.normalizeCompression()
	sess.mu.Lock()
	if sess.compressedUpTo > idx {
		sess.compressedUpTo = 0
		sess.summaryText = ""
	}

	// 取实际生效的文本：重试取原文，编辑取新文本。
	var sb strings.Builder
	for _, block := range sess.Messages[idx].Content {
		if block.Type == llm.BlockText {
			sb.WriteString(block.Text)
		}
	}
	text := sb.String()
	if !keepOriginal {
		text = newText
		// 替换文本块：只改 text，图片等其它内容块保持不动。
		msg := sess.Messages[idx]
		replaced := false
		for i, block := range msg.Content {
			if block.Type != llm.BlockText {
				continue
			}
			msg.Content[i].Text = newText
			replaced = true
			break
		}
		if !replaced {
			msg.Content = append([]llm.ContentBlock{{Type: llm.BlockText, Text: newText}}, msg.Content...)
		}
		sess.Messages[idx] = msg
	}
	sess.mu.Unlock()

	sess.SetLastUserInput(text)

	// ⚠️ 截断的信号必须**在新一轮内容之前**发出。
	//
	// 早先这里不发，由 WS 层在 RerunFrom 返回之后补发 —— 而 RerunFrom 内部已经把
	// 整轮跑完了，新回复早就流到屏幕上。前端收到「历史已截断」再去重建视图，
	// 就把刚流出的回复连同更早的历史一起清掉，屏幕上只剩一条错误信息
	//（2026-09-22 用户反馈：「界面上之前的记录被一条错误覆盖」）。
	emit(Event{Type: EventEdit, Step: idx, Text: text})

	if err := a.runLoopWithLimit(ctx, sess, emit, true, limit); err != nil {
		return idx, text, err
	}
	return idx, text, nil
}

// continueHintText 是「接着上一轮继续跑」注入 System Prompt 的一次性尾巴。
//
// 措辞要点：说清「是被打断，不是新需求」，并要求先看历史再决定动作 ——
// 模型看不到界面上的圆环，只知道历史里最后一条助手消息戛然而止。
const continueHintText = `## 本轮是「继续上一轮」
- 上一轮被中断（用户打断 / 上游报错 / 页面刷新），你现在要**从断点接着往下做**，不是重新开始。
- 先读历史里最后一条助手消息与随后的工具结果，判断已经做到哪一步；**不要重复已完成的操作**，也不要重新复述已有内容。
- 如果上一次的工具调用没有拿到结果（结果位写着「未执行」），重新执行它，然后继续剩下的工作。
- 只有在确认历史里已经没有可推进的进度时，才给用户一份阶段性小结并说明卡在哪里。`

// ContinueTurn 从断点继续跑最后一轮（打断 / 报错 / 刷新后点「继续」）。
//
// 与 Run / RerunFrom 的关键区别：**不往历史里追加任何用户消息**。
// 早先的实现是让前端发一句字面量「继续」，那会在会话里留下一条用户从未说过的
// 假提问 —— 历史回放时它仍在（用户会问「我什么时候说过继续」），而且模型分不清
// 「被打断后接着跑」与「用户新提了一个要求」，容易把已经做完的部分再做一遍。
//
// 现在改成：补齐悬空的 tool_result（上游对消息序列有硬约束，带着残缺序列请求会被 400 拒绝），
// 再把「本轮是继续上一轮」作为一次性系统提示尾巴挂上，跑完即清。
//
// 与 Regenerate / RerunFrom 一样**不截断历史、不回退文件**：打断之后该做的是接着跑；
// 破坏性的重来是「重新生成」与「编辑重发」这两个显式入口的职责。
func (a *Agent) ContinueTurn(ctx context.Context, sessionID string, emit Emitter) error {
	limit := a.MaxSteps()
	if err := a.beginRunWait(ctx, sessionID); err != nil {
		return err
	}
	defer a.endRun(sessionID)

	sess, ok := a.history.Get(sessionID)
	if !ok {
		return fmt.Errorf("会话不存在: %s", sessionID)
	}

	// 上一轮若在「工具执行到一半」被强杀，末尾会挂着一条没有结果的 tool_use。
	// 补一条说明性结果（而不是删掉调用记录）——见 Session.repairDanglingToolUse。
	if fixed := sess.repairDanglingToolUse(); len(fixed) > 0 {
		logx.Debugf("会话=%s 继续前补上 %d 条没有结果的工具调用记录", sessionID, len(fixed))
		emit(Event{Type: EventInfo,
			Text: fmt.Sprintf("已补上 %d 条被打断的工具调用记录，接着往下跑", len(fixed))})
		a.save(sess, true, emit)
	}

	sess.SetContinueHint(continueHintText)
	defer sess.SetContinueHint("")

	emit(Event{Type: EventInfo, Text: "正在从上一轮的断点继续"})
	return a.runLoopWithLimit(ctx, sess, emit, true, limit)
}

// UnfinishedTurnAnchor 判断「最后一轮是否没有完整结束」，并给出**「继续」**的锚点。
//
// 名字刻意不叫 retry：调用方拿到锚点后做的事是「从断点接着跑」
// （ContinueTurn），不截断历史、不回退文件（破坏性的重来走「重新生成」/「编辑重发」）。
//
// 判据只看历史形状，不依赖任何内存态（页面刷新、进程重启后都能算）：
//   - 存在最后一条用户纯文本发言，且它之后**没有**任何「纯文本、无工具调用、
//     非截断」的助手终稿 → 该轮未完成（打断 / 上游报错 / 崩溃 / 刚发出尚未回复），
//     返回 0；
//   - 已有这样的终稿 → 返回 -1，表示这一轮已经收尾，不需要提示继续。
//
// ⚠️ 「非截断」这一条是必需的：recordPartialTurn 落的纯文本半截轮次与真终稿
// 形状完全相同，不看 OriginPartial 就会把「流式吐字时按 Esc」误判成已完成，
// 「继续」圆环在最常见的打断场景下反而挂不出来。
//
// 返回的是 back（距最后一条用户消息的距离），目前只有 0 / -1 两种取值：
// 只认「最后一轮」，更早的轮次用「编辑」按钮即可。
func (a *Agent) UnfinishedTurnAnchor(sessionID string) int {
	sess, ok := a.history.Get(sessionID)
	if !ok {
		return -1
	}
	sess.mu.RLock()
	defer sess.mu.RUnlock()
	idx := lastPlainUserIndex(sess.Messages)
	if idx < 0 {
		return -1
	}
	for _, m := range sess.Messages[idx+1:] {
		if m.Role != llm.RoleAssistant {
			continue
		}
		// 被截断的一轮不是终稿：正文虽已推给前端，但它是半截的，用户需要「继续」。
		if m.Origin == OriginPartial {
			continue
		}
		hasToolUse, hasText := false, false
		for _, b := range m.Content {
			switch b.Type {
			case llm.BlockToolUse:
				hasToolUse = true
			case llm.BlockText:
				if strings.TrimSpace(b.Text) != "" {
					hasText = true
				}
			}
		}
		// 有正文且没有工具调用 = 这一轮已经给出了终稿。
		if hasText && !hasToolUse {
			return -1
		}
	}
	return 0
}

// UserMessageRef 描述一条「可编辑的用户消息」（供前端渲染编辑按钮）。
type UserMessageRef struct {
	Index int    `json:"index"` // 在 sess.Messages 中的下标
	Back  int    `json:"back"`  // 距最后一条用户消息的距离（0 = 最后一条），编辑时回传它
	Text  string `json:"text"`  // 纯文本内容
}

// EditableUserMessages 返回最近的 n 条「用户真正的提问」，按**时间正序**排列
// （最后一条在末尾）。前端只给最近 n 条挂编辑按钮，这里就是那份白名单。
//
// 只认纯文本发言（isPlainUserText）：带 tool_result 的 user 消息是工具回填，
// 不是用户说的话，改它没有意义也会破坏消息序列的合法性。
// 另外排除 steer 插话（isUserQuestion）：插话不该被改写重发，
// 且白名单与 RerunFrom 的 back 序号必须同源，否则点第 back 条会改错消息。
func (a *Agent) EditableUserMessages(sessionID string, n int) []UserMessageRef {
	sess, ok := a.history.Get(sessionID)
	if !ok {
		return nil
	}
	if n <= 0 {
		return nil
	}
	sess.mu.RLock()
	defer sess.mu.RUnlock()
	var out []UserMessageRef
	back := 0
	for i := len(sess.Messages) - 1; i >= 0 && len(out) < n; i-- {
		if !isUserQuestion(sess.Messages[i]) {
			continue
		}
		var sb strings.Builder
		for _, b := range sess.Messages[i].Content {
			if b.Type == llm.BlockText {
				sb.WriteString(b.Text)
			}
		}
		out = append(out, UserMessageRef{Index: i, Back: back, Text: sb.String()})
		back++
	}
	// 倒序收集得到的是「由近及远」，翻回时间正序
	for l, r := 0, len(out)-1; l < r; l, r = l+1, r-1 {
		out[l], out[r] = out[r], out[l]
	}
	return out
}

// nthLastPlainUserIndex 返回倒数第 n 条「用户纯文本发言」的下标（n 从 0 起），
// 越界返回 -1。n=0 等价于 lastPlainUserIndex。
func nthLastPlainUserIndex(msgs []llm.Message, n int) int {
	return nthLastUserIndex(msgs, n, isPlainUserText)
}

// nthLastUserQuestionIndex 返回倒数第 n 条「真正的用户提问」的下标（n 从 0 起）。
//
// 「编辑重发」的 back 序号必须与 EditableUserMessages 给出的白名单同源：
// 两处都用这一组，前端点第 back 条就必然落到同一条消息上。
func nthLastUserQuestionIndex(msgs []llm.Message, n int) int {
	return nthLastUserIndex(msgs, n, isUserQuestion)
}

// nthLastUserIndex 是上面两个函数的公共实现（倒序数第 n 条满足 pred 的消息）。
func nthLastUserIndex(msgs []llm.Message, n int, pred func(llm.Message) bool) int {
	if n < 0 {
		return -1
	}
	seen := 0
	for i := len(msgs) - 1; i >= 0; i-- {
		if !pred(msgs[i]) {
			continue
		}
		if seen == n {
			return i
		}
		seen++
	}
	return -1
}

// runLoop 执行 ReAct 主循环（不追加用户消息，由调用方准备会话上下文）。
func (a *Agent) runLoop(ctx context.Context, sess *Session, emit Emitter) error {
	return a.runLoopWithPersistence(ctx, sess, emit, true)
}

// runLoopEphemeral 执行临时子智能体循环，不把子会话写入用户历史。
func (a *Agent) runLoopEphemeral(ctx context.Context, sess *Session, emit Emitter) error {
	return a.runLoopWithPersistence(ctx, sess, emit, false)
}

func (a *Agent) runLoopWithPersistence(ctx context.Context, sess *Session, emit Emitter, persist bool) error {
	return a.runLoopWithLimit(ctx, sess, emit, persist, a.MaxSteps())
}

// injectSteers 把排队中的转向指令作为用户消息并入历史（见 steer.go）。
//
// 注入点是「新步骤开始、上一次工具结果已入账」这个边界：工具结果已经写进历史，
// 模型收到转向指令时看到的是「做到哪一步、拿到了什么」，而不是半截的推理。
// 刻意不掐断正在飞行中的那次请求 —— 那只会留下一条不完整的助手回复。
func (a *Agent) injectSteers(sess *Session, emit Emitter, persist bool) bool {
	texts := a.drainSteer(sess.ID)
	if len(texts) == 0 {
		return false
	}
	a.appendSteers(sess, texts, emit)
	a.save(sess, persist, emit)
	return true
}

// appendSteers 把指令作为用户消息并入历史并广播事件（落盘由调用方负责）。
//
// 消息带 OriginSteer 标记：它在历史里必须与「真正的提问」可区分，
// 否则重新生成 / 编辑重发会定位到一句中途插话上，界面回放也分不清两者。
func (a *Agent) appendSteers(sess *Session, texts []string, emit Emitter) {
	for _, t := range texts {
		msg := llm.TextMessage(llm.RoleUser, t)
		msg.Origin = OriginSteer
		sess.appendMessages(msg)
		sess.SetLastUserInput(t) // 技能触发词按最新一条用户输入匹配
	}
	logx.Debugf("会话=%s 已并入 %d 条中途指令", sess.ID, len(texts))
	emit(Event{Type: EventSteer, Text: strings.Join(texts, "\n")})
}

// maxEmptyTurnRetries 是空回合的自动重试次数。
// 设 1 而不是更多：空回合绝大多数是上游瞬时抖动，一次足够；
// 真成性问题（输出上限太小、模型不支持工具调用）重试再多次也只是白等，
// 不如早点把原因摊到用户面前。
const maxEmptyTurnRetries = 1

func (a *Agent) runLoopWithLimit(ctx context.Context, sess *Session, emit Emitter, persist bool, limit int) error {
	// 运行权（同会话互斥）由公开入口在进循环前获取：Run / Regenerate / RerunFrom
	// 调 beginRunWait；子智能体的临时循环（runLoopEphemeral）不注册 —— 它的会话
	// 不进缓存、不接受转向，没有互斥对象。
	//
	// 连续空回合计数（判据与提示见循环内）：任意一轮产出正文或工具调用就归零。
	emptyTurns := 0
	goalVerifiedThisTurn := false
	finishGateBlocks := 0
	var transientNudges []llm.Message
	var guard *failureGuard
	if !a.cfg.DisableLoopGuard {
		guard = &failureGuard{}
	}
	// 步骤号会话级单调：每完成一步恰好追加一条助手消息，因此以「已有助手消息数」
	// 为基准，本轮第 k 步 = stepBase + k。若每轮都从 1 重新计数，后续轮回的同号
	// 检查点会被 (会话,步骤,路径) 主键的 INSERT OR IGNORE 静默丢弃，回滚映射
	// 也随之失真（RewindAfterEdit 靠步骤号对齐消息位置）。
	stepBase := countAssistantMessages(sess.Messages)
	for step := 1; step <= limit; step++ {
		sessStep := stepBase + step
		if err := ctx.Err(); err != nil {
			a.save(sess, persist, emit)
			return err
		}
		if a.injectSteers(sess, emit, persist) && guard != nil {
			*guard = failureGuard{}
		}
		stepCtx := ctx
		var matchedForStep []Skill
		if persist {
			matchedForStep = a.matchedSkillsIn(a.workDirFor(sess), sess.LastUserInput())
			// 技能声明了 model_hint 且未显式覆盖单轮模型时，若模型池存在该模型则软切换（不存在则安全回退）。
			if ModelOverrideFromCtx(ctx) == "" && a.ModelPool() != nil {
				for _, sk := range matchedForStep {
					if sk.ModelHint != "" {
						if _, herr := a.ModelPool().Get(sk.ModelHint); herr == nil {
							stepCtx = WithModelOverride(ctx, sk.ModelHint)
							break
						}
					}
				}
			}
		}
		rm, err := a.resolveModelFor(stepCtx, sess)
		if err != nil {
			a.save(sess, persist, emit)
			return fmt.Errorf("解析模型失败: %w", err)
		}
		emit(Event{Type: EventStep, Step: sessStep, ModelID: rm.ID})
		bundle := a.systemPromptPartsFor(sess)
		pReg := a.pluginRegistrySnapshot()
		turnCtx := &plugins.TurnContext{
			SessionID:            sess.ID,
			UserInput:            sess.LastUserInput(),
			PhoneTools:           phoneToolsFrom(ctx),
			Step:                 sessStep,
			ModelID:              rm.ID,
			Goal:                 sess.Goal(),
			GoalVerifiedThisTurn: goalVerifiedThisTurn,
		}
		if persist && pReg != nil {
			if berr := pReg.RunBeforeModel(turnCtx); berr != nil {
				a.save(sess, persist, emit)
				return berr
			}
		}
		definitions := a.definitionsForTurnWithSkills(turnCtx, matchedForStep)
		overhead := requestOverhead(bundle.Combined(), definitions)

		var stream <-chan llm.StreamEvent
		var sentView []llm.Message
		shrink := 1.0
		for attempt := 1; ; attempt++ {
			base := a.compressBudgetFor(rm.Window, rm.Config.MaxTokens) - overhead
			budget := int(float64(base) * shrink)
			if budget <= 0 {
				a.save(sess, persist, emit)
				return fmt.Errorf("系统提示词和工具定义已占满上下文预算，请减少提示词或工具数量")
			}
			compressedBefore := sess.compressedUpTo
			messages := a.prepareMessagesBudgetFor(ctx, sess, func(ev Event) {
				if ev.Compress != nil {
					ev.Compress.Before += overhead
					ev.Compress.After += overhead
					ev.Compress.Budget += overhead
					if rm.Window > 0 {
						ev.Compress.Window = rm.Window
					}
				}
				emit(ev)
			}, budget, rm.ID)
			if sess.compressedUpTo != compressedBefore {
				a.save(sess, persist, emit)
			}
			if sess.calibratedEstimateFor(rm.ID, messages) > budget {
				messages = a.degradedCompress(sess, messages, sess.calibratedEstimateFor(rm.ID, messages), budget, sess.compressedUpTo, emit)
			}
			if sess.calibratedEstimateFor(rm.ID, messages) > budget {
				a.save(sess, persist, emit)
				return fmt.Errorf("压缩后仍超过上下文预算，请缩短输入或减少工具定义")
			}
			// 跨模型送模视图适配：剥离不兼容 ThoughtSig 与历史中目标模型不支持的媒体块，不改原历史。
			messages = AdaptMessagesForModel(ctx, messages, rm.Config, a.mediaAdapterSnapshot())
			if len(transientNudges) > 0 {
				combined := make([]llm.Message, 0, len(messages)+len(transientNudges))
				combined = append(combined, messages...)
				combined = append(combined, transientNudges...)
				messages = combined
			}
			req := llm.Request{
				System:        bundle.Combined(),
				DynamicSystem: bundle.Dynamic,
				Messages:      messages,
				Tools:         definitions,
				MaxTokens:     rm.Config.MaxTokens,
				Temperature:   rm.Config.Temperature,
				Thinking:      ThinkingFromCtx(ctx),
			}
			sess.setReqEstimate(EstimateTokens(messages) + overhead)
			sentView = messages

			hookCtx := llm.WithRetryHook(ctx, func(attempt, maxAttempts int, reason string) {
				emit(Event{Type: EventRetry, ModelID: rm.ID, Error: reason, Attempt: attempt, MaxAttempts: maxAttempts})
			})

			// 每次尝试重新解析一次模型，允许设置页热更新即时生效。
			if curRM, rerr := a.resolveModelFor(ctx, sess); rerr == nil && curRM.Provider != nil {
				rm = curRM
			}
			s, err := rm.Provider.Stream(hookCtx, req)
			if err == nil {
				stream = s
				break
			}
			if errs.Classify(err) == errs.KindContextOverflow && attempt <= maxOverflowShrinks {
				shrink *= overflowShrinkRatio
				logx.Infof("会话=%s 上游报上下文超窗，收紧压缩线至 %.0f%% 后重试（第 %d 次）",
					sess.ID, shrink*100, attempt)
				emit(Event{Type: EventCompress, Compress: &CompressInfo{
					Budget:   budget,
					Window:   rm.Window,
					Degraded: true,
					Reason:   "上游报告上下文超窗，正在压缩历史后重试",
				}})
				continue
			}
			a.save(sess, persist, emit)
			a.onMediaRejected(sess, sentView, rm.Config, persist, emit)
			return err
		}

		turn, err := a.consumeStreamFor(ctx, sess, rm.ID, persist, stream, emit)
		resolveTurnNames(turn, definitions)
		if err != nil {
			a.recordPartialTurn(sess, turn, partialTurnReason(ctx, err))
			a.save(sess, persist, emit)
			a.onMediaRejected(sess, sentView, rm.Config, persist, emit)
			return err
		}

		blocks := make([]llm.ContentBlock, 0, len(turn.ToolCalls)+1)
		if turn.Text != "" {
			blocks = append(blocks, llm.ContentBlock{Type: llm.BlockText, Text: turn.Text})
		}
		for _, tc0 := range turn.ToolCalls {
			tc := tc0
			blocks = append(blocks, llm.ContentBlock{
				Type:       llm.BlockToolUse,
				ID:         tc.ID,
				Name:       tc.Name,
				Input:      tc.Input,
				ThoughtSig: tc.ThoughtSig,
			})
		}
		if turn.Text != "" || len(turn.ToolCalls) > 0 {
			emptyTurns = 0 // 本轮有产出，之前的空回合不再累计
		}

		if len(turn.ToolCalls) == 0 {
			if guard != nil {
				*guard = failureGuard{}
			}
			// BeforeFinish 插件门控（仅主循环生效，避免子智能体/审查者递归拦阻）。
			// 在追加正式助手消息之前拦截：未通过验证时把草稿与纠偏提示仅放进本轮瞬态视图，
			// 不污染持久化历史，且保证用户/助手消息严格交替。
			if persist && pReg != nil && strings.TrimSpace(turn.Text) != "" && finishGateBlocks < 2 {
				turnCtx.Goal = sess.Goal()
				turnCtx.GoalVerifiedThisTurn = goalVerifiedThisTurn
				if block, reason := pReg.RunBeforeFinish(turnCtx, turn.Text); block {
					finishGateBlocks++
					emit(Event{Type: EventInfo, ModelID: rm.ID, Text: reason})
					if len(blocks) > 0 {
						transientNudges = append(transientNudges, llm.AssistantBlocksMessage(blocks))
					}
					transientNudges = append(transientNudges, llm.TextMessage(llm.RoleUser, "[系统检查] "+reason))
					continue
				}
			}
			if len(blocks) > 0 {
				sess.appendMessages(llm.AssistantBlocksMessage(blocks))
			}
			transientNudges = nil
			// 收尾前再看一眼队列：模型自认为说完了，但用户可能刚好在这一步按了转向。
			// 这里直接退出等于把用户的话吞掉（endRun 会丢弃未消费的指令），
			// 所以并入之后继续跑下一轮，让指令一定有落点。
			if texts := a.drainSteer(sess.ID); len(texts) > 0 {
				a.appendSteers(sess, texts, emit)
				a.save(sess, persist, emit)
				continue
			}
			// 空回合：既没正文也没工具调用。思考型上游偶尔只回 reasoning_content，
			// 或流被静默截断（实测 glm 连读十余个文件后出现过一次）。
			// 当成「回答完毕」收摊的话，界面上就是任务凭空停了、一句话也没有，
			// 用户只能自己猜是不是额度用完了 —— 先重试一次，仍然空就明确中止。
			if strings.TrimSpace(turn.Text) == "" {
				emptyTurns++
				if emptyTurns <= maxEmptyTurnRetries {
					logx.Debugf("会话=%s 第 %d 步是空回合（思考 %d 字、正文 0 字、工具 0 次），重试",
						sess.ID, step, turn.ReasoningLen)
					emit(Event{Type: EventRetry, Error: "模型本轮没有返回内容，正在重试",
						Attempt: emptyTurns, MaxAttempts: maxEmptyTurnRetries + 1})
					continue
				}
				a.save(sess, persist, emit)
				if turn.ReasoningLen > 0 {
					return fmt.Errorf("模型连续 %d 次只返回思考、没有正文也没有工具调用，本轮中止。"+
						"重发一句「继续」通常就能接上；反复出现请调大设置里的「输出上限」或换个模型", emptyTurns)
				}
				return fmt.Errorf("模型连续 %d 次返回空内容，本轮中止。可重发这句，或换个模型重试", emptyTurns)
			}
			a.save(sess, persist, emit)
			emit(Event{Type: EventDone, ModelID: rm.ID})
			return nil
		}

		if len(blocks) > 0 {
			sess.appendMessages(llm.AssistantBlocksMessage(blocks))
		}
		transientNudges = nil
		for _, tc0 := range turn.ToolCalls {
			if tc0.Name == "goal_verify" {
				goalVerifiedThisTurn = true
			}
		}

		if err := a.executeToolBatch(ctx, sess, sessStep, rm.ID, turn.ToolCalls, persist, emit, guard); err != nil {
			a.save(sess, persist, emit)
			return err
		}
		a.save(sess, persist, emit)
		// 整批结果已写入历史，继续执行时不会留下未配对的工具调用。
		if guard != nil && guard.count >= 2 {
			hint, stop := guard.feedback(turn.ToolCalls[0].Name)
			if stop != nil {
				return stop
			}
			if hint != "" {
				emit(Event{Type: EventInfo, ModelID: rm.ID, Text: hint})
				transientNudges = append(transientNudges, llm.TextMessage(llm.RoleUser, "[系统检查] "+hint))
			}
		}
	}

	a.save(sess, persist, emit)
	if err := ctx.Err(); err != nil {
		return err
	}
	return fmt.Errorf("已达到工具调用轮数上限（%d 轮），任务尚未完成；可在设置 > 常规中调整 max_steps 后重试", limit)
}

// save 持久化会话（persist=false 的临时子智能体会话直接跳过）。
// 失败不再静默吞掉：历史版本用 `_ = a.history.Save(...)`，一旦 SQLite 写入
// 失败（锁冲突、缓存被换出等）就会「对话消失但界面正常」，排查时毫无线索。
//
// 传入 emit 时，失败会向用户推一条 info 提示（每会话只报第一次，避免 DB
// 故障期间每一步都刷一条）：「界面正常但内容没存上」必须让人看得见。
func (a *Agent) save(sess *Session, persist bool, emit ...Emitter) {
	if !persist {
		return
	}
	if err := a.history.Save(sess.ID); err != nil {
		logx.Errorf("会话持久化失败（会话=%s）：%v", sess.ID, err)
		if len(emit) > 0 && emit[0] != nil && sess.markSaveWarned() {
			emit[0](Event{Type: EventInfo,
				Text: "会话保存失败，本次对话内容可能不会被持久化（详见服务端日志）"})
		}
	}
}

// partialTurnReason 生成「半截回合」里工具结果位上的说明文案。
//
// 这些工具调用从未真正执行过，结果位必须写清原因：一是让模型知道刚才那次
// 调用没成（续跑时不会以为自己已经拿到了结果），二是让用户在历史回放里
// 看得出这一轮是被打断的。
func partialTurnReason(ctx context.Context, err error) string {
	if ctxErr := ctx.Err(); ctxErr != nil {
		return "本轮被用户打断，该工具调用未执行"
	}
	return fmt.Sprintf("本轮因上游/传输错误中止，该工具调用未执行：%v", err)
}

// recordPartialTurn 把被打断的一轮（正文 + 已拼装完的工具调用）记入历史。
//
// 两个理由：
//  1. 正文早已通过 EventText 推给前端 —— 不入账就是「界面显示着一段历史里
//     不存在的回复」，刷新即消失，用户会以为丢消息；
//  2. 已拼装完成的 tool_use 若不配 tool_result，历史就是一条违反上游硬约束的
//     序列（tool_use 必须紧跟配对的 tool_result），下一轮请求会被严格上游直接
//     400。它们从未执行，所以一律补「未执行」错误结果。
//
// 没有任何内容（连正文都没有）时不写空消息，保持历史干净。
func (a *Agent) recordPartialTurn(sess *Session, turn *llm.AssistantTurn, reason string) {
	if sess == nil || turn == nil {
		return
	}
	// 上游用思考签名时（Gemini 3），签名是工具调用的一部分：被截断的那次调用
	// 很可能还没等到签名就断了，而缺签名的 tool_use 回送会被上游直接 400
	//（INVALID_ARGUMENT: Function call is missing a thought_signature）。
	// 判据：本轮只要有一条带签名，就说明上游确实在用签名 —— 那么不带签名的那些
	// 宁可丢弃（回到「只留正文」的老行为），也不要写进历史换来一次 400。
	needSig := false
	for _, tc := range turn.ToolCalls {
		if tc.ThoughtSig != "" {
			needSig = true
			break
		}
	}

	blocks := make([]llm.ContentBlock, 0, len(turn.ToolCalls)+1)
	if strings.TrimSpace(turn.Text) != "" {
		blocks = append(blocks, llm.ContentBlock{Type: llm.BlockText, Text: turn.Text})
	}
	recorded := make([]llm.ToolCall, 0, len(turn.ToolCalls))
	for _, tc0 := range turn.ToolCalls {
		if needSig && tc0.ThoughtSig == "" {
			continue
		}
		// 与正常路径一致：上游看到的是清洗后的 wire 名，历史里存注册名。
		tc := tc0

		blocks = append(blocks, llm.ContentBlock{
			Type:       llm.BlockToolUse,
			ID:         tc.ID,
			Name:       tc.Name,
			Input:      tc.Input,
			ThoughtSig: tc.ThoughtSig,
		})
		recorded = append(recorded, tc)
	}
	if len(blocks) == 0 {
		return
	}
	// 标记「这是一轮被截断的回复」：纯文本的半截轮次与真终稿形状完全相同，
	// 没有这个标记 UnfinishedTurnAnchor 会把它当成「已完成」，「继续」圆环就再也
	// 挂不出来了（这正是「流式吐字时按 Esc」之后圆环不见的根因）。
	msg := llm.AssistantBlocksMessage(blocks)
	msg.Origin = OriginPartial
	sess.appendMessages(msg)
	for _, tc := range recorded {
		sess.appendMessages(llm.ToolResultMessage(tc.ID, reason, true))
	}
}

// partialCall 是流式拼装中的工具调用。
type partialCall struct {
	name string
	args strings.Builder
	// sig 累加上游随该工具调用下发的「思考签名」。它必须跟着这条调用一起
	// 存进历史并原样回送，否则 Gemini 一类上游会在下一轮直接 400。
	sig strings.Builder
}

// consumeStream 消费流式事件并拼装为一轮助手回复。
// 顺带把 LLM 上报的用量（EventUsage）累计到会话上（内存态，供上下文统计展示）。
func (a *Agent) consumeStream(ctx context.Context, sess *Session, stream <-chan llm.StreamEvent, emit Emitter) (*llm.AssistantTurn, error) {
	return a.consumeStreamFor(ctx, sess, "", false, stream, emit)
}

func (a *Agent) consumeStreamFor(ctx context.Context, sess *Session, modelID string, persist bool, stream <-chan llm.StreamEvent, emit Emitter) (*llm.AssistantTurn, error) {
	turn := &llm.AssistantTurn{}
	parts := map[string]*partialCall{}
	order := make([]string, 0, 4)
	var errMsg string

streamLoop:
	for {
		var ev llm.StreamEvent
		select {
		case <-ctx.Done():
			return turn, ctx.Err()
		case next, ok := <-stream:
			if !ok {
				break streamLoop
			}
			ev = next
		}
		if err := ctx.Err(); err != nil {
			return turn, err
		}
		switch ev.Type {
		case llm.EventTextDelta:
			turn.Text += ev.Text
			emit(Event{Type: EventText, ModelID: modelID, Text: ev.Text})
		case llm.EventReasoningDelta:
			turn.ReasoningLen += len([]rune(ev.Text))
			emit(Event{Type: "reasoning", ModelID: modelID, Text: ev.Text})
		case llm.EventUsage:
			if ev.Usage != nil {
				sess.AddUsageFor(modelID, *ev.Usage)
				if persist && a.memoryStore != nil && modelID != "" && sess != nil {
					_ = a.memoryStore.AddModelUsage(
						sess.ID, modelID,
						int64(ev.Usage.InputTokens),
						int64(ev.Usage.CachedTokens),
						int64(ev.Usage.CacheCreationTokens),
						int64(ev.Usage.OutputTokens),
					)
				}
			}
		case llm.EventToolUseStart:
			if _, ok := parts[ev.ToolUseID]; !ok {
				parts[ev.ToolUseID] = &partialCall{name: ev.ToolName}
				order = append(order, ev.ToolUseID)
			} else if ev.ToolName != "" {
				parts[ev.ToolUseID].name = ev.ToolName
			}
			// 工具调用参数开始生成：立刻通知前端（大参数如整页写入要生成
			// 数十 KB，期间若只靠 tool_call 事件，界面会几分钟毫无反馈）。
			// 只在首个工具开始时发一次，避免多工具并行时重复打扰。
			if len(order) == 1 {
				emit(Event{Type: EventToolPending, ToolName: ev.ToolName})
			}
		case llm.EventToolUseDelta:
			if p, ok := parts[ev.ToolUseID]; ok {
				if ev.ThoughtSig != "" {
					p.sig.WriteString(ev.ThoughtSig)
				} else {
					p.args.WriteString(ev.InputDelta)
				}
			}
		case llm.EventError:
			errMsg = ev.Error
			// 不在此 emit：致命错误返回给调用方（WS 层）会统一发一次，
			// 在这发就会显示两遍。部分内容被截断的情况见函数末尾补一条。
		}
	}

	// 先把已拼装的工具调用装好，再判错。
	//
	// 顺序很关键：上游中途报错 / 用户打断时，这些调用已经生成完毕（参数可能被
	// 截断，用 "{}" 兜底），调用方要拿它们入账（见 recordPartialTurn）——
	// 提前返回会让「界面上正在生成的工具卡片」在历史里凭空消失，
	// 续跑时模型也不知道自己刚才想干什么。
	for _, id := range order {
		p := parts[id]
		args := strings.TrimSpace(p.args.String())
		if args == "" || !json.Valid([]byte(args)) {
			args = "{}"
		}
		turn.ToolCalls = append(turn.ToolCalls, llm.ToolCall{
			ID:         id,
			Name:       p.name,
			Input:      json.RawMessage(args),
			ThoughtSig: strings.TrimSpace(p.sig.String()),
		})
	}

	if err := ctx.Err(); err != nil {
		return turn, err
	}
	if errMsg != "" {
		return turn, fmt.Errorf("%s", errMsg)
	}
	return turn, nil
}

// renderToolResult 将工具结果序列化为回填给模型的文本。
func renderToolResult(res *tools.ToolResult) string {
	if res == nil {
		return "（无结果）"
	}
	data, err := json.Marshal(res)
	if err != nil {
		return res.Error
	}
	return string(data)
}
