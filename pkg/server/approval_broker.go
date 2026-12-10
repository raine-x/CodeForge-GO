package server

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"codeforge/pkg/tools"
)

// ---------------------------------------------------------------------------
// WebSocket Origin 校验（严格同源 + 回环互通，支持局域网 host）
// ---------------------------------------------------------------------------

// checkWSOrigin 校验 WebSocket 握手的 Origin 头。
//
// 规则（fail-closed）：
//   - 无 Origin（本地测试 / 非浏览器客户端）：放行；
//   - Origin 非合法 http/https URL：拒绝；
//   - Origin.Host 与 r.Host 大小写不敏感完全相等：放行（原生支持 0.0.0.0 / 局域网 IP 访问）；
//   - Origin 与 r.Host 的主机名均属于本机回环地址（localhost / 127.0.0.1 / ::1）：放行
//     （兼容浏览器从 localhost 访问 127.0.0.1 等常见本机组合，但不接受 evil-localhost.com）。
func checkWSOrigin(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false
	}
	reqHost := strings.TrimSpace(r.Host)
	if reqHost != "" && strings.EqualFold(u.Host, reqHost) {
		return true
	}
	// 仅在 Origin 主机与请求主机均为严格回环主机时放行跨 host 组合。
	return isLoopbackHost(u.Hostname()) && (reqHost == "" || isLoopbackHost(hostOnly(reqHost)))
}

func hostOnly(hostport string) string {
	h, _, err := net.SplitHostPort(hostport)
	if err == nil {
		return h
	}
	return strings.Trim(hostport, "[]")
}

func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(strings.Trim(host, "[]")))
	if h == "localhost" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

// ---------------------------------------------------------------------------
// Server 级 HITL 审批托管中心（刷新页面 / 切换标签页不丢未决审批）
// ---------------------------------------------------------------------------

type pendingApproval struct {
	id        string
	sessionID string
	payload   map[string]any
	ch        chan bool
	createdAt time.Time
}

// ApprovalBroker 统一托管所有 WebSocket 客户端连接与未决 HITL 审批。
//
// 相比挂在单个 wsClient 上的旧 wsApprover：
//   - 页面刷新或重连后，未决审批不会丢失，重连即刻自动补推；
//   - 并行运行多个会话时，每个审批通过 ForSession(sessionID) 严格绑定来源会话，不会串号；
//   - 多标签页同时打开时，一端决议后广播 hitl_resolved，另一端立即收起卡片。
type ApprovalBroker struct {
	mu      sync.RWMutex
	clients map[*wsClient]struct{}
	pending map[string]*pendingApproval
	next    atomic.Int64
}

// NewApprovalBroker 构造服务端审批与连接托管中心。
func NewApprovalBroker() *ApprovalBroker {
	return &ApprovalBroker{
		clients: make(map[*wsClient]struct{}),
		pending: make(map[string]*pendingApproval),
	}
}

// RegisterClient 登记一个活跃的 WebSocket 客户端。
func (b *ApprovalBroker) RegisterClient(c *wsClient) {
	if b == nil || c == nil {
		return
	}
	b.mu.Lock()
	b.clients[c] = struct{}{}
	b.mu.Unlock()
}

// UnregisterClient 移除断开的 WebSocket 客户端。
func (b *ApprovalBroker) UnregisterClient(c *wsClient) {
	if b == nil || c == nil {
		return
	}
	b.mu.Lock()
	delete(b.clients, c)
	b.mu.Unlock()
}

// ClientCount 返回当前在线的 WebSocket 客户端数量。
func (b *ApprovalBroker) ClientCount() int {
	if b == nil {
		return 0
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	return len(b.clients)
}

// Broadcast 向全部在线 WebSocket 客户端广播一帧。
// 快照连接集合后在锁外写入，避免慢连接阻塞 broker 锁。
func (b *ApprovalBroker) Broadcast(v any) {
	if b == nil {
		return
	}
	b.mu.RLock()
	targets := make([]*wsClient, 0, len(b.clients))
	for c := range b.clients {
		targets = append(targets, c)
	}
	b.mu.RUnlock()
	for _, c := range targets {
		c.send(v)
	}
}

// ForSession 返回绑定到指定会话的 tools.Approver 视图。
func (b *ApprovalBroker) ForSession(sessionID string) tools.Approver {
	return &sessionApprover{broker: b, sessionID: sessionID}
}

type sessionApprover struct {
	broker    *ApprovalBroker
	sessionID string
}

func (a *sessionApprover) RequestApproval(ctx context.Context, req tools.ApprovalRequest) (bool, error) {
	return a.broker.RequestApprovalFor(ctx, a.sessionID, req)
}

// RequestApprovalFor 登记未决审批，广播 hitl_request，并阻塞等待人工决议或取消。
func (b *ApprovalBroker) RequestApprovalFor(ctx context.Context, sessionID string, req tools.ApprovalRequest) (bool, error) {
	if sessionID == "" {
		if scope, ok := tools.SessionFrom(ctx); ok && scope.SessionID != "" {
			sessionID = scope.SessionID
		}
	}
	id := fmt.Sprintf("ap_%d", b.next.Add(1))
	payload := map[string]any{
		"type":          "hitl_request",
		"approval_id":   id,
		"session_id":    sessionID,
		"tool":          req.Tool,
		"action":        req.Action,
		"reason":        req.Reason,
		"detail":        req.Detail,
		"diff":          req.Diff,
		"subagent_id":   req.SubagentID,
		"subagent_mode": req.SubagentMode,
	}
	pa := &pendingApproval{
		id:        id,
		sessionID: sessionID,
		payload:   payload,
		ch:        make(chan bool, 1),
		createdAt: time.Now(),
	}

	b.mu.Lock()
	b.pending[id] = pa
	b.mu.Unlock()

	resolved := false
	resolvedVal := false
	defer func() {
		b.mu.Lock()
		delete(b.pending, id)
		b.mu.Unlock()
		b.Broadcast(map[string]any{
			"type":        "hitl_resolved",
			"approval_id": id,
			"session_id":  sessionID,
			"approved":    resolved && resolvedVal,
			"cancelled":   !resolved,
		})
	}()

	b.Broadcast(payload)

	select {
	case approved := <-pa.ch:
		resolved = true
		resolvedVal = approved
		return approved, nil
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

// Resolve 提交人工审批决策（可来自任意重连后的标签页）。
func (b *ApprovalBroker) Resolve(approvalID string, approved bool) bool {
	if b == nil || approvalID == "" {
		return false
	}
	b.mu.RLock()
	pa, ok := b.pending[approvalID]
	b.mu.RUnlock()
	if !ok {
		return false
	}
	select {
	case pa.ch <- approved:
		return true
	default:
		return false
	}
}

// HasPending 判断指定会话是否存在未决审批。
func (b *ApprovalBroker) HasPending(sessionID string) bool {
	if b == nil || sessionID == "" {
		return false
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	for _, pa := range b.pending {
		if pa.sessionID == sessionID {
			return true
		}
	}
	return false
}

// PendingAll 返回当前全部未决审批的推送帧副本（用于 WS 重连补推）。
func (b *ApprovalBroker) PendingAll() []map[string]any {
	if b == nil {
		return nil
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	out := make([]map[string]any, 0, len(b.pending))
	for _, pa := range b.pending {
		out = append(out, cloneMap(pa.payload))
	}
	return out
}

// PendingFor 返回指定会话当前全部未决审批的推送帧副本。
func (b *ApprovalBroker) PendingFor(sessionID string) []map[string]any {
	if b == nil || sessionID == "" {
		return nil
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	var out []map[string]any
	for _, pa := range b.pending {
		if pa.sessionID == sessionID {
			out = append(out, cloneMap(pa.payload))
		}
	}
	return out
}

func cloneMap(src map[string]any) map[string]any {
	if src == nil {
		return nil
	}
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

// ---------------------------------------------------------------------------
// 按会话单调递增事件序号环形缓冲（断线重连按 last_seq 补放）
// ---------------------------------------------------------------------------

const (
	defaultEventRingSize   = 512
	defaultEventMaxSession = 64
)

type seqEvent struct {
	seq   int64
	frame any
}

type sessionEventRing struct {
	nextSeq  int64
	items    []seqEvent
	lastUsed time.Time
}

// EventLog 保存每个会话最近的 WS 事件流帧及单调递增的 event_seq。
// 有界淘汰（按会话数与单会话条数双上限），避免内存无限增长。
type EventLog struct {
	mu          sync.Mutex
	ringSize    int
	maxSessions int
	sessions    map[string]*sessionEventRing
}

// NewEventLog 构造默认容量的会话事件环形缓冲。
func NewEventLog() *EventLog {
	return &EventLog{
		ringSize:    defaultEventRingSize,
		maxSessions: defaultEventMaxSession,
		sessions:    make(map[string]*sessionEventRing),
	}
}

// NextSeq 为会话分配下一个单调递增序号（从 1 开始）。
func (l *EventLog) NextSeq(sessionID string) int64 {
	if l == nil || sessionID == "" {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	r := l.ensureLocked(sessionID)
	r.nextSeq++
	r.lastUsed = time.Now()
	return r.nextSeq
}

// Record 将已赋序号的事件帧写入会话缓冲。
func (l *EventLog) Record(sessionID string, seq int64, frame any) {
	if l == nil || sessionID == "" || seq <= 0 {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	r := l.ensureLocked(sessionID)
	r.items = append(r.items, seqEvent{seq: seq, frame: frame})
	if len(r.items) > l.ringSize {
		excess := len(r.items) - l.ringSize
		copy(r.items, r.items[excess:])
		r.items = r.items[:l.ringSize]
	}
	r.lastUsed = time.Now()
}

// LatestSeq 返回会话当前最大事件序号（无记录时返回 0）。
func (l *EventLog) LatestSeq(sessionID string) int64 {
	if l == nil || sessionID == "" {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	r, ok := l.sessions[sessionID]
	if !ok {
		return 0
	}
	return r.nextSeq
}

// ReplayAfter 返回 seq > lastSeq 的全部缓存帧。
// 当 lastSeq 早于缓冲窗口最老一条的前序时，gap 为 true，提示调用方回退拉取全量 history。
func (l *EventLog) ReplayAfter(sessionID string, lastSeq int64) (frames []any, gap bool) {
	if l == nil || sessionID == "" {
		return nil, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	r, ok := l.sessions[sessionID]
	if !ok || len(r.items) == 0 {
		if ok && r.nextSeq > lastSeq && lastSeq > 0 {
			return nil, true
		}
		return nil, false
	}
	if lastSeq > 0 && lastSeq < r.items[0].seq-1 {
		gap = true
	}
	for _, it := range r.items {
		if it.seq > lastSeq {
			frames = append(frames, it.frame)
		}
	}
	return frames, gap
}

func (l *EventLog) ensureLocked(sessionID string) *sessionEventRing {
	if r, ok := l.sessions[sessionID]; ok {
		return r
	}
	if len(l.sessions) >= l.maxSessions {
		var oldestID string
		var oldestTime time.Time
		for id, ring := range l.sessions {
			if oldestID == "" || ring.lastUsed.Before(oldestTime) {
				oldestID = id
				oldestTime = ring.lastUsed
			}
		}
		if oldestID != "" {
			delete(l.sessions, oldestID)
		}
	}
	r := &sessionEventRing{lastUsed: time.Now()}
	l.sessions[sessionID] = r
	return r
}
