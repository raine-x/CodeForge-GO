package builtin

import (
	"context"
	"strconv"
	"testing"

	"codeforge/pkg/tools"
)

func TestReadCapacityPreservesOtherSessions(t *testing.T) {
	f := NewFS(t.TempDir())
	ctx := func(id string) context.Context {
		return tools.WithSession(context.Background(), tools.SessionScope{SessionID: id})
	}
	f.markReadSeen(ctx("quiet"), "keep", nil)
	for i := 0; i < maxReadSeen-1; i++ {
		f.markReadSeen(ctx("busy"), strconv.Itoa(i), nil)
	}
	f.markReadSeen(ctx("busy"), "0", []byte("updated"))
	f.markReadSeen(ctx("busy"), "extra", nil)
	if len(f.readSeen) != maxReadSeen {
		t.Fatalf("entries=%d", len(f.readSeen))
	}
	for _, k := range []readKey{{"quiet", "keep"}, {"busy", "0"}, {"busy", "extra"}} {
		if _, ok := f.readSeen[k]; !ok {
			t.Fatal(k)
		}
	}
	if _, ok := f.readSeen[readKey{"busy", "1"}]; ok {
		t.Fatal("oldest entry retained")
	}
	f.markReadSeen(ctx("new"), "path", nil)
	f.ForgetReads("busy")
	if len(f.readSeen) != 2 || len(f.readQueues) != 2 {
		t.Fatal("session cleanup leaked entries")
	}
	f.SetRoot(t.TempDir())
	if len(f.readSeen) != 0 || len(f.readQueues) != 0 {
		t.Fatal("workspace reset leaked entries")
	}
}
