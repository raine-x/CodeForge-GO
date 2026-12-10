package skills

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

const (
	maxSkillZipBytes        = 5 * 1024 * 1024  // 压缩包上限 5 MiB
	maxSkillZipUncompressed = 10 * 1024 * 1024 // 解压后总字节上限 10 MiB（防 zip bomb）
	maxSkillZipEntries      = 64               // 最多允许 64 个文件条目
)

// ExportZip 将指定技能打包为标准 .zip 字节流（根目录为 <name>/SKILL.md 及附属资源）。
func (e *Engine) ExportZip(workDir, name string) ([]byte, error) {
	sk, ok := e.Find(workDir, name)
	if !ok {
		return nil, fmt.Errorf("技能不存在: %s", name)
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	addFile := func(rel string, data []byte) error {
		w, err := zw.Create(sk.Name + "/" + filepath.ToSlash(rel))
		if err != nil {
			return err
		}
		_, err = w.Write(data)
		return err
	}

	if sk.Scope == ScopeBuiltin && e.BuiltinFS != nil {
		root := sk.Dir
		err := fs.WalkDir(e.BuiltinFS, root, func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			rel := strings.TrimPrefix(p, root+"/")
			data, rerr := fs.ReadFile(e.BuiltinFS, p)
			if rerr != nil {
				return rerr
			}
			return addFile(rel, data)
		})
		if err != nil {
			_ = zw.Close()
			return nil, fmt.Errorf("打包内置技能失败: %w", err)
		}
	} else {
		rootReal, err := filepath.EvalSymlinks(sk.Dir)
		if err != nil {
			_ = zw.Close()
			return nil, fmt.Errorf("解析技能目录失败: %w", err)
		}
		var total int64
		err = filepath.WalkDir(rootReal, func(p string, d fs.DirEntry, werr error) error {
			if werr != nil {
				return werr
			}
			if d.IsDir() {
				if p != rootReal && strings.HasPrefix(d.Name(), ".") {
					return filepath.SkipDir
				}
				return nil
			}
			if d.Type()&os.ModeSymlink != 0 {
				return nil // 跳过符号链接，防外泄目录外文件
			}
			rel, rerr := filepath.Rel(rootReal, p)
			if rerr != nil {
				return rerr
			}
			if strings.HasPrefix(filepath.Base(rel), ".") {
				return nil
			}
			data, rerr := os.ReadFile(p)
			if rerr != nil {
				return rerr
			}
			total += int64(len(data))
			if total > maxSkillZipUncompressed {
				return fmt.Errorf("技能包总大小超过 %d MiB 上限", maxSkillZipUncompressed/(1024*1024))
			}
			return addFile(rel, data)
		})
		if err != nil {
			_ = zw.Close()
			return nil, fmt.Errorf("打包技能失败: %w", err)
		}
	}

	if err := zw.Close(); err != nil {
		return nil, fmt.Errorf("结束 zip 写入失败: %w", err)
	}
	return buf.Bytes(), nil
}

// ImportZip 安全校验并导入技能 .zip 包到目标层级（global 或 workspace）。
//
// 安全防线：
//   - 压缩包大小 <= 5 MiB、条目 <= 64、解压总字节 <= 10 MiB（防 zip bomb）；
//   - 拒绝任意符号链接条目、绝对路径、盘符前缀与 `..` 路径穿越；
//   - 必须包含合法 SKILL.md，且解析后的技能 slug 必须满足 SlugRe。
func (e *Engine) ImportZip(workDir string, scope Scope, zipBytes []byte) (*Skill, error) {
	if len(zipBytes) == 0 {
		return nil, fmt.Errorf("上传的技能压缩包为空")
	}
	if len(zipBytes) > maxSkillZipBytes {
		return nil, fmt.Errorf("技能压缩包超过 %d MiB 上限", maxSkillZipBytes/(1024*1024))
	}
	if _, err := e.scopeBaseDir(workDir, scope); err != nil {
		return nil, err
	}

	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return nil, fmt.Errorf("无效的 zip 文件: %w", err)
	}
	if len(zr.File) > maxSkillZipEntries {
		return nil, fmt.Errorf("技能包文件数超过上限（最多 %d 个）", maxSkillZipEntries)
	}

	// 读取全部文件并做路径安全清洗。
	rawFiles := make(map[string][]byte)
	var totalUncompressed int64
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if f.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("技能包不允许包含符号链接: %s", f.Name)
		}
		cleanRel, err := sanitizeResourceRelPath(f.Name)
		if err != nil {
			return nil, fmt.Errorf("技能包包含非法路径 %q: %w", f.Name, err)
		}
		rc, err := f.Open()
		if err != nil {
			return nil, fmt.Errorf("解压条目 %s 失败: %w", cleanRel, err)
		}
		limited := io.LimitReader(rc, maxSkillZipUncompressed-totalUncompressed+1)
		data, rerr := io.ReadAll(limited)
		_ = rc.Close()
		if rerr != nil {
			return nil, fmt.Errorf("读取条目 %s 失败: %w", cleanRel, rerr)
		}
		totalUncompressed += int64(len(data))
		if totalUncompressed > maxSkillZipUncompressed {
			return nil, fmt.Errorf("技能包解压后大小超过 %d MiB 上限", maxSkillZipUncompressed/(1024*1024))
		}
		rawFiles[cleanRel] = data
	}

	// 兼容两种打包布局：根目录直接放 SKILL.md，或统一包在一层 <slug>/SKILL.md 下。
	prefix := ""
	mdKey := ""
	if _, ok := rawFiles["SKILL.md"]; ok {
		mdKey = "SKILL.md"
	} else {
		for k := range rawFiles {
			parts := strings.Split(k, "/")
			if len(parts) == 2 && parts[1] == "SKILL.md" {
				if mdKey != "" {
					return nil, fmt.Errorf("技能包中存在多个 SKILL.md，请每次只导入一个技能")
				}
				mdKey = k
				prefix = parts[0] + "/"
			}
		}
	}
	if mdKey == "" {
		return nil, fmt.Errorf("技能包中缺少 SKILL.md")
	}

	sk := Parse(string(rawFiles[mdKey]))
	if sk.Name == "" && prefix != "" {
		sk.Name = strings.TrimSuffix(prefix, "/")
	}
	if !SlugRe.MatchString(sk.Name) {
		return nil, fmt.Errorf("技能名 %q 不合法（需为小写字母/数字/-/_，1-40 字符）", sk.Name)
	}

	extra := make(map[string]string)
	for k, data := range rawFiles {
		if k == mdKey {
			continue
		}
		rel := k
		if prefix != "" {
			if !strings.HasPrefix(k, prefix) {
				return nil, fmt.Errorf("技能包条目 %q 不在统一顶层目录 %q 下", k, strings.TrimSuffix(prefix, "/"))
			}
			rel = strings.TrimPrefix(k, prefix)
		}
		if _, err := sanitizeResourceRelPath(rel); err != nil {
			return nil, err
		}
		extra[rel] = string(data)
	}

	mdPath, err := e.SaveSkill(workDir, scope, sk, extra)
	if err != nil {
		return nil, err
	}
	sk.Scope = scope
	sk.Path = mdPath
	sk.Dir = filepath.Dir(mdPath)
	sk.Resources = listDiskResources(sk.Dir)
	return &sk, nil
}
