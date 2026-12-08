package gui

import (
	"fmt"
	"strings"

	"github.com/Cyenoch/mygoicons/lucide"
	"github.com/egoist/mygo/ui"
)

// Shared building blocks, so every screen states things the same way.
// Settings pages, rows and notices should come from here rather than being
// assembled by hand.

// titleSize is the size of every page, dialog and popover title.
const titleSize = 16

var (
	alertIcon   = lucide.CircleAlert()
	infoIcon    = lucide.Info()
	historyIcon = lucide.GitBranch()
	returnIcon  = lucide.Undo2()
	discardIcon = lucide.Trash2()
)

func pageTitle(c *ui.Context, title string) ui.Element {
	return text(c, title, titleSize, ink).FontWeight(650)
}

// sectionHeading groups rows within a page.
func sectionHeading(c *ui.Context, label string) ui.Element {
	return text(c, label, 13, ink).FontWeight(650).Padding(6, 0, 0, 0)
}

// settingsPage lays out one Settings page: its title, then its rows in a
// region that scrolls when they do not fit.
func settingsPage(c *ui.Context, title string, body func()) {
	ui.Column(c).Fill().MinHeight(0).Gap(14).Children(func() {
		pageTitle(c, title)
		ui.Scroll(c).Grow(1).MinHeight(0).Children(func() {
			ui.Column(c).FillWidth().Gap(16).Padding(0, 10, 8, 0).Children(body)
		})
	})
}

// settingRow is a label with an optional description on the left and its
// control on the right.
func settingRow(c *ui.Context, key, label, description string, control func()) {
	ui.Row(c.Key(key)).FillWidth().MinWidth(0).AlignItems(ui.Center).Gap(16).Children(func() {
		ui.Column(c).Grow(1).MinWidth(0).Gap(3).Children(func() {
			text(c, label, 13, ink).FontWeight(600)
			if description != "" {
				text(c, description, 12, muted)
			}
		})
		if control != nil {
			ui.Row(c).Shrink(0).Gap(8).AlignItems(ui.Center).Children(control)
		}
	})
}

// settingSwitch is a row with an on/off switch. It reports the new value and
// whether it changed this frame.
func settingSwitch(c *ui.Context, key, label, description string, on, disabled bool) (bool, bool) {
	value := on
	settingRow(c, key, label, description, func() {
		ui.Switch(c, &value).Label(label).Disabled(disabled)
	})
	return value, value != on
}

// settingChoice is a row with a segmented choice. It reports whether the
// choice changed this frame.
func settingChoice(c *ui.Context, key, label, description string, selected *int, disabled bool, options ...string) bool {
	before := *selected
	settingRow(c, key, label, description, func() {
		ui.Segmented(c, selected, options...).Label(label).Disabled(disabled)
	})
	return *selected != before
}

// disclosure is a "› Label" row that shows body when open.
func disclosure(c *ui.Context, key, label string, open *bool, body func()) {
	ui.Column(c.Key(key)).FillWidth().MinWidth(0).Gap(12).Children(func() {
		toggle := ui.ButtonBase(c).Label(label).Role(ui.RoleToggleButton).Checked(*open).
			AlignSelf(ui.Start).MinHeight(26).Gap(6).Padding(0, 6, 0, 2).Radius(controlRadius).AlignItems(ui.Center)
		if toggle.Hovered() {
			toggle.Background(panel)
		}
		toggle.Children(func() {
			ui.Icon(c, disclosureIcon(*open)).Size(14, 14).TextColor(muted)
			text(c, label, 13, ink).FontWeight(600)
		})
		if toggle.Clicked() {
			*open = !*open
		}
		if *open {
			ui.Column(c).FillWidth().MinWidth(0).Gap(14).Padding(0, 0, 0, 22).Children(body)
		}
	})
}

func disclosureIcon(open bool) *ui.SVG {
	if open {
		return treeExpandedIcon
	}
	return treeCollapsedIcon
}

// Notices that report something finished, rather than a problem.
const (
	noticeWatchStopped = "Screen watch stopped"
	noticeWatchTimeUp  = "Screen watch finished at its time limit"
	noticeWatchIdle    = "Screen watch stopped because the screen stopped changing"
)

var infoNotices = map[string]bool{noticeWatchStopped: true, noticeWatchTimeUp: true, noticeWatchIdle: true}

// noticeLine shows a notice the same way everywhere. Progress ("…") is
// plain, information carries an info mark, and anything else is a problem
// shown in the warning color with the full error in its tooltip.
func noticeLine(c *ui.Context, message string) ui.Element {
	summary, detail := friendlyError(message)
	color, icon := warning, alertIcon
	switch {
	case strings.HasSuffix(summary, "…"):
		color, icon = muted, nil
	case infoNotices[message]:
		color, icon = muted, infoIcon
	}
	row := ui.Row(c).FillWidth().MinWidth(0).Gap(6).AlignItems(ui.Start)
	row.Children(func() {
		if icon != nil {
			ui.Icon(c, icon).Size(14, 14).Shrink(0).TextColor(color).Margin(1, 0, 0, 0)
		}
		line := text(c, summary, 12, color).Grow(1).MinWidth(0)
		if detail != "" {
			line.Tooltip(detail)
		}
	})
	return row
}

// friendlyError turns raw error text into a short sentence. The original is
// returned as detail when it says more than the summary.
func friendlyError(message string) (summary, detail string) {
	message = strings.TrimSpace(clean(message))
	if message == "" {
		return "", ""
	}
	lower := strings.ToLower(message)
	for _, unreachable := range []string{"connection refused", "connect: no such file", "broken pipe", "unexpected eof", "i/o timeout", "context deadline exceeded", "connection reset"} {
		if strings.Contains(lower, unreachable) || lower == "eof" || strings.HasSuffix(lower, ": eof") {
			return "Couldn't reach the meter service. Check Settings → Connection.", message
		}
	}
	summary, _, _ = strings.Cut(message, "\n")
	if len([]rune(summary)) > 160 {
		summary = string([]rune(summary)[:157]) + "…"
	}
	if r := []rune(summary); len(r) > 0 {
		summary = strings.ToUpper(string(r[0])) + string(r[1:])
	}
	if summary != message {
		detail = message
	}
	return summary, detail
}

// plural is "1 thing" or "n things".
func plural(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}

// thinkingLabel is a thinking level as people say it.
func thinkingLabel(level string) string {
	switch level {
	case "", "off":
		return "Off"
	case "xhigh":
		return "Extra high"
	case "max":
		return "Max"
	}
	return strings.ToUpper(level[:1]) + level[1:]
}
