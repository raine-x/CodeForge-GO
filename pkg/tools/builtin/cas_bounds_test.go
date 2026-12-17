package builtin

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"codeforge/pkg/backend"
	"codeforge/pkg/tools"
)

type spyReadBackend struct {
	backend.Backend
	readCalls atomic.Int64
}

func (s *spyReadBackend) ReadFile(path string) ([]byte, error) {
	s.readCalls.Add(1)
	return s.Backend.ReadFile(path)
}

func TestPathLocksRefcountedEviction(t *testing.T) {
	fs := NewFS(t.TempDir())
	if defaultMaxPathLocks != 512 {
		t.Fatalf("defaultMaxPathLocks 应为 512，实际 %d", defaultMaxPathLocks)
	}
	fs.SetMaxPathLocks(6)

	// 1. 顺序锁定/释放远超上限的不同路径后，map 长度应始终保持在上限内。
	for i := 0; i < 30; i++ {
		unlock := fs.lockPath(filepath.Join("dir", string(rune('a'+i%26)), string(rune('0'+i))))
		unlock()
	}
	if got := fs.PathLockCount(); got > 6 {
		t.Fatalf("空闲路径锁未清理，当前条目数 %d > 6", got)
	}

	// 2. 正在持锁或等待的条目（refs > 0）即使超出上限也绝不能被逐出，且必须严格互斥。
	held := make([]func(), 0, 8)
	heldPaths := make([]string, 0, 8)
	for i := 0; i < 8; i++ {
		p := filepath.Join("held", string(rune('A'+i)))
		heldPaths = append(heldPaths, p)
		held = append(held, fs.lockPath(p))
	}
	if got := fs.PathLockCount(); got < 8 {
		t.Fatalf("持锁期间的活跃条目不应被逐出，当前条目数 %d", got)
	}

	// 再触发一轮其它路径的加锁解锁，验证活跃路径锁条目仍留在 pathLockMap 中且指针不变。
	for i := 0; i < 10; i++ {
		u := fs.lockPath(filepath.Join("churn", string(rune('a'+i))))
		u()
	}
	fs.pathLocksMu.Lock()
	for _, p := range heldPaths {
		e, ok := fs.pathLockMap[p]
		if !ok || e.refs != 1 {
			fs.pathLocksMu.Unlock()
			t.Fatalf("活跃路径锁 %s 应保留且 refs=1，实得 ok=%v entry=%+v", p, ok, e)
		}
	}
	fs.pathLocksMu.Unlock()

	// 释放全部持锁后，条目数应收敛回 <= 6。
	for _, u := range held {
		u()
	}
	if got := fs.PathLockCount(); got > 6 {
		t.Fatalf("释放持锁后空闲条目应被清回 <= 6，实际 %d", got)
	}
}

func TestPathLocksConcurrentMutualExclusionAndBounds(t *testing.T) {
	fs := NewFS(t.TempDir())
	fs.SetMaxPathLocks(4)

	const numPaths = 8
	const workersPerPath = 4
	const rounds = 20

	counters := make([]int, numPaths)
	var wg sync.WaitGroup
	for p := 0; p < numPaths; p++ {
		path := filepath.Join("concurrent", string(rune('a'+p)))
		for w := 0; w < workersPerPath; w++ {
			wg.Add(1)
			go func(idx int, lockKey string) {
				defer wg.Done()
				for r := 0; r < rounds; r++ {
					unlock := fs.lockPath(lockKey)
					// 无原子增量：只有按路径真正互斥时才不会丢写。
					v := counters[idx]
					counters[idx] = v + 1
					unlock()
				}
			}(p, path)
		}
	}
	wg.Wait()

	for p, got := range counters {
		want := workersPerPath * rounds
		if got != want {
			t.Fatalf("路径 %d 并发互斥失效：计数=%d，期望 %d", p, got, want)
		}
	}
	if got := fs.PathLockCount(); got > 4 {
		t.Fatalf("并发结束释放后路径锁数量应 <= 4，实际 %d", got)
	}
}

func TestCASReadCapRejectsHugeFileBeforeReadFile(t *testing.T) {
	if defaultMaxCASReadBytes != 32<<20 {
		t.Fatalf("defaultMaxCASReadBytes 应为 32MiB，实际 %d", defaultMaxCASReadBytes)
	}

	dir := t.TempDir()
	spy := &spyReadBackend{Backend: backend.NewLocal()}
	fs := NewGuard(spy, dir)
	fs.SetMaxCASReadBytes(1024)

	ctx := tools.WithSession(context.Background(), tools.SessionScope{SessionID: "s-cap"})
	bigPath := filepath.Join(dir, "huge.bin")
	bigContent := strings.Repeat("A", 1025)
	if err := os.WriteFile(bigPath, []byte(bigContent), 0o644); err != nil {
		t.Fatal(err)
	}

	// 即使提前登记过指纹，CAS 与工具入口也必须在 Stat 后直接拒绝，不触发 ReadFile。
	fs.markReadSeen(ctx, bigPath, []byte(bigContent))
	spy.readCalls.Store(0)

	assertReadableCapErr := func(name string, err error) {
		t.Helper()
		if err == nil {
			t.Fatalf("%s 对超限文件应报错", name)
		}
		if !strings.Contains(err.Error(), "上限") {
			t.Fatalf("%s 错误提示应包含中文上限说明，实际: %v", name, err)
		}
	}

	// 1. 直接 CAS 内部原语
	_, err := fs.casWrite(ctx, bigPath, true, []byte("small"))
	assertReadableCapErr("casWrite", err)

	_, _, _, err = fs.casEdit(ctx, bigPath, []editPair{{OldString: "A", NewString: "B"}})
	assertReadableCapErr("casEdit", err)

	err = fs.casRemove(ctx, bigPath)
	assertReadableCapErr("casRemove", err)

	// 2. 工具层 Execute 与 PreviewDiffCtx
	resW, err := NewWriteFileTool(fs).Execute(ctx, mustArgs(t, map[string]string{
		"path":    bigPath,
		"content": "overwrite",
	}))
	if err != nil || resW == nil || resW.Success || !strings.Contains(resW.Error, "上限") {
		t.Fatalf("write_file 应拒绝超限文件: res=%+v err=%v", resW, err)
	}

	resE, err := NewEditFileTool(fs).Execute(ctx, mustArgs(t, map[string]string{
		"path":       bigPath,
		"old_string": "AAAA",
		"new_string": "BBBB",
	}))
	if err != nil || resE == nil || resE.Success || !strings.Contains(resE.Error, "上限") {
		t.Fatalf("edit_file 应拒绝超限文件: res=%+v err=%v", resE, err)
	}

	resD, err := NewDeleteFileTool(fs).Execute(ctx, mustArgs(t, map[string]string{
		"path": bigPath,
	}))
	if err != nil || resD == nil || resD.Success || !strings.Contains(resD.Error, "上限") {
		t.Fatalf("delete_file 应拒绝超限文件: res=%+v err=%v", resD, err)
	}

	_, err = NewWriteFileTool(fs).PreviewDiffCtx(ctx, mustArgs(t, map[string]string{"path": bigPath, "content": "x"}))
	assertReadableCapErr("WriteFileTool.PreviewDiffCtx", err)

	_, err = NewEditFileTool(fs).PreviewDiffCtx(ctx, mustArgs(t, map[string]string{"path": bigPath, "old_string": "A", "new_string": "B"}))
	assertReadableCapErr("EditFileTool.PreviewDiffCtx", err)

	_, err = NewDeleteFileTool(fs).PreviewDiffCtx(ctx, mustArgs(t, map[string]string{"path": bigPath}))
	assertReadableCapErr("DeleteFileTool.PreviewDiffCtx", err)

	if calls := spy.readCalls.Load(); calls != 0 {
		t.Fatalf("超限文件在 Stat 拦截后绝不应再调用 Backend.ReadFile，实际调用 %d 次", calls)
	}

	// 原文件内容必须毫发无损。
	if got, err := os.ReadFile(bigPath); err != nil || string(got) != bigContent {
		t.Fatalf("被拒后原文件不应被改动: err=%v len=%d", err, len(got))
	}

	// 3. 恰好等于上限（1024 字节）的文件应可正常读写、编辑、覆盖写入与删除。
	okPath := filepath.Join(dir, "exact.txt")
	exactContent := "HEAD" + strings.Repeat("Z", 1020)
	if err := os.WriteFile(okPath, []byte(exactContent), 0o644); err != nil {
		t.Fatal(err)
	}
	if r, _ := NewReadFileTool(fs).Execute(ctx, mustArgs(t, map[string]string{"path": okPath})); r == nil || !r.Success {
		t.Fatalf("恰好等于上限的读取应成功: %+v", r)
	}
	if r, _ := NewEditFileTool(fs).Execute(ctx, mustArgs(t, map[string]string{
		"path":       okPath,
		"old_string": "HEAD",
		"new_string": "TAIL",
	})); r == nil || !r.Success {
		t.Fatalf("恰好等于上限的编辑应成功: %+v", r)
	}
	if r, _ := NewWriteFileTool(fs).Execute(ctx, mustArgs(t, map[string]string{
		"path":    okPath,
		"content": "NEXT" + strings.Repeat("Y", 1020),
	})); r == nil || !r.Success {
		t.Fatalf("恰好等于上限的覆盖写入应成功: %+v", r)
	}
	if r, _ := NewDeleteFileTool(fs).Execute(ctx, mustArgs(t, map[string]string{
		"path": okPath,
	})); r == nil || !r.Success {
		t.Fatalf("恰好等于上限的删除应成功: %+v", r)
	}
}
