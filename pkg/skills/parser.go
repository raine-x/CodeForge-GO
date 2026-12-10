// Package skills 提供技能引擎 v2：四层分层加载、yaml.v3 完整 frontmatter、
// 参数化模板插值、安全附属资源读取与 .zip 导入导出。
package skills

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"

	"gopkg.in/yaml.v3"
)

// Scope 表示技能来源层级（优先级：Builtin < Global < Compat < Workspace）。
type Scope string

const (
	ScopeBuiltin   Scope = "builtin"
	ScopeGlobal    Scope = "global"
	ScopeCompat    Scope = "compat"
	ScopeWorkspace Scope = "workspace"
)

// SlugRe 限制技能目录名为安全标识符，彻底阻断路径穿越。
var SlugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,39}$`)

// ArgSpec 定义技能的一个声明式参数。
type ArgSpec struct {
	Name        string `yaml:"name" json:"name"`
	Description string `yaml:"description,omitempty" json:"description,omitempty"`
	Required    bool   `yaml:"required,omitempty" json:"required,omitempty"`
	Default     string `yaml:"default,omitempty" json:"default,omitempty"`
}

// TriggerSpec 支持三种 frontmatter 写法：
//  1. 兼容旧逗号字符串：triggers: 审查, code review
//  2. 字符串数组：triggers: [审查, code review]
//  3. 结构化对象：triggers: { keywords: [...], regex: [...], files: [...] }
type TriggerSpec struct {
	Keywords []string `yaml:"keywords,omitempty" json:"keywords,omitempty"`
	Regex    []string `yaml:"regex,omitempty" json:"regex,omitempty"`
	Files    []string `yaml:"files,omitempty" json:"files,omitempty"`
}

// UnmarshalYAML 实现对旧逗号字符串、数组与结构化对象三种写法的无损兼容。
func (t *TriggerSpec) UnmarshalYAML(value *yaml.Node) error {
	switch value.Kind {
	case yaml.ScalarNode:
		var raw string
		if err := value.Decode(&raw); err != nil {
			return err
		}
		for _, part := range strings.Split(raw, ",") {
			if s := strings.TrimSpace(part); s != "" {
				t.Keywords = append(t.Keywords, s)
			}
		}
		return nil
	case yaml.SequenceNode:
		var list []string
		if err := value.Decode(&list); err != nil {
			return err
		}
		for _, part := range list {
			if s := strings.TrimSpace(part); s != "" {
				t.Keywords = append(t.Keywords, s)
			}
		}
		return nil
	case yaml.MappingNode:
		type rawTrigger struct {
			Keywords []string `yaml:"keywords"`
			Regex    []string `yaml:"regex"`
			Files    []string `yaml:"files"`
		}
		var rt rawTrigger
		if err := value.Decode(&rt); err != nil {
			return err
		}
		t.Keywords = cleanStrings(rt.Keywords)
		t.Regex = cleanStrings(rt.Regex)
		t.Files = cleanStrings(rt.Files)
		return nil
	default:
		return nil
	}
}

// Skill 表示一条已解析的技能定义。
type Skill struct {
	Name        string         `json:"name"`
	DisplayName string         `json:"display_name,omitempty"`
	Description string         `json:"description,omitempty"`
	Triggers    []string       `json:"triggers,omitempty"` // 扁平关键词列表（兼容既有接口与前端 @ 面板）
	TriggerSpec TriggerSpec    `json:"trigger_spec"`
	Args        []ArgSpec      `json:"args,omitempty"`
	ModelHint   string         `json:"model_hint,omitempty"`
	ToolAllow   []string       `json:"tool_allow,omitempty"`
	Resources   []string       `json:"resources,omitempty"`
	Metadata    map[string]any `json:"metadata,omitempty"`
	Enabled     bool           `json:"enabled"`
	Body        string         `json:"body"`
	Scope       Scope          `json:"scope"`
	Dir         string         `json:"dir,omitempty"`
	Path        string         `json:"path,omitempty"`
}

type frontmatterDoc struct {
	Name        string         `yaml:"name"`
	DisplayName string         `yaml:"display_name"`
	Description string         `yaml:"description"`
	Triggers    TriggerSpec    `yaml:"triggers"`
	Args        []ArgSpec      `yaml:"args"`
	ModelHint   string         `yaml:"model_hint"`
	ToolAllow   []string       `yaml:"tool_allow"`
	Metadata    map[string]any `yaml:"metadata"`
	Enabled     *bool          `yaml:"enabled"`
}

// Parse 解析 SKILL.md 的 YAML frontmatter 与正文（无 frontmatter 时整体作为正文）。
func Parse(raw string) Skill {
	sk := Skill{Enabled: true}
	text := strings.TrimSpace(strings.ReplaceAll(raw, "\r\n", "\n"))
	if !strings.HasPrefix(text, "---") {
		sk.Body = text
		return sk
	}
	restAfterOpen := text[3:]
	if strings.HasPrefix(restAfterOpen, "\n") {
		restAfterOpen = restAfterOpen[1:]
	}
	end := strings.Index(restAfterOpen, "\n---")
	if end < 0 {
		sk.Body = text
		return sk
	}
	fmText := restAfterOpen[:end]
	body := restAfterOpen[end+4:]
	sk.Body = strings.TrimSpace(body)

	var doc frontmatterDoc
	if err := yaml.Unmarshal([]byte(fmText), &doc); err == nil {
		sk.Name = strings.TrimSpace(doc.Name)
		sk.DisplayName = strings.TrimSpace(doc.DisplayName)
		sk.Description = strings.TrimSpace(doc.Description)
		sk.TriggerSpec = doc.Triggers
		sk.Triggers = append([]string(nil), doc.Triggers.Keywords...)
		sk.Args = doc.Args
		sk.ModelHint = strings.TrimSpace(doc.ModelHint)
		sk.ToolAllow = cleanStrings(doc.ToolAllow)
		sk.Metadata = doc.Metadata
		if doc.Enabled != nil {
			sk.Enabled = *doc.Enabled
		}
		return sk
	}

	// 宽容兜底：兼容历史手写 frontmatter 中未加引号的冒号等非标准 YAML 行。
	parseLegacyFrontmatter(fmText, &sk)
	return sk
}

func parseLegacyFrontmatter(fm string, sk *Skill) {
	for _, line := range strings.Split(fm, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		switch k {
		case "name":
			sk.Name = v
		case "display_name":
			sk.DisplayName = v
		case "description":
			sk.Description = v
		case "model_hint":
			sk.ModelHint = v
		case "triggers":
			for _, t := range strings.Split(v, ",") {
				if t = strings.TrimSpace(t); t != "" {
					sk.Triggers = append(sk.Triggers, t)
					sk.TriggerSpec.Keywords = append(sk.TriggerSpec.Keywords, t)
				}
			}
		case "enabled":
			sk.Enabled = !strings.EqualFold(v, "false")
		}
	}
}

// RenderMarkdown 将 Skill 序列化为规范 YAML frontmatter + 正文的 SKILL.md 文本。
func RenderMarkdown(sk Skill) (string, error) {
	en := sk.Enabled
	doc := frontmatterDoc{
		Name:        strings.TrimSpace(sk.Name),
		DisplayName: strings.TrimSpace(sk.DisplayName),
		Description: strings.TrimSpace(sk.Description),
		Triggers:    sk.TriggerSpec,
		Args:        sk.Args,
		ModelHint:   strings.TrimSpace(sk.ModelHint),
		ToolAllow:   cleanStrings(sk.ToolAllow),
		Metadata:    sk.Metadata,
		Enabled:     &en,
	}
	if len(doc.Triggers.Keywords) == 0 && len(sk.Triggers) > 0 {
		doc.Triggers.Keywords = cleanStrings(sk.Triggers)
	}
	// 如果只有 keywords 且无 regex/files，用简洁字符串列表输出，更易人类阅读。
	fmMap := map[string]any{
		"name":    doc.Name,
		"enabled": en,
	}
	if doc.DisplayName != "" {
		fmMap["display_name"] = doc.DisplayName
	}
	if doc.Description != "" {
		fmMap["description"] = doc.Description
	}
	if len(doc.Triggers.Regex) > 0 || len(doc.Triggers.Files) > 0 {
		fmMap["triggers"] = doc.Triggers
	} else if len(doc.Triggers.Keywords) > 0 {
		fmMap["triggers"] = doc.Triggers.Keywords
	}
	if len(doc.Args) > 0 {
		fmMap["args"] = doc.Args
	}
	if doc.ModelHint != "" {
		fmMap["model_hint"] = doc.ModelHint
	}
	if len(doc.ToolAllow) > 0 {
		fmMap["tool_allow"] = doc.ToolAllow
	}
	if len(doc.Metadata) > 0 {
		fmMap["metadata"] = doc.Metadata
	}

	fmBytes, err := yaml.Marshal(fmMap)
	if err != nil {
		return "", fmt.Errorf("序列化技能 frontmatter 失败: %w", err)
	}
	var sb strings.Builder
	sb.WriteString("---\n")
	sb.Write(fmBytes)
	sb.WriteString("---\n\n")
	sb.WriteString(strings.TrimSpace(sk.Body))
	sb.WriteString("\n")
	return sb.String(), nil
}

// Matches 判断用户输入是否命中技能（支持 @name、关键词、正则与文件 glob）。
func Matches(sk Skill, userInput string, mentionedFiles []string) bool {
	if !sk.Enabled || strings.TrimSpace(userInput) == "" {
		return false
	}
	lower := strings.ToLower(userInput)
	if sk.Name != "" && strings.Contains(lower, "@"+strings.ToLower(sk.Name)) {
		return true
	}
	for _, kw := range sk.TriggerSpec.Keywords {
		if kw != "" && strings.Contains(lower, strings.ToLower(kw)) {
			return true
		}
	}
	for _, kw := range sk.Triggers {
		if kw != "" && strings.Contains(lower, strings.ToLower(kw)) {
			return true
		}
	}
	for _, pat := range sk.TriggerSpec.Regex {
		if pat == "" {
			continue
		}
		if re, err := regexp.Compile(pat); err == nil && re.MatchString(userInput) {
			return true
		}
	}
	if len(sk.TriggerSpec.Files) > 0 && len(mentionedFiles) > 0 {
		for _, f := range mentionedFiles {
			base := filepath.Base(f)
			slash := filepath.ToSlash(f)
			for _, g := range sk.TriggerSpec.Files {
				if ok, _ := filepath.Match(g, base); ok {
					return true
				}
				if ok, _ := filepath.Match(g, slash); ok {
					return true
				}
			}
		}
	}
	return false
}

var argKVRe = regexp.MustCompile(`([a-zA-Z_][a-zA-Z0-9_-]*)=("([^"]*)"|'([^']*)'|(\S+))`)

// ParseCallArgs 从用户输入中解析 `@skill k=v` 形式的参数键值对。
func ParseCallArgs(skillName, userInput string) map[string]string {
	out := map[string]string{}
	if strings.TrimSpace(userInput) == "" {
		return out
	}
	segment := userInput
	if skillName != "" {
		lower := strings.ToLower(userInput)
		needle := "@" + strings.ToLower(skillName)
		if idx := strings.Index(lower, needle); idx >= 0 {
			segment = userInput[idx+len(needle):]
		}
	}
	matches := argKVRe.FindAllStringSubmatch(segment, -1)
	for _, m := range matches {
		key := m[1]
		val := m[3]
		if val == "" {
			val = m[4]
		}
		if val == "" {
			val = m[5]
		}
		out[key] = val
	}
	return out
}

// RenderBody 将技能正文中的 `{{arg}}` 占位符按「调用传参 > 参数默认值」展开。
// 若存在缺失的必填参数，会在末尾附上提示要求模型先向用户确认。
func RenderBody(sk Skill, userInput string) string {
	vals := map[string]string{}
	for _, a := range sk.Args {
		if a.Name != "" && a.Default != "" {
			vals[a.Name] = a.Default
		}
	}
	for k, v := range ParseCallArgs(sk.Name, userInput) {
		vals[k] = v
	}

	body := sk.Body
	for k, v := range vals {
		body = strings.ReplaceAll(body, "{{"+k+"}}", v)
	}

	var missing []string
	for _, a := range sk.Args {
		if a.Required && strings.TrimSpace(vals[a.Name]) == "" {
			if a.Description != "" {
				missing = append(missing, fmt.Sprintf("%s（%s）", a.Name, a.Description))
			} else {
				missing = append(missing, a.Name)
			}
		}
	}
	if len(missing) > 0 {
		body += "\n\n[技能参数提示] 以下必填参数尚未提供：" + strings.Join(missing, "、") + "。若上下文中无法确定，请先向用户确认。"
	}
	return body
}

func cleanStrings(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}
