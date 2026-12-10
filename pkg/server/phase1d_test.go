package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"codeforge/config"
	"codeforge/pkg/llm"
	"codeforge/pkg/tools"
)

func TestCheckWSOriginStrictAndLAN(t *testing.T) {
	cases := []struct {
		name   string
		host   string
		origin string
		want   bool
	}{
		{"empty_origin", "127.0.0.1:7890", "", true},
		{"same_host_lan", "192.168.1.20:7890", "http://192.168.1.20:7890", true},
		{"same_host_lan_https", "dev.internal:8443", "https://dev.internal:8443", true},
		{"loopback_interop", "127.0.0.1:7890", "http://localhost:7890", true},
		{"ipv6_loopback", "[::1]:7890", "http://127.0.0.1:7890", true},
		{"spoofed_localhost_domain", "127.0.0.1:7890", "http://evil-localhost.com", false},
		{"spoofed_ip_substring", "127.0.0.1:7890", "http://127.0.0.1.attacker.tld", false},
		{"cross_origin_lan", "192.168.1.20:7890", "http://192.168.1.99:7890", false},
		{"different_port_non_loopback", "192.168.1.20:7890", "http://192.168.1.20:9999", false},
		{"bad_scheme", "127.0.0.1:7890", "javascript://localhost", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/ws", nil)
			req.Host = tc.host
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if got := checkWSOrigin(req); got != tc.want {
				t.Errorf("checkWSOrigin(host=%q, origin=%q) = %v, want %v", tc.host, tc.origin, got, tc.want)
			}
		})
	}
}

// approvalTool 用于验证 HITL 审批在页面刷新重连后依然存活且可执行。
type approvalTool struct {
	mu   sync.Mutex
	runs int
}

func (a *approvalTool) Name() string        { return "danger_op" }
func (a *approvalTool) Description() string { return "需要审批的测试工具" }
func (a *approvalTool) InputSchema() json.RawMessage {
	return json.RawMessage(`{"type":"object","properties":{}}`)
}
func (a *approvalTool) Metadata() tools.Metadata {
	return tools.Metadata{SideEffect: tools.SideEffectWrite}
}
func (a *approvalTool) Execute(_ context.Context, _ json.RawMessage) (*tools.ToolResult, error) {
	a.mu.Lock()
	a.runs++
	a.mu.Unlock()
	return tools.Ok("danger_op_done"), nil
}

// twoStepApprovalProvider 第一步发工具调用触发审批，第二步返回最终文本。
type twoStepApprovalProvider struct {
	mu   sync.Mutex
	step int
}

func (p *twoStepApprovalProvider) Name() string { return "approval-stub" }
func (p *twoStepApprovalProvider) Stream(_ context.Context, _ llm.Request) (<-chan llm.StreamEvent, error) {
	p.mu.Lock()
	p.step++
	cur := p.step
	p.mu.Unlock()

	ch := make(chan llm.StreamEvent, 8)
	go func() {
		defer close(ch)
		if cur == 1 {
			ch <- llm.StreamEvent{Type: llm.EventToolUseStart, ToolUseID: "tc_ap_1", ToolName: "danger_op"}
			ch <- llm.StreamEvent{Type: llm.EventToolUseDelta, ToolUseID: "tc_ap_1", InputDelta: `{}`}
			ch <- llm.StreamEvent{Type: llm.EventToolUseStop, ToolUseID: "tc_ap_1"}
			ch <- llm.StreamEvent{Type: llm.EventMessageStop}
			return
		}
		ch <- llm.StreamEvent{Type: llm.EventTextDelta, Text: "审批已通过并完成"}
		ch <- llm.StreamEvent{Type: llm.EventMessageStop}
	}()
	return ch, nil
}

func TestApprovalBrokerSurvivesWSReconnect(t *testing.T) {
	t.Setenv("CODEFORGE_STATE", t.TempDir()+"/state.yaml")
	prov := &twoStepApprovalProvider{}
	deps := newTestDepsAtProvider(t, "", prov)
	deps.executor.Policy().SetMode("ask")
	tool := &approvalTool{}
	deps.registry.Register(tool)

	srv := deps.newServer()
	ts := httptest.NewServer(srv.Routes())
	t.Cleanup(func() {
		_ = srv.Shutdown(context.Background())
		ts.Close()
	})

	jar := steerJar(t, ts)
	conn1 := steerDial(t, ts, jar)

	sendWS(t, conn1, map[string]any{"type": "user_message", "text": "执行危险操作"})
	frames1 := collectUntil(t, conn1, "hitl_request")
	var approvalID, sessionID string
	for _, f := range frames1 {
		if f["type"] == "hitl_request" {
			approvalID, _ = f["approval_id"].(string)
			sessionID, _ = f["session_id"].(string)
		}
	}
	if approvalID == "" || sessionID == "" {
		t.Fatalf("未收到完整 hitl_request：%v", frames1)
	}

	// 模拟浏览器刷新：关闭第一条 WS 连接。
	_ = conn1.Close()
	time.Sleep(60 * time.Millisecond)

	if !srv.Approvals().HasPending(sessionID) {
		t.Fatalf("WS 断连后会话 %s 的未决审批不应丢失", sessionID)
	}

	// 第二条 WS 重连，应自动补推同一条 hitl_request。
	conn2 := steerDial(t, ts, jar)
	replayed := collectUntil(t, conn2, "hitl_request")
	var gotID string
	for _, f := range replayed {
		if f["type"] == "hitl_request" {
			gotID, _ = f["approval_id"].(string)
		}
	}
	if gotID != approvalID {
		t.Fatalf("重连补推的 approval_id=%q，期望 %q", gotID, approvalID)
	}

	// 在新连接上提交批准决策，任务应继续完成。
	sendWS(t, conn2, map[string]any{
		"type":        "hitl_decision",
		"approval_id": approvalID,
		"approved":    true,
	})
	tail := collectUntil(t, conn2, "idle")
	sawResolved := false
	for _, f := range tail {
		if f["type"] == "hitl_resolved" {
			sawResolved = true
		}
	}
	if !sawResolved {
		t.Errorf("审批决议后应广播 hitl_resolved：%v", types(tail))
	}
	tool.mu.Lock()
	runs := tool.runs
	tool.mu.Unlock()
	if runs != 1 {
		t.Fatalf("工具应执行 1 次，实际 %d 次", runs)
	}
}

func TestEventLogReplayAfterSeq(t *testing.T) {
	log := NewEventLog()
	for i := 1; i <= 5; i++ {
		seq := log.NextSeq("s1")
		log.Record("s1", seq, map[string]any{"type": "text_delta", "event_seq": seq, "i": i})
	}
	frames, gap := log.ReplayAfter("s1", 2)
	if gap {
		t.Fatal("正常区间不应触发 gap")
	}
	if len(frames) != 3 {
		t.Fatalf("ReplayAfter(2) 期望 3 条，实际 %d", len(frames))
	}
	// 超出环形缓冲容量应报告 gap。
	for i := 0; i < defaultEventRingSize+10; i++ {
		seq := log.NextSeq("s1")
		log.Record("s1", seq, map[string]any{"event_seq": seq})
	}
	_, gap = log.ReplayAfter("s1", 1)
	if !gap {
		t.Fatal("早于缓冲窗口的 last_seq 必须返回 gap=true")
	}
}

func TestSessionModelSwitchIsolatedFromGlobalAndOtherSessions(t *testing.T) {
	t.Setenv("CODEFORGE_STATE", t.TempDir()+"/state.yaml")
	deps := newTestDeps(t)
	deps.cfg.LLM.Model = "default-model"
	deps.cfg.LLM.DisplayName = "Default Model"
	deps.cfg.LLM.Provider = "openai"
	deps.cfg.LLM.APIKey = "sk-default"
	deps.cfg.LLM.BaseURL = "http://127.0.0.1:1"
	deps.agent.SetLLMConfig(deps.cfg.LLM)

	srv := deps.newServer()
	// 在模型库中写入 model-a 与 model-b。
	_ = srv.ModelStore().Upsert(config.ModelEntry{
		ID: "model-a", Name: "Model A", Protocol: "openai",
		BaseURL: "http://127.0.0.1:1", KeySource: "plain", KeyValue: "sk-a", CtxIn: 64000,
	})
	_ = srv.ModelStore().Upsert(config.ModelEntry{
		ID: "model-b", Name: "Model B", Protocol: "openai",
		BaseURL: "http://127.0.0.1:2", KeySource: "plain", KeyValue: "sk-b", CtxIn: 128000,
	})

	sess1, err := deps.agent.History().Create("", "会话一")
	if err != nil {
		t.Fatal(err)
	}
	sess2, err := deps.agent.History().Create("", "会话二")
	if err != nil {
		t.Fatal(err)
	}

	h := srv.Routes()
	// 把会话一绑定到 model-b。
	body, _ := json.Marshal(map[string]any{"session_id": sess1.ID, "model_id": "model-b"})
	req := httptest.NewRequest(http.MethodPost, "/api/sessions/model", bytes.NewReader(body))
	req.AddCookie(&http.Cookie{Name: TokenCookie, Value: srv.Token()})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("切换会话模型失败 status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 全局默认模型与会话二均不受影响。
	if got := srv.cfgSnapshot().LLM.Model; got != "default-model" {
		t.Fatalf("全局默认模型被意外修改: %q", got)
	}
	ctx1 := srv.contextUsage(sess1.ID)
	ctx2 := srv.contextUsage(sess2.ID)
	if ctx1["model_id"] != "model-b" || ctx1["session_model_id"] != "model-b" {
		t.Errorf("会话一应生效 model-b，实际 %+v", ctx1)
	}
	if ctx2["model_id"] != "default-model" || ctx2["session_model_id"] != "" {
		t.Errorf("会话二应仍跟随 default-model，实际 %+v", ctx2)
	}

	// 传空 model_id 解除绑定，回退默认模型。
	clearBody, _ := json.Marshal(map[string]any{"session_id": sess1.ID, "model_id": ""})
	req2 := httptest.NewRequest(http.MethodPost, "/api/sessions/model", bytes.NewReader(clearBody))
	req2.AddCookie(&http.Cookie{Name: TokenCookie, Value: srv.Token()})
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("清除会话模型失败 status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	ctx1After := srv.contextUsage(sess1.ID)
	if ctx1After["session_model_id"] != "" || ctx1After["model_id"] != "default-model" {
		t.Errorf("解绑后会话一应回到 default-model，实际 %+v", ctx1After)
	}
}

func TestPermAcceptEditsAndPinnedModels(t *testing.T) {
	t.Setenv("CODEFORGE_STATE", t.TempDir()+"/state.yaml")
	deps := newTestDeps(t)
	srv := deps.newServer()
	h := srv.Routes()

	doReq := func(method, path string, payload any) *httptest.ResponseRecorder {
		var r *http.Request
		if payload != nil {
			b, _ := json.Marshal(payload)
			r = httptest.NewRequest(method, path, bytes.NewReader(b))
		} else {
			r = httptest.NewRequest(method, path, nil)
		}
		r.AddCookie(&http.Cookie{Name: TokenCookie, Value: srv.Token()})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}

	// 权限模式支持 accept_edits。
	w := doReq(http.MethodPost, "/api/perm", map[string]any{"mode": "accept_edits"})
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"accept_edits"`) {
		t.Fatalf("设置 accept_edits 失败 status=%d body=%s", w.Code, w.Body.String())
	}
	if got := deps.executor.Policy().Mode(); got != "accept_edits" {
		t.Fatalf("策略引擎模式应为 accept_edits，实际 %q", got)
	}

	// 常用模型固定列表去重与查询。
	w = doReq(http.MethodPost, "/api/models/pinned", map[string]any{"models": []string{"m1", "m2", "m1", "  "}})
	if w.Code != http.StatusOK {
		t.Fatalf("保存 pinned 失败 status=%d body=%s", w.Code, w.Body.String())
	}
	var resp struct {
		Pinned []string `json:"pinned"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &resp)
	if len(resp.Pinned) != 2 || resp.Pinned[0] != "m1" || resp.Pinned[1] != "m2" {
		t.Fatalf("pinned 应去重为 [m1 m2]，实际 %v", resp.Pinned)
	}
}

func TestConcurrentConfigReadWriteStress(t *testing.T) {
	t.Setenv("CODEFORGE_STATE", t.TempDir()+"/state.yaml")
	deps := newTestDeps(t)
	srv := deps.newServer()
	h := srv.Routes()

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := 0; j < 15; j++ {
				var req *http.Request
				switch (idx + j) % 4 {
				case 0:
					req = httptest.NewRequest(http.MethodGet, "/api/config", nil)
				case 1:
					mode := "ask"
					if j%2 == 0 {
						mode = "accept_edits"
					}
					b, _ := json.Marshal(map[string]any{"mode": mode})
					req = httptest.NewRequest(http.MethodPost, "/api/perm", bytes.NewReader(b))
				case 2:
					b, _ := json.Marshal(map[string]any{"models": []string{"m1", "m2"}})
					req = httptest.NewRequest(http.MethodPost, "/api/models/pinned", bytes.NewReader(b))
				default:
					req = httptest.NewRequest(http.MethodGet, "/api/models/list", nil)
				}
				req.AddCookie(&http.Cookie{Name: TokenCookie, Value: srv.Token()})
				w := httptest.NewRecorder()
				h.ServeHTTP(w, req)
				if w.Code != http.StatusOK {
					t.Errorf("并发请求失败 status=%d body=%s", w.Code, w.Body.String())
				}
			}
		}(i)
	}
	wg.Wait()
}
