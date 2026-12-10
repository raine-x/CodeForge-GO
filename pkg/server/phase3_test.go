package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	bplugins "codeforge/pkg/plugins"
	"codeforge/pkg/skills"
)

func TestSkillsCRUDZipAndDoctorCostEndpoints(t *testing.T) {
	t.Setenv("CODEFORGE_STATE", t.TempDir()+"/state.yaml")
	t.Setenv("CODEFORGE_SKILLS_DIR", t.TempDir())

	wd := t.TempDir()
	deps := newTestDepsAt(t, wd)
	deps.agent.SetSkillEngine(skills.NewEngine())
	srv := deps.newServer()
	pReg := bplugins.NewRegistry(bplugins.Runtime{Tools: deps.registry})
	_ = pReg.Register(bplugins.NewPlanPlugin())
	srv.SetBuiltinPluginRegistry(pReg)
	h := srv.Routes()

	doReq := func(method, path string, body []byte, contentType string) *httptest.ResponseRecorder {
		var r *http.Request
		if body != nil {
			r = httptest.NewRequest(method, path, bytes.NewReader(body))
		} else {
			r = httptest.NewRequest(method, path, nil)
		}
		if contentType != "" {
			r.Header.Set("Content-Type", contentType)
		}
		r.AddCookie(&http.Cookie{Name: TokenCookie, Value: srv.Token()})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}

	// 1) POST /api/skills 创建工作区技能（带附属资源与 args）
	createPayload, _ := json.Marshal(map[string]any{
		"name":        "deploy-flow",
		"scope":       "workspace",
		"description": "发布流水线",
		"triggers":    []string{"发布"},
		"args":        []map[string]any{{"name": "env", "required": true}},
		"body":        "发布到 {{env}}",
		"files":       map[string]string{"references/runbook.md": "回滚手册"},
	})
	w := doReq(http.MethodPost, "/api/skills", createPayload, "application/json")
	if w.Code != http.StatusOK {
		t.Fatalf("POST /api/skills 失败 status=%d body=%s", w.Code, w.Body.String())
	}

	// 2) GET /api/skills 验证列表返回 scope/args/resources
	w = doReq(http.MethodGet, "/api/skills", nil, "")
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/skills 失败: %d", w.Code)
	}
	var listResp struct {
		Items []map[string]any `json:"items"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &listResp)
	if len(listResp.Items) != 1 || listResp.Items[0]["scope"] != "workspace" {
		t.Fatalf("技能列表异常: %+v", listResp.Items)
	}

	// 3) GET /api/skills/export + POST /api/skills/import 导入到 global 层
	wExp := doReq(http.MethodGet, "/api/skills/export?name=deploy-flow", nil, "")
	if wExp.Code != http.StatusOK || wExp.Header().Get("Content-Type") != "application/zip" {
		t.Fatalf("导出 zip 失败 status=%d ct=%q", wExp.Code, wExp.Header().Get("Content-Type"))
	}
	wImp := doReq(http.MethodPost, "/api/skills/import?scope=global", wExp.Body.Bytes(), "application/zip")
	if wImp.Code != http.StatusOK {
		t.Fatalf("导入 zip 失败 status=%d body=%s", wImp.Code, wImp.Body.String())
	}

	// 4) PATCH 禁用工作区技能 + DELETE 删除工作区技能（之后 global 同名技能自动显露）
	patchBody, _ := json.Marshal(map[string]any{"name": "deploy-flow", "scope": "workspace", "enabled": false})
	if w := doReq(http.MethodPatch, "/api/skills", patchBody, "application/json"); w.Code != http.StatusOK {
		t.Fatalf("PATCH 失败 status=%d body=%s", w.Code, w.Body.String())
	}
	if w := doReq(http.MethodDelete, "/api/skills?name=deploy-flow&scope=workspace", nil, ""); w.Code != http.StatusOK {
		t.Fatalf("DELETE 失败 status=%d body=%s", w.Code, w.Body.String())
	}
	w = doReq(http.MethodGet, "/api/skills", nil, "")
	_ = json.Unmarshal(w.Body.Bytes(), &listResp)
	if len(listResp.Items) != 1 || listResp.Items[0]["scope"] != "global" {
		t.Fatalf("删除 workspace 副本后应回露 global 副本: %+v", listResp.Items)
	}

	// 5) GET /api/doctor
	wDoc := doReq(http.MethodGet, "/api/doctor", nil, "")
	if wDoc.Code != http.StatusOK {
		t.Fatalf("GET /api/doctor 失败 status=%d body=%s", wDoc.Code, wDoc.Body.String())
	}
	var docResp struct {
		Status string        `json:"status"`
		Checks []doctorCheck `json:"checks"`
	}
	_ = json.Unmarshal(wDoc.Body.Bytes(), &docResp)
	if len(docResp.Checks) < 6 {
		t.Fatalf("doctor 检查项不足: %+v", docResp)
	}

	// 6) GET /api/cost
	sess, _ := deps.agent.History().Create(wd, "cost-test")
	wCost := doReq(http.MethodGet, "/api/cost?session_id="+sess.ID, nil, "")
	if wCost.Code != http.StatusOK {
		t.Fatalf("GET /api/cost 失败 status=%d body=%s", wCost.Code, wCost.Body.String())
	}
}
