package agent

import (
	"context"
	"fmt"
	"sync"

	"codeforge/pkg/llm"
	"codeforge/pkg/tools"
)

// maxReadOnlyBatchWorkers 是同一轮只读工具并发批的最大并发度。
const maxReadOnlyBatchWorkers = 8

// executeToolBatch 执行一轮助手回复中的所有工具调用：
//   - 按原始顺序将连续的 SideEffectNone（只读）调用划为并发批（最多 maxReadOnlyBatchWorkers 路并行），
//     结果严格按原始调用顺序回填到会话历史；
//   - 遇到任何副作用调用（Write / External / Destructive）时，等待前一批只读完成再串行执行，
//     保证读写因果序不被破坏（例如 [read, read, edit, read] 中前后两段只读各并行、中间写串行）；
//   - 每次调用统一走 Executor.ExecuteRecord，一次完成判定/Diff/审批/执行/审计，消除双重判定。
func (a *Agent) executeToolBatch(
	ctx context.Context,
	sess *Session,
	sessStep int,
	modelID string,
	rawCalls []llm.ToolCall,
	persist bool,
	emit Emitter,
	guard *failureGuard,
) error {
	if len(rawCalls) == 0 {
		return nil
	}

	if guard != nil && len(rawCalls) > 1 {
		*guard = failureGuard{}
	}
	resolved := rawCalls

	var emitMu sync.Mutex
	safeEmit := func(ev Event) {
		if emit == nil {
			return
		}
		emitMu.Lock()
		emit(ev)
		emitMu.Unlock()
	}

	makeToolCtx := func() context.Context {
		toolCtx := tools.WithSession(ctx, tools.SessionScope{
			SessionID: sess.ID,
			Step:      sessStep,
			ModelID:   modelID,
			Workspace: a.workDirFor(sess),
		})
		if persist {
			toolCtx = tools.WithCheckpointSink(toolCtx, func(ev tools.CheckpointEvent) {
				a.recordCheckpoint(sess.ID, sessStep, ev)
			})
		}
		return toolCtx
	}

	runOne := func(tc llm.ToolCall) *tools.ToolResult {
		rec, _ := a.executor.ExecuteRecord(makeToolCtx(), tc.ID, tc.Name, tc.Input, func(r *tools.ExecutionRecord) {
			var stats *DiffStats
			if r.DiffStats != nil {
				stats = &DiffStats{Added: r.DiffStats.Added, Removed: r.DiffStats.Removed}
			}
			safeEmit(Event{
				Type:       EventToolCall,
				ModelID:    modelID,
				ToolCallID: tc.ID,
				ToolName:   tc.Name,
				ToolInput:  r.Args,
				Decision:   string(r.Decision),
				Reason:     r.Reason,
				DiffStats:  stats,
				Diff:       r.Diff,
			})
		})
		var res *tools.ToolResult
		if rec != nil {
			res = rec.Result
		}
		if res == nil {
			res = tools.Err("工具无返回")
		}
		safeEmit(Event{
			Type:       EventToolResult,
			ModelID:    modelID,
			ToolCallID: tc.ID,
			ToolName:   tc.Name,
			Result:     res,
		})
		if guard != nil && len(resolved) == 1 {
			guard.observe(tc, res)
		}
		return res
	}

	i := 0
	// 即使用户中止，也要为尚未执行的调用补全结果。
	defer func() {
		for _, call := range resolved[i:] {
			sess.appendMessages(llm.ToolResultMessage(call.ID, "未执行，批次已中止", true))
		}
	}()
	for i < len(resolved) {
		if err := ctx.Err(); err != nil {
			return err
		}
		// 连续只读段：并行执行，按原始下标有序归并历史。
		if a.executor.EffectiveSideEffect(resolved[i].Name, resolved[i].Input) == tools.SideEffectNone {
			j := i + 1
			for j < len(resolved) && a.executor.EffectiveSideEffect(resolved[j].Name, resolved[j].Input) == tools.SideEffectNone {
				j++
			}
			chunk := resolved[i:j]
			if len(chunk) == 1 {
				res := runOne(chunk[0])
				sess.appendMessages(llm.ToolResultMessage(chunk[0].ID, renderToolResult(res), !res.Success))
			} else {
				results := make([]*tools.ToolResult, len(chunk))
				sem := make(chan struct{}, maxReadOnlyBatchWorkers)
				var wg sync.WaitGroup
				for k, tc := range chunk {
					wg.Add(1)
					sem <- struct{}{}
					go func(idx int, call llm.ToolCall) {
						defer wg.Done()
						defer func() { <-sem }()
						results[idx] = runOne(call)
					}(k, tc)
				}
				wg.Wait()
				for k, tc := range chunk {
					res := results[k]
					if res == nil {
						res = tools.Err("工具无返回")
					}
					sess.appendMessages(llm.ToolResultMessage(tc.ID, renderToolResult(res), !res.Success))
				}
			}
			i = j
			if err := ctx.Err(); err != nil {
				return err
			}
			continue
		}

		// 副作用调用：严格串行执行。
		tc := resolved[i]
		if persist {
			if err := a.history.savePending(sess.ID, resolved[i:]); err != nil {
				return fmt.Errorf("保存副作用操作前的恢复点: %w", err)
			}
		}
		res := runOne(tc)
		sess.appendMessages(llm.ToolResultMessage(tc.ID, renderToolResult(res), !res.Success))
		i++
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	return nil
}
