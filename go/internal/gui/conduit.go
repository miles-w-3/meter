package gui

import (
	"slices"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/protocol"
)

func (a *app) pin(layout *protocol.Layout, project uuid.UUID) {
	for _, p := range a.catalog.Projects {
		g := p.Conduit
		if p.Id != project.String() || g == nil || tabIndex(layout, g.Tab) >= 0 {
			continue
		}
		tab := protocol.LayoutTab{Id: g.Tab, ProjectId: &project, Name: new("Conduit"), Root: g.Pane,
			Nodes: []protocol.LayoutNode{{Id: g.Pane, ConversationId: &g.Active}}}
		layout.Tabs = append(layout.Tabs, tab)
		layout.ActiveTab = &tab.Id
	}
}

func (a *app) pinned(id uuid.UUID) bool {
	for _, p := range a.catalog.Projects {
		if g := p.Conduit; g != nil && (g.Tab == id || g.Pane == id) {
			return true
		}
	}
	return false
}

// Defer external layout adoption while an editor holds unsaved layout input.
func (a *app) canRefreshConduitLayout(revision int) bool {
	return !a.busy() && revision > a.layout.Revision && a.tabEditor == nil && a.cwdEditor == nil && !a.projectForm
}

// Poll only lightweight state for the visible project. The daemon owns collection.
func (a *app) watchConduit() {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-a.ctx.Done():
			return
		case <-ticker.C:
			a.update(func() {
				p, ok := a.activeProject()
				if !ok || p.Conduit == nil || a.busy() || a.checkingConduit {
					return
				}
				a.checkingConduit = true
				go func() {
					next, err := a.api.Conduit(a.ctx, p.Id)
					layout, layoutErr := a.api.Layout(a.ctx, a.name)
					a.update(func() {
						a.checkingConduit = false
						if err != nil || a.busy() || next.Conduit == nil {
							return
						}
						for i, item := range a.catalog.Projects {
							if item.Id != p.Id || item.Conduit != p.Conduit {
								continue
							}
							if next.Conduit.Active != p.Conduit.Active || (layoutErr == nil && a.canRefreshConduitLayout(layout.Revision)) {
								a.reload()
								return
							}
							a.catalog.Projects[i] = next
						}
					})
				}()
			})
		}
	}
}

func (a *app) changeConduit(p protocol.Project, action string) {
	if a.busy() || p.Conduit == nil {
		return
	}
	input := protocol.ConduitAction{ProjectId: uuid.MustParse(p.Id), Expected: p.Conduit.Active, Action: protocol.ConduitActionAction(action)}
	a.creating = true
	go func() {
		next, err := a.api.ControlConduit(a.ctx, input)
		a.update(func() {
			a.creating = false
			if err != nil {
				a.notice = err.Error()
				return
			}
			if action == "replace" {
				a.reload()
				return
			}
			for i, item := range a.catalog.Projects {
				if item.Id == p.Id {
					a.catalog.Projects[i] = next
				}
			}
		})
	}()
}

func (a *app) conduitBar(c *ui.Context, p protocol.Project, running bool) {
	g := p.Conduit
	ui.Row(c.Key("supervision")).FillWidth().Padding(4, 10).AlignItems(ui.Center).Gap(6).Children(func() {
		if action(c, "Process", a.busy() || running || g.Pending == 0) {
			a.changeConduit(p, "process")
		}
		ui.MenuButton(c, "Mode · "+g.Mode, func(m *ui.Menu) {
			for _, item := range []struct{ label, mode string }{{"Manual", "manual"}, {"Automatic", "automatic"}, {"Paused", "paused"}} {
				if m.Item(item.label).Disabled(a.busy()).Chosen() {
					a.changeConduit(p, item.mode)
				}
			}
		})
		ui.MenuButton(c, "Conduit options", func(m *ui.Menu) {
			if m.Item("Replace supervisor…").Disabled(a.busy() || running).Chosen() {
				a.replaceConduit = p
				a.confirmReplace = true
			}
			if m.Item("View supervisor history").Disabled(a.busy()).Chosen() {
				a.conduitHistory = &p
			}
		})
	})
}

func (a *app) retired(id string) bool {
	for _, p := range a.catalog.Projects {
		if p.Conduit != nil && slices.Contains(p.Conduit.Retired, id) {
			return true
		}
	}
	return false
}
