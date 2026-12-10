package server

import (
	"encoding/json"
	"net/http"

	"codeforge/config"
	"codeforge/pkg/agent"
	"codeforge/pkg/logx"
)

// SetSubagentApply 注入子智能体设置的运行时应用钩子（main.go 实现）：
// 把最新的 config.subagents 派生成策略推给 Agent 与委派工具。
func (s *Server) SetSubagentApply(fn func()) { s.subagentApply = fn }

// handleSubagentPrefs 查看 / 设置子智能体（多智能体协作）策略。设置 → 子智能体。
//
//	GET  → {enabled, max_concurrent, max_allowed, max_steps, max_steps_allowed,
//	       steps_inherit, allow_write, allow_delete, allow_memory}
//	POST → 传哪些字段就改哪些（指针语义），热应用并写回 config/local.yaml
//
// enabled 与内置插件开关是同一真源（builtin_plugins.multi_agent）：这里改它，
// 走的也是同一套「注册/注销工具 + 同步提示词注入」逻辑，两个入口不会互相矛盾。
func (s *Server) handleSubagentPrefs(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, s.subagentPrefsView())

	case http.MethodPost:
		var body struct {
			Enabled       *bool `json:"enabled"`
			MaxConcurrent *int  `json:"max_concurrent"`
			MaxSteps      *int  `json:"max_steps"`
			AllowWrite    *bool `json:"allow_write"`
			AllowDelete   *bool `json:"allow_delete"`
			AllowMemory   *bool `json:"allow_memory"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体解析失败"})
			return
		}

		snap := s.withCfgWrite(func(c *config.Config) {
			if body.Enabled != nil {
				on := *body.Enabled
				c.BuiltinPlugins.SetPluginEntry(agent.BuiltinMultiAgent.ID, &on, nil)
			}
			if body.MaxConcurrent != nil {
				c.Subagents.MaxConcurrent = *body.MaxConcurrent
			}
			if body.MaxSteps != nil {
				n := *body.MaxSteps
				if n < 0 {
					n = 0
				}
				c.Subagents.MaxSteps = n
			}
			if body.AllowWrite != nil {
				c.Subagents.AllowWrite = body.AllowWrite
			}
			if body.AllowDelete != nil {
				c.Subagents.AllowDelete = body.AllowDelete
			}
			if body.AllowMemory != nil {
				c.Subagents.AllowMemory = body.AllowMemory
			}
		})
		if body.Enabled != nil {
			if s.builtinPlugins != nil {
				_ = s.builtinPlugins.SetEnabled(agent.BuiltinMultiAgent.ID, *body.Enabled)
			} else if s.builtinApply != nil {
				s.builtinApply(agent.BuiltinMultiAgent.ID, *body.Enabled)
			}
		}

		if err := snap.SaveState(); err != nil {
			logx.Warnf("子智能体设置已生效但写回运行状态失败（重启后需重新设置）: %v", err)
		}
		if s.subagentApply != nil {
			s.subagentApply()
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "settings": s.subagentPrefsView()})

	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

// subagentPrefsView 汇总子智能体的当前设置（并发返回收敛后的实际值，而非原始配置）。
func (s *Server) subagentPrefsView() map[string]any {
	snap := s.cfgSnapshot()
	return map[string]any{
		"enabled":           snap.BuiltinPlugins.MultiAgentEnabled(),
		"max_concurrent":    snap.SubagentMaxConcurrent(),
		"max_allowed":       config.SubagentConcurrencyCap,
		"max_steps":         snap.Subagents.MaxSteps,
		"max_steps_allowed": config.SubagentStepCap,
		"steps_inherit":     snap.Subagents.MaxSteps <= 0,
		"steps_effective":   snap.SubagentMaxSteps(snap.Agent.MaxSteps),
		"allow_write":       snap.SubagentAllowWrite(),
		"allow_delete":      snap.SubagentAllowDelete(),
		"allow_memory":      snap.SubagentAllowMemory(),
	}
}
