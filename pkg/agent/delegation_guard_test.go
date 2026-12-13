package agent

import (
	"context"
	"testing"

	"codeforge/config"
	"codeforge/pkg/llm"
	"codeforge/pkg/tools"
)

func TestDelegatedModelAndSummary(t *testing.T) {
	for _, id := range []string{"", "bound", "override"} {
		t.Run("model-"+id, func(t *testing.T) {
			provider := func(reply string) llm.Provider {
				return maxStepsProvider(func(context.Context, llm.Request) (<-chan llm.StreamEvent, error) {
					return streamOf(llm.StreamEvent{Type: llm.EventReasoningDelta, Text: "draft"}, llm.StreamEvent{Type: llm.EventTextDelta, Text: reply}, stopped()), nil
				})
			}
			a := newEmitTestAgentWithCfg(t, provider("default"), config.LLMConfig{Model: "default"})
			pool := llm.NewModelPool(func(id string) (config.LLMConfig, int, int, error) {
				return config.LLMConfig{Model: id}, 64000, 2048, nil
			})
			pool.SetFactory(func(cfg config.LLMConfig) (llm.Provider, error) { return provider(cfg.Model), nil })
			a.SetModelPool(pool)
			ctx := tools.WithSession(context.Background(), tools.SessionScope{ModelID: id})
			if id == "override" {
				ctx = WithModelOverride(ctx, id)
			}
			got := NewSubagentRunner(a).runOne(ctx, tools.SubagentTask{ID: "task", Mode: "explore", Prompt: "test"}, a.SubagentPolicy())
			want := id
			if want == "" {
				want = "default"
			}
			if got.Status != "completed" || got.Summary != want {
				t.Fatalf("want %q, got %+v", want, got)
			}
		})
	}
}
