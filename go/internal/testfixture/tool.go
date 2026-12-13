// Package testfixture provides input shared by the two frontend test suites.
package testfixture

import (
	"pi-workspace.local/workspace/internal/protocol"
	"strconv"
	"strings"
	"time"
)

func RunningTool() protocol.ConversationView {
	start := int(time.Now().Add(-11 * time.Second).UnixMilli())
	return protocol.ConversationView{ConversationId: "1", Status: "running", Tools: []protocol.LiveTool{{Name: "bash", Status: "running", StartedAt: &start}}}
}

// Exact timing boundaries are covered with a fixed clock in theme.TestLiveToolStats.
func HasElapsedSeconds(labels ...string) bool {
	for _, label := range labels {
		if raw, ok := strings.CutSuffix(label, "s"); ok {
			if seconds, err := strconv.Atoi(raw); err == nil && seconds >= 11 {
				return true
			}
		}
	}
	return false
}
