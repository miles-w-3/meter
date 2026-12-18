package gui

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

var scheduleIcon = ui.MustParseSVG([]byte(`<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 6v6l4 2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`))

type scheduleClosure struct {
	next    protocol.Layout
	done    func()
	message string
}

type schedulePanel struct {
	data                                         protocol.ScheduleView
	scope, section, expanded, message, historyID string
	offset                                       int
	busy                                         bool
	draft                                        *protocol.ScheduleItem
	minutes, preview, previewKey                 string
	confirm                                      *protocol.ScheduleRequest
}

func (a *app) openSchedules(selected string) {
	a.schedule = &schedulePanel{scope: "All projects", section: "Upcoming", expanded: selected}
	a.refreshCatalog()
	a.scheduleRequest(protocol.ScheduleRequest{Action: "list"})
}

func (a *app) scheduleRequest(input protocol.ScheduleRequest) {
	s := a.schedule
	if s == nil || s.busy {
		return
	}
	s.busy = true
	api, ctx := a.api, a.ctx
	offset := s.offset
	if input.Action == "list" {
		input.Offset = &offset
		if s.section == "History" && s.historyID != "" {
			input.Id = new(s.historyID)
		}
	}
	go func() {
		v, err := api.Schedules(ctx, input)
		a.update(func() {
			if a.schedule != s {
				return
			}
			s.busy = false
			if err != nil {
				s.message = err.Error()
				return
			}
			a.schedulePaused = v.Paused
			switch input.Action {
			case "list":
				s.data = v
				a.scheduleAttention = v.Attention
			case "preview":
				s.preview = v.Message
				s.previewKey = scheduleKey(input)
				s.message = ""
			default:
				s.draft = nil
				s.message = v.Message
				if input.Action == "delete" && strings.Contains(v.Message, "handed off") {
					s.section = "History"
					s.offset = 0
				}
				a.scheduleRequest(protocol.ScheduleRequest{Action: "list"})
			}
		})
	}()
}

func (a *app) scheduleReceipt(c *ui.Context, msg message) {
	var r struct {
		Receipt string
		Item    protocol.ScheduleItem
	}
	if json.Unmarshal([]byte(msg.text), &r) != nil || r.Receipt == "" {
		return
	}
	ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
		text(c, r.Receipt, 12, accent).SingleLine().Grow(1)
		if ghost(c, "View schedules", false) {
			a.openSchedules(r.Item.Id)
		}
	})
}

func (a *app) scheduleDialog(c *ui.Context) {
	if close := a.scheduleClose; close != nil {
		open := true
		ui.Modal(c.Key("schedule-close"), &open, func() {
			ui.Column(c).Width(440).Gap(10).Children(func() {
				pageTitle(c, "Close with scheduled tasks?")
				text(c, close.message, 13, ink)
				text(c, "Keep running makes these tasks persistent. Pausing leaves already accepted work running.", 13, muted)
				ui.Row(c).Gap(6).Children(func() {
					if action(c, "Cancel", false) {
						open = false
					}
					for _, op := range []struct {
						label  string
						choice protocol.LayoutScheduleClose
					}{{"Close and pause", "pause"}, {"Keep running", "keep"}} {
						if action(c, op.label, false) {
							a.scheduleClose = nil
							close.next.ScheduleClose = &op.choice
							a.saveLayout(close.next, close.done)
						}
					}
				})
			})
		})
		if !open {
			a.scheduleClose = nil
		}
		return
	}
	s := a.schedule
	if s == nil {
		return
	}
	open := true
	ui.Modal(c.Key("schedule-panel"), &open, func() {
		ui.Column(c).Width(740).Gap(10).Children(func() {
			ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
				pageTitle(c, "Scheduled tasks")
				ui.Box(c).Grow(1)
				if s.data.Paused {
					text(c, "All schedules paused", 13, warning)
					if action(c, "Resume all", s.busy) {
						a.scheduleRequest(protocol.ScheduleRequest{Action: "resumeAll"})
					}
				} else if action(c, "Pause all", s.busy) {
					a.scheduleRequest(protocol.ScheduleRequest{Action: "pauseAll"})
				}
				if action(c, "Done", false) {
					open = false
				}
			})
			if s.message != "" {
				text(c, s.message, 12, warning)
			}
			if s.confirm != nil {
				req := *s.confirm
				label := "Run this overdue task now?"
				if req.Action == "delete" {
					label = "Delete future occurrences? Accepted work will continue."
				}
				if req.Action == "run" {
					label = "Run now and consume this one-time occurrence?"
				}
				text(c, label, 14, ink)
				ui.Row(c).Gap(6).Children(func() {
					if action(c, "Cancel", false) {
						s.confirm = nil
					}
					if action(c, "Confirm", s.busy) {
						s.confirm = nil
						req.Confirm = new(true)
						a.scheduleRequest(req)
					}
				})
			} else if s.draft != nil {
				a.scheduleEditor(c, s)
			} else {
				a.scheduleList(c, s)
			}
		})
	})
	if !open {
		a.schedule = nil
	}
}

func (a *app) focusedConversation() string {
	if p := a.panes[a.selectedPane]; p != nil {
		return p.conversation
	}
	return ""
}
func (a *app) scheduleTarget(id string) string {
	if id == "" {
		return "Unavailable"
	}
	for _, p := range a.catalog.Projects {
		if p.Conduit != nil && p.Conduit.Active == id {
			return p.Name + " · Conduit"
		}
	}
	if conversation, ok := a.metadata(id); ok {
		return a.title(conversation) + " · #" + id
	}
	return "Conversation #" + id
}
func (a *app) scheduleProject(id string) string {
	for _, p := range a.catalog.Projects {
		if p.Id == id {
			return p.Name
		}
	}
	return "No project"
}
func (a *app) scheduleList(c *ui.Context, s *schedulePanel) {
	p, _ := a.activeProject()
	current := a.focusedConversation()
	match := func(project, id string) bool {
		switch s.scope {
		case "Current project":
			return project != "" && project == p.Id
		case "Current conversation":
			return id != "" && id == current
		}
		return true
	}
	ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
		ui.MenuButton(c, s.scope, func(m *ui.Menu) {
			for _, name := range []string{"All projects", "Current project", "Current conversation"} {
				if m.Item(name).Disabled((name == "Current project" && p.Id == "") || (name == "Current conversation" && current == "")).Chosen() {
					s.historyID = ""
					s.scope = name
					s.offset = 0
					a.scheduleRequest(protocol.ScheduleRequest{Action: "list"})
				}
			}
		})
		for _, label := range []string{"Upcoming", "Paused", "History"} {
			if action(c, label, (s.section == label && s.historyID == "") || s.busy) {
				s.historyID = ""
				s.section = label
				s.offset = 0
				s.message = ""
				a.scheduleRequest(protocol.ScheduleRequest{Action: "list"})
			}
		}
		ui.Box(c).Grow(1)
		if action(c, "Refresh", s.busy) {
			s.message = ""
			a.scheduleRequest(protocol.ScheduleRequest{Action: "list"})
		}
		if action(c, "Create", s.busy) {
			d := time.Now().Add(time.Hour)
			zone := time.Local.String()
			if zone == "Local" {
				zone = os.Getenv("TZ")
				if zone == "" {
					link, _ := os.Readlink("/etc/localtime")
					_, zone, _ = strings.Cut(link, "zoneinfo/")
				}
			}
			if zone == "Local" || zone == "" {
				zone = "UTC"
				d = d.UTC()
			}
			life := protocol.ScheduleSpecLifetime("open")
			if p.Conduit != nil && p.Conduit.Active == current {
				life = "persistent"
			}
			s.draft = &protocol.ScheduleItem{Conversation: current, Spec: protocol.ScheduleSpec{Kind: "reminder", Repeat: "once", Start: d.Format("2006-01-02T15:04"), Zone: zone, Lifetime: &life}}
			s.minutes = "60"
			s.previewKey = ""
			s.message = ""
		}
	})
	if s.scope == "Current project" {
		text(c, p.Name, 12, accent)
	}
	if s.scope == "Current conversation" {
		text(c, a.scheduleTarget(current), 12, accent)
	}
	ui.Scroll(c).MaxHeight(390).Children(func() {
		ui.Column(c).FillWidth().Gap(6).Children(func() {
			count := 0
			if s.section == "History" {
				for _, r := range s.data.History {
					if !match(r.Project, r.Conversation) {
						continue
					}
					count++
					a.scheduleHistory(c.Key(r.Id), s, r)
				}
			} else {
				for _, item := range s.data.Items {
					paused := item.State == "paused" || item.State == "suspended"
					if item.State == "finished" || !match(item.Project, item.Conversation) || paused != (s.section == "Paused") {
						continue
					}
					count++
					a.scheduleRow(c.Key(item.Id), s, item)
				}
			}
			if count == 0 {
				label := "No matching tasks on this page"
				if s.busy {
					label = "Loading…"
				}
				text(c, label, 13, muted).Padding(12)
			}
		})
	})
	if s.section == "History" {
		ui.Row(c).Gap(8).Children(func() {
			if action(c, "Newer", s.busy || s.offset == 0) {
				s.offset -= 30
				a.scheduleRequest(protocol.ScheduleRequest{Action: "list"})
			}
			if action(c, "Older", s.busy || !s.data.More) {
				s.offset += 30
				a.scheduleRequest(protocol.ScheduleRequest{Action: "list"})
			}
		})
	}
	text(c, "Daemon · "+s.data.Daemon, 11, muted).SingleLine()
}

func (a *app) scheduleRow(c *ui.Context, s *schedulePanel, t protocol.ScheduleItem) {
	ui.Column(c).FillWidth().Padding(10).Gap(5).Background(panel).Radius(8).Children(func() {
		ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
			if action(c, t.Spec.Name, s.busy) {
				if s.expanded == t.Id {
					s.expanded = ""
				} else {
					s.expanded = t.Id
				}
			}
			text(c, string(t.Spec.Kind)+" · "+t.State, 12, accent)
			text(c, a.scheduleProject(t.Project)+" · "+a.scheduleTarget(t.Conversation), 12, muted).Grow(1).SingleLine()
		})
		cadence := string(t.Spec.Repeat)
		if cadence == "interval" && t.Spec.Minutes != nil {
			cadence = fmt.Sprintf("Every %d min", *t.Spec.Minutes)
		}
		text(c, cadence+" · "+t.Display, 13, ink)
		if t.Reason != "" {
			text(c, t.Reason, 12, warning)
		}
		if s.expanded != t.Id {
			return
		}
		text(c, t.Spec.Text, 13, ink).Selectable()
		text(c, fmt.Sprintf("Created by %s · %s · Last outcome %s", t.Creator, *t.Spec.Lifetime, t.Last), 12, muted)
		ui.Row(c).Gap(5).Children(func() {
			for _, op := range []struct{ id, label string }{{"update", "Edit"}, {"pause", "Pause"}, {"resume", "Resume"}, {"run", "Run now"}, {"delete", "Delete"}} {
				if !slices.Contains(t.Actions, op.id) {
					continue
				}
				if action(c, op.label, s.busy) {
					r := protocol.ScheduleRequest{Action: protocol.ScheduleRequestAction(op.id), Id: &t.Id, Revision: &t.Revision}
					switch {
					case op.id == "update":
						s.draft = &t
						s.previewKey = ""
						s.message = ""
						s.minutes = "60"
						if t.Spec.Minutes != nil {
							s.minutes = strconv.Itoa(*t.Spec.Minutes)
						}
					case op.id == "delete" || (t.Spec.Repeat == "once" && (op.id == "run" || op.id == "resume" && int64(t.Next) <= time.Now().UnixMilli())):
						s.confirm = &r
					default:
						a.scheduleRequest(r)
					}
				}
			}
			if action(c, "History", s.busy) {
				s.section = "History"
				s.offset = 0
				s.historyID = t.Id
				s.message = "History · " + t.Spec.Name
				a.scheduleRequest(protocol.ScheduleRequest{Action: "list"})
			}
			a.openScheduleTarget(c, t.Conversation)
		})
	})
}

func (a *app) openScheduleTarget(c *ui.Context, id string) {
	if action(c, "Open conversation", id == "" || a.busy() || a.schedule == nil || a.schedule.busy) {
		if conv, ok := a.metadata(id); ok {
			a.schedule = nil
			a.jumpTo(conv)
		} else {
			s, api, ctx := a.schedule, a.api, a.ctx
			s.busy = true
			go func() {
				target, err := api.Conversation(ctx, id)
				a.update(func() {
					if a.schedule != s {
						return
					}
					s.busy = false
					if err != nil {
						s.message = err.Error()
						return
					}
					if a.busy() {
						s.message = "Workspace busy. Try again."
						return
					}
					a.schedule = nil
					a.jumpTo(target)
				})
			}()
		}
	}
}
func (a *app) scheduleHistory(c *ui.Context, s *schedulePanel, r protocol.ScheduleRun) {
	ui.Column(c).FillWidth().Padding(10).Background(panel).Radius(8).Gap(5).Children(func() {
		ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
			if action(c, r.Name, false) {
				if s.expanded == r.Id {
					s.expanded = ""
				} else {
					s.expanded = r.Id
				}
			}
			status := r.Status
			if r.Delivered != nil {
				status = "Delivered to client"
			}
			text(c, status+" · "+time.UnixMilli(int64(r.Due)).Format("Jan 2 2006 15:04 MST"), 12, accent).Grow(1)
			a.openScheduleTarget(c, r.Conversation)
		})
		if s.expanded == r.Id {
			text(c, r.Text, 13, ink).Selectable()
			info := r.Detail + " · " + a.scheduleTarget(r.Conversation)
			if r.Submission != "" {
				info += " · Submission " + r.Submission
			}
			if r.Tokens != nil {
				info += fmt.Sprintf(" · %d answer tokens (total usage)", *r.Tokens)
			}
			text(c, info, 12, muted)
		}
	})
}

func scheduleKey(req protocol.ScheduleRequest) string {
	b, _ := json.Marshal([]any{req.Spec, req.Target})
	return string(b)
}

func (a *app) scheduleEditor(c *ui.Context, s *schedulePanel) {
	d := s.draft
	spec := &d.Spec
	ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
		if d.Id == "" {
			ui.MenuButton(c, "Target", func(m *ui.Menu) {
				for _, conversation := range a.catalog.Conversations {
					if a.retired(conversation.Id) {
						continue
					}
					if m.Item(a.scheduleTarget(conversation.Id)).Chosen() {
						d.Conversation = conversation.Id
						spec.Lifetime = new(protocol.ScheduleSpecLifetime("open"))
						for _, p := range a.catalog.Projects {
							if p.Conduit != nil && p.Conduit.Active == d.Conversation {
								spec.Lifetime = new(protocol.ScheduleSpecLifetime("persistent"))
							}
						}
					}
				}
			})
		}
		text(c, a.scheduleTarget(d.Conversation), 13, accent).Grow(1).SingleLine()
		for _, kind := range []protocol.ScheduleSpecKind{"reminder", "prompt"} {
			if action(c, string(kind), kind == spec.Kind) {
				spec.Kind = kind
			}
		}
	})
	ui.TextInput(c, &spec.Name).Label("Task name").Placeholder("Task name")
	ui.TextAreaBase(c, &spec.Text).Lines(2, 5).Label("Reminder or prompt").Placeholder("Reminder text or agent instructions").Background(panel).Padding(8)
	ui.Row(c).Gap(8).Children(func() {
		ui.TextInput(c, &spec.Start).Label("First local date and time").Placeholder("YYYY-MM-DDTHH:mm").Width(210)
		ui.TextInput(c, &spec.Zone).Label("Time zone").Placeholder("America/Chicago").Width(190)
		ui.MenuButton(c, string(spec.Repeat), func(m *ui.Menu) {
			for _, v := range []protocol.ScheduleSpecRepeat{"once", "daily", "weekly", "monthly", "interval"} {
				if m.Item(string(v)).Chosen() {
					spec.Repeat = v
				}
			}
		})
		if spec.Repeat == "interval" {
			ui.TextInput(c, &s.minutes).Label("Minutes").Width(100)
		}
	})
	ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
		for _, op := range []struct {
			label string
			value protocol.ScheduleSpecLifetime
		}{{"While open", "open"}, {"Persistent", "persistent"}} {
			if action(c, op.label, spec.Lifetime != nil && *spec.Lifetime == op.value) {
				spec.Lifetime = &op.value
			}
		}
		label := "Notification only · no model call"
		if spec.Kind == "prompt" {
			label = "Uses the target model · queues when busy"
		}
		text(c, label, 12, muted)
	})
	copy := *spec
	copy.Minutes = nil
	if spec.Repeat == "interval" {
		n, _ := strconv.Atoi(s.minutes)
		copy.Minutes = &n
	}
	req := protocol.ScheduleRequest{Action: "preview", Target: new(d.Conversation), Spec: &copy}
	if d.Id != "" {
		req.Id = &d.Id
		req.Revision = &d.Revision
	}
	checked := scheduleKey(req) == s.previewKey
	if checked {
		text(c, s.preview, 13, accent)
	}
	ui.Row(c).Gap(8).Justify(ui.End).Children(func() {
		if action(c, "Cancel", s.busy) {
			s.draft = nil
			s.message = ""
		}
		if action(c, "Preview next run", s.busy || d.Conversation == "" || strings.TrimSpace(copy.Name) == "" || strings.TrimSpace(copy.Text) == "") {
			a.scheduleRequest(req)
		}
		if action(c, "Save schedule", s.busy || !checked) {
			req.Action = "create"
			if d.Id != "" {
				req.Action = "update"
				req.Target = nil
			}
			a.scheduleRequest(req)
		}
	})
}

// Only the GUI holding the short delivery lease displays the reminder.
// An acknowledgement records receipt by the client, not proof the user read it.
func (a *app) watchSchedules() {
	ticker := time.NewTicker(4 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-a.ctx.Done():
			return
		case <-ticker.C:
			a.update(func() {
				if !a.maySchedule || a.checkingSchedule || !a.backendOnline {
					return
				}
				a.checkingSchedule = true
				api, ctx := a.api, a.ctx
				go func() {
					v, err := api.Schedules(ctx, protocol.ScheduleRequest{Action: "poll"})
					a.update(func() {
						a.checkingSchedule = false
						if err != nil {
							return
						}
						a.schedulePaused, a.scheduleAttention = v.Paused, v.Attention
						if v.Lease != nil && len(v.History) > 0 {
							r := v.History[0]
							title := r.Name
							if r.Detail != "" {
								title += " · " + r.Detail + " · " + time.UnixMilli(int64(r.Due)).Format("Jan 2 15:04 MST")
							}
							a.writeToast = title + " · " + inboxPreview(r.Text)
							go func() {
								nativeReminder(ctx, title, r.Text)
								_, _ = api.Schedules(ctx, protocol.ScheduleRequest{Action: "ack", Lease: v.Lease})
							}()
						}
						if s := a.schedule; s != nil && !s.busy && s.draft == nil && s.confirm == nil && s.section != "History" {
							a.scheduleRequest(protocol.ScheduleRequest{Action: "list"})
						}
					})
				}()
			})
		}
	}
}

func nativeReminder(parent context.Context, title, body string) {
	ctx, cancel := context.WithTimeout(parent, 5*time.Second)
	defer cancel()
	switch runtime.GOOS {
	case "darwin":
		// Keep untrusted notification content out of the AppleScript source.
		cmd := exec.CommandContext(ctx, "/usr/bin/osascript", "-", title, body)
		cmd.Stdin = strings.NewReader("on run argv\n display notification (item 2 of argv) with title (item 1 of argv)\nend run")
		_ = cmd.Run()
	case "linux":
		_ = exec.CommandContext(ctx, "notify-send", "--app-name=Meter", "--", title, body).Run()
	}
}
