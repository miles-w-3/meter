package gui

import (
	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

func (a *app) agentPromptPanel(c *ui.Context) {
	settingsPage(c, "Agent prompt", func() {
		if !a.backendOnline {
			text(c, "Not connected to the meter service.", 13, muted)
			return
		}
		if a.toolsError != "" {
			noticeLine(c, a.toolsError)
		}
		if !a.toolsLoaded {
			text(c, "Loading…", 13, muted)
			return
		}
		if a.toolsStatus.UserAgentsMd == nil {
			text(c, "Not available with this version of the service. Restart it from Connection to update.", 13, muted)
			return
		}
		if enabled, changed := settingSwitch(c, "agents-md", "Use personal instructions",
			"Adds ~/AGENTS.md to new conversations. Existing conversations keep the instructions they started with.",
			*a.toolsStatus.UserAgentsMd, a.toolsPending); changed {
			a.updateTools(protocol.ToolSettingsChange{UserAgentsMd: &enabled})
		}
	})
}
