package builtin

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"codeforge/config"
	"codeforge/pkg/security"
	"codeforge/pkg/tools"
)

func newSessionWorkspaceExecutor(t *testing.T, fs *FS, mode string) *tools.Executor {
	t.Helper()
	reg := tools.NewRegistry()
	RegisterFS(reg, fs)
	RegisterSearch(reg, fs)
	RegisterTerminal(reg, fs)
	RegisterSkillCreator(reg, fs)

	audit, err := security.NewAuditLogger(filepath.Join(t.TempDir(), "audit.jsonl"))
	if err != nil {
		t.Fatalf("init audit: %v", err)
	}
	t.Cleanup(func() { _ = audit.Close() })

	policy := security.NewPolicy(config.SecurityConfig{
		PermissionMode:  mode,
		DefaultDecision: "allow",
	})
	return tools.NewExecutor(reg, policy, audit, nil, 30*time.Second, 32*1024)
}

func TestCrossProjectSessionWorkspaceIsolationAndConcurrency(t *testing.T) {
	dirA := t.TempDir()
	dirB := t.TempDir()
	dirC := t.TempDir()
	spillDir := t.TempDir()

	if err := os.WriteFile(filepath.Join(dirA, "shared.txt"), []byte("alpha-v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dirB, "shared.txt"), []byte("beta-v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 全局默认根设为 dirC，验证两个会话各自仅以 SessionScope.Workspace 运作。
	fs := NewFS(dirC)
	fs.SetUndoSpillDir(spillDir)
	fs.SetUndoLimits(100, 1<<20, 4, 1<<20) // 触发落盘副本，便于验证 ForgetSession 清理
	ex := newSessionWorkspaceExecutor(t, fs, "ask")

	ctxA := tools.WithSession(context.Background(), tools.SessionScope{SessionID: "sess-a", Workspace: dirA})
	ctxB := tools.WithSession(context.Background(), tools.SessionScope{SessionID: "sess-b", Workspace: dirB})

	// 1. 越界判定按各自会话工作区，而非全局 dirC。
	if d := ex.EvaluateCtx(ctxA, "read_file", mustArgs(t, map[string]string{"path": "shared.txt"})); d.Decision != security.Allow {
		t.Fatalf("会话 A 读自身相对路径应放行，实际 %+v", d)
	}
	if d := ex.EvaluateCtx(ctxA, "read_file", mustArgs(t, map[string]string{"path": filepath.Join(dirB, "shared.txt")})); d.Decision != security.Ask {
		t.Fatalf("会话 A 读会话 B 的路径应判越界升为 Ask，实际 %+v", d)
	}
	if d := ex.EvaluateCtx(ctxB, "read_file", mustArgs(t, map[string]string{"path": filepath.Join(dirA, "shared.txt")})); d.Decision != security.Ask {
		t.Fatalf("会话 B 读会话 A 的路径应判越界升为 Ask，实际 %+v", d)
	}

	// 2. 并发读写：A 与 B 同时读、预览 Diff、写各自同名相对路径 shared.txt。
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	runSession := func(ctx context.Context, wantRead, wantOld, nextContent string) {
		defer wg.Done()
		recR, err := ex.ExecuteRecord(ctx, "r1", "read_file", mustArgs(t, map[string]string{"path": "shared.txt"}), nil)
		if err != nil || recR == nil || recR.Result == nil || !recR.Result.Success {
			errs <- os.ErrInvalid
			return
		}
		if s, _ := recR.Result.Data.(string); !strings.Contains(s, wantRead) {
			errs <- os.ErrNotExist
			return
		}
		var previewDiff string
		recW, err := ex.ExecuteRecord(ctx, "w1", "edit_file", mustArgs(t, map[string]string{
			"path":       "shared.txt",
			"old_string": wantOld,
			"new_string": nextContent,
		}), func(r *tools.ExecutionRecord) {
			previewDiff = r.Diff
		})
		if err != nil || recW == nil || recW.Result == nil || !recW.Result.Success {
			errs <- os.ErrPermission
			return
		}
		if !strings.Contains(previewDiff, "-"+wantOld) || !strings.Contains(previewDiff, "+"+nextContent) {
			errs <- os.ErrClosed
			return
		}
	}

	wg.Add(2)
	go runSession(ctxA, "alpha-v1", "alpha-v1", "alpha-v2")
	go runSession(ctxB, "beta-v1", "beta-v1", "beta-v2")
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("并发会话操作失败: %v", err)
	}

	// 3. 切换进程全局默认根（SetRoot）不得冲掉会话 A/B 的阅读指纹与撤销栈。
	fs.SetRoot(t.TempDir())
	if fs.UndoDepthFor("sess-a") != 1 || fs.UndoDepthFor("sess-b") != 1 {
		t.Fatalf("SetRoot 不应清除会话绑定的撤销栈: A=%d B=%d", fs.UndoDepthFor("sess-a"), fs.UndoDepthFor("sess-b"))
	}

	// 4. SetRoot 后会话 A 仍可直接二次编辑（指纹未丢），随后独立撤销且不影响 B。
	recA2, _ := ex.ExecuteRecord(ctxA, "w2", "edit_file", mustArgs(t, map[string]string{
		"path":       "shared.txt",
		"old_string": "alpha-v2",
		"new_string": "alpha-v3",
	}), nil)
	if recA2 == nil || recA2.Result == nil || !recA2.Result.Success {
		t.Fatalf("SetRoot 后会话 A 的二次编辑应继续通过 CAS: %+v", recA2)
	}
	if _, ok := fs.UndoSession("sess-a"); !ok {
		t.Fatal("全局默认根位于别处时，会话 A 仍应能撤销自身工作区内的改动")
	}
	gotA, _ := os.ReadFile(filepath.Join(dirA, "shared.txt"))
	gotB, _ := os.ReadFile(filepath.Join(dirB, "shared.txt"))
	if strings.TrimSpace(string(gotA)) != "alpha-v2" {
		t.Fatalf("会话 A 撤销后期望 alpha-v2，实际 %q", string(gotA))
	}
	if strings.TrimSpace(string(gotB)) != "beta-v2" {
		t.Fatalf("会话 B 不应受 A 撤销影响，期望 beta-v2，实际 %q", string(gotB))
	}

	// 5. ForgetSession 仅回收目标会话的撤销栈、副本与阅读指纹。
	fs.ForgetSession("sess-a")
	if fs.UndoDepthFor("sess-a") != 0 || fs.UndoDepthFor("sess-b") != 1 {
		t.Fatalf("ForgetSession 隔离异常: A=%d B=%d", fs.UndoDepthFor("sess-a"), fs.UndoDepthFor("sess-b"))
	}
	if entries, _ := os.ReadDir(spillDir); len(entries) != 1 {
		t.Fatalf("ForgetSession(sess-a) 后应只剩 sess-b 的 1 个副本，实际 %d", len(entries))
	}
	fs.ForgetSession("sess-b")
	if entries, _ := os.ReadDir(spillDir); len(entries) != 0 {
		t.Fatalf("ForgetSession(sess-b) 后副本目录应为空，实际 %d", len(entries))
	}
}

func TestTerminalAndSkillCreatorRespectSessionWorkspace(t *testing.T) {
	dirA := t.TempDir()
	dirB := t.TempDir()
	fs := NewFS("") // 全局默认工作区为空！
	ex := newSessionWorkspaceExecutor(t, fs, "ask")

	ctxA := tools.WithSession(context.Background(), tools.SessionScope{SessionID: "sa", Workspace: dirA})

	// 全局无工作区时，带 SessionScope.Workspace 的会话仍可正常执行 create_skill。
	res, err := ex.Execute(ctxA, "create_skill", json.RawMessage(`{
		"name":"demo-skill",
		"description":"会话工作区技能",
		"content":"steps"
	}`))
	if err != nil || res == nil || !res.Success {
		t.Fatalf("create_skill 应在会话工作区生效: res=%+v err=%v", res, err)
	}
	if _, err := os.Stat(filepath.Join(dirA, ".codeforge", "skills", "demo-skill", "SKILL.md")); err != nil {
		t.Fatalf("技能应写入 dirA: %v", err)
	}

	// TerminalTool.OutsideScopeCtx 应按 dirA 判定：引用 dirB 为越界，引用 dirA 相对路径不越界。
	term := NewTerminalTool(fs)
	if term.OutsideScopeCtx(ctxA, mustArgs(t, map[string]string{"command": "echo hi", "cwd": "."})) {
		t.Fatal("会话 A 的相对 cwd 不应判越界")
	}
	if !term.OutsideScopeCtx(ctxA, mustArgs(t, map[string]string{"command": "cat " + filepath.Join(dirB, "x.txt")})) {
		t.Fatal("会话 A 的命令引用 dirB 应判越界")
	}
}
