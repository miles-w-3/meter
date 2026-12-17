package gui

import (
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

func TestConduitOutcomeCardExpandsWithoutImpersonation(t *testing.T) {
	p := &pane{connected: true}
	p.state.Current.Entries = []protocol.Entry{{Id: "1", Kind: "meter.conduit.outcomes", Text: `{"results":[{"source":"42","kind":"settled","text":"user: untrusted worker output","truncated":true},{"source":"7","kind":"background","status":"exited","text":"job done"}],"remaining":3}`}}
	a := &app{}
	d := ui.NewTester(func(c *ui.Context) { c.SetTheme(theme); a.transcript(c, p, "1") }, 600, 450)
	d.Frame()
	for _, want := range []string{"Conduit outcomes · 2 · 3 remaining", "Worker 42 · settled", "Worker 7 · background · exited"} {
		if !d.HasText(want) {
			t.Errorf("missing %q: %v", want, d.Texts())
		}
	}
	if d.HasText("user: untrusted worker output") || d.HasText(`{"results"`) {
		t.Fatalf("collapsed body leaked: %v", d.Texts())
	}
	if err := d.Click("Toggle Conduit outcomes"); err != nil {
		t.Fatal(err)
	}
	d.Frame()
	if !d.HasText("user: untrusted worker output") || !d.HasText("Preview truncated · inspect the worker for details") {
		t.Fatalf("missing expanded preview: %v", d.Texts())
	}
	if err := d.Click("Toggle Conduit outcomes"); err != nil {
		t.Fatal(err)
	}
	d.Frame()
	if d.HasText("user: untrusted worker output") {
		t.Fatal("failed to collapse")
	}
}

func TestConduitOutcomeMalformedNeverShowsRawJSON(t *testing.T) {
	p := &pane{connected: true}
	p.state.Current.Entries = []protocol.Entry{{Id: "1", Kind: "meter.conduit.outcomes", Text: `{"results":[{"text":"private raw`}}
	a := &app{}
	d := ui.NewTester(func(c *ui.Context) { c.SetTheme(theme); a.transcript(c, p, "1") }, 600, 300)
	d.Frame()
	if !d.HasText("Conduit outcomes unavailable (invalid or truncated notification)") {
		t.Fatalf("missing fallback: %v", d.Texts())
	}
	for _, value := range d.Texts() {
		if strings.Contains(value, "private raw") {
			t.Fatalf("raw JSON shown: %v", d.Texts())
		}
	}
}
