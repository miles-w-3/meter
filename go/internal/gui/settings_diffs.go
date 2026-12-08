package gui

import (
	"slices"

	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

var diffInlineChoices = []string{"Words", "Characters", "Off"}

func (a *app) diffsPanel(c *ui.Context) {
	settingsPage(c, "Diffs", func() {
		disabled := a.toolsPending || !a.toolsLoaded
		if settingChoice(c, "layout", "Layout", "", &a.diffLayout, disabled, "Split", "Unified") {
			value := protocol.DiffLayout("split")
			if a.diffLayout == 1 {
				value = "unified"
			}
			a.updateTools(protocol.ToolSettingsChange{DiffLayout: &value})
		}
		inline := max(0, slices.Index(diffInlineChoices, a.diffInline))
		if settingChoice(c, "inline", "Highlight changes within lines", "", &inline, disabled, diffInlineChoices...) {
			a.diffInline = diffInlineChoices[inline]
			value := protocol.DiffInline([]string{"words", "characters", "off"}[inline])
			a.updateTools(protocol.ToolSettingsChange{DiffInline: &value})
		}
		if enabled, changed := settingSwitch(c, "computed", "Show changes from shell commands",
			"Records files before and after each shell command so its changes appear in the conversation. Only files in the project folder are included, and generated, binary or very large files may be skipped.",
			a.toolsStatus.ComputedDiffs, disabled || !a.backendOnline); changed {
			a.updateTools(protocol.ToolSettingsChange{ComputedDiffs: &enabled})
		}
		if a.toolsError != "" {
			noticeLine(c, a.toolsError)
		}
	})
}
