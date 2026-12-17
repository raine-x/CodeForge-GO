package store

import (
	"context"
	"encoding/json"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"codeforge/pkg/llm"
)

// SearchFilter 控制全局检索的过滤与结果上限。
type SearchFilter struct {
	Query        string
	Workspace    string
	HasWorkspace bool
	Archived     string // "all"（默认）、"0"（仅未归档）、"1"（仅已归档）
	Limit        int    // 每类返回上限，<=0 时默认 50
	PerSession   int    // 单个会话内最多返回几条命中消息，<=0 时默认 3
}

// ProjectSearchHit 是项目（工作区）搜索命中项。
type ProjectSearchHit struct {
	Workspace       string
	WorkspaceName   string
	DisplayName     string
	LatestSessionID string
	SessionCount    int
	ActiveCount     int
	Archived        bool
	UpdatedAt       time.Time
	Score           int
}

// SessionSearchHit 是会话标题/标识搜索命中项。
type SessionSearchHit struct {
	SessionMetaRow
	Score int
}

// MessageSearchHit 是会话消息正文搜索命中项。
type MessageSearchHit struct {
	SessionID     string
	Seq           int
	Role          string
	Origin        string
	Workspace     string
	WorkspaceName string
	SessionTitle  string
	Snippet       string
	Archived      bool
	UpdatedAt     time.Time
	Score         int
}

// MemorySearchHit 是用户记忆搜索命中项。
type MemorySearchHit struct {
	MemoryRow
	WorkspaceName string
	Snippet       string
	Score         int
}

func (f SearchFilter) normalized() SearchFilter {
	f.Query = strings.TrimSpace(f.Query)
	switch strings.ToLower(strings.TrimSpace(f.Archived)) {
	case "0", "false", "active":
		f.Archived = "0"
	case "1", "true", "archived":
		f.Archived = "1"
	default:
		f.Archived = "all"
	}
	if f.Limit <= 0 {
		f.Limit = 50
	}
	if f.Limit > 100 {
		f.Limit = 100
	}
	if f.PerSession <= 0 {
		f.PerSession = 3
	}
	return f
}

// MatchQuery 对文本执行大小写不敏感匹配：优先完整短语，其次空格分词全命中。
func MatchQuery(text, query string) (int, bool) {
	q := strings.TrimSpace(query)
	if q == "" || strings.TrimSpace(text) == "" {
		return 0, false
	}
	tLower := strings.ToLower(text)
	qLower := strings.ToLower(q)
	if strings.Contains(tLower, qLower) {
		if tLower == qLower {
			return 100, true
		}
		if strings.HasPrefix(tLower, qLower) {
			return 90, true
		}
		return 80, true
	}
	terms := strings.Fields(qLower)
	if len(terms) > 1 {
		for _, term := range terms {
			if !strings.Contains(tLower, term) {
				return 0, false
			}
		}
		return 60, true
	}
	return 0, false
}

// ExtractSnippet 提取围绕首次命中词的紧凑单行摘录（按 rune 安全切片）。
func ExtractSnippet(text, query string, maxRunes int) string {
	clean := collapseWhitespace(text)
	if clean == "" {
		return ""
	}
	if maxRunes <= 0 {
		maxRunes = 140
	}
	runes := []rune(clean)
	if len(runes) <= maxRunes {
		return clean
	}

	matchRune, matchLen := locateQueryRune(clean, runes, query)
	if matchRune < 0 {
		return string(runes[:maxRunes]) + "…"
	}
	before := maxRunes / 3
	start := matchRune - before
	if start < 0 {
		start = 0
	}
	end := start + maxRunes
	if end < matchRune+matchLen && matchRune+matchLen-start <= maxRunes {
		end = matchRune + matchLen
	}
	if end > len(runes) {
		end = len(runes)
		start = end - maxRunes
		if start < 0 {
			start = 0
		}
	}
	var sb strings.Builder
	if start > 0 {
		sb.WriteString("…")
	}
	sb.WriteString(string(runes[start:end]))
	if end < len(runes) {
		sb.WriteString("…")
	}
	return sb.String()
}

func collapseWhitespace(s string) string {
	var sb strings.Builder
	sb.Grow(len(s))
	inSpace := true
	for _, r := range s {
		if unicode.IsSpace(r) {
			if !inSpace {
				sb.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		sb.WriteRune(r)
		inSpace = false
	}
	return strings.TrimSpace(sb.String())
}

func locateQueryRune(clean string, runes []rune, query string) (int, int) {
	q := strings.TrimSpace(query)
	if q == "" {
		return -1, 0
	}
	candidates := []string{strings.ToLower(q)}
	for _, term := range strings.Fields(strings.ToLower(q)) {
		if term != candidates[0] {
			candidates = append(candidates, term)
		}
	}
	cleanLower := strings.ToLower(clean)
	sameBytes := len(cleanLower) == len(clean)
	for _, needle := range candidates {
		if needle == "" {
			continue
		}
		needleRunes := utf8.RuneCountInString(needle)
		if sameBytes {
			if idx := strings.Index(cleanLower, needle); idx >= 0 {
				return utf8.RuneCountInString(clean[:idx]), needleRunes
			}
			continue
		}
		for i := range runes {
			if strings.HasPrefix(strings.ToLower(string(runes[i:])), needle) {
				return i, needleRunes
			}
		}
	}
	return -1, 0
}

// WorkspaceDisplayName 计算项目显示名：自定义名优先，否则路径末段，空工作区返回「新项目」。
func WorkspaceDisplayName(workspace, customName string) string {
	if name := strings.TrimSpace(customName); name != "" {
		return name
	}
	trimmed := strings.TrimRight(strings.TrimSpace(workspace), `/\`)
	if trimmed == "" {
		return "新项目"
	}
	if base := filepath.Base(trimmed); base != "" && base != "." && base != string(filepath.Separator) {
		return base
	}
	return trimmed
}

// SearchProjects 按项目显示名或工作区路径检索项目分组。
func (s *Store) SearchProjects(ctx context.Context, filter SearchFilter) ([]ProjectSearchHit, int, bool, error) {
	f := filter.normalized()
	if f.Query == "" {
		return nil, 0, false, nil
	}

	q := `SELECT s.id, s.workspace, COALESCE(n.name, ''), s.archived_at, s.updated_at
	        FROM sessions s
	        LEFT JOIN workspace_names n ON n.workspace = s.workspace`
	var args []any
	if f.HasWorkspace {
		q += ` WHERE s.workspace = ?`
		args = append(args, f.Workspace)
	}
	q += ` ORDER BY s.updated_at DESC, s.created_at DESC`

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, 0, false, err
	}
	defer rows.Close()

	type agg struct {
		workspace        string
		workspaceName    string
		totalCount       int
		activeCount      int
		archivedCount    int
		latestActiveID   string
		latestArchivedID string
		maxUpdated       int64
		maxActiveUpdated int64
		maxArchUpdated   int64
	}
	byWS := make(map[string]*agg)
	order := make([]*agg, 0, 16)
	for rows.Next() {
		if err := ctx.Err(); err != nil {
			return nil, 0, false, err
		}
		var sid, ws, wsName string
		var archivedAt, updatedAt int64
		if err := rows.Scan(&sid, &ws, &wsName, &archivedAt, &updatedAt); err != nil {
			return nil, 0, false, err
		}
		a, ok := byWS[ws]
		if !ok {
			a = &agg{workspace: ws, workspaceName: wsName}
			byWS[ws] = a
			order = append(order, a)
		} else if a.workspaceName == "" && wsName != "" {
			a.workspaceName = wsName
		}
		a.totalCount++
		if updatedAt > a.maxUpdated {
			a.maxUpdated = updatedAt
		}
		if archivedAt == 0 {
			a.activeCount++
			if a.latestActiveID == "" {
				a.latestActiveID = sid
			}
			if updatedAt > a.maxActiveUpdated {
				a.maxActiveUpdated = updatedAt
			}
		} else {
			a.archivedCount++
			if a.latestArchivedID == "" {
				a.latestArchivedID = sid
			}
			if updatedAt > a.maxArchUpdated {
				a.maxArchUpdated = updatedAt
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, 0, false, err
	}

	hits := make([]ProjectSearchHit, 0, len(order))
	for _, a := range order {
		var latestID string
		var cnt int
		var updated int64
		var isArchived bool
		switch f.Archived {
		case "0":
			if a.activeCount == 0 {
				continue
			}
			latestID = a.latestActiveID
			cnt = a.activeCount
			updated = a.maxActiveUpdated
		case "1":
			if a.archivedCount == 0 {
				continue
			}
			latestID = a.latestArchivedID
			cnt = a.archivedCount
			updated = a.maxArchUpdated
			isArchived = true
		default:
			cnt = a.totalCount
			updated = a.maxUpdated
			if a.activeCount > 0 {
				latestID = a.latestActiveID
			} else {
				latestID = a.latestArchivedID
				isArchived = true
			}
		}

		display := WorkspaceDisplayName(a.workspace, a.workspaceName)
		scoreName, okName := MatchQuery(display, f.Query)
		scorePath, okPath := MatchQuery(a.workspace, f.Query)
		if !okName && !okPath {
			continue
		}
		score := scoreName
		if okPath {
			pathScore := scorePath - 5
			if pathScore < 1 {
				pathScore = 1
			}
			if !okName || pathScore > score {
				score = pathScore
			}
		}
		hits = append(hits, ProjectSearchHit{
			Workspace:       a.workspace,
			WorkspaceName:   a.workspaceName,
			DisplayName:     display,
			LatestSessionID: latestID,
			SessionCount:    cnt,
			ActiveCount:     a.activeCount,
			Archived:        isArchived,
			UpdatedAt:       time.Unix(updated, 0),
			Score:           score,
		})
	}

	sort.Slice(hits, func(i, j int) bool {
		if hits[i].Score != hits[j].Score {
			return hits[i].Score > hits[j].Score
		}
		return hits[i].UpdatedAt.After(hits[j].UpdatedAt)
	})
	total := len(hits)
	truncated := total > f.Limit
	if truncated {
		hits = hits[:f.Limit]
	}
	return hits, total, truncated, nil
}

// SearchSessions 按会话标题或会话 ID 前缀检索会话元信息。
func (s *Store) SearchSessions(ctx context.Context, filter SearchFilter) ([]SessionSearchHit, int, bool, error) {
	f := filter.normalized()
	if f.Query == "" {
		return nil, 0, false, nil
	}

	q := `SELECT s.id, s.workspace, COALESCE(n.name, ''), s.title, s.model_id, s.created_at, s.updated_at,
	             s.archived_at, s.worked_ms, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS cnt
	        FROM sessions s
	        LEFT JOIN workspace_names n ON n.workspace = s.workspace
	       WHERE 1=1`
	var args []any
	switch f.Archived {
	case "0":
		q += ` AND s.archived_at = 0`
	case "1":
		q += ` AND s.archived_at > 0`
	}
	if f.HasWorkspace {
		q += ` AND s.workspace = ?`
		args = append(args, f.Workspace)
	}
	q += ` ORDER BY s.updated_at DESC`

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, 0, false, err
	}
	defer rows.Close()

	qLower := strings.ToLower(f.Query)
	hits := make([]SessionSearchHit, 0, 16)
	for rows.Next() {
		if err := ctx.Err(); err != nil {
			return nil, 0, false, err
		}
		var m SessionMetaRow
		var created, updated int64
		if err := rows.Scan(&m.ID, &m.Workspace, &m.WorkspaceName, &m.Title, &m.ModelID,
			&created, &updated, &m.ArchivedAt, &m.WorkedMS, &m.MessageCount); err != nil {
			return nil, 0, false, err
		}
		m.CreatedAt = time.Unix(created, 0)
		m.UpdatedAt = time.Unix(updated, 0)

		score, ok := MatchQuery(m.Title, f.Query)
		if !ok && len([]rune(qLower)) >= 4 && strings.HasPrefix(strings.ToLower(m.ID), qLower) {
			score = 75
			ok = true
		}
		if !ok {
			continue
		}
		hits = append(hits, SessionSearchHit{SessionMetaRow: m, Score: score})
	}
	if err := rows.Err(); err != nil {
		return nil, 0, false, err
	}

	sort.Slice(hits, func(i, j int) bool {
		if hits[i].Score != hits[j].Score {
			return hits[i].Score > hits[j].Score
		}
		return hits[i].UpdatedAt.After(hits[j].UpdatedAt)
	})
	total := len(hits)
	truncated := total > f.Limit
	if truncated {
		hits = hits[:f.Limit]
	}
	return hits, total, truncated, nil
}

// SearchMessages 在会话历史消息的文本块中检索关键字，跳过图片/视频二进制载荷。
func (s *Store) SearchMessages(ctx context.Context, filter SearchFilter) ([]MessageSearchHit, int, bool, error) {
	f := filter.normalized()
	if f.Query == "" {
		return nil, 0, false, nil
	}

	q := `SELECT m.session_id, m.seq, m.role, m.content, m.origin,
	             s.workspace, COALESCE(n.name, ''), s.title, s.archived_at, s.updated_at
	        FROM messages m
	        JOIN sessions s ON s.id = m.session_id
	        LEFT JOIN workspace_names n ON n.workspace = s.workspace
	       WHERE INSTR(m.content, '"text"') > 0`
	var args []any
	switch f.Archived {
	case "0":
		q += ` AND s.archived_at = 0`
	case "1":
		q += ` AND s.archived_at > 0`
	}
	if f.HasWorkspace {
		q += ` AND s.workspace = ?`
		args = append(args, f.Workspace)
	}
	for _, pat := range messageSearchLikePatterns(f.Query) {
		q += ` AND m.content LIKE ? ESCAPE '\'`
		args = append(args, pat)
	}
	q += ` ORDER BY s.updated_at DESC, m.seq DESC`

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, 0, false, err
	}
	defer rows.Close()

	scanCap := f.Limit * 5
	if scanCap < 250 {
		scanCap = 250
	}
	perSession := make(map[string]int)
	hits := make([]MessageSearchHit, 0, f.Limit)
	totalMatched := 0
	scanStopped := false

	for rows.Next() {
		if err := ctx.Err(); err != nil {
			return nil, 0, false, err
		}
		var sid, role, rawContent, origin, ws, wsName, title string
		var seq int
		var archivedAt, updatedAt int64
		if err := rows.Scan(&sid, &seq, &role, &rawContent, &origin, &ws, &wsName, &title, &archivedAt, &updatedAt); err != nil {
			return nil, 0, false, err
		}
		// 仅文本块参与会话内容搜索；纯工具结果 / base64 媒体行直接跳过反序列化。
		if !strings.Contains(rawContent, `"text"`) {
			continue
		}
		var blocks []llm.ContentBlock
		if err := json.Unmarshal([]byte(rawContent), &blocks); err != nil {
			continue
		}
		text := extractMessageText(blocks)
		if text == "" {
			continue
		}
		score, ok := MatchQuery(text, f.Query)
		if !ok {
			continue
		}
		totalMatched++
		if perSession[sid] >= f.PerSession {
			continue
		}
		perSession[sid]++
		hits = append(hits, MessageSearchHit{
			SessionID:     sid,
			Seq:           seq,
			Role:          role,
			Origin:        origin,
			Workspace:     ws,
			WorkspaceName: wsName,
			SessionTitle:  title,
			Snippet:       ExtractSnippet(text, f.Query, 140),
			Archived:      archivedAt > 0,
			UpdatedAt:     time.Unix(updatedAt, 0),
			Score:         score,
		})
		if len(hits) >= scanCap {
			scanStopped = true
			break
		}
	}
	if err := rows.Err(); err != nil {
		return nil, 0, false, err
	}

	sort.Slice(hits, func(i, j int) bool {
		if hits[i].Score != hits[j].Score {
			return hits[i].Score > hits[j].Score
		}
		if !hits[i].UpdatedAt.Equal(hits[j].UpdatedAt) {
			return hits[i].UpdatedAt.After(hits[j].UpdatedAt)
		}
		return hits[i].Seq > hits[j].Seq
	})
	truncated := scanStopped || len(hits) > f.Limit
	if len(hits) > f.Limit {
		hits = hits[:f.Limit]
	}
	return hits, totalMatched, truncated, nil
}

const maxMessageSearchPrefilterTerms = 16

// messageSearchLikePatterns 从查询提取可安全下推到 SQLite LIKE 的纯 ASCII 字面词模式。
//
// 仅下推不含 JSON 转义字符（" \ < > &）与控制字符的纯 ASCII 词，避免：
//   - Go json.Marshal 将 < > & 转义为 \u003c/\u003e/\u0026 导致漏查；
//   - SQLite LOWER()/LIKE 仅折叠 ASCII 大小写导致的非 ASCII 大小写漏查；
//   - LIKE 通配符 % _ 未转义导致的误匹配。
func messageSearchLikePatterns(query string) []string {
	terms := strings.Fields(strings.TrimSpace(query))
	if len(terms) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(terms))
	patterns := make([]string, 0, min(len(terms), maxMessageSearchPrefilterTerms))
	for _, term := range terms {
		if !isSafeSQLASCIITerm(term) {
			continue
		}
		key := strings.ToLower(term)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		patterns = append(patterns, "%"+escapeSQLLike(term)+"%")
		if len(patterns) >= maxMessageSearchPrefilterTerms {
			break
		}
	}
	return patterns
}

func isSafeSQLASCIITerm(term string) bool {
	if term == "" {
		return false
	}
	for i := 0; i < len(term); i++ {
		b := term[i]
		if b < 0x20 || b >= 0x7f {
			return false
		}
		switch b {
		case '"', '\\', '<', '>', '&':
			return false
		}
	}
	return true
}

func escapeSQLLike(s string) string {
	var sb strings.Builder
	sb.Grow(len(s))
	for i := 0; i < len(s); i++ {
		b := s[i]
		if b == '\\' || b == '%' || b == '_' {
			sb.WriteByte('\\')
		}
		sb.WriteByte(b)
	}
	return sb.String()
}

func extractMessageText(blocks []llm.ContentBlock) string {
	var parts []string
	for _, b := range blocks {
		if b.Type == llm.BlockText && strings.TrimSpace(b.Text) != "" {
			parts = append(parts, b.Text)
		}
	}
	return strings.Join(parts, "\n")
}

// SearchMemories 在用户记忆中检索关键字（支持全工作区或单工作区）。
func (s *Store) SearchMemories(ctx context.Context, filter SearchFilter) ([]MemorySearchHit, int, bool, error) {
	f := filter.normalized()
	if f.Query == "" {
		return nil, 0, false, nil
	}

	q := `SELECT m.id, m.workspace, COALESCE(n.name, ''), m.content, m.created_at, m.updated_at
	        FROM memories m
	        LEFT JOIN workspace_names n ON n.workspace = m.workspace`
	var args []any
	if f.HasWorkspace {
		q += ` WHERE m.workspace = ?`
		args = append(args, f.Workspace)
	}
	q += ` ORDER BY m.updated_at DESC, m.id DESC`

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, 0, false, err
	}
	defer rows.Close()

	hits := make([]MemorySearchHit, 0, 16)
	for rows.Next() {
		if err := ctx.Err(); err != nil {
			return nil, 0, false, err
		}
		var m MemoryRow
		var wsName string
		var created, updated int64
		if err := rows.Scan(&m.ID, &m.Workspace, &wsName, &m.Content, &created, &updated); err != nil {
			return nil, 0, false, err
		}
		m.CreatedAt = time.Unix(created, 0)
		m.UpdatedAt = time.Unix(updated, 0)
		score, ok := MatchQuery(m.Content, f.Query)
		if !ok {
			continue
		}
		hits = append(hits, MemorySearchHit{
			MemoryRow:     m,
			WorkspaceName: wsName,
			Snippet:       ExtractSnippet(m.Content, f.Query, 140),
			Score:         score,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, 0, false, err
	}

	sort.Slice(hits, func(i, j int) bool {
		if hits[i].Score != hits[j].Score {
			return hits[i].Score > hits[j].Score
		}
		return hits[i].UpdatedAt.After(hits[j].UpdatedAt)
	})
	total := len(hits)
	truncated := total > f.Limit
	if truncated {
		hits = hits[:f.Limit]
	}
	return hits, total, truncated, nil
}
