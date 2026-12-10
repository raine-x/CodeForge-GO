package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"codeforge/pkg/llm"
	"codeforge/pkg/logx"
)

// 上下文压缩的常量。
const (
	// defaultContextBudget 是「模型窗口未知」时的兜底压缩线（tokens）。
	defaultContextBudget = 120000
	// defaultCompressRatio 是压缩线占模型窗口的比例：占用达到窗口的 80% 即触发压缩。
	//
	// 之所以从 95% 提前到 80%：95% 时压缩前的最后几轮，模型是在「窗口将满」的
	// 残血状态下推理，长任务后段质量明显下降；压缩本身是幂等的，提前触发只多
	// 花一次摘要成本，换来的是整段对话都留有充足的推理余量（对齐 Claude Code
	// 约 80% 的触发线）。README「宁可高估、提前压」的口径也指向同一方向。
	defaultCompressRatio = 0.80
	// minCompressRatio / maxCompressRatio 是配置夹紧区间。
	minCompressRatio = 0.5
	maxCompressRatio = 0.99

	// keepRatioNum / keepRatioDen 决定一次压缩后保留多少原始消息：
	// 保留段的估算上限 = 预算 × 1/2。留一半给摘要本身与后续几轮对话，
	// 避免刚压完立刻又触发。
	keepRatioNum = 1
	keepRatioDen = 2

	// chunkRatioNum / chunkRatioDen 是单次摘要请求可承载的历史占比。
	// 历史可能远超模型窗口，必须分块滚动摘要，否则「为了摘要而超窗」。
	//
	// 占比取 1/4 而不是 1/2，理由与「块小才快」直接相关：
	// 块越大，单次摘要请求越慢，越容易撞上 summaryTimeout 而**超时**——
	// 而超时是最贵的一种失败（要先白等满超时才判定失败），随后还要减半重试。
	// 摘要本来就是滚动累积的（每块都带 prev 作为背景），块小只是多几次请求，
	// 每次都快且稳；块大则常常一次都跑不完。宁可多发几次，也不要整段回退机械压缩。
	chunkRatioNum = 1
	chunkRatioDen = 4

	// minSummaryChunk 是摘要块预算收缩的**绝对下限**（tokens）。
	//
	// 单块失败（多半是摘要超时：块越大越慢）时会把预算减半重试，
	// 但收缩空间按初始预算的比例给（见 summaryChunkFloor）——
	// 只用绝对值的话，预算本来就小的时候减半一次就触底，重试形同虚设
	//（2026-09-21 单测实测踩到）。
	minSummaryChunk = 1000

	// summaryChunkFloorDiv 决定收缩下限相对**初始**块预算的比例（1/8）。
	summaryChunkFloorDiv = 8

	// summaryMaxRunes 是摘要正文的长度上限（字符），提示词里也会告知模型。
	//
	// 这是「压缩后还能记住多少」的硬天花板：切点之前的历史无论多少，
	// 压完都只剩这么多字。原值 6000 对做 APK 逆向这类会话太窄 ——
	// 光是「读过哪些文件、每个文件改了什么」就写不下，用户侧表现为
	// 明明聊过的事，压缩几轮后模型开始重新问一遍。
	summaryMaxRunes = 12000
	// transcriptBlockRunes 是单条消息在摘要输入里的截断上限。
	// 比机械压缩的 400 字宽松得多 —— 摘要要「详细」，得先让模型看到细节。
	transcriptBlockRunes = 4000
	// toolArgsRunes 是工具参数的截断上限（参数通常远小于结果）。
	toolArgsRunes = 800

	// 机械压缩（兜底路径）的参数。
	// compressKeepTail：倒数这么多条之外的旧工具结果才换成占位符；
	// compressKeepRecent：仍超预算时只保留最近这么多条；
	// compressResultRunes：工具结果短于该长度就不必占位；
	// compressTextRunes：三档截断文本块的起始上限。
	compressKeepTail    = 8
	compressKeepRecent  = 6
	compressResultRunes = 400
	compressTextRunes   = 2000

	// summaryTimeout 是单次摘要调用的超时，避免上游卡住整轮对话。
	summaryTimeout = 2 * time.Minute
	// summaryFallbackMaxTokens 是摘要请求的输出上限兜底。
	summaryFallbackMaxTokens = 4096

	// maxOverflowShrinks 是「上游报上下文超窗」后，压得更狠再试的最大次数。
	//
	// 为什么需要它：压缩判定用的是**估算**，而估算器对代码/JSON 会低估
	//（代码约 3–3.5 字符/token，估算按 4 字符/token 计），压缩线又只留 5% 余量。
	// 于是会出现「判定没超、真请求超窗」—— 此时把预算收紧重发通常就过了。
	// 压缩是幂等的，多压一次的代价远小于整轮任务白跑。
	maxOverflowShrinks = 2

	// overflowShrinkRatio 是每次收紧压缩线时乘的系数。
	// 0.7 一次就能腾出 30% 空间，两轮下来足够应付绝大多数低估。
	overflowShrinkRatio = 0.7

	// maxTokenFactor 是估算器校准系数的上限。
	//
	// 防止某次异常用量（上游把缓存 token 也算进 input 之类）把系数顶到离谱的
	// 高度，导致压缩线被压得过低、每轮都在无谓地压缩。
	maxTokenFactor = 2.0

	// uncalibratedTokenFactor 是**尚未校准**时使用的保守系数。
	//
	// 为什么不能直接用 1.0（不放大）：估算口径对代码/JSON 稳定低估约 10%
	//（代码约 3–3.5 字符/token，估算按 4 计），而压缩线只留 5% 余量。
	// 重启后第一次请求若按 1.0 判定，就会出现「判定没超、真请求超窗」——
	// 这正是「每次启动的第一次老是炸上下文」的直接成因（2026-09-21 反馈）。
	//
	// 1.15 覆盖了实测的低估幅度；拿到第一次真实用量后就会被真实比值取代，
	// 所以只影响「重启后第一炮」，不会长期把压缩线压得过低。
	uncalibratedTokenFactor = 1.15
	// summaryOutputCap 是摘要请求输出上限的绝对上限（不沿用模型的大输出上限）。
	//
	// 必须与 summaryMaxRunes 匹配：中文 1 字 ≈ 1 token（见 EstimateTokens 口径），
	// 输出上限低于字数上限时，模型会写到一半被 max_tokens 硬切，
	// 留下一个断在半句的摘要 —— 那比短摘要糟得多（读起来像丢了信息）。
	summaryOutputCap = 16384
	// imageTokens 是单张图片的固定估算值（不再写死 4096，见 EstimateTokens）。
	imageTokens = 4096
	// videoTokensFloor 是视频估算的固定下限，保证「哪怕是空视频也占一点预算」。
	videoTokensFloor = 1024
)

// summarySystemPrompt 是摘要压缩的系统提示词（%d 处填摘要字数上限）。
//
// 要求「详细」是刻意的：机械压缩只丢信息不保留信息，摘要压缩的价值就在于
// 把「做过什么、为什么这么做、还剩什么没做」这类后续必须知道的事实留下来。
const summarySystemPrompt = `你是 CodeForge 的上下文压缩器。你的唯一任务是把一段即将被丢弃的对话历史，
压缩成一份**信息密集、可供后续对话无缝续接**的详细摘要。

必须尽力保留（历史里有就写，没有就略过，不要编造）：
1. 用户的目标、需求与明确约束（逐条列出，不要把不同需求合并成一句）
2. 已做出的决策及理由，包括被否决的方案与否决原因
3. 涉及的文件路径，以及每个文件具体做了什么改动
4. 关键技术细节：函数名、结构体名、接口签名、配置项、命令、依赖版本
5. 遇到的错误 / 报错的关键原文片段，以及最终的解决办法
6. 当前进度：已完成什么、正在进行什么、明确未完成的事项（逐条列出）
7. 重要的数据、常量、阈值、ID、URL
8. 尚未验证的假设与已知风险

写作要求：
- 用 Markdown 分节 + 条目化，信息密度优先，不要开场白与总结性客套
- 标识符（路径、函数名、配置键、命令）必须原样保留，不要翻译、不要改写
- 已经是摘要的历史内容要合并进来，不得丢失其中仍然有效的信息
- 只写事实；不确定的内容标注「（不确定）」，不要写推测性措辞
- 输出长度控制在 %d 字以内

直接输出摘要正文，不要加任何解释或前后缀。`

// EstimateTokens 估算消息序列的 token 数。
//
// 口径刻意保守（宁可高估）：CJK 字符按 1 字符 ≈ 1 token 计，其余按 4 字符 ≈ 1 token。
// 低估的后果是「估算还没到阈值、请求已经超窗被上游拒绝」；而压缩是幂等的，
// 提前压缩只多花一点摘要成本，不会丢对话 —— 所以偏保守是安全的。
//
// 历史教训：旧实现统一按「字符数 / 3」计，对英文尚可，对中文低估约 3 倍，
// 长中文会话会稳定超窗。
func EstimateTokens(msgs []llm.Message) int {
	wide, narrow := 0, 0
	for _, m := range msgs {
		for _, b := range m.Content {
			switch b.Type {
			case llm.BlockImage:
				wide += imageTokens
				continue
			case llm.BlockVideo:
				wide += videoTokens(b)
				continue
			}
			wide, narrow = countRunes(b.Text, wide, narrow)
			wide, narrow = countRunes(b.Content, wide, narrow)
			wide, narrow = countRunes(string(b.Input), wide, narrow)
			wide, narrow = countRunes(b.Name, wide, narrow)
			// 思考签名也会随请求上行（Gemini 一类要求原样回送），是真实占位，
			// 不计入就会低估送模体量、把压缩线算高。
			wide, narrow = countRunes(b.ThoughtSig, wide, narrow)
		}
		// 角色、分隔符等结构开销。
		wide += 4
	}
	// narrow/4 向上取整，避免大量短消息时被逐条抹零。
	return wide + (narrow+3)/4
}

// videoTokens 估算一段视频的 token 数。
//
// 图片可以拍一个常数（4096，各家高分辨率 tile 的量级都差不多），视频不行：
// 它的开销主要由**时长**决定 —— Gemini 公开的口径是 1 FPS 抽帧、每帧
// 66（低分辨率）/258（高分辨率）token，加音频 32 token/秒，合计约
// 100~300 token/秒。我们不知道时长（那要真解码器，见 capability.go），
// 于是退到按**字节**估：H.264 1080p 大约 4~8 Mbps，即 1 秒 ≈ 0.5~1 MiB。
//
// 取 1 token/KiB 相当于 1000 token/秒上下，正好落在 Gemini 高分辨率那一档
// （300）之上留了 3 倍余量。宁可高估：低估的后果是「估算没到阈值、请求已超窗」，
// 而视频又特别容易超窗（20MiB 已经是上传上限了）。
//
// 估不准的代价是压缩线偏高或偏低一档，不是安全问题。
func videoTokens(b llm.ContentBlock) int {
	raw := base64.StdEncoding.DecodedLen(len(b.Data))
	padding := len(b.Data) - len(strings.TrimRight(b.Data, "="))
	if padding > 0 {
		raw -= padding
	}
	if raw < 0 {
		raw = 0
	}
	// 一段视频至少也要占掉一点预算（哪怕是空文件），否则它的存在对
	// 压缩决策完全不可见。
	return raw/1024 + videoTokensFloor
}

// countRunes 按「宽字符（CJK）1 字 1 token、窄字符 4 字 1 token」累计计数。
func requestOverhead(system string, definitions []llm.ToolDef) int {
	var messages []llm.Message
	if system != "" {
		messages = append(messages, llm.TextMessage(llm.RoleSystem, system))
	}
	for _, definition := range definitions {
		data, _ := json.Marshal(definition)
		messages = append(messages, llm.TextMessage(llm.RoleSystem, string(data)))
	}
	return EstimateTokens(messages)
}

func countRunes(s string, wide, narrow int) (int, int) {
	for _, r := range s {
		if isWideRune(r) {
			wide++
		} else {
			narrow++
		}
	}
	return wide, narrow
}

// isWideRune 判断是否为 CJK / 全角类字符（这类字符普遍 1 字约 1 token）。
func isWideRune(r rune) bool {
	switch {
	case r >= 0x2E80 && r <= 0x9FFF: // CJK 部首、假名、汉字统一表意
		return true
	case r >= 0xAC00 && r <= 0xD7AF: // 谚文
		return true
	case r >= 0xF900 && r <= 0xFAFF: // CJK 兼容表意
		return true
	case r >= 0xFE30 && r <= 0xFE4F: // CJK 兼容形式
		return true
	case r >= 0xFF00 && r <= 0xFFEF: // 全角形式
		return true
	case r >= 0x20000 && r <= 0x3FFFF: // 扩展 B~F
		return true
	}
	return false
}

// Microcompact 是零 LLM 调用的 L0 轻压缩：仅把近期窗口（最后 compressKeepTail 条）
// 之外的大工具返回替换为精简占位（若含 tool_result_read 外置 ID 则保留引用行），
// 绝不改写原历史切片。返回 (压缩后视图, 是否实际发生了折叠)。
func Microcompact(msgs []llm.Message) ([]llm.Message, bool) {
	if len(msgs) <= compressKeepTail {
		return msgs, false
	}
	limit := len(msgs) - compressKeepTail
	changed := false
	for i := 0; i < limit; i++ {
		for _, b := range msgs[i].Content {
			if b.Type == llm.BlockToolResult && len([]rune(b.Content)) > compressResultRunes {
				changed = true
				break
			}
		}
		if changed {
			break
		}
	}
	if !changed {
		return msgs, false
	}
	out := cloneMessages(msgs)
	for i := 0; i < limit; i++ {
		for j := range out[i].Content {
			b := &out[i].Content[j]
			if b.Type != llm.BlockToolResult || len([]rune(b.Content)) <= compressResultRunes {
				continue
			}
			// 若原内容包含工具结果外置引用（tr_ 前缀），保留引用提示，让模型仍可无损回取。
			if ref := extractSpillRefLine(b.Content); ref != "" {
				b.Content = "[历史大工具输出已折叠；可按需回读：" + ref + "]"
				continue
			}
			b.Content = fmt.Sprintf("[已折叠的较早工具输出，原长 %d 字符]", len([]rune(b.Content)))
		}
	}
	return out, true
}

func extractSpillRefLine(content string) string {
	for _, line := range strings.Split(content, "\n") {
		if strings.Contains(line, "tr_") || strings.Contains(line, "tool_result_read") {
			t := strings.TrimSpace(line)
			if len([]rune(t)) > 160 {
				t = string([]rune(t)[:160])
			}
			return t
		}
	}
	return ""
}

// Compress 在超出预算时**机械**压缩历史（摘要压缩的兜底路径）。
//
// 分为三档，逐档加码：
//  1. 倒数 compressKeepTail 条之外的旧工具结果 → 占位符（近期原文保留，
//     模型当前这步推理还要用最近几次工具输出）；
//  2. 仍超预算 → 只保留最近 compressKeepRecent 条，并剔除开头悬空的
//     tool_result；
//  3. 仍超预算 → 全部工具结果占位 + 文本块按上限逐级截断。
//
// 三档**必须收敛**：兜底路径存在的全部意义就是让请求一定不超窗，
// 若不收敛，等于把超窗的请求原样交给上游，压缩就白做了。
//
// 重要：本函数是纯函数 —— 返回的切片及其内容块与入参完全隔离，绝不回写。
// 历史版本用 `copy(out, msgs)` 做浅拷贝，而 Content 是值切片（底层数组共享），
// 于是 `&out[i].Content[j]` 的赋值会原地改写 sess.Messages 并随 Save 落库，
// 等于「发一次请求顺手删掉自己的历史」。
func Compress(msgs []llm.Message, budget int) []llm.Message {
	if budget <= 0 || EstimateTokens(msgs) <= budget {
		return msgs
	}

	out := cloneMessages(msgs)
	lastUser := lastPlainUserIndex(out)
	for i := range out {
		if lastUser >= 0 && i >= lastUser {
			break
		}
		for j := range out[i].Content {
			switch out[i].Content[j].Type {
			case llm.BlockImage:
				out[i].Content[j] = llm.ContentBlock{Type: llm.BlockText, Text: "（历史图像已省略）"}
			case llm.BlockVideo:
				out[i].Content[j] = llm.ContentBlock{Type: llm.BlockText, Text: "（历史视频已省略）"}
			}
		}
	}

	for i := 0; i < len(out)-compressKeepTail; i++ {
		placeholderToolResults(&out[i], compressResultRunes)
	}
	if EstimateTokens(out) <= budget {
		return dropLeadingToolResults(out)
	}

	if len(out) > compressKeepRecent {
		start := len(out) - compressKeepRecent
		if lastUser >= 0 && start > lastUser {
			start = lastUser
		}
		out = out[start:]
	}
	out = dropLeadingToolResults(out)

	// 第三档：逐级加码直到进入预算（capRunes 递减，必然收敛）。
	for i := range out {
		placeholderToolResults(&out[i], 0)
	}
	// 截断用户消息前先记下原始长度，最后统一提示。
	// 静默截断是最糟的失败方式：用户以为模型读到了全文，模型却只看到
	// 两端，于是双方各执一词还都以为自己没错。
	var lastUserRunes int
	if lastUser >= 0 && lastUser < len(out) {
		for _, b := range out[lastUser].Content {
			if b.Type == llm.BlockText {
				lastUserRunes += len([]rune(b.Text))
			}
		}
	}
	for capRunes := compressTextRunes; capRunes >= 60 && EstimateTokens(out) > budget; capRunes /= 3 {
		for i := range out {
			truncateTextBlocks(&out[i], capRunes)
		}
	}
	if lastUserRunes > compressTextRunes && lastUser >= 0 && lastUser < len(out) {
		after := 0
		for _, b := range out[lastUser].Content {
			if b.Type == llm.BlockText {
				after += len([]rune(b.Text))
			}
		}
		if after < lastUserRunes {
			logx.Warnf("本轮消息过长（%d 字），已保留首尾约 %d 字后送模型；被省略的是中间部分", lastUserRunes, after)
		}
	}
	return out
}

// placeholderToolResults 把内容超过 min 字的工具结果换成占位符（min=0 表示全部）。
func placeholderToolResults(m *llm.Message, min int) {
	for j := range m.Content {
		b := &m.Content[j]
		if b.Type == llm.BlockToolResult && len([]rune(b.Content)) > min {
			b.Content = "…（历史工具结果已省略以节省上下文）"
		}
	}
}

// truncateTextBlocks 截断过长的文本块（最后手段，会留下截断标记）。
func truncateTextBlocks(m *llm.Message, max int) {
	for j := range m.Content {
		b := &m.Content[j]
		if b.Type == llm.BlockText && len([]rune(b.Text)) > max {
			b.Text = clipRunes(b.Text, max)
		}
	}
}

// cloneMessages 深拷贝消息序列（含每个内容块），使压缩结果与原始历史完全隔离。
func cloneMessages(msgs []llm.Message) []llm.Message {
	out := make([]llm.Message, len(msgs))
	for i, m := range msgs {
		c := make([]llm.ContentBlock, len(m.Content))
		copy(c, m.Content)
		out[i] = llm.Message{Role: m.Role, Content: c}
	}
	return out
}

// dropLeadingToolResults 丢弃开头的 tool_result 消息，保证消息序列合法
// （部分模型 API 拒绝以 tool_result 开头）。
func dropLeadingToolResults(msgs []llm.Message) []llm.Message {
	for len(msgs) > 0 && startsWithToolResult(msgs[0]) {
		msgs = msgs[1:]
	}
	return msgs
}

func startsWithToolResult(m llm.Message) bool {
	for _, b := range m.Content {
		if b.Type == llm.BlockToolResult {
			return true
		}
		if b.Type == llm.BlockText && strings.TrimSpace(b.Text) != "" {
			return false
		}
	}
	return false
}

// isPlainUserText 判断一条消息是否为「用户的纯文本发言」。
//
// 这是唯一安全的压缩切点：
//   - 它前面必然是完整的一轮（助手回复 + 该轮全部工具结果），摘要侧不会以
//     悬空的 tool_use 收尾；
//   - 它自身不含 tool_result，保留侧不会出现「找不到对应 tool_use 的结果」。
//
// 若在 tool_use / tool_result 之间切开，Anthropic 会直接拒绝这批消息。
func isPlainUserText(m llm.Message) bool {
	if m.Role != llm.RoleUser {
		return false
	}
	hasContent := false
	for _, b := range m.Content {
		switch b.Type {
		case llm.BlockToolResult, llm.BlockToolUse:
			return false
		case llm.BlockImage:
			hasContent = true
		case llm.BlockVideo:
			// 视频同样算「这一轮真的有内容」：只有视频没有文字的用户发言
			// 依然是合法提问（「这个视频讲了什么」），不该被当成空回合丢掉。
			hasContent = true
		case llm.BlockText:
			if strings.TrimSpace(b.Text) != "" {
				hasContent = true
			}
		}
	}
	return hasContent
}

// lastPlainUserIndex 返回最后一条「用户纯文本发言」的下标，无则 -1。
//
// 注意：它把「运行中转向」注入的指令也算作发言 —— 这是压缩切点想要的
// （插话本身是合法的切点）。要定位「真正的提问」请用 isUserQuestion 那组。
func lastPlainUserIndex(msgs []llm.Message) int {
	for i := len(msgs) - 1; i >= 0; i-- {
		if isPlainUserText(msgs[i]) {
			return i
		}
	}
	return -1
}

// isUserQuestion 判断一条消息是否为「用户真正提出的问题」。
//
// 与 isPlainUserText 的唯一区别是排除「运行中转向」注入的指令：插话是运行
// 途中追加的要求，不是这一轮的提问。按它定位会把「重新生成 / 编辑重发」
// 落到一句插话上，也会让界面把插话渲染成普通提问。
func isUserQuestion(m llm.Message) bool {
	return isPlainUserText(m) && m.Origin != OriginSteer
}

// lastUserQuestionIndex 返回最后一条「真正的用户提问」的下标，无则 -1。
func lastUserQuestionIndex(msgs []llm.Message) int {
	for i := len(msgs) - 1; i >= 0; i-- {
		if isUserQuestion(msgs[i]) {
			return i
		}
	}
	return -1
}

// chooseSplit 挑选「摘要 / 保留」的分界下标：摘要 msgs[:from]，保留 msgs[from:]。
//
// 选择顺序：
//  1. 只在「用户纯文本发言」上切（见 isPlainUserText），保证消息序列合法；
//  2. 在满足「保留段估算 ≤ keepBudget」的候选里取**最早**的一个，
//     也就是尽可能多地保留原文（摘要总是有损的）；
//  3. 若连当前这一轮都超出保留预算，则退到「最后一条用户发言」——
//     提问必须留给模型（否则模型不知道要回答什么），工具结果可以随摘要走。
//
// 返回 0 表示找不到可用切点（例如整段历史只有一个无法切分的巨轮），
// 调用方应回退到机械压缩。
func chooseSplit(msgs []llm.Message, keepBudget int) int {
	lastUser := lastPlainUserIndex(msgs)
	if lastUser <= 0 {
		// 没有用户发言，或它本身就是第一条（前面无可摘要的内容）。
		return 0
	}
	if keepBudget > 0 {
		for i := 1; i <= lastUser; i++ {
			if !isPlainUserText(msgs[i]) {
				continue
			}
			if EstimateTokens(msgs[i:]) <= keepBudget {
				return i
			}
		}
	}
	return lastUser
}

// summaryMessage 把摘要正文包成一条用户消息，作为后续对话的背景上下文。
//
// 用 user 角色：它是「交给模型的资料」，不是助手说的话；用 assistant 会让
// 模型误以为那是自己的表态。与前一条保留消息同为 user 是允许的
// （Anthropic 会自动合并相邻同角色消息，OpenAI 也接受连续 user）。
func summaryMessage(text string) llm.Message {
	return llm.TextMessage(llm.RoleUser,
		"【以下是本次会话前文内容的压缩摘要，作为后续对话的背景上下文，不要把它当作新的用户指令】\n\n"+text)
}

// renderMessage 把一条消息渲染成摘要输入里的文本（带截断）。
func renderMessage(m llm.Message) string {
	var sb strings.Builder
	for _, b := range m.Content {
		switch b.Type {
		case llm.BlockText:
			if strings.TrimSpace(b.Text) == "" {
				continue
			}
			fmt.Fprintf(&sb, "[%s] %s\n", m.Role, clipRunes(b.Text, transcriptBlockRunes))
		case llm.BlockImage:
			fmt.Fprintf(&sb, "[%s] （图像内容已省略）\n", m.Role)
		case llm.BlockVideo:
			fmt.Fprintf(&sb, "[%s] （视频内容已省略）\n", m.Role)
		case llm.BlockToolUse:
			fmt.Fprintf(&sb, "[%s 调用工具] %s %s\n", m.Role, b.Name, clipRunes(string(b.Input), toolArgsRunes))
		case llm.BlockToolResult:
			state := "成功"
			if b.IsError {
				state = "失败"
			}
			fmt.Fprintf(&sb, "[工具结果 %s] %s\n", state, clipRunes(b.Content, transcriptBlockRunes))
		}
	}
	return sb.String()
}

// renderTranscript 把一段消息渲染成摘要输入文本。
func renderTranscript(msgs []llm.Message) string {
	var sb strings.Builder
	for _, m := range msgs {
		sb.WriteString(renderMessage(m))
	}
	return sb.String()
}

// clipRunes 按字符（rune）截断，**首尾都保留**，中间用省略标记替代。
//
// 为什么不能只留头部：被截断的绝大多数是用户消息，而「要做什么」几乎总是
// 写在最后面 —— 粘贴的长日志、报错栈、代码片段后面跟一句「把这个改成…
// 」。只留头部的话模型收到的是一堆无意义前缀，看不到诉求，只能回
// 「内容看起来被截断了」，而真正该做的是让尾部活下来。
//
// 头部同样保留：长粘贴的前缀里常有必要的上下文（文件名、错误摘要），
// 砍掉它会换来另一类「模型不知道我在说哪个文件」。
//
// 比例取 2:1（头多尾少）：头部通常是结构/上下文，尾部是诉求，两者都重要，
// 但前缀冗余度高于诉求的冗余度。
func clipRunes(s string, max int) string {
	if max <= 0 {
		return s
	}
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	head := max * 2 / 3
	tail := max - head
	// 标记里必须保留「已截断」三个字：项目记忆区等处靠它告诉模型
	// 「这里只是片段，全文在那个文件里，自己去读」（见
	// TestProjectMemorySectionCapsAndDedupes）。措辞不能随便改。
	// 标记本身也要算进预算，否则极端档位下结果反而比 max 还长。
	marker := fmt.Sprintf("\n…（已截断，中间省略 %d 字）…\n", len(r)-max)
	return string(r[:head]) + marker + string(r[len(r)-tail:])
}

// MarshalMessages 便于调试：将消息序列化为可读 JSON。
func MarshalMessages(msgs []llm.Message) string {
	data, err := json.MarshalIndent(msgs, "", "  ")
	if err != nil {
		return ""
	}
	return string(data)
}

// ---------- 摘要式压缩（需要调用模型，故为 Agent 的方法）----------

// summarizeChunk 调用当前模型，把 transcript 并入既有摘要 prev，产出新摘要。
//
// 与主循环的区别：不带工具（模型不能调用工具）、temperature=0（求稳定）、
// 独立超时。因此这个调用不会递归触发压缩。
func (a *Agent) summarizeChunk(ctx context.Context, prev, transcript string) (string, error) {
	// 适配器取一次快照：判空与调用必须落在同一个值上（设置页随时可能热替换，
	// 分两次读会「判空通过、调用时已换成 nil」）。
	provider := a.providerSnapshot()
	if provider == nil {
		return "", fmt.Errorf("LLM 适配器未就绪")
	}

	var sb strings.Builder
	if s := strings.TrimSpace(prev); s != "" {
		sb.WriteString("【已有的会话摘要（请在此基础上合并与补充，不得丢失其中仍然有效的信息）】\n")
		sb.WriteString(clipRunes(s, summaryMaxRunes))
		sb.WriteString("\n\n")
	}
	sb.WriteString("【需要并入摘要的新增历史片段】\n")
	sb.WriteString(transcript)

	cctx, cancel := context.WithTimeout(ctx, summaryTimeout)
	defer cancel()

	// 提示词里的字数上限取「存储上限」与「本次实际能写出的字数」的较小者。
	//
	// 为什么要取小：中文 1 字 ≈ 1 token，两者口径一致。若按 summaryMaxRunes
	// 告知 12000 字，而模型输出上限（ctx_out）只有 4096，模型会写到一半被
	// max_tokens 硬切，留下断在半句的摘要 —— 读起来就像「信息丢了」，
	// 比老老实实写短更糟。
	maxOut := a.summaryMaxTokens()

	stream, err := provider.Stream(cctx, llm.Request{
		System:      fmt.Sprintf(summarySystemPrompt, summaryPromptRuneLimit(maxOut)),
		Messages:    []llm.Message{llm.TextMessage(llm.RoleUser, sb.String())},
		MaxTokens:   maxOut,
		Temperature: 0,
	})
	if err != nil {
		return "", fmt.Errorf("摘要请求失败：%w", err)
	}

	var out strings.Builder
	var errMsg string
	for ev := range stream {
		switch ev.Type {
		case llm.EventTextDelta:
			out.WriteString(ev.Text)
		case llm.EventError:
			errMsg = ev.Error
		}
		if cctx.Err() != nil {
			break
		}
	}
	if summary := strings.TrimSpace(out.String()); summary != "" {
		// 上游报错但同时吐出了可用摘要：优先用摘要（比丢历史划算）。
		return clipRunes(summary, summaryMaxRunes), nil
	}
	if errMsg != "" {
		return "", fmt.Errorf("摘要生成失败：%s", errMsg)
	}
	if err := cctx.Err(); err != nil {
		return "", fmt.Errorf("摘要超时或中断：%w", err)
	}
	return "", fmt.Errorf("摘要返回为空")
}

// ErrCompressBusy / ErrCompressNothing 是「用户点早了」两类可预期结果，
// 与真正的失败（摘要调用出错）分开，好让界面上说明原因而不是报故障。
var (
	ErrCompressBusy    = errors.New("该会话的任务正在运行，请先打断再压缩")
	ErrCompressNothing = errors.New("没有可压缩的较早历史：最近几轮需要保留原文，继续对话一段之后再压缩")
)

// CompressNow 主动把较早的历史并入摘要（上下文面板上的「立即压缩上下文」）。
//
// 与自动压缩走同一条摘要路径、同一个保留段预算，区别只有触发时机：
// 用户明知后面用不到这些原文时，不必等到撞线才被动压缩。
// Before/After 与自动口径一致地含请求开销（系统提示词 + 工具定义），
// 因为界面上的占比就是按整个请求算的。
func (a *Agent) CompressNow(ctx context.Context, sessionID string) (CompressInfo, error) {
	sess, ok := a.history.Get(sessionID)
	if !ok {
		return CompressInfo{}, fmt.Errorf("会话不存在或已被删除")
	}
	if a.IsRunning(sessionID) {
		return CompressInfo{}, ErrCompressBusy
	}
	// 与主循环同一套开销口径：只读会话（如摘要用的轻量 Agent）没有注册表。
	var definitions []llm.ToolDef
	if a.registry != nil {
		definitions = a.registry.DefinitionsFor(a.exposureFn())
	}
	overhead := requestOverhead(a.systemPromptFor(sess), definitions)
	budget := a.compressBudget() - overhead
	if budget <= 0 {
		return CompressInfo{}, fmt.Errorf("系统提示词和工具定义已占满上下文预算，请减少提示词或工具数量")
	}

	sess.normalizeCompression()
	before := EstimateTokens(a.requestView(sess))
	split := chooseSplit(sess.Messages, budget*keepRatioNum/keepRatioDen)
	if split <= sess.compressedUpTo {
		return CompressInfo{}, ErrCompressNothing
	}

	prev := sess.summaryText
	added := split - sess.compressedUpTo
	summary, err := a.summarizeRange(ctx, prev, sess.Messages, sess.compressedUpTo, split)
	if err != nil {
		return CompressInfo{}, err
	}
	if strings.TrimSpace(summary) == "" {
		return CompressInfo{}, fmt.Errorf("摘要返回为空，未改动会话历史")
	}

	sess.summaryText = summary
	sess.compressedUpTo = split
	// 原文已被挤出送模视图，「这个会话读过它」不再成立（与自动压缩同一口径）。
	a.forgetReads(sess.ID)
	if err := a.history.Save(sess.ID); err != nil {
		logx.Errorf("会话=%s 主动压缩后落库失败：%v", sess.ID, err)
	}

	after := EstimateTokens(a.requestView(sess))
	logx.Debugf("会话=%s 主动压缩 阈值=%d 累计 %d 条（本次新增 %d）%d → %d tokens",
		sess.ID, a.compressBudget(), split, added, before, after)
	return CompressInfo{
		Summarized: split, Added: added,
		Before: before + overhead, After: after + overhead,
		Budget: a.compressBudget(), Window: a.ContextWindow(),
		Incremental: strings.TrimSpace(prev) != "",
	}, nil
}

// summarizeChunkFloor 返回块预算的收缩下限：初始预算的 1/8，
// 但不低于 minSummaryChunk。
//
// 为什么按比例：只用绝对下限的话，预算本来就小的会话减半一次就触底，
// 「减半重试」等于没做（2026-09-21 单测实测踩到）。
// 按比例则无论初始预算是 6k 还是 60k，都有 3 次左右的收缩空间。
func summarizeChunkFloor(initial int) int {
	f := initial / summaryChunkFloorDiv
	if f < minSummaryChunk {
		f = minSummaryChunk
	}
	return f
}

// transcriptTokens 估算一段渲染文本的 tokens（与 EstimateTokens 同口径）。
func transcriptTokens(s string) int {
	if s == "" {
		return 0
	}
	return EstimateTokens([]llm.Message{{Content: []llm.ContentBlock{{Type: llm.BlockText, Text: s}}}})
}

// splitByTokens 把 s 切成「约 budget tokens 的前缀」与剩余部分。
// 按 rune 边界切，不会切坏多字节字符。
func splitByTokens(s string, budget int) (string, string) {
	if budget <= 0 || s == "" {
		return s, ""
	}
	total := transcriptTokens(s)
	if total <= budget {
		return s, ""
	}
	runes := []rune(s)
	// 按 token 占比等比估 rune 数，再留一点余量（估算本身有误差）。
	n := len(runes) * budget / total
	if n < 1 {
		n = 1
	}
	if n >= len(runes) {
		n = len(runes) - 1
	}
	return string(runes[:n]), string(runes[n:])
}

// nextChunk 从 (idx, pending) 处取出一个不超过 budget 的历史片段。
//
// 返回 (片段文本, 下一个 idx, 未消费完的半条消息)。
//
// ⚠️ 单条历史超过 budget 时**按字符切开**，剩余部分留到下一次 ——
// 这就是「分块压缩」的本意。
//
// 此前只按消息条数切块：一条消息再大也整条塞进一块，于是渲染时被
// transcriptBlockRunes 截到 4000 字的单条（一次读进整份大文件、跑一条输出
// 巨大的命令都很常见）**本身就顶满一个块**，块预算再怎么减半也没用，
// 最终整体回退机械压缩、历史被直接丢弃
// （2026-09-21 反馈：「不要直接截断，可以分块压缩啊」）。
func nextChunk(msgs []llm.Message, idx, end, budget int, pending string) (string, int, string) {
	var sb strings.Builder
	used := 0

	// 先消费上一轮剩下的半条。
	if pending != "" {
		head, rest := splitByTokens(pending, budget)
		sb.WriteString(head)
		used += transcriptTokens(head)
		if rest != "" {
			// 半条就装满一个块：本次到此为止，别再塞新消息。
			return sb.String(), idx, rest
		}
	}

	for idx < end {
		line := renderMessage(msgs[idx])
		cost := transcriptTokens(line)
		if used > 0 && used+cost > budget {
			break
		}
		if used == 0 && cost > budget {
			// 单条就超预算 → 切开，剩下的留给下一次。
			head, rest := splitByTokens(line, budget)
			sb.WriteString(head)
			return sb.String(), idx + 1, rest
		}
		sb.WriteString(line)
		used += cost
		idx++
	}
	return sb.String(), idx, ""
}

// summarizeRange 把 msgs[start:end] 并入既有摘要，返回新摘要。
//
// 历史体量可能远超模型窗口，因此按块滚动摘要：每块都把「已有摘要」作为背景带上，
// 逐块累积，保证任何单次请求都不超窗。
//
// ⚠️ 单块失败时**把块减半重试**，而不是整体放弃。
//
// 早先任何一块出错都会立刻 return err，调用方随即回退到机械压缩 ——
// 而机械压缩是**直接丢弃**历史（只保留最近若干条）。用户看到的就是
// 「摘要不可用，已回退机械压缩」+ 对话内容凭空消失
// （2026-09-21 反馈：「不要直接截断，可以分块压缩啊」）。
//
// 块失败最常见的原因是**摘要超时**（summaryTimeout 2 分钟，块越大越慢，
// 本模型单块可达 60k tokens）—— 把块切小往往立刻就过了。
// 所以这里宁可多发几次请求，也不要把整段历史丢掉。
func (a *Agent) summarizeRange(ctx context.Context, prev string, msgs []llm.Message, start, end int) (string, error) {
	chunkBudget := a.summarizeChunkBudget()
	floor := summarizeChunkFloor(chunkBudget)
	cur := strings.TrimSpace(prev)

	idx, pending := start, ""
	for idx < end || pending != "" {
		text, nextIdx, nextPending := nextChunk(msgs, idx, end, chunkBudget, pending)
		if strings.TrimSpace(text) == "" {
			break // 取不出内容：防死循环（理论上不会发生）
		}

		next, err := a.summarizeChunk(ctx, cur, text)
		if err != nil {
			// 父 context 结束（用户主动打断 / 整轮被取消）→ 不再重试，重试最招人烦。
			//
			// ⚠️ 必须用**父** ctx 判断，不能用错误类型：摘要自身超时
			//（summaryTimeout，2 分钟）返回的也是 DeadlineExceeded，
			// 而那属于「块太大、跑不完」，恰恰应该减半重试。
			if ctx.Err() != nil {
				return cur, err
			}
			if chunkBudget > floor {
				chunkBudget /= 2
				logx.Errorf("会话摘要单块失败（%v），块预算降至 %d tokens 后重试", err, chunkBudget)
				continue // idx / pending 不前进，用更小的块重来
			}
			return cur, err
		}
		cur = next
		idx, pending = nextIdx, nextPending
	}
	return cur, nil
}

// summarizeChunkBudget 返回单次摘要请求可承载的历史估算上限。
func (a *Agent) summarizeChunkBudget() int {
	b := a.compressBudget() * chunkRatioNum / chunkRatioDen
	if b < 2000 {
		return 2000
	}
	return b
}

// summaryPromptRuneLimit 返回「应当告知模型的摘要字数上限」。
//
// 取「存储上限 summaryMaxRunes」与「本次实际能输出的字数 maxOut」的较小者。
//
// 为什么要取小：中文 1 字 ≈ 1 token（与 EstimateTokens 同口径），两者一一对应。
// 若按存储上限告知 12000 字、而模型 ctx_out 只有 4096，模型会写到一半被
// max_tokens 硬切，留下断在半句的摘要 —— 读起来就像「信息丢了」，
// 比老老实实写一个短摘要糟得多。
func summaryPromptRuneLimit(maxOut int) int {
	if maxOut > 0 && maxOut < summaryMaxRunes {
		return maxOut
	}
	return summaryMaxRunes
}

// summaryMaxTokens 返回摘要请求的输出上限。
//
// 取「模型输出上限」但夹在合理区间：不能沿用可能高达 128k 的输出上限
// （摘要用不到，且会挤压输入空间），也不能太小导致摘要被截断。
func (a *Agent) summaryMaxTokens() int {
	n := a.llmCfgSnapshot().MaxTokens
	if n <= 0 {
		n = summaryFallbackMaxTokens
	}
	if n > summaryOutputCap {
		n = summaryOutputCap
	}
	if n < 1024 {
		n = 1024
	}
	return n
}
