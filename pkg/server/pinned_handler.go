package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"strings"
)

// handleSessionPinned 查询、置顶或取消置顶会话。
//
//	GET    /api/sessions/pinned             → 返回全部未归档置顶会话列表
//	POST   /api/sessions/pinned {id,pinned} → 置顶或取消置顶指定会话（pinned 缺省为 true）
//	DELETE /api/sessions/pinned?id=xxx      → 取消置顶指定会话
func (s *Server) handleSessionPinned(w http.ResponseWriter, r *http.Request) {
	hist := s.agent.History()
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"pinned": hist.ListPinnedSessions()})

	case http.MethodPost:
		var body struct {
			ID     string `json:"id"`
			Pinned *bool  `json:"pinned"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体解析失败"})
			return
		}
		id := strings.TrimSpace(body.ID)
		if id == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 id"})
			return
		}
		want := true
		if body.Pinned != nil {
			want = *body.Pinned
		}
		ts, err := hist.SetSessionPinned(id, want)
		if errors.Is(err, sql.ErrNoRows) {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "会话不存在: " + id})
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "更新会话置顶状态", err)
			return
		}
		s.broadcastSessions()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":           true,
			"id":           id,
			"pinned":       want,
			"pinned_at":    ts,
			"pinned_items": hist.ListPinnedSessions(),
		})

	case http.MethodDelete:
		id := strings.TrimSpace(r.URL.Query().Get("id"))
		if id == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 id"})
			return
		}
		ts, err := hist.SetSessionPinned(id, false)
		if errors.Is(err, sql.ErrNoRows) {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "会话不存在: " + id})
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "取消会话置顶", err)
			return
		}
		s.broadcastSessions()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"id":        id,
			"pinned":    false,
			"pinned_at": ts,
		})

	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

// handleWorkspacePinned 查询、置顶或取消置顶项目分组。
//
//	GET    /api/workspaces/pinned                    → 返回全部已置顶项目列表
//	POST   /api/workspaces/pinned {workspace,pinned} → 置顶或取消置顶指定项目（pinned 缺省为 true）
//	DELETE /api/workspaces/pinned?workspace=xxx      → 取消置顶指定项目
func (s *Server) handleWorkspacePinned(w http.ResponseWriter, r *http.Request) {
	hist := s.agent.History()
	switch r.Method {
	case http.MethodGet:
		items, err := hist.ListPinnedWorkspaces()
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "读取置顶项目", err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"pinned": items})

	case http.MethodPost:
		var body struct {
			Workspace *string `json:"workspace"`
			Pinned    *bool   `json:"pinned"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体解析失败"})
			return
		}
		if body.Workspace == nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 workspace"})
			return
		}
		want := true
		if body.Pinned != nil {
			want = *body.Pinned
		}
		ws := strings.TrimSpace(*body.Workspace)
		if ws != "" {
			ws = filepath.Clean(ws)
		}
		ts, err := hist.SetWorkspacePinned(ws, want)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "更新项目置顶状态", err)
			return
		}
		items, err := hist.ListPinnedWorkspaces()
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "读取置顶项目", err)
			return
		}
		s.broadcastSessions()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":           true,
			"workspace":    ws,
			"pinned":       want,
			"pinned_at":    ts,
			"pinned_items": items,
		})

	case http.MethodDelete:
		if !r.URL.Query().Has("workspace") {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 workspace"})
			return
		}
		ws := strings.TrimSpace(r.URL.Query().Get("workspace"))
		if ws != "" {
			ws = filepath.Clean(ws)
		}
		ts, err := hist.SetWorkspacePinned(ws, false)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "取消项目置顶", err)
			return
		}
		s.broadcastSessions()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"workspace": ws,
			"pinned":    false,
			"pinned_at": ts,
		})

	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (s *Server) broadcastSessions() {
	if s.approvals != nil && s.agent != nil {
		s.approvals.Broadcast(s.sessionsFrame())
	}
}
