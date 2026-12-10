package skills

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
)

func TestParserLegacyAndStructuredYAML(t *testing.T) {
	// 1) 兼容旧逗号触发词写法
	legacy := `---
name: legacy-review
display_name: 代码审查
description: 按规范审查变更
triggers: 审查, code review
enabled: true
---
审查第 1 步。`
	sk1 := Parse(legacy)
	if sk1.Name != "legacy-review" || len(sk1.Triggers) != 2 || sk1.Triggers[0] != "审查" {
		t.Fatalf("旧格式解析异常: %+v", sk1)
	}

	// 2) 新版结构化 YAML：regex/files triggers, args, model_hint, tool_allow, metadata
	modern := `---
name: release-check
display_name: 发布核查
description: 发布前自动化检查
triggers:
  keywords:
    - 发布检查
  regex:
    - "release\\s+v[0-9]+"
  files:
    - "Makefile"
args:
  - name: env
    required: true
    description: 目标环境
  - name: channel
    default: stable
model_hint: claude-sonnet-4
tool_allow:
  - read_file
  - grep_search
metadata:
  owner: platform
  tier: 1
---
准备发布到 {{env}}（通道 {{channel}}）。`

	sk2 := Parse(modern)
	if sk2.Name != "release-check" || sk2.ModelHint != "claude-sonnet-4" || len(sk2.ToolAllow) != 2 {
		t.Fatalf("结构化解析异常: %+v", sk2)
	}
	if sk2.Metadata["owner"] != "platform" {
		t.Fatalf("metadata 丢失: %+v", sk2.Metadata)
	}
	if !Matches(sk2, "准备 release v2.1", nil) {
		t.Error("正则触发词应命中")
	}
	if !Matches(sk2, "检查一下", []string{"/repo/Makefile"}) {
		t.Error("文件 glob 触发词应命中")
	}

	// 参数展开 + 默认值 + 缺失必填提示
	rendered := RenderBody(sk2, `@release-check env="prod"`)
	if !strings.Contains(rendered, "准备发布到 prod（通道 stable）") {
		t.Errorf("参数模板展开失败: %q", rendered)
	}
	missing := RenderBody(sk2, `@release-check`)
	if !strings.Contains(missing, "尚未提供") || !strings.Contains(missing, "env") {
		t.Errorf("缺失必填参数应提示: %q", missing)
	}
}

func TestFourTierLayeringAndPriorityOverride(t *testing.T) {
	globalDir := t.TempDir()
	workDir := t.TempDir()

	builtinFS := fstest.MapFS{
		"shared/SKILL.md":       &fstest.MapFile{Data: []byte("---\nname: shared\ndescription: from-builtin\n---\nbuiltin body")},
		"only-builtin/SKILL.md": &fstest.MapFile{Data: []byte("---\nname: only-builtin\ndescription: builtin\n---\nb")},
	}
	// Global 覆盖 shared，并新增 global-only
	_ = os.MkdirAll(filepath.Join(globalDir, "shared"), 0o755)
	_ = os.WriteFile(filepath.Join(globalDir, "shared", "SKILL.md"),
		[]byte("---\nname: shared\ndescription: from-global\n---\nglobal body"), 0o644)
	_ = os.MkdirAll(filepath.Join(globalDir, "global-only"), 0o755)
	_ = os.WriteFile(filepath.Join(globalDir, "global-only", "SKILL.md"),
		[]byte("---\nname: global-only\ndescription: g\n---\ng"), 0o644)

	// Compat (.claude/skills) 新增 compat-skill 并覆盖 shared
	_ = os.MkdirAll(filepath.Join(workDir, ".claude", "skills", "compat-skill"), 0o755)
	_ = os.WriteFile(filepath.Join(workDir, ".claude", "skills", "compat-skill", "SKILL.md"),
		[]byte("---\nname: compat-skill\ndescription: claude\n---\nc"), 0o644)

	// Workspace 覆盖 shared（最高优先级）
	_ = os.MkdirAll(filepath.Join(workDir, ".codeforge", "skills", "shared"), 0o755)
	_ = os.WriteFile(filepath.Join(workDir, ".codeforge", "skills", "shared", "SKILL.md"),
		[]byte("---\nname: shared\ndescription: from-workspace\n---\nworkspace body"), 0o644)

	eng := &Engine{GlobalDir: globalDir, BuiltinFS: builtinFS, EnableCompat: true}
	list := eng.Load(workDir)
	if len(list) != 4 {
		t.Fatalf("期望合并 4 个技能，实际 %d: %+v", len(list), list)
	}
	shared, ok := eng.Find(workDir, "shared")
	if !ok || shared.Scope != ScopeWorkspace || shared.Description != "from-workspace" {
		t.Fatalf("workspace 应覆盖更低层级同名技能，实际 %+v", shared)
	}
	if c, ok := eng.Find(workDir, "compat-skill"); !ok || c.Scope != ScopeCompat {
		t.Fatalf("应识别 .claude/skills 兼容目录，实际 %+v", c)
	}
}

func TestReadResourceBlocksTraversalAndSymlinkEscape(t *testing.T) {
	workDir := t.TempDir()
	outsideFile := filepath.Join(t.TempDir(), "secret.txt")
	_ = os.WriteFile(outsideFile, []byte("TOP_SECRET"), 0o644)

	eng := &Engine{GlobalDir: t.TempDir()}
	_, err := eng.SaveSkill(workDir, ScopeWorkspace, Skill{
		Name:        "sec-skill",
		Description: "安全测试",
		Enabled:     true,
		Body:        "正文",
	}, map[string]string{
		"references/checklist.md": "1. 检查边界",
	})
	if err != nil {
		t.Fatal(err)
	}

	// 正常读取附属资源
	got, err := eng.ReadResource(workDir, "sec-skill", "references/checklist.md")
	if err != nil || !strings.Contains(got, "检查边界") {
		t.Fatalf("正常读取附属资源失败: %q err=%v", got, err)
	}

	// 路径穿越拒绝
	for _, bad := range []string{"../secret.txt", "../../etc/passwd", "/etc/passwd", `C:\Windows\win.ini`} {
		if _, err := eng.ReadResource(workDir, "sec-skill", bad); err == nil {
			t.Errorf("非法路径 %q 必须被拒绝", bad)
		}
	}

	// 若系统允许创建符号链接，验证软链逃逸被拦截
	linkPath := filepath.Join(workDir, ".codeforge", "skills", "sec-skill", "references", "escape.txt")
	if err := os.Symlink(outsideFile, linkPath); err == nil {
		if _, rerr := eng.ReadResource(workDir, "sec-skill", "references/escape.txt"); rerr == nil {
			t.Fatal("指向技能目录外部的符号链接必须被拒绝")
		}
	}
}

func TestExportAndImportZipRoundTripAndSecurity(t *testing.T) {
	workDir := t.TempDir()
	globalDir := t.TempDir()
	eng := &Engine{GlobalDir: globalDir}

	_, err := eng.SaveSkill(workDir, ScopeWorkspace, Skill{
		Name:        "pack-demo",
		DisplayName: "打包示例",
		Description: "测试导入导出",
		Triggers:    []string{"打包"},
		Enabled:     true,
		Body:        "执行打包步骤",
	}, map[string]string{
		"references/guide.md": "指南内容",
	})
	if err != nil {
		t.Fatal(err)
	}

	zipData, err := eng.ExportZip(workDir, "pack-demo")
	if err != nil || len(zipData) == 0 {
		t.Fatalf("ExportZip 失败: %v", err)
	}

	// 导入到 global 层级
	imported, err := eng.ImportZip(workDir, ScopeGlobal, zipData)
	if err != nil {
		t.Fatalf("ImportZip 失败: %v", err)
	}
	if imported.Name != "pack-demo" || imported.Scope != ScopeGlobal || len(imported.Resources) != 1 {
		t.Fatalf("导入结果异常: %+v", imported)
	}

	// 构造含 ../ 路径穿越的恶意 zip：必须拒绝
	var badBuf bytes.Buffer
	zw := zip.NewWriter(&badBuf)
	w1, _ := zw.Create("evil/SKILL.md")
	_, _ = w1.Write([]byte("---\nname: evil\n---\nhi"))
	w2, _ := zw.Create("../../evil.txt")
	_, _ = w2.Write([]byte("pwn"))
	_ = zw.Close()

	if _, err := eng.ImportZip(workDir, ScopeGlobal, badBuf.Bytes()); err == nil {
		t.Fatal("包含 ../ 路径穿越的 zip 包必须被拒绝")
	}
}
