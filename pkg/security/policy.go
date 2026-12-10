// Package security 实现动作安全策略引擎与审计日志。
package security

import (
	"regexp"
	"strings"
	"sync"

	"codeforge/config"
)

// Decision 是安全策略的三级判定结果。
type Decision string

const (
	// Allow 自动允许（只读 / 白名单操作）。
	Allow Decision = "allow"
	// Deny 禁止执行（命中黑名单政策）。
	Deny Decision = "deny"
	// Ask 需人工审批（潜在危险动作）。
	Ask Decision = "ask"
)

// Rule 是一条有序匹配的权限规则。Tools / Actions 为空表示匹配任意。
type Rule struct {
	Tools    []string
	Actions  []string
	Decision Decision
}

// builtinDenyPatterns 为内置危险命令黑名单，命中即强制 Deny，优先级最高。
var builtinDenyPatterns = []string{
	// 覆盖 rm -rf /、rm -r -f /、rm -rf / ; echo、bash -c 'rm -rf /'、rm -rf * 等变体
	`(?i)\brm\s+(?:-[a-zA-Z0-9-]+\s+)*(?:-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)[a-zA-Z]*|-[a-zA-Z]*r[a-zA-Z]*\s+-[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*\s+-[a-zA-Z]*r[a-zA-Z]*)(?:\s+--[a-zA-Z0-9-]+)*\s+(/\*?|\*)(?:$|[\s;&|'"])`,
	`(?i)--no-preserve-root\b`,
	`(?i)\bmkfs(\.[a-z0-9]+)?\b`,
	`(?i)\bformat\s+[a-z]:`,
	`(?i)\bdiskpart\b`,
	`(?i)\bshutdown\b`,
	`(?i)\breboot\b`,
	`(?i)\bhalt\b`,
	`(?i)\bdd\s+.*of=/dev/`,
	`(?i)>\s*/dev/sd[a-z]`,
	`(?i):\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:`, // fork bomb
	`(?i)\bdel\s+/[fsq]`,
	`(?i)\brmdir\s+/s`,
	`(?i)\bchmod\s+-R\s+777\s+/(?:$|[\s;&|'"])`,
	`(?i)\bchown\s+-R\s+\S+\s+/(?:$|[\s;&|'"])`,
	`(?i)\b(curl|wget)\b[^|;&]*\|\s*(ba|z|da)?sh\b`,
}

// 权限模式（前端「权限控制」四态）。
const (
	ModeReadOnly    = "readonly"     // 只读：只读工具放行，其余一律拒绝
	ModeAsk         = "ask"          // 请求：默认人工审批
	ModeAcceptEdits = "accept_edits" // 编辑自动放行：区内文件写入自动通过，命令/删除/越界仍审批
	ModeAuto        = "auto"         // 自主：默认放行（黑名单仍生效）
)

// Policy 是安全策略引擎。模式可在运行期热切换（Evaluate 并发读安全）。
type Policy struct {
	mu               sync.RWMutex
	mode             string
	defaultDecision  Decision
	autoReadOnly     bool
	askDefault       Decision // ask 模式的原始默认判定（切回时恢复）
	askAutoReadOnly  bool     // ask 模式的原始只读放行开关
	rules            []Rule
	denyPatterns     []*regexp.Regexp
	approvalRequired map[string]bool
	failClosed       bool     // 配置规则解析失败时强制拒绝（fail-closed）
	configErrors     []string // 配置编译失败详情（供诊断接口输出）
}

// NewPolicy 由配置构建策略引擎。
func NewPolicy(cfg config.SecurityConfig) *Policy {
	p := &Policy{
		defaultDecision:  normalizeDecision(cfg.DefaultDecision),
		autoReadOnly:     cfg.AutoApproveReadOnly,
		askDefault:       normalizeDecision(cfg.DefaultDecision),
		askAutoReadOnly:  cfg.AutoApproveReadOnly,
		approvalRequired: map[string]bool{},
	}
	p.SetMode(cfg.PermissionMode)
	for _, r := range cfg.Rules {
		p.rules = append(p.rules, Rule{
			Tools:    r.Tools,
			Actions:  r.Actions,
			Decision: normalizeDecision(r.Decision),
		})
	}
	patterns := append([]string{}, builtinDenyPatterns...)
	patterns = append(patterns, cfg.DenyPatterns...)
	for _, expr := range patterns {
		re, err := regexp.Compile(expr)
		if err != nil {
			// 策略规则解析失败必须 fail-closed，不得静默跳过。
			p.failClosed = true
			p.configErrors = append(p.configErrors, "黑名单正则无效 ("+expr+"): "+err.Error())
			continue
		}
		p.denyPatterns = append(p.denyPatterns, re)
	}
	return p
}

// ConfigErrors 返回策略配置编译失败的错误列表（正常为空）。
func (p *Policy) ConfigErrors() []string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	if len(p.configErrors) == 0 {
		return nil
	}
	out := make([]string, len(p.configErrors))
	copy(out, p.configErrors)
	return out
}

// Mode 返回当前权限模式（空值视为 ask）。
func (p *Policy) Mode() string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	if p.mode == "" {
		return ModeAsk
	}
	return p.mode
}

// SetMode 热切换权限模式：
//   - readonly：默认 Deny，仅只读工具放行；跳过配置规则与插件强制审批；
//   - accept_edits：只读与区内可逆写（SideEffect=write）自动放行，命令/删除/越界仍审批；
//   - auto：默认 Allow，除黑名单外全部自动通过，不弹任何审批；
//   - ask（默认）：按配置文件的原始 default_decision 与规则执行。
//
// 黑名单在任何模式下都生效。
func (p *Policy) SetMode(mode string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case ModeReadOnly:
		p.mode = ModeReadOnly
		p.defaultDecision = Deny
		p.autoReadOnly = true
	case ModeAcceptEdits:
		p.mode = ModeAcceptEdits
		p.defaultDecision = Ask
		p.autoReadOnly = true
	case ModeAuto:
		p.mode = ModeAuto
		p.defaultDecision = Allow
		p.autoReadOnly = true
	default:
		p.mode = ModeAsk
		// 回到配置文件的原始默认，避免上一个模式残留。
		p.defaultDecision = normalizeDecision(string(p.askDefault))
		p.autoReadOnly = p.askAutoReadOnly
	}
}

// Evaluate 对一次工具调用给出判定与理由（向后兼容入口）。
func (p *Policy) Evaluate(toolName, action, payload string, readOnly bool) (Decision, string) {
	effect := "external"
	if readOnly {
		effect = "none"
	}
	return p.EvaluateWithEffect(toolName, action, payload, effect)
}

// EvaluateWithEffect 结合调用方传入的副作用等级（none / write / external / destructive）判定策略。
func (p *Policy) EvaluateWithEffect(toolName, action, payload string, sideEffect string) (Decision, string) {
	subject := strings.TrimSpace(action)
	if subject == "" {
		subject = strings.TrimSpace(payload)
	}
	effect := strings.ToLower(strings.TrimSpace(sideEffect))
	readOnly := effect == "none"

	p.mu.RLock()
	mode := p.mode
	if mode == "" {
		mode = ModeAsk
	}
	failClosed := p.failClosed
	autoReadOnly, defaultDecision := p.autoReadOnly, p.defaultDecision
	rules, denyPatterns := p.rules, p.denyPatterns
	approvalRequired := p.approvalRequired[strings.ToLower(toolName)]
	p.mu.RUnlock()

	if failClosed {
		return Deny, "安全策略黑名单配置解析失败，已按 fail-closed 拒绝执行"
	}

	// 1) 黑名单强制 Deny（优先级最高，任何模式都不放行）
	for _, re := range denyPatterns {
		if re.MatchString(subject) || re.MatchString(payload) {
			return Deny, "命中危险操作黑名单：" + re.String()
		}
	}

	// 2) 自主模式：除黑名单外全部自动通过
	if mode == ModeAuto {
		return Allow, "自主模式自动放行"
	}

	// 3) 插件声明的强制审批工具
	if approvalRequired {
		return Ask, "插件安全策略要求人工审批"
	}

	// 4) 编辑自动放行模式：只读与可逆写（write）自动放行，external/destructive 仍人工审批
	if mode == ModeAcceptEdits {
		if effect == "none" || effect == "write" {
			return Allow, "编辑自动放行模式已允许该操作"
		}
		return Ask, "编辑自动放行模式下命令与破坏性操作仍需人工确认"
	}

	// 5) 有序规则匹配（只读模式跳过规则，防配置 Allow/Ask 绕过锁定）
	if mode != ModeReadOnly {
		for _, r := range rules {
			if matchAny(r.Tools, toolName) && matchAny(r.Actions, subject) {
				return r.Decision, "命中安全规则（该操作需要人工确认）"
			}
		}
	}

	// 6) 只读工具在开启自动放行时提升为 Allow
	if autoReadOnly && readOnly {
		return Allow, "只读操作自动放行"
	}

	return defaultDecision, "默认策略"
}

// RequireApproval 将若干工具标记为强制人工审批（供插件安全策略使用）。
func (p *Policy) RequireApproval(toolNames ...string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, n := range toolNames {
		if n != "" {
			p.approvalRequired[strings.ToLower(n)] = true
		}
	}
}

func matchAny(patterns []string, subject string) bool {
	if len(patterns) == 0 {
		return true
	}
	lower := strings.ToLower(subject)
	for _, p := range patterns {
		if p == "" {
			continue
		}
		if strings.EqualFold(p, subject) || strings.Contains(lower, strings.ToLower(p)) {
			return true
		}
	}
	return false
}

func normalizeDecision(s string) Decision {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "allow":
		return Allow
	case "deny":
		return Deny
	default:
		return Ask
	}
}
