package llm

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"

	"codeforge/config"
)

func TestModelPoolCachesAndInvalidates(t *testing.T) {
	var builds atomic.Int32
	pool := NewModelPool(func(id string) (config.LLMConfig, int, int, error) {
		switch id {
		case "claude-a":
			return config.LLMConfig{Provider: "anthropic", Model: id, APIKey: "k1", MaxTokens: 4096}, 200000, 8192, nil
		case "gpt-b":
			return config.LLMConfig{Provider: "openai", Model: id, APIKey: "k2", MaxTokens: 4096}, 128000, 4096, nil
		default:
			return config.LLMConfig{}, 0, 0, fmt.Errorf("unknown model %s", id)
		}
	})
	pool.SetFactory(func(cfg config.LLMConfig) (Provider, error) {
		builds.Add(1)
		return NewProvider(cfg)
	})

	h1, err := pool.Get("claude-a")
	if err != nil {
		t.Fatalf("Get claude-a: %v", err)
	}
	h2, err := pool.Get("claude-a")
	if err != nil {
		t.Fatalf("Get claude-a again: %v", err)
	}
	if h1 != h2 {
		t.Fatal("命中缓存应返回同一个 ModelHandle 实例")
	}
	if builds.Load() != 1 {
		t.Fatalf("claude-a 应只构建 1 次，实际 %d", builds.Load())
	}

	hb, err := pool.Get("gpt-b")
	if err != nil {
		t.Fatalf("Get gpt-b: %v", err)
	}
	if hb.Provider.Name() != "openai" || h1.Provider.Name() != "anthropic" {
		t.Fatalf("不同模型应持有各自协议的独立 Provider: %s vs %s", h1.Provider.Name(), hb.Provider.Name())
	}

	pool.Invalidate("claude-a")
	h3, err := pool.Get("claude-a")
	if err != nil {
		t.Fatalf("Get claude-a after invalidate: %v", err)
	}
	if h3 == h1 {
		t.Fatal("Invalidate 后应重建 ModelHandle")
	}
	if got := pool.CachedIDs(); len(got) != 2 || got[0] != "claude-a" || got[1] != "gpt-b" {
		t.Fatalf("CachedIDs 异常: %v", got)
	}

	pool.InvalidateAll()
	if len(pool.CachedIDs()) != 0 {
		t.Fatalf("InvalidateAll 后缓存应为空: %v", pool.CachedIDs())
	}
}

func TestModelPoolConcurrentGetAndInvalidate(t *testing.T) {
	pool := NewModelPool(func(id string) (config.LLMConfig, int, int, error) {
		return config.LLMConfig{Provider: "openai", Model: id, APIKey: "k"}, 64000, 4096, nil
	})
	const workers = 16
	const iters = 100
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			id := fmt.Sprintf("m-%d", idx%4)
			for i := 0; i < iters; i++ {
				h, err := pool.Get(id)
				if err != nil || h == nil || h.ID != id {
					t.Errorf("并发 Get(%s) 异常: h=%v err=%v", id, h, err)
					return
				}
				if i%25 == 0 {
					pool.Invalidate(id)
				}
			}
		}(w)
	}
	wg.Wait()
}

func TestAnthropicPromptCacheControl(t *testing.T) {
	p := NewAnthropic(config.LLMConfig{Model: "claude-sonnet", APIKey: "k"})
	req := Request{
		System:        "静态系统提示",
		DynamicSystem: "动态任务清单",
		Tools: []ToolDef{
			{Name: "read_file", Description: "读"},
			{Name: "search_files", Description: "搜"},
		},
		Messages: []Message{
			TextMessage(RoleUser, "第一轮"),
			TextMessage(RoleAssistant, "回复"),
			TextMessage(RoleUser, "第二轮"),
		},
	}
	payload, err := p.buildPayload(req)
	if err != nil {
		t.Fatalf("buildPayload: %v", err)
	}

	sysBlocks, ok := payload["system"].([]map[string]any)
	if !ok || len(sysBlocks) != 2 {
		t.Fatalf("system 应为 2 个分块，实为 %#v", payload["system"])
	}
	if _, has := sysBlocks[0]["cache_control"]; !has {
		t.Fatal("静态 system 块应包含 cache_control")
	}
	if _, has := sysBlocks[1]["cache_control"]; has {
		t.Fatal("动态 system 块不应包含 cache_control")
	}

	toolsList, ok := payload["tools"].([]map[string]any)
	if !ok || len(toolsList) != 2 {
		t.Fatalf("tools 数量异常: %#v", payload["tools"])
	}
	if _, has := toolsList[0]["cache_control"]; has {
		t.Fatal("非末位 tool 不应打 cache_control")
	}
	if _, has := toolsList[1]["cache_control"]; !has {
		t.Fatal("末位 tool 应打 cache_control")
	}

	msgs, ok := payload["messages"].([]map[string]any)
	if !ok || len(msgs) != 3 {
		t.Fatalf("messages 数量异常: %#v", payload["messages"])
	}
	prevBlocks := msgs[1]["content"].([]map[string]any)
	if _, has := prevBlocks[len(prevBlocks)-1]["cache_control"]; !has {
		t.Fatal("倒数第二条消息末块应打 cache_control 形成历史前缀断点")
	}
}

func TestOpenAIStaticAndDynamicSystemOrder(t *testing.T) {
	p := NewOpenAI(config.LLMConfig{Model: "gpt-4o", APIKey: "k"})
	payload := p.buildPayload(Request{
		System:        "STATIC_PREFIX",
		DynamicSystem: "DYNAMIC_TAIL",
		Messages:      []Message{TextMessage(RoleUser, "hi")},
	})
	msgs := payload["messages"].([]oaiMessage)
	if len(msgs) != 2 || msgs[0].Role != "system" {
		t.Fatalf("应合并为单条前置 system 消息，实为 %#v", msgs)
	}
	want := "STATIC_PREFIX\n\nDYNAMIC_TAIL"
	if got, _ := msgs[0].Content.(string); got != want {
		t.Fatalf("system 文本不符: got=%q want=%q", got, want)
	}
}
