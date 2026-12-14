package builtin

import (
	"context"
	"encoding/json"
	"strings"

	"codeforge/pkg/tools"
)

// SkillResourceReader 抽象技能附属资源读取（由 Agent / skills.Engine 实现），
// 保持 pkg/tools/builtin 不出现任何直接 os.* 调用，严格遵守 layering_test.go 分层约束。
type SkillResourceReader interface {
	ReadSkillResource(skillName, relPath string) (string, error)
}

// SkillResourceReaderCtx 是 SkillResourceReader 的 context 感知扩展：跨工作区并发时按会话工作区查找技能。
type SkillResourceReaderCtx interface {
	ReadSkillResourceCtx(ctx context.Context, skillName, relPath string) (string, error)
}

// SkillResourceTool 允许模型按需读取技能目录下的附属参考文档与模板（渐进式披露）。
type SkillResourceTool struct {
	reader SkillResourceReader
}

// NewSkillResourceTool 构造 skill_read_resource 工具。
func NewSkillResourceTool(reader SkillResourceReader) *SkillResourceTool {
	return &SkillResourceTool{reader: reader}
}

func (t *SkillResourceTool) Name() string { return "skill_read_resource" }

func (t *SkillResourceTool) Metadata() tools.Metadata {
	return tools.Metadata{SideEffect: tools.SideEffectNone}
}

func (t *SkillResourceTool) Description() string {
	return "按需读取已加载技能目录内的附属参考文档或模板文件（例如 references/checklist.md）。" +
		"只读操作，严格限制在目标技能目录范围内。"
}

func (t *SkillResourceTool) InputSchema() json.RawMessage {
	return tools.NewSchema().
		Str("skill", "技能名称（英文 slug，如 code-review）", true).
		Str("path", "技能目录内的相对路径（如 references/checklist.md）", true).
		Build()
}

func (t *SkillResourceTool) Execute(ctx context.Context, args json.RawMessage) (*tools.ToolResult, error) {
	if t.reader == nil {
		return tools.Err("技能引擎未初始化"), nil
	}
	var p struct {
		Skill string `json:"skill"`
		Path  string `json:"path"`
	}
	if err := json.Unmarshal(args, &p); err != nil {
		return tools.Err("参数解析失败: %v", err), nil
	}
	skill := strings.TrimSpace(p.Skill)
	rel := strings.TrimSpace(p.Path)
	if skill == "" || rel == "" {
		return tools.Err("skill 与 path 均不能为空"), nil
	}
	var (
		content string
		err     error
	)
	if cr, ok := t.reader.(SkillResourceReaderCtx); ok {
		content, err = cr.ReadSkillResourceCtx(ctx, skill, rel)
	} else {
		content, err = t.reader.ReadSkillResource(skill, rel)
	}
	if err != nil {
		return tools.Err("%v", err), nil
	}
	return tools.Ok(map[string]any{
		"skill":   skill,
		"path":    rel,
		"content": content,
	}), nil
}

// RegisterSkillResource 注册只读技能资源读取工具。
func RegisterSkillResource(reg *tools.Registry, reader SkillResourceReader) {
	reg.Register(NewSkillResourceTool(reader))
}
