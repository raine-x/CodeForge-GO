package agent

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"

	"codeforge/pkg/llm"
	"codeforge/pkg/tools"
)

// failureGuard 仅在一次 runLoop 内存活。只比较连续的单工具步骤，
// 混合批中可能有有效进展，不根据并发工具的完成顺序做判断。
type failureGuard struct {
	last  [sha256.Size]byte
	count int
}

func (g *failureGuard) observe(tc llm.ToolCall, res *tools.ToolResult) {
	code, _ := res.Metadata["exit_code"].(int)
	if res.Success && (tc.Name != "run_command" || code == 0) {
		*g = failureGuard{}
		return
	}
	// 参数对象的字段顺序和空白不应影响匹配。保留大整数的原值。
	var args any
	dec := json.NewDecoder(bytes.NewReader(tc.Input))
	dec.UseNumber()
	if dec.Decode(&args) != nil {
		args = string(tc.Input)
	}
	// 不纳入耗时、调用 ID 等每轮都会变化的元数据。只持有摘要。
	data, err := json.Marshal([]any{tc.Name, args, res.Success, code, res.Error, res.Data})
	if err != nil {
		*g = failureGuard{}
		return
	}
	sum := sha256.Sum256(data)
	if sum != g.last {
		g.last = sum
		g.count = 0
	}
	g.count++
}

func (g *failureGuard) feedback(name string) (string, error) {
	switch g.count {
	case 2:
		return fmt.Sprintf("%s 连续两次以相同参数失败，请检查原因后再执行。", name), nil
	case 3:
		return fmt.Sprintf("%s 已连续三次返回相同失败结果，请改变方法或先收集新信息。", name), nil
	case 5:
		return "", fmt.Errorf("%s 使用相同参数连续失败 5 次，已停止本轮。请调整指令或检查工具输出后继续", name)
	}
	return "", nil
}
