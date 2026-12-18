package gui

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/Cyenoch/mygoui/content"
	uitheme "github.com/Cyenoch/mygoui/theme"
	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

type BackendControls struct {
	Revision            string
	Dirty               bool
	StartupError        error
	CanRedeploy         bool
	Restart             func(context.Context, bool) (protocol.ServerInfo, error)
	Download            func(context.Context, string) error
	LoadDictationEngine func() (string, error)
	SaveDictationEngine func(string) error
	DictationStatus     func(string) string
	LoadAgentPath       func() (string, error)
	SaveAgentPath       func(string) error
	// SaveTheme remembers the palette chosen in Settings. ThemeOverride names
	// the flag or variable that chose this launch's palette, if one did.
	SaveTheme     func(string) error
	ThemeOverride string
}

func (a *app) applyBackendInfo(info protocol.ServerInfo) {
	if info.Generation != nil && (a.backendInfo.Generation == nil || *info.Generation != *a.backendInfo.Generation) {
		a.toolsLoaded = false
	}
	a.loadReadHeads(info.Id)
	a.backendInfo = info
	a.backendOnline = bool(info.Ready)
	if a.backendOnline {
		a.provider = info.Provider
	}
	a.mayRetry = slices.Contains(info.Capabilities, "retry-submit")
	a.mayAbort = slices.Contains(info.Capabilities, "abort-target")
	a.maySchedule = slices.Contains(info.Capabilities, "schedules")
	a.mayBackground = slices.Contains(info.Capabilities, "background-jobs")
	a.mayDictate = slices.Contains(info.Capabilities, "dictation")
	if a.update != nil && a.api != nil && a.backendOnline && !a.toolsLoaded {
		a.refreshTools()
	}
}

func (a *app) backendPanel(c *ui.Context) {
	if !a.backendOpen {
		return
	}
	ui.Modal(c.Key("settings"), &a.backendOpen, func() {
		ui.Column(c).Width(760).Gap(14).Children(func() {
			pageTitle(c, "Settings")
			ui.Row(c).Height(470).Gap(20).AlignItems(ui.Stretch).Children(func() {
				ui.Column(c).Width(145).Gap(4).Children(func() {
					a.settingsItem(c, "appearance", "Appearance")
					a.settingsItem(c, "models", "Models")
					if _, ok := a.claudeProvider(); ok {
						a.settingsItem(c, "claude", "Claude Code")
					}
					a.settingsItem(c, "prompt", "Agent prompt")
					a.settingsItem(c, "voice", "Voice")
					a.settingsItem(c, "tools", "Tools")
					a.settingsItem(c, "history", "History Search")
					a.settingsItem(c, "diffs", "Diffs")
					a.settingsItem(c, "backend", "Connection")
				})
				ui.Box(c).Width(1).Background(theme.Border)
				ui.Column(c).Grow(1).MinWidth(0).MinHeight(0).Children(func() {
					switch a.settingsSection {
					case "models":
						a.modelsPanel(c)
					case "claude":
						ui.Scroll(c).Grow(1).MinHeight(0).Children(func() { a.claudePanel(c) })
					case "prompt":
						a.agentPromptPanel(c)
					case "voice":
						a.speechPanel(c)
					case "tools":
						a.toolsPanel(c)
					case "history":
						a.historySettingsPanel(c)
					case "diffs":
						a.diffsPanel(c)
					case "backend":
						a.backendStatus(c)
					default:
						a.appearancePanel(c)
					}
				})
			})
			ui.Row(c).Justify(ui.End).Children(func() {
				if action(c, "Done", false) {
					a.stopSpeechPreview()
					a.backendOpen = false
				}
			})
		})
	})
	if !a.backendOpen {
		a.stopSpeechPreview()
	}
}

// settingsItem selects a page and loads what it shows, so each page is
// current when opened and none needs its own refresh button.
func (a *app) settingsItem(c *ui.Context, section, label string) {
	selected := a.settingsSection == section || (section == "appearance" && a.settingsSection == "")
	row := sidebarRow(c.Key("settings-"+section), label, false)
	if selected {
		row.Background(selectedFill)
	}
	row.Children(func() { text(c, label, 13, ink) })
	if row.Clicked() {
		if section != "voice" {
			a.stopSpeechPreview()
		}
		a.settingsSection = section
		a.loadSettingsSection(section)
	}
}

func (a *app) loadSettingsSection(section string) {
	switch section {
	case "tools", "history", "diffs", "prompt":
		if a.api != nil {
			a.refreshTools()
		}
	case "models":
		if !a.modelsLoading && a.api != nil && a.ctx != nil && a.update != nil {
			a.refreshModels()
		}
	case "claude":
		a.claudeStatusAt = time.Time{}
	case "voice":
		a.refreshSpeechStatus()
	case "backend":
		if a.api != nil && a.ctx != nil && a.update != nil {
			a.runBackendAction("Refresh")
		}
	}
}

// backendActionLabel is how a service operation is named on its button.
func backendActionLabel(operation string) string {
	switch operation {
	case "Restart backend":
		return "Restart service"
	case "Redeploy bundled backend":
		return "Reinstall service"
	}
	return operation
}

func backendRevision(revision string, dirty bool) string {
	if revision == "" {
		return "Unknown"
	}
	if dirty {
		return revision + " (local changes)"
	}
	return revision
}

func (a *app) backendStatus(c *ui.Context) {
	info := a.backendInfo
	revision := ""
	if info.Revision != nil {
		revision = *info.Revision
	}
	settingsPage(c, "Connection", func() {
		state := "Not connected"
		if a.backendOnline {
			state = "Connected"
		}
		pending := a.backendPending != ""
		settingRow(c, "service", state, "meter runs a background service that keeps conversations going while windows are closed.", func() {
			if a.backendConfirm != "" {
				return
			}
			if action(c, "Check again", pending) {
				a.runBackendAction("Refresh")
			}
			if action(c, "Restart service", pending || a.backend.Restart == nil) {
				a.backendConfirm = "Restart backend"
			}
		})
		if a.backendNotice != "" {
			noticeLine(c, a.backendNotice)
		}
		if a.backendConfirm != "" {
			ui.Column(c).FillWidth().Gap(8).Padding(10).Radius(inputRadius).Background(panel).Children(func() {
				text(c, "Open conversations reconnect automatically once the service is back.", 12, ink)
				ui.Row(c).Gap(8).Justify(ui.End).Children(func() {
					if action(c, "Cancel", pending) {
						a.backendConfirm = ""
					}
					if action(c, backendActionLabel(a.backendConfirm), pending) {
						operation := a.backendConfirm
						a.backendConfirm = ""
						a.runBackendAction(operation)
					}
				})
			})
		}
		disclosure(c, "connection-advanced", "Advanced", &a.connectionAdvanced, func() {
			transport := "Unknown"
			if info.Transport != nil {
				transport = string(*info.Transport)
			}
			backendField(c, "Service build", backendRevision(revision, info.Dirty != nil && *info.Dirty))
			backendField(c, "App build", backendRevision(a.backend.Revision, a.backend.Dirty))
			backendField(c, "Connection type", transport)
			settingRow(c, "reinstall", "Reinstall service", "Replaces the running service with the one included in this app.", func() {
				if action(c, "Reinstall", pending || !a.backend.CanRedeploy || a.backendConfirm != "") {
					a.backendConfirm = "Redeploy bundled backend"
				}
			})
			a.agentPathSettings(c)
		})
	})
}

func (a *app) dictationEngineSettings(c *ui.Context, info protocol.ServerInfo) {
	if !a.dictationEngineLoaded && !a.dictationEnginePending && a.backend.LoadDictationEngine != nil && a.update != nil {
		a.dictationEnginePending = true
		load := a.backend.LoadDictationEngine
		go func() {
			engine, err := load()
			a.update(func() {
				a.dictationEnginePending, a.dictationEngineLoaded = false, true
				if err != nil {
					a.dictationEngineNotice = err.Error()
					return
				}
				a.dictationEngineDraft, a.dictationEngineSaved = engine, engine
			})
		}()
	}
	if !a.dictationEngineLoaded {
		settingRow(c, "dictation-engine", "Dictation engine", "Loading…", nil)
		return
	}
	engines := []string{"nano", "parakeet"}
	selected := 0
	if a.dictationEngineDraft == "parakeet" {
		selected = 1
	}
	status := "Unavailable"
	if a.backend.DictationStatus != nil {
		status = a.backend.DictationStatus(a.dictationEngineDraft)
	} else if info.Dictation != nil {
		status = string(*info.Dictation)
	}
	description := map[string]string{
		"ready":          "Ready. Dictation runs on this computer.",
		"model_missing":  "Needs a one-time download. Dictation then runs on this computer.",
		"worker_missing": "This engine isn't included in this build of meter.",
	}[status]
	if description == "" {
		description = "Not available right now."
	}
	pending := a.backendPending != "" || a.dictationEnginePending
	if settingChoice(c, "dictation-engine", "Dictation engine", description, &selected,
		pending || a.backend.SaveDictationEngine == nil, dictationEngineLabel("nano"), dictationEngineLabel("parakeet")) {
		a.saveDictationEngine(engines[selected])
	}
	if status == "model_missing" && action(c, "Download "+dictationEngineLabel(a.dictationEngineDraft), pending || a.backend.Download == nil) {
		a.runBackendAction("Download model")
	}
	if info.DictationEngine != nil && string(*info.DictationEngine) != a.dictationEngineDraft {
		settingRow(c, "dictation-restart", "Restart to switch engines",
			"Still using "+dictationEngineLabel(string(*info.DictationEngine))+". Restarting reconnects open conversations.", func() {
				if action(c, "Restart now", pending || a.backend.Restart == nil) {
					a.runBackendAction("Restart backend")
				}
			})
	}
	if a.dictationDownloadNotice != "" {
		noticeLine(c, a.dictationDownloadNotice)
	}
	if a.dictationEngineNotice != "" {
		noticeLine(c, a.dictationEngineNotice)
	}
}

func dictationEngineLabel(engine string) string {
	if engine == "parakeet" {
		return "Parakeet"
	}
	return "Cohere Nano"
}

func (a *app) saveDictationEngine(engine string) {
	if a.dictationEnginePending || a.backend.SaveDictationEngine == nil {
		return
	}
	a.dictationEngineDraft = engine
	a.dictationDownloadNotice = ""
	a.dictationEnginePending = true
	save := a.backend.SaveDictationEngine
	go func() {
		err := save(engine)
		a.update(func() {
			a.dictationEnginePending = false
			if err != nil {
				a.dictationEngineDraft = a.dictationEngineSaved
				a.dictationEngineNotice = err.Error()
				return
			}
			a.dictationEngineSaved = engine
			a.dictationEngineNotice = ""
		})
	}()
}

func (a *app) agentPathSettings(c *ui.Context) {
	if a.backend.LoadAgentPath == nil || a.backend.SaveAgentPath == nil {
		return
	}
	if !a.agentPathLoaded && !a.agentPathPending && a.update != nil {
		// Read the override off the frame; the field stays read-only until then.
		a.agentPathPending = true
		load := a.backend.LoadAgentPath
		go func() {
			path, err := load()
			a.update(func() {
				a.agentPathPending, a.agentPathLoaded = false, true
				a.agentPathSaved, a.agentPathDraft = path, path
				if err != nil {
					a.agentPathNotice = err.Error()
				}
			})
		}()
	}
	pending := a.backendPending != "" || a.agentPathPending || !a.agentPathLoaded
	ui.Column(c.Key("agent-path")).Gap(4).MinWidth(0).Children(func() {
		text(c, "Command search path", 13, ink).FontWeight(600)
		if source := a.backendInfo.AgentPathSource; source != nil {
			text(c, "Currently from: "+clean(*source), 12, muted)
		}
		if current := a.backendInfo.AgentPath; current != nil {
			display := *current
			if display == "" {
				display = "Empty"
			}
			ui.Row(c).FillWidth().MinWidth(0).AlignItems(ui.Center).Children(func() {
				text(c, "In use: "+clean(display), 12, muted).Font(monoFont).Grow(1).MinWidth(0).SingleLine().Tooltip(clean(display))
				content.CopyButton(c, content.CopyButtonOptions{Text: *current, Label: "Copy the path in use", Size: uitheme.ButtonExtraSmall})
			})
		}
		ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
			ui.TextInputBase(c, &a.agentPathDraft).Label("Command search path").Placeholder("Detect automatically").
				Grow(1).MinWidth(0).Padding(7, 9).Radius(6).Background(panel).ReadOnly(pending)
			if action(c, "Save", pending || a.agentPathDraft == a.agentPathSaved) {
				a.saveAgentPath(a.agentPathDraft)
			}
		})
		if a.agentPathNotice != "" {
			noticeLine(c, a.agentPathNotice)
		}
		text(c, "Folders the agent searches for commands, separated by colons. Leave blank to detect them automatically. Applies after the service restarts.", 12, muted)
	})
}

// saveAgentPath stores the override off the frame. The callback writes it
// atomically; the field and button stay disabled until it finishes.
func (a *app) saveAgentPath(path string) {
	a.agentPathPending = true
	save := a.backend.SaveAgentPath
	go func() {
		err := save(path)
		a.update(func() {
			a.agentPathPending = false
			if err != nil {
				a.agentPathNotice = err.Error()
				return
			}
			a.agentPathSaved = path
			a.agentPathNotice = ""
		})
	}()
}

func backendField(c *ui.Context, label, value string) {
	ui.Column(c).Gap(2).Children(func() {
		text(c, label, 12, muted)
		text(c, value, 12, ink).Font(monoFont)
	})
}

func (a *app) runBackendAction(operation string) {
	if a.backendPending != "" {
		return
	}
	a.backendPending = operation
	if operation == "Download model" {
		a.dictationDownloadNotice = "Downloading model…"
	} else {
		a.backendNotice = map[string]string{
			"Refresh": "Checking connection…", "Restart backend": "Restarting service…", "Redeploy bundled backend": "Reinstalling service…",
		}[operation]
	}
	engine := a.dictationEngineDraft
	go func() {
		var info protocol.ServerInfo
		var err error
		haveInfo := true
		switch operation {
		case "Download model":
			err = a.backend.Download(a.ctx, engine)
			var infoErr error
			info, infoErr = a.api.Info(a.ctx)
			haveInfo = infoErr == nil
			if err == nil && infoErr != nil {
				err = fmt.Errorf("Model downloaded, but couldn't refresh service status: %w", infoErr)
			}
		case "Restart backend", "Redeploy bundled backend":
			info, err = a.backend.Restart(a.ctx, operation == "Redeploy bundled backend")
		default:
			info, err = a.api.Info(a.ctx)
		}
		a.update(func() {
			a.backendPending = ""
			if haveInfo {
				a.applyBackendInfo(info)
			}
			if operation == "Download model" {
				a.dictationDownloadNotice = ""
				if err != nil {
					a.dictationDownloadNotice = err.Error()
				}
			} else {
				a.backendNotice = ""
				if err != nil {
					a.backendNotice = err.Error()
				}
			}
			if (operation == "Restart backend" || operation == "Redeploy bundled backend") && a.backendOnline {
				a.reload()
			}
		})
	}()
}
