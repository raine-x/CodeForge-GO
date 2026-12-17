package platform

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestPlatformHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_PLATFORM_HELPER") != "1" {
		return
	}
	time.Sleep(30 * time.Second)
	os.Exit(0)
}

func TestOSNameAndIsTermux(t *testing.T) {
	switch runtime.GOOS {
	case "windows":
		if IsTermux() {
			t.Fatal("Windows 平台 IsTermux 应为 false")
		}
		if got := OSName(); got != "windows" {
			t.Fatalf("Windows 平台 OSName=%q，期望 windows", got)
		}
	case "android":
		if !IsTermux() {
			t.Fatal("Android 平台 IsTermux 应为 true")
		}
		if got := OSName(); got != "termux" {
			t.Fatalf("Android 平台 OSName=%q，期望 termux", got)
		}
	case "linux":
		t.Setenv("PREFIX", "")
		if IsTermux() {
			t.Fatal("PREFIX 为空时 Linux 平台 IsTermux 应为 false")
		}
		if got := OSName(); got != "linux" {
			t.Fatalf("普通 Linux 平台 OSName=%q，期望 linux", got)
		}
		t.Setenv("PREFIX", "/data/data/com.termux/files/usr")
		if !IsTermux() {
			t.Fatal("PREFIX 包含 com.termux 时 IsTermux 应为 true")
		}
		if got := OSName(); got != "termux" {
			t.Fatalf("Termux 环境 OSName=%q，期望 termux", got)
		}
	default:
		if got := OSName(); got != runtime.GOOS {
			t.Fatalf("OSName=%q，期望 %q", got, runtime.GOOS)
		}
	}
}

func TestShellAndNormalizePath(t *testing.T) {
	sh, args := Shell()
	if strings.TrimSpace(sh) == "" || len(args) == 0 {
		t.Fatalf("Shell 返回空结果: sh=%q args=%v", sh, args)
	}

	if runtime.GOOS == "windows" {
		t.Setenv("COMSPEC", `C:\Windows\System32\cmd.exe`)
		gotSh, gotArgs := Shell()
		if gotSh != `C:\Windows\System32\cmd.exe` || len(gotArgs) != 1 || gotArgs[0] != "/c" {
			t.Fatalf("指定 COMSPEC 后 Shell=(%q, %v)", gotSh, gotArgs)
		}
		t.Setenv("COMSPEC", "")
		fallbackSh, fallbackArgs := Shell()
		if fallbackSh != "cmd.exe" || len(fallbackArgs) != 1 || fallbackArgs[0] != "/c" {
			t.Fatalf("COMSPEC 为空时应回退 cmd.exe /c，实际=(%q, %v)", fallbackSh, fallbackArgs)
		}
		if got := NormalizePath("a/b/c.txt"); got != filepath.FromSlash("a/b/c.txt") {
			t.Fatalf("NormalizePath=%q，期望 %q", got, filepath.FromSlash("a/b/c.txt"))
		}
	} else {
		if len(args) != 1 || args[0] != "-c" {
			t.Fatalf("POSIX Shell 参数期望 [-c]，实际 %v", args)
		}
		if got := NormalizePath("a/b/c.txt"); got != "a/b/c.txt" {
			t.Fatalf("POSIX NormalizePath=%q，期望 a/b/c.txt", got)
		}
	}
}

func TestStartGroupedAndCloseGroup(t *testing.T) {
	if ProcessWaitDelay <= 0 {
		t.Fatalf("ProcessWaitDelay 应大于 0，实际 %v", ProcessWaitDelay)
	}
	if ErrNoBrowser == nil {
		t.Fatal("ErrNoBrowser 不应为 nil")
	}

	// nil / 零值 Group 清理必须安全无 panic。
	CloseGroup(nil)
	CloseGroup(&Group{})

	// 1) 执行简单命令并验证输出与幂等清理（StartGrouped 会设置 cmd.Cancel，需配合 CommandContext）。
	sh, args := Shell()
	cmdArgs := append(append([]string(nil), args...), "echo platform_ok")
	cmd := exec.CommandContext(context.Background(), sh, cmdArgs...)
	var out bytes.Buffer
	cmd.Stdout = &out
	grp, err := StartGrouped(cmd)
	if err != nil {
		t.Fatalf("StartGrouped 启动简单命令失败: %v", err)
	}
	if grp == nil {
		t.Fatal("StartGrouped 成功时不应返回 nil Group")
	}
	if err := cmd.Wait(); err != nil {
		CloseGroup(grp)
		t.Fatalf("Wait 失败: %v", err)
	}
	CloseGroup(grp)
	CloseGroup(grp) // 二次关闭应幂等安全
	if !strings.Contains(out.String(), "platform_ok") {
		t.Fatalf("命令输出期望包含 platform_ok，实际 %q", out.String())
	}

	// 2) 不存在的可执行文件应返回错误并清理资源。
	missing := exec.CommandContext(context.Background(), filepath.Join(t.TempDir(), "no-such-binary"))
	if badGrp, err := StartGrouped(missing); err == nil || badGrp != nil {
		CloseGroup(badGrp)
		t.Fatalf("启动不存在的命令应失败，实际 grp=%v err=%v", badGrp, err)
	}

	// 3) 上下文取消后应通过进程组/Job Object 迅速终止子进程。
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("获取测试可执行文件路径失败: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	waitCmd := exec.CommandContext(ctx, exe, "-test.run=^TestPlatformHelperProcess$")
	waitCmd.Env = append(os.Environ(), "GO_WANT_PLATFORM_HELPER=1")
	waitCmd.WaitDelay = ProcessWaitDelay
	waitGrp, err := StartGrouped(waitCmd)
	if err != nil {
		cancel()
		t.Fatalf("StartGrouped 启动测试子进程失败: %v", err)
	}
	defer CloseGroup(waitGrp)

	cancel()
	done := make(chan error, 1)
	go func() {
		done <- waitCmd.Wait()
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("上下文取消后测试子进程不应正常退出")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("上下文取消后子进程未能及时终止")
	}
}
