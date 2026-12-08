package gui

import (
	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

func (a *app) historySettingsPanel(c *ui.Context) {
	ui.Column(c).Fill().Gap(12).Children(func() {
		text(c, "History Search", 16, ink).FontWeight(650)
		if !a.backendOnline {
			text(c, "Backend unavailable", 13, muted)
			return
		}
		if a.toolsError != "" {
			text(c, clean(a.toolsError), 12, warning)
		}
		if !a.toolsLoaded || a.toolsStatus.HistoryTools == nil {
			message := "History search settings unavailable"
			if a.toolsPending {
				message = "Loading history search settings…"
			}
			text(c, message, 13, muted)
			return
		}
		previous := *a.toolsStatus.HistoryTools
		enabled := previous
		ui.Checkbox(c, &enabled, "Allow agents to search and read history").Disabled(a.toolsPending)
		if enabled != previous {
			a.updateTools(protocol.ToolSettingsChange{HistoryTools: &enabled})
		}
		text(c, "Agents can look up earlier messages and tool results in the current conversation or its project. A lookup adds excerpts to the conversation with the model.", 12, muted)
	})
}
