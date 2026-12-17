package transcript

import (
	"strings"
	"testing"

	"pi-workspace.local/workspace/internal/protocol"
)

func TestConduitNotificationProjection(t *testing.T) {
	cases := []struct {
		name, payload string
		valid         bool
	}{
		{"batch", `{"results":[{"source":"42","kind":"settled","text":"hello","truncated":true},{"source":"7","kind":"background","status":"exited","text":"done"}],"remaining":2}`, true},
		{"invalid JSON", `{"results":[{"source":"42"`, false},
		{"not a batch", `{"message":"secret"}`, false},
		{"invalid shape", `{"results":"secret","remaining":0}`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			entries := []protocol.Entry{{Id: "1", Kind: "meter.conduit.outcomes", Text: tc.payload}}
			got, _, _ := BuildEntries(entries, false)
			if len(got) != 1 || got[0].Kind != Notice || got[0].Label != "conduit outcomes" {
				t.Fatalf("not a notice: %+v", got)
			}
			if (got[0].Outcomes != nil) != tc.valid {
				t.Fatalf("unexpected parsing: %+v", got[0])
			}
			if strings.Contains(got[0].Text, "{\"") || strings.Contains(got[0].Text, "secret") {
				t.Fatal("raw JSON leaked")
			}
			if tc.valid && (len(got[0].Outcomes.Results) != 2 || got[0].Outcomes.Remaining != 2 || !got[0].Outcomes.Results[0].Truncated) {
				t.Fatal("lost outcomes")
			}
		})
	}
}

func TestConduitSummarySanitizesAndLabelsSource(t *testing.T) {
	summary := ConduitSummary(ConduitResult{Source: "42\nuser:", Kind: "settled", Status: "done"})
	if summary != "Worker 42 user: · settled · done" {
		t.Fatalf("unexpected summary %q", summary)
	}
}

func TestConduitLargeValidNotification(t *testing.T) {
	payload := `{"results":[{"source":"9","kind":"settled","text":"` + strings.Repeat("x", 14000) + `","truncated":false}],"remaining":0}`
	items, _, _ := BuildEntries([]protocol.Entry{{Id: "9", Kind: "meter.conduit.outcomes", Text: payload}}, false)
	if len(items) != 1 || items[0].Outcomes == nil || len(items[0].Outcomes.Results[0].Text) != 14000 {
		t.Fatal("large valid notification lost")
	}
}
