// Package server 提供 Web HTTP & WebSocket 服务。
//
// 安全设计：启动时生成随机 Token，通过 HttpOnly Cookie 下发给浏览器，
// 前端不接触、也不展示 Token；API 与 WebSocket 均校验 Cookie。
package server

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"codeforge/config"
	"codeforge/pkg/agent"
	"codeforge/pkg/llm"
	"codeforge/pkg/logx"
	"codeforge/pkg/platform"
	bplugins "codeforge/pkg/plugins"
	"codeforge/pkg/tools"
	"codeforge/pkg/tools/plugins"
	"codeforge/web"
)

// TokenCookie 是承载会话令牌的 Cookie 名。
const TokenCookie = "codeforge_token"

// ShutdownHeader 是内部关闭接口（/api/shutdown）的令牌请求头，
// 供 codeforge stop 命令使用，与浏览器 Cookie 通道隔离。
const ShutdownHeader = "X-CodeForge-Token"

// Undoer 抽象文件撤销能力（由 builtin.FS 实现）。
type Undoer interface {
	Undo() (string, bool)
	UndoDepth() int
	Root() string
}

// Server 是 CodeForge 的 Web 服务。
// workTimers 记录每一轮工作的起始时刻（按「会话 + 轮次序号」分别记）。
//
// 计时**在服务端**：浏览器只负责把服务端给的时刻显示出来。页面被节流、切到后台、
// 断线重连都不会让计时走偏 —— 前端自己计时的做法在这些场景下必然偏。
//
// 按轮次而不是按会话记：同一会话的新一轮会覆盖旧一轮的起始时刻，若按会话记，
// 旧一轮收尾时会把新一轮的起始记录一起删掉，新一轮的耗时就成了 0。
type workTimers struct {
	mu     sync.Mutex
	starts map[string]time.Time
}

func newWorkTimers() *workTimers {
	return &workTimers{starts: map[string]time.Time{}}
}

// workKey 把「会话 + 轮次」合成一个键。
func workKey(sid string, seq int) string { return fmt.Sprintf("%s#%d", sid, seq) }

// begin 开始一轮计时，返回起始时刻（Unix 毫秒）。
func (t *workTimers) begin(sid string, seq int) int64 {
	now := time.Now()
	t.mu.Lock()
	t.starts[workKey(sid, seq)] = now
	t.mu.Unlock()
	return now.UnixMilli()
}

// end 结束这一轮的计时并返回耗时（毫秒）。没有开始记录时返回 0。
func (t *workTimers) end(sid string, seq int) int64 {
	now := time.Now()
	t.mu.Lock()
	start, ok := t.starts[workKey(sid, seq)]
	if ok {
		delete(t.starts, workKey(sid, seq))
	}
	t.mu.Unlock()
	if !ok {
		return 0
	}
	return now.Sub(start).Milliseconds()
}

// workedMap 返回各会话最近一轮的工作耗时（毫秒）。
//
// 数据来自会话库（落盘），所以**服务重启后仍在** —— 计时是内核算的，
// 记忆也该留在内核这一侧，不能只活在内存里。
func (s *Server) workedMap() map[string]int64 {
	out := map[string]int64{}
	for _, it := range s.agent.History().List("", false) {
		if it.WorkedMS > 0 {
			out[it.ID] = it.WorkedMS
		}
	}
	return out
}

// sessionsFrame 组装会话列表帧：会话列表 + 每个会话最近一轮的工作耗时。
func (s *Server) sessionsFrame() map[string]any {
	return map[string]any{
		"type":   "sessions",
		"items":  s.agent.History().List("", false),
		"worked": s.workedMap(),
	}
}

type Server struct {
	workspaceMu       sync.Mutex     // 串行化默认根目录切换、会话迁移和执行登记
	workspaceUsers    map[string]int // 按 sessionID 计数的活跃执行登记（用于保护会话迁移）
	workspaceDirUsers map[string]int // 按规范工作区路径计数的活跃执行登记（用于保护 DELETE /api/workspaces）

	cfgMu    sync.RWMutex
	cfg      *config.Config
	agent    *agent.Agent
	executor *tools.Executor
	registry *tools.Registry
	fs       Undoer
	token    string
	srv      *http.Server
	listener net.Listener

	// modelStore 是设置页统一管理的模型库（config/models.yaml）。
	modelStore *config.ModelStore
	// providerStore 是模型连接信息的归属地（config/providers.yaml）：
	// 模型条目只留 id，Base URL / 协议 / 密钥由它统一持有。
	providerStore *config.ProviderStore
	// modelPool 按 model_id 懒加载并热缓存 LLM Provider 句柄，支持多会话独立切模。
	modelPool *llm.ModelPool

	// approvals 托管全部活跃 WS 连接与未决 HITL 审批（刷新页面不丢失审批）。
	approvals *ApprovalBroker
	// events 维护每会话单调递增 event_seq 的有界事件环形缓冲（断线重连补放）。
	events *EventLog
	// work 记录每一轮工作的起始时刻：耗时由服务端算，前端只显示。
	work *workTimers
	// detachedRuns 保存 WS 断连时仍有未决审批或其它活跃标签页的后台会话取消句柄。
	detachedMu   sync.Mutex
	detachedRuns map[string]context.CancelFunc

	// plugins 是插件配置（侧栏 MCP 入口展示用）。
	plugins []config.PluginConfig
	// pluginManager 供 /api/plugins 添加/启停后热加载。
	pluginManager *plugins.Manager
	// builtinPlugins 内置插件内核 v2 注册表（main.go 注入）。
	builtinPlugins *bplugins.Registry
	// builtinApply 内置插件开关的运行时应用钩子（无内核注册表时的兼容回退）。
	builtinApply func(id string, on bool)
	// subagentApply 子智能体策略变更后的运行时应用钩子（main.go 注入）。
	subagentApply func()

	// done 在服务开始关闭后关闭，供主流程与信号等待统一收口。
	done       chan struct{}
	shutdownMu sync.Once

	// termux-tools 安装状态（安卓 Termux 平台的建议弹窗用，见 termux.go）。
	termuxState atomic.Int32
	termuxErr   atomic.Value // 最近一次失败的输出尾部（string）

	// fileWalkCache 短时缓存工作区文件列表，避免输入防抖期间反复全量 WalkDir。
	fileWalkMu    sync.Mutex
	fileWalkCache map[string]fileWalkCacheEntry
	fileWalkNow   func() time.Time // 测试可注入时钟，nil 时使用 time.Now
	fileWalkLimit int              // 测试可覆盖单次遍历上限，<=0 时使用 searchFileMaxWalk
}

// SetPluginManager 注入插件管理器（供 /api/plugins 热加载）。
func (s *Server) SetPluginManager(m *plugins.Manager) { s.pluginManager = m }

// SetBuiltinPluginRegistry 注入内置插件内核 v2 注册表（供 /api/builtin-plugins 统一驱动）。
func (s *Server) SetBuiltinPluginRegistry(reg *bplugins.Registry) { s.builtinPlugins = reg }

// BuiltinPluginRegistry 返回当前绑定的内置插件内核注册表。
func (s *Server) BuiltinPluginRegistry() *bplugins.Registry { return s.builtinPlugins }

// New 构造 Web 服务。
func New(cfg *config.Config, ag *agent.Agent, executor *tools.Executor, registry *tools.Registry, fsys Undoer) *Server {
	s := &Server{
		cfg:           cfg,
		agent:         ag,
		executor:      executor,
		registry:      registry,
		fs:            fsys,
		token:         randomToken(),
		modelStore:    config.NewModelStore(modelStorePath(cfg)),
		providerStore: config.NewProviderStore(providerStorePath(cfg)),
		approvals:     NewApprovalBroker(),
		events:        NewEventLog(),
		work:          newWorkTimers(),
		detachedRuns:  make(map[string]context.CancelFunc),
		plugins:       cfg.Plugins,
		done:          make(chan struct{}),
	}
	s.modelPool = llm.NewModelPool(s.resolveModelConfig)
	if s.agent != nil {
		s.agent.SetModelPool(s.modelPool)
		s.agent.SetTitleUpdatedCallback(func(_, _ string) {
			s.broadcastSessions()
		})
	}
	// 把旧 models.yaml（每条模型各自保存 base_url + 密钥）归并成供应商。
	// 失败只记日志不阻断启动：迁移不了顶多维持旧格式，模型照常可用。
	if err := s.ensureProvidersMigrated(); err != nil {
		logx.Errorf("供应商归并失败（模型仍按自带连接信息工作）: %v", err)
	}
	// 启动即把当前生效模型的上下文窗口同步给 Agent：压缩阈值（窗口 × 95%）
	// 从第一轮对话就生效，而不是等用户在设置里点一次「应用」。
	s.SyncContextWindow()
	return s
}

// cfgSnapshot 返回配置的并发安全值拷贝（深拷贝可变切片字段）。
func (s *Server) cfgSnapshot() config.Config {
	s.cfgMu.RLock()
	defer s.cfgMu.RUnlock()
	if s.cfg == nil {
		return config.Config{}
	}
	cp := *s.cfg
	if len(s.cfg.PinnedModels) > 0 {
		cp.PinnedModels = append([]string(nil), s.cfg.PinnedModels...)
	}
	if s.cfg.ThinkingLevels != nil {
		tl := append([]string(nil), (*s.cfg.ThinkingLevels)...)
		cp.ThinkingLevels = &tl
	}
	return cp
}

// withCfgWrite 在写锁内修改 s.cfg 并返回修改后的值拷贝（供锁外 SaveState）。
func (s *Server) withCfgWrite(fn func(*config.Config)) config.Config {
	s.cfgMu.Lock()
	defer s.cfgMu.Unlock()
	if s.cfg == nil {
		return config.Config{}
	}
	fn(s.cfg)
	cp := *s.cfg
	if len(s.cfg.PinnedModels) > 0 {
		cp.PinnedModels = append([]string(nil), s.cfg.PinnedModels...)
	}
	if s.cfg.ThinkingLevels != nil {
		tl := append([]string(nil), (*s.cfg.ThinkingLevels)...)
		cp.ThinkingLevels = &tl
	}
	return cp
}

// effectiveGlobalThinkingLevels 返回生效的全局默认思考强度档位（未自定义时为默认 6 档）。
func effectiveGlobalThinkingLevels(snap config.Config) []string {
	if snap.ThinkingLevels == nil {
		return llm.DefaultThinkingLevels()
	}
	return llm.NormalizeThinkingLevels(*snap.ThinkingLevels)
}

// thinkingSpecFor 返回指定模型的思考强度规格：模型有独立覆盖则用模型级，否则继承全局默认。
func (s *Server) thinkingSpecFor(snap config.Config, protocol, modelID string) llm.ThinkingSpec {
	if id := strings.TrimSpace(modelID); id != "" {
		if entry, ok := s.ModelStore().Find(id); ok && len(entry.ThinkingLevels) > 0 {
			return llm.ThinkingSpecForLevels(protocol, entry.ThinkingLevels)
		}
	}
	return llm.ThinkingSpecForLevels(protocol, effectiveGlobalThinkingLevels(snap))
}

// ModelPool 返回多模型热缓存池。
func (s *Server) ModelPool() *llm.ModelPool { return s.modelPool }

// Approvals 返回服务端审批托管中心。
func (s *Server) Approvals() *ApprovalBroker { return s.approvals }

// Events 返回会话事件序号环形缓冲。
func (s *Server) Events() *EventLog { return s.events }

// resolveModelConfig 根据 model_id 从模型库/供应商库解析完整 LLMConfig 与上下文窗口。
func (s *Server) resolveModelConfig(modelID string) (config.LLMConfig, int, int, error) {
	id := strings.TrimSpace(modelID)
	if id == "" {
		return config.LLMConfig{}, 0, 0, fmt.Errorf("模型 id 不能为空")
	}
	snap := s.cfgSnapshot()
	if m, ok := s.ModelStore().Find(id); ok {
		resolved := s.resolveModel(m)
		key := s.resolveEntryKey(m, "")
		if key == "" {
			if strings.EqualFold(id, snap.LLM.Model) && strings.TrimSpace(snap.LLM.APIKey) != "" {
				key = strings.TrimSpace(snap.LLM.APIKey)
			} else {
				return config.LLMConfig{}, 0, 0, fmt.Errorf("模型 %s 没有可用密钥（请检查供应商/模型密钥或环境变量）", id)
			}
		}
		llmCfg := snap.LLM
		llmCfg.Model = m.ID
		llmCfg.DisplayName = m.DisplayName()
		llmCfg.BaseURL = strings.TrimSpace(resolved.BaseURL)
		llmCfg.Provider = resolved.Protocol
		llmCfg.APIKey = key
		if m.CtxOut > 0 {
			llmCfg.MaxTokens = m.CtxOut
		}
		llmCfg.Vision = m.Vision
		llmCfg.Video = m.Video
		llmCfg.RPM = m.RPM
		return llmCfg, m.CtxIn, m.CtxOut, nil
	}
	if strings.EqualFold(id, snap.LLM.Model) && strings.TrimSpace(snap.LLM.Model) != "" {
		return snap.LLM, 0, 0, nil
	}
	return config.LLMConfig{}, 0, 0, fmt.Errorf("模型不在模型库中: %s", id)
}

func (s *Server) detachRun(sessionID string, cancel context.CancelFunc) {
	if sessionID == "" || cancel == nil {
		return
	}
	s.detachedMu.Lock()
	old := s.detachedRuns[sessionID]
	s.detachedRuns[sessionID] = cancel
	s.detachedMu.Unlock()
	if old != nil {
		old()
	}
}

func (s *Server) cancelDetached(sessionID string) bool {
	if sessionID == "" {
		return false
	}
	s.detachedMu.Lock()
	cancel, ok := s.detachedRuns[sessionID]
	delete(s.detachedRuns, sessionID)
	s.detachedMu.Unlock()
	if ok && cancel != nil {
		cancel()
		return true
	}
	return false
}

func (s *Server) clearDetached(sessionID string) {
	if sessionID == "" {
		return
	}
	s.detachedMu.Lock()
	delete(s.detachedRuns, sessionID)
	s.detachedMu.Unlock()
}

func (s *Server) cancelAllDetached() {
	s.detachedMu.Lock()
	cancels := make([]context.CancelFunc, 0, len(s.detachedRuns))
	for id, fn := range s.detachedRuns {
		cancels = append(cancels, fn)
		delete(s.detachedRuns, id)
	}
	s.detachedMu.Unlock()
	for _, fn := range cancels {
		if fn != nil {
			fn()
		}
	}
}

// modelStorePath 返回模型库落盘路径。
//
// 配置目录已知时是 <configDir>/models.yaml；未知（空串，仅测试或异常启动会出现）
// 时返回空串，让模型库退化成纯内存库 —— 否则 filepath.Join("", "models.yaml")
// 会得到相对路径，把 models.yaml 写进进程的当前工作目录。
func modelStorePath(cfg *config.Config) string {
	if dir := cfg.ConfigDir(); dir != "" {
		return filepath.Join(dir, "models.yaml")
	}
	return ""
}

// ModelStore 返回模型库（懒加载；供 /api/models/* 使用）。
func (s *Server) ModelStore() *config.ModelStore {
	return s.modelStore
}

// Done 返回关闭信号 channel：无论是收到信号还是收到 /api/shutdown，
// 服务开始关闭时该 channel 即被关闭。
func (s *Server) Done() <-chan struct{} { return s.done }

// Token 返回本次运行的访问令牌（仅用于日志与内部校验，不对外暴露给前端）。
func (s *Server) Token() string { return s.token }

// Port 返回监听端口（唯一来源：全局配置文件 config/default.yaml 的 server.port）。
func (s *Server) Port() int { return s.cfgSnapshot().Server.Port }

// Addr 返回监听地址。
func (s *Server) Addr() string {
	sc := s.cfgSnapshot().Server
	return net.JoinHostPort(sc.Host, strconv.Itoa(sc.Port))
}

// URL 返回访问地址（不含任何 Token 参数）。
func (s *Server) URL() string {
	sc := s.cfgSnapshot().Server
	host := sc.Host
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return fmt.Sprintf("http://%s:%d/", host, sc.Port)
}

// Routes 构造 HTTP 路由表（便于测试注入）。
func (s *Server) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/health", s.handleHealth)
	mux.HandleFunc("/api/config", s.requireAuth(s.handleConfig))
	mux.HandleFunc("/api/perm", s.requireAuth(s.handlePerm))
	mux.HandleFunc("/api/notify", s.requireAuth(s.handleNotifyPrefs))
	mux.HandleFunc("/api/tree", s.requireAuth(s.handleTree))
	mux.HandleFunc("/api/search", s.requireAuth(s.handleSearch))
	mux.HandleFunc("/api/sessions", s.requireAuth(s.handleSessions))
	mux.HandleFunc("/api/sessions/pinned", s.requireAuth(s.handleSessionPinned))
	mux.HandleFunc("/api/sessions/rewind", s.requireAuth(s.handleRewind))
	mux.HandleFunc("/api/sessions/model", s.requireAuth(s.handleSessionModel))
	mux.HandleFunc("/api/workspaces", s.requireAuth(s.handleWorkspaces))
	mux.HandleFunc("/api/workspaces/pinned", s.requireAuth(s.handleWorkspacePinned))
	mux.HandleFunc("/api/memory/phone", s.requireAuth(s.handlePhoneExperience))
	mux.HandleFunc("/api/memory", s.requireAuth(s.handleMemory))
	mux.HandleFunc("/api/skills", s.requireAuth(s.handleSkills))
	mux.HandleFunc("/api/skills/export", s.requireAuth(s.handleSkillExport))
	mux.HandleFunc("/api/skills/import", s.requireAuth(s.handleSkillImport))
	mux.HandleFunc("/api/doctor", s.requireAuth(s.handleDoctor))
	mux.HandleFunc("/api/cost", s.requireAuth(s.handleCost))
	mux.HandleFunc("/api/plugins", s.requireAuth(s.handlePlugins))
	mux.HandleFunc("/api/builtin-plugins", s.requireAuth(s.handleBuiltinPlugins))
	mux.HandleFunc("/api/subagents", s.requireAuth(s.handleSubagentPrefs))
	mux.HandleFunc("/api/diff", s.requireAuth(s.handleDiff))
	mux.HandleFunc("/api/context/compress", s.requireAuth(s.handleContextCompress))
	mux.HandleFunc("/api/workspace", s.requireAuth(s.handleWorkspace))
	mux.HandleFunc("/api/pick_folder", s.requireAuth(s.handlePickFolder))
	mux.HandleFunc("/api/pick_file", s.requireAuth(s.handlePickFile))
	mux.HandleFunc("/api/appearance", s.requireAuth(s.handleAppearance))
	mux.HandleFunc("/api/appearance/background", s.requireAuth(s.handleAppearanceBackground))
	mux.HandleFunc("/api/appearance/pick", s.requireAuth(s.handleAppearancePick))
	mux.HandleFunc("/api/stage_file", s.requireAuth(s.handleStageFile))
	mux.HandleFunc("/api/upload_file", s.requireAuth(s.handleUploadFile))
	mux.HandleFunc("/api/termux/tools", s.requireAuth(s.handleTermuxTools))
	mux.HandleFunc("/api/models/test", s.requireAuth(s.handleModelTest))
	mux.HandleFunc("/api/models/discover", s.requireAuth(s.handleModelDiscover))
	mux.HandleFunc("/api/models/save_batch", s.requireAuth(s.handleModelSaveBatch))
	mux.HandleFunc("/api/models/list", s.requireAuth(s.handleModelList))
	mux.HandleFunc("/api/models/save", s.requireAuth(s.handleModelSave))
	mux.HandleFunc("/api/models/delete", s.requireAuth(s.handleModelDelete))
	mux.HandleFunc("/api/models/apply", s.requireAuth(s.handleModelApply))
	mux.HandleFunc("/api/models/pinned", s.requireAuth(s.handleModelsPinned))
	mux.HandleFunc("/api/providers/list", s.requireAuth(s.handleProviderList))
	mux.HandleFunc("/api/providers/save", s.requireAuth(s.handleProviderSave))
	mux.HandleFunc("/api/providers/delete", s.requireAuth(s.handleProviderDelete))
	mux.HandleFunc("/api/shutdown", s.handleShutdown)
	mux.HandleFunc("/ws", s.requireAuth(s.handleWS))
	mux.HandleFunc("/", s.handleRoot)
	return mux
}

// Start 启动 HTTP 服务（非阻塞）。
//
// 端口固定取自全局配置文件（config/default.yaml 的 server.port），
// **不做自动换端口**：若端口被占用则直接返回错误，由使用者显式处理
// （关闭占用进程，或修改配置文件中的端口）。
func (s *Server) Start() error {
	addr := s.Addr()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		if isAddrInUse(err) {
			return fmt.Errorf("监听 %s 失败：端口已被占用。"+
				"请执行 codeforge stop 关闭现有实例（或手动关闭占用进程），"+
				"或修改全局配置 config/default.yaml 中的 server.port（当前 %d）",
				addr, s.Port())
		}
		return fmt.Errorf("监听 %s 失败: %w", addr, err)
	}

	s.listener = ln
	s.srv = &http.Server{
		Handler:           s.Routes(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		if err := s.srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			logx.Errorf("服务退出: %v", err)
		}
	}()
	return nil
}

// isAddrInUse 判断错误是否为「端口已被占用」。
func isAddrInUse(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.EADDRINUSE) {
		return true
	}
	// Windows 的报错文案与 POSIX 不同，补一层文本兜底。
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "address already in use") ||
		strings.Contains(msg, "only one usage of each socket address") ||
		strings.Contains(msg, "address in use")
}

// Shutdown 优雅关闭服务。
func (s *Server) Shutdown(ctx context.Context) error {
	defer s.shutdownMu.Do(func() { close(s.done) })
	s.cancelAllDetached()
	if s.srv == nil {
		return nil
	}
	return s.srv.Shutdown(ctx)
}

// handleShutdown 处理内部关闭请求：校验 ShutdownHeader 令牌后触发优雅关闭。
// 供 codeforge stop / restart 命令调用，不走浏览器 Cookie 通道。
func (s *Server) handleShutdown(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get(ShutdownHeader)), []byte(s.token)) != 1 {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = w.Write([]byte(`{"ok":true}`))
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.Shutdown(ctx)
	}()
}

// ---------------------------------------------------------------------------
// 鉴权与静态资源
// ---------------------------------------------------------------------------

// ensureCookie 在静态页响应中总是重发令牌 Cookie：
// 服务重启会生成新 Token，若浏览器持有旧 Cookie 而不覆盖，
// 将陷入永久 401，因此每次加载页面都刷新会话。
func (s *Server) ensureCookie(w http.ResponseWriter, _ *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     TokenCookie,
		Value:    s.token,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	})
}

// validToken 校验请求携带的令牌 Cookie。
func (s *Server) validToken(r *http.Request) bool {
	c, err := r.Cookie(TokenCookie)
	if err != nil || c.Value == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(c.Value), []byte(s.token)) == 1
}

// requireAuth 包装处理器，强制令牌校验。
func (s *Server) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.validToken(r) {
			// 服务重启会换 Token，浏览器手里那个旧 Cookie 从此一律 401。
			// 这里把新 Cookie 一起发回去：客户端的**下一次**请求就会自动带上，
			// 不必整页刷新（否则用户看到的是「某个功能突然不好使」）。
			s.ensureCookie(w, r)
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
			return
		}
		next(w, r)
	}
}

// handleRoot 提供前端静态资源（SPA 回退到 index.html）。
func (s *Server) handleRoot(w http.ResponseWriter, r *http.Request) {
	s.ensureCookie(w, r)

	name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if name == "" || name == "." {
		name = "index.html"
	}

	dist := web.Dist()
	data, err := fs.ReadFile(dist, name)
	if err != nil {
		name = "index.html"
		data, err = fs.ReadFile(dist, name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
	}

	w.Header().Set("Content-Type", contentType(name))
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(data)
}

func contentType(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".html":
		return "text/html; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".js":
		return "application/javascript; charset=utf-8"
	case ".wasm":
		return "application/wasm"
	case ".json":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".ico":
		return "image/x-icon"
	case ".png":
		return "image/png"
	default:
		return "application/octet-stream"
	}
}

// randomToken 生成 32 位十六进制随机令牌。
func randomToken() string {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}

// rebuildProvider 按当前配置重建 LLM 适配器，并同步 Agent 的请求参数
// （MaxTokens/Temperature 随模型条目「输出上限」等热切换）与上下文窗口
// （压缩阈值随之切换）。
func (s *Server) rebuildProvider() error {
	llmCfg := s.cfgSnapshot().LLM
	p, err := llm.NewProvider(llmCfg)
	if err != nil {
		return err
	}
	if s.modelPool != nil {
		s.modelPool.InvalidateAll()
	}
	if s.agent != nil {
		s.agent.SetProvider(p)
		s.agent.SetLLMConfig(llmCfg)
	}
	s.SyncContextWindow()
	return nil
}

// SyncContextWindow 把当前生效模型条目里的「输入上下文窗口」（ctx_in）
// 同步给 Agent，作为自动压缩阈值的依据。
//
// 该字段以往只存不用：模型库填了 ctx_in 但压缩阈值仍是写死的
// agent.context_token_budget，导致换小窗口模型时压缩不触发、直接超窗。
// 未配置（0）时传 0，Agent 侧自动回退到 context_token_budget。
func (s *Server) SyncContextWindow() {
	if s.agent == nil {
		return
	}
	window := 0
	model := s.cfgSnapshot().LLM.Model
	if m, ok := s.ModelStore().Find(model); ok {
		window = m.CtxIn
	}
	s.agent.SetContextWindow(window)
}

// platformName 返回平台名（供健康检查使用）。
func platformName() string { return platform.OSName() }
