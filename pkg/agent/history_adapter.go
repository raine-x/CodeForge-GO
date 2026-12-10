package agent

import (
	"context"
	"strings"

	"codeforge/config"
	"codeforge/pkg/llm"
)

// MediaAdapter 是跨模型切换时的可选媒体转译回调。
// 当目标模型不支持历史消息中的图片或视频块时调用；返回 (替换块, true) 即采纳，
// 否则退回默认的可读占位文本块。
type MediaAdapter func(ctx context.Context, target config.LLMConfig, block llm.ContentBlock) (llm.ContentBlock, bool)

// AdaptMessagesForModel 将送模视图适配为目标模型/协议可安全接受的消息切片。
//
// 纯函数不变量：
//   - 绝不原地改写输入切片或其 ContentBlock（仅在确需调整时深拷贝）；
//   - 仅处理「历史轮次」中目标模型不支持的媒体块（当前用户提问由 filterMedia 判定，
//     保持「当前轮图片不可送则中止」的既有硬规则）；
//   - 跨模型家族切换时在视图层剥离不兼容的 ThoughtSig，避免非 Gemini 网关 400 拒绝。
func AdaptMessagesForModel(ctx context.Context, msgs []llm.Message, target config.LLMConfig, adapter MediaAdapter) []llm.Message {
	if len(msgs) == 0 {
		return msgs
	}
	lastUser := lastPlainUserIndex(msgs)
	stripSig := shouldStripThoughtSig(target)
	imgDec, _ := mediaVerdict(target, llm.ContentBlock{Type: llm.BlockImage})
	vidDec, _ := mediaVerdict(target, llm.ContentBlock{Type: llm.BlockVideo})
	denyImg := imgDec != mediaSend
	denyVid := vidDec != mediaSend || strings.EqualFold(target.Provider, "anthropic")

	needsCopy := false
	for i, m := range msgs {
		isHistorical := lastUser < 0 || i < lastUser
		for _, b := range m.Content {
			if stripSig && b.Type == llm.BlockToolUse && b.ThoughtSig != "" {
				needsCopy = true
				break
			}
			if isHistorical && denyImg && b.Type == llm.BlockImage {
				needsCopy = true
				break
			}
			if isHistorical && denyVid && b.Type == llm.BlockVideo {
				needsCopy = true
				break
			}
		}
		if needsCopy {
			break
		}
	}
	if !needsCopy {
		return msgs
	}

	out := cloneMessages(msgs)
	for i := range out {
		isHistorical := lastUser < 0 || i < lastUser
		for j := range out[i].Content {
			b := &out[i].Content[j]
			if stripSig && b.Type == llm.BlockToolUse && b.ThoughtSig != "" {
				b.ThoughtSig = ""
			}
			if !isHistorical {
				continue
			}
			if denyImg && b.Type == llm.BlockImage {
				if adapter != nil {
					if repl, ok := adapter(ctx, target, *b); ok {
						*b = repl
						continue
					}
				}
				*b = llm.ContentBlock{
					Type: llm.BlockText,
					Text: "（历史图片附件已省略：当前模型不支持视觉输入）",
				}
			} else if denyVid && b.Type == llm.BlockVideo {
				if adapter != nil {
					if repl, ok := adapter(ctx, target, *b); ok {
						*b = repl
						continue
					}
				}
				*b = llm.ContentBlock{
					Type: llm.BlockText,
					Text: "（历史视频附件已省略：当前模型不支持视频输入）",
				}
			}
		}
	}
	return out
}

// shouldStripThoughtSig 判断目标模型是否不需要 Gemini 专用的 tool_use ThoughtSig。
// 保留空模型名与 gemini 系模型（含未知自定义测试名），仅在明确切换到 Anthropic 或
// 非 Gemini 主流模型家族时剥离，防止第三方兼容网关拒收 extra_content.google 字段。
func shouldStripThoughtSig(target config.LLMConfig) bool {
	if strings.EqualFold(strings.TrimSpace(target.Provider), "anthropic") {
		return true
	}
	m := strings.ToLower(strings.TrimSpace(target.Model))
	if m == "" || strings.Contains(m, "gemini") {
		return false
	}
	for _, prefix := range []string{"claude", "gpt-", "o1", "o3", "o4", "deepseek", "qwen", "glm", "llama", "mistral", "moonshot", "kimi", "minimax"} {
		if strings.Contains(m, prefix) {
			return true
		}
	}
	return false
}
