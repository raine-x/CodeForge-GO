package agent

import (
	"codeforge/pkg/llm"
	"context"
	"slices"
	"strings"
)

type phoneRouteKey struct{}

// WithPhoneTools 只限制本轮工具声明，不授予执行权限。
func WithPhoneTools(ctx context.Context, names []string) context.Context {
	return context.WithValue(ctx, phoneRouteKey{}, slices.Clone(names))
}
func phoneToolsFrom(ctx context.Context) []string {
	names, _ := ctx.Value(phoneRouteKey{}).([]string)
	return names
}

func routeTool(name, input string, names []string) bool {
	short, phone := strings.CutPrefix(name, "phone.")
	if !phone {
		return true
	}
	if names != nil {
		return slices.Contains(names, short)
	}
	// 旧客户端会在用户输入后追加包含 @phone 的能力说明。
	raw, _, _ := strings.Cut(input, "【CodeForge 客户端渲染能力】")
	return strings.Contains(strings.ToLower(raw), "@phone") || strings.Contains(raw, "操控手机") || strings.Contains(raw, "手机操控")
}

// 按发送时的定义还原名称。并发请求可能已经重建了注册表的 wire 映射。
func resolveTurnNames(turn *llm.AssistantTurn, defs []llm.ToolDef) {
	if turn == nil {
		return
	}
	for i, call := range turn.ToolCalls {
		for _, def := range defs {
			if def.Name == call.Name && def.LocalName != "" {
				turn.ToolCalls[i].Name = def.LocalName
				break
			}
		}
	}
}
