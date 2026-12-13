package agent

import (
	"context"
	"math"
	"strings"

	"codeforge/config"
	"codeforge/pkg/llm"
	"codeforge/pkg/plugins"
	"codeforge/pkg/store"
	"codeforge/pkg/tools"
)

type modelOverrideKey struct{}

// WithModelOverride 为单次运行（或单轮）注入临时模型 ID 覆盖，不影响会话绑定与全局配置。
func WithModelOverride(ctx context.Context, modelID string) context.Context {
	id := strings.TrimSpace(modelID)
	if id == "" {
		return ctx
	}
	return context.WithValue(ctx, modelOverrideKey{}, id)
}

// ModelOverrideFromCtx 取出 context 中的单轮临时模型 ID（未设置返回空串）。
func ModelOverrideFromCtx(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	v, _ := ctx.Value(modelOverrideKey{}).(string)
	return strings.TrimSpace(v)
}

// PromptBundle 将系统提示拆分为「稳定可缓存段」与「动态段」。
type PromptBundle struct {
	Static  string
	Dynamic string
}

// Combined 返回拼合后的完整系统提示（供估算与向后兼容调用方使用）。
func (b PromptBundle) Combined() string {
	s := strings.TrimSpace(b.Static)
	d := strings.TrimSpace(b.Dynamic)
	switch {
	case s == "":
		return d
	case d == "":
		return s
	default:
		return s + "\n\n" + d
	}
}

// SetModelPool 装配进程级模型热池（供会话级/单轮级模型独立解析）。
func (a *Agent) SetModelPool(pool *llm.ModelPool) {
	a.rtMu.Lock()
	a.modelPool = pool
	a.rtMu.Unlock()
}

// ModelPool 返回当前装配的模型热池（可能为 nil）。
func (a *Agent) ModelPool() *llm.ModelPool {
	a.rtMu.RLock()
	defer a.rtMu.RUnlock()
	return a.modelPool
}

// SetMediaAdapter 装配跨模型媒体适配回调（当目标模型不支持历史中的图片/视频时调用）。
func (a *Agent) SetMediaAdapter(fn MediaAdapter) {
	a.rtMu.Lock()
	a.mediaAdapter = fn
	a.rtMu.Unlock()
}

// SetPluginRegistry 注入内置插件内核 v2 注册表。
func (a *Agent) SetPluginRegistry(reg *plugins.Registry) {
	a.rtMu.Lock()
	a.pluginReg = reg
	a.rtMu.Unlock()
}

// PluginRegistry 返回当前绑定的内置插件内核注册表（未注入时为 nil）。
func (a *Agent) PluginRegistry() *plugins.Registry {
	return a.pluginRegistrySnapshot()
}

func (a *Agent) pluginRegistrySnapshot() *plugins.Registry {
	a.rtMu.RLock()
	defer a.rtMu.RUnlock()
	return a.pluginReg
}

// definitionsForTurn 结合静态 Exposure 与本步 BeforeModel 插件约束（只读硬锁 / 动态隐藏）生成下发工具表。
func (a *Agent) definitionsForTurn(tc *plugins.TurnContext) []llm.ToolDef {
	return a.definitionsForTurnWithSkills(tc, nil)
}

func (a *Agent) definitionsForTurnWithSkills(tc *plugins.TurnContext, matched []Skill) []llm.ToolDef {
	base := a.exposureFn()
	if tc != nil {
		prev := base
		base = func(name string) bool {
			return (prev == nil || prev(name)) && routeTool(name, tc.UserInput, tc.PhoneTools)
		}
	}
	var skillAllow map[string]bool
	for _, sk := range matched {
		if len(sk.ToolAllow) > 0 {
			if skillAllow == nil {
				skillAllow = make(map[string]bool)
			}
			for _, name := range sk.ToolAllow {
				skillAllow[name] = true
			}
			// 始终保留附属资源读取工具，避免技能声明 tool_allow 时把自身参考文档堵死。
			skillAllow["skill_read_resource"] = true
		}
	}
	if (tc == nil || (!tc.ReadOnlyOnly && len(tc.HideTools) == 0)) && skillAllow == nil {
		return a.registry.DefinitionsFor(base)
	}
	var readOnlySet map[string]bool
	if tc != nil && tc.ReadOnlyOnly {
		// 在 DefinitionsFor 持锁之前预计算只读工具集，避免回调内重入 Registry.mu 死锁。
		readOnlySet = make(map[string]bool)
		for _, t := range a.registry.List() {
			if a.executor.EffectiveSideEffect(t.Name(), nil) == tools.SideEffectNone {
				readOnlySet[t.Name()] = true
			}
		}
	}
	return a.registry.DefinitionsFor(func(name string) bool {
		if base != nil && !base(name) {
			return false
		}
		if tc != nil && tc.HideTools != nil && tc.HideTools[name] {
			return false
		}
		if readOnlySet != nil && !readOnlySet[name] {
			return false
		}
		if skillAllow != nil && !skillAllow[name] {
			return false
		}
		return true
	})
}

// ListModelUsage 返回按模型聚合的持久化 token 用量（sessionID 为空时返回全局统计）。
func (a *Agent) ListModelUsage(sessionID string) ([]store.ModelUsageRow, error) {
	if a.history == nil || a.history.st == nil {
		return nil, nil
	}
	return a.history.st.ListModelUsage(sessionID)
}

func (a *Agent) mediaAdapterSnapshot() MediaAdapter {
	a.rtMu.RLock()
	defer a.rtMu.RUnlock()
	return a.mediaAdapter
}

// resolvedModel 是一次请求解析出的完整模型运行上下文。
type resolvedModel struct {
	ID          string
	DisplayName string
	Config      config.LLMConfig
	Provider    llm.Provider
	Window      int
}

// resolveModelFor 按三级优先级解析本次请求应使用的模型：
//  1. context 单轮临时覆盖（WithModelOverride）
//  2. 会话绑定模型（Session.ModelID）
//  3. 全局默认模型（Agent.llmCfg / Agent.provider / Agent.contextWindow）
func (a *Agent) resolveModelFor(ctx context.Context, sess *Session) (resolvedModel, error) {
	defaultCfg := a.llmCfgSnapshot()
	defaultProv := a.providerSnapshot()
	defaultWin := a.ContextWindow()
	pool := a.ModelPool()

	targetID := ModelOverrideFromCtx(ctx)
	if targetID == "" && sess != nil {
		targetID = sess.ModelIDSnapshot()
	}

	// 未指定覆盖或与全局默认一致且没有覆盖需求时优先走热池或回落默认快照。
	if targetID == "" {
		disp := strings.TrimSpace(defaultCfg.DisplayName)
		if disp == "" {
			disp = defaultCfg.Model
		}
		return resolvedModel{
			ID:          defaultCfg.Model,
			DisplayName: disp,
			Config:      defaultCfg,
			Provider:    defaultProv,
			Window:      defaultWin,
		}, nil
	}

	if pool != nil {
		h, err := pool.Get(targetID)
		if err == nil && h != nil {
			win := h.CtxIn
			if win <= 0 && targetID == defaultCfg.Model {
				win = defaultWin
			}
			return resolvedModel{
				ID:          h.ID,
				DisplayName: h.DisplayName,
				Config:      h.Config,
				Provider:    h.Provider,
				Window:      win,
			}, nil
		}
		// 显式指定了不同于默认模型的 ID 但解析失败：如实返回错误，不静默回落到别的模型。
		if targetID != defaultCfg.Model {
			return resolvedModel{}, err
		}
	}

	disp := strings.TrimSpace(defaultCfg.DisplayName)
	if disp == "" {
		disp = defaultCfg.Model
	}
	return resolvedModel{
		ID:          defaultCfg.Model,
		DisplayName: disp,
		Config:      defaultCfg,
		Provider:    defaultProv,
		Window:      defaultWin,
	}, nil
}

// EffectiveModelFor 返回某会话当前生效的模型信息（供上下文面板与 REST 展示）。
func (a *Agent) EffectiveModelFor(sess *Session) (id, displayName string, window, maxTokens int) {
	rm, err := a.resolveModelFor(context.Background(), sess)
	if err != nil {
		cfg := a.llmCfgSnapshot()
		disp := strings.TrimSpace(cfg.DisplayName)
		if disp == "" {
			disp = cfg.Model
		}
		return cfg.Model, disp, a.ContextWindow(), cfg.MaxTokens
	}
	return rm.ID, rm.DisplayName, rm.Window, rm.Config.MaxTokens
}

func (a *Agent) inputWindowFor(window, maxTokens int) int {
	if window <= 0 {
		return 0
	}
	reserve := maxTokens
	if reserve <= 0 {
		reserve = summaryFallbackMaxTokens
	}
	if limit := window / 2; reserve > limit {
		reserve = limit
	}
	return window - reserve
}

func (a *Agent) compressBudgetFor(window, maxTokens int) int {
	if iw := a.inputWindowFor(window, maxTokens); iw > 0 {
		r := a.cfg.ContextCompressRatio
		if r < minCompressRatio || r > maxCompressRatio {
			r = defaultCompressRatio
		}
		return int(math.Round(float64(iw) * r))
	}
	if a.cfg.ContextTokenBudget > 0 {
		return a.cfg.ContextTokenBudget
	}
	return defaultContextBudget
}
