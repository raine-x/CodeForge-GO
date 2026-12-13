package agent

import (
	"codeforge/pkg/llm"
	"codeforge/pkg/store"
	"path/filepath"
	"testing"
)

func TestTurnRouteIsolation(t *testing.T) {
	if routeTool("phone.screenshot", "写代码", nil) || !routeTool("phone.screenshot", "@phone 截屏", nil) || routeTool("phone.ui_click", "@phone", []string{"screenshot"}) || routeTool("phone.screenshot", "@phone", []string{}) || !routeTool("read_file", "", []string{}) || !routeTool("phone.screenshot", "截屏", []string{"screenshot"}) {
		t.Fatal("route")
	}
}
func TestInterruptedSnapshot(t *testing.T) {
	st, e := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer st.Close()
	h := NewHistory(st)
	s, e := h.Create("w", "test")
	if e != nil {
		t.Fatal(e)
	}
	s.appendMessages(llm.TextMessage(llm.RoleUser, "edit"))
	if e = h.savePending(s.ID, []llm.ToolCall{{ID: "a"}, {ID: "b"}}); e != nil {
		t.Fatal(e)
	}
	restored, ok := NewHistory(st).Get(s.ID)
	if !ok || len(restored.Messages) != 3 || len(s.Messages) != 1 {
		t.Fatal("pending snapshot")
	}
	if e = h.Save(s.ID); e != nil {
		t.Fatal(e)
	}
	restored, _ = NewHistory(st).Get(s.ID)
	if len(restored.Messages) != 1 {
		t.Fatal("stale snapshot")
	}
}

func TestNamesBoundToRequest(t *testing.T) {
	turn := &llm.AssistantTurn{ToolCalls: []llm.ToolCall{{Name: "phone_ui_click"}}}
	resolveTurnNames(turn, []llm.ToolDef{{Name: "phone_ui_click", LocalName: "phone.ui_click"}})
	if turn.ToolCalls[0].Name != "phone.ui_click" {
		t.Fatal(turn)
	}
}
