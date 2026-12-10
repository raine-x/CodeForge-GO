package server

import (
	"fmt"
	"net/http"
	"strings"

	"codeforge/pkg/store"
)

type doctorCheck struct {
	Name   string `json:"name"`
	Status string `json:"status"` // ok | warn | error
	Detail string `json:"detail"`
}

// handleDoctor 系统运行自检（GET /api/doctor）：
// 一次排查配置密钥、策略正则、工具 DiffProvider 契约、模型缓存池、插件与技能状态。
func (s *Server) handleDoctor(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	snap := s.cfgSnapshot()
	checks := make([]doctorCheck, 0, 8)

	// 1) LLM 与模型热池
	cachedModels := []string{}
	if s.modelPool != nil {
		cachedModels = s.modelPool.CachedIDs()
	}
	if strings.TrimSpace(snap.LLM.Model) == "" || strings.TrimSpace(snap.LLM.APIKey) == "" {
		checks = append(checks, doctorCheck{
			Name:   "llm_config",
			Status: "warn",
			Detail: fmt.Sprintf("当前默认模型=%q，密钥未就绪（请在设置 → 模型中配置）", snap.LLM.Model),
		})
	} else {
		checks = append(checks, doctorCheck{
			Name:   "llm_config",
			Status: "ok",
			Detail: fmt.Sprintf("默认模型=%s（provider=%s），模型库 %d 条，热池已缓存 %d 个实例",
				snap.LLM.Model, snap.LLM.Provider, len(s.ModelStore().List()), len(cachedModels)),
		})
	}

	// 2) 安全策略与黑名单正则编译状态
	pol := s.executor.Policy()
	if errs := pol.ConfigErrors(); len(errs) > 0 {
		checks = append(checks, doctorCheck{
			Name:   "security_policy",
			Status: "error",
			Detail: fmt.Sprintf("模式=%s，存在 %d 条无效策略正则（已按 fail-closed 处理）：%s",
				pol.Mode(), len(errs), strings.Join(errs, "；")),
		})
	} else {
		checks = append(checks, doctorCheck{
			Name:   "security_policy",
			Status: "ok",
			Detail: fmt.Sprintf("权限模式=%s，安全策略规则均有效", pol.Mode()),
		})
	}

	// 3) 工具契约（写/删工具是否全部实现 DiffProvider）
	missingDiff := s.registry.MissingDiffTools()
	if len(missingDiff) > 0 {
		checks = append(checks, doctorCheck{
			Name:   "tool_contracts",
			Status: "error",
			Detail: fmt.Sprintf("已注册 %d 个工具，但缺少 DiffProvider 预览：%s",
				len(s.registry.Names()), strings.Join(missingDiff, ", ")),
		})
	} else {
		checks = append(checks, doctorCheck{
			Name:   "tool_contracts",
			Status: "ok",
			Detail: fmt.Sprintf("已注册 %d 个工具，所有写/删工作区工具均满足 Diff 预览契约", len(s.registry.Names())),
		})
	}

	// 4) 工作区与审批托管
	wd := ""
	if s.fs != nil {
		wd = s.fs.Root()
	}
	if wd == "" {
		checks = append(checks, doctorCheck{
			Name:   "workspace",
			Status: "warn",
			Detail: "尚未选择工作区（文件读写工具将保持禁用直至选择目录）",
		})
	} else {
		checks = append(checks, doctorCheck{
			Name:   "workspace",
			Status: "ok",
			Detail: fmt.Sprintf("当前工作区=%s，在线 WS=%d，未决审批=%d",
				wd, s.approvals.ClientCount(), len(s.approvals.PendingAll())),
		})
	}

	// 5) 内置插件内核 v2
	if s.builtinPlugins != nil {
		list := s.builtinPlugins.List()
		on := 0
		for _, it := range list {
			if it.Enabled {
				on++
			}
		}
		checks = append(checks, doctorCheck{
			Name:   "builtin_plugins",
			Status: "ok",
			Detail: fmt.Sprintf("内核 v2 已挂载：注册 %d 个内置插件，当前启用 %d 个", len(list), on),
		})
	} else {
		checks = append(checks, doctorCheck{
			Name:   "builtin_plugins",
			Status: "warn",
			Detail: "未绑定内置插件内核 v2 注册表（运行在兼容回落模式）",
		})
	}

	// 6) 技能引擎 v2
	skList := s.agent.ListSkills()
	scopeCount := map[string]int{}
	for _, sk := range skList {
		sc := string(sk.Scope)
		if sc == "" {
			sc = "workspace"
		}
		scopeCount[sc]++
	}
	checks = append(checks, doctorCheck{
		Name:   "skills",
		Status: "ok",
		Detail: fmt.Sprintf("已加载 %d 个生效技能（workspace=%d, global=%d, compat=%d, builtin=%d）",
			len(skList), scopeCount["workspace"], scopeCount["global"], scopeCount["compat"], scopeCount["builtin"]),
	})

	// 7) 外部 MCP/WASM/HTTP 插件
	enabledExt := 0
	for _, p := range s.plugins {
		if p.Enabled {
			enabledExt++
		}
	}
	checks = append(checks, doctorCheck{
		Name:   "external_plugins",
		Status: "ok",
		Detail: fmt.Sprintf("配置 %d 个外部插件（启用 %d 个）", len(s.plugins), enabledExt),
	})

	overall := "ok"
	for _, c := range checks {
		if c.Status == "error" {
			overall = "error"
			break
		}
		if c.Status == "warn" {
			overall = "warn"
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":        overall,
		"platform":      platformName(),
		"cached_models": cachedModels,
		"checks":        checks,
	})
}

// handleCost 查询按模型聚合的 token 消耗与提示词缓存命中率（GET /api/cost?session_id=...）。
func (s *Server) handleCost(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	sid := strings.TrimSpace(r.URL.Query().Get("session_id"))

	globalRows, err := s.agent.ListModelUsage("")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询全局模型用量", err)
		return
	}
	gItems, gSummary := summarizeModelUsage(globalRows)
	resp := map[string]any{
		"global": map[string]any{
			"models":  gItems,
			"summary": gSummary,
		},
	}
	if sid != "" {
		sessRows, err := s.agent.ListModelUsage(sid)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询会话模型用量", err)
			return
		}
		sItems, sSummary := summarizeModelUsage(sessRows)
		resp["session_id"] = sid
		resp["session"] = map[string]any{
			"models":  sItems,
			"summary": sSummary,
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

func summarizeModelUsage(rows []store.ModelUsageRow) ([]map[string]any, map[string]any) {
	items := make([]map[string]any, 0, len(rows))
	var totIn, totCached, totCreation, totOut, totReq int64
	for _, row := range rows {
		ratio := 0.0
		if row.InputTokens > 0 {
			ratio = float64(row.CachedTokens*1000/row.InputTokens) / 10
		}
		totIn += row.InputTokens
		totCached += row.CachedTokens
		totCreation += row.CacheCreationTokens
		totOut += row.OutputTokens
		totReq += row.Requests
		items = append(items, map[string]any{
			"model_id":              row.ModelID,
			"input_tokens":          row.InputTokens,
			"cached_tokens":         row.CachedTokens,
			"cache_creation_tokens": row.CacheCreationTokens,
			"output_tokens":         row.OutputTokens,
			"total_tokens":          row.InputTokens + row.OutputTokens,
			"requests":              row.Requests,
			"cache_hit_percent":     ratio,
		})
	}
	totRatio := 0.0
	if totIn > 0 {
		totRatio = float64(totCached*1000/totIn) / 10
	}
	summary := map[string]any{
		"input_tokens":          totIn,
		"cached_tokens":         totCached,
		"cache_creation_tokens": totCreation,
		"output_tokens":         totOut,
		"total_tokens":          totIn + totOut,
		"requests":              totReq,
		"cache_hit_percent":     totRatio,
	}
	return items, summary
}
