package gui

import (
	"fmt"
	"path/filepath"
	"time"

	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

const claudeProviderID = "pi-claude-cli"

// Only show the page once the backend confirms the provider is enabled.
func (a *app) claudeProvider() (protocol.ProviderInfo, bool) {
	for _, p := range a.modelsInventory.Providers {
		if p.Id == claudeProviderID && p.Enabled != nil && *p.Enabled {
			return p, true
		}
	}
	return protocol.ProviderInfo{}, false
}

// The UI status is advisory: the backend independently enforces the guard.
// Poll while this page is visible so background conversations and other
// clients can unblock the controls without reopening Settings.
func (a *app) pollClaudeStatus(c *ui.Context) {
	const interval = 3 * time.Second
	if a.api == nil || a.ctx == nil || a.update == nil {
		return
	}
	if !a.claudeStatusLoading && !a.modelsLoading && time.Since(a.claudeStatusAt) >= interval {
		a.claudeStatusAt = time.Now()
		a.claudeStatusLoading = true
		epoch := a.claudeStatusEpoch
		go func() {
			inventory, err := a.api.Models(a.ctx)
			a.update(func() {
				a.claudeStatusLoading = false
				if epoch != a.claudeStatusEpoch {
					return
				}
				a.claudeStatusError = err != nil
				if err == nil {
					a.modelsInventory = inventory
					a.modelsLoaded = true
				}
			})
		}()
	}
	c.After(interval)
}

func (a *app) claudePanel(c *ui.Context) {
	a.pollClaudeStatus(c)
	ui.Column(c).FillWidth().Gap(10).Padding(0, 10, 8, 0).Children(func() {
		text(c, "Claude Code", 16, ink).FontWeight(650)
		if a.modelsError != "" {
			text(c, clean(a.modelsError), 12, warning)
		}
		p, enabled := a.claudeProvider()
		if !enabled {
			text(c, "Claude Code is disabled. Enable it in Models to configure its sessions.", 12, muted)
			return
		}
		a.providerStatus(c, p)
		text(c, "Runtime activity", 13, ink).FontWeight(650)
		if stats := p.SessionStats; stats != nil && !a.claudeStatusError {
			text(c, fmt.Sprintf("Live processes: %d · Active turns: %d", stats.LiveProcesses, stats.ActiveTurns), 12, ink)
			text(c, fmt.Sprintf("Parked: %d idle · %d waiting for tool results", stats.ParkedIdle, stats.ParkedWaitingForTools), 12, muted)
			sectionLabel(c, "PROCESSES")
			if len(stats.Processes) == 0 {
				text(c, "No live Claude Code processes.", 11, muted)
			}
			for _, process := range stats.Processes {
				claudeProcessRow(c, process)
			}
		} else {
			text(c, "Live activity unavailable.", 12, muted)
		}
		if p.Sessions == nil {
			text(c, "Session settings are unavailable on this backend.", 12, muted)
			return
		}
		unavailable := a.claudeStatusError || p.SessionsBusy == nil
		blocked := unavailable || *p.SessionsBusy
		if blocked {
			ui.Row(c).FillWidth().Padding(8).Radius(6).Background(panel).Children(func() {
				if unavailable {
					text(c, "Unable to verify conversation activity. Refresh or reconnect before changing session settings.", 12, warning)
				} else {
					message := "A Claude Code run is still active between provider calls. Wait for it to finish."
					if stats := p.SessionStats; stats != nil && (stats.ActiveTurns > 0 || stats.ParkedWaitingForTools > 0) {
						message = fmt.Sprintf("Waiting for Claude Code to finish (%d active turns, %d processes waiting for tools).", stats.ActiveTurns, stats.ParkedWaitingForTools)
					}
					text(c, message, 12, warning)
				}
			})
		}
		a.providerSessions(c, p.Id, *p.Sessions, blocked)
		if p.Sessions.DateOverride != nil {
			ui.Row(c.Key("date-override")).FillWidth().AlignItems(ui.Center).Gap(12).Children(func() {
				text(c, "Stabilize date reminders on replay (experimental)", 12, ink).Grow(1)
				enabled := *p.Sessions.DateOverride
				label := "Off"
				if enabled {
					label = "On"
				}
				if action(c, label, unavailable || a.modelsLoading) {
					next := *p.Sessions
					value := !enabled
					next.DateOverride = &value
					a.setProviderSessions(p.Id, next)
				}
			})
			text(c, "Keeps Claude Code's date-only reminder in the same prompt position after a process replay, preventing one known class of cache misses. Other replay differences can still miss. Detection is conservative but may mistake matching tool output for a reminder.", 11, muted)
		}
		if p.Sessions.CacheDiagnostics != nil {
			ui.Row(c.Key("cache-diagnostics")).FillWidth().AlignItems(ui.Center).Gap(12).Children(func() {
				text(c, "Capture prompt-cache mismatch bundles", 12, ink).Grow(1)
				enabled := *p.Sessions.CacheDiagnostics
				label := "Off"
				if enabled {
					label = "On"
				}
				if action(c, label, unavailable || a.modelsLoading) {
					next := *p.Sessions
					value := !enabled
					next.CacheDiagnostics = &value
					a.setProviderSessions(p.Id, next)
				}
			})
			text(c, "On a confirmed in-TTL replay miss, saves only the previous and replayed requests plus a manifest. Bundles contain exact prompt and tool content; the warning log prints their selectable absolute path.", 11, muted)
		}
	})
}

func claudeProcessRow(c *ui.Context, process protocol.ProviderProcessInfo) {
	title := "Claude Code process"
	if process.ConversationTitle != nil && *process.ConversationTitle != "" {
		title = *process.ConversationTitle
	} else if process.ConversationId != nil && *process.ConversationId != "" {
		title = "Conversation " + *process.ConversationId
	} else if base := filepath.Base(process.Cwd); base != "." && base != string(filepath.Separator) {
		title = base
	}
	state := map[string]string{
		"active":           "Active",
		"parked_idle":      "Parked",
		"waiting_for_tool": "Waiting for tool",
		"retiring":         "Retiring",
	}[string(process.State)]
	if state == "" {
		state = string(process.State)
	}
	age := "running " + backgroundDuration(int64(process.StartedAt), nil)
	if process.ParkedAt != nil {
		age = "parked " + backgroundDuration(int64(*process.ParkedAt), nil)
	}
	session := process.CliSessionId
	if len(session) > 8 {
		session = session[:8]
	}
	chat := ""
	if process.ConversationId != nil && *process.ConversationId != "" {
		chat = " · chat " + *process.ConversationId
	}
	ui.Column(c.Key(fmt.Sprintf("claude-process-%d", process.Pid))).Gap(2).Padding(7, 8).Radius(6).Background(panel).Children(func() {
		ui.Row(c).Gap(8).Children(func() {
			text(c, clean(title), 12, ink).Grow(1).SingleLine()
			text(c, state, 11, muted).NoWrap()
		})
		text(c, clean(process.Cwd), 11, muted).SingleLine()
		text(c, fmt.Sprintf("%s · PID %d · %s · session %s%s", clean(process.Model), process.Pid, age, session, chat), 11, muted).SingleLine()
	})
}
