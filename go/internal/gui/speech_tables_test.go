package gui

import (
	"github.com/egoist/mygo/ui"
	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/client"
	"pi-workspace.local/workspace/internal/protocol"
	"pi-workspace.local/workspace/internal/speech"
	"strings"
	"testing"
)

func TestSpeechTablePreview(t *testing.T) {
	a := &app{clientData: t.TempDir()}
	driver := ui.NewTester(func(c *ui.Context) { ui.Column(c).FillWidth().Children(func() { a.tableSettings(c) }) }, 760, 600)
	for i := range tableChoices {
		a.speechTableMode = i
		for _, example := range []string{"Simple", "Complex"} {
			a.speechExample = example
			driver.Frame()
			if _, ok := driver.Find("Read tables"); !ok {
				t.Fatal("missing table selector")
			}
		}
	}
}

func TestSpeechTableModeAppliedToReplies(t *testing.T) {
	id := uuid.New()
	p := &pane{}
	p.state.Current.Entries = []protocol.Entry{{Id: "new", Kind: "pi.assistant", Text: "Before\n\n| A | B |\n|---|---|\n| X | Y |\n\nAfter"}}
	s := &speechSession{pane: id, target: p, text: make(chan string, 8)}
	a := &app{speech: s, speechTableMode: int(speech.Skip)}
	a.observeSpeech(id, p, nil, client.Event{View: &p.state.Current})
	if len(s.text) != 2 || <-s.text != "Before" || <-s.text != "After" {
		t.Fatal("skip mode did not omit the table")
	}
}

func TestTableExamplesMatchSpokenModes(t *testing.T) {
	for _, tc := range []struct {
		example      string
		mode         speech.TableMode
		want, absent string
	}{
		{"Simple", speech.Adaptive, "Local, Platform 3", "Table with"},
		{"Complex", speech.Adaptive, "Table with 5 rows and 3 columns.", "Local"},
		{"Complex", speech.Read, "Local, Platform 3", "Table with"},
		{"Simple", speech.Skip, "Here is the train schedule. That is the schedule.", "Local"},
	} {
		got := strings.Join(speech.WithTables(tableExample(tc.example), tc.mode), " ")
		if !strings.Contains(got, tc.want) || strings.Contains(got, tc.absent) {
			t.Errorf("%s mode %d: %q", tc.example, tc.mode, got)
		}
	}
}
