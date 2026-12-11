package agent

import (
	"context"
	"strings"
	"time"

	"codeforge/pkg/llm"
	"codeforge/pkg/logx"
)

const (
	autoTitleSystemPrompt = "你是会话标题生成器。根据用户的首条消息，生成一个简短、准确、自然的中文会话标题（2到12个字）。只输出标题本身，不要引号、书名号、句号、前缀或任何解释。"
	autoTitleTimeout      = 15 * time.Second
	autoTitleMaxInputRune = 500
	autoTitleMaxRunes     = 24
)

// SetAutoTitle 控制是否在首次用户请求完成后静默请求模型生成会话标题。
func (a *Agent) SetAutoTitle(on bool) { a.autoTitle.Store(on) }

// AutoTitleEnabled 返回是否启用了首次请求静默自动命名。
func (a *Agent) AutoTitleEnabled() bool { return a.autoTitle.Load() }

// SetTitleUpdatedCallback 注册会话标题被内核静默更新后的通知回调（通常由 WS 层用于广播会话列表）。
func (a *Agent) SetTitleUpdatedCallback(fn func(sessionID, title string)) {
	a.rtMu.Lock()
	a.onTitleUpdated = fn
	a.rtMu.Unlock()
}

func (a *Agent) titleUpdatedCallback() func(sessionID, title string) {
	a.rtMu.RLock()
	defer a.rtMu.RUnlock()
	return a.onTitleUpdated
}

// shouldAutoTitle 判断本轮是否为「无自定义标题会话的首次用户请求」。
// 必须在首条用户消息写入 sess.Messages 之前调用。
func (a *Agent) shouldAutoTitle(sess *Session, input string) (bool, string) {
	if !a.autoTitle.Load() || sess == nil {
		return false, ""
	}
	trimmed := strings.TrimSpace(input)
	if trimmed == "" {
		return false, ""
	}
	sess.mu.RLock()
	msgCount := len(sess.Messages)
	curTitle := strings.TrimSpace(sess.Title)
	sess.mu.RUnlock()
	if msgCount != 0 {
		return false, ""
	}
	if curTitle != "" && curTitle != "新会话" {
		return false, ""
	}
	return true, truncateRunes(trimmed, autoTitleMaxRunes)
}

// triggerSilentAutoTitle 在后台静默请求模型生成会话标题并落库。
//
// 约束：
//   - 完全静默：不向对话流发送任何事件，不写入 sess.Messages，不阻塞主循环收尾；
//   - 尊重用户手工改名：仅当当前标题仍为默认/回退标题时才覆写（RenameIfDefault）；
//   - 失败静默降级：上游超时或报错仅记调试日志，保留首句截断标题。
func (a *Agent) triggerSilentAutoTitle(sessionID, fallbackTitle, firstInput string, provider llm.Provider) {
	if provider == nil {
		return
	}
	snippet := truncateRunes(strings.TrimSpace(firstInput), autoTitleMaxInputRune)
	if snippet == "" {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), autoTitleTimeout)
		defer cancel()

		title, err := requestSilentTitle(ctx, provider, snippet)
		if err != nil {
			logx.Debugf("会话=%s 静默生成标题失败（保留默认标题）：%v", sessionID, err)
			return
		}
		if title == "" {
			return
		}
		changed, err := a.history.RenameIfDefault(sessionID, fallbackTitle, title)
		if err != nil {
			logx.Debugf("会话=%s 写入静默生成标题失败：%v", sessionID, err)
			return
		}
		if !changed {
			return
		}
		logx.Debugf("会话=%s 已静默更新标题为：%s", sessionID, title)
		if cb := a.titleUpdatedCallback(); cb != nil {
			cb(sessionID, title)
		}
	}()
}

func requestSilentTitle(ctx context.Context, provider llm.Provider, userInput string) (string, error) {
	req := llm.Request{
		System:      autoTitleSystemPrompt,
		Messages:    []llm.Message{llm.TextMessage(llm.RoleUser, userInput)},
		MaxTokens:   256,
		Temperature: 0.3,
	}
	ch, err := provider.Stream(ctx, req)
	if err != nil {
		return "", err
	}
	var sb strings.Builder
	for ev := range ch {
		switch ev.Type {
		case llm.EventTextDelta:
			sb.WriteString(ev.Text)
		case llm.EventError:
			if ev.Error != "" {
				return "", &silentTitleError{msg: ev.Error}
			}
		}
	}
	return sanitizeGeneratedTitle(sb.String()), nil
}

type silentTitleError struct{ msg string }

func (e *silentTitleError) Error() string { return e.msg }

// sanitizeGeneratedTitle 清洗模型返回的标题文本：取首个有效行、去前缀/引号/末尾标点并限长。
func sanitizeGeneratedTitle(raw string) string {
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	line := ""
	for _, part := range strings.Split(raw, "\n") {
		if s := strings.TrimSpace(part); s != "" {
			line = s
			break
		}
	}
	if line == "" {
		return ""
	}
	for _, prefix := range []string{"会话标题：", "会话标题:", "对话标题：", "对话标题:", "标题：", "标题:", "Title:", "title:"} {
		if strings.HasPrefix(line, prefix) {
			line = strings.TrimSpace(strings.TrimPrefix(line, prefix))
			break
		}
	}
	for {
		prev := line
		line = strings.TrimRight(line, " \t。！？，；：.!?,;:")
		line = strings.Trim(line, " \t\"'`“”‘’「」『』《》【】")
		line = strings.TrimSpace(line)
		if line == prev {
			break
		}
	}
	if line == "" {
		return ""
	}
	return truncateRunes(line, autoTitleMaxRunes)
}
