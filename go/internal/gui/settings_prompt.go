package gui

import (
	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

func (a *app) agentPromptPanel(c *ui.Context) {
	ui.Column(c).Fill().Gap(12).Children(func() {
		text(c, "Agent Prompt", 16, ink).FontWeight(650)
		if !a.backendOnline {
			text(c, "Backend unavailable", 13, muted)
			return
		}
		if a.toolsError != "" {
			text(c, clean(a.toolsError), 12, warning)
		}
		if !a.toolsLoaded || a.toolsStatus.UserAgentsMd == nil {
			text(c, "Agent prompt settings unavailable", 13, muted)
			return
		}
		enabled := *a.toolsStatus.UserAgentsMd
		previous := enabled
		ui.Checkbox(c, &enabled, "Load ~/AGENTS.md").Disabled(a.toolsPending)
		if enabled != previous {
			a.updateTools(protocol.ToolSettingsChange{UserAgentsMd: &enabled})
		}
		text(c, "Read personal instructions when starting a new conversation. Existing conversations keep their original instructions.", 12, muted)
	})
}
