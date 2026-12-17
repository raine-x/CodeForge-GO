package agent

import (
	"fmt"
	"path/filepath"
	"sync"
	"testing"

	"codeforge/pkg/llm"
	"codeforge/pkg/store"
)

func openTestHistory(t *testing.T) *History {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "data.db"))
	if err != nil {
		t.Fatal(err)
	}
	// Windows 上 TempDir 清理要求先关库句柄，避免占用报错。
	t.Cleanup(func() { _ = st.Close() })
	return NewHistory(st)
}

func TestHistoryCacheDefaultAndLRUEvictionWithReload(t *testing.T) {
	h := openTestHistory(t)
	if h.MaxCachedSessions() != defaultMaxCachedSessions || defaultMaxCachedSessions != 128 {
		t.Fatalf("默认缓存上限应为 128，实际 MaxCachedSessions=%d const=%d",
			h.MaxCachedSessions(), defaultMaxCachedSessions)
	}

	h.SetMaxCachedSessions(3)
	if got := h.MaxCachedSessions(); got != 3 {
		t.Fatalf("SetMaxCachedSessions(3) 未生效，实际 %d", got)
	}

	s1, err := h.Create("/ws1", "会话1")
	if err != nil {
		t.Fatal(err)
	}
	s1.appendMessages(llm.TextMessage(llm.RoleUser, "来自 s1 的内容"))
	s1.SetModelID("model-a")
	if err := h.Save(s1.ID); err != nil {
		t.Fatal(err)
	}

	s2, err := h.Create("/ws2", "会话2")
	if err != nil {
		t.Fatal(err)
	}
	s2.appendMessages(llm.TextMessage(llm.RoleUser, "来自 s2 的内容"))
	if err := h.Save(s2.ID); err != nil {
		t.Fatal(err)
	}

	s3, err := h.Create("/ws3", "会话3")
	if err != nil {
		t.Fatal(err)
	}

	// 访问 s1 使其刷新为最近使用，随后创建 s4 时应逐出最久未使用的 s2。
	if got, ok := h.Get(s1.ID); !ok || got != s1 {
		t.Fatalf("缓存命中应返回原指针")
	}

	s4, err := h.Create("/ws4", "会话4")
	if err != nil {
		t.Fatal(err)
	}

	if h.CachedLen() != 3 {
		t.Fatalf("缓存长度应被限制在 3，实际 %d", h.CachedLen())
	}
	h.mu.RLock()
	_, hasS1 := h.cache[s1.ID]
	_, hasS2 := h.cache[s2.ID]
	_, hasS3 := h.cache[s3.ID]
	_, hasS4 := h.cache[s4.ID]
	h.mu.RUnlock()
	if hasS2 {
		t.Fatalf("最久未访问的 s2 应被逐出")
	}
	if !hasS1 || !hasS3 || !hasS4 {
		t.Fatalf("s1/s3/s4 应留在缓存中: s1=%v s3=%v s4=%v", hasS1, hasS3, hasS4)
	}

	// List 应仍能列出全部 4 条持久化会话。
	if metas := h.List("", false); len(metas) != 4 {
		t.Fatalf("List 应返回全部 4 条会话，实际 %d", len(metas))
	}

	// 重新 Get(s2.ID) 应从 SQLite 无缝恢复内容，并触发逐出最旧的 s3。
	reloaded, ok := h.Get(s2.ID)
	if !ok || reloaded == nil {
		t.Fatalf("被逐出的 s2 应可从 SQLite 无缝重加载")
	}
	if reloaded == s2 {
		t.Fatalf("重加载后应生成新的 *Session 对象")
	}
	_, msgs := reloaded.SnapshotForRender()
	if len(msgs) != 1 || len(msgs[0].Content) == 0 || msgs[0].Content[0].Text != "来自 s2 的内容" {
		t.Fatalf("重加载后的消息不完整: %+v", msgs)
	}
	if h.CachedLen() != 3 {
		t.Fatalf("重加载后缓存仍应保持在上限 3，实际 %d", h.CachedLen())
	}

	// 校验 s1 的模型绑定与消息也在 SQLite 中保持完好，即使之后也被逐出并重加载。
	_, _ = h.Create("/ws5", "会话5")
	_, _ = h.Create("/ws6", "会话6")
	reloadedS1, ok := h.Get(s1.ID)
	if !ok || reloadedS1.ModelIDSnapshot() != "model-a" || reloadedS1.WorkspaceSnapshot() != "/ws1" {
		t.Fatalf("s1 从 SQLite 重加载后字段不符: ok=%v model=%q ws=%q",
			ok, reloadedS1.ModelIDSnapshot(), reloadedS1.WorkspaceSnapshot())
	}
}

func TestHistoryCacheActiveProtection(t *testing.T) {
	h := openTestHistory(t)
	h.SetMaxCachedSessions(2)

	// 1. Pin / Unpin 嵌套引用计数保护。
	sPin, _ := h.Create("", "pin")
	h.Pin(sPin.ID)
	h.Pin(sPin.ID)

	// 2. Goal 开启期间保护；PASS 关闭后可逐出。
	sGoal, _ := h.Create("", "goal")
	sGoal.SetGoal("保持测试全绿", 3, 1)

	// 3. Engaged 插件进行中保护；关闭后可逐出。
	sEng, _ := h.Create("", "engaged")
	sEng.SetEngaged("reverse_analysis", true)

	// 4. ContinueHint 期间保护；清空后可逐出。
	sCont, _ := h.Create("", "continue")
	sCont.SetContinueHint("继续")

	// 5. ActiveChecker 外部钩子保护。
	activeExternal := true
	sExt, _ := h.Create("", "external")
	h.SetActiveChecker(func(id string) bool {
		return activeExternal && id == sExt.ID
	})

	// 再插入若干空闲会话，5 个活跃会话的指针都必须纹丝不动。
	var idleIDs []string
	for i := 0; i < 4; i++ {
		s, err := h.Create("", fmt.Sprintf("idle-%d", i))
		if err != nil {
			t.Fatal(err)
		}
		idleIDs = append(idleIDs, s.ID)
	}

	for name, orig := range map[string]*Session{
		"pin":      sPin,
		"goal":     sGoal,
		"engaged":  sEng,
		"continue": sCont,
		"external": sExt,
	} {
		got, ok := h.Get(orig.ID)
		if !ok || got != orig {
			t.Fatalf("活跃会话 %s 不应被逐出（必须保留同一指针）", name)
		}
	}
	// 空闲会话应已被逐出，只保留 5 个活跃会话（> maxCache=2 时也不误杀活跃会话）。
	h.mu.RLock()
	for _, id := range idleIDs {
		if _, exists := h.cache[id]; exists {
			h.mu.RUnlock()
			t.Fatalf("空闲会话 %s 在活跃会话占满容量后应被逐出", id)
		}
	}
	h.mu.RUnlock()

	// 解锁一次 Pin（引用计数 2 -> 1），仍受保护。
	h.Unpin(sPin.ID)
	if got, ok := h.Get(sPin.ID); !ok || got != sPin {
		t.Fatalf("嵌套 Pin 尚余 1 次计数，不应被逐出")
	}

	// 逐个解除活跃状态，最后触发容量收敛。
	sGoal.RecordVerdict(VerdictPass, "ok", 2)
	sEng.SetEngaged("reverse_analysis", false)
	sCont.SetContinueHint("")
	activeExternal = false
	h.Unpin(sPin.ID) // 归零并触发 evictLocked

	if h.CachedLen() != 2 {
		t.Fatalf("全部解除活跃状态后缓存应收敛至上限 2，实际 %d", h.CachedLen())
	}
}

func TestHistoryCacheConcurrentEvictionAndPins(t *testing.T) {
	h := openTestHistory(t)
	h.SetMaxCachedSessions(4)

	pinnedSess, err := h.Create("", "常驻")
	if err != nil {
		t.Fatal(err)
	}
	h.Pin(pinnedSess.ID)
	defer h.Unpin(pinnedSess.ID)

	const workers = 6
	const iters = 15
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			// 先建一个已有固定 ID 的会话并提前 Pin，再做高频淘汰并发。
			pre, err := h.Create("", fmt.Sprintf("pre-%d", worker))
			if err != nil {
				t.Errorf("Create 失败: %v", err)
				return
			}
			h.Pin(pre.ID)
			gotPre, ok := h.Get(pre.ID)
			if !ok {
				t.Errorf("Get(pre) 失败")
				h.Unpin(pre.ID)
				return
			}
			gotPre.appendMessages(llm.TextMessage(llm.RoleUser, "pinned"))
			if err := h.Save(pre.ID); err != nil {
				t.Errorf("已 Pin 会话 Save 失败: %v", err)
			}
			h.Unpin(pre.ID)

			for i := 0; i < iters; i++ {
				s, err := h.Create("", fmt.Sprintf("w%d-%d", worker, i))
				if err != nil {
					t.Errorf("Create 失败: %v", err)
					return
				}
				// 对已知 ID 先 Pin 后 Get，确保 Get 返回的对象稳定驻留至 Unpin。
				h.Pin(s.ID)
				loaded, ok := h.Get(s.ID)
				if !ok {
					t.Errorf("Pin 后 Get 失败: %s", s.ID)
					h.Unpin(s.ID)
					return
				}
				loaded.appendMessages(llm.TextMessage(llm.RoleUser, "hi"))
				if err := h.Save(s.ID); err != nil {
					t.Errorf("已 Pin 会话 Save 失败: %v", err)
				}
				if got, ok := h.Get(pinnedSess.ID); !ok || got != pinnedSess {
					t.Errorf("已 Pin 会话并发期间被逐出或更换指针")
				}
				h.Unpin(s.ID)
				_, _ = h.Get(s.ID)
			}
		}(w)
	}
	wg.Wait()

	if h.CachedLen() > 4 {
		t.Fatalf("并发完成后缓存长度超过上限 4: %d", h.CachedLen())
	}
	if got, ok := h.Get(pinnedSess.ID); !ok || got != pinnedSess {
		t.Fatalf("并发完成后已 Pin 会话应仍在缓存中且保持原指针")
	}
}
