package store

import (
	"database/sql"
	"strings"
	"time"
)

// ModelUsageRow 是按 (会话, 模型) 聚合的持久化用量记录。
type ModelUsageRow struct {
	SessionID           string `json:"session_id,omitempty"`
	ModelID             string `json:"model_id"`
	InputTokens         int64  `json:"input_tokens"`
	CachedTokens        int64  `json:"cached_tokens"`
	CacheCreationTokens int64  `json:"cache_creation_tokens"`
	OutputTokens        int64  `json:"output_tokens"`
	Requests            int64  `json:"requests"`
	UpdatedAt           int64  `json:"updated_at"`
}

// SetModelFactor 写入或更新某会话在特定模型下的 Token 估算校准系数。
func (s *Store) SetModelFactor(sessionID, modelID string, factor float64) error {
	sessionID = strings.TrimSpace(sessionID)
	modelID = strings.TrimSpace(modelID)
	if sessionID == "" || modelID == "" || factor <= 0 {
		return nil
	}
	_, err := s.db.Exec(
		`INSERT INTO session_model_factors (session_id, model_id, factor, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(session_id, model_id)
		 DO UPDATE SET factor = excluded.factor, updated_at = excluded.updated_at`,
		sessionID, modelID, factor, time.Now().Unix())
	return err
}

// GetModelFactor 读取某会话在特定模型下的校准系数（未记录返回 0, false）。
func (s *Store) GetModelFactor(sessionID, modelID string) (float64, bool, error) {
	var f float64
	err := s.db.QueryRow(
		`SELECT factor FROM session_model_factors WHERE session_id = ? AND model_id = ?`,
		strings.TrimSpace(sessionID), strings.TrimSpace(modelID)).Scan(&f)
	if err == sql.ErrNoRows {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	return f, true, nil
}

// ListModelFactors 返回某会话所有模型的校准系数映射。
func (s *Store) ListModelFactors(sessionID string) (map[string]float64, error) {
	rows, err := s.db.Query(
		`SELECT model_id, factor FROM session_model_factors WHERE session_id = ?`,
		strings.TrimSpace(sessionID))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var m string
		var f float64
		if err := rows.Scan(&m, &f); err != nil {
			return nil, err
		}
		if f > 0 {
			out[m] = f
		}
	}
	return out, rows.Err()
}

// SetPluginState 写入或更新通用插件会话状态（JSON 文本）。
func (s *Store) SetPluginState(sessionID, pluginID, payload string) error {
	sessionID = strings.TrimSpace(sessionID)
	pluginID = strings.TrimSpace(pluginID)
	if sessionID == "" || pluginID == "" {
		return nil
	}
	if strings.TrimSpace(payload) == "" {
		payload = "{}"
	}
	_, err := s.db.Exec(
		`INSERT INTO plugin_session_states (session_id, plugin_id, payload, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(session_id, plugin_id)
		 DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
		sessionID, pluginID, payload, time.Now().Unix())
	return err
}

// GetPluginState 读取某会话下某插件的持久化状态（未找到返回 "", false）。
func (s *Store) GetPluginState(sessionID, pluginID string) (string, bool, error) {
	var payload string
	err := s.db.QueryRow(
		`SELECT payload FROM plugin_session_states WHERE session_id = ? AND plugin_id = ?`,
		strings.TrimSpace(sessionID), strings.TrimSpace(pluginID)).Scan(&payload)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return payload, true, nil
}

// DeletePluginState 删除某会话下某插件的持久化状态。
func (s *Store) DeletePluginState(sessionID, pluginID string) error {
	_, err := s.db.Exec(
		`DELETE FROM plugin_session_states WHERE session_id = ? AND plugin_id = ?`,
		strings.TrimSpace(sessionID), strings.TrimSpace(pluginID))
	return err
}

// AddModelUsage 累加某会话在某模型上的 Token 消耗与请求次数。
func (s *Store) AddModelUsage(sessionID, modelID string, input, cached, cacheCreation, output int64) error {
	sessionID = strings.TrimSpace(sessionID)
	modelID = strings.TrimSpace(modelID)
	if sessionID == "" || modelID == "" {
		return nil
	}
	_, err := s.db.Exec(
		`INSERT INTO session_model_usage
		 (session_id, model_id, input_tokens, cached_tokens, cache_creation_tokens, output_tokens, requests, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, 1, ?)
		 ON CONFLICT(session_id, model_id)
		 DO UPDATE SET
		   input_tokens          = input_tokens + excluded.input_tokens,
		   cached_tokens         = cached_tokens + excluded.cached_tokens,
		   cache_creation_tokens = cache_creation_tokens + excluded.cache_creation_tokens,
		   output_tokens         = output_tokens + excluded.output_tokens,
		   requests              = requests + 1,
		   updated_at            = excluded.updated_at`,
		sessionID, modelID, input, cached, cacheCreation, output, time.Now().Unix())
	return err
}

// ListModelUsage 返回指定会话（sessionID 非空）或按模型聚合的全局用量（sessionID 为空）。
func (s *Store) ListModelUsage(sessionID string) ([]ModelUsageRow, error) {
	sessionID = strings.TrimSpace(sessionID)
	var rows *sql.Rows
	var err error
	if sessionID != "" {
		rows, err = s.db.Query(
			`SELECT session_id, model_id, input_tokens, cached_tokens, cache_creation_tokens, output_tokens, requests, updated_at
			   FROM session_model_usage
			  WHERE session_id = ?
			  ORDER BY updated_at DESC`, sessionID)
	} else {
		rows, err = s.db.Query(
			`SELECT '', model_id, SUM(input_tokens), SUM(cached_tokens), SUM(cache_creation_tokens), SUM(output_tokens), SUM(requests), MAX(updated_at)
			   FROM session_model_usage
			  GROUP BY model_id
			  ORDER BY SUM(input_tokens + output_tokens) DESC`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ModelUsageRow, 0, 8)
	for rows.Next() {
		var r ModelUsageRow
		if err := rows.Scan(&r.SessionID, &r.ModelID, &r.InputTokens, &r.CachedTokens,
			&r.CacheCreationTokens, &r.OutputTokens, &r.Requests, &r.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
