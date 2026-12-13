package server

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRejectForeignWorkspaceRewind(t *testing.T) {
	d := newTestDepsAtProvider(t, "", &textProvider{})
	s := New(d.cfg, d.agent, d.executor, d.registry, d.fsys)
	root := t.TempDir()
	d.fsys.SetRoot(root)
	d.agent.SetWorkDir(root)
	sess, err := d.agent.History().Create(t.TempDir(), "other")
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	s.handleRewind(w, httptest.NewRequest("POST", "/api/sessions/rewind", strings.NewReader(`{"id":"`+sess.ID+`","to_step":1}`)))
	if w.Code != 409 {
		t.Fatalf("status=%d body=%s", w.Code, w.Body)
	}
}

func TestWorkspaceReservationBeforeAgentRun(t *testing.T) {
	d := newTestDepsAtProvider(t, "", &textProvider{})
	s := d.newServer()
	a, _ := d.agent.History().Create(d.dir, "A")
	b, _ := d.agent.History().Create(t.TempDir(), "B")
	first, err := s.acquireWorkspace(a.ID)
	if err != nil {
		t.Fatal(err)
	}
	second, err := s.acquireWorkspace(a.ID)
	if err != nil {
		t.Fatal(err)
	}
	first()
	if s.switchSessionWorkspace(b) {
		t.Fatal("switched during overlapping runs")
	}
	w := httptest.NewRecorder()
	s.handleWorkspace(w, httptest.NewRequest("POST", "/api/workspace", strings.NewReader(`{"path":""}`)))
	if w.Code != 409 || d.fsys.Root() != d.dir {
		t.Fatalf("clear: %d root=%q", w.Code, d.fsys.Root())
	}
	second()
	if !s.switchSessionWorkspace(b) {
		t.Fatal("switch blocked after release")
	}
}

func TestWSRejectForeignWorkspace(t *testing.T) {
	d := newTestDepsAtProvider(t, "", &textProvider{})
	b, err := d.agent.History().Create(t.TempDir(), "B")
	if err != nil {
		t.Fatal(err)
	}
	conn := attachmentWS(t, d.newServer())
	for _, kind := range []string{"user_message", "regenerate", "edit_user_message", "retry", "continue_turn", "rewind"} {
		if err := conn.WriteJSON(map[string]any{"type": kind, "session_id": b.ID, "text": "check"}); err != nil {
			t.Fatal(err)
		}
		conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		rejected := false
		for {
			var ev map[string]any
			if err := conn.ReadJSON(&ev); err != nil {
				t.Fatal(kind, err)
			}
			if ev["type"] == "error" && ev["session_id"] == b.ID && strings.Contains(toString(ev["error"]), "工作区") {
				rejected = true
			}
			if ev["type"] == "idle" || (kind == "rewind" && rejected) {
				break
			}
		}
		if !rejected || len(b.Messages) != 0 {
			t.Fatalf("%s: rejected=%v history=%d", kind, rejected, len(b.Messages))
		}
	}
}
