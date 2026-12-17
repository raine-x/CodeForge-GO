package agent

import (
	"container/list"
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"math"
	"strings"
	"sync"
	"time"

	"codeforge/pkg/llm"
	"codeforge/pkg/store"
)

// SessionMeta 是会话的轻量元信息。
// WorkspaceName 是所属项目的显示名（未设置时为空串，前端回落到路径末段）。
type SessionMeta struct {
	ID                string    `json:"id"`
	Workspace         string    `json:"workspace"`
	WorkspaceName     string    `json:"workspace_name"`
	Title             string    `json:"title"`
	ModelID           string    `json:"model_id,omitempty"`
	CreatedAt         time.Time `json:"created_at"`
	UpdatedAt         time.Time `json:"updated_at"`
	MessageCount      int       `json:"message_count"`
	ArchivedAt        int64     `json:"archived_at"` // 0 = 未归档
	PinnedAt          int64     `json:"pinned_at"`   // 0 = 未置顶
	WorkspacePinnedAt int64     `json:"workspace_pinned_at,omitempty"`
	// WorkedMS 是该会话最近一轮的工作耗时（毫秒，0 = 还没跑过）。
	WorkedMS int64 `json:"worked_ms,omitempty"`
}

// Session 是一次完整会话。
//
// 并发约定（2026-09-23 补齐）：mu 守护 Messages / Title / 压缩态 / 用量 /
// lastUserInput 等全部可变字段。写者只有「持有运行权的循环 goroutine」
// （同会话互斥见 Agent.beginRunWait），读者可以是任意 goroutine（其它连接的
// historyEvent、ContextStat、REST 处理器）。跨 goroutine 读一律走带锁的
// 快照方法（SnapshotForRender / UsageSnapshot / compressionState），
// 不要直接读字段。
type Session struct {
	mu        sync.RWMutex
	ID        string
	Workspace string
	Title     string
	// ModelID 是该会话绑定的模型 ID（空串 = 跟随全局默认模型）。
	ModelID   string
	CreatedAt time.Time
	UpdatedAt time.Time
	Messages  []llm.Message

	// lastUserInput 是本会话最近一条用户输入（技能触发词匹配用）。
	// 必须挂在 Session 上：挂在 Agent 上会被并发会话互相覆盖。
	lastUserInput string

	// continueHint 是「接着上一轮继续跑」的一次性系统提示尾巴（见 Agent.ContinueTurn）。
	//
	// 为什么走系统提示而不是追加一句用户消息「继续」：那会在历史里留下一条
	// 与用户意图无关的假提问 —— 用户没说过「继续」，是程序替他说的。历史回放
	// 时这条假消息仍在（用户会问「我什么时候说过继续」），而且模型分不清
	// 「被中断后接着跑」与「用户新提了一个要求」，容易从头再来一遍。
	//
	// 只在本次运行内有效：ContinueTurn 入口置位、出口清空，不落库、不进 Messages。
	continueHint string

	// goal 是目标模式的账本（nil = 没开启目标）。目标模式在 @goal_mode 触发后
	// 由 goal_verify 置位，判定通过才清空 —— 这样「目标未验证通过就不许宣布完成」
	// 这件事对模型是**每步可见的事实**，而不是要靠它自己记住的约定。
	//
	// 刻意与其它会话字段共用 s.mu：同一把锁保护整份会话状态，
	// 免得出现「两处状态各有一把锁」的错觉（那种结构迟早会漏掉一把）。
	goal *GoalState

	// engaged 记录漏洞挖掘/逆向分析插件的「进行中」会话态（nil = 没开过）。
	// 与 goal 同理按会话隔离；进程内存态不持久化 —— 重启即重置，代价只是
	// 用户重新输入一次触发词，而落盘错了反而会让指南在无关会话里常驻。
	// 推进逻辑在 Agent.updateEngagements（触发词开、关闭词关）。
	engaged map[string]bool

	// saveWarned 记录「持久化失败已告知用户」：DB 故障期间每步都会失败，
	// 只在第一次推 info 提示，避免刷屏（见 Agent.save）。
	saveWarned bool

	// ---- 上下文压缩缓存（刻意不持久化：摘要可从 Messages 重新生成）----
	//
	// Messages 永远是完整历史，压缩只影响「送模视图」（见 Agent.requestView）。
	// 把压缩状态放在 Session 上而不是全局 map，生命周期与缓存会话一致，
	// 会话被删除/换出时自动释放。
	//
	// compressedUpTo 表示 Messages[:compressedUpTo] 已被 summaryText 覆盖。
	compressedUpTo int
	summaryText    string

	// ---- 用量统计（进程内存态，不持久化；重启后从零累计）----
	//
	// 由 LLM 适配器在每轮流结束时上报（llm.EventUsage），consumeStream 累加到这里。
	// 放在 Session 上与压缩缓存同理：生命周期跟随缓存会话，删除/换出自动释放。
	usageIn  int // 累计输入 tokens（含缓存命中部分）
	usageHit int // 其中命中上游缓存的 tokens
	usageOut int // 累计输出 tokens

	// reqEstimate 是「上一次真正发给上游的请求」的估算总量
	//（系统提示 + 工具定义 + 消息），用于和上游回报的真实值做比对。
	reqEstimate int

	// tokenFactor 是估算器的**校准系数** = 真实输入 / 估算输入。
	//
	// 为什么需要它：EstimateTokens 对代码/JSON 会低估（代码约 3–3.5 字符/token，
	// 而估算按 4 字符/token 计），压缩线又只留 5% 余量。两者叠加会稳定出现
	// 「判定没超预算、真请求却超窗」—— 2026-09-21 实测：输入 134145 被判为未超，
	// 请求发出后被上游 400 拒绝，整轮任务白跑。
	//
	// 拿到真实值后按比例放大估算，压缩就会在该触发的时候触发
	//（也就是「在合适的时间压缩」，而不是撞墙之后）。
	//
	// 只放大不缩小（下限 1.0）：宁可早压 —— 压缩是幂等的，多压一次只多花一点
	// 摘要成本；漏压的代价是整轮失败。
	tokenFactor float64
	// modelFactors 按 modelID 独立保存估算校准系数（切换不同分词器的模型不互相污染）。
	modelFactors map[string]float64
}

// WorkspaceSnapshot 与 SetWorkspace 在同一把会话锁下读写。
func (s *Session) WorkspaceSnapshot() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.Workspace
}

// ModelIDSnapshot 返回该会话绑定的模型 ID（空串 = 跟随全局默认模型）。
func (s *Session) ModelIDSnapshot() string {
	if s == nil {
		return ""
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.ModelID
}

// SetModelID 设置该会话绑定的模型 ID（空串 = 恢复跟随全局默认）。
func (s *Session) SetModelID(modelID string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.ModelID = strings.TrimSpace(modelID)
	s.mu.Unlock()
}

// AddUsage 累计一次请求的用量（供上下文统计展示「已使用总 / 缓存命中 / 未命中」）。
// 调用方不止属主循环：子智能体 goroutine 也会把消耗并到父会话上，必须加锁。
func (s *Session) AddUsage(u llm.Usage) {
	s.AddUsageFor("", u)
}

// AddUsageFor 累计指定模型的一次请求用量，并同步校准该模型的估算系数。
func (s *Session) AddUsageFor(modelID string, u llm.Usage) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.usageIn += u.InputTokens
	s.usageHit += u.CachedTokens
	s.usageOut += u.OutputTokens
	s.calibrateTokenFactorFor(modelID, u.InputTokens)
}

// mergeUsage 把别的会话（子智能体）的用量并进本会话的计费口径。
//
// 刻意**不**做估算器校准（对比 AddUsage）：tokenFactor 是「本会话自己的
// 估算 vs 上游真实」配出来的比值，拿子会话的真实值去除父会话的 reqEstimate
// 是张冠李戴，会把系数带偏。子会话有它自己的 Session，校准在它那边完成。
func (s *Session) mergeUsage(in, hit, out int) {
	if s == nil || (in == 0 && hit == 0 && out == 0) {
		return
	}
	s.mu.Lock()
	s.usageIn += in
	s.usageHit += hit
	s.usageOut += out
	s.mu.Unlock()
}

// UsageSnapshot 返回用量三元组的快照（跨 goroutine 读走这里）。
func (s *Session) UsageSnapshot() (in, hit, out int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.usageIn, s.usageHit, s.usageOut
}

// SetLastUserInput 记录本会话最近一条用户输入。
func (s *Session) SetLastUserInput(text string) {
	s.mu.Lock()
	s.lastUserInput = text
	s.mu.Unlock()
}

// LastUserInput 返回本会话最近一条用户输入。
func (s *Session) LastUserInput() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.lastUserInput
}

// SetEngaged 开/关某内置插件的会话级「进行中」状态（on=false 即移除）。
func (s *Session) SetEngaged(pluginID string, on bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !on {
		delete(s.engaged, pluginID) // nil map 上 delete 是安全空操作
		return
	}
	if s.engaged == nil {
		s.engaged = map[string]bool{}
	}
	s.engaged[pluginID] = true
}

// Engaged 报告某内置插件在本会话是否处于进行中。
func (s *Session) Engaged(pluginID string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.engaged[pluginID]
}

// SetContinueHint 设置「接着上一轮继续跑」的一次性系统提示尾巴（空串 = 清除）。
// 生命周期由 Agent.ContinueTurn 掌控：入口置位、出口清空。
func (s *Session) SetContinueHint(hint string) {
	s.mu.Lock()
	s.continueHint = hint
	s.mu.Unlock()
}

// ContinueHint 返回本轮的一次性「继续」提示（空串 = 没有）。
func (s *Session) ContinueHint() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.continueHint
}

// appendMessages 追加消息到历史（写者须为持有运行权的循环 goroutine），
// 返回**第一条**被追加消息的下标。
//
// 返回下标是因为调用方有时需要「自己刚写进去的那条」的位置：往回滚一段
// 历史时不能用「最后一条」—— appendSteers 会在循环运行中往尾部追加转向
// 指令，那时的最后一条并不是本轮写的。
func (s *Session) appendMessages(msgs ...llm.Message) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	base := len(s.Messages)
	s.Messages = append(s.Messages, msgs...)
	return base
}

// setReqEstimate 记录「上一次真正发给上游的请求」的估算总量。
func (s *Session) setReqEstimate(n int) {
	s.mu.Lock()
	s.reqEstimate = n
	s.mu.Unlock()
}

// SnapshotForRender 返回（标题, 消息切片副本），供其它 goroutine 序列化/回放。
// 副本只拷切片头一层：Message/Block 均按只读使用，与 llm 适配器的约定一致。
func (s *Session) SnapshotForRender() (string, []llm.Message) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	msgs := append([]llm.Message(nil), s.Messages...)
	return s.Title, msgs
}

// TitleSnapshot 返回标题快照（跨 goroutine 只读标题时用，避免整份消息拷贝）。
func (s *Session) TitleSnapshot() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.Title
}

// markSaveWarned 标记「持久化失败已告知」，返回本次是否需要提示（仅第一次）。
func (s *Session) markSaveWarned() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.saveWarned {
		return false
	}
	s.saveWarned = true
	return true
}

// countAssistantMessages 统计助手消息条数。
// 每完成一步 ReAct 恰好追加一条助手消息，因此它同时是「已完成的步骤数」——
// 检查点的会话级步骤号（stepBase + 本轮第几步）就靠它对齐消息位置。
func countAssistantMessages(msgs []llm.Message) int {
	n := 0
	for _, m := range msgs {
		if m.Role == llm.RoleAssistant {
			n++
		}
	}
	return n
}

// calibrateTokenFactor 用上游回报的真实输入 tokens 校准估算器。
//
// 真实值比估算大多少，后续估算就按同样的比例放大 —— 这样压缩线才真正
// 对应「上游眼里的占用量」，而不是「我们自己算出来的乐观数字」。
func (s *Session) calibrateTokenFactor(realInput int) {
	s.calibrateTokenFactorFor("", realInput)
}

func (s *Session) calibrateTokenFactorFor(modelID string, realInput int) {
	if s == nil || s.reqEstimate <= 0 || realInput <= 0 {
		return
	}
	f := float64(realInput) / float64(s.reqEstimate)
	if f < 1 {
		f = 1 // 只放大不缩小：宁可早压，别漏压
	}
	if f > maxTokenFactor {
		f = maxTokenFactor
	}
	s.tokenFactor = f
	if id := strings.TrimSpace(modelID); id != "" {
		if s.modelFactors == nil {
			s.modelFactors = map[string]float64{}
		}
		s.modelFactors[id] = f
	}
}

func (s *Session) calibratedEstimate(msgs []llm.Message) int {
	return s.calibratedEstimateFor("", msgs)
}

func (s *Session) calibratedEstimateFor(modelID string, msgs []llm.Message) int {
	n := EstimateTokens(msgs)
	if n <= 0 {
		return n
	}
	f := uncalibratedTokenFactor
	s.mu.RLock()
	if id := strings.TrimSpace(modelID); id != "" && s.modelFactors != nil {
		if mf := s.modelFactors[id]; mf > 0 {
			f = mf
		} else if s.tokenFactor > 0 {
			f = s.tokenFactor
		}
	} else if s.tokenFactor > 0 {
		f = s.tokenFactor
	}
	s.mu.RUnlock()
	if f <= 1 {
		return n
	}
	return int(math.Round(float64(n) * f))
}

// compressionState 返回（是否处于压缩态、被摘要覆盖的消息条数）。
// 越界（历史被 Regenerate 截断或整体替换）时按未压缩处理。
func (s *Session) compressionState() (bool, int) {
	if s == nil {
		return false, 0
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.compressedUpTo <= 0 || strings.TrimSpace(s.summaryText) == "" {
		return false, 0
	}
	if s.compressedUpTo > len(s.Messages) {
		return false, 0
	}
	return true, s.compressedUpTo
}

// normalizeCompression 自愈压缩状态：历史被回退（Regenerate 截断）或整体替换
// （换会话、测试直接赋值）后，压缩游标可能越过末尾，必须复位，
// 否则 requestView 会切出不存在的区间、或把摘要错误地覆盖到新历史上。
func (s *Session) normalizeCompression() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.compressedUpTo < 0 {
		s.compressedUpTo = 0
	}
	if s.compressedUpTo > len(s.Messages) ||
		(s.compressedUpTo > 0 && strings.TrimSpace(s.summaryText) == "") {
		s.compressedUpTo = 0
		s.summaryText = ""
	}
}

// repairDanglingToolUse 给末尾「没有结果」的工具调用补一条说明性 tool_result。
//
// 只在**最后一条消息**是含 tool_use 的助手消息时才动手 —— 那正是「工具执行到
// 一半进程被杀 / 被强杀」留下的形状。此时会话末尾挂着没有结果的 tool_use，
// 而上游对消息序列有硬约束（每个 tool_use 必须紧跟同 ID 的结果），带着它续跑
// 会被 400 拒绝，用户看到的却只是「模型又报错了」。
//
// 补一条「未执行」的结果，而不是把这条调用删掉：删掉等于连「模型决定做过什么」
// 一起抹了，而续跑恰恰需要它当上下文 —— 2026-09-22 用户投诉的正是「打断后记录
// 被抹掉」，不该在这里制造第二处同类丢失。
//
// 返回补上的工具调用 ID；无需修复时返回 nil。
func (s *Session) repairDanglingToolUse() []string {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.Messages) == 0 {
		return nil
	}
	last := s.Messages[len(s.Messages)-1]
	if last.Role != llm.RoleAssistant {
		return nil
	}
	// 同一条消息里可能并存正文与多个 tool_use；只有真正没有结果的才算残缺。
	replied := map[string]bool{}
	for _, b := range last.Content {
		if b.Type == llm.BlockToolResult {
			replied[b.ToolUseID] = true
		}
	}
	var fixed []string
	for _, b := range last.Content {
		if b.Type != llm.BlockToolUse || b.ID == "" || replied[b.ID] {
			continue
		}
		fixed = append(fixed, b.ID)
	}
	for _, id := range fixed {
		s.Messages = append(s.Messages, llm.ToolResultMessage(id,
			"（本轮在工具执行完成前被中断，该工具没有产出结果）", true))
	}
	return fixed
}

// defaultMaxCachedSessions 是 History.cache 的默认内存缓存上限（条数）。
const defaultMaxCachedSessions = 128

// History 负责会话历史的持久化（SQLite）与缓存。
//
// workspace 语义：会话按工作区隔离。workspace 为空（未选择工作区）时，
// 会话挂在空串下、只与空工作区互通；切换工作区即切换数据视图。
// mu 守护 cache：WS 每连接一个 dispatch goroutine、run goroutine、REST 处理器
// 都会读写它，map 并发读写是进程级 fatal，不是普通数据竞争。
// 锁序固定为 h.mu → Session.mu（evictLocked / DeleteWorkspace 持 h.mu 时读 Session），
// 反向持锁会死锁。
type History struct {
	mu            sync.RWMutex
	st            *store.Store
	cache         map[string]*Session
	maxCache      int
	lru           *list.List
	lruNodes      map[string]*list.Element
	pinned        map[string]int
	activeChecker func(string) bool

	// onDelete 是「会话被删除」时的副作用钩子（main.go 注入，用来清掉
	// 该会话的工具结果外置目录）。
	//
	// 为什么做成钩子而不是直接持有 store：History 属于 pkg/agent，
	// 外置存储属于 pkg/tools，两者本不该互相持有（谁先初始化、谁持有谁
	// 都没有道理）。这里只留一个回调，落点由组装方决定。
	// 清理**失败不阻断删除** —— 会话没了就该没了，外置目录是缓存。
	onDelete func(sessionID string)
}

// SetOnDelete 装配「会话删除后」钩子。
func (h *History) SetOnDelete(fn func(sessionID string)) {
	h.mu.Lock()
	h.onDelete = fn
	h.mu.Unlock()
}

// SetActiveChecker 注册外部活跃会话判定钩子（如 Agent.running 检查）。
// 判定函数不得回调 History 的任何方法，避免锁序反转。
func (h *History) SetActiveChecker(fn func(sessionID string) bool) {
	h.mu.Lock()
	h.activeChecker = fn
	h.mu.Unlock()
}

// SetMaxCachedSessions 设置内存缓存会话数上限（<=0 时恢复默认值），并立即逐出多余空闲会话。
func (h *History) SetMaxCachedSessions(n int) {
	if n <= 0 {
		n = defaultMaxCachedSessions
	}
	h.mu.Lock()
	h.ensureCacheLocked()
	h.maxCache = n
	h.evictLocked("")
	h.mu.Unlock()
}

// MaxCachedSessions 返回当前内存缓存会话数上限。
func (h *History) MaxCachedSessions() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	if h.maxCache <= 0 {
		return defaultMaxCachedSessions
	}
	return h.maxCache
}

// CachedLen 返回当前缓存在内存中的会话数。
func (h *History) CachedLen() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.cache)
}

// Pin 增加指定会话的缓存固定引用计数，避免在活跃运行期间被 LRU 逐出。
// 允许嵌套配对调用，需与 Unpin 一一对应。
func (h *History) Pin(id string) {
	if id == "" {
		return
	}
	h.mu.Lock()
	h.ensureCacheLocked()
	h.pinned[id]++
	if _, ok := h.cache[id]; ok {
		h.touchLocked(id)
	}
	h.mu.Unlock()
}

// Unpin 释放一次会话缓存固定；计数归零且超出上限时尝试逐出多余空闲会话。
func (h *History) Unpin(id string) {
	if id == "" {
		return
	}
	h.mu.Lock()
	h.ensureCacheLocked()
	if cur := h.pinned[id]; cur <= 1 {
		delete(h.pinned, id)
	} else {
		h.pinned[id] = cur - 1
	}
	h.evictLocked("")
	h.mu.Unlock()
}

func (h *History) ensureCacheLocked() {
	if h.cache == nil {
		h.cache = map[string]*Session{}
	}
	if h.lru == nil {
		h.lru = list.New()
	}
	if h.lruNodes == nil {
		h.lruNodes = map[string]*list.Element{}
	}
	if h.pinned == nil {
		h.pinned = map[string]int{}
	}
	if h.maxCache <= 0 {
		h.maxCache = defaultMaxCachedSessions
	}
}

func (h *History) touchLocked(id string) {
	if el, ok := h.lruNodes[id]; ok {
		h.lru.MoveToBack(el)
		return
	}
	h.lruNodes[id] = h.lru.PushBack(id)
}

func (h *History) removeCacheLocked(id string) {
	delete(h.cache, id)
	if el, ok := h.lruNodes[id]; ok {
		h.lru.Remove(el)
		delete(h.lruNodes, id)
	}
}

// isProtectedLocked 判断会话当前是否不可被 LRU 逐出（被 Pin、外部判定活跃、或持有进程内进行中状态）。
// 调用方已持 h.mu，此处遵循 h.mu → Session.mu 锁序。
func (h *History) isProtectedLocked(id string, s *Session) bool {
	if h.pinned[id] > 0 {
		return true
	}
	if h.activeChecker != nil && h.activeChecker(id) {
		return true
	}
	if s == nil {
		return false
	}
	s.mu.RLock()
	active := (s.goal != nil && s.goal.Goal != "") || len(s.engaged) > 0 || s.continueHint != ""
	s.mu.RUnlock()
	return active
}

func (h *History) evictLocked(keepID string) {
	if h.maxCache <= 0 || h.lru == nil {
		return
	}
	for el := h.lru.Front(); len(h.cache) > h.maxCache && el != nil; {
		next := el.Next()
		id := el.Value.(string)
		if id == keepID {
			el = next
			continue
		}
		s, ok := h.cache[id]
		if !ok {
			h.lru.Remove(el)
			delete(h.lruNodes, id)
			el = next
			continue
		}
		if h.isProtectedLocked(id, s) {
			el = next
			continue
		}
		h.removeCacheLocked(id)
		el = next
	}
}

func (h *History) fireDelete(id string) {
	h.mu.RLock()
	fn := h.onDelete
	h.mu.RUnlock()
	if fn != nil {
		fn(id)
	}
}

// NewHistory 构造会话历史管理器（st 为已打开的 SQLite 存储）。
func NewHistory(st *store.Store) *History {
	return &History{
		st:       st,
		cache:    map[string]*Session{},
		maxCache: defaultMaxCachedSessions,
		lru:      list.New(),
		lruNodes: map[string]*list.Element{},
		pinned:   map[string]int{},
	}
}

// Create 新建一个会话（挂到 workspace 下）。
func (h *History) Create(workspace, title string) (*Session, error) {
	if strings.TrimSpace(title) == "" {
		title = "新会话"
	}
	now := time.Now()
	s := &Session{ID: newID(), Workspace: workspace, Title: title, CreatedAt: now, UpdatedAt: now}
	if err := h.st.CreateSession(s.ID, workspace, s.Title, now); err != nil {
		return nil, err
	}
	h.mu.Lock()
	h.ensureCacheLocked()
	h.cache[s.ID] = s
	h.touchLocked(s.ID)
	h.evictLocked(s.ID)
	h.mu.Unlock()
	return s, nil
}

// CreateProject returns an empty id on a workspace conflict.
func (h *History) CreateProject(workspace, name string) (string, error) {
	id := newID()
	created, err := h.st.CreateProject(id, workspace, name)
	if !created || err != nil {
		return "", err
	}
	return id, nil
}

// Get 读取一个会话（优先命中缓存）。
func (h *History) Get(id string) (*Session, bool) {
	h.mu.Lock()
	h.ensureCacheLocked()
	if s, ok := h.cache[id]; ok {
		h.touchLocked(id)
		h.evictLocked(id)
		h.mu.Unlock()
		return s, true
	}
	h.mu.Unlock()
	row, ok, err := h.st.GetSession(id)
	if err != nil || !ok {
		return nil, false
	}
	msgs, err := h.st.SessionMessages(id)
	if err != nil {
		return nil, false
	}
	factors, _ := h.st.ListModelFactors(id)
	sess := &Session{
		ID:        row.ID,
		Workspace: row.Workspace,
		Title:     row.Title,
		ModelID:   row.ModelID,
		CreatedAt: row.CreatedAt,
		UpdatedAt: row.UpdatedAt,
		Messages:  msgs,
		// 恢复压缩状态：重启后不该把已摘要覆盖的历史再发一遍。
		// 越界由 normalizeCompression 兜底（历史可能被回退/整体替换过）。
		compressedUpTo: row.CompressedUpTo,
		summaryText:    row.SummaryText,
		// 恢复校准系数：这是「每次启动第一次不炸上下文」的关键 ——
		// 归零的话第一次请求会用乐观估算判定，把超窗的请求直接发出去。
		tokenFactor:  row.TokenFactor,
		modelFactors: factors,
	}
	sess.normalizeCompression()
	h.mu.Lock()
	h.ensureCacheLocked()
	if existing, ok := h.cache[id]; ok {
		h.touchLocked(id)
		h.mu.Unlock()
		return existing, true
	}
	h.cache[id] = sess
	h.touchLocked(id)
	h.evictLocked(id)
	h.mu.Unlock()
	return sess, true
}

// Save 持久化一个会话（内存缓存对象 → SQLite）。
func (h *History) Save(id string) error { return h.savePending(id, nil) }

// savePending 在副作用发生前保存完整协议对，未知结果仅进入磁盘快照。
func (h *History) savePending(id string, pending []llm.ToolCall) error {
	h.mu.Lock()
	h.ensureCacheLocked()
	s, ok := h.cache[id]
	if ok {
		h.touchLocked(id)
	}
	h.mu.Unlock()
	if !ok {
		return fmt.Errorf("会话不存在: %s", id)
	}
	// Save 会改 UpdatedAt/Title 并通读 Messages 序列化，持写锁覆盖全程。
	s.mu.Lock()
	defer s.mu.Unlock()
	s.UpdatedAt = time.Now()
	if s.Title == "" || s.Title == "新会话" {
		if t := firstUserText(s); t != "" {
			s.Title = truncateRunes(t, 24)
		}
	}
	messages := s.Messages
	if len(pending) > 0 {
		messages = append([]llm.Message(nil), messages...)
		for _, call := range pending {
			messages = append(messages, llm.ToolResultMessage(call.ID, "执行中断，结果未知。先核对实际状态，禁止直接重复执行。", true))
		}
	}
	err := h.st.SaveSession(store.SessionRow{
		ID:        s.ID,
		Workspace: s.Workspace,
		Title:     s.Title,
		ModelID:   s.ModelID,
		CreatedAt: s.CreatedAt,
		UpdatedAt: s.UpdatedAt,
		Messages:  messages,
		// 压缩状态一并落盘，否则重启后被摘要覆盖的历史会原样重发、立刻超窗
		CompressedUpTo: s.compressedUpTo,
		SummaryText:    s.summaryText,
		// 校准系数也落盘：不存则重启归零，第一次请求用最乐观的估算判定，
		// 于是「每次启动的第一次都炸上下文」（2026-09-21 反馈）。
		TokenFactor: s.tokenFactor,
	})
	if err == nil && len(s.modelFactors) > 0 {
		for mid, mf := range s.modelFactors {
			_ = h.st.SetModelFactor(s.ID, mid, mf)
		}
	}
	return err
}

// SetSessionModel 绑定单个会话的模型 ID 并落盘（空串 = 跟随全局默认）。
func (h *History) SetSessionModel(id, modelID string) error {
	modelID = strings.TrimSpace(modelID)
	if err := h.st.SetSessionModel(id, modelID); err != nil {
		return err
	}
	h.mu.RLock()
	s, ok := h.cache[id]
	h.mu.RUnlock()
	if ok && s != nil {
		s.SetModelID(modelID)
	}
	return nil
}

func sessionMetasFromRows(rows []store.SessionMetaRow) []SessionMeta {
	metas := make([]SessionMeta, 0, len(rows))
	for _, r := range rows {
		metas = append(metas, SessionMeta{
			ID:                r.ID,
			Workspace:         r.Workspace,
			WorkspaceName:     r.WorkspaceName,
			Title:             r.Title,
			ModelID:           r.ModelID,
			CreatedAt:         r.CreatedAt,
			UpdatedAt:         r.UpdatedAt,
			MessageCount:      r.MessageCount,
			ArchivedAt:        r.ArchivedAt,
			PinnedAt:          r.PinnedAt,
			WorkspacePinnedAt: r.WorkspacePinnedAt,
			WorkedMS:          r.WorkedMS,
		})
	}
	return metas
}

// List 返回会话元信息（置顶优先，其次按更新时间倒序）。
// workspace 为空返回全部工作区（侧栏分组视图用）；archived 选择归档与否。
func (h *History) List(workspace string, archived bool) []SessionMeta {
	rows, err := h.st.ListSessions(workspace, archived)
	if err != nil {
		return nil
	}
	return sessionMetasFromRows(rows)
}

// SetSessionPinned 置顶或取消置顶一个会话。
func (h *History) SetSessionPinned(id string, pinned bool) (int64, error) {
	return h.st.SetSessionPinned(id, pinned)
}

// ListPinnedSessions 返回全部未归档的置顶会话。
func (h *History) ListPinnedSessions() []SessionMeta {
	rows, err := h.st.ListPinnedSessions()
	if err != nil {
		return nil
	}
	return sessionMetasFromRows(rows)
}

// SetWorkspacePinned 置顶或取消置顶一个项目。
func (h *History) SetWorkspacePinned(workspace string, pinned bool) (int64, error) {
	return h.st.SetWorkspacePinned(workspace, pinned)
}

// ListPinnedWorkspaces 返回全部已置顶项目元信息。
func (h *History) ListPinnedWorkspaces() ([]store.PinnedWorkspaceRow, error) {
	return h.st.ListPinnedWorkspaces()
}

// Archive 归档一个会话。
func (h *History) Archive(id string) error {
	h.mu.Lock()
	h.removeCacheLocked(id) // 归档会话从活跃缓存移除（避免继续续聊）
	h.mu.Unlock()
	return h.st.ArchiveSession(id)
}

// Unarchive 恢复归档的会话。
func (h *History) Unarchive(id string) error { return h.st.UnarchiveSession(id) }

// ArchiveWorkspace 归档整个工作区的会话。
func (h *History) ArchiveWorkspace(workspace string) error {
	return h.st.ArchiveWorkspace(workspace)
}

// UnarchiveWorkspace 恢复整个工作区的会话（与 ArchiveWorkspace 对称）。
// 不动缓存：恢复的会话下次 Get/List 时按需从库里读回来。
func (h *History) UnarchiveWorkspace(workspace string) error {
	return h.st.UnarchiveWorkspace(workspace)
}

// ListWorkspaces 返回全部工作区路径（有未归档会话的）。
func (h *History) ListWorkspaces() []string {
	ws, err := h.st.ListWorkspaces()
	if err != nil {
		return nil
	}
	return ws
}

// SearchProjects 按关键字检索项目分组。
func (h *History) SearchProjects(ctx context.Context, f store.SearchFilter) ([]store.ProjectSearchHit, int, bool, error) {
	return h.st.SearchProjects(ctx, f)
}

// SearchSessions 按关键字检索会话标题与 ID。
func (h *History) SearchSessions(ctx context.Context, f store.SearchFilter) ([]store.SessionSearchHit, int, bool, error) {
	return h.st.SearchSessions(ctx, f)
}

// SearchMessages 按关键字检索会话历史消息文本。
func (h *History) SearchMessages(ctx context.Context, f store.SearchFilter) ([]store.MessageSearchHit, int, bool, error) {
	return h.st.SearchMessages(ctx, f)
}

// SearchMemories 按关键字检索用户记忆。
func (h *History) SearchMemories(ctx context.Context, f store.SearchFilter) ([]store.MemorySearchHit, int, bool, error) {
	return h.st.SearchMemories(ctx, f)
}

// Latest 返回工作区最近更新的会话 id（无则空串）。
func (h *History) Latest(workspace string) string {
	id, err := h.st.LatestSession(workspace)
	if err != nil {
		return ""
	}
	return id
}

// SetWorked 记录该会话最近一轮的工作耗时（毫秒）。
//
// 落盘而不是只放内存：服务重启后界面仍要能显示「工作了 X 时间」，
// 否则用户看到的就是「计时功能坏了」。
func (h *History) SetWorked(id string, ms int64) error {
	return h.st.SetSessionWorked(id, ms)
}

// Rename 重命名会话。
func (h *History) Rename(id, title string) error {
	h.mu.RLock()
	s, ok := h.cache[id]
	h.mu.RUnlock()
	if ok {
		s.mu.Lock()
		s.Title = title
		s.mu.Unlock()
	}
	return h.st.RenameSession(id, title)
}

// RenameIfDefault 仅当会话当前标题仍为默认/首句回退标题时才更新为新标题，
// 避免异步静默命名覆盖用户手动修改过的标题。
func (h *History) RenameIfDefault(id, fallback, title string) (bool, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return false, nil
	}
	h.mu.RLock()
	s, ok := h.cache[id]
	h.mu.RUnlock()
	if !ok {
		return false, nil
	}
	s.mu.Lock()
	cur := strings.TrimSpace(s.Title)
	isDefault := cur == "" || cur == "新会话" || (fallback != "" && cur == fallback)
	if !isDefault || cur == title {
		s.mu.Unlock()
		return false, nil
	}
	s.Title = title
	s.mu.Unlock()
	if err := h.st.RenameSession(id, title); err != nil {
		return false, err
	}
	return true, nil
}

// SetWorkspace 更新会话归属的工作区（空工作区会话选中工作区后挂靠）。
func (h *History) SetWorkspace(id, workspace string) error {
	h.mu.RLock()
	s, ok := h.cache[id]
	h.mu.RUnlock()
	if ok {
		s.mu.Lock()
		s.Workspace = workspace
		s.mu.Unlock()
	}
	return h.st.SetSessionWorkspace(id, workspace)
}

// SetWorkspaceName 设置项目的显示名（仅显示用）。
// 刻意不改会话归属键：那个键同时是 agent 的工作目录路径，一改就会让项目「失去工作区」。
func (h *History) SetWorkspaceName(workspace, name string) error {
	return h.st.SetWorkspaceName(workspace, name)
}

// Todos 返回会话的任务清单（按 sort 升序）。无会话返回空数组。
func (h *History) Todos(sessionID string) []store.TodoRow {
	todos, err := h.st.ListTodos(sessionID)
	if err != nil {
		return []store.TodoRow{}
	}
	return todos
}

// ReplaceTodos 整体替换会话的任务清单（todo_write 的整表语义）。
func (h *History) ReplaceTodos(sessionID string, todos []store.TodoRow) error {
	return h.st.ReplaceTodos(sessionID, todos)
}

// WorkspaceName 返回项目的显示名（未设置返回空串）。
func (h *History) WorkspaceName(workspace string) string {
	name, err := h.st.WorkspaceName(workspace)
	if err != nil {
		return ""
	}
	return name
}

// Delete 删除一个会话。
func (h *History) Delete(id string) error {
	h.mu.Lock()
	h.removeCacheLocked(id)
	delete(h.pinned, id)
	h.mu.Unlock()
	err := h.st.DeleteSession(id)
	if err == nil {
		h.fireDelete(id)
	}
	return err
}

// DeleteWorkspace 删除整个项目（工作区）下的全部会话，并清掉缓存中属于该项目的会话。
//
// Workspace 字段本身也受 Session.mu 保护（SetWorkspace 会改它），
// 所以判断归属要连 s.mu 一起读 —— 锁序 h.mu → s.mu，与 Get 一致。
func (h *History) DeleteWorkspace(workspace string) error {
	var removed []string
	h.mu.Lock()
	for id, s := range h.cache {
		s.mu.RLock()
		match := s.Workspace == workspace
		s.mu.RUnlock()
		if match {
			h.removeCacheLocked(id)
			delete(h.pinned, id)
			removed = append(removed, id)
		}
	}
	h.mu.Unlock()
	if err := h.st.DeleteWorkspace(workspace); err != nil {
		return err
	}
	// 只有删成功才清外置：删失败时会话还在，外置文件还要留着。
	// 注意只覆盖**缓存里**的会话 —— 未加载过的会话（重启后没碰过的）
	// 其外置目录由启动 GC 兜底。
	for _, id := range removed {
		h.fireDelete(id)
	}
	return nil
}

// firstUserText 提取首条用户消息文本，用于生成会话标题。
func firstUserText(s *Session) string {
	for _, m := range s.Messages {
		if m.Role != llm.RoleUser {
			continue
		}
		for _, b := range m.Content {
			if b.Type == llm.BlockText && strings.TrimSpace(b.Text) != "" {
				return strings.TrimSpace(b.Text)
			}
		}
	}
	return ""
}

func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}

// newID 生成 16 位十六进制随机 ID。
func newID() string {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}

type ExperienceStore interface {
	PhoneExperiences() (map[string]string, error)
	ComparePhoneExperience(id, old, doc string) (bool, error)
}

func (h *History) ExperienceStore() ExperienceStore { return h.st }
