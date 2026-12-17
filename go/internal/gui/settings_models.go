package gui

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

func (a *app) refreshModels() {
	if a.modelsLoading {
		return
	}
	a.modelsLoading = true
	a.modelsError = ""
	go func() {
		inventory, err := a.api.Models(a.ctx)
		var defaults protocol.Settings
		var utility protocol.UtilitySettings
		if err == nil {
			defaults, err = a.api.Defaults(a.ctx)
		}
		if err == nil {
			utility, err = a.api.Utility(a.ctx)
		}
		a.update(func() {
			a.modelsLoading = false
			if err != nil {
				a.modelsError = err.Error()
				return
			}
			a.modelsInventory, a.modelDefaults = inventory, defaults
			a.utilitySettings = utility
			a.modelsLoaded = true
		})
	}()
}

func (a *app) refreshProvider(id string) {
	if a.modelsLoading {
		return
	}
	a.modelsLoading = true
	a.modelsError = ""
	go func() {
		inventory, err := a.api.RefreshProvider(a.ctx, id)
		a.update(func() {
			a.modelsLoading = false
			if err != nil {
				a.modelsError = err.Error()
				return
			}
			a.modelsInventory = inventory
			a.modelsLoaded = true
		})
	}()
}

func (a *app) setProvider(id string, enabled bool) {
	if a.modelsLoading {
		return
	}
	a.claudeStatusEpoch++
	a.modelsLoading = true
	a.modelsError = ""
	go func() {
		inventory, err := a.api.SetProvider(a.ctx, id, enabled)
		a.update(func() {
			a.modelsLoading = false
			if err != nil {
				a.modelsError = err.Error()
				return
			}
			a.modelsInventory = inventory
			a.modelsLoaded = true
		})
	}()
}

// setProviderSessions applies an optimistic choice, restoring the previous
// value and retaining the error when the backend rejects the update.
func (a *app) setProviderSessions(id string, sessions protocol.ProviderSessions) {
	if a.modelsLoading {
		return
	}
	var previous *protocol.ProviderSessions
	for i := range a.modelsInventory.Providers {
		if a.modelsInventory.Providers[i].Id == id {
			previous = a.modelsInventory.Providers[i].Sessions
			value := sessions
			a.modelsInventory.Providers[i].Sessions = &value
		}
	}
	a.claudeStatusEpoch++
	a.modelsLoading = true
	a.modelsError = ""
	go func() {
		inventory, err := a.api.SetProviderSessions(a.ctx, id, sessions)
		a.update(func() {
			a.modelsLoading = false
			if err != nil {
				for i := range a.modelsInventory.Providers {
					if a.modelsInventory.Providers[i].Id == id {
						a.modelsInventory.Providers[i].Sessions = previous
					}
				}
				a.modelsError = err.Error()
				a.claudeStatusAt = time.Time{}
				return
			}
			a.modelsInventory = inventory
			a.modelsLoaded = true
		})
	}()
}

func (a *app) modelsPanel(c *ui.Context) {
	settingsPage(c, "Models", func() {
		if a.modelsError != "" {
			noticeLine(c, a.modelsError)
		}
		if !a.modelsLoaded {
			text(c, "Loading models…", 13, muted)
			return
		}
		settingRow(c, "default-model", "Default model", "Used for new conversations. Change it for any conversation from its pane.", func() {
			a.modelChip(c, protocol.LayoutNode{}, &a.defaultModelPane, false)
		})
		settingRow(c, "utility-model", "Utility model", "Choose a separate model and thinking level for background tasks.", func() {
			a.modelChip(c, protocol.LayoutNode{}, &a.utilityModelPane, false)
		})
		u := a.utilitySettings
		if enabled, changed := settingSwitch(c, "utility-titles", "Automatically title conversations", "Send up to 4,000 characters of the first message in new conversations to the utility provider. No images or tools.", u.Enabled, a.utilityModelPane.modelPicker.pending || u.Model == nil); changed {
			u.Enabled = enabled
			a.saveUtility(u, false)
		}
		if on, changed := settingSwitch(c, "configured-models-only", "Hide unconfigured providers",
			"Applies to model dropdowns only.", a.configuredModelsOnly, false); changed {
			a.configuredModelsOnly = on
		}
		sectionHeading(c, "Providers")
		text(c, "Sign-ins from Pi are picked up automatically.", 12, muted)
		if len(a.modelsInventory.Providers) > 8 {
			ui.TextInputBase(c, &a.modelsFilter).Placeholder("Filter providers").Label("Filter providers").Padding(7, 9).Radius(inputRadius).Background(panel)
		}
		filter := strings.ToLower(strings.TrimSpace(a.modelsFilter))
		shown := 0
		for _, provider := range a.modelsInventory.Providers {
			if filter != "" && !strings.Contains(strings.ToLower(provider.Id+" "+provider.Name), filter) {
				continue
			}
			shown++
			a.providerRow(c, provider)
		}
		if shown == 0 {
			text(c, "No matching providers", 12, muted)
		}
	})
}

// providerRow is a provider as the Models page shows it: whether it is
// signed in, and a switch to use it.
func (a *app) providerRow(c *ui.Context, p protocol.ProviderInfo) {
	on := p.Enabled == nil || *p.Enabled
	status := providerStatusLabel(string(p.Status))
	if !on {
		status = "Off"
	}
	ui.Column(c.Key("provider-" + p.Id)).FillWidth().Gap(4).Children(func() {
		settingRow(c, "row", clean(p.Name), status, func() {
			if p.ExternalAuth != nil && on && action(c, "Check sign-in", a.modelsLoading) {
				a.refreshProvider(p.Id)
			}
			if p.Enabled != nil {
				value := *p.Enabled
				ui.Switch(c, &value).Label("Use " + clean(p.Name)).Disabled(a.modelsLoading)
				if value != *p.Enabled {
					a.setProvider(p.Id, value)
				}
			}
		})
		if p.ExternalAuth != nil && on && p.Status != protocol.ProviderInfoStatusConfigured {
			text(c, clean(*p.ExternalAuth), 12, muted)
		}
	})
}

// providerStatusLabel is a provider's sign-in state in plain words.
func providerStatusLabel(status string) string {
	switch status {
	case "configured":
		return "Signed in"
	case "unconfigured":
		return "Not signed in"
	}
	return "Sign-in status unknown"
}

func (a *app) providerStatus(c *ui.Context, p protocol.ProviderInfo) {
	status := string(p.Status)
	if p.Enabled != nil && !*p.Enabled {
		status = "disabled"
	}
	if p.Source != nil && *p.Source != "" && (p.Enabled == nil || *p.Enabled) {
		status += " · " + *p.Source
	}
	if p.CatalogSource != nil {
		status += " · models: " + string(*p.CatalogSource)
	}
	ui.Column(c.Key("provider-" + p.Id)).Gap(4).Children(func() {
		ui.Row(c).Gap(8).Children(func() {
			text(c, clean(p.Name), 12, ink).Grow(1).SingleLine()
			text(c, clean(status), 11, muted).SingleLine().MaxWidth(250)
			if p.Enabled != nil {
				label := "Enable"
				if *p.Enabled {
					label = "Disable"
				}
				if action(c, label, a.modelsLoading) {
					a.setProvider(p.Id, !*p.Enabled)
				}
			}
			if p.ExternalAuth != nil && (p.Enabled == nil || *p.Enabled) && action(c, "Refresh login & models", a.modelsLoading) {
				a.refreshProvider(p.Id)
			}
		})
		if p.ExternalAuth != nil && (p.Enabled == nil || *p.Enabled) && p.Status != protocol.ProviderInfoStatusConfigured {
			text(c, clean(*p.ExternalAuth), 11, muted)
		}
	})
}

var (
	keepaliveChoices = []int{15, 30, 60, 120, 240}
	toolWaitChoices  = []int{15, 30, 60}
	parkedChoices    = []int{1, 2, 3, 4, 5, 6}
)

// providerSessions shows how long a provider keeps each conversation's
// session process, and how many it keeps.
func (a *app) providerSessions(c *ui.Context, id string, current protocol.ProviderSessions, blocked bool) {
	ui.Column(c.Key("sessions")).Gap(6).Padding(4, 0, 2, 12).Children(func() {
		a.sessionLimit(c, "keepalive", "Keep idle sessions", current.KeepaliveMinutes, keepaliveChoices, blocked, minutesLabel, func(v int) {
			next := current
			next.KeepaliveMinutes = v
			a.setProviderSessions(id, next)
		})
		a.sessionLimit(c, "tool-wait", "Keep sessions waiting on a tool", current.ToolWaitMinutes, toolWaitChoices, blocked, minutesLabel, func(v int) {
			next := current
			next.ToolWaitMinutes = v
			a.setProviderSessions(id, next)
		})
		a.sessionLimit(c, "parked", "Maximum parked sessions", current.MaxParked, parkedChoices, blocked, func(n int) string { return fmt.Sprint(n) }, func(v int) {
			next := current
			next.MaxParked = v
			a.setProviderSessions(id, next)
		})
		text(c, "This limits parked processes, not active runs. A parked session may be retired while waiting on a tool if the pool is full.", 11, muted)
	})
}

// sessionLimit shows one limit as a choice, keeping a saved value that is not
// among the usual ones.
func (a *app) sessionLimit(c *ui.Context, key, label string, current int, choices []int, blocked bool, format func(int) string, save func(int)) {
	if !slices.Contains(choices, current) {
		choices = append(slices.Clone(choices), current)
		slices.Sort(choices)
	}
	options := make([]string, len(choices))
	for i, choice := range choices {
		options[i] = format(choice)
	}
	selected := format(current)
	ui.Row(c.Key(key)).FillWidth().AlignItems(ui.Center).Gap(12).Children(func() {
		text(c, label, 12, ink).Grow(1)
		before := selected
		ui.Select(c, &selected, options).Label(label).Disabled(a.modelsLoading || blocked)
		if selected != before {
			if i := slices.Index(options, selected); i >= 0 {
				save(choices[i])
			}
		}
	})
}

func minutesLabel(minutes int) string {
	switch {
	case minutes == 60:
		return "1 hour"
	case minutes%60 == 0:
		return fmt.Sprintf("%d hours", minutes/60)
	default:
		return fmt.Sprintf("%d min", minutes)
	}
}

func (a *app) saveUtility(value protocol.UtilitySettings, close bool) {
	picker := &a.utilityModelPane.modelPicker
	picker.pending, picker.error = true, ""
	a.modelsError = ""
	go func() {
		updated, err := a.api.SetUtility(a.ctx, value)
		a.update(func() {
			picker.pending = false
			if err != nil {
				a.modelsError = err.Error()
				picker.error = err.Error()
				return
			}
			a.utilitySettings = updated
			picker.open = picker.open && !close
		})
	}()
}
