// todos.go 是 Agent 侧任务清单的读写与提示词注入。
//
// 数据流：todo_write（tools/builtin/todo.go）→ SaveTodos 落库 → runLoop 每步
// 经 TodoSection 注入 System Prompt（清单随会话持久化，摘要压缩后仍在）；
// 前端实时更新走 WS 层注入的 tools.TodoSink。
package agent

import (
	"fmt"
	"strings"

	"codeforge/pkg/plugins"
	"codeforge/pkg/store"
)

// SaveTodos 整体替换会话任务清单并返回错误（tools.TodoStore 接口实现）。
func (a *Agent) SaveTodos(sessionID string, todos []store.TodoRow) error {
	return a.history.ReplaceTodos(sessionID, todos)
}

// Todos 返回会话的任务清单（无清单返回空数组）。
func (a *Agent) Todos(sessionID string) []store.TodoRow {
	return a.history.Todos(sessionID)
}

var todoStatusIcon = map[string]string{
	"pending":     "○",
	"in_progress": "◐",
	"completed":   "✓",
	"cancelled":   "✕",
}

// TodoSection 生成 System Prompt 里的任务清单段；无清单（或会话不可取）返回空串。
// 格式稳定：每行 "状态图标 内容"，按 sort 排；模型据此知道当前所有待办与进度。
func (a *Agent) TodoSection(sessionID string) string {
	todos := a.history.Todos(sessionID)
	if len(todos) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("## 当前任务清单\n")
	b.WriteString("以下是本会话尚未完成 / 正在进行的任务（完成一项就更新状态）：\n")
	for _, t := range todos {
		icon := todoStatusIcon[t.Status]
		if icon == "" {
			icon = "○"
		}
		fmt.Fprintf(&b, "- %s %s\n", icon, t.Content)
	}
	return strings.TrimSuffix(b.String(), "\n")
}

// systemPromptPartsFor 生成拆分为「静态缓存前缀 + 动态状态段」的系统提示。
// 静态段包含基础提示、用户记忆、项目说明、常驻内置插件与技能索引；
// 动态段包含当轮命中的技能正文、任务清单、目标模式账本、会话态插件与断点继续提示。
func (a *Agent) systemPromptPartsFor(sess *Session) PromptBundle {
	lastInput := ""
	if sess != nil {
		lastInput = sess.LastUserInput()
	}
	if p := a.promptOverride; p != "" {
		return PromptBundle{Static: p}
	}

	workDir := a.workDirFor(sess)
	staticBase := LoadSystemPrompt(a.cfg.SystemPromptFile, workDir)
	var staticExtras []string
	if sec := MemorySection(a.loadMemoriesIn(workDir)); sec != "" {
		staticExtras = append(staticExtras, sec)
	}
	if sec := a.projectMemorySectionIn(workDir); sec != "" {
		staticExtras = append(staticExtras, sec)
	}
	pReg := a.pluginRegistrySnapshot()
	var pluginDynamic []string
	if pReg != nil {
		tc := &plugins.TurnContext{UserInput: lastInput}
		if sess != nil {
			tc.SessionID = sess.ID
			tc.Goal = sess.Goal()
		}
		stP, dyP := pReg.ComposePrompts(tc)
		staticExtras = append(staticExtras, stP...)
		pluginDynamic = dyP
	} else if sec := a.builtinPluginSection(); sec != "" {
		staticExtras = append(staticExtras, sec)
	}
	if idx := a.skillIndexOnlyIn(workDir); idx != "" {
		staticExtras = append(staticExtras, idx)
	}
	staticPrompt := staticBase
	if len(staticExtras) > 0 {
		staticPrompt += "\n\n" + strings.Join(staticExtras, "\n")
	}

	var dynamicExtras []string
	if matched := a.skillMatchedSectionsIn(workDir, lastInput); len(matched) > 0 {
		dynamicExtras = append(dynamicExtras, matched...)
	}
	if len(pluginDynamic) > 0 {
		dynamicExtras = append(dynamicExtras, pluginDynamic...)
	}
	if sess != nil {
		if sec := a.TodoSection(sess.ID); sec != "" {
			dynamicExtras = append(dynamicExtras, sec)
		}
		if pReg == nil {
			a.updateEngagements(sess, lastInput)
			if sec := a.goalPluginSection(lastInput, sess); sec != "" {
				dynamicExtras = append(dynamicExtras, sec)
			}
			if sec := a.engagedPluginSection(BuiltinVulnerabilityResearch, lastInput, sess); sec != "" {
				dynamicExtras = append(dynamicExtras, sec)
			}
			if sec := a.engagedPluginSection(BuiltinReverseAnalysis, lastInput, sess); sec != "" {
				dynamicExtras = append(dynamicExtras, sec)
			}
		}
		if hint := sess.ContinueHint(); hint != "" {
			dynamicExtras = append(dynamicExtras, hint)
		}
	}
	return PromptBundle{
		Static:  staticPrompt,
		Dynamic: strings.Join(dynamicExtras, "\n"),
	}
}

// systemPromptFor 生成会话维度的完整 System Prompt（保持既有口径供估算与单测使用）。
func (a *Agent) systemPromptFor(sess *Session) string {
	return a.systemPromptPartsFor(sess).Combined()
}
