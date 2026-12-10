package store

import (
	"path/filepath"
	"testing"
	"time"
)

func TestSessionModelFactorsUsageAndPluginState(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "data.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	now := time.Now()
	if err := st.CreateSession("s1", "/ws", "测试", now); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if err := st.SetSessionModel("s1", "claude-sonnet"); err != nil {
		t.Fatalf("SetSessionModel: %v", err)
	}
	row, ok, err := st.GetSession("s1")
	if err != nil || !ok || row.ModelID != "claude-sonnet" {
		t.Fatalf("GetSession model_id 异常: row=%+v ok=%v err=%v", row, ok, err)
	}

	if err := st.SetModelFactor("s1", "claude-sonnet", 1.25); err != nil {
		t.Fatalf("SetModelFactor: %v", err)
	}
	if err := st.SetModelFactor("s1", "deepseek-v3", 1.45); err != nil {
		t.Fatalf("SetModelFactor: %v", err)
	}
	f, ok, err := st.GetModelFactor("s1", "deepseek-v3")
	if err != nil || !ok || f != 1.45 {
		t.Fatalf("GetModelFactor 异常: f=%v ok=%v err=%v", f, ok, err)
	}
	allF, err := st.ListModelFactors("s1")
	if err != nil || len(allF) != 2 {
		t.Fatalf("ListModelFactors 异常: %v err=%v", allF, err)
	}

	if err := st.SetPluginState("s1", "goal_mode", `{"round":2}`); err != nil {
		t.Fatalf("SetPluginState: %v", err)
	}
	payload, ok, err := st.GetPluginState("s1", "goal_mode")
	if err != nil || !ok || payload != `{"round":2}` {
		t.Fatalf("GetPluginState 异常: %q ok=%v err=%v", payload, ok, err)
	}
	if err := st.DeletePluginState("s1", "goal_mode"); err != nil {
		t.Fatalf("DeletePluginState: %v", err)
	}
	if _, ok, _ := st.GetPluginState("s1", "goal_mode"); ok {
		t.Fatal("DeletePluginState 后不应再查到")
	}

	if err := st.AddModelUsage("s1", "claude-sonnet", 1000, 600, 200, 300); err != nil {
		t.Fatalf("AddModelUsage 1: %v", err)
	}
	if err := st.AddModelUsage("s1", "claude-sonnet", 800, 500, 0, 150); err != nil {
		t.Fatalf("AddModelUsage 2: %v", err)
	}
	usage, err := st.ListModelUsage("s1")
	if err != nil || len(usage) != 1 {
		t.Fatalf("ListModelUsage 异常: %+v err=%v", usage, err)
	}
	if usage[0].InputTokens != 1800 || usage[0].CachedTokens != 1100 || usage[0].CacheCreationTokens != 200 || usage[0].OutputTokens != 450 || usage[0].Requests != 2 {
		t.Fatalf("用量累加结果不对: %+v", usage[0])
	}

	// 删除会话应级联清理子表（ON DELETE CASCADE）
	if err := st.DeleteSession("s1"); err != nil {
		t.Fatalf("DeleteSession: %v", err)
	}
	if remain, _ := st.ListModelFactors("s1"); len(remain) != 0 {
		t.Fatalf("删除会话应级联清理 session_model_factors: %v", remain)
	}
	if remain, _ := st.ListModelUsage("s1"); len(remain) != 0 {
		t.Fatalf("删除会话应级联清理 session_model_usage: %v", remain)
	}
}
