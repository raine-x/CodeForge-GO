package server

import (
	"context"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"codeforge/pkg/agent"
	"codeforge/pkg/store"
)

const (
	searchDefaultLimit        = 40
	searchMaxLimit            = 100
	searchMaxQueryRunes       = 500
	searchFileMaxWalk         = 5000
	searchFileTimeout         = 150 * time.Millisecond
	searchFileCacheTTL        = 2 * time.Second
	searchFileCacheMaxEntries = 8
)

type cachedWalkFile struct {
	name     string
	relSlash string
	fullPath string
}

type fileWalkCacheEntry struct {
	files     []cachedWalkFile
	truncated bool
	expiresAt time.Time
}

var searchTypeOrder = []string{"project", "session", "message", "memory", "skill", "file"}

var searchTypeRank = map[string]int{
	"project": 0,
	"session": 1,
	"message": 2,
	"memory":  3,
	"skill":   4,
	"file":    5,
}

type searchResultItem struct {
	Type          string     `json:"type"`
	ID            string     `json:"id"`
	Title         string     `json:"title"`
	Subtitle      string     `json:"subtitle,omitempty"`
	Snippet       string     `json:"snippet,omitempty"`
	Workspace     string     `json:"workspace,omitempty"`
	WorkspaceName string     `json:"workspace_name,omitempty"`
	SessionID     string     `json:"session_id,omitempty"`
	Seq           *int       `json:"seq,omitempty"`
	Role          string     `json:"role,omitempty"`
	Origin        string     `json:"origin,omitempty"`
	Archived      *bool      `json:"archived,omitempty"`
	MessageCount  *int       `json:"message_count,omitempty"`
	MemoryID      int64      `json:"memory_id,omitempty"`
	SkillName     string     `json:"skill_name,omitempty"`
	Scope         string     `json:"scope,omitempty"`
	Enabled       *bool      `json:"enabled,omitempty"`
	Path          string     `json:"path,omitempty"`
	FullPath      string     `json:"full_path,omitempty"`
	UpdatedAt     *time.Time `json:"updated_at,omitempty"`
	Score         int        `json:"score"`
}

// handleSearch 提供跨项目、会话、消息、记忆、技能与当前工作区文件的全局检索。
//
//	GET /api/search?q=关键字&types=session,message,...&workspace=...&archived=all|0|1&limit=40
func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}

	q := r.URL.Query()
	query := strings.TrimSpace(q.Get("q"))
	if query == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "q 不能为空"})
		return
	}
	if utf8.RuneCountInString(query) > searchMaxQueryRunes {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "搜索关键字过长（最多 500 字符）"})
		return
	}

	wantedTypes, typeSet, err := parseSearchTypes(q.Get("types"))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}

	archived, err := parseSearchArchived(q.Get("archived"))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}

	limit := searchDefaultLimit
	if rawLimit := strings.TrimSpace(q.Get("limit")); rawLimit != "" {
		n, convErr := strconv.Atoi(rawLimit)
		if convErr != nil || n <= 0 {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "limit 必须是正整数"})
			return
		}
		if n > searchMaxLimit {
			n = searchMaxLimit
		}
		limit = n
	}

	hasWS := q.Has("workspace")
	ws := strings.TrimSpace(q.Get("workspace"))
	if hasWS && ws != "" {
		ws = filepath.Clean(ws)
	}

	filter := store.SearchFilter{
		Query:        query,
		Workspace:    ws,
		HasWorkspace: hasWS,
		Archived:     archived,
		Limit:        limit,
		PerSession:   3,
	}

	hist := s.agent.History()
	buckets := make(map[string][]searchResultItem, len(wantedTypes))
	counts := make(map[string]int, len(wantedTypes))
	truncatedAny := false

	if typeSet["project"] {
		hits, total, trunc, err := hist.SearchProjects(r.Context(), filter)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "搜索项目", err)
			return
		}
		counts["project"] = total
		if trunc {
			truncatedAny = true
		}
		items := make([]searchResultItem, 0, len(hits))
		for _, h := range hits {
			arch := h.Archived
			t := h.UpdatedAt
			sub := h.Workspace
			if sub == "" {
				sub = "未绑定目录的临时项目"
			}
			items = append(items, searchResultItem{
				Type:          "project",
				ID:            h.Workspace,
				Title:         h.DisplayName,
				Subtitle:      sub,
				Snippet:       sub,
				Workspace:     h.Workspace,
				WorkspaceName: h.DisplayName,
				SessionID:     h.LatestSessionID,
				Archived:      &arch,
				UpdatedAt:     &t,
				Score:         h.Score,
			})
		}
		buckets["project"] = items
	}

	if typeSet["session"] {
		hits, total, trunc, err := hist.SearchSessions(r.Context(), filter)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "搜索会话", err)
			return
		}
		counts["session"] = total
		if trunc {
			truncatedAny = true
		}
		items := make([]searchResultItem, 0, len(hits))
		for _, h := range hits {
			title := strings.TrimSpace(h.Title)
			if title == "" {
				title = "未命名任务"
			}
			wsDisplay := store.WorkspaceDisplayName(h.Workspace, h.WorkspaceName)
			arch := h.ArchivedAt > 0
			cnt := h.MessageCount
			t := h.UpdatedAt
			items = append(items, searchResultItem{
				Type:          "session",
				ID:            h.ID,
				Title:         title,
				Subtitle:      wsDisplay,
				Snippet:       title,
				Workspace:     h.Workspace,
				WorkspaceName: wsDisplay,
				SessionID:     h.ID,
				Archived:      &arch,
				MessageCount:  &cnt,
				UpdatedAt:     &t,
				Score:         h.Score,
			})
		}
		buckets["session"] = items
	}

	if typeSet["message"] {
		hits, total, trunc, err := hist.SearchMessages(r.Context(), filter)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "搜索消息", err)
			return
		}
		counts["message"] = total
		if trunc {
			truncatedAny = true
		}
		items := make([]searchResultItem, 0, len(hits))
		for _, h := range hits {
			title := strings.TrimSpace(h.SessionTitle)
			if title == "" {
				title = "未命名任务"
			}
			wsDisplay := store.WorkspaceDisplayName(h.Workspace, h.WorkspaceName)
			seq := h.Seq
			arch := h.Archived
			t := h.UpdatedAt
			items = append(items, searchResultItem{
				Type:          "message",
				ID:            h.SessionID + ":" + strconv.Itoa(h.Seq),
				Title:         title,
				Subtitle:      wsDisplay + " · " + messageRoleLabel(h.Role, h.Origin),
				Snippet:       h.Snippet,
				Workspace:     h.Workspace,
				WorkspaceName: wsDisplay,
				SessionID:     h.SessionID,
				Seq:           &seq,
				Role:          h.Role,
				Origin:        h.Origin,
				Archived:      &arch,
				UpdatedAt:     &t,
				Score:         h.Score,
			})
		}
		buckets["message"] = items
	}

	// 记忆、技能与文件不存在归档状态；当调用方明确只查已归档（archived=1）时跳过。
	if archived != "1" {
		if typeSet["memory"] {
			hits, total, trunc, err := hist.SearchMemories(r.Context(), filter)
			if err != nil {
				writeErr(w, http.StatusInternalServerError, "搜索记忆", err)
				return
			}
			counts["memory"] = total
			if trunc {
				truncatedAny = true
			}
			items := make([]searchResultItem, 0, len(hits))
			for _, h := range hits {
				wsDisplay := store.WorkspaceDisplayName(h.Workspace, h.WorkspaceName)
				t := h.UpdatedAt
				items = append(items, searchResultItem{
					Type:          "memory",
					ID:            strconv.FormatInt(h.ID, 10),
					Title:         store.ExtractSnippet(h.Content, query, 60),
					Subtitle:      wsDisplay,
					Snippet:       h.Snippet,
					Workspace:     h.Workspace,
					WorkspaceName: wsDisplay,
					MemoryID:      h.ID,
					UpdatedAt:     &t,
					Score:         h.Score,
				})
			}
			buckets["memory"] = items
		}

		if typeSet["skill"] {
			items, total, trunc := s.searchSkills(query, hasWS, ws, limit)
			counts["skill"] = total
			if trunc {
				truncatedAny = true
			}
			buckets["skill"] = items
		}

		if typeSet["file"] {
			items, total, trunc := s.searchFiles(r.Context(), query, hasWS, ws, limit)
			counts["file"] = total
			if trunc {
				truncatedAny = true
			}
			buckets["file"] = items
		}
	} else {
		for _, k := range []string{"memory", "skill", "file"} {
			if typeSet[k] {
				counts[k] = 0
			}
		}
	}

	results, combinedTrunc := combineSearchBuckets(wantedTypes, buckets, limit)
	if combinedTrunc {
		truncatedAny = true
	}

	totalMatched := 0
	for _, t := range wantedTypes {
		totalMatched += counts[t]
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"query":     query,
		"total":     totalMatched,
		"truncated": truncatedAny,
		"counts":    counts,
		"results":   results,
	})
}

func parseSearchTypes(raw string) ([]string, map[string]bool, error) {
	if strings.TrimSpace(raw) == "" {
		set := make(map[string]bool, len(searchTypeOrder))
		for _, t := range searchTypeOrder {
			set[t] = true
		}
		return append([]string(nil), searchTypeOrder...), set, nil
	}
	set := make(map[string]bool, len(searchTypeOrder))
	ordered := make([]string, 0, len(searchTypeOrder))
	for _, part := range strings.Split(raw, ",") {
		p := strings.ToLower(strings.TrimSpace(part))
		if p == "" {
			continue
		}
		switch p {
		case "projects":
			p = "project"
		case "sessions":
			p = "session"
		case "messages":
			p = "message"
		case "memories":
			p = "memory"
		case "skills":
			p = "skill"
		case "files":
			p = "file"
		}
		if _, ok := searchTypeRank[p]; !ok {
			return nil, nil, &searchParamError{"不支持的搜索类型: " + part}
		}
		if !set[p] {
			set[p] = true
			ordered = append(ordered, p)
		}
	}
	if len(ordered) == 0 {
		return nil, nil, &searchParamError{"types 不能为空"}
	}
	return ordered, set, nil
}

type searchParamError struct{ msg string }

func (e *searchParamError) Error() string { return e.msg }

func parseSearchArchived(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "all":
		return "all", nil
	case "0", "false", "active":
		return "0", nil
	case "1", "true", "archived":
		return "1", nil
	default:
		return "", &searchParamError{"archived 参数无效: " + raw}
	}
}

func messageRoleLabel(role, origin string) string {
	if origin == agent.OriginSteer {
		return "转向"
	}
	switch role {
	case "user":
		return "提问"
	case "assistant":
		return "回复"
	default:
		return role
	}
}

func (s *Server) searchSkills(query string, hasWS bool, ws string, limit int) ([]searchResultItem, int, bool) {
	var list []agent.Skill
	if hasWS {
		list = s.agent.ListSkillsIn(ws)
	} else {
		list = s.agent.ListSkills()
	}
	hits := make([]searchResultItem, 0, len(list))
	for _, sk := range list {
		display := strings.TrimSpace(sk.DisplayName)
		if display == "" {
			display = sk.Name
		}
		best := 0
		if sc, ok := store.MatchQuery(display, query); ok && sc > best {
			best = sc
		}
		if sc, ok := store.MatchQuery(sk.Name, query); ok && sc > best {
			best = sc
		}
		if sc, ok := store.MatchQuery(sk.Description, query); ok {
			if sc-5 > best {
				best = max(1, sc-5)
			}
		}
		if sc, ok := store.MatchQuery(strings.Join(sk.Triggers, " "), query); ok {
			if sc-5 > best {
				best = max(1, sc-5)
			}
		}
		if sc, ok := store.MatchQuery(sk.Body, query); ok {
			if sc-10 > best {
				best = max(1, sc-10)
			}
		}
		if best == 0 {
			continue
		}
		scope := string(sk.Scope)
		if scope == "" {
			scope = "workspace"
		}
		snippetSource := sk.Description
		if _, ok := store.MatchQuery(sk.Body, query); ok && !matchAny(query, sk.Description) {
			snippetSource = sk.Body
		}
		if snippetSource == "" {
			snippetSource = sk.Body
		}
		enabled := sk.Enabled
		hits = append(hits, searchResultItem{
			Type:      "skill",
			ID:        scope + ":" + sk.Name,
			Title:     display,
			Subtitle:  skillScopeLabel(scope) + " · @" + sk.Name,
			Snippet:   store.ExtractSnippet(snippetSource, query, 140),
			SkillName: sk.Name,
			Scope:     scope,
			Enabled:   &enabled,
			Path:      sk.Path,
			Score:     best,
		})
	}
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].Score != hits[j].Score {
			return hits[i].Score > hits[j].Score
		}
		return hits[i].Title < hits[j].Title
	})
	total := len(hits)
	trunc := total > limit
	if trunc {
		hits = hits[:limit]
	}
	return hits, total, trunc
}

func matchAny(query string, fields ...string) bool {
	for _, f := range fields {
		if _, ok := store.MatchQuery(f, query); ok {
			return true
		}
	}
	return false
}

func skillScopeLabel(scope string) string {
	switch scope {
	case "builtin":
		return "内置技能"
	case "global":
		return "全局技能"
	case "compat":
		return "兼容技能"
	default:
		return "工作区技能"
	}
}

func (s *Server) searchFiles(ctx context.Context, query string, hasWS bool, ws string, limit int) ([]searchResultItem, int, bool) {
	root := ""
	if hasWS {
		if ws != "" && s.isAllowedSearchWorkspace(ws) {
			root = ws
		}
	} else if s.fs != nil {
		root = strings.TrimSpace(s.fs.Root())
	}
	if root == "" {
		return nil, 0, false
	}
	root = filepath.Clean(root)
	info, err := os.Stat(root)
	if err != nil || !info.IsDir() {
		return nil, 0, false
	}

	wsName := store.WorkspaceDisplayName(root, s.agent.History().WorkspaceName(root))
	files, walkTrunc := s.walkWorkspaceFiles(ctx, root)

	hits := make([]searchResultItem, 0, min(limit, 32))
	totalMatched := 0
	for _, f := range files {
		nameScore, okName := store.MatchQuery(f.name, query)
		pathScore, okPath := store.MatchQuery(f.relSlash, query)
		if !okName && !okPath {
			continue
		}
		best := nameScore
		if okPath {
			ps := max(1, pathScore-5)
			if !okName || ps > best {
				best = ps
			}
		}
		totalMatched++
		hits = append(hits, searchResultItem{
			Type:          "file",
			ID:            f.relSlash,
			Title:         f.name,
			Subtitle:      f.relSlash,
			Snippet:       f.relSlash,
			Workspace:     root,
			WorkspaceName: wsName,
			Path:          f.relSlash,
			FullPath:      f.fullPath,
			Score:         best,
		})
	}

	sort.Slice(hits, func(i, j int) bool {
		if hits[i].Score != hits[j].Score {
			return hits[i].Score > hits[j].Score
		}
		return hits[i].Path < hits[j].Path
	})
	trunc := walkTrunc || totalMatched > limit
	if len(hits) > limit {
		hits = hits[:limit]
	}
	return hits, totalMatched, trunc
}

func (s *Server) walkNow() time.Time {
	if s.fileWalkNow != nil {
		return s.fileWalkNow()
	}
	return time.Now()
}

func (s *Server) walkWorkspaceFiles(ctx context.Context, root string) ([]cachedWalkFile, bool) {
	if ctx.Err() != nil {
		return nil, true
	}
	now := s.walkNow()
	if files, trunc, ok := s.getCachedWalk(root, now); ok {
		return files, trunc
	}

	maxWalk := searchFileMaxWalk
	if s.fileWalkLimit > 0 {
		maxWalk = s.fileWalkLimit
	}
	wctx, cancel := context.WithTimeout(ctx, searchFileTimeout)
	defer cancel()

	files := make([]cachedWalkFile, 0, 64)
	visited := 0
	walkTrunc := false

	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if wctx.Err() != nil {
			walkTrunc = true
			return filepath.SkipAll
		}
		if d.IsDir() {
			if p != root && skipEntry(d.Name()) {
				return filepath.SkipDir
			}
			return nil
		}
		visited++
		if visited > maxWalk {
			walkTrunc = true
			return filepath.SkipAll
		}
		rel, relErr := filepath.Rel(root, p)
		if relErr != nil {
			return nil
		}
		files = append(files, cachedWalkFile{
			name:     d.Name(),
			relSlash: filepath.ToSlash(rel),
			fullPath: p,
		})
		return nil
	})

	// 仅在调用方上下文未取消时写入缓存，避免中途 abort 将残缺列表缓存给后续请求。
	if ctx.Err() == nil {
		s.putCachedWalk(root, files, walkTrunc, s.walkNow())
	}
	return files, walkTrunc
}

func (s *Server) getCachedWalk(root string, now time.Time) ([]cachedWalkFile, bool, bool) {
	s.fileWalkMu.Lock()
	defer s.fileWalkMu.Unlock()
	if s.fileWalkCache == nil {
		return nil, false, false
	}
	ent, ok := s.fileWalkCache[root]
	if !ok {
		return nil, false, false
	}
	if !now.Before(ent.expiresAt) {
		delete(s.fileWalkCache, root)
		return nil, false, false
	}
	return ent.files, ent.truncated, true
}

func (s *Server) putCachedWalk(root string, files []cachedWalkFile, truncated bool, now time.Time) {
	s.fileWalkMu.Lock()
	defer s.fileWalkMu.Unlock()
	if s.fileWalkCache == nil {
		s.fileWalkCache = make(map[string]fileWalkCacheEntry, searchFileCacheMaxEntries)
	}
	for k, v := range s.fileWalkCache {
		if !now.Before(v.expiresAt) {
			delete(s.fileWalkCache, k)
		}
	}
	if _, exists := s.fileWalkCache[root]; !exists && len(s.fileWalkCache) >= searchFileCacheMaxEntries {
		var oldestKey string
		var oldestExp time.Time
		for k, v := range s.fileWalkCache {
			if oldestKey == "" || v.expiresAt.Before(oldestExp) {
				oldestKey = k
				oldestExp = v.expiresAt
			}
		}
		if oldestKey != "" {
			delete(s.fileWalkCache, oldestKey)
		}
	}
	s.fileWalkCache[root] = fileWalkCacheEntry{
		files:     files,
		truncated: truncated,
		expiresAt: now.Add(searchFileCacheTTL),
	}
}

func (s *Server) isAllowedSearchWorkspace(target string) bool {
	cleanTarget := filepath.Clean(target)
	if s.fs != nil {
		if active := strings.TrimSpace(s.fs.Root()); active != "" && sameDirPath(active, cleanTarget) {
			return true
		}
	}
	hist := s.agent.History()
	for _, archived := range []bool{false, true} {
		for _, sess := range hist.List("", archived) {
			if sw := strings.TrimSpace(sess.Workspace); sw != "" && sameDirPath(sw, cleanTarget) {
				return true
			}
		}
	}
	return false
}

func sameDirPath(a, b string) bool {
	ca, cb := filepath.Clean(a), filepath.Clean(b)
	if ca == cb {
		return true
	}
	ia, ea := os.Stat(ca)
	ib, eb := os.Stat(cb)
	return ea == nil && eb == nil && os.SameFile(ia, ib)
}

func combineSearchBuckets(wanted []string, buckets map[string][]searchResultItem, limit int) ([]searchResultItem, bool) {
	if len(wanted) == 1 {
		items := buckets[wanted[0]]
		if len(items) > limit {
			return items[:limit], true
		}
		if items == nil {
			return []searchResultItem{}, false
		}
		return items, false
	}

	nonEmpty := 0
	totalAvail := 0
	for _, t := range wanted {
		if len(buckets[t]) > 0 {
			nonEmpty++
			totalAvail += len(buckets[t])
		}
	}
	if nonEmpty == 0 {
		return []searchResultItem{}, false
	}

	out := make([]searchResultItem, 0, min(limit, totalAvail))
	used := make(map[string]int, len(wanted))
	quota := limit / nonEmpty
	if quota < 3 {
		quota = 3
	}

	// 先给每个有命中的类别保留均衡名额，避免海量消息把项目/记忆/技能挤出结果。
	for round := 0; round < quota && len(out) < limit; round++ {
		for _, t := range wanted {
			if len(out) >= limit {
				break
			}
			b := buckets[t]
			idx := used[t]
			if idx < len(b) {
				out = append(out, b[idx])
				used[t] = idx + 1
			}
		}
	}

	// 剩余名额按相关度与时间填充。
	if len(out) < limit {
		rest := make([]searchResultItem, 0)
		for _, t := range wanted {
			b := buckets[t]
			idx := used[t]
			if idx < len(b) {
				rest = append(rest, b[idx:]...)
			}
		}
		sortSearchItems(rest)
		need := limit - len(out)
		if need > len(rest) {
			need = len(rest)
		}
		out = append(out, rest[:need]...)
	}

	sortSearchItems(out)
	return out, totalAvail > len(out)
}

func sortSearchItems(items []searchResultItem) {
	sort.Slice(items, func(i, j int) bool {
		if items[i].Score != items[j].Score {
			return items[i].Score > items[j].Score
		}
		ri, rj := searchTypeRank[items[i].Type], searchTypeRank[items[j].Type]
		if ri != rj {
			return ri < rj
		}
		ti, tj := items[i].UpdatedAt, items[j].UpdatedAt
		if ti != nil && tj != nil && !ti.Equal(*tj) {
			return ti.After(*tj)
		}
		if (ti != nil) != (tj != nil) {
			return ti != nil
		}
		return items[i].ID < items[j].ID
	})
}
