package store

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"codeforge/pkg/llm"
)

func TestMatchQueryAndSnippet(t *testing.T) {
	if score, ok := MatchQuery("Auth Middleware", "auth middleware"); !ok || score != 100 {
		t.Fatalf("完整匹配期望 (100, true)，实际 (%d, %v)", score, ok)
	}
	if score, ok := MatchQuery("Auth Middleware", "auth"); !ok || score != 90 {
		t.Fatalf("前缀匹配期望 (90, true)，实际 (%d, %v)", score, ok)
	}
	if score, ok := MatchQuery("修复 Auth 登录问题", "auth"); !ok || score != 80 {
		t.Fatalf("子串匹配期望 (80, true)，实际 (%d, %v)", score, ok)
	}
	if score, ok := MatchQuery("支持全局搜索 API 接口", "接口 搜索"); !ok || score != 60 {
		t.Fatalf("多词分词匹配期望 (60, true)，实际 (%d, %v)", score, ok)
	}
	if _, ok := MatchQuery("只有搜索", "搜索 缺失"); ok {
		t.Fatal("缺少分词时不该命中")
	}
	if _, ok := MatchQuery("anything", "   "); ok {
		t.Fatal("空白查询不该命中")
	}

	longText := strings.Repeat("前导中文内容，", 20) + "这里是关键目标<script>锚点，" + strings.Repeat("后续补充说明文字，", 20)
	snip := ExtractSnippet(longText, "<script>", 36)
	if !utf8.ValidString(snip) {
		t.Fatalf("摘录必须是合法 UTF-8: %q", snip)
	}
	if !strings.Contains(snip, "<script>") {
		t.Fatalf("摘录应围绕命中词展开，实际 %q", snip)
	}
	if !strings.HasPrefix(snip, "…") || !strings.HasSuffix(snip, "…") {
		t.Fatalf("截断摘录应保留前后省略号，实际 %q", snip)
	}
}

func TestStoreSearchGlobal(t *testing.T) {
	s := openTestStore(t)
	ctx := context.Background()
	now := time.Now()

	wsA := `C:\work\alpha-app`
	wsB := `C:\work\beta-lib`
	if err := s.CreateSession("sess-a1", wsA, "修复搜索性能", now.Add(-2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := s.CreateSession("sess-a2", wsA, "归档旧任务", now.Add(-1*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := s.CreateSession("sess-b1", wsB, "重构认证流程", now); err != nil {
		t.Fatal(err)
	}
	if err := s.SetWorkspaceName(wsA, "Alpha 主站"); err != nil {
		t.Fatal(err)
	}

	if err := s.SaveSession(SessionRow{
		ID: "sess-a1", Workspace: wsA, Title: "修复搜索性能", CreatedAt: now, UpdatedAt: now,
		Messages: []llm.Message{
			{Role: llm.RoleUser, Content: []llm.ContentBlock{
				{Type: llm.BlockText, Text: "请排查 <script> 搜索慢的原因"},
				{Type: llm.BlockImage, MediaType: "image/png", Data: "iVBORw0KGgoFakeBase64TypeTextPayload"},
			}},
			{Role: llm.RoleAssistant, Content: []llm.ContentBlock{
				{Type: llm.BlockToolUse, ID: "tu1", Name: "search_files", Input: []byte(`{"query":"needle"}`)},
			}},
			{Role: llm.RoleUser, Content: []llm.ContentBlock{
				{Type: llm.BlockToolResult, ToolUseID: "tu1", Content: "tool_only_blob_secret"},
			}},
			{Role: llm.RoleAssistant, Content: []llm.ContentBlock{
				{Type: llm.BlockText, Text: "第一条命中搜索结论"},
			}},
			{Role: llm.RoleAssistant, Content: []llm.ContentBlock{
				{Type: llm.BlockText, Text: "第二条命中搜索详情"},
			}},
			{Role: llm.RoleAssistant, Content: []llm.ContentBlock{
				{Type: llm.BlockText, Text: "第三条命中搜索收尾"},
			}},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveSession(SessionRow{
		ID: "sess-a2", Workspace: wsA, Title: "归档旧任务", CreatedAt: now, UpdatedAt: now,
		Messages: []llm.Message{
			{Role: llm.RoleUser, Content: []llm.ContentBlock{{Type: llm.BlockText, Text: "历史里的搜索记录"}}},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.ArchiveSession("sess-a2"); err != nil {
		t.Fatal(err)
	}

	if _, err := s.AddMemory(wsA, "搜索接口默认返回 50 条"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AddMemory(wsB, "认证使用短期令牌"); err != nil {
		t.Fatal(err)
	}

	// 项目搜索：支持自定义显示名与路径回落名。
	projs, _, _, err := s.SearchProjects(ctx, SearchFilter{Query: "alpha"})
	if err != nil || len(projs) != 1 || projs[0].Workspace != wsA || projs[0].LatestSessionID != "sess-a1" {
		t.Fatalf("SearchProjects 结果异常: %+v (err=%v)", projs, err)
	}

	// 会话搜索：archived=all 与 archived=0 区分，且支持 ID 前缀匹配。
	allSess, _, _, err := s.SearchSessions(ctx, SearchFilter{Query: "任务", Archived: "all"})
	if err != nil || len(allSess) != 1 || allSess[0].ID != "sess-a2" || allSess[0].ArchivedAt == 0 {
		t.Fatalf("全量会话应命中归档会话 sess-a2: %+v (err=%v)", allSess, err)
	}
	activeSess, _, _, err := s.SearchSessions(ctx, SearchFilter{Query: "任务", Archived: "0"})
	if err != nil || len(activeSess) != 0 {
		t.Fatalf("archived=0 不应返回已归档会话: %+v (err=%v)", activeSess, err)
	}
	byID, _, _, err := s.SearchSessions(ctx, SearchFilter{Query: "sess-b1"})
	if err != nil || len(byID) != 1 || byID[0].ID != "sess-b1" {
		t.Fatalf("按 ID 前缀检索会话失败: %+v (err=%v)", byID, err)
	}

	// 消息搜索：转义字符 <script> 可命中，图片/工具载荷不误命中，PerSession 上限生效。
	escapedHits, _, _, err := s.SearchMessages(ctx, SearchFilter{Query: "<script>"})
	if err != nil || len(escapedHits) != 1 || escapedHits[0].SessionID != "sess-a1" {
		t.Fatalf("JSON 转义文本应能命中: %+v (err=%v)", escapedHits, err)
	}
	if noiseHits, _, _, err := s.SearchMessages(ctx, SearchFilter{Query: "iVBORw0KGgoFake"}); err != nil || len(noiseHits) != 0 {
		t.Fatalf("图片 base64 不应命中消息搜索: %+v (err=%v)", noiseHits, err)
	}
	if toolHits, _, _, err := s.SearchMessages(ctx, SearchFilter{Query: "tool_only_blob_secret"}); err != nil || len(toolHits) != 0 {
		t.Fatalf("tool_result 原始载荷不应命中消息搜索: %+v (err=%v)", toolHits, err)
	}
	if typeHits, _, _, err := s.SearchMessages(ctx, SearchFilter{Query: `"type":"text"`}); err != nil || len(typeHits) != 0 {
		t.Fatalf("JSON 结构键不应命中消息搜索: %+v (err=%v)", typeHits, err)
	}

	msgHits, totalMatched, _, err := s.SearchMessages(ctx, SearchFilter{
		Query:      "搜索",
		Archived:   "0",
		PerSession: 2,
	})
	if err != nil {
		t.Fatal(err)
	}
	if totalMatched != 4 || len(msgHits) != 2 {
		t.Fatalf("sess-a1 有 4 条文本命中、PerSession=2 时应返回 2 条且总计 4，实际 len=%d total=%d", len(msgHits), totalMatched)
	}

	// 记忆搜索：跨工作区与单工作区过滤。
	allMems, _, _, err := s.SearchMemories(ctx, SearchFilter{Query: "令牌"})
	if err != nil || len(allMems) != 1 || allMems[0].Workspace != wsB {
		t.Fatalf("跨工作区记忆检索异常: %+v (err=%v)", allMems, err)
	}
	wsAMems, _, _, err := s.SearchMemories(ctx, SearchFilter{Query: "令牌", Workspace: wsA, HasWorkspace: true})
	if err != nil || len(wsAMems) != 0 {
		t.Fatalf("限定工作区 A 时不应命中工作区 B 的记忆: %+v (err=%v)", wsAMems, err)
	}
}
