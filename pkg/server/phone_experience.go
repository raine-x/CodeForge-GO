package server

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
)

var phoneDocID = regexp.MustCompile("^[a-z0-9._-]{1,160}$")

func (s *Server) handlePhoneExperience(w http.ResponseWriter, r *http.Request) {
	db := s.agent.History().ExperienceStore()
	switch r.Method {
	case http.MethodGet:
		docs, e := db.PhoneExperiences()
		if e != nil {
			writeErr(w, 500, "读取手机经验", e)
			return
		}
		writeJSON(w, 200, map[string]any{"items": docs})
	case http.MethodPut:
		var b struct {
			ID      string
			Old     string
			Content *string
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20)).Decode(&b) != nil || !phoneDocID.MatchString(b.ID) || b.Content == nil || len(*b.Content) > 512<<10 || (*b.Content != "" && strings.TrimSpace(*b.Content) == "") {
			http.Error(w, "无效经验文档", 400)
			return
		}
		ok, e := db.ComparePhoneExperience(b.ID, b.Old, *b.Content)
		if e != nil {
			writeErr(w, 500, "更新手机经验", e)
			return
		}
		if !ok {
			http.Error(w, "经验已变化，请刷新", 409)
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	default:
		http.Error(w, "method", 405)
	}
}
