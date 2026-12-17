package gui

import (
	"fmt"
	"strings"

	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/transcript"
)

func outcomePreview(value string) string {
	value = strings.TrimSpace(value)
	runes := []rune(value)
	if len(runes) > 1200 {
		return string(runes[:1200]) + "…"
	}
	return value
}

// Render external worker output as a notification, never as a user message or
// executable Markdown. Expansion is local to this pane and durable entry ID.
func conduitOutcomeCard(c *ui.Context, p *pane, msg message) {
	data := msg.outcomes
	ui.Column(c.Key("outcomes:"+msg.id)).FillWidth().MinWidth(0).Padding(7, 10).Radius(8).Background(panel).Children(func() {
		button := ui.ButtonBase(c.Key("expand")).Label("Toggle Conduit outcomes").FillWidth().MinHeight(24).AlignItems(ui.Center).Gap(6).Radius(5)
		if button.Hovered() {
			button.Background(highlight)
		}
		button.Children(func() {
			ui.Icon(c, disclosureIcon(p.outcomesExpanded[msg.id])).Size(14, 14).Shrink(0).TextColor(muted)
			text(c, msg.text, 11, muted).Grow(1).MinWidth(0).SingleLine()
		})
		if button.Clicked() {
			if p.outcomesExpanded == nil {
				p.outcomesExpanded = make(map[string]bool)
			}
			p.outcomesExpanded[msg.id] = !p.outcomesExpanded[msg.id]
		}
		limit := len(data.Results)
		if !p.outcomesExpanded[msg.id] {
			limit = min(limit, 3)
		}
		for _, result := range data.Results[:limit] {
			text(c, transcript.ConduitSummary(result), 12, ink).FillWidth().SingleLine().Padding(3, 0, 0, 14)
			if p.outcomesExpanded[msg.id] {
				if preview := outcomePreview(result.Text); preview != "" {
					text(c, preview, 12, ink).FillWidth().Selectable().Padding(3, 0, 0, 14)
				}
				if result.Truncated || len([]rune(strings.TrimSpace(result.Text))) > 1200 {
					text(c, "Preview truncated · inspect the worker for details", 11, muted).Padding(2, 0, 0, 14)
				}
			}
		}
		if limit < len(data.Results) {
			text(c, fmt.Sprintf("%d more", len(data.Results)-limit), 11, muted).Padding(2, 0, 0, 14)
		}
	})
}
