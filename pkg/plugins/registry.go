package plugins

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"

	"codeforge/pkg/tools"
)

type registeredPlugin struct {
	plugin          Plugin
	manifest        Manifest
	enabled         bool
	settings        map[string]any
	registeredTools []string
}

// Registry 统一管理全部内置插件的注册、启停、设置、提示词拼装、会话态机与生命周期钩子。
type Registry struct {
	mu      sync.RWMutex
	rt      Runtime
	order   []string
	plugins map[string]*registeredPlugin

	// engagedCache 是按 sessionID -> pluginID 的内存会话态缓存，与 StateStore（SQLite）双向同步。
	engagedMu    sync.RWMutex
	engagedCache map[string]map[string]bool
}

// NewRegistry 构造插件内核注册表。
func NewRegistry(rt Runtime) *Registry {
	return &Registry{
		rt:           rt,
		plugins:      make(map[string]*registeredPlugin),
		engagedCache: make(map[string]map[string]bool),
	}
}

// Register 注册单个内置插件并应用其默认设置。
func (r *Registry) Register(p Plugin) error {
	if p == nil {
		return fmt.Errorf("插件不能为空")
	}
	m := p.Manifest()
	m.ID = strings.TrimSpace(m.ID)
	if m.ID == "" {
		return fmt.Errorf("插件 manifest.id 不能为空")
	}
	if m.Activation == "" {
		m.Activation = ActivationAlways
	}

	defaults := make(map[string]any, len(m.SettingsSchema))
	for _, f := range m.SettingsSchema {
		if f.Default != nil {
			defaults[f.Key] = f.Default
		}
	}

	r.mu.Lock()
	if _, exists := r.plugins[m.ID]; exists {
		r.mu.Unlock()
		return fmt.Errorf("插件 id 重复: %s", m.ID)
	}
	entry := &registeredPlugin{
		plugin:   p,
		manifest: m,
		enabled:  m.DefaultEnabled,
		settings: defaults,
	}
	r.order = append(r.order, m.ID)
	r.plugins[m.ID] = entry
	rt := r.rt
	r.mu.Unlock()

	return r.applyEntry(entry, rt)
}

// List 按注册顺序返回全部内置插件的只读快照。
func (r *Registry) List() []PluginSnapshot {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]PluginSnapshot, 0, len(r.order))
	for _, id := range r.order {
		ep := r.plugins[id]
		if ep == nil {
			continue
		}
		snap := PluginSnapshot{
			Manifest: ep.manifest,
			Enabled:  ep.enabled,
			Settings: cloneSettings(ep.settings),
		}
		if legacy := legacyIntSetting(ep.manifest.SettingsSchema, ep.settings); legacy != nil {
			snap.Legacy = legacy
		}
		out = append(out, snap)
	}
	return out
}

// Get 查找指定 ID 的插件实例。
func (r *Registry) Get(id string) (Plugin, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	ep, ok := r.plugins[id]
	if !ok {
		return nil, false
	}
	return ep.plugin, true
}

// IsEnabled 返回指定插件当前是否开启。
func (r *Registry) IsEnabled(id string) bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	ep, ok := r.plugins[id]
	return ok && ep.enabled
}

// Settings 返回指定插件当前设置值的副本。
func (r *Registry) Settings(id string) map[string]any {
	r.mu.RLock()
	defer r.mu.RUnlock()
	ep, ok := r.plugins[id]
	if !ok {
		return nil
	}
	return cloneSettings(ep.settings)
}

// SetEnabled 热切换插件开关，自动同步工具注册与 Configure 钩子。
func (r *Registry) SetEnabled(id string, on bool) error {
	r.mu.Lock()
	ep, ok := r.plugins[id]
	if !ok {
		r.mu.Unlock()
		return fmt.Errorf("未知内置插件: %s", id)
	}
	ep.enabled = on
	rt := r.rt
	r.mu.Unlock()
	return r.applyEntry(ep, rt)
}

// UpdateSettings 校验并合并插件设置，随后触发 Configure 热生效。
func (r *Registry) UpdateSettings(id string, patch map[string]any) (map[string]any, error) {
	r.mu.Lock()
	ep, ok := r.plugins[id]
	if !ok {
		r.mu.Unlock()
		return nil, fmt.Errorf("未知内置插件: %s", id)
	}
	merged, err := validateAndMergeSettings(ep.manifest.SettingsSchema, ep.settings, patch)
	if err != nil {
		r.mu.Unlock()
		return nil, err
	}
	ep.settings = merged
	rt := r.rt
	out := cloneSettings(merged)
	r.mu.Unlock()

	if err := r.applyEntry(ep, rt); err != nil {
		return nil, err
	}
	return out, nil
}

// UpdateLegacyIntSetting 兼容旧 PATCH {id, value} 入口：更新首个 int 类型设置项。
func (r *Registry) UpdateLegacyIntSetting(id string, value int) (map[string]any, error) {
	r.mu.RLock()
	ep, ok := r.plugins[id]
	if !ok {
		r.mu.RUnlock()
		return nil, fmt.Errorf("未知内置插件: %s", id)
	}
	key := ""
	for _, f := range ep.manifest.SettingsSchema {
		if f.Type == SettingInt {
			key = f.Key
			break
		}
	}
	r.mu.RUnlock()
	if key == "" {
		return nil, fmt.Errorf("该插件没有可调项: %s", id)
	}
	return r.UpdateSettings(id, map[string]any{key: value})
}

func (r *Registry) applyEntry(ep *registeredPlugin, rt Runtime) error {
	r.mu.RLock()
	enabled := ep.enabled
	settings := cloneSettings(ep.settings)
	prevTools := append([]string(nil), ep.registeredTools...)
	p := ep.plugin
	r.mu.RUnlock()

	if err := p.Configure(rt, settings, enabled); err != nil {
		return err
	}
	if tc, ok := p.(ToolContributor); ok && rt.Tools != nil {
		for _, name := range prevTools {
			rt.Tools.Unregister(name)
		}
		var added []string
		if enabled {
			for _, t := range tc.Tools() {
				if t == nil {
					continue
				}
				rt.Tools.Register(t)
				added = append(added, t.Name())
			}
		}
		r.mu.Lock()
		ep.registeredTools = added
		r.mu.Unlock()
	}
	return nil
}

// UpdateEngagements 推进所有 session_engaged 插件的会话态（关闭词优先于触发词）。
func (r *Registry) UpdateEngagements(sessionID, userInput string) {
	if sessionID == "" || strings.TrimSpace(userInput) == "" {
		return
	}
	r.mu.RLock()
	entries := make([]*registeredPlugin, 0, len(r.order))
	for _, id := range r.order {
		if ep := r.plugins[id]; ep != nil && ep.manifest.Activation == ActivationSessionEngaged {
			entries = append(entries, ep)
		}
	}
	r.mu.RUnlock()

	for _, ep := range entries {
		m := ep.manifest
		if ContainsToken(m.CloseTriggers, userInput) {
			r.SetEngaged(sessionID, m.ID, false)
			continue
		}
		if ep.enabled && ContainsToken(m.Triggers, userInput) {
			r.SetEngaged(sessionID, m.ID, true)
		}
	}
}

type engagedStatePayload struct {
	Engaged bool `json:"engaged"`
}

// IsEngaged 返回指定会话中某插件是否处于进行中态（优先内存缓存，缺失时回查 SQLite StateStore）。
func (r *Registry) IsEngaged(sessionID, pluginID string) bool {
	if sessionID == "" || pluginID == "" {
		return false
	}
	r.engagedMu.RLock()
	if m, ok := r.engagedCache[sessionID]; ok {
		if val, exists := m[pluginID]; exists {
			r.engagedMu.RUnlock()
			return val
		}
	}
	r.engagedMu.RUnlock()

	if r.rt.State != nil {
		if raw, ok, err := r.rt.State.GetPluginState(sessionID, pluginID); err == nil && ok {
			var p engagedStatePayload
			if json.Unmarshal([]byte(raw), &p) == nil {
				r.engagedMu.Lock()
				if r.engagedCache[sessionID] == nil {
					r.engagedCache[sessionID] = make(map[string]bool)
				}
				r.engagedCache[sessionID][pluginID] = p.Engaged
				r.engagedMu.Unlock()
				return p.Engaged
			}
		}
	}
	return false
}

// SetEngaged 写入会话级插件进行中态并同步持久化到 StateStore（SQLite）。
func (r *Registry) SetEngaged(sessionID, pluginID string, engaged bool) {
	if sessionID == "" || pluginID == "" {
		return
	}
	r.engagedMu.Lock()
	if r.engagedCache[sessionID] == nil {
		r.engagedCache[sessionID] = make(map[string]bool)
	}
	r.engagedCache[sessionID][pluginID] = engaged
	r.engagedMu.Unlock()

	if r.rt.State != nil {
		if !engaged {
			_ = r.rt.State.DeletePluginState(sessionID, pluginID)
		} else if data, err := json.Marshal(engagedStatePayload{Engaged: true}); err == nil {
			_ = r.rt.State.SetPluginState(sessionID, pluginID, string(data))
		}
	}
}

// ComposePrompts 汇总全部启用插件的静态与动态系统提示段。
func (r *Registry) ComposePrompts(tc *TurnContext) (staticSecs []string, dynamicSecs []string) {
	if tc == nil {
		tc = &TurnContext{}
	}
	if tc.SessionID != "" {
		r.UpdateEngagements(tc.SessionID, tc.UserInput)
	}

	r.mu.RLock()
	ordered := make([]struct {
		plugin   Plugin
		manifest Manifest
		enabled  bool
	}, 0, len(r.order))
	for _, id := range r.order {
		ep := r.plugins[id]
		if ep == nil || !ep.enabled {
			continue
		}
		ordered = append(ordered, struct {
			plugin   Plugin
			manifest Manifest
			enabled  bool
		}{ep.plugin, ep.manifest, ep.enabled})
	}
	r.mu.RUnlock()

	for _, item := range ordered {
		m := item.manifest
		engaged := false
		if m.Activation == ActivationSessionEngaged && tc.SessionID != "" {
			engaged = r.IsEngaged(tc.SessionID, m.ID)
		}
		if pc, ok := item.plugin.(PromptContributor); ok {
			st, dy := pc.ContributePrompt(tc, engaged)
			if strings.TrimSpace(st) != "" {
				staticSecs = append(staticSecs, st)
			}
			if strings.TrimSpace(dy) != "" {
				dynamicSecs = append(dynamicSecs, dy)
			}
			continue
		}

		// 默认提示词装配器（数据驱动，无需每个插件重复手写格式化代码）
		switch m.Activation {
		case ActivationAlways:
			staticSecs = append(staticSecs, FormatAlwaysPrompt(m))
		case ActivationTriggerOnce:
			if ContainsToken(m.Triggers, tc.UserInput) {
				dynamicSecs = append(dynamicSecs, FormatTriggeredPrompt(m))
			}
		case ActivationSessionEngaged:
			if ContainsToken(m.CloseTriggers, tc.UserInput) {
				continue
			}
			if ContainsToken(m.Triggers, tc.UserInput) {
				dynamicSecs = append(dynamicSecs, FormatTriggeredPrompt(m))
			} else if engaged {
				dynamicSecs = append(dynamicSecs, FormatOngoingPrompt(m))
			}
		}
	}
	return staticSecs, dynamicSecs
}

// RunBeforeModel 顺序执行全部启用插件的 BeforeModel 钩子。
func (r *Registry) RunBeforeModel(tc *TurnContext) error {
	if tc == nil {
		return nil
	}
	hooks := r.enabledTurnHooks()
	for _, h := range hooks {
		if err := h.BeforeModel(tc); err != nil {
			return err
		}
	}
	return nil
}

// RunBeforeFinish 顺序执行全部启用插件的 BeforeFinish 钩子（任一插件拦阻即生效）。
func (r *Registry) RunBeforeFinish(tc *TurnContext, assistantText string) (bool, string) {
	if tc == nil {
		return false, ""
	}
	hooks := r.enabledTurnHooks()
	for _, h := range hooks {
		if block, reason := h.BeforeFinish(tc, assistantText); block {
			return true, reason
		}
	}
	return false, ""
}

func (r *Registry) enabledTurnHooks() []TurnHook {
	r.mu.RLock()
	defer r.mu.RUnlock()
	var out []TurnHook
	for _, id := range r.order {
		ep := r.plugins[id]
		if ep == nil || !ep.enabled {
			continue
		}
		if h, ok := ep.plugin.(TurnHook); ok {
			out = append(out, h)
		}
	}
	return out
}

// ToolHook 返回一个复合 tools.ToolHook，动态转发到全部已启用且实现了 ToolHookProvider 的插件。
func (r *Registry) ToolHook() tools.ToolHook {
	return &registryToolHook{reg: r}
}

type registryToolHook struct {
	reg *Registry
}

func (h *registryToolHook) enabledHooks() []tools.ToolHook {
	h.reg.mu.RLock()
	defer h.reg.mu.RUnlock()
	var out []tools.ToolHook
	for _, id := range h.reg.order {
		ep := h.reg.plugins[id]
		if ep == nil || !ep.enabled {
			continue
		}
		if p, ok := ep.plugin.(ToolHookProvider); ok {
			if tk := p.ToolHook(); tk != nil {
				out = append(out, tk)
			}
		}
	}
	return out
}

func (h *registryToolHook) BeforeTool(ctx context.Context, rec *tools.ExecutionRecord) (tools.ToolHookAction, string) {
	action := tools.HookContinue
	reason := ""
	for _, tk := range h.enabledHooks() {
		a, r := tk.BeforeTool(ctx, rec)
		if a == tools.HookDeny {
			return tools.HookDeny, r
		}
		if a == tools.HookForceAsk {
			action = tools.HookForceAsk
			if r != "" {
				reason = r
			}
		}
	}
	return action, reason
}

func (h *registryToolHook) AfterTool(ctx context.Context, rec *tools.ExecutionRecord) {
	for _, tk := range h.enabledHooks() {
		tk.AfterTool(ctx, rec)
	}
}

func legacyIntSetting(schema []SettingField, settings map[string]any) *LegacySettingDesc {
	for _, f := range schema {
		if f.Type != SettingInt {
			continue
		}
		val, ok := toInt(settings[f.Key])
		if !ok {
			val, _ = toInt(f.Default)
		}
		minV, maxV := 0, 100
		if f.Min != nil {
			minV = *f.Min
		}
		if f.Max != nil {
			maxV = *f.Max
		}
		return &LegacySettingDesc{
			Label: f.Label,
			Value: val,
			Min:   minV,
			Max:   maxV,
			Unit:  f.Unit,
		}
	}
	return nil
}
