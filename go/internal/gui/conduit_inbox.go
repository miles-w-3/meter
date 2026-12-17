package gui

import (
	"fmt"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/protocol"
)

type conduitInboxState struct {
	project  protocol.Project
	data     protocol.ConduitInbox
	selected map[string]bool
	expanded map[string]bool
	busy     bool
	err      string
}

func (a *app) openInbox(p protocol.Project) {
	a.inbox = &conduitInboxState{project: p, selected: map[string]bool{}, expanded: map[string]bool{}}
	a.inboxRequest("list", nil, 0)
}
func (a *app) inboxRequest(action string, events []string, offset int) {
	s := a.inbox
	if s == nil || s.busy || s.project.Conduit == nil {
		return
	}
	s.busy = true
	input := protocol.ConduitInboxRequest{ProjectId: uuid.MustParse(s.project.Id), Expected: s.project.Conduit.Active, Action: protocol.ConduitInboxRequestAction(action), Offset: &offset}
	if events != nil {
		input.Events = &events
	}
	go func() {
		data, err := a.api.ConduitInbox(a.ctx, input)
		a.update(func() {
			if a.inbox != s {
				return
			}
			s.busy = false
			if err != nil {
				s.err = err.Error()
				return
			}
			s.err = ""
			s.data = data
			s.selected = map[string]bool{}
			for i := range a.catalog.Projects {
				if a.catalog.Projects[i].Id == s.project.Id && a.catalog.Projects[i].Conduit != nil && a.catalog.Projects[i].Conduit.Active == s.project.Conduit.Active {
					a.catalog.Projects[i].Conduit.Pending = data.Pending
				}
			}
		})
	}()
}
func (a *app) inboxSource(s *conduitInboxState, id string) {
	project := uuid.MustParse(s.project.Id)
	item, ok := a.metadata(id)
	if !ok {
		item = protocol.Conversation{Id: id, ProjectId: &project}
	}
	a.inbox = nil
	a.jumpTo(item)
}
func inboxPreview(value string) string {
	value = strings.ReplaceAll(value, "\n", " ")
	r := []rune(value)
	if len(r) > 180 {
		return string(r[:180]) + "…"
	}
	return value
}
func (a *app) conduitInboxDialog(c *ui.Context) {
	s := a.inbox
	if s == nil {
		return
	}
	p, ok := a.activeProject()
	if !ok || p.Id != s.project.Id || p.Conduit == nil || p.Conduit.Active != s.project.Conduit.Active {
		a.inbox = nil
		return
	}
	open := true
	ui.Modal(c.Key("conduit-inbox"), &open, func() {
		ui.Column(c).Width(620).Gap(8).Children(func() {
			pageTitle(c, fmt.Sprintf("Inbox · %d pending", s.data.Pending))
			if s.err != "" {
				text(c, s.err, 12, ink)
			}
			if s.busy {
				text(c, "Loading…", 12, muted)
			}
			ui.Row(c).Gap(6).Children(func() {
				if action(c, "Refresh inbox", s.busy) {
					a.inboxRequest("list", nil, s.data.Offset)
				}
				if action(c, "Select available", s.busy) {
					for _, e := range s.data.Events {
						if !e.InFlight {
							s.selected[e.Event] = true
						}
					}
				}
				if action(c, "Clear selection", s.busy || len(s.selected) == 0) {
					s.selected = map[string]bool{}
				}
			})
			ui.Scroll(c).MaxHeight(370).Children(func() {
				ui.Column(c).Gap(8).Children(func() {
					for _, event := range s.data.Events {
						e := event
						ui.Column(c.Key(e.Event)).FillWidth().Padding(6).Gap(4).Background(panel).Children(func() {
							ui.Row(c).Gap(5).Children(func() {
								label := "Select"
								if s.selected[e.Event] {
									label = "Selected"
								}
								if action(c, label, s.busy || e.InFlight) {
									if s.selected[e.Event] {
										delete(s.selected, e.Event)
									} else {
										s.selected[e.Event] = true
									}
								}
								text(c, e.Kind+" · worker "+e.Source, 12, ink)
								if e.InFlight {
									text(c, "In flight", 12, muted)
								}
								label = "Expand"
								if s.expanded[e.Event] {
									label = "Collapse"
								}
								if action(c, label, false) {
									s.expanded[e.Event] = !s.expanded[e.Event]
								}
								if action(c, "Open worker", s.busy || a.busy()) {
									a.inboxSource(s, e.Source)
								}
								if action(c, "Dismiss", s.busy || e.InFlight) {
									a.inboxRequest("dismiss", []string{e.Event}, s.data.Offset)
								}
							})
							if s.expanded[e.Event] {
								text(c, e.Text, 12, ink)
								text(c, e.Evidence, 11, muted)
								if e.Truncated {
									text(c, "Retained output truncated; open the worker for original history.", 11, muted)
								}
							} else {
								text(c, inboxPreview(e.Text), 12, muted)
							}
						})
					}
					if len(s.data.Events) == 0 && !s.busy {
						text(c, "No pending outcomes on this page.", 12, muted)
					}
				})
			})
			ui.Row(c).Gap(6).Children(func() {
				if action(c, "Previous", s.busy || s.data.Offset == 0) {
					offset := s.data.Offset - 50
					if offset < 0 {
						offset = 0
					}
					a.inboxRequest("list", nil, offset)
				}
				if action(c, "Next", s.busy || !s.data.More) {
					a.inboxRequest("list", nil, s.data.Offset+50)
				}
				selected := make([]string, 0, len(s.selected))
				for _, e := range s.data.Events {
					if s.selected[e.Event] {
						selected = append(selected, e.Event)
					}
				}
				if action(c, "Dismiss selected", s.busy || len(selected) == 0) {
					a.inboxRequest("dismiss", selected, s.data.Offset)
				}
				if action(c, "Process selected", s.busy || len(selected) == 0 || len(selected) > 8 || p.Conduit.Mode != "manual") {
					a.inboxRequest("process", selected, s.data.Offset)
				}
				if action(c, "Close", false) {
					open = false
				}
			})
			text(c, "Process selected requires Manual mode and at most 8 events. Dismissal does not delete worker history.", 11, muted)
		})
	})
	if !open {
		a.inbox = nil
	}
}
func (a *app) conduitHistoryDialog(c *ui.Context) {
	p := a.conduitHistory
	if p == nil || p.Conduit == nil {
		return
	}
	open := true
	ui.Modal(c.Key("conduit-history"), &open, func() {
		ui.Column(c).Width(420).Gap(8).Children(func() {
			pageTitle(c, "Supervisor history")
			for _, id := range append([]string{p.Conduit.Active}, p.Conduit.Retired...) {
				if action(c, "Open supervisor "+id, a.busy()) {
					if id == p.Conduit.Active {
						if pane := a.panes[p.Conduit.Pane]; pane != nil && pane.connected {
							a.openTree(p.Conduit.Pane, pane)
						}
					} else {
						project := uuid.MustParse(p.Id)
						conversation, ok := a.metadata(id)
						if !ok {
							conversation = protocol.Conversation{Id: id, ProjectId: &project}
						}
						a.jumpTo(conversation)
					}
					open = false
				}
			}
			if action(c, "Close", false) {
				open = false
			}
		})
	})
	if !open {
		a.conduitHistory = nil
	}
}
