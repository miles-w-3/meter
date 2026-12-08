package gui

import (
	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

func (a *app) historySettingsPanel(c *ui.Context) {
	settingsPage(c, "History search", func() {
		if !a.backendOnline {
			text(c, "Service unavailable", 13, muted)
			return
		}
		if a.toolsError != "" {
			noticeLine(c, a.toolsError)
		}
		if !a.toolsLoaded || a.toolsStatus.HistoryTools == nil {
			message := "History search settings unavailable"
			if a.toolsPending {
				message = "Loading history search settings…"
			}
			text(c, message, 13, muted)
			return
		}
		enabled, changed := settingSwitch(c, "history-tools", "Allow agents to search and read history",
			"Agents can look up earlier messages and tool results in this conversation or its project. Lookups add excerpts to the model's context.",
			*a.toolsStatus.HistoryTools, a.toolsPending)
		if changed {
			a.updateTools(protocol.ToolSettingsChange{HistoryTools: &enabled})
		}
	})
}
