package builtin

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"unicode/utf8"

	"codeforge/pkg/backend"
	"codeforge/pkg/errs"
	"codeforge/pkg/tools"
)

// ---------------------------------------------------------------------------
// read_file
// ---------------------------------------------------------------------------

// 读取窗口的限幅参数。
const (
	// defaultReadLines 是单次读取的最大行数。
	defaultReadLines = 2000
	// maxReadBytes 是 read_file 自身返回值的字节上限。
	//
	// 它必须明显低于执行器的输出限幅（默认 32KiB）：撞到这里由本工具收尾，
	// 并明确告诉模型「共多少行、读到第几行、怎么接着读」；
	// 若放任长度长到限幅以上，执行器会按**字节位置**硬切一刀，模型拿到的
	// 是一份悄悄少了一截的文件原文 —— 凭这份残本再整体覆盖写回，
	// 尾部内容就静默丢了。
	maxReadBytes = 24 * 1024
	// maxLineRunes 是单行长度上限：压缩过的 JS/CSS 一行可达数百 KB，
	// 单行就足以吃满整个上下文窗口。
	maxLineRunes = 2000
)

// numberLines 把文本渲染成带行号的视图（cat -n 风格），并按 [start, end] 截取。
//
// 行号是精确替换的锚点：模型只有在「第 1234 行写着什么」这个坐标系里，
// 才能在几百行的文件里准确定位到要改的那一处；没有锚点时它只能整体重写。
// 返回实际读到的末行号；末行号小于 total 即说明还有内容未读。
func numberLines(content string, start, end int) (text string, last, total int, lineTooLong int) {
	lines := splitLines(content) // 已兼容 CRLF、丢弃末尾空行
	total = len(lines)
	if start < 1 {
		start = 1
	}
	if start > total {
		return "", 0, total, 0
	}
	if end > total {
		end = total
	}

	var sb strings.Builder
	written := 0
	for i := start - 1; i < end; i++ {
		line := lines[i]
		if n := utf8.RuneCountInString(line); n > maxLineRunes {
			line = string([]rune(line)[:maxLineRunes]) + fmt.Sprintf("…（本行共 %d 字，已截断）", n)
			if lineTooLong == 0 {
				lineTooLong = i + 1
			}
		}
		rendered := fmt.Sprintf("%6d\t%s\n", i+1, line)
		if written+len(rendered) > maxReadBytes {
			// 字节预算用尽：就此收尾，交给调用方提示续读位置。
			break
		}
		written += len(rendered)
		sb.WriteString(rendered)
		last = i + 1
	}
	return sb.String(), last, total, lineTooLong
}

// readWindow 把入参行范围归一为「本工具能够返回」的窗口。
// 只给 start_line 时向后取满一个窗口；什么都不给时取首个窗口。
func readWindow(startLine, endLine int) (start, end int) {
	start = startLine
	if start < 1 {
		start = 1
	}
	end = endLine
	if end <= 0 || end > start+defaultReadLines-1 {
		end = start + defaultReadLines - 1
	}
	return start, end
}

// ReadFileTool 读取文件内容。
type ReadFileTool struct{ fs *FS }

// NewReadFileTool 构造 read_file 工具。
func NewReadFileTool(fs *FS) *ReadFileTool { return &ReadFileTool{fs: fs} }

// Name 实现 tools.Tool。
func (t *ReadFileTool) Name() string { return "read_file" }

// Description 实现 tools.Tool。
func (t *ReadFileTool) Description() string {
	return "按行读取文件，每行以「行号 + 制表符」前缀标注（cat -n 风格）。" +
		"单次最多返回 2000 行，未读满时用 start_line 继续；" +
		"对 .docx / .pptx / .xlsx / .pdf 等文档会自动提取其中的文字（PDF 仅文本型，扫描件无法提取）。" +
		"编辑文件时请从这些行号定位目标片段，old_string 仍需逐字照抄（不含行号前缀）。"
}

// InputSchema 实现 tools.Tool。
func (t *ReadFileTool) InputSchema() json.RawMessage {
	return tools.NewSchema().
		Str("path", "文件路径（相对工作区或绝对路径，必须位于工作区内）", true).
		Int("start_line", "起始行号，1-based，可选（默认从第 1 行）", false).
		Int("end_line", "结束行号，1-based，含端点，可选（单次上限 2000 行）", false).
		Build()
}

// IsReadOnly 声明只读。
func (t *ReadFileTool) IsReadOnly() bool { return true }

// Metadata 声明副作用等级。
func (t *ReadFileTool) Metadata() tools.Metadata {
	return tools.Metadata{SideEffect: tools.SideEffectNone}
}

// OutsideScope 实现 tools.ScopeChecker。
func (t *ReadFileTool) OutsideScope(args json.RawMessage) bool { return t.fs.OutsideScopePath(args) }

// OutsideScopeCtx 实现 tools.ScopeCheckerCtx。
func (t *ReadFileTool) OutsideScopeCtx(ctx context.Context, args json.RawMessage) bool {
	return t.fs.OutsideScopePathCtx(ctx, args)
}

// Execute 实现 tools.Tool。
func (t *ReadFileTool) Execute(ctx context.Context, args json.RawMessage) (*tools.ToolResult, error) {
	if r := t.fs.noWorkspaceCtx(ctx); r != nil {
		return r, nil
	}
	var p struct {
		Path      string `json:"path"`
		StartLine int    `json:"start_line"`
		EndLine   int    `json:"end_line"`
	}
	if err := json.Unmarshal(args, &p); err != nil {
		return tools.Err("参数解析失败: %v", err), nil
	}
	path, err := t.fs.ResolveCheckedCtx(ctx, p.Path)
	if err != nil {
		return tools.Err("%s", errs.FriendlyOr("读取文件", err)), nil
	}
	data, err := t.fs.backend().ReadFile(path)
	if err != nil {
		return tools.Err("读取文件失败: %v", err), nil
	}

	content := string(data)
	extracted := false
	// 多格式文档（docx/pptx/xlsx/pdf）：自动提取文字后再按行窗口截取。
	// 提取失败（扫描件 PDF、损坏的包等）把错误如实回给模型，不降级为乱码。
	if text, ok, exErr := extractDocText(data, p.Path); ok {
		if exErr != nil {
			return tools.Err("文档文字提取失败: %v", exErr), nil
		}
		content, extracted = text, true
	}
	// 只有「看到的就是文件本身」才算读过：文档提取出的是残缺正文，
	// 拿它当依据写回原文件同样是在赌。
	if !extracted {
		t.fs.markReadSeen(ctx, path, data)
	}

	start, end := readWindow(p.StartLine, p.EndLine)
	text, last, total, longLine := numberLines(content, start, end)

	meta := map[string]any{"path": path, "bytes": len(data), "total_lines": total}
	if extracted {
		meta["extracted"] = true
	}
	switch {
	case total == 0:
		return tools.OkMeta("（文件为空）", meta), nil
	case last == 0:
		// 起始行越界：明确告知文件真实长度，避免模型反复往后探。
		return tools.OkMeta(fmt.Sprintf(
			"（第 %d 行已超出文件末尾，该文件共 %d 行）", start, total), meta), nil
	}
	if longLine > 0 {
		text += fmt.Sprintf("（注意：第 %d 行超长已截断，该行无法用于精确替换的原文比对。）\n", longLine)
	}
	if last < total {
		text += fmt.Sprintf("（该文件共 %d 行，本次返回第 %d-%d 行；剩余 %d 行未读，需要时用 start_line=%d 继续。）",
			total, start, last, total-last, last+1)
		meta["truncated"] = true
	}
	meta["from"], meta["to"] = start, last
	return tools.OkMeta(text, meta), nil
}

// ---------------------------------------------------------------------------
// list_dir
// ---------------------------------------------------------------------------

// ListDirTool 列出目录内容。
type ListDirTool struct{ fs *FS }

// NewListDirTool 构造 list_dir 工具。
func NewListDirTool(fs *FS) *ListDirTool { return &ListDirTool{fs: fs} }

// Name 实现 tools.Tool。
func (t *ListDirTool) Name() string { return "list_dir" }

// Description 实现 tools.Tool。
func (t *ListDirTool) Description() string {
	return "列出目录下的文件与子目录（名称 / 类型 / 大小）。"
}

// InputSchema 实现 tools.Tool。
func (t *ListDirTool) InputSchema() json.RawMessage {
	return tools.NewSchema().
		Str("path", "目录路径（相对工作区或绝对路径，必须位于工作区内），留空表示工作区根目录", false).
		Bool("recursive", "是否递归列出（默认 false）", false).
		Build()
}

// IsReadOnly 声明只读。
func (t *ListDirTool) IsReadOnly() bool { return true }

// Metadata 声明副作用等级。
func (t *ListDirTool) Metadata() tools.Metadata {
	return tools.Metadata{SideEffect: tools.SideEffectNone}
}

// OutsideScope 实现 tools.ScopeChecker。
func (t *ListDirTool) OutsideScope(args json.RawMessage) bool { return t.fs.OutsideScopePath(args) }

// OutsideScopeCtx 实现 tools.ScopeCheckerCtx。
func (t *ListDirTool) OutsideScopeCtx(ctx context.Context, args json.RawMessage) bool {
	return t.fs.OutsideScopePathCtx(ctx, args)
}

type dirEntry struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	IsDir bool   `json:"is_dir"`
	Size  int64  `json:"size"`
}

// Execute 实现 tools.Tool。
func (t *ListDirTool) Execute(ctx context.Context, args json.RawMessage) (*tools.ToolResult, error) {
	if r := t.fs.noWorkspaceCtx(ctx); r != nil {
		return r, nil
	}
	var p struct {
		Path      string `json:"path"`
		Recursive bool   `json:"recursive"`
	}
	if err := json.Unmarshal(args, &p); err != nil {
		return tools.Err("参数解析失败: %v", err), nil
	}
	dir, err := t.fs.ResolveCheckedCtx(ctx, p.Path)
	if err != nil {
		return tools.Err("%s", errs.FriendlyOr("列出目录", err)), nil
	}

	entries := make([]dirEntry, 0, 64)
	be := t.fs.backend()

	// 遍历交给 Backend：远程后端一次远端命令就能完成，
	// 放在工具层就等于默认「本地遍历」实现，远程必然退化成几千次往返。
	//
	// 两条分支的失败语义**不同**（递归吞错 / 非递归 fail-fast），
	// 由 backendContract 逐条钉住 —— 这是既有行为，不是疏漏。
	raw, err := be.List(dir, backend.ListOptions{
		Recursive: p.Recursive,
		SkipDirs:  skipDirSet(),
	})
	if err != nil {
		return tools.Err("%s", errs.FriendlyOr("列出目录", err)), nil
	}
	for _, e := range raw {
		entries = append(entries, dirEntry{
			Name:  e.Info.Name,
			Path:  e.Path,
			IsDir: e.Info.IsDir,
			Size:  e.Info.Size,
		})
	}

	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsDir != entries[j].IsDir {
			return entries[i].IsDir
		}
		return entries[i].Name < entries[j].Name
	})
	return tools.OkMeta(entries, map[string]any{"dir": dir, "count": len(entries)}), nil
}
