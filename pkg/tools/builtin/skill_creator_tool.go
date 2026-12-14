// skill_creator_tool.go 提供 create_skill 工具（内置插件 Skill Creator 的能力）：
// 让 AI 在对话中动态创建/更新工作区技能（.codeforge/skills/<name>/SKILL.md）。
package builtin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"codeforge/pkg/tools"
)

// skillNameRe 限定技能名为安全 slug（防路径穿越）。
var skillNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,39}$`)

// GlobalSkillWriter 抽象用户级全局技能（~/.codeforge/skills）的读写，
// 由上层（Agent / skills.Engine）注入，避免 builtin 层出现直接 os.* 调用。
type GlobalSkillWriter interface {
	ReadGlobalSkillMarkdown(name string) (string, bool)
	WriteGlobalSkill(name, displayName, description, triggers, body string, extraFiles map[string]string) (string, error)
}

// SkillCreatorTool 是技能创建工具。
type SkillCreatorTool struct {
	fs           *FS
	globalWriter GlobalSkillWriter
}

// NewSkillCreatorTool 构造 create_skill 工具。
func NewSkillCreatorTool(fs *FS) *SkillCreatorTool { return &SkillCreatorTool{fs: fs} }

// SetGlobalWriter 注入可选的全局技能写入器（支持 scope=global）。
func (t *SkillCreatorTool) SetGlobalWriter(w GlobalSkillWriter) { t.globalWriter = w }

// Metadata 声明副作用等级。
func (t *SkillCreatorTool) Metadata() tools.Metadata {
	return tools.Metadata{SideEffect: tools.SideEffectWrite}
}

// Name 实现 tools.Tool。
func (t *SkillCreatorTool) Name() string { return "create_skill" }

// Description 实现 tools.Tool。
func (t *SkillCreatorTool) Description() string {
	return "创建或更新工作区技能（.codeforge/skills/<name>/SKILL.md）。仅在用户明确要求创建/沉淀/改进技能时使用；" +
		"写入后技能即刻生效，可通过 @技能名 或触发词唤起。同名技能会被覆盖（即迭代）。" +
		"⚠️ 更新一个**已存在**的技能前，必须先 read_file 读 .codeforge/skills/<name>/SKILL.md —— " +
		"「先读后写」是硬约束，没读过会被直接拒绝（新建技能不需要读）。"
}

// InputSchema 实现 tools.Tool。
func (t *SkillCreatorTool) InputSchema() json.RawMessage {
	sb := tools.NewSchema().
		Str("name", "技能名（英文 slug：小写字母/数字/-/_，最长 40 字符）", true).
		Str("display_name", "显示名（@ 提及 面板/菜单展示用；留空则用技能名）", false).
		Str("description", "一句话描述技能用途", true).
		Str("triggers", "触发词，逗号分隔（可选，如：部署, deploy）", false).
		Str("content", "技能正文：可独立照做的操作步骤与约定（Markdown）", true).
		Enum("scope", "保存层级：workspace（当前工作区，默认）或 global（用户级跨项目复用）", []string{"workspace", "global"}, false)
	sb.Prop("files", "object", "可选附属参考文件映射（相对路径 → 文本内容，如 {\"references/checklist.md\": \"...\"}）", false)
	return sb.Build()
}

type skillCreateParams struct {
	Name        string            `json:"name"`
	DisplayName string            `json:"display_name"`
	Description string            `json:"description"`
	Triggers    string            `json:"triggers"`
	Content     string            `json:"content"`
	Scope       string            `json:"scope"`
	Files       map[string]string `json:"files"`
}

func renderSkillMarkdown(p skillCreateParams) string {
	var sb strings.Builder
	sb.WriteString("---\n")
	fmt.Fprintf(&sb, "name: %s\n", strings.TrimSpace(p.Name))
	if d := strings.TrimSpace(p.DisplayName); d != "" {
		fmt.Fprintf(&sb, "display_name: %s\n", strings.ReplaceAll(d, "\n", " "))
	}
	if d := strings.TrimSpace(p.Description); d != "" {
		fmt.Fprintf(&sb, "description: %s\n", strings.ReplaceAll(d, "\n", " "))
	}
	if tr := strings.TrimSpace(p.Triggers); tr != "" {
		fmt.Fprintf(&sb, "triggers: %s\n", tr)
	}
	sb.WriteString("enabled: true\n---\n\n")
	sb.WriteString(strings.TrimSpace(p.Content))
	sb.WriteString("\n")
	return sb.String()
}

// OutsideScope 实现 tools.ScopeChecker：工作区技能校验围栏，全局技能由显式 scope=global 单独处理。
func (t *SkillCreatorTool) OutsideScope(args json.RawMessage) bool {
	return t.OutsideScopeCtx(context.Background(), args)
}

// OutsideScopeCtx 实现 tools.ScopeCheckerCtx。
func (t *SkillCreatorTool) OutsideScopeCtx(ctx context.Context, args json.RawMessage) bool {
	var p skillCreateParams
	if err := json.Unmarshal(args, &p); err != nil {
		return true
	}
	if strings.EqualFold(strings.TrimSpace(p.Scope), "global") {
		return false
	}
	name := strings.TrimSpace(p.Name)
	if !skillNameRe.MatchString(name) {
		return false // 非法名会在 Execute 参数校验期被拒绝
	}
	return t.fs.outsidePathCtx(ctx, filepath.Join(".codeforge", "skills", name, "SKILL.md"))
}

// PreviewDiff 实现 tools.DiffProvider，审批时展示将写入的 SKILL.md 差异。
func (t *SkillCreatorTool) PreviewDiff(args json.RawMessage) (string, error) {
	return t.PreviewDiffCtx(context.Background(), args)
}

// PreviewDiffCtx 实现 tools.DiffProviderCtx。
func (t *SkillCreatorTool) PreviewDiffCtx(ctx context.Context, args json.RawMessage) (string, error) {
	var p skillCreateParams
	if err := json.Unmarshal(args, &p); err != nil {
		return "", err
	}
	p.Name = strings.TrimSpace(p.Name)
	if !skillNameRe.MatchString(p.Name) || strings.TrimSpace(p.Content) == "" {
		return "", errors.New("技能参数不完整，无法预览 diff")
	}
	if strings.EqualFold(strings.TrimSpace(p.Scope), "global") {
		old := ""
		if t.globalWriter != nil {
			old, _ = t.globalWriter.ReadGlobalSkillMarkdown(p.Name)
		}
		target := filepath.ToSlash(filepath.Join("~/.codeforge/skills", p.Name, "SKILL.md"))
		return UnifiedDiff(target, target, old, renderSkillMarkdown(p)), nil
	}
	if t.fs.noWorkspaceCtx(ctx) != nil {
		return "", errors.New("未选择工作区，无法预览 diff")
	}
	file, err := t.fs.ResolveCheckedCtx(ctx, filepath.Join(".codeforge", "skills", p.Name, "SKILL.md"))
	if err != nil {
		return "", err
	}
	old, _ := t.fs.backend().ReadFile(file)
	return UnifiedDiff(file, file, string(old), renderSkillMarkdown(p)), nil
}

// Execute 实现 tools.Tool。
func (t *SkillCreatorTool) Execute(ctx context.Context, args json.RawMessage) (*tools.ToolResult, error) {
	var p skillCreateParams
	if err := json.Unmarshal(args, &p); err != nil {
		return tools.Err("参数解析失败: %v", err), nil
	}
	p.Name = strings.TrimSpace(p.Name)
	scope := strings.ToLower(strings.TrimSpace(p.Scope))
	if scope == "" {
		scope = "workspace"
	}
	if scope != "workspace" && scope != "global" {
		return tools.Err("scope 仅支持 workspace 或 global"), nil
	}

	if scope == "global" {
		if !skillNameRe.MatchString(p.Name) {
			return tools.Err("技能名 %q 不合法：需为小写字母/数字/-/_ 组成（1-40 字符，字母开头）", p.Name), nil
		}
		if strings.TrimSpace(p.Content) == "" {
			return tools.Err("content（技能正文）不能为空"), nil
		}
		if t.globalWriter == nil {
			return tools.Err("全局技能目录未初始化，无法写入 global 技能"), nil
		}
		if _, err := t.globalWriter.WriteGlobalSkill(p.Name, p.DisplayName, p.Description, p.Triggers, p.Content, p.Files); err != nil {
			return tools.Err("写入全局技能失败: %v", err), nil
		}
		return tools.Ok(fmt.Sprintf("已保存用户级全局技能「%s」，跨工作区均可通过 @%s 或触发词唤起。", p.Name, p.Name)), nil
	}

	// 工作区写入守卫顺序与其它文件工具一致：先确认选了工作区，再解析路径。
	if t.fs.noWorkspaceCtx(ctx) != nil {
		return tools.Err("未选择工作区：请先在界面点击「选择工作区」后再创建技能"), nil
	}
	if !skillNameRe.MatchString(p.Name) {
		return tools.Err("技能名 %q 不合法：需为小写字母/数字/-/_ 组成（1-40 字符，字母开头）", p.Name), nil
	}
	if strings.TrimSpace(p.Content) == "" {
		return tools.Err("content（技能正文）不能为空"), nil
	}

	rendered := renderSkillMarkdown(p)

	dir, err := t.fs.ResolveCheckedCtx(ctx, filepath.Join(".codeforge", "skills", p.Name))
	if err != nil {
		return tools.Err("技能目录超出工作区: %v", err), nil
	}
	if err := t.fs.backend().MkdirAll(dir, 0o755); err != nil {
		return tools.Err("创建技能目录失败: %v", err), nil
	}
	file := filepath.Join(dir, "SKILL.md")

	action := "已创建技能"
	for _, s := range t.fs.Snapshots() {
		if s.Path == file {
			action = "已更新技能"
			break
		}
	}

	if err := t.skillWrite(ctx, file, []byte(rendered)); err != nil {
		var stale *tools.ErrStaleContent
		if errors.As(err, &stale) {
			return tools.Err("技能文件 %s 已被外部修改，或本会话还没读取过它。"+
				"请先 read_file 读取后再更新，或换一个技能名。", file), nil
		}
		return tools.Err("写入 SKILL.md 失败: %v", err), nil
	}

	// 写入可选附属资源文件（全部过围栏与原子写盘）。
	for rawRel, content := range p.Files {
		rel := strings.TrimSpace(strings.ReplaceAll(rawRel, "\\", "/"))
		if rel == "" || strings.HasPrefix(rel, "/") || strings.Contains(rel, "..") || strings.EqualFold(rel, "SKILL.md") {
			return tools.Err("非法附属资源路径: %s", rawRel), nil
		}
		dest, rerr := t.fs.ResolveCheckedCtx(ctx, filepath.Join(".codeforge", "skills", p.Name, filepath.FromSlash(rel)))
		if rerr != nil {
			return tools.Err("附属资源路径超出工作区: %v", rerr), nil
		}
		if merr := t.fs.backend().MkdirAll(filepath.Dir(dest), 0o755); merr != nil {
			return tools.Err("创建附属资源目录失败: %v", merr), nil
		}
		if werr := t.skillWrite(ctx, dest, []byte(content)); werr != nil {
			return tools.Err("写入附属资源 %s 失败: %v", rel, werr), nil
		}
	}

	return tools.Ok(fmt.Sprintf("%s「%s」，用户可通过 @%s 或触发词唤起。", action, p.Name, p.Name)), nil
}

// skillWrite 把技能正文写进 SKILL.md。
//
// 三件事必须在这里做完，缺一件就出问题：
//
//  1. 围栏：路径已由调用方 ResolveChecked 校验。
//  2. 撤销：走 casWrite + snapshot 才能压栈，用户点「撤销」才撤得掉。
//     技能写入后会立刻影响后续所有对话（@技能名 可唤起），
//     撤不掉是有实际后果的。
//  3. 原子：casWrite 内部落盘走 atomicWriteFile。裸 os.WriteFile 是
//     「打开→截断→写」，写一半被杀会留半截 SKILL.md，
//     而半截的技能文件会被当成合法技能加载。
//
// 顺序照 WriteFileTool：casWrite 返回写前内容 → 用它压快照 → 刷指纹。
// 三个动作缺一不可，少刷指纹会导致「创建 → 更新 → 更新」第二次被判成
// 「被外部修改」而永久锁死。
//
// 单独拆成函数是为了让「不许有裸 os.WriteFile / os.Stat / os.MkdirAll」
// 这条纪律能被 AST 断言稳定检查（见 skill_creator_guard_test.go）。
func (t *SkillCreatorTool) skillWrite(ctx context.Context, path string, data []byte) error {
	// 存在性探测：CAS 的 existed 参数需要它。
	// 用 Backend.Stat 而非 os.Stat —— 后端不知道就用本机路径，
	// 那正是分层要避免的事。
	existed := false
	if _, err := t.fs.backend().Stat(path); err == nil {
		existed = true
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	before, err := t.fs.casWrite(ctx, path, existed, data)
	if err != nil {
		return err
	}
	t.fs.snapshot(ctx, path, before, existed)
	t.fs.markReadSeen(ctx, path, data)
	return nil
}

// RegisterSkillCreator 注册 Skill Creator 插件的工具（仅在配置启用时调用）。
func RegisterSkillCreator(reg *tools.Registry, fs *FS) {
	reg.Register(NewSkillCreatorTool(fs))
}

var (
	_ tools.ScopeCheckerCtx = (*SkillCreatorTool)(nil)
	_ tools.DiffProviderCtx = (*SkillCreatorTool)(nil)
)
