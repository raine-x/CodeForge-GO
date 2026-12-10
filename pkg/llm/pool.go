package llm

import (
	"fmt"
	"sort"
	"strings"
	"sync"

	"codeforge/config"
)

// ModelHandle 是 ModelPool 中单个模型的不可变运行句柄。
// 创建后只读，支持多个会话并发共享同一实例而不互相干扰。
type ModelHandle struct {
	ID          string
	DisplayName string
	Config      config.LLMConfig
	Provider    Provider
	CtxIn       int
	CtxOut      int
}

// ModelResolver 按 modelID 解析完整 LLMConfig 与上下文窗口。
// 由装配层（pkg/server / cmd/agent）注入，避免 pkg/llm 反向依赖上层存储。
type ModelResolver func(modelID string) (cfg config.LLMConfig, ctxIn, ctxOut int, err error)

// ModelPool 按 modelID 懒创建并缓存独立 Provider 实例。
// 仅当模型或供应商配置变更时通过 Invalidate / InvalidateAll 失效重建。
type ModelPool struct {
	mu       sync.RWMutex
	resolver ModelResolver
	factory  func(config.LLMConfig) (Provider, error)
	handles  map[string]*ModelHandle
}

// NewModelPool 构造模型热池。
func NewModelPool(resolver ModelResolver) *ModelPool {
	return &ModelPool{
		resolver: resolver,
		factory:  NewProvider,
		handles:  make(map[string]*ModelHandle),
	}
}

// SetFactory 覆盖 Provider 构造方法（供测试注入桩实现）。
func (p *ModelPool) SetFactory(fn func(config.LLMConfig) (Provider, error)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if fn == nil {
		p.factory = NewProvider
		return
	}
	p.factory = fn
}

// SetResolver 替换模型解析回调并清空旧缓存。
func (p *ModelPool) SetResolver(resolver ModelResolver) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.resolver = resolver
	p.handles = make(map[string]*ModelHandle)
}

// Get 获取指定 modelID 的运行句柄；命中缓存直接返回，未命中时按 resolver 懒建。
func (p *ModelPool) Get(modelID string) (*ModelHandle, error) {
	id := strings.TrimSpace(modelID)
	if id == "" {
		return nil, fmt.Errorf("模型 id 不能为空")
	}

	p.mu.RLock()
	if h, ok := p.handles[id]; ok {
		p.mu.RUnlock()
		return h, nil
	}
	resolver := p.resolver
	factory := p.factory
	p.mu.RUnlock()

	if resolver == nil {
		return nil, fmt.Errorf("模型热池未配置解析器，无法解析模型: %s", id)
	}
	cfg, ctxIn, ctxOut, err := resolver(id)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(cfg.Model) == "" {
		cfg.Model = id
	}
	if factory == nil {
		factory = NewProvider
	}
	prov, err := factory(cfg)
	if err != nil {
		return nil, err
	}
	display := strings.TrimSpace(cfg.DisplayName)
	if display == "" {
		display = cfg.Model
	}
	created := &ModelHandle{
		ID:          id,
		DisplayName: display,
		Config:      cfg,
		Provider:    prov,
		CtxIn:       ctxIn,
		CtxOut:      ctxOut,
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	// 双重检查：若并发请求已先写入，则复用先写入的句柄以保持指针稳定。
	if existing, ok := p.handles[id]; ok {
		return existing, nil
	}
	p.handles[id] = created
	return created, nil
}

// Invalidate 使单个 modelID 的缓存失效（配置更新或删除时调用）。
func (p *ModelPool) Invalidate(modelID string) {
	id := strings.TrimSpace(modelID)
	if id == "" {
		return
	}
	p.mu.Lock()
	delete(p.handles, id)
	p.mu.Unlock()
}

// InvalidateAll 清空所有缓存句柄（供应商变更或全局重载时调用）。
func (p *ModelPool) InvalidateAll() {
	p.mu.Lock()
	p.handles = make(map[string]*ModelHandle)
	p.mu.Unlock()
}

// CachedIDs 返回当前热池中已缓存的模型 ID 列表（升序，供诊断接口使用）。
func (p *ModelPool) CachedIDs() []string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	out := make([]string, 0, len(p.handles))
	for id := range p.handles {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}
