package gui

import (
	"context"
	"slices"

	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

func (a *app) refreshTools() {
	a.loadToolSettings(a.api.Tools)
}

func (a *app) updateTools(change protocol.ToolSettingsChange) {
	a.loadToolSettings(func(ctx context.Context) (protocol.ToolsStatus, error) {
		return a.api.UpdateTools(ctx, change)
	})
}

func (a *app) loadToolSettings(load func(context.Context) (protocol.ToolsStatus, error)) {
	if a.toolsPending || !a.backendOnline || !slices.Contains(a.backendInfo.Capabilities, "tool-settings") {
		return
	}
	a.toolsPending, a.toolsError = true, ""
	go func() {
		status, err := load(a.ctx)
		a.update(func() {
			a.toolsPending = false
			if err != nil {
				a.toolsError = err.Error()
				if a.toolsLoaded {
					a.applyDiffSettings(a.toolsStatus)
				}
				return
			}
			a.toolsStatus, a.toolsLoaded = status, true
			a.applyDiffSettings(status)
		})
	}()
}

func (a *app) applyDiffSettings(status protocol.ToolsStatus) {
	a.hideThinking = status.ShowThinking != nil && !*status.ShowThinking
	a.diffLayout = 0
	if status.DiffLayout == "unified" {
		a.diffLayout = 1
	}
	switch status.DiffInline {
	case "characters":
		a.diffInline = "Characters"
	case "off":
		a.diffInline = "Off"
	default:
		a.diffInline = "Words"
	}
}

func (a *app) toolsPanel(c *ui.Context) {
	settingsPage(c, "Tools", func() {
		if !a.backendOnline {
			text(c, "Not connected to the meter service.", 13, muted)
			return
		}
		if !slices.Contains(a.backendInfo.Capabilities, "tool-settings") {
			text(c, "This version of the service can't change tools. Restart it from Connection to update.", 13, muted)
			return
		}
		if a.toolsError != "" {
			noticeLine(c, a.toolsError)
		}
		if !a.toolsLoaded {
			text(c, "Loading…", 13, muted)
			return
		}
		if fetch := a.toolsStatus.WebFetch; fetch != nil {
			if enabled, changed := settingSwitch(c, "web-fetch", "Open web pages",
				"Lets the agent read pages at links directly. Web pages can contain misleading instructions.",
				fetch.Enabled, a.toolsPending); changed {
				var change protocol.ToolSettingsChange
				change.WebFetch = new(struct {
					Enabled *bool `json:"enabled,omitempty"`
				})
				change.WebFetch.Enabled = &enabled
				a.updateTools(change)
			}
		}
		web := a.toolsStatus.WebSearch
		if enabled, changed := settingSwitch(c, "web-search", "Search the web",
			"Each search provider you turn on receives the search queries. If one isn't available, the next is used.",
			web.Enabled, a.toolsPending); changed {
			var change protocol.ToolSettingsChange
			change.WebSearch = new(struct {
				Enabled  *bool                          `json:"enabled,omitempty"`
				Provider *protocol.SearchProviderChange `json:"provider,omitempty"`
			})
			change.WebSearch.Enabled = &enabled
			a.updateTools(change)
		}
		ui.Column(c).FillWidth().Gap(12).Padding(0, 0, 0, 16).Children(func() {
			for _, provider := range web.Providers {
				name, key := searchProviderLabel(provider.Id)
				if enabled, changed := settingSwitch(c, string(provider.Id), name, searchProviderStatus(provider, key),
					provider.Enabled, a.toolsPending || !web.Enabled); changed {
					var change protocol.ToolSettingsChange
					change.WebSearch = new(struct {
						Enabled  *bool                          `json:"enabled,omitempty"`
						Provider *protocol.SearchProviderChange `json:"provider,omitempty"`
					})
					change.WebSearch.Provider = &protocol.SearchProviderChange{
						Id: protocol.SearchProvider(provider.Id), Enabled: enabled,
					}
					a.updateTools(change)
				}
			}
		})
	})
}

func searchProviderLabel(id protocol.SearchProvider) (string, string) {
	switch string(id) {
	case "brave":
		return "Brave", "BRAVE_SEARCH_API_KEY"
	case "exa":
		return "Exa", "EXA_API_KEY"
	case "firecrawl":
		return "Firecrawl", "FIRECRAWL_API_KEY"
	default:
		return string(id), ""
	}
}

func searchProviderStatus(provider protocol.SearchProviderStatus, key string) string {
	switch string(provider.Status) {
	case "disabled":
		return ""
	case "missing_key":
		return "Needs an API key. Set " + key + " where the meter service runs, then restart it."
	case "storage_rights_required":
		return "Your Brave plan doesn't allow this kind of use. A plan with storage rights is needed."
	case "rate_limited":
		return "Too many searches. Try again shortly."
	case "unavailable":
		return "Not responding right now"
	case "auth_error":
		return "The API key was rejected"
	case "quota_exhausted":
		return "Out of search credits for this period"
	default:
		return "Ready"
	}
}
