package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestSessionPinnedEndpointAndBlankProtection(t *testing.T) {
	d := newTestDeps(t)
	s := d.newServer()

	// 未鉴权访问应返回 401。
	recUnauth := httptest.NewRecorder()
	s.Routes().ServeHTTP(recUnauth, httptest.NewRequest(http.MethodGet, "/api/sessions/pinned", nil))
	if recUnauth.Code != http.StatusUnauthorized {
		t.Fatalf("未鉴权应返回 401，实际 %d", recUnauth.Code)
	}
	if rec := serveDeps(t, d, http.MethodPut, "/api/sessions/pinned", `{}`); rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("PUT 应返回 405，实际 %d", rec.Code)
	}

	s1, err := d.agent.History().Create(d.dir, "新会话")
	if err != nil {
		t.Fatal(err)
	}
	s2, err := d.agent.History().Create(d.dir, "第二个会话")
	if err != nil {
		t.Fatal(err)
	}

	// 参数校验与 404。
	if rec := serveDeps(t, d, http.MethodPost, "/api/sessions/pinned", `{}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("缺少 id 期望 400，实际 %d", rec.Code)
	}
	if rec := serveDeps(t, d, http.MethodPost, "/api/sessions/pinned", `{"id":"not-found"}`); rec.Code != http.StatusNotFound {
		t.Fatalf("不存在的会话期望 404，实际 %d", rec.Code)
	}

	// POST /api/sessions/pinned 置顶 s1（空白默认会话）。
	recPin := serveDeps(t, d, http.MethodPost, "/api/sessions/pinned", `{"id":"`+s1.ID+`"}`)
	if recPin.Code != http.StatusOK {
		t.Fatalf("置顶失败 %d: %s", recPin.Code, recPin.Body.String())
	}
	var pinResp struct {
		OK       bool   `json:"ok"`
		ID       string `json:"id"`
		Pinned   bool   `json:"pinned"`
		PinnedAt int64  `json:"pinned_at"`
	}
	if err := json.Unmarshal(recPin.Body.Bytes(), &pinResp); err != nil {
		t.Fatal(err)
	}
	if !pinResp.OK || !pinResp.Pinned || pinResp.PinnedAt <= 0 {
		t.Fatalf("置顶响应异常: %+v", pinResp)
	}

	// 已置顶的空白会话不得被 openBlankSession 复用。
	fresh, err := s.openBlankSession(d.dir, "")
	if err != nil || fresh.ID == s1.ID {
		t.Fatalf("已置顶空白会话不应被复用，got=%v err=%v", fresh, err)
	}

	// GET /api/sessions/pinned 列出置顶项。
	recGet := serveDeps(t, d, http.MethodGet, "/api/sessions/pinned", "")
	if recGet.Code != http.StatusOK {
		t.Fatalf("GET 失败 %d", recGet.Code)
	}
	var listResp struct {
		Pinned []struct {
			ID       string `json:"id"`
			PinnedAt int64  `json:"pinned_at"`
		} `json:"pinned"`
	}
	_ = json.Unmarshal(recGet.Body.Bytes(), &listResp)
	if len(listResp.Pinned) != 1 || listResp.Pinned[0].ID != s1.ID {
		t.Fatalf("GET /api/sessions/pinned 期望 1 条 s1，实际 %+v", listResp.Pinned)
	}

	// PATCH /api/sessions {"id","pinned":true} 也应支持置顶 s2。
	recPatch := serveDeps(t, d, http.MethodPatch, "/api/sessions", `{"id":"`+s2.ID+`","pinned":true}`)
	if recPatch.Code != http.StatusOK {
		t.Fatalf("PATCH 置顶失败 %d: %s", recPatch.Code, recPatch.Body.String())
	}

	// DELETE /api/sessions/pinned?id=... 取消置顶。
	recDel := serveDeps(t, d, http.MethodDelete, "/api/sessions/pinned?id="+url.QueryEscape(s1.ID), "")
	if recDel.Code != http.StatusOK {
		t.Fatalf("DELETE 取消置顶失败 %d: %s", recDel.Code, recDel.Body.String())
	}
	recGet2 := serveDeps(t, d, http.MethodGet, "/api/sessions/pinned", "")
	_ = json.Unmarshal(recGet2.Body.Bytes(), &listResp)
	if len(listResp.Pinned) != 1 || listResp.Pinned[0].ID != s2.ID {
		t.Fatalf("取消 s1 后应仅剩 s2，实际 %+v", listResp.Pinned)
	}
}

func TestWorkspacePinnedEndpoint(t *testing.T) {
	d := newTestDeps(t)
	if _, err := d.agent.History().Create(d.dir, "A"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.agent.History().Create("", "无目录"); err != nil {
		t.Fatal(err)
	}

	if rec := serveDeps(t, d, http.MethodPost, "/api/workspaces/pinned", `{}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("缺少 workspace 期望 400，实际 %d", rec.Code)
	}

	// 允许置顶空工作区（"新项目"）与常规工作区。
	recEmpty := serveDeps(t, d, http.MethodPost, "/api/workspaces/pinned", `{"workspace":""}`)
	if recEmpty.Code != http.StatusOK {
		t.Fatalf("空工作区置顶失败 %d: %s", recEmpty.Code, recEmpty.Body.String())
	}
	bodyWS, _ := json.Marshal(map[string]any{"workspace": d.dir, "pinned": true})
	recWS := serveDeps(t, d, http.MethodPost, "/api/workspaces/pinned", string(bodyWS))
	if recWS.Code != http.StatusOK {
		t.Fatalf("工作区置顶失败 %d: %s", recWS.Code, recWS.Body.String())
	}

	recGet := serveDeps(t, d, http.MethodGet, "/api/workspaces/pinned", "")
	if recGet.Code != http.StatusOK {
		t.Fatalf("GET 失败 %d", recGet.Code)
	}
	var resp struct {
		Pinned []struct {
			Workspace string `json:"workspace"`
			PinnedAt  int64  `json:"pinned_at"`
		} `json:"pinned"`
	}
	_ = json.Unmarshal(recGet.Body.Bytes(), &resp)
	if len(resp.Pinned) != 2 {
		t.Fatalf("期望 2 个置顶项目，实际 %+v", resp.Pinned)
	}

	// DELETE 取消空工作区置顶 & PATCH 取消常规工作区置顶。
	if rec := serveDeps(t, d, http.MethodDelete, "/api/workspaces/pinned?workspace=", ""); rec.Code != http.StatusOK {
		t.Fatalf("DELETE 取消空工作区置顶失败 %d: %s", rec.Code, rec.Body.String())
	}
	patchBody, _ := json.Marshal(map[string]any{"workspace": d.dir, "pinned": false})
	if rec := serveDeps(t, d, http.MethodPatch, "/api/workspaces", string(patchBody)); rec.Code != http.StatusOK {
		t.Fatalf("PATCH 取消项目置顶失败 %d: %s", rec.Code, rec.Body.String())
	}
	recGet2 := serveDeps(t, d, http.MethodGet, "/api/workspaces/pinned", "")
	_ = json.Unmarshal(recGet2.Body.Bytes(), &resp)
	if len(resp.Pinned) != 0 {
		t.Fatalf("全部取消置顶后应为空，实际 %+v", resp.Pinned)
	}
}
