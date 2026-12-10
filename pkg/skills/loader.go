package skills

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"
)

const (
	// skillsDirEnvKey 允许测试或外部部署覆盖用户级全局技能目录（缺省 ~/.codeforge/skills）。
	skillsDirEnvKey = "CODEFORGE_SKILLS_DIR"
	// maxResourceReadBytes 限制单次读取附属资源的最大字节数，避免超大文件撑爆上下文。
	maxResourceReadBytes = 256 * 1024
)

// DefaultGlobalDir 返回用户级全局技能目录（~/.codeforge/skills）。
func DefaultGlobalDir() string {
	if p := strings.TrimSpace(os.Getenv(skillsDirEnvKey)); p != "" {
		return p
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".codeforge", "skills")
}

// Engine 实现四层技能发现、覆盖、CRUD 与安全附属资源读取。
type Engine struct {
	GlobalDir    string
	BuiltinFS    fs.FS
	EnableCompat bool
}

// NewEngine 构造带默认全局目录与兼容目录扫描的技能引擎。
func NewEngine() *Engine {
	return &Engine{
		GlobalDir:    DefaultGlobalDir(),
		EnableCompat: true,
	}
}

// LoadWorkspaceOnly 仅扫描工作区 `.codeforge/skills/`（用于无引擎注入的隔离单测回退）。
func LoadWorkspaceOnly(workDir string) []Skill {
	e := &Engine{GlobalDir: "", EnableCompat: false}
	return e.Load(workDir)
}

// Load 按优先级合并四层技能：Builtin < Global < Compat < Workspace（高优先级同名覆盖低优先级）。
func (e *Engine) Load(workDir string) []Skill {
	byName := make(map[string]Skill)
	add := func(sk Skill) {
		key := strings.ToLower(strings.TrimSpace(sk.Name))
		if key == "" {
			return
		}
		byName[key] = sk
	}

	// 1) Builtin（最低优先级）
	if e != nil && e.BuiltinFS != nil {
		for _, sk := range scanEmbedFS(e.BuiltinFS) {
			add(sk)
		}
	}

	// 2) Global (~/.codeforge/skills)
	if e != nil && strings.TrimSpace(e.GlobalDir) != "" {
		for _, sk := range scanDiskDir(e.GlobalDir, ScopeGlobal) {
			add(sk)
		}
	}

	// 3) Compat (<workDir>/.claude/skills 与 .agents/skills)
	wd := strings.TrimSpace(workDir)
	if e != nil && e.EnableCompat && wd != "" {
		for _, rel := range []string{
			filepath.Join(".claude", "skills"),
			filepath.Join(".agents", "skills"),
		} {
			for _, sk := range scanDiskDir(filepath.Join(wd, rel), ScopeCompat) {
				add(sk)
			}
		}
	}

	// 4) Workspace (<workDir>/.codeforge/skills，最高优先级)
	if wd != "" {
		for _, sk := range scanDiskDir(filepath.Join(wd, ".codeforge", "skills"), ScopeWorkspace) {
			add(sk)
		}
	}

	out := make([]Skill, 0, len(byName))
	for _, sk := range byName {
		out = append(out, sk)
	}
	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out
}

// Find 按技能名查找当前最高优先级的生效技能。
func (e *Engine) Find(workDir, name string) (Skill, bool) {
	target := strings.ToLower(strings.TrimSpace(name))
	if target == "" {
		return Skill{}, false
	}
	for _, sk := range e.Load(workDir) {
		if strings.EqualFold(sk.Name, target) {
			return sk, true
		}
	}
	return Skill{}, false
}

// ReadResource 安全读取指定技能目录下的附属资源文件（严格防 .. 与符号链接越界）。
func (e *Engine) ReadResource(workDir, skillName, relPath string) (string, error) {
	sk, ok := e.Find(workDir, skillName)
	if !ok {
		return "", fmt.Errorf("未找到技能: %s", skillName)
	}
	rel, err := sanitizeResourceRelPath(relPath)
	if err != nil {
		return "", err
	}

	if sk.Scope == ScopeBuiltin && e.BuiltinFS != nil {
		full := strings.TrimPrefix(filepath.ToSlash(filepath.Join(sk.Dir, rel)), "./")
		data, err := fs.ReadFile(e.BuiltinFS, full)
		if err != nil {
			return "", fmt.Errorf("读取内置技能资源失败: %w", err)
		}
		return validateResourceText(data, rel)
	}

	if sk.Dir == "" {
		return "", fmt.Errorf("技能 %s 缺少目录信息", sk.Name)
	}
	rootReal, err := filepath.EvalSymlinks(sk.Dir)
	if err != nil {
		return "", fmt.Errorf("解析技能目录失败: %w", err)
	}
	candidate := filepath.Join(rootReal, filepath.FromSlash(rel))
	targetReal, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		return "", fmt.Errorf("读取技能资源 %s 失败: %w", rel, err)
	}
	if !isWithinDir(rootReal, targetReal) {
		return "", fmt.Errorf("路径越出技能目录边界，已拒绝访问: %s", relPath)
	}
	st, err := os.Stat(targetReal)
	if err != nil {
		return "", fmt.Errorf("读取技能资源失败: %w", err)
	}
	if st.IsDir() {
		return "", fmt.Errorf("目标 %s 是目录而非文件", rel)
	}
	if st.Size() > maxResourceReadBytes {
		return "", fmt.Errorf("技能资源 %s 超过 %d KiB 上限（当前 %d 字节）", rel, maxResourceReadBytes/1024, st.Size())
	}
	data, err := os.ReadFile(targetReal)
	if err != nil {
		return "", fmt.Errorf("读取技能资源失败: %w", err)
	}
	return validateResourceText(data, rel)
}

// SaveSkill 在指定层级（global 或 workspace）创建或更新技能及附属资源文件（原子写盘）。
func (e *Engine) SaveSkill(workDir string, scope Scope, sk Skill, extraFiles map[string]string) (string, error) {
	sk.Name = strings.TrimSpace(sk.Name)
	if !SlugRe.MatchString(sk.Name) {
		return "", fmt.Errorf("技能名 %q 不合法：需为小写字母/数字/-/_ 组成（1-40 字符）", sk.Name)
	}
	if strings.TrimSpace(sk.Body) == "" {
		return "", fmt.Errorf("技能正文不能为空")
	}
	baseDir, err := e.scopeBaseDir(workDir, scope)
	if err != nil {
		return "", err
	}
	skillDir := filepath.Join(baseDir, sk.Name)
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		return "", fmt.Errorf("创建技能目录失败: %w", err)
	}

	rendered, err := RenderMarkdown(sk)
	if err != nil {
		return "", err
	}
	mdPath := filepath.Join(skillDir, "SKILL.md")
	if err := atomicWriteFile(mdPath, []byte(rendered), 0o644); err != nil {
		return "", fmt.Errorf("写入 SKILL.md 失败: %w", err)
	}

	for rawRel, content := range extraFiles {
		rel, err := sanitizeResourceRelPath(rawRel)
		if err != nil {
			return "", fmt.Errorf("附属资源路径 %q 无效: %w", rawRel, err)
		}
		if strings.EqualFold(rel, "SKILL.md") {
			continue
		}
		dest := filepath.Join(skillDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return "", fmt.Errorf("创建附属资源目录失败: %w", err)
		}
		if err := atomicWriteFile(dest, []byte(content), 0o644); err != nil {
			return "", fmt.Errorf("写入附属资源 %s 失败: %w", rel, err)
		}
	}
	return mdPath, nil
}

// SetEnabled 切换指定层级技能的 enabled 状态并原子写回 SKILL.md。
func (e *Engine) SetEnabled(workDir string, scope Scope, name string, enabled bool) error {
	name = strings.TrimSpace(name)
	if !SlugRe.MatchString(name) {
		return fmt.Errorf("无效技能名: %s", name)
	}
	if scope == "" {
		if found, ok := e.Find(workDir, name); ok {
			scope = found.Scope
		} else {
			return fmt.Errorf("技能不存在: %s", name)
		}
	}
	baseDir, err := e.scopeBaseDir(workDir, scope)
	if err != nil {
		return err
	}
	mdPath := filepath.Join(baseDir, name, "SKILL.md")
	data, err := os.ReadFile(mdPath)
	if err != nil {
		return fmt.Errorf("读取技能文件失败: %w", err)
	}
	sk := Parse(string(data))
	if sk.Name == "" {
		sk.Name = name
	}
	sk.Enabled = enabled
	rendered, err := RenderMarkdown(sk)
	if err != nil {
		return err
	}
	return atomicWriteFile(mdPath, []byte(rendered), 0o644)
}

// DeleteSkill 删除指定层级（global 或 workspace）下的技能目录。
func (e *Engine) DeleteSkill(workDir string, scope Scope, name string) error {
	name = strings.TrimSpace(name)
	if !SlugRe.MatchString(name) {
		return fmt.Errorf("无效技能名: %s", name)
	}
	if scope == "" {
		if found, ok := e.Find(workDir, name); ok {
			scope = found.Scope
		} else {
			return fmt.Errorf("技能不存在: %s", name)
		}
	}
	baseDir, err := e.scopeBaseDir(workDir, scope)
	if err != nil {
		return err
	}
	target := filepath.Join(baseDir, name)
	if _, err := os.Stat(target); err != nil {
		return fmt.Errorf("技能不存在: %s", name)
	}
	return os.RemoveAll(target)
}

func (e *Engine) scopeBaseDir(workDir string, scope Scope) (string, error) {
	switch scope {
	case ScopeWorkspace, "":
		wd := strings.TrimSpace(workDir)
		if wd == "" {
			return "", fmt.Errorf("未选择工作区，无法操作工作区技能")
		}
		return filepath.Join(wd, ".codeforge", "skills"), nil
	case ScopeGlobal:
		if e == nil || strings.TrimSpace(e.GlobalDir) == "" {
			return "", fmt.Errorf("全局技能目录不可用")
		}
		return e.GlobalDir, nil
	default:
		return "", fmt.Errorf("不支持修改 %s 层级技能（仅支持 workspace / global）", scope)
	}
}

func scanDiskDir(root string, scope Scope) []Skill {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	var out []Skill
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		dir := filepath.Join(root, ent.Name())
		mdPath := filepath.Join(dir, "SKILL.md")
		data, err := os.ReadFile(mdPath)
		if err != nil {
			continue
		}
		sk := Parse(string(data))
		if sk.Name == "" {
			sk.Name = ent.Name()
		}
		sk.Scope = scope
		sk.Dir = dir
		sk.Path = mdPath
		sk.Resources = listDiskResources(dir)
		out = append(out, sk)
	}
	return out
}

func scanEmbedFS(fsys fs.FS) []Skill {
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		return nil
	}
	var out []Skill
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		mdPath := ent.Name() + "/SKILL.md"
		data, err := fs.ReadFile(fsys, mdPath)
		if err != nil {
			continue
		}
		sk := Parse(string(data))
		if sk.Name == "" {
			sk.Name = ent.Name()
		}
		sk.Scope = ScopeBuiltin
		sk.Dir = ent.Name()
		sk.Path = "builtin://" + mdPath
		sk.Resources = listEmbedResources(fsys, ent.Name())
		out = append(out, sk)
	}
	return out
}

func listDiskResources(skillDir string) []string {
	var out []string
	_ = filepath.WalkDir(skillDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if p != skillDir && strings.HasPrefix(d.Name(), ".") {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			return nil // 不列出符号链接，避免误导模型读取区外文件
		}
		rel, rerr := filepath.Rel(skillDir, p)
		if rerr != nil {
			return nil
		}
		slash := filepath.ToSlash(rel)
		if strings.EqualFold(slash, "SKILL.md") || strings.HasPrefix(filepath.Base(slash), ".") {
			return nil
		}
		out = append(out, slash)
		return nil
	})
	sort.Strings(out)
	return out
}

func listEmbedResources(fsys fs.FS, dir string) []string {
	var out []string
	_ = fs.WalkDir(fsys, dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		rel := strings.TrimPrefix(p, dir+"/")
		if rel == p || strings.EqualFold(rel, "SKILL.md") {
			return nil
		}
		out = append(out, rel)
		return nil
	})
	sort.Strings(out)
	return out
}

func sanitizeResourceRelPath(raw string) (string, error) {
	s := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if s == "" {
		return "", fmt.Errorf("资源路径不能为空")
	}
	if strings.HasPrefix(s, "/") || filepath.IsAbs(raw) || strings.Contains(s, ":") {
		return "", fmt.Errorf("资源路径必须是相对路径，不允许绝对路径: %s", raw)
	}
	cleaned := filepath.ToSlash(filepath.Clean(s))
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.Contains(cleaned, "/../") {
		return "", fmt.Errorf("资源路径不允许向上穿越目录: %s", raw)
	}
	return cleaned, nil
}

func isWithinDir(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	slash := filepath.ToSlash(rel)
	return slash != ".." && !strings.HasPrefix(slash, "../")
}

func validateResourceText(data []byte, rel string) (string, error) {
	if len(data) > maxResourceReadBytes {
		return "", fmt.Errorf("技能资源 %s 超过 %d KiB 上限", rel, maxResourceReadBytes/1024)
	}
	if !utf8.Valid(data) {
		return "", fmt.Errorf("技能资源 %s 不是可读 UTF-8 文本文件", rel)
	}
	return string(data), nil
}

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".skill-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}
