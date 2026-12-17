package gui

import (
	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/client"
	"pi-workspace.local/workspace/internal/protocol"
	"testing"
)

func TestSpeechStreamCommit(t *testing.T) {
	id := uuid.New()
	p := &pane{}
	s := &speechSession{pane: id, target: p, text: make(chan string, 10)}
	a := &app{speech: s}
	view := protocol.ConversationView{Status: protocol.Running}
	send := func(src, want string) {
		old := p.state.Current.Entries
		view.Partial = &src
		e := client.Event{View: &view}
		p.state.Apply(e)
		a.observeSpeech(id, p, old, e)
		got := ""
		for len(s.text) > 0 {
			if got != "" {
				got += "|"
			}
			got += <-s.text
		}
		if got != want {
			t.Fatalf("got %q want %q", got, want)
		}
	}
	send("One. Tw", "One.")
	send("One. Two. Th", "Two.")
	a.speechAfterCompletion = true
	send("One. Two. Three. Fo", "")
	view.Entries = []protocol.Entry{{Id: "a", Kind: "pi.assistant", Text: "One. Two. Three. Four."}}
	send("", "Three. Four.")
	send("Off. Wait.", "")
	view.Entries = append(view.Entries, protocol.Entry{Id: "b", Kind: "pi.assistant", Text: "Off. Wait."})
	send("", "Off. Wait.")
	a.speechAfterCompletion = false
	view.PartialBlocks = &[]protocol.TranscriptBlock{{Type: "text", Text: "Hi."}, {Type: "thinking", Text: "secret"}, {Type: "text", Text: "Bye"}}
	send("Hi.Bye", "Hi.")
	view.PartialBlocks = nil
	view.Entries = append(view.Entries, protocol.Entry{Id: "c", Kind: "pi.assistant", Text: "Hi.\nBye"})
	view.Status = protocol.Idle
	send("", "Bye")
}
