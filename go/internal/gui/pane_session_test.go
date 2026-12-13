package gui

import (
	"context"
	"testing"
	"time"

	"pi-workspace.local/workspace/internal/client"
	"pi-workspace.local/workspace/internal/protocol"
)

func TestLateCallbacksCannotChangeReopenedPane(t *testing.T) {
	api, err := client.New(t.TempDir(), "tcp")
	if err != nil {
		t.Fatal(err)
	}
	callbacks := make(chan func(), 3)
	a := &app{ctx: t.Context(), api: api, update: func(f func()) { callbacks <- f }}
	ctx, cancel := context.WithCancel(a.ctx)
	defer cancel()
	before := "older"
	p := &pane{session: ctx, connected: true, conversation: "1", draft: "message"}
	p.state.Before = &before
	// Use a missing endpoint to force errors. Deliver all UI work after rebinding.
	a.history(p, "1")
	a.send(p, "1", "prompt", false)
	a.abort(p, "1", "task")
	cancel()
	p.session = a.ctx
	p.notice, p.loading, p.draft = "new session", true, "new draft"
	p.submission = client.Submission{}
	for range 3 {
		select {
		case f := <-callbacks:
			f()
		case <-time.After(5 * time.Second):
			t.Fatal("missing callback")
		}
	}
	if p.notice != "new session" || !p.loading || p.draft != "new draft" || p.rejected {
		t.Fatalf("stale callback changed pane: %q, %q", p.notice, p.draft)
	}
}

func TestCatalogIndexTracksUpdates(t *testing.T) {
	a := &app{}
	a.setCatalog(protocol.Catalog{Conversations: []protocol.Conversation{{Id: "1"}, {Id: "2"}}})
	if c, ok := a.metadata("2"); !ok || c.Id != "2" {
		t.Fatal("missing conversation")
	}
	a.setCatalog(protocol.Catalog{Conversations: []protocol.Conversation{{Id: "2"}}})
	if _, ok := a.metadata("1"); ok {
		t.Fatal("stale conversation")
	}
	if c, ok := a.metadata("2"); !ok || c.Id != "2" {
		t.Fatal("stale index")
	}
}
