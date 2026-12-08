package gui

import (
	"fmt"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/audio"
	"pi-workspace.local/workspace/internal/protocol"
	palette "pi-workspace.local/workspace/internal/theme"
)

func (a *app) paneHeader(c *ui.Context, tab *protocol.LayoutTab, node protocol.LayoutNode, title string) {
	panes := orderedPanes(tab)
	ui.Column(c.Key("pane-header")).Height(28).Clip().Children(func() {
		header := func() {
			row := ui.Row(c).FillWidth().Height(28).AlignItems(ui.Center)
			row.Children(func() {
				index := 1
				for i, pane := range panes {
					if pane.Id == node.Id {
						index = i + 1
						break
					}
				}
				handle := ui.Row(c.Key("handle")).Grow(1).MinWidth(0).AlignItems(ui.Center)
				if !a.busy() && (len(panes) > 1 || a.canMovePaneToAnotherTab(tab, node)) {
					handle.Label("Drag " + title).Cursor(ui.CursorGrab).Drag(layoutDrag{tab: tab.Id, pane: node.Id})
				}
				titleColor := ink
				if a.selectedPane != node.Id {
					titleColor = muted
				}
				handle.Children(func() {
					if len(panes) > 1 {
						text(c, fmt.Sprintf("#%d", index), 11, muted).Font(monoFont).Width(paneTextInset).Shrink(0).Padding(0, 0, 0, 3)
					} else {
						handle.Padding(0, 0, 0, paneTextInset)
					}
					text(c, title, 13, titleColor).Grow(1).MinWidth(0).SingleLine().Tooltip(title)
				})
				if node.ConversationId != nil {
					if a.speechEnabled {
						p := a.panes[node.Id]
						active := a.speech != nil && a.speech.pane == node.Id
						label := "Enable speech for pane"
						if active {
							label = "Disable speech for pane"
						}
						button := iconButton(c, speakerIcon, label, p == nil || !p.connected || !audio.Available).Role(ui.RoleToggleButton).Checked(active).Margin(0, 8, 0, 0)
						if active {
							button.Background(panel)
						}
						if button.Clicked() {
							a.toggleSpeech(node.Id, p)
						}
					}
					if node.TreePosition == nil {
						if p := a.panes[node.Id]; p != nil {
							a.screenWatchButton(c, node.Id, p)
						}
					}
					label := "Hide thinking traces"
					if a.hideThinking {
						label = "Show thinking traces"
					}
					button := iconButton(c, bulbIcon, label, a.toolsPending).Margin(0, 8, 0, 0)
					if !a.hideThinking {
						button.Background(panel)
					}
					if button.Clicked() {
						a.hideThinking = !a.hideThinking
						show := !a.hideThinking
						if a.api != nil {
							a.updateTools(protocol.ToolSettingsChange{ShowThinking: &show})
						}
					}
				}
				if iconButton(c, closeIcon, "Close pane", a.busy()).Clicked() {
					a.requestClosePane(tab.Id, node.Id)
				}
			})
			row.ContextMenu(func(m *ui.Menu) {
				if m.Item("Rename pane").Disabled(a.busy()).Chosen() {
					a.nameEditor = &nameEditor{label: "Rename pane", value: title, save: func(name string) {
						a.save(func(layout *protocol.Layout) {
							t := &layout.Tabs[tabIndex(layout, tab.Id)]
							t.Nodes[nodeIndex(t, node.Id)].Name = &name
						})
					}}
				}
				if m.Item("Close pane").Disabled(a.busy()).Chosen() {
					a.requestClosePane(tab.Id, node.Id)
				}
			})
		}
		if len(panes) == 1 {
			ui.Row(c).FillWidth().MinWidth(0).Padding(0, paneGutter).Children(header)
		} else {
			paneContent(c, header)
		}
	})
}

func (a *app) requestClosePane(tab, node uuid.UUID) {
	if i := tabIndex(&a.layout, tab); i >= 0 {
		if j := nodeIndex(&a.layout.Tabs[i], node); j >= 0 {
			item := a.layout.Tabs[i].Nodes[j]
			if item.PendingFork != nil {
				a.notice = "Resolve the pending branch send before closing this pane."
				return
			}
		}
	}
	if p := a.panes[node]; p != nil && p.connected && p.state.Current.Status == "running" {
		a.closePaneConfirm = &paneDrag{tab: tab, pane: node}
		return
	}
	a.closePane(tab, node)
}

func (a *app) closePane(tab, node uuid.UUID) {
	if a.cwdEditor != nil && a.cwdEditor.id == node {
		a.cwdEditor = nil
	}
	a.save(func(layout *protocol.Layout) { closePane(&layout.Tabs[tabIndex(layout, tab)], node) })
}

func (a *app) paneStatusLine(c *ui.Context, tab *protocol.LayoutTab, node protocol.LayoutNode, cwd string, locked bool, p *pane) {
	paneContent(c, func() {
		ui.Row(c).Height(26).FillWidth().MinWidth(0).Clip().Padding(0, paneGutter, 0, paneTextInset).Gap(16).AlignItems(ui.Center).Children(func() {
			button := ui.ButtonBase(c).Label("Change directory").Tooltip(cwd).Grow(1).Shrink(1).MinWidth(0).Clip().Padding(2, 0).Radius(controlRadius).Disabled(a.busy() || locked)
			if button.Hovered() && !a.busy() && !locked {
				button.Background(panel)
			}
			button.Children(func() { pathLabel(c, cwd) })
			if button.Clicked() {
				a.pathError = ""
				a.cwdEditor = &editor{id: node.Id, value: cwd}
			}
			// Where on the left; what is answering, and how full it is, on the right.
			ui.Row(c).Gap(10).AlignItems(ui.Center).Shrink(1).MinWidth(0).Children(func() {
				a.modelChip(c, node, p, locked || a.busy())
				usage := p.state.Current.ContextUsage
				known := usage != nil && usage.Window > 0
				running := p.connected && p.state.Current.Status == protocol.Running
				if known || running {
					pct, tooltip := 0.0, "Context: not reported yet"
					if known {
						pct = palette.Percent(usage.Tokens, usage.Window)
						tooltip = fmt.Sprintf("Context: %s/%s (%s)", formatCount(usage.Tokens), formatCount(usage.Window), palette.PercentLabel(pct))
					}
					meter := ui.ButtonBase(c).Gap(meterGap).AlignItems(ui.Center).Shrink(0).Label("Context usage").Tooltip(tooltip).Cursor(ui.CursorPointer)
					if running {
						activity, reduceMotion := &p.activity, c.Preferences().ReduceMotion
						meter.DrawOver(func(painter *ui.Painter, bounds ui.Rect) {
							drawMeterWave(painter, bounds, activity, reduceMotion)
						})
					}
					meter.Children(func() {
						for i := range palette.MeterCells {
							color := ui.Hex(palette.MeterCellColor(i, pct))
							ui.Box(c.Key(i)).Size(meterCellWidth, meterCellHeight).Radius(1).Background(color)
						}
					})
					if meter.Clicked() {
						a.openContextScreen(node, cwd, p)
					}
				}
			})
		})
	})
}

func formatCount(n int) string {
	value := fmt.Sprint(n)
	start := 0
	if n < 0 {
		start = 1
	}
	for i := len(value) - 3; i > start; i -= 3 {
		value = value[:i] + "," + value[i:]
	}
	return value
}

func (a *app) directoryDialog(c *ui.Context, tab *protocol.LayoutTab, node protocol.LayoutNode, locked bool) {
	edit := a.cwdEditor
	if edit == nil || edit.id != node.Id {
		return
	}
	open := true
	ui.Modal(c.Key("change-directory"), &open, func() {
		ui.Column(c).Width(480).Gap(12).Children(func() {
			text(c, "Change directory", 16, ink).FontWeight(650)
			submitted := a.pathPicker(c, &edit.value)
			valid := strings.TrimSpace(edit.value) != "" && !a.busy() && !locked
			ui.Row(c).Gap(6).Justify(ui.End).Children(func() {
				if action(c, "Cancel", false) {
					open = false
				}
				if action(c, "Apply", !valid) || (valid && submitted) {
					a.changeCwd(tab.Id, node, expandHome(edit.value))
				}
			})
		})
	})
	if !open {
		a.cwdEditor = nil
	}
}
