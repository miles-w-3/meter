package transcript

import (
	"encoding/json"
	"fmt"
	"strings"
)

// ConduitOutcomes is an untrusted notification body, not a user message.
type ConduitOutcomes struct {
	Results   []ConduitResult `json:"results"`
	Remaining int             `json:"remaining"`
}
type ConduitResult struct {
	Source    string `json:"source"`
	Kind      string `json:"kind"`
	Status    string `json:"status"`
	Text      string `json:"text"`
	Truncated bool   `json:"truncated"`
}

func parseConduitOutcomes(value string) (*ConduitOutcomes, string) {
	var data ConduitOutcomes
	if json.Unmarshal([]byte(value), &data) != nil || data.Results == nil || data.Remaining < 0 {
		return nil, "Conduit outcomes unavailable (invalid or truncated notification)"
	}
	for i := range data.Results {
		r := &data.Results[i]
		r.Source, r.Kind, r.Status, r.Text = clean(r.Source), clean(r.Kind), clean(r.Status), clean(r.Text)
	}
	label := fmt.Sprintf("Conduit outcomes · %d", len(data.Results))
	if data.Remaining > 0 {
		label += fmt.Sprintf(" · %d remaining", data.Remaining)
	}
	return &data, label
}

// ConduitSummary deliberately labels the origin rather than presenting worker
// content as a user or assistant message.
func ConduitSummary(r ConduitResult) string {
	source := strings.TrimSpace(strings.Join(strings.Fields(r.Source), " "))
	if source == "" {
		source = "unknown"
	}
	kind := strings.TrimSpace(strings.Join(strings.Fields(r.Kind), " "))
	if kind == "" {
		kind = "update"
	}
	status := strings.TrimSpace(strings.Join(strings.Fields(r.Status), " "))
	if status != "" && status != kind {
		kind += " · " + status
	}
	return "Worker " + source + " · " + kind
}
