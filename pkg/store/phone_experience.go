package store

// PhoneExperiences 仅保存 Android 自定义经验，不进入通用提示词。
func (s *Store) PhoneExperiences() (map[string]string, error) {
	rows, err := s.db.Query("SELECT id,content FROM phone_experiences")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	docs := map[string]string{}
	for rows.Next() {
		var id, doc string
		if err := rows.Scan(&id, &doc); err != nil {
			return nil, err
		}
		docs[id] = doc
	}
	return docs, rows.Err()
}

// ComparePhoneExperience 以旧正文校验并发修改。空正文表示删除。
func (s *Store) ComparePhoneExperience(id, old, doc string) (bool, error) {
	query := "UPDATE phone_experiences SET content=? WHERE id=? AND content=?"
	args := []any{doc, id, old}
	if doc == "" {
		query = "DELETE FROM phone_experiences WHERE id=? AND content=?"
		args = []any{id, old}
	} else if old == "" {
		query = "INSERT OR IGNORE INTO phone_experiences(id,content) VALUES(?,?)"
		args = []any{id, doc}
	}
	r, e := s.db.Exec(query, args...)
	if e != nil {
		return false, e
	}
	n, e := r.RowsAffected()
	return n == 1, e
}
