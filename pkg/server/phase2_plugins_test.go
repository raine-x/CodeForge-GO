package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	bplugins "codeforge/pkg/plugins"
)

func TestBuiltinPluginsAPIV2DynamicSettingsAndGenericPlugin(t *testing.T) {
	t.Setenv("CODEFORGE_STATE", t.TempDir()+"/state.yaml")
	deps := newTestDeps(t)
	srv := deps.newServer()

	pReg := bplugins.NewRegistry(bplugins.Runtime{Tools: deps.registry})
	_ = pReg.Register(bplugins.NewPlanPlugin())
	_ = pReg.Register(bplugins.NewGoalModePlugin(nil, nil))
	_ = pReg.Register(bplugins.NewPromptOnlyPlugin(bplugins.Manifest{
		ID:             "extra_v2_plugin",
		Name:           "测试扩展插件",
		Purpose:        "无需改 handler 即可出现在接口中",
		WhenToUse:      "测试",
		Activation:     bplugins.ActivationTriggerOnce,
		Triggers:       []string{"@extra"},
		DefaultEnabled: true,
		SettingsSchema: []bplugins.SettingField{
			{Key: "strict", Label: "严格模式", Type: bplugins.SettingBool, Default: true},
		},
	}))
	srv.SetBuiltinPluginRegistry(pReg)
	h := srv.Routes()

	doReq := func(method string, payload any) *httptest.ResponseRecorder {
		var r *http.Request
		if payload != nil {
			b, _ := json.Marshal(payload)
			r = httptest.NewRequest(method, "/api/builtin-plugins", bytes.NewReader(b))
		} else {
			r = httptest.NewRequest(method, "/api/builtin-plugins", nil)
		}
		r.AddCookie(&http.Cookie{Name: TokenCookie, Value: srv.Token()})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}

	// GET 返回全部动态注册插件与 settings_schema + 兼容 setting。
	w := doReq(http.MethodGet, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("GET status=%d body=%s", w.Code, w.Body.String())
	}
	var listResp struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &listResp); err != nil {
		t.Fatal(err)
	}
	if len(listResp.Items) != 3 {
		t.Fatalf("期望返回 3 个注册插件，实际 %d", len(listResp.Items))
	}
	foundExtra := false
	for _, it := range listResp.Items {
		if it["id"] == "extra_v2_plugin" {
			foundExtra = true
			if it["settings_schema"] == nil {
				t.Errorf("extra_v2_plugin 缺少 settings_schema")
			}
		}
		if it["id"] == "goal_mode" && it["setting"] == nil {
			t.Errorf("goal_mode 应保留兼容 setting 字段")
		}
	}
	if !foundExtra {
		t.Fatal("新注册的 extra_v2_plugin 未自动出现在 GET /api/builtin-plugins")
	}

	// PATCH 动态 settings 字段与开关。
	w = doReq(http.MethodPatch, map[string]any{
		"id":       "extra_v2_plugin",
		"enabled":  false,
		"settings": map[string]any{"strict": false},
	})
	if w.Code != http.StatusOK {
		t.Fatalf("PATCH dynamic settings 失败 status=%d body=%s", w.Code, w.Body.String())
	}
	if pReg.IsEnabled("extra_v2_plugin") {
		t.Fatal("PATCH enabled=false 未生效")
	}
	if got := pReg.Settings("extra_v2_plugin")["strict"]; got != false {
		t.Fatalf("PATCH settings.strict 未生效，实际 %v", got)
	}

	// PATCH 兼容旧 value 字段更新 goal_mode.max_rounds。
	w = doReq(http.MethodPatch, map[string]any{
		"id":    "goal_mode",
		"value": 9,
	})
	if w.Code != http.StatusOK {
		t.Fatalf("PATCH legacy value 失败 status=%d body=%s", w.Code, w.Body.String())
	}
	if got := pReg.Settings("goal_mode")["max_rounds"]; got != 9 {
		t.Fatalf("legacy value 应映射到 max_rounds=9，实际 %v", got)
	}
	if got := srv.cfgSnapshot().BuiltinPlugins.GoalModeRounds(); got != 9 {
		t.Fatalf("持久化配置应同步 GoalModeMaxRounds=9，实际 %d", got)
	}
}
