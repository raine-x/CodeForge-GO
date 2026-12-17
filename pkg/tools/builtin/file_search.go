package builtin

import "codeforge/pkg/backend"

// skipDirSet 构造当前跳目录集合的快照（供检索与目录遍历共用；完整检索工具实现位于 search.go）。
//
// 返回新 map 而不是共享 backend.DefaultSkipDirs：后端可能往里写
// （远程后端会追加自己的跳过项），共享会污染全局默认值。
func skipDirSet() map[string]bool {
	out := make(map[string]bool, len(backend.DefaultSkipDirs))
	for k, v := range backend.DefaultSkipDirs {
		out[k] = v
	}
	return out
}

// skipDir 判断是否跳过某些目录（供检索与遍历共用）。
func skipDir(name string) bool {
	switch name {
	case ".git", "node_modules", "dist", "vendor", ".idea", ".vscode", "__pycache__", ".codeforge":
		return true
	}
	return false
}
