package store

import (
	"path/filepath"
	"testing"
)

func TestPhoneExperienceCAS(t *testing.T) {
	db, e := Open(filepath.Join(t.TempDir(), "data.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	for _, c := range []struct {
		old, doc string
		ok       bool
	}{{"", "one", true}, {"", "dup", false}, {"one", "two", true}, {"one", "", false}, {"two", "", true}} {
		ok, e := db.ComparePhoneExperience("app", c.old, c.doc)
		if e != nil || ok != c.ok {
			t.Fatal(c, e)
		}
	}
	docs, e := db.PhoneExperiences()
	if e != nil || len(docs) != 0 {
		t.Fatal(docs, e)
	}
}
