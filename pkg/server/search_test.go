package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"codeforge/pkg/agent"
	"codeforge/pkg/llm"
	"codeforge/pkg/skills"
)

type searchAPIResp struct {
	OK        bool               `json:"ok"`
	Query     string             `json:"query"`
	Total     int                `json:"total"`
	Truncated bool               `json:"truncated"`
	Counts    map[string]int     `json:"counts"`
	Results   []searchResultItem `json:"results"`
	Error     string             `json:"error"`
}

func TestSearchEndpointValidationAndAuth(t *testing.T) {
	d := newTestDeps(t)
	s := d.newServer()

	// 未携带 Cookie 应返回 401。
	recUnauth := httptest.NewRecorder()
	s.Routes().ServeHTTP(recUnauth, httptest.NewRequest(http.MethodGet, "/api/search?q=test", nil))
	if recUnauth.Code != http.StatusUnauthorized {
		t.Fatalf("未鉴权应返回 401，实际 %d", recUnauth.Code)
	}

	// 非 GET 应返回 405。
	recMethod := serveDeps(t, d, http.MethodPost, "/api/search?q=test", `{}`)
	if recMethod.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST 应返回 405，实际 %d", recMethod.Code)
	}

	for _, bad := range []string{
		"/api/search",
		"/api/search?q=%20%20",
		"/api/search?q=" + strings.Repeat("a", 501),
		"/api/search?q=ok&types=unknown",
		"/api/search?q=ok&archived=maybe",
		"/api/search?q=ok&limit=0",
		"/api/search?q=ok&limit=abc",
	} {
		rec := serveDeps(t, d, http.MethodGet, bad, "")
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("非法参数 %q 期望 400，实际 %d: %s", bad, rec.Code, rec.Body.String())
		}
	}
}

func TestSearchEndpointAllTypesAndSecurity(t *testing.T) {
	d := newTestDeps(t)
	eng := skills.NewEngine()
	eng.GlobalDir = t.TempDir()
	eng.EnableCompat = false
	d.agent.SetSkillEngine(eng)

	otherWS := t.TempDir()
	outsiderDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(outsiderDir, "needle-secret.go"), []byte("package secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 准备当前工作区文件（跳过 .git）。
	if err := os.MkdirAll(filepath.Join(d.dir, "pkg", "needle"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(d.dir, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d.dir, "pkg", "needle", "needle_handler.go"), []byte("package needle"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d.dir, ".git", "needle_ignored.go"), []byte("ignore"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 准备技能（工作区级）。
	if _, err := eng.SaveSkill(d.dir, skills.ScopeWorkspace, skills.Skill{
		Name:        "needle-audit",
		DisplayName: "Needle 审计",
		Description: "用于排查 needle 相关问题",
		Enabled:     true,
		Body:        "检查 needle 链路",
	}, nil); err != nil {
		t.Fatal(err)
	}

	// 准备项目显示名、会话与消息（含 seq=0 命中和归档会话）。
	if err := d.agent.History().SetWorkspaceName(otherWS, "Needle 实验室"); err != nil {
		t.Fatal(err)
	}
	s1, err := d.agent.History().Create(d.dir, "排查 needle 接口")
	if err != nil {
		t.Fatal(err)
	}
	s1.Messages = []llm.Message{
		{Role: llm.RoleUser, Content: []llm.ContentBlock{{Type: llm.BlockText, Text: "请搜索 needle 首条消息"}}},
		{Role: llm.RoleAssistant, Content: []llm.ContentBlock{{Type: llm.BlockText, Text: "好的，已检查相关模块"}}},
	}
	if err := d.agent.History().Save(s1.ID); err != nil {
		t.Fatal(err)
	}

	s2, err := d.agent.History().Create(otherWS, "归档的任务")
	if err != nil {
		t.Fatal(err)
	}
	s2.Messages = []llm.Message{
		{Role: llm.RoleUser, Origin: agent.OriginSteer, Content: []llm.ContentBlock{{Type: llm.BlockText, Text: "转向检查 needle 归档消息"}}},
	}
	if err := d.agent.History().Save(s2.ID); err != nil {
		t.Fatal(err)
	}
	if err := d.agent.History().Archive(s2.ID); err != nil {
		t.Fatal(err)
	}

	// 准备记忆（跨工作区）。
	if _, err := d.agent.AddMemoryIn(otherWS, "needle 缓存默认保留 5 分钟"); err != nil {
		t.Fatal(err)
	}

	rec := serveDeps(t, d, http.MethodGet, "/api/search?q=needle", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("期望 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var resp searchAPIResp
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if !resp.OK || resp.Query != "needle" {
		t.Fatalf("基础字段异常: %+v", resp)
	}
	for _, tp := range []string{"project", "session", "message", "memory", "skill", "file"} {
		if resp.Counts[tp] < 1 {
			t.Errorf("类型 %s 期望至少命中 1 条，counts=%+v", tp, resp.Counts)
		}
	}

	// 校验 seq=0 的消息序列化不丢字段，且 .git 下文件未泄露。
	foundSeqZero := false
	for _, it := range resp.Results {
		if it.Type == "message" && it.SessionID == s1.ID && it.Seq != nil && *it.Seq == 0 {
			foundSeqZero = true
		}
		if it.Type == "file" && strings.Contains(it.Path, ".git") {
			t.Fatalf(".git 内文件不应出现在搜索结果中: %+v", it)
		}
	}
	if !foundSeqZero {
		t.Fatalf("期望包含 seq=0 的命中消息，实际 results=%+v", resp.Results)
	}

	// 校验 archived=0 会过滤掉归档消息，archived=1 只保留归档消息并跳过记忆/技能/文件。
	recActive := serveDeps(t, d, http.MethodGet, "/api/search?q=needle&archived=0", "")
	var activeResp searchAPIResp
	_ = json.Unmarshal(recActive.Body.Bytes(), &activeResp)
	for _, it := range activeResp.Results {
		if it.Archived != nil && *it.Archived {
			t.Fatalf("archived=0 不应返回已归档条目: %+v", it)
		}
	}

	recArch := serveDeps(t, d, http.MethodGet, "/api/search?q=needle&archived=1", "")
	var archResp searchAPIResp
	_ = json.Unmarshal(recArch.Body.Bytes(), &archResp)
	if archResp.Counts["memory"] != 0 || archResp.Counts["skill"] != 0 || archResp.Counts["file"] != 0 {
		t.Fatalf("archived=1 应跳过非归档类目: %+v", archResp.Counts)
	}
	if archResp.Counts["message"] != 1 {
		t.Fatalf("archived=1 应命中 1 条归档消息，实际 %+v", archResp.Counts)
	}

	// 安全校验：未在系统登记的任意目录不允许通过 workspace= 扫描磁盘文件。
	recOut := serveDeps(t, d, http.MethodGet, "/api/search?q=needle&types=file&workspace="+url.QueryEscape(outsiderDir), "")
	var outResp searchAPIResp
	_ = json.Unmarshal(recOut.Body.Bytes(), &outResp)
	if outResp.Counts["file"] != 0 || len(outResp.Results) != 0 {
		t.Fatalf("未登记目录不应被文件搜索探测: %+v", outResp)
	}
}

func TestSearchEndpointBalancedLimit(t *testing.T) {
	d := newTestDeps(t)
	if _, err := d.agent.AddMemory("common token memory"); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 6; i++ {
		sess, err := d.agent.History().Create(d.dir, "common session")
		if err != nil {
			t.Fatal(err)
		}
		sess.Messages = []llm.Message{
			{Role: llm.RoleUser, Content: []llm.ContentBlock{{Type: llm.BlockText, Text: "common token message"}}},
		}
		if err := d.agent.History().Save(sess.ID); err != nil {
			t.Fatal(err)
		}
	}

	rec := serveDeps(t, d, http.MethodGet, "/api/search?q=common&limit=8", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("期望 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var resp searchAPIResp
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Results) != 8 || !resp.Truncated {
		t.Fatalf("limit=8 时应截断到 8 条且 truncated=true，实际 len=%d trunc=%v", len(resp.Results), resp.Truncated)
	}
	seenTypes := map[string]bool{}
	for _, it := range resp.Results {
		seenTypes[it.Type] = true
	}
	if !seenTypes["session"] || !seenTypes["message"] || !seenTypes["memory"] {
		t.Fatalf("多类目混合检索应均衡保留各类命中，实际类型分布=%v", seenTypes)
	}
}
