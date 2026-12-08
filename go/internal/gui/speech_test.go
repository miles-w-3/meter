package gui

import (
	"context"
	"github.com/egoist/mygo/ui"
	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/client"
	"pi-workspace.local/workspace/internal/protocol"
	"pi-workspace.local/workspace/internal/speech"
	"reflect"
	"testing"
	"time"
)

func TestSpeechParagraphs(t *testing.T) {
	got := speech.Paragraphs("First **line**\ncontinued.\n\n```go\nprivate()\n\n```\n\nSee [docs](https://example.test).")
	want := []string{"First line continued.", "See docs."}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v want %#v", got, want)
	}
}
func TestSpeechDoesNotReplaySnapshotsOrOldMessages(t *testing.T) {
	id := uuid.New()
	p := &pane{}
	p.state.Current.Entries = []protocol.Entry{{Id: "1", Kind: "pi.assistant", Text: "Old"}, {Id: "2", Kind: "pi.assistant", Text: "New paragraph.\n\nNext."}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := &speechSession{pane: id, target: p, cancel: cancel, text: make(chan string, 4)}
	a := &app{speech: s}
	a.observeSpeech(id, p, nil, client.Event{View: &p.state.Current, Reset: true})
	if len(s.text) != 0 {
		t.Fatal("snapshot was spoken")
	}
	a.observeSpeech(id, p, []protocol.Entry{{Id: "1"}}, client.Event{View: &p.state.Current})
	if first, second := <-s.text, <-s.text; first != "New paragraph." || second != "Next." {
		t.Fatalf("unexpected speech %q %q", first, second)
	}
	a.observeSpeech(id, p, p.state.Current.Entries, client.Event{View: &p.state.Current})
	if len(s.text) != 0 {
		t.Fatal("entry was repeated")
	}
	a.observeSpeech(id, p, nil, client.Event{})
	if a.speech != nil {
		t.Fatal("disconnected session was retained")
	}
	select {
	case <-ctx.Done():
	default:
		t.Fatal("speech not cancelled")
	}
}
func TestSpeechButtonDoesNotOverlapClose(t *testing.T) {
	tab := protocol.LayoutTab{Id: uuid.New()}
	first, second := emptyPane(), emptyPane()
	conversation := "1"
	first.ConversationId = &conversation
	setPanes(&tab, []protocol.LayoutNode{first, second})
	p := &pane{connected: true}
	a := &app{speechEnabled: true, panes: map[uuid.UUID]*pane{first.Id: p}}
	driver := ui.NewTester(func(c *ui.Context) { a.paneHeader(c, &tab, first, "Some pane") }, 320, 60)
	driver.Frame()
	driver.Advance(time.Second)
	speaker, ok := driver.Find("Read this conversation aloud")
	if !ok {
		t.Fatal("speaker not found")
	}
	driver.Move(speaker.X+speaker.W/2, speaker.Y+speaker.H/2)
	driver.Frame()
	speaker, ok = driver.Find("Read this conversation aloud")
	closeButton, found := driver.Find("Close pane")
	if !ok || !found {
		t.Fatalf("controls missing: speaker=%v close=%v", ok, found)
	}
	if speaker.X+speaker.W > closeButton.X+0.5 {
		t.Fatalf("controls overlap: %+v %+v", speaker, closeButton)
	}
}
