package server

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"

	"codeforge/pkg/skills"
)

func (s *Server) skillEngine() *skills.Engine {
	if s.agent != nil {
		if eng := s.agent.SkillEngine(); eng != nil {
			return eng
		}
	}
	return skills.NewEngine()
}

// handleSkills 提供技能的完整 CRUD（GET / POST / PATCH / DELETE），覆盖 workspace 与 global 层级。
func (s *Server) handleSkills(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		list := s.agent.ListSkills()
		out := make([]map[string]any, 0, len(list))
		for _, sk := range list {
			display := sk.DisplayName
			if display == "" {
				display = sk.Name
			}
			scope := string(sk.Scope)
			if scope == "" {
				scope = string(skills.ScopeWorkspace)
			}
			out = append(out, map[string]any{
				"name":         sk.Name,
				"display_name": display,
				"description":  sk.Description,
				"triggers":     sk.Triggers,
				"trigger_spec": sk.TriggerSpec,
				"args":         sk.Args,
				"model_hint":   sk.ModelHint,
				"tool_allow":   sk.ToolAllow,
				"resources":    sk.Resources,
				"metadata":     sk.Metadata,
				"enabled":      sk.Enabled,
				"scope":        scope,
				"path":         sk.Path,
				"body":         sk.Body,
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": out})

	case http.MethodPost:
		var body struct {
			Name        string              `json:"name"`
			Scope       string              `json:"scope"`
			DisplayName string              `json:"display_name"`
			Description string              `json:"description"`
			Triggers    []string            `json:"triggers"`
			TriggerSpec *skills.TriggerSpec `json:"trigger_spec"`
			Args        []skills.ArgSpec    `json:"args"`
			ModelHint   string              `json:"model_hint"`
			ToolAllow   []string            `json:"tool_allow"`
			Metadata    map[string]any      `json:"metadata"`
			Enabled     *bool               `json:"enabled"`
			Body        string              `json:"body"`
			Files       map[string]string   `json:"files"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体解析失败"})
			return
		}
		scope := skills.Scope(strings.ToLower(strings.TrimSpace(body.Scope)))
		if scope == "" {
			scope = skills.ScopeWorkspace
		}
		enabled := true
		if body.Enabled != nil {
			enabled = *body.Enabled
		}
		ts := skills.TriggerSpec{Keywords: body.Triggers}
		if body.TriggerSpec != nil {
			ts = *body.TriggerSpec
			if len(ts.Keywords) == 0 && len(body.Triggers) > 0 {
				ts.Keywords = body.Triggers
			}
		}
		sk := skills.Skill{
			Name:        strings.TrimSpace(body.Name),
			DisplayName: strings.TrimSpace(body.DisplayName),
			Description: strings.TrimSpace(body.Description),
			Triggers:    ts.Keywords,
			TriggerSpec: ts,
			Args:        body.Args,
			ModelHint:   strings.TrimSpace(body.ModelHint),
			ToolAllow:   body.ToolAllow,
			Metadata:    body.Metadata,
			Enabled:     enabled,
			Body:        body.Body,
		}
		mdPath, err := s.skillEngine().SaveSkill(s.agent.WorkDir(), scope, sk, body.Files)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":    true,
			"name":  sk.Name,
			"scope": string(scope),
			"path":  mdPath,
		})

	case http.MethodPatch:
		var body struct {
			Name    string `json:"name"`
			Scope   string `json:"scope"`
			Enabled *bool  `json:"enabled"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.Name) == "" || body.Enabled == nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 name 或 enabled"})
			return
		}
		scope := skills.Scope(strings.ToLower(strings.TrimSpace(body.Scope)))
		if err := s.skillEngine().SetEnabled(s.agent.WorkDir(), scope, body.Name, *body.Enabled); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "name": body.Name, "enabled": *body.Enabled})

	case http.MethodDelete:
		name := strings.TrimSpace(r.URL.Query().Get("name"))
		scope := skills.Scope(strings.ToLower(strings.TrimSpace(r.URL.Query().Get("scope"))))
		if name == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 name"})
			return
		}
		if err := s.skillEngine().DeleteSkill(s.agent.WorkDir(), scope, name); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "name": name})

	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

// handleSkillExport 将指定技能打包为 .zip 下载（GET /api/skills/export?name=xxx）。
func (s *Server) handleSkillExport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	if name == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 name"})
		return
	}
	data, err := s.skillEngine().ExportZip(s.agent.WorkDir(), name)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", name+".zip"))
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// handleSkillImport 导入技能 .zip 包（POST /api/skills/import?scope=workspace|global）。
// 同时支持 multipart/form-data（字段 file）与直接 application/zip 原始请求体。
func (s *Server) handleSkillImport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	const maxBody = 6 * 1024 * 1024
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)

	scopeStr := strings.TrimSpace(r.URL.Query().Get("scope"))
	var zipBytes []byte
	var err error
	ct := strings.ToLower(r.Header.Get("Content-Type"))
	if strings.HasPrefix(ct, "multipart/form-data") {
		if perr := r.ParseMultipartForm(maxBody); perr != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "解析上传表单失败: " + perr.Error()})
			return
		}
		if sVal := strings.TrimSpace(r.FormValue("scope")); sVal != "" {
			scopeStr = sVal
		}
		f, _, ferr := r.FormFile("file")
		if ferr != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少上传文件字段 file"})
			return
		}
		defer f.Close()
		zipBytes, err = io.ReadAll(io.LimitReader(f, maxBody))
	} else {
		zipBytes, err = io.ReadAll(io.LimitReader(r.Body, maxBody))
	}
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "读取压缩包失败: " + err.Error()})
		return
	}
	scope := skills.Scope(strings.ToLower(scopeStr))
	if scope == "" {
		scope = skills.ScopeWorkspace
	}
	sk, err := s.skillEngine().ImportZip(s.agent.WorkDir(), scope, zipBytes)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"name":      sk.Name,
		"scope":     string(sk.Scope),
		"resources": sk.Resources,
		"path":      sk.Path,
	})
}
