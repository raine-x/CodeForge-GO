package builtin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"unicode/utf8"

	"codeforge/pkg/errs"
	"codeforge/pkg/tools"
)

// ---------------------------------------------------------------------------
// write_file
// ---------------------------------------------------------------------------

// WriteFileTool 写入（覆盖）文件。
type WriteFileTool struct{ fs *FS }

// NewWriteFileTool 构造 write_file 工具。
func NewWriteFileTool(fs *FS) *WriteFileTool { return &WriteFileTool{fs: fs} }

// Metadata 声明副作用等级。
func (t *WriteFileTool) Metadata() tools.Metadata {
	return tools.Metadata{SideEffect: tools.SideEffectWrite}
}

// Name 实现 tools.Tool。
func (t *WriteFileTool) Name() string { return "write_file" }

// Description 实现 tools.Tool。
func (t *WriteFileTool) Description() string {
	return "整体覆盖写入文件：只在创建新文件或确需重写整份内容时使用（覆盖已有文件时，本会话内必须先读过它）。" +
		"修改已有文件的局部内容一律用「编辑文件」的精确替换（多处改动就一次提交多处替换），" +
		"覆盖式写入会把整份文件重新计算一遍差异（返回里会给出 +N/-M）。"
}

// InputSchema 实现 tools.Tool。
func (t *WriteFileTool) InputSchema() json.RawMessage {
	return tools.NewSchema().
		Str("path", "文件路径", true).
		Str("content", "要写入的完整内容；清空文件请显式传空串，省略该字段会被拒绝", true).
		Build()
}

// PreviewDiff 返回本次写入的 Unified Diff。
func (t *WriteFileTool) PreviewDiff(args json.RawMessage) (string, error) {
	return t.PreviewDiffCtx(context.Background(), args)
}

// PreviewDiffCtx 按会话工作区返回本次写入的 Unified Diff。
func (t *WriteFileTool) PreviewDiffCtx(ctx context.Context, args json.RawMessage) (string, error) {
	var p struct {
		Path    string `json:"path"`
		Content string `json:"content"`
	}
	if err := json.Unmarshal(args, &p); err != nil {
		return "", err
	}
	// 与 Execute 同一道守门：未选工作区时 Resolve 会返回进程 CWD 下的相对路径。
	// PreviewDiff 只在审批时调，但审批卡片展示的正是待写路径 ——
	// 漏了这道守卫，用户看到的是一份指向 CWD 的 diff。
	if t.fs.noWorkspaceCtx(ctx) != nil {
		return "", errors.New("未选择工作区，无法预览 diff")
	}
	path, err := t.fs.ResolveCheckedCtx(ctx, p.Path)
	if err != nil {
		return "", err
	}
	old, _, err := t.fs.readCASChecked(path, false)
	if err != nil {
		return "", err
	}
	return UnifiedDiff(path, path, string(old), p.Content), nil
}

// OutsideScope 实现 tools.ScopeChecker。
func (t *WriteFileTool) OutsideScope(args json.RawMessage) bool { return t.fs.OutsideScopePath(args) }

// OutsideScopeCtx 实现 tools.ScopeCheckerCtx。
func (t *WriteFileTool) OutsideScopeCtx(ctx context.Context, args json.RawMessage) bool {
	return t.fs.OutsideScopePathCtx(ctx, args)
}

// ForgetReads 实现 tools.ReadGate（与 edit_file 共用同一份 FS 登记表）。
func (t *WriteFileTool) ForgetReads(sessionID string) { t.fs.ForgetReads(sessionID) }

// Execute 实现 tools.Tool。
func (t *WriteFileTool) Execute(ctx context.Context, args json.RawMessage) (*tools.ToolResult, error) {
	if r := t.fs.noWorkspaceCtx(ctx); r != nil {
		return r, nil
	}
	var p struct {
		Path    string  `json:"path"`
		Content *string `json:"content"`
	}
	if err := json.Unmarshal(args, &p); err != nil {
		return tools.Err("参数解析失败: %v", err), nil
	}
	if p.Path == "" {
		return tools.Err("path 不能为空"), nil
	}
	// 区分「显式清空」与「漏传 content」：后者会把已有文件静默抹成空文件。
	if p.Content == nil {
		return tools.Err("缺少 content 参数：不写入任何内容。确需清空文件请显式传 content=\"\""), nil
	}
	content := *p.Content
	path, err := t.fs.ResolveCheckedCtx(ctx, p.Path)
	if err != nil {
		return tools.Err("%s", errs.FriendlyOr("写入文件", err)), nil
	}
	// 用 Stat 探测存在性与文件体积：既拦截目录，也在进入 CAS 读盘前拒绝超大文件（避免 OOM）。
	_, existed, statErr := t.fs.statCASRead(path)
	if statErr != nil {
		return tools.Err("%s", statErr), nil
	}
	// 全部收进同一把按路径的锁里：读当前 → 比对 → 原子写。
	// 返回的 before 是临界区内读到的真实旧内容，直接用于改动行数统计 ——
	// 早先这里另开一次 os.ReadFile，那次读已经不在临界区里，值可能过期。
	before, casErr := t.fs.casWrite(ctx, path, existed, []byte(content))
	if casErr != nil {
		return tools.Err("%s", casErr), nil
	}
	undoNote := t.fs.snapshot(ctx, path, before, existed)
	t.fs.markReadSeen(ctx, path, []byte(content))
	out := map[string]any{"path": path, "bytes": len(content), "created": !existed}
	if undoNote != "" {
		out["undo_note"] = undoNote
	}
	if existed {
		added, removed := LineChurn(string(before), content)
		out["added"], out["removed"] = added, removed
		out["lines_before"], out["lines_after"] = len(splitLines(string(before))), len(splitLines(content))
		if hint := overwriteHint(string(before), content, added, removed); hint != "" {
			out["hint"] = hint
		}
	}
	return tools.OkMeta(out, map[string]any{"path": path}), nil
}

// overwriteChurnPercent 是「整文件覆盖」提醒的改动比例阈值（%）。
// 低于它说明这次覆盖写的确是局部改动，不值得啰嗦；高于它说明
// 这次提交把大半个文件重排了一遍 —— 通常本可以用几处精确替换完成。
const overwriteChurnPercent = 60

// overwriteHint 在覆盖式写入抖动过大时给模型一句可执行的提醒。
// 只提醒、不拦截：整份重写（新建、重构、格式转换）是合法操作。
func overwriteHint(old, new string, added, removed int) string {
	oldLines, newLines := len(splitLines(old)), len(splitLines(new))
	if oldLines == 0 {
		return ""
	}
	if added+removed == 0 {
		return "写入内容与原文件完全一致，本次没有产生任何改动：确认是否重复写了同一份内容。"
	}
	// 抖动比例：全量重写且每行都不同时为 100%（added=newLines, removed=oldLines）。
	denom := oldLines + newLines
	pct := (added + removed) * 100 / denom
	if pct < overwriteChurnPercent {
		return ""
	}
	return fmt.Sprintf(
		"本次是整文件覆盖：原 %d 行 → 新 %d 行（+ %d / - %d），抖动比例 %d%%。"+
			"若本意只是局部修改，请改用精确替换（同一文件的多处改动一次提交），"+
			"避免整份重写带入无关改动、或丢掉本次没读到的内容。",
		oldLines, newLines, added, removed, pct)
}

// ---------------------------------------------------------------------------
// edit_file
// ---------------------------------------------------------------------------

// editPair 是一处精确替换。
type editPair struct {
	OldString  string `json:"old_string"`
	NewString  string `json:"new_string"`
	ReplaceAll bool   `json:"replace_all,omitempty"`
}

type editArgs struct {
	Path string `json:"path"`
	editPair
	// Edits 一次提交多处替换，按顺序依次生效（后一处在前一处的结果上匹配）。
	// 提供本字段时忽略顶层的 old_string / new_string。
	//
	// 为什么需要它：一次跨多处的改动若只能一处一次调用来回，
	// 「精确替换」的代价就远高于「覆盖写入整份文件」，模型会理性地选择后者，
	// 于是出现 +2200/-2170 这种把整份文件重写的提交。补齐多替换能力，
	// 才是让局部编辑在成本上真正划得来。
	Edits []editPair `json:"edits,omitempty"`
}

// EditFileTool 以「读→替换→写」方式编辑文件。
type EditFileTool struct{ fs *FS }

// NewEditFileTool 构造 edit_file 工具。
func NewEditFileTool(fs *FS) *EditFileTool { return &EditFileTool{fs: fs} }

// Metadata 声明副作用等级。
func (t *EditFileTool) Metadata() tools.Metadata {
	return tools.Metadata{SideEffect: tools.SideEffectWrite}
}

// Name 实现 tools.Tool。
func (t *EditFileTool) Name() string { return "edit_file" }

// Description 实现 tools.Tool。
func (t *EditFileTool) Description() string {
	return "对文件做精确字符串替换，改已有内容一律用它（本会话内未读过的文件需先读取）。" +
		"单处替换传 old_string/new_string；同一文件的多处改动放进 edits 数组一次提交（原子：任一处不匹配则整笔不写）。" +
		"old_string 需与文件原文逐字一致（含缩进与行尾），默认要求唯一匹配，重复时可设 replace_all=true。"
}

// InputSchema 实现 tools.Tool。
func (t *EditFileTool) InputSchema() json.RawMessage {
	return json.RawMessage(`{
  "type": "object",
  "properties": {
    "path": {"type": "string", "description": "文件路径"},
    "old_string": {"type": "string", "description": "要被替换的原文（需与文件内容完全一致，含缩进）"},
    "new_string": {"type": "string", "description": "替换后的新文本"},
    "replace_all": {"type": "boolean", "description": "是否替换全部匹配（默认 false，要求唯一匹配）"},
    "edits": {
      "type": "array",
      "description": "一次提交多处替换，按顺序依次生效；与顶层 old_string 互斥。整笔原子写入：任何一处不匹配则文件不改动。",
      "items": {
        "type": "object",
        "properties": {
          "old_string": {"type": "string", "description": "要被替换的原文（逐字一致）"},
          "new_string": {"type": "string", "description": "替换后的新文本"},
          "replace_all": {"type": "boolean", "description": "是否替换该处的全部匹配"}
        },
        "required": ["old_string", "new_string"]
      }
    }
  },
  "required": ["path"]
}`)
}

// normalizeEdits 归一化两种入参形态为统一的替换列表。
func (p editArgs) normalizeEdits() ([]editPair, error) {
	if len(p.Edits) > 0 {
		if p.OldString != "" || p.NewString != "" {
			return nil, fmt.Errorf("edits 与顶层 old_string/new_string 不能混用，二选一")
		}
		for i, pr := range p.Edits {
			if pr.OldString == "" {
				return nil, fmt.Errorf("第 %d 处替换的 old_string 为空", i+1)
			}
		}
		return p.Edits, nil
	}
	return []editPair{p.editPair}, nil
}

// PreviewDiff 返回本次编辑的 Unified Diff。
func (t *EditFileTool) PreviewDiff(args json.RawMessage) (string, error) {
	return t.PreviewDiffCtx(context.Background(), args)
}

// PreviewDiffCtx 按会话工作区返回本次编辑的 Unified Diff。
func (t *EditFileTool) PreviewDiffCtx(ctx context.Context, args json.RawMessage) (string, error) {
	var p editArgs
	if err := json.Unmarshal(args, &p); err != nil {
		return "", err
	}
	pairs, err := p.normalizeEdits()
	if err != nil {
		return "", err
	}
	// 与 Execute 同一道守门，理由同 WriteFileTool.PreviewDiff。
	if t.fs.noWorkspaceCtx(ctx) != nil {
		return "", errors.New("未选择工作区，无法预览 diff")
	}
	path, err := t.fs.ResolveCheckedCtx(ctx, p.Path)
	if err != nil {
		return "", err
	}
	old, _, err := t.fs.readCASChecked(path, true)
	if err != nil {
		return "", err
	}
	updated, _, err := applyPairs(string(old), pairs)
	if err != nil {
		return "", err
	}
	return UnifiedDiff(path, path, string(old), updated), nil
}

// OutsideScope 实现 tools.ScopeChecker。
func (t *EditFileTool) OutsideScope(args json.RawMessage) bool { return t.fs.OutsideScopePath(args) }

// OutsideScopeCtx 实现 tools.ScopeCheckerCtx。
func (t *EditFileTool) OutsideScopeCtx(ctx context.Context, args json.RawMessage) bool {
	return t.fs.OutsideScopePathCtx(ctx, args)
}

// ForgetReads 实现 tools.ReadGate（与 write_file 共用同一份 FS 登记表）。
func (t *EditFileTool) ForgetReads(sessionID string) { t.fs.ForgetReads(sessionID) }

// Execute 实现 tools.Tool。
func (t *EditFileTool) Execute(ctx context.Context, args json.RawMessage) (*tools.ToolResult, error) {
	if r := t.fs.noWorkspaceCtx(ctx); r != nil {
		return r, nil
	}
	var p editArgs
	if err := json.Unmarshal(args, &p); err != nil {
		return tools.Err("参数解析失败: %v", err), nil
	}
	pairs, err := p.normalizeEdits()
	if err != nil {
		return tools.Err("%s", errs.FriendlyOr("编辑文件", err)), nil
	}
	path, err := t.fs.ResolveCheckedCtx(ctx, p.Path)
	if err != nil {
		return tools.Err("%s", errs.FriendlyOr("编辑文件", err)), nil
	}
	// 读、校验、替换、写全部在 casEdit 的一次临界区内完成。
	// 改造前是「先 os.ReadFile → applyPairs → os.WriteFile」三步裸奔，
	// updated 基于旧内容算出、写入却无保护。
	updated, count, data, casErr := t.fs.casEdit(ctx, path, pairs)
	if casErr != nil {
		return tools.Err("%s", casErr), nil
	}
	undoNote := t.fs.snapshot(ctx, path, data, true)
	t.fs.markReadSeen(ctx, path, []byte(updated))
	if undoNote != "" {
		return tools.OkMeta(map[string]any{
			"path":         path,
			"hunks":        len(pairs),
			"replacements": count,
			"undo_note":    undoNote,
		}, map[string]any{"path": path}), nil
	}
	added, removed := LineChurn(string(data), updated)
	return tools.OkMeta(map[string]any{
		"path":         path,
		"hunks":        len(pairs),
		"replacements": count,
		"added":        added,
		"removed":      removed,
		"total_lines":  len(splitLines(updated)),
	}, map[string]any{"path": path}), nil
}

// applyPairs 依次应用多处替换；任何一处失败都不产出结果（调用方不落盘）。
func applyPairs(content string, pairs []editPair) (string, int, error) {
	out := content
	total := 0
	for i, pr := range pairs {
		next, n, err := applyOne(out, pr)
		if err != nil {
			if len(pairs) == 1 {
				return "", 0, err
			}
			return "", 0, fmt.Errorf("第 %d/%d 处替换失败：%v（本次未写入任何改动）", i+1, len(pairs), err)
		}
		out, total = next, total+n
	}
	return out, total, nil
}

// applyOne 执行单处替换，带行尾符兼容。
func applyOne(content string, pr editPair) (string, int, error) {
	if pr.OldString == "" {
		return "", 0, fmt.Errorf("old_string 不能为空")
	}
	if pr.OldString == pr.NewString {
		return "", 0, fmt.Errorf("old_string 与 new_string 完全相同，这处替换没有改动")
	}
	for _, v := range lineEndingVariants(pr) {
		count := strings.Count(content, v.OldString)
		if count == 0 {
			continue
		}
		if count > 1 && !v.ReplaceAll {
			return "", 0, fmt.Errorf("old_string 在文件中出现 %d 次，不唯一；请扩大上下文或设置 replace_all=true", count)
		}
		if v.ReplaceAll {
			return strings.ReplaceAll(content, v.OldString, v.NewString), count, nil
		}
		return strings.Replace(content, v.OldString, v.NewString, 1), 1, nil
	}
	return "", 0, fmt.Errorf("未在文件中找到 old_string。%s", nearMissHint(content, pr.OldString))
}

// lineEndingVariants 生成行尾符兼容的匹配候选。
//
// Windows 工作区里的文件常是 CRLF，而模型照抄带行号的读取结果时给出的多行
// 片段是 \n —— 逐字比对必然失配。失配几次之后模型就会退化成整文件覆盖，
// 这正是「本该局部编辑却全量重写」的起点，所以在这里兼容掉。
func lineEndingVariants(pr editPair) []editPair {
	base := editPair{OldString: pr.OldString, NewString: pr.NewString, ReplaceAll: pr.ReplaceAll}
	if !strings.Contains(pr.OldString, "\n") {
		return []editPair{base}
	}
	toCRLF := func(s string) string { return strings.ReplaceAll(strings.ReplaceAll(s, "\r\n", "\n"), "\n", "\r\n") }
	toLF := func(s string) string { return strings.ReplaceAll(s, "\r\n", "\n") }
	return []editPair{
		base,
		{OldString: toCRLF(pr.OldString), NewString: toCRLF(pr.NewString), ReplaceAll: pr.ReplaceAll},
		{OldString: toLF(pr.OldString), NewString: toLF(pr.NewString), ReplaceAll: pr.ReplaceAll},
	}
}

// nearMissHint 为「找不到 old_string」补一句可执行的排查方向：
// 只报首行落在第几行，不回吐文件内容（那是模型下一步 read_file 的事）。
func nearMissHint(content, oldString string) string {
	head := strings.TrimSpace(strings.SplitN(strings.ReplaceAll(oldString, "\r\n", "\n"), "\n", 2)[0])
	if head == "" {
		return "old_string 只有换行，请先读取文件确认原文。"
	}
	if utf8.RuneCountInString(head) > 60 {
		head = string([]rune(head)[:60]) + "…"
	}
	lines := splitLines(content)
	for i, l := range lines {
		if strings.TrimSpace(l) == head {
			return fmt.Sprintf("首行内容在文件第 %d 行出现过，多半是缩进或前后文不一致；用 start_line=%d 重新读取该处原文后再替换。",
				i+1, maxInt(1, i-5))
		}
	}
	return fmt.Sprintf("文件共 %d 行，找不到该片段的起始内容；不要凭记忆改写，先 read_file 确认该处原文。", len(lines))
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

// ---------------------------------------------------------------------------
// delete_file
// ---------------------------------------------------------------------------

// DeleteFileTool 删除文件。
type DeleteFileTool struct{ fs *FS }

// NewDeleteFileTool 构造 delete_file 工具。
func NewDeleteFileTool(fs *FS) *DeleteFileTool { return &DeleteFileTool{fs: fs} }

// Metadata 声明副作用等级。
func (t *DeleteFileTool) Metadata() tools.Metadata {
	return tools.Metadata{SideEffect: tools.SideEffectDestructive}
}

// Name 实现 tools.Tool。
func (t *DeleteFileTool) Name() string { return "delete_file" }

// Description 实现 tools.Tool。
func (t *DeleteFileTool) Description() string {
	return "删除指定文件（不递归删除目录）。"
}

// InputSchema 实现 tools.Tool。
func (t *DeleteFileTool) InputSchema() json.RawMessage {
	return tools.NewSchema().
		Str("path", "要删除的文件路径", true).
		Build()
}

// OutsideScope 实现 tools.ScopeChecker。
func (t *DeleteFileTool) OutsideScope(args json.RawMessage) bool { return t.fs.OutsideScopePath(args) }

// OutsideScopeCtx 实现 tools.ScopeCheckerCtx。
func (t *DeleteFileTool) OutsideScopeCtx(ctx context.Context, args json.RawMessage) bool {
	return t.fs.OutsideScopePathCtx(ctx, args)
}

// PreviewDiff 返回删除前的 Unified Diff（全部原内容标为删除行，避免盲批）。
func (t *DeleteFileTool) PreviewDiff(args json.RawMessage) (string, error) {
	return t.PreviewDiffCtx(context.Background(), args)
}

// PreviewDiffCtx 按会话工作区返回删除前的 Unified Diff。
func (t *DeleteFileTool) PreviewDiffCtx(ctx context.Context, args json.RawMessage) (string, error) {
	var p struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal(args, &p); err != nil {
		return "", err
	}
	if t.fs.noWorkspaceCtx(ctx) != nil {
		return "", errors.New("未选择工作区，无法预览 diff")
	}
	path, err := t.fs.ResolveCheckedCtx(ctx, p.Path)
	if err != nil {
		return "", err
	}
	old, existed, err := t.fs.readCASChecked(path, true)
	if err != nil {
		return "", err
	}
	if !existed {
		return "", os.ErrNotExist
	}
	return UnifiedDiff(path, path, string(old), ""), nil
}

// Execute 实现 tools.Tool。
func (t *DeleteFileTool) Execute(ctx context.Context, args json.RawMessage) (*tools.ToolResult, error) {
	if r := t.fs.noWorkspaceCtx(ctx); r != nil {
		return r, nil
	}
	var p struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal(args, &p); err != nil {
		return tools.Err("参数解析失败: %v", err), nil
	}
	path, err := t.fs.ResolveCheckedCtx(ctx, p.Path)
	if err != nil {
		return tools.Err("%s", errs.FriendlyOr("删除文件", err)), nil
	}
	if err := t.fs.casRemove(ctx, path); err != nil {
		return tools.Err("%s", err), nil
	}
	return tools.OkMeta(map[string]any{"path": path, "deleted": true}, map[string]any{"path": path}), nil
}
