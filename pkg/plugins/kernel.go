// Package plugins 提供内置插件内核 v2（单文件自注册、声明式设置表单、统一激活态机与生命周期钩子）。
//
// 依赖方向严格单向：pkg/plugins 仅依赖 pkg/tools，不反向依赖 pkg/agent 或 pkg/server。
package plugins

import (
	"fmt"
	"strconv"
	"strings"

	"codeforge/pkg/tools"
)

// ActivationMode 定义插件在提示词与生命周期中的激活模式。
type ActivationMode string

const (
	// ActivationAlways 开关开启即常驻注入静态提示词段（不破坏前缀缓存）。
	ActivationAlways ActivationMode = "always"
	// ActivationTriggerOnce 仅在当轮用户输入命中 Triggers 时注入动态提示词段。
	ActivationTriggerOnce ActivationMode = "trigger_once"
	// ActivationSessionEngaged 命中 Triggers 后进入会话级进行中态：
	// 首轮全量注入，后续轮精简注入，命中 CloseTriggers 后关闭，状态持久化至 SQLite。
	ActivationSessionEngaged ActivationMode = "session_engaged"
)

// SettingType 定义插件声明式设置项的数据类型，供前端通用渲染器生成表单控件。
type SettingType string

const (
	SettingBool        SettingType = "bool"
	SettingInt         SettingType = "int"
	SettingString      SettingType = "string"
	SettingEnum        SettingType = "enum"
	SettingModelPicker SettingType = "model_picker"
	SettingStringList  SettingType = "string_list"
)

// SettingField 描述插件的一项可配置参数。
type SettingField struct {
	Key         string      `json:"key"`
	Label       string      `json:"label"`
	Type        SettingType `json:"type"`
	Default     any         `json:"default,omitempty"`
	Min         *int        `json:"min,omitempty"`
	Max         *int        `json:"max,omitempty"`
	Unit        string      `json:"unit,omitempty"`
	Options     []string    `json:"options,omitempty"`
	Description string      `json:"description,omitempty"`
}

// IntPtr 返回整数指针（便于静态声明 Min/Max）。
func IntPtr(v int) *int { return &v }

// Manifest 是插件的自描述清单（单一真相来源：设置页、@ 触发面板、提示词注入均消费此清单）。
type Manifest struct {
	ID             string         `json:"id"`
	Name           string         `json:"name"`
	Purpose        string         `json:"purpose"`
	WhenToUse      string         `json:"when_to_use"`
	Instructions   string         `json:"instructions,omitempty"`
	CompactOngoing string         `json:"compact_ongoing,omitempty"`
	Triggers       []string       `json:"triggers,omitempty"`
	CloseTriggers  []string       `json:"close_triggers,omitempty"`
	Activation     ActivationMode `json:"activation"`
	DefaultEnabled bool           `json:"default_enabled"`
	SettingsSchema []SettingField `json:"settings_schema,omitempty"`
}

// StateStore 抽象会话级插件状态持久化（由 pkg/store.Store 直接实现）。
type StateStore interface {
	GetPluginState(sessionID, pluginID string) (string, bool, error)
	SetPluginState(sessionID, pluginID, stateJSON string) error
	DeletePluginState(sessionID, pluginID string) error
}

// Runtime 向插件提供内核级依赖。
type Runtime struct {
	Tools *tools.Registry
	State StateStore
}

// TurnContext 是单轮/单步执行期间传递给插件钩子的上下文视图。
type TurnContext struct {
	PhoneTools []string // nil 表示旧客户端，空列表表示本轮关闭。
	SessionID  string
	UserInput  string
	Step       int
	ModelID    string

	// Goal 是当前会话的目标账本快照（由 Agent 注入，供目标模式插件使用）。
	Goal tools.GoalState
	// GoalVerifiedThisTurn 表示本轮是否已至少执行过一次 goal_verify。
	GoalVerifiedThisTurn bool

	// ReadOnlyOnly 可由 BeforeModel 钩子置 true，硬性限制本步仅暴露只读工具。
	ReadOnlyOnly bool
	// HideTools 可由 BeforeModel 钩子填入额外需隐藏的工具名。
	HideTools map[string]bool
}

// HideTool 标记某个工具在本步对模型隐藏。
func (tc *TurnContext) HideTool(name string) {
	if tc == nil || name == "" {
		return
	}
	if tc.HideTools == nil {
		tc.HideTools = make(map[string]bool)
	}
	tc.HideTools[name] = true
}

// Plugin 是内置插件的最小必选接口。
type Plugin interface {
	Manifest() Manifest
	Configure(rt Runtime, settings map[string]any, enabled bool) error
}

// PromptContributor 允许插件自定义静态/动态系统提示段（不实现时由内核按 Manifest 自动格式化）。
type PromptContributor interface {
	ContributePrompt(tc *TurnContext, engaged bool) (staticSec, dynamicSec string)
}

// ToolContributor 允许插件声明归属工具，内核在启停时自动向 Registry 注册/注销。
type ToolContributor interface {
	Tools() []tools.Tool
}

// TurnHook 允许插件在模型调用前与宣布结束前介入。
type TurnHook interface {
	BeforeModel(tc *TurnContext) error
	BeforeFinish(tc *TurnContext, assistantText string) (block bool, reason string)
}

// ToolHookProvider 允许插件向 Executor 注入工具执行前后钩子。
type ToolHookProvider interface {
	ToolHook() tools.ToolHook
}

// LegacySettingDesc 兼容旧前端的单个数值设置项视图。
type LegacySettingDesc struct {
	Label string `json:"label"`
	Value int    `json:"value"`
	Min   int    `json:"min"`
	Max   int    `json:"max"`
	Unit  string `json:"unit,omitempty"`
}

// PluginSnapshot 是供 REST / UI 展示的只读插件状态快照。
type PluginSnapshot struct {
	Manifest Manifest           `json:"manifest"`
	Enabled  bool               `json:"enabled"`
	Settings map[string]any     `json:"settings"`
	Legacy   *LegacySettingDesc `json:"setting,omitempty"`
}

// ContainsToken 判断输入文本是否包含任一触发/关闭词（忽略大小写）。
func ContainsToken(tokens []string, input string) bool {
	if len(tokens) == 0 || strings.TrimSpace(input) == "" {
		return false
	}
	lower := strings.ToLower(input)
	for _, tok := range tokens {
		tok = strings.TrimSpace(tok)
		if tok != "" && strings.Contains(lower, strings.ToLower(tok)) {
			return true
		}
	}
	return false
}

// FormatAlwaysPrompt 按统一模板渲染常驻内置插件的系统提示段。
func FormatAlwaysPrompt(m Manifest) string {
	return fmt.Sprintf(
		"## 内置插件：%s\n"+
			"- 能力：%s\n"+
			"- 调用时机：%s\n"+
			"- %s\n"+
			"- 工作流提醒：一旦决定使用该插件，先在回复中说明「使用插件 %s」，再调用其工具；"+
			"不要在不符合调用时机时调用。\n",
		m.Name, m.Purpose, m.WhenToUse, m.Instructions, m.Name)
}

// FormatTriggeredPrompt 按统一模板渲染触发轮内置插件的全量提示段。
func FormatTriggeredPrompt(m Manifest) string {
	return fmt.Sprintf(
		"## 内置插件：%s\n"+
			"- 能力：%s\n"+
			"- 调用时机：%s\n"+
			"- %s\n"+
			"- 工作流提醒：先确认授权范围和禁止动作，再开始主动操作；报告中区分事实、推断和未验证项。\n",
		m.Name, m.Purpose, m.WhenToUse, m.Instructions)
}

// FormatOngoingPrompt 渲染会话进行中（后续轮次）的精简提示段。
func FormatOngoingPrompt(m Manifest) string {
	body := strings.TrimSpace(m.CompactOngoing)
	if body == "" {
		body = "- 纪律不变：先确认授权范围与禁止动作；每个发现记录入口、前置条件、证据与复现步骤；区分事实、推断和未验证项。"
	}
	closeHint := ""
	if len(m.CloseTriggers) > 0 {
		closeHint = fmt.Sprintf("\n- 结束方式：用户输入「%s」即结束本流程；结束前把未验证的发现如实标注为未验证。", m.CloseTriggers[0])
	}
	return fmt.Sprintf("## 内置插件：%s（进行中）\n%s%s\n", m.Name, body, closeHint)
}

// validateAndMergeSettings 按 schema 校验并合并设置补丁，返回归一化后的新 map。
func validateAndMergeSettings(schema []SettingField, current, patch map[string]any) (map[string]any, error) {
	out := cloneSettings(current)
	byKey := make(map[string]SettingField, len(schema))
	for _, f := range schema {
		byKey[f.Key] = f
		if _, exists := out[f.Key]; !exists && f.Default != nil {
			out[f.Key] = f.Default
		}
	}
	for k, raw := range patch {
		f, ok := byKey[k]
		if !ok {
			return nil, fmt.Errorf("未知设置项: %s", k)
		}
		v, err := coerceSettingValue(f, raw)
		if err != nil {
			return nil, fmt.Errorf("设置项 %s 无效: %w", k, err)
		}
		out[k] = v
	}
	return out, nil
}

func coerceSettingValue(f SettingField, raw any) (any, error) {
	switch f.Type {
	case SettingBool:
		b, ok := raw.(bool)
		if !ok {
			return nil, fmt.Errorf("需要布尔值")
		}
		return b, nil
	case SettingInt:
		n, ok := toInt(raw)
		if !ok {
			return nil, fmt.Errorf("需要整数")
		}
		if f.Min != nil && n < *f.Min {
			n = *f.Min
		}
		if f.Max != nil && n > *f.Max {
			n = *f.Max
		}
		return n, nil
	case SettingString, SettingModelPicker:
		s, ok := raw.(string)
		if !ok {
			return nil, fmt.Errorf("需要字符串")
		}
		return strings.TrimSpace(s), nil
	case SettingEnum:
		s, ok := raw.(string)
		if !ok {
			return nil, fmt.Errorf("需要枚举字符串")
		}
		s = strings.TrimSpace(s)
		for _, opt := range f.Options {
			if opt == s {
				return s, nil
			}
		}
		return nil, fmt.Errorf("取值 %q 不在允许列表 %v 中", s, f.Options)
	case SettingStringList:
		switch arr := raw.(type) {
		case []string:
			out := make([]string, 0, len(arr))
			for _, it := range arr {
				if t := strings.TrimSpace(it); t != "" {
					out = append(out, t)
				}
			}
			return out, nil
		case []any:
			out := make([]string, 0, len(arr))
			for _, it := range arr {
				s, ok := it.(string)
				if !ok {
					return nil, fmt.Errorf("列表元素必须为字符串")
				}
				if t := strings.TrimSpace(s); t != "" {
					out = append(out, t)
				}
			}
			return out, nil
		default:
			return nil, fmt.Errorf("需要字符串数组")
		}
	default:
		return raw, nil
	}
}

func toInt(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case int64:
		return int(n), true
	case float64:
		return int(n), true
	case string:
		i, err := strconv.Atoi(strings.TrimSpace(n))
		return i, err == nil
	default:
		return 0, false
	}
}

func cloneSettings(src map[string]any) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		if sl, ok := v.([]string); ok {
			dst[k] = append([]string(nil), sl...)
			continue
		}
		dst[k] = v
	}
	return dst
}
