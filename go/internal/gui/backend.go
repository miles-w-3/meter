package gui

import (
	"context"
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
	a.mayBackground = slices.Contains(info.Capabilities, "background-jobs")
	a.mayDictate = slices.Contains(info.Capabilities, "dictation")
	if a.update != nil && a.api != nil && a.backendOnline && !a.toolsLoaded {
		a.refreshTools()
	}
}

func backendRevision(revision string, dirty bool) string {
	if revision == "" {
		return "Unavailable"
	}
	if dirty {
		return revision + " (modified source)"
	}
	return revision
}

func (a *app) backendPanel(c *ui.Context) {
	if !a.backendOpen {
		return
	}
	ui.Modal(c.Key("settings"), &a.backendOpen, func() {
		ui.Column(c).Width(760).Gap(14).Children(func() {
			text(c, "Settings", 18, ink).FontWeight(650)
			ui.Row(c).Height(470).Gap(20).AlignItems(ui.Stretch).Children(func() {
				ui.Column(c).Width(145).Gap(4).Children(func() {
					a.settingsItem(c, "backend", "Backend status")
					a.settingsItem(c, "appearance", "Appearance")
					a.settingsItem(c, "models", "Models")
					if _, ok := a.claudeProvider(); ok {
						a.settingsItem(c, "claude", "Claude Code")
					}
					a.settingsItem(c, "prompt", "Agent Prompt")
					a.settingsItem(c, "voice", "Voice")
					a.settingsItem(c, "tools", "Tools")
					a.settingsItem(c, "history", "History Search")
					a.settingsItem(c, "diffs", "Diffs")
				})
				ui.Box(c).Width(1).Background(theme.Border)
				ui.Column(c).Grow(1).MinWidth(0).Children(func() {
					switch a.settingsSection {
					case "appearance":
						a.appearancePanel(c)
					case "models":
						a.modelsPanel(c)
					case "claude":
						a.claudePanel(c)
					case "prompt":
						a.agentPromptPanel(c)
					case "voice":
						ui.Scroll(c).Grow(1).MinHeight(0).Children(func() { a.speechPanel(c) })
					case "tools":
						a.toolsPanel(c)
					case "history":
						a.historySettingsPanel(c)
					case "diffs":
						a.diffsPanel(c)
					default:
						ui.Scroll(c).Grow(1).MinHeight(0).Children(func() { a.backendStatus(c) })
					}
				})
			})
			ui.Row(c).Justify(ui.End).Children(func() {
				if action(c, "Done", false) {
					a.backendOpen = false
				}
			})
		})
	})
}

func (a *app) settingsItem(c *ui.Context, section, label string) {
	selected := a.settingsSection == section || (section == "backend" && a.settingsSection == "")
	row := sidebarRow(c.Key("settings-"+section), label, false)
	if selected {
		row.Background(selectedFill)
	}
	row.Children(func() { text(c, label, 13, ink) })
	if row.Clicked() {
		a.settingsSection = section
		if section == "tools" || section == "history" || section == "diffs" || section == "prompt" {
			a.refreshTools()
		}
		if section == "models" && !a.modelsLoaded && !a.modelsLoading {
			a.refreshModels()
		}
		if section == "claude" {
			a.claudeStatusAt = time.Time{}
		}
		if section == "voice" {
			a.refreshSpeechStatus()
		}
	}
}

func (a *app) backendStatus(c *ui.Context) {
	info := a.backendInfo
	state := "Unavailable"
	if a.backendOnline {
		state = "Running"
		if info.Transport != nil {
			state += " · " + string(*info.Transport)
		}
	}
	revision := ""
	if info.Revision != nil {
		revision = *info.Revision
	}
	ui.Column(c).Gap(12).Children(func() {
		text(c, "Backend status", 16, ink).FontWeight(650)
		text(c, state, 13, muted)
		backendField(c, "Running revision", backendRevision(revision, info.Dirty != nil && *info.Dirty))
		backendField(c, "Bundled revision", backendRevision(a.backend.Revision, a.backend.Dirty))
		a.agentPathSettings(c)
		if a.backendNotice != "" {
			text(c, clean(a.backendNotice), 12, muted)
		}
		pending := a.backendPending != ""
		if a.backendConfirm != "" {
			text(c, "Active sessions will reconnect after the backend starts.", 12, muted)
			ui.Row(c).Gap(8).Children(func() {
				if action(c, "Cancel", pending) {
					a.backendConfirm = ""
				}
				if action(c, a.backendConfirm, pending) {
					operation := a.backendConfirm
					a.backendConfirm = ""
					a.runBackendAction(operation)
				}
			})
			return
		}
		ui.Row(c).Gap(8).Children(func() {
			if action(c, "Refresh", pending) {
				a.runBackendAction("Refresh")
			}
			if action(c, "Restart", pending || a.backend.Restart == nil) {
				a.backendConfirm = "Restart backend"
			}
			if action(c, "Redeploy bundled backend", pending || !a.backend.CanRedeploy) {
				a.backendConfirm = "Redeploy bundled backend"
			}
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
		backendField(c, "Dictation", "Loading…")
		return
	}
	labels := []string{"Cohere Nano Q4", "Parakeet Q8"}
	engines := []string{"nano", "parakeet"}
	selected := labels[0]
	if a.dictationEngineDraft == "parakeet" {
		selected = labels[1]
	}
	pending := a.backendPending != "" || a.dictationEnginePending
	ui.Row(c.Key("dictation-engine")).FillWidth().AlignItems(ui.Center).Gap(12).Children(func() {
		text(c, "Dictation engine", 12, muted).Grow(1)
		before := selected
		ui.Select(c, &selected, labels).Label("Dictation engine").Disabled(pending || a.backend.SaveDictationEngine == nil)
		if selected != before {
			for i, label := range labels {
				if selected == label {
					a.saveDictationEngine(engines[i])
					break
				}
			}
		}
	})
	status := "Unavailable"
	if a.backend.DictationStatus != nil {
		status = a.backend.DictationStatus(a.dictationEngineDraft)
	} else if info.Dictation != nil {
		status = string(*info.Dictation)
	}
	statusLabel := map[string]string{"ready": "Installed", "model_missing": "Model missing", "worker_missing": "Worker missing"}[status]
	if statusLabel == "" {
		statusLabel = "Unavailable"
	}
	backendField(c, "Selected engine status", statusLabel)
	if status == "model_missing" {
		text(c, "Download the selected model from Hugging Face for offline dictation.", 12, muted)
		if action(c, "Download model", pending || a.backend.Download == nil) {
			a.runBackendAction("Download model")
		}
	}
	if status == "worker_missing" {
		text(c, "The selected dictation worker is not installed.", 12, warning)
	}
	if info.DictationEngine != nil && string(*info.DictationEngine) != a.dictationEngineDraft {
		text(c, "Restart the backend to use the selected engine. Currently running: "+dictationEngineLabel(string(*info.DictationEngine))+".", 12, muted)
	}
	if a.dictationDownloadNotice != "" {
		text(c, clean(a.dictationDownloadNotice), 12, muted)
	}
	if a.dictationEngineNotice != "" {
		text(c, clean(a.dictationEngineNotice), 12, warning)
	}
}

func dictationEngineLabel(engine string) string {
	if engine == "parakeet" {
		return "Parakeet Q8"
	}
	return "Cohere Nano Q4"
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
		text(c, "Agent PATH", 12, muted)
		if source := a.backendInfo.AgentPathSource; source != nil {
			text(c, "Source: "+clean(*source), 12, muted)
		}
		if current := a.backendInfo.AgentPath; current != nil {
			display := *current
			if display == "" {
				display = "(empty)"
			}
			ui.Row(c).FillWidth().MinWidth(0).AlignItems(ui.Center).Children(func() {
				text(c, "Running PATH: "+clean(display), 12, muted).Font(monoFont).Grow(1).MinWidth(0).SingleLine().Tooltip(clean(display))
				content.CopyButton(c, content.CopyButtonOptions{Text: *current, Label: "Copy running PATH", Size: uitheme.ButtonExtraSmall})
			})
		}
		ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
			ui.TextInputBase(c, &a.agentPathDraft).Label("Agent PATH").Placeholder("Automatic").
				Grow(1).MinWidth(0).Padding(7, 9).Radius(6).Background(panel).ReadOnly(pending)
			if action(c, "Save PATH", pending || a.agentPathDraft == a.agentPathSaved) {
				a.saveAgentPath(a.agentPathDraft)
			}
		})
		if a.agentPathNotice != "" {
			text(c, clean(a.agentPathNotice), 12, warning)
		}
		text(c, "Override replaces PATH. Use colon-separated directories; blank means automatic. Restart backend to apply.", 12, muted)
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
		a.dictationDownloadNotice = "Downloading and verifying model…"
	} else {
		a.backendNotice = map[string]string{
			"Refresh": "Checking backend…", "Restart backend": "Restarting backend…", "Redeploy bundled backend": "Deploying bundled backend…",
		}[operation]
	}
	engine := a.dictationEngineDraft
	go func() {
		var info protocol.ServerInfo
		var err error
		switch operation {
		case "Download model":
			err = a.backend.Download(a.ctx, engine)
			info, _ = a.api.Info(a.ctx)
		case "Restart backend", "Redeploy bundled backend":
			info, err = a.backend.Restart(a.ctx, operation == "Redeploy bundled backend")
		default:
			info, err = a.api.Info(a.ctx)
		}
		a.update(func() {
			a.backendPending = ""
			a.applyBackendInfo(info)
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
