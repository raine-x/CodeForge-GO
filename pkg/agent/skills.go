// skills.go 实现技能系统桥接：基于 pkg/skills 引擎提供四层加载、yaml.v3 完整 frontmatter、
// 参数化模板插值、渐进式披露（索引静态 + 命中正文动态 + 附属资源按需读）与全局技能读写。
package agent

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"codeforge/pkg/skills"
)

// Skill 是一个已解析的技能（向后兼容既有字段，并扩展层级/参数/资源/模型与工具提示）。
type Skill struct {
	Name        string
	DisplayName string // 展示名（@ 面板/菜单用；缺省回退 Name）
	Description string
	Triggers    []string
	TriggerSpec skills.TriggerSpec
	Args        []skills.ArgSpec
	ModelHint   string
	ToolAllow   []string
	Resources   []string
	Metadata    map[string]any
	Enabled     bool
	Body        string // frontmatter 之后的正文指令
	Scope       skills.Scope
	Dir         string
	Path        string
}

func fromEngineSkill(sk skills.Skill) Skill {
	return Skill{
		Name:        sk.Name,
		DisplayName: sk.DisplayName,
		Description: sk.Description,
		Triggers:    sk.Triggers,
		TriggerSpec: sk.TriggerSpec,
		Args:        sk.Args,
		ModelHint:   sk.ModelHint,
		ToolAllow:   sk.ToolAllow,
		Resources:   sk.Resources,
		Metadata:    sk.Metadata,
		Enabled:     sk.Enabled,
		Body:        sk.Body,
		Scope:       sk.Scope,
		Dir:         sk.Dir,
		Path:        sk.Path,
	}
}

func toEngineSkill(sk Skill) skills.Skill {
	return skills.Skill{
		Name:        sk.Name,
		DisplayName: sk.DisplayName,
		Description: sk.Description,
		Triggers:    sk.Triggers,
		TriggerSpec: sk.TriggerSpec,
		Args:        sk.Args,
		ModelHint:   sk.ModelHint,
		ToolAllow:   sk.ToolAllow,
		Resources:   sk.Resources,
		Metadata:    sk.Metadata,
		Enabled:     sk.Enabled,
		Body:        sk.Body,
		Scope:       sk.Scope,
		Dir:         sk.Dir,
		Path:        sk.Path,
	}
}

// SetSkillEngine 装配四层技能引擎（main.go 注入）。
func (a *Agent) SetSkillEngine(eng *skills.Engine) {
	a.rtMu.Lock()
	a.skillEngine = eng
	a.rtMu.Unlock()
}

// SkillEngine 返回当前绑定的技能引擎（未注入时为 nil）。
func (a *Agent) SkillEngine() *skills.Engine {
	a.rtMu.RLock()
	defer a.rtMu.RUnlock()
	return a.skillEngine
}

// ReadSkillResource 实现 builtin.SkillResourceReader：安全读取目标技能目录下的附属资源。
func (a *Agent) ReadSkillResource(skillName, relPath string) (string, error) {
	return a.readSkillResourceIn(a.WorkDir(), skillName, relPath)
}

// ReadSkillResourceCtx 实现 builtin.SkillResourceReaderCtx：按会话上下文工作区读取技能附属资源。
func (a *Agent) ReadSkillResourceCtx(ctx context.Context, skillName, relPath string) (string, error) {
	return a.readSkillResourceIn(a.workDirFromCtx(ctx), skillName, relPath)
}

func (a *Agent) readSkillResourceIn(workDir, skillName, relPath string) (string, error) {
	eng := a.SkillEngine()
	if eng == nil {
		eng = &skills.Engine{GlobalDir: "", EnableCompat: false}
	}
	return eng.ReadResource(workDir, skillName, relPath)
}

// ReadGlobalSkillMarkdown 实现 builtin.GlobalSkillWriter 的只读预览部分。
func (a *Agent) ReadGlobalSkillMarkdown(name string) (string, bool) {
	eng := a.SkillEngine()
	if eng == nil || strings.TrimSpace(eng.GlobalDir) == "" {
		return "", false
	}
	data, err := os.ReadFile(filepath.Join(eng.GlobalDir, name, "SKILL.md"))
	if err != nil {
		return "", false
	}
	return string(data), true
}

// WriteGlobalSkill 实现 builtin.GlobalSkillWriter：在 ~/.codeforge/skills 创建/更新用户级全局技能。
func (a *Agent) WriteGlobalSkill(name, displayName, description, triggers, body string, extraFiles map[string]string) (string, error) {
	eng := a.SkillEngine()
	if eng == nil {
		eng = skills.NewEngine()
	}
	var kw []string
	for _, part := range strings.Split(triggers, ",") {
		if s := strings.TrimSpace(part); s != "" {
			kw = append(kw, s)
		}
	}
	sk := skills.Skill{
		Name:        name,
		DisplayName: displayName,
		Description: description,
		Triggers:    kw,
		TriggerSpec: skills.TriggerSpec{Keywords: kw},
		Enabled:     true,
		Body:        body,
	}
	return eng.SaveSkill(a.WorkDir(), skills.ScopeGlobal, sk, extraFiles)
}

// loadSkills 按四层引擎加载默认工作区技能；若未装配引擎（如隔离单测），退回纯工作区扫描。
func (a *Agent) loadSkills() []Skill {
	return a.loadSkillsIn(a.WorkDir())
}

// loadSkillsIn 按四层引擎加载指定工作区技能。
func (a *Agent) loadSkillsIn(workDir string) []Skill {
	var raw []skills.Skill
	if eng := a.SkillEngine(); eng != nil {
		raw = eng.Load(workDir)
	} else {
		raw = skills.LoadWorkspaceOnly(workDir)
	}
	if len(raw) == 0 {
		return nil
	}
	out := make([]Skill, 0, len(raw))
	for _, sk := range raw {
		out = append(out, fromEngineSkill(sk))
	}
	return out
}

// parseSkill 从文本解析 frontmatter 与正文（保留包内函数签名供单测复用）。
func parseSkill(text string) Skill {
	return fromEngineSkill(skills.Parse(text))
}

// skillIndexSection 生成技能索引段（常驻静态缓存区：名称+描述+触发词+参数名）。
func skillIndexSection(list []Skill) string {
	enabled := filterEnabled(list)
	if len(enabled) == 0 {
		return ""
	}
	var sb strings.Builder
	sb.WriteString("## 可用技能\n用户消息提及以下技能（@技能名 或 触发词）时按需遵循；未提及则不使用：\n")
	for _, sk := range enabled {
		fmt.Fprintf(&sb, "- %s", sk.Name)
		if sk.Description != "" {
			fmt.Fprintf(&sb, "：%s", sk.Description)
		}
		var extras []string
		if len(sk.Triggers) > 0 {
			extras = append(extras, "触发词："+strings.Join(sk.Triggers, "、"))
		}
		if len(sk.Args) > 0 {
			names := make([]string, 0, len(sk.Args))
			for _, arg := range sk.Args {
				if arg.Required {
					names = append(names, arg.Name+"*")
				} else {
					names = append(names, arg.Name)
				}
			}
			extras = append(extras, "参数："+strings.Join(names, ", "))
		}
		if len(extras) > 0 {
			fmt.Fprintf(&sb, "（%s）", strings.Join(extras, "；"))
		}
		sb.WriteString("\n")
	}
	return sb.String()
}

// skillSections 返回当轮注入的技能段落：索引 + 命中的技能正文。
func (a *Agent) skillSections(userInput string) []string {
	var secs []string
	if idx := a.skillIndexOnly(); idx != "" {
		secs = append(secs, idx)
	}
	secs = append(secs, a.skillMatchedSections(userInput)...)
	return secs
}

// skillIndexOnly 仅返回常驻技能索引段（适合放入静态可缓存系统提示）。
func (a *Agent) skillIndexOnly() string {
	return a.skillIndexOnlyIn(a.WorkDir())
}

func (a *Agent) skillIndexOnlyIn(workDir string) string {
	list := a.loadSkillsIn(workDir)
	if len(list) == 0 {
		return ""
	}
	return skillIndexSection(list)
}

// matchedSkills 返回本轮用户输入命中的所有已启用技能。
func (a *Agent) matchedSkills(userInput string) []Skill {
	return a.matchedSkillsIn(a.WorkDir(), userInput)
}

func (a *Agent) matchedSkillsIn(workDir, userInput string) []Skill {
	list := a.loadSkillsIn(workDir)
	if len(list) == 0 || strings.TrimSpace(userInput) == "" {
		return nil
	}
	var out []Skill
	for _, sk := range filterEnabled(list) {
		if skills.Matches(toEngineSkill(sk), userInput, nil) {
			out = append(out, sk)
		}
	}
	return out
}

// skillMatchedSections 仅返回本轮命中的技能正文（含 {{arg}} 展开与附属资源清单，属动态段）。
func (a *Agent) skillMatchedSections(userInput string) []string {
	return a.skillMatchedSectionsIn(a.WorkDir(), userInput)
}

func (a *Agent) skillMatchedSectionsIn(workDir, userInput string) []string {
	matched := a.matchedSkillsIn(workDir, userInput)
	if len(matched) == 0 {
		return nil
	}
	secs := make([]string, 0, len(matched))
	for _, sk := range matched {
		body := skills.RenderBody(toEngineSkill(sk), userInput)
		var sb strings.Builder
		sb.WriteString("## 技能：" + sk.Name + "\n")
		sb.WriteString(body)
		if len(sk.Resources) > 0 {
			sb.WriteString("\n\n- 附属参考资源（按需调用技能资源读取能力按路径取回）：" + strings.Join(sk.Resources, "、"))
		}
		secs = append(secs, sb.String())
	}
	return secs
}

func filterEnabled(list []Skill) []Skill {
	var out []Skill
	for _, s := range list {
		if s.Enabled {
			out = append(out, s)
		}
	}
	return out
}

// ListSkills 返回全部生效技能（REST 用）。
func (a *Agent) ListSkills() []Skill { return a.loadSkills() }

// ListSkillsIn 返回指定工作区下解析出的生效技能。
func (a *Agent) ListSkillsIn(workDir string) []Skill { return a.loadSkillsIn(workDir) }
