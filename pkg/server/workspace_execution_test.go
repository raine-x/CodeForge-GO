package server

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"codeforge/pkg/llm"
	"codeforge/pkg/security"
	"codeforge/pkg/tools/builtin"
)

// TestRejectDeletedWorkspaceRewind 会话绑定的目录被删除时回滚仍须返回 409；
// 但有效异项目会话在全局默认根位于别处时允许正常回滚。
func TestRejectDeletedWorkspaceRewind(t *testing.T) {
	d := newTestDepsAtProvider(t, "", &textProvider{})
	s := New(d.cfg, d.agent, d.executor, d.registry, d.fsys)
	root := t.TempDir()
	d.fsys.SetRoot(root)
	d.agent.SetWorkDir(root)

	gone := t.TempDir()
	sessGone, err := d.agent.History().Create(gone, "gone")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(gone); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	s.handleRewind(w, httptest.NewRequest("POST", "/api/sessions/rewind", strings.NewReader(`{"id":"`+sessGone.ID+`","to_step":1}`)))
	if w.Code != 409 {
		t.Fatalf("目录已删应报 409: status=%d body=%s", w.Code, w.Body)
	}

	other := t.TempDir()
	sessOther, err := d.agent.History().Create(other, "other")
	if err != nil {
		t.Fatal(err)
	}
	w2 := httptest.NewRecorder()
	s.handleRewind(w2, httptest.NewRequest("POST", "/api/sessions/rewind", strings.NewReader(`{"id":"`+sessOther.ID+`","to_step":1}`)))
	if w2.Code != 200 {
		t.Fatalf("有效异项目会话回滚应返回 200: status=%d body=%s", w2.Code, w2.Body)
	}
}

// TestWorkspaceReservationProtectsActiveWorkspaceAndSession 验证：
//   - POST /api/workspace 同目录幂等且在其它会话运行时返回 200（不再误报 409）；
//   - DELETE /api/workspaces 仅对有活跃会话的目标工作区返回 409，不阻断删除其它空闲项目；
//   - PATCH /api/sessions 仅对运行中的目标会话返回 409。
func TestWorkspaceReservationProtectsActiveWorkspaceAndSession(t *testing.T) {
	d := newTestDepsAtProvider(t, "", &textProvider{})
	s := d.newServer()
	dirB := t.TempDir()
	a, _ := d.agent.History().Create(d.dir, "A")
	b, _ := d.agent.History().Create(dirB, "B")

	first, err := s.acquireWorkspace(a.ID)
	if err != nil {
		t.Fatal(err)
	}
	second, err := s.acquireWorkspace(a.ID)
	if err != nil {
		t.Fatal(err)
	}
	first()

	// 同目录 POST /api/workspace 幂等返回 200。
	wSame := httptest.NewRecorder()
	bodySame, _ := json.Marshal(map[string]string{"path": d.dir})
	s.handleWorkspace(wSame, httptest.NewRequest("POST", "/api/workspace", bytes.NewReader(bodySame)))
	if wSame.Code != 200 {
		t.Fatalf("同目录 POST /api/workspace 应返回 200，实际 %d body=%s", wSame.Code, wSame.Body)
	}

	// 跨项目切换默认工作区也放行（A 在自身会话工作区内隔离执行）。
	if !s.switchSessionWorkspace(b) || d.fsys.Root() != dirB {
		t.Fatalf("跨项目切换默认视图应成功，实际 root=%q", d.fsys.Root())
	}

	// 正在运行中的会话 A 仍不可迁移工作区。
	wPatch := httptest.NewRecorder()
	patchBody, _ := json.Marshal(map[string]string{"id": a.ID, "workspace": dirB})
	s.handleSessions(wPatch, httptest.NewRequest("PATCH", "/api/sessions", bytes.NewReader(patchBody)))
	if wPatch.Code != 409 {
		t.Fatalf("运行中会话迁移应返回 409，实际 %d body=%s", wPatch.Code, wPatch.Body)
	}

	// 删除会话 A 正在占用的工作区 d.dir → 409；删除空闲工作区 dirB → 200。
	wDelBusy := httptest.NewRecorder()
	s.handleWorkspaces(wDelBusy, httptest.NewRequest("DELETE", "/api/workspaces?workspace="+url.QueryEscape(d.dir), nil))
	if wDelBusy.Code != 409 {
		t.Fatalf("删除活跃工作区应返回 409，实际 %d body=%s", wDelBusy.Code, wDelBusy.Body)
	}
	wDelIdle := httptest.NewRecorder()
	s.handleWorkspaces(wDelIdle, httptest.NewRequest("DELETE", "/api/workspaces?workspace="+url.QueryEscape(dirB), nil))
	if wDelIdle.Code != 200 {
		t.Fatalf("删除无关空闲工作区应返回 200，实际 %d body=%s", wDelIdle.Code, wDelIdle.Body)
	}

	// 释放最后一次占用后，d.dir 也可删除。
	second()
	wDelAfter := httptest.NewRecorder()
	s.handleWorkspaces(wDelAfter, httptest.NewRequest("DELETE", "/api/workspaces?workspace="+url.QueryEscape(d.dir), nil))
	if wDelAfter.Code != 200 {
		t.Fatalf("释放占用后删除工作区应返回 200，实际 %d body=%s", wDelAfter.Code, wDelAfter.Body)
	}
}

// TestWSRejectDeletedWorkspace 验证绑定目录已删除的会话在 WS 各类执行指令下都会被拒绝且不污染历史。
func TestWSRejectDeletedWorkspace(t *testing.T) {
	d := newTestDepsAtProvider(t, "", &textProvider{})
	gone := t.TempDir()
	b, err := d.agent.History().Create(gone, "B")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(gone); err != nil {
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

// crossProjectProvider 在两个并发会话的首次 Stream 处用 barrier 强制并行重叠，
// 检查各自系统提示里的项目 AGENTS.md 标记，然后分别调用 read_file、write_file、save_memory，
// 第二轮返回包含读到内容的最终文本。
type crossProjectProvider struct {
	mu          sync.Mutex
	arrived     int
	barrier     chan struct{}
	seenPrompts map[string]string
}

func newCrossProjectProvider() *crossProjectProvider {
	return &crossProjectProvider{
		barrier:     make(chan struct{}),
		seenPrompts: map[string]string{},
	}
}

func (*crossProjectProvider) Name() string { return "cross-project-stub" }

func (p *crossProjectProvider) Stream(ctx context.Context, req llm.Request) (<-chan llm.StreamEvent, error) {
	tag := "UNKNOWN"
	switch {
	case strings.Contains(req.System, "MARKER_PROJECT_A"):
		tag = "A"
	case strings.Contains(req.System, "MARKER_PROJECT_B"):
		tag = "B"
	}

	// 判断是第一轮（尚无 tool_result）还是第二轮（已有 tool_result）。
	hasToolResult := false
	readSummary := ""
	for _, m := range req.Messages {
		for _, b := range m.Content {
			if b.Type == llm.BlockToolResult {
				hasToolResult = true
				readSummary += b.Content + "\n"
			}
		}
	}

	if !hasToolResult {
		p.mu.Lock()
		p.seenPrompts[tag] = req.System
		p.arrived++
		if p.arrived == 2 {
			close(p.barrier)
		}
		p.mu.Unlock()

		// 强制两个不同项目的会话在同一时刻并行在途。
		select {
		case <-p.barrier:
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(5 * time.Second):
		}

		ch := make(chan llm.StreamEvent, 12)
		emitTool := func(id, name, input string) {
			ch <- llm.StreamEvent{Type: llm.EventToolUseStart, ToolUseID: id, ToolName: name}
			ch <- llm.StreamEvent{Type: llm.EventToolUseDelta, ToolUseID: id, InputDelta: input}
			ch <- llm.StreamEvent{Type: llm.EventToolUseStop, ToolUseID: id}
		}
		emitTool("read-"+tag, "read_file", `{"path":"note.txt"}`)
		emitTool("write-"+tag, "write_file", `{"path":"out.txt","content":"written-by-`+tag+`"}`)
		emitTool("mem-"+tag, "save_memory", `{"content":"memory-for-`+tag+`"}`)
		ch <- llm.StreamEvent{Type: llm.EventMessageStop}
		close(ch)
		return ch, nil
	}

	ch := make(chan llm.StreamEvent, 2)
	ch <- llm.StreamEvent{Type: llm.EventTextDelta, Text: "DONE-" + tag + ":" + readSummary}
	ch <- llm.StreamEvent{Type: llm.EventMessageStop}
	close(ch)
	return ch, nil
}

// TestCrossProjectConcurrentWSSessionsAndUploads 端到端验证同一条 WS 连接上：
//   - 会话 A（项目 A）与会话 B（项目 B）同时并发执行；
//   - 各自系统提示、read_file、write_file、save_memory 严格隔离在自身目录内；
//   - /api/upload_file?session_id=B 在全局默认根仍为项目 A 时将附件准确落盘到项目 B。
func TestCrossProjectConcurrentWSSessionsAndUploads(t *testing.T) {
	dirA := t.TempDir()
	dirB := t.TempDir()
	if err := os.WriteFile(filepath.Join(dirA, "AGENTS.md"), []byte("MARKER_PROJECT_A"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dirB, "AGENTS.md"), []byte("MARKER_PROJECT_B"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dirA, "note.txt"), []byte("CONTENT_FROM_A"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dirB, "note.txt"), []byte("CONTENT_FROM_B"), 0o644); err != nil {
		t.Fatal(err)
	}

	prov := newCrossProjectProvider()
	d := newTestDepsAtProvider(t, "", prov)
	d.fsys.SetRoot(dirA)
	d.agent.SetWorkDir(dirA)
	builtin.RegisterMemory(d.registry, d.agent)
	// 允许工具直接执行（测试隔离性而非审批 UI）。
	d.executor.Policy().SetMode(security.ModeAuto)
	srv := d.newServer()

	sessA, err := d.agent.History().Create(dirA, "项目 A 会话")
	if err != nil {
		t.Fatal(err)
	}
	sessB, err := d.agent.History().Create(dirB, "项目 B 会话")
	if err != nil {
		t.Fatal(err)
	}

	// 全局默认根仍在 dirA 时，按 session_id=sessB.ID 上传附件必须落进 dirB/attachments/。
	var uploadBuf bytes.Buffer
	mw := multipart.NewWriter(&uploadBuf)
	fw, err := mw.CreateFormFile("file", "spec.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw.Write([]byte("upload-for-B"))
	_ = mw.Close()

	req := httptest.NewRequest("POST", "/api/upload_file?session_id="+url.QueryEscape(sessB.ID), &uploadBuf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	rec := httptest.NewRecorder()
	srv.handleUploadFile(rec, req)
	if rec.Code != 200 {
		t.Fatalf("按 session_id 上传失败: code=%d body=%s", rec.Code, rec.Body)
	}
	var upResp struct {
		OK         bool   `json:"ok"`
		StagedPath string `json:"staged_path"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &upResp); err != nil || !upResp.OK {
		t.Fatalf("解析上传响应失败: %s", rec.Body)
	}
	if _, err := os.Stat(filepath.Join(dirB, filepath.FromSlash(upResp.StagedPath))); err != nil {
		t.Fatalf("附件应落入 dirB: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dirA, filepath.FromSlash(upResp.StagedPath))); err == nil {
		t.Fatalf("附件不应落入 dirA")
	}

	// 同一 WS 连接并发向 sessA 与 sessB 发送消息。
	conn := attachmentWS(t, srv)
	if err := conn.WriteJSON(map[string]any{"type": "user_message", "session_id": sessA.ID, "text": "go A"}); err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteJSON(map[string]any{"type": "user_message", "session_id": sessB.ID, "text": "go B"}); err != nil {
		t.Fatal(err)
	}

	conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	idle := map[string]bool{}
	texts := map[string]string{}
	for len(idle) < 2 {
		var ev map[string]any
		if err := conn.ReadJSON(&ev); err != nil {
			t.Fatalf("读取并发 WS 事件失败: %v (idle=%v)", err, idle)
		}
		typ := toString(ev["type"])
		sid := toString(ev["session_id"])
		switch typ {
		case "error":
			t.Fatalf("并发会话不应报错: %+v", ev)
		case "text":
			texts[sid] += toString(ev["text"])
		case "idle":
			if sid == sessA.ID || sid == sessB.ID {
				idle[sid] = true
			}
		}
	}

	if !strings.Contains(texts[sessA.ID], "DONE-A:") || !strings.Contains(texts[sessA.ID], "CONTENT_FROM_A") {
		t.Fatalf("会话 A 输出异常: %q", texts[sessA.ID])
	}
	if !strings.Contains(texts[sessB.ID], "DONE-B:") || !strings.Contains(texts[sessB.ID], "CONTENT_FROM_B") {
		t.Fatalf("会话 B 输出异常: %q", texts[sessB.ID])
	}
	outA, err := os.ReadFile(filepath.Join(dirA, "out.txt"))
	if err != nil || string(outA) != "written-by-A" {
		t.Fatalf("dirA/out.txt 异常: data=%q err=%v", string(outA), err)
	}
	outB, err := os.ReadFile(filepath.Join(dirB, "out.txt"))
	if err != nil || string(outB) != "written-by-B" {
		t.Fatalf("dirB/out.txt 异常: data=%q err=%v", string(outB), err)
	}
	d.agent.SetWorkDir(dirA)
	memA := d.agent.ListMemories()
	if len(memA) != 1 || memA[0].Content != "memory-for-A" {
		t.Fatalf("dirA 记忆隔离异常: %+v", memA)
	}
	d.agent.SetWorkDir(dirB)
	memB := d.agent.ListMemories()
	if len(memB) != 1 || memB[0].Content != "memory-for-B" {
		t.Fatalf("dirB 记忆隔离异常: %+v", memB)
	}
}

func TestNewProjectDedup(t *testing.T) {
	d := newTestDepsAtProvider(t, "", &textProvider{})
	s := d.newServer()
	dir := t.TempDir()
	post := func(path, name string) int {
		b, _ := json.Marshal(map[string]string{"path": path, "project_name": name})
		w := httptest.NewRecorder()
		s.handleWorkspace(w, httptest.NewRequest("POST", "/api/workspace", bytes.NewReader(b)))
		return w.Code
	}
	results := make(chan int, 2)
	for i := 0; i < 2; i++ {
		go func() { results <- post(dir, "original") }()
	}
	a, b := <-results, <-results
	if !(a == 200 && b == 409 || a == 409 && b == 200) {
		t.Fatalf("concurrent: %d %d", a, b)
	}
	if post(dir+string(os.PathSeparator)+".", "renamed") != 409 {
		t.Fatal("alias accepted")
	}
	hist := d.agent.History()
	if len(hist.List(dir, false)) != 1 || hist.WorkspaceName(dir) != "original" {
		t.Fatal("duplicate changed project")
	}
	if err := hist.ArchiveWorkspace(dir); err != nil {
		t.Fatal(err)
	}
	if post(dir, "other") != 409 {
		t.Fatal("archived duplicate")
	}
	if post(t.TempDir(), "original") != 200 {
		t.Fatal("different directory")
	}
	if post("", "") != 200 || post("", "another") != 409 {
		t.Fatal("empty project")
	}
}

func TestOpenBlankSessionReuse(t *testing.T) {
	d := newTestDepsAtProvider(t, "", &textProvider{})
	s := d.newServer()
	dir := t.TempDir()
	ids := make(chan string, 12)
	for i := 0; i < cap(ids); i++ {
		go func() {
			session, err := s.openBlankSession(dir, "")
			if err != nil {
				t.Error(err)
				ids <- ""
				return
			}
			ids <- session.ID
		}()
	}
	first := <-ids
	for i := 1; i < cap(ids); i++ {
		if id := <-ids; id != first {
			t.Fatalf("created duplicate %q", id)
		}
	}
	hist := d.agent.History()
	if first == "" || len(hist.List(dir, false)) != 1 {
		t.Fatal("expected a single blank session")
	}
	release, err := s.acquireWorkspace(first)
	if err != nil {
		t.Fatal(err)
	}
	next, err := s.openBlankSession(dir, "")
	release()
	if err != nil || next.ID == first {
		t.Fatal("reused active session")
	}
	if err := hist.Rename(next.ID, "named"); err != nil {
		t.Fatal(err)
	}
	if err := hist.Archive(first); err != nil {
		t.Fatal(err)
	}
	fresh, err := s.openBlankSession(dir, "")
	if err != nil || fresh.ID == next.ID || fresh.ID == first {
		t.Fatal("reused named or archived session")
	}
	other, err := s.openBlankSession("", "")
	if err != nil || other.ID == fresh.ID {
		t.Fatal("crossed workspaces")
	}
}
