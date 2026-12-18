// Package gui renders Durable conversations in a native MyGo workspace.
package gui

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/terminal"
	"github.com/egoist/mygo/ui"
	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/client"
	"pi-workspace.local/workspace/internal/protocol"
	palette "pi-workspace.local/workspace/internal/theme"
)

//go:embed assets/meter.png
var appIcon []byte

//go:embed assets/fir-menu.png
var menuIcon []byte

type pane struct {
	screenWatch        screenWatchState
	queueConfirm       string
	backgroundExpanded bool
	backgroundDetail   string
	backgroundJobs     []client.BackgroundJob
	backgroundError    string
	backgroundStopping map[string]bool
	conversation       string
	expandedTools      map[string]bool
	thinkingExpanded   map[string]bool
	outcomesExpanded   map[string]bool
	thinkingRun        string
	transcriptScroll   ui.ScrollState
	transcriptGuard    transcriptScrollGuard
	rejected           bool
	session            context.Context
	titlePending       bool
	cancel             context.CancelFunc
	state              client.State
	historical         client.State
	historyKey         string
	historyLoading     bool
	historyError       string
	forkInFlight       bool
	forkReceipt        *protocol.ForkReceipt
	submission         client.Submission
	list               ui.ListState
	draft              string
	focusDictatedDraft bool
	moveDictatedCaret  bool
	images             []draftImage
	transcriptImages   map[string]*transcriptImageState
	transcriptDiffs    map[string]*transcriptDiffs
	transcriptCache    transcriptCache
	notice             string
	connected          bool
	starting           bool
	pendingFirst       bool
	loading            bool
	activity           palette.Activity
	toolClock          bool
	modelDraft         *protocol.SelectionInput
	modelPicker        modelPickerState
	queuePending       string
	queueExpanded      map[string]bool
}

type editor struct {
	id         uuid.UUID
	value      string
	suggestion string
}

type paneDrag struct {
	tab, pane uuid.UUID
}

type app struct {
	schedule                                                         *schedulePanel
	scheduleClose                                                    *scheduleClosure
	maySchedule, schedulePaused, scheduleAttention, checkingSchedule bool

	hideThinking                      bool
	mermaidCache                      map[string]*mermaidEntry
	mermaidClock                      uint64
	detailJob                         *mermaidEntry // at most one whole-diagram raster in flight
	ctx                               context.Context
	api                               *client.Client
	window                            *mygo.Window
	tray                              *mygo.Tray
	update                            func(func())
	name                              string
	provider                          string
	layout                            protocol.Layout
	catalog                           protocol.Catalog
	conversationIndex                 map[string]int
	panes                             map[uuid.UUID]*pane
	tabScroll                         ui.ScrollState
	paneScroll                        ui.ScrollState
	selectedPane                      uuid.UUID
	selectedPaneTab                   uuid.UUID
	lastProjectTabs                   map[uuid.UUID]uuid.UUID
	recentHeads                       map[string]string
	readHeads                         map[string]string
	clientData                        string
	readHeadsPath                     string
	readHeadsSaver                    *readHeadsWriter
	unreadConversations               map[string]bool
	widthDrag                         *paneResize
	revealPane                        uuid.UUID
	projectForm                       bool
	checkingConduit, confirmReplace   bool
	inbox                             *conduitInboxState
	conduitHistory                    *protocol.Project
	replaceConduit                    protocol.Project
	tabEditor, cwdEditor              *editor
	closeTabConfirm                   *uuid.UUID
	closePaneConfirm                  *paneDrag
	nameEditor                        *nameEditor
	contextOpen                       *contextScreen
	paletteOpen                       bool
	paletteFilter                     string
	tree                              *treePreview
	lastTreeEscape                    time.Time
	writeToast                        string
	badgeCount                        int
	pathQuery                         string
	pathResultsQuery                  string
	pathError                         string
	pathCancel                        context.CancelFunc
	pathResults                       []string
	projectPath                       string
	projectName                       string
	filter                            string
	notice                            string
	loaded, fetching                  bool
	saving, creating                  bool
	conflict                          bool
	mayRetry, mayAbort, mayBackground bool
	mayDictate                        bool
	dictation                         *dictationRecording
	spaceHold                         *spaceHold
	dictationVisible                  bool
	dictationTextFocused              bool
	speech                            *speechSession
	speechEnabled                     bool
	speechAfterCompletion             bool
	speechTableMode                   int
	speechExample                     string
	speechPreview                     *speechPreviewSession
	speechTablePending                bool
	speechStatus                      client.SpeechStatus
	speechDownloading                 bool
	speechNotice                      string
	backend                           BackendControls
	backendInfo                       protocol.ServerInfo
	backendOpen                       bool
	backendPending                    string
	backendConfirm                    string
	backendNotice                     string
	backendOnline                     bool
	settingsSection                   string
	themeChoice                       int
	connectionAdvanced                bool
	themeError                        string
	dictationEngineLoaded             bool
	dictationEngineDraft              string
	dictationEngineSaved              string
	dictationEngineNotice             string
	dictationDownloadNotice           string
	dictationEnginePending            bool
	agentPathLoaded                   bool
	agentPathDraft                    string
	agentPathSaved                    string
	agentPathNotice                   string
	agentPathPending                  bool
	diffLayout                        int
	diffInline                        string
	toolsStatus                       protocol.ToolsStatus
	toolsLoaded                       bool
	toolsPending                      bool
	toolsError                        string
	modelsInventory                   protocol.ModelInventory
	defaultModelPane                  pane
	utilityModelPane                  pane
	utilitySettings                   protocol.UtilitySettings
	modelDefaults                     protocol.Settings
	modelsFilter                      string
	modelsLoading                     bool
	configuredModelsOnly              bool
	modelsLoaded                      bool
	modelsError                       string
	claudeStatusLoading               bool
	claudeStatusEpoch                 uint64
	claudeStatusAt                    time.Time
	claudeStatusError                 bool
	recentModels                      []protocol.ModelRef
	terminals                         map[uuid.UUID]terminalSession
	newTerminal                       func(terminal.Options) (terminalSession, error)
	terminalErrors                    map[uuid.UUID]string
	terminalCleanupUntil              time.Time
}

type terminalSession interface {
	Close() error
}

type windowSettings struct {
	ConfiguredModelsOnly bool `json:"configuredModelsOnly,omitempty"`
	Width, Height        int
}

func Run(parent context.Context, api *client.Client, info protocol.ServerInfo, data, name, cwd string, backend BackendControls) error {
	if err := registerFonts(); err != nil {
		return err
	}
	// The command line may have chosen a palette after package initialization.
	applyPalette(palette.Active())
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	a := &app{
		ctx: ctx, api: api, name: name, clientData: data, provider: info.Provider, projectPath: cwd,
		panes: make(map[uuid.UUID]*pane), backend: backend,
		terminals: make(map[uuid.UUID]terminalSession), terminalErrors: make(map[uuid.UUID]string),
	}
	a.applyBackendInfo(info)
	if backend.StartupError != nil {
		a.backendNotice = backend.StartupError.Error()
		a.backendOpen = true
	}
	path := filepath.Join(data, "desktop-window.json")
	size := loadWindowSettings(path)
	a.configuredModelsOnly = size.ConfiguredModelsOnly
	mygo.App.SetName("meter")
	mygo.App.WhenReady(func() {
		a.window = mygo.NewWindow(mygo.WindowOptions{
			Title: "meter", Width: size.Width, Height: size.Height,
			TitleBarStyle: mygo.TitleBarHidden, TitleBarHeight: 49,
			MinWidth: 850, MinHeight: 550, Content: ui.View(a.view),
		})
		a.update = a.window.Update
		go a.watchConduit()
		go a.watchSchedules()
		a.refreshTools()
		a.refreshSpeechStatus()
		if err := a.window.SetIcon(appIcon); err != nil {
			log.Printf("set window icon: %v", err)
		}
		if runtime.GOOS == "darwin" {
			var err error
			a.tray, err = mygo.NewTray(mygo.TrayOptions{Icon: menuIcon, IconIsTemplate: true, ToolTip: "meter"})
			if err != nil {
				log.Printf("create menu bar icon: %v", err)
			} else {
				a.tray.OnClick(func() { a.window.Show(); a.window.Focus() })
			}
		}
		a.window.OnClose(func(*mygo.CloseEvent) {
			bounds := a.window.Bounds()
			if bounds.Width >= 850 && bounds.Height >= 550 {
				saveWindowSettings(path, windowSettings{Width: bounds.Width, Height: bounds.Height, ConfiguredModelsOnly: a.configuredModelsOnly})
			}
		})
		a.window.OnBlur(a.cancelDictation)
		a.window.OnClosed(func() { a.flushReadHeads(); cancel(); mygo.App.Quit() })
		a.reload()
		a.refreshModels()
	})
	err := mygo.App.Run()
	a.flushReadHeads()
	a.shutdownTerminals()
	return err
}

func loadWindowSettings(path string) windowSettings {
	var saved windowSettings
	if stored, err := os.ReadFile(path); err == nil && json.Unmarshal(stored, &saved) != nil {
		saved = windowSettings{}
	}
	if saved.Width < 850 || saved.Height < 550 || saved.Width > 5000 || saved.Height > 5000 {
		saved.Width, saved.Height = 1190, 780
	}
	return saved
}

func saveWindowSettings(path string, value windowSettings) {
	file, err := os.CreateTemp(filepath.Dir(path), ".window-*")
	if err != nil {
		return
	}
	defer os.Remove(file.Name())
	written := json.NewEncoder(file).Encode(value)
	closed := file.Close()
	if written == nil && closed == nil {
		_ = os.Rename(file.Name(), path)
	}
}

func (a *app) reload() {
	if a.fetching || a.saving || a.creating {
		return
	}
	a.fetching = true
	go func() {
		layout, layoutErr := a.api.Layout(a.ctx, a.name)
		catalog, catalogErr := a.api.Catalog(a.ctx)
		a.update(func() {
			a.fetching = false
			if catalogErr == nil {
				a.setCatalog(catalog)
			}
			if layoutErr == nil {
				a.layout, a.loaded, a.conflict = layout, true, false
				a.tabEditor, a.cwdEditor = nil, nil
				a.scopePrototypeTabs()
				a.rememberActiveTab()
				a.syncPanes()
			}
			a.notice = ""
			if layoutErr == nil {
				a.saveNewPaneTitles()
			}
			if err := errors.Join(layoutErr, catalogErr); err != nil {
				a.notice = err.Error()
			}
		})
	}()
}

// The plugin closes the PTY immediately and kills a process that ignores hangup
// after two seconds. Keep the process alive for that asynchronous fallback,
// including terminals closed shortly before app exit.
func (a *app) closeTerminal(t terminalSession) {
	_ = t.Close()
	a.terminalCleanupUntil = time.Now().Add(2200 * time.Millisecond)
}

func (a *app) shutdownTerminals() {
	for id, t := range a.terminals {
		a.closeTerminal(t)
		delete(a.terminals, id)
	}
	if delay := time.Until(a.terminalCleanupUntil); delay > 0 {
		time.Sleep(delay)
	}
}

func (a *app) ensureTerminal(tab protocol.LayoutTab, node protocol.LayoutNode) {
	if a.terminals[node.Id] != nil || a.terminalErrors[node.Id] != "" {
		return
	}
	cwd := ""
	if node.Cwd != nil {
		cwd = *node.Cwd
	} else if tab.ProjectId != nil {
		id := tab.ProjectId.String()
		for _, project := range a.catalog.Projects {
			if project.Id == id {
				cwd = project.Cwd
				break
			}
		}
	}
	create := a.newTerminal
	if create == nil {
		create = func(opts terminal.Options) (terminalSession, error) { return terminal.New(opts) }
	}
	t, err := create(terminal.Options{Dir: cwd, Font: terminal.Font{Family: terminalFont}})
	if err != nil {
		a.terminalErrors[node.Id] = err.Error()
		return
	}
	if a.terminals == nil {
		a.terminals = make(map[uuid.UUID]terminalSession)
	}
	a.terminals[node.Id] = t
}

func (a *app) recordPaneActivity(paneID uuid.UUID, conversationID string, latest protocol.Entry) {
	if i, ok := a.conversationPosition(conversationID); ok {
		a.catalog.Conversations[i].LastActivity = new(int(time.Now().UnixMilli()))
	}
	if latest.ToolName != nil && *latest.ToolName == "write" && latest.ToolSucceeded != nil && *latest.ToolSucceeded {
		if tab := a.activeTab(); tab != nil && nodeIndex(tab, paneID) >= 0 {
			a.writeToast = firstLine(clean(latest.Text))
		}
	}
}

func (a *app) updateBadge() {
	if runtime.GOOS != "darwin" || a.window == nil {
		return
	}
	count := 0
	for _, p := range a.panes {
		if p.connected && p.state.Current.Status == "running" {
			count++
		}
	}
	if count != a.badgeCount {
		a.badgeCount = count
		mygo.App.SetBadgeCount(count)
	}
}

func (a *app) noteRecentHead(conversation string, entries []protocol.Entry) {
	if len(entries) == 0 {
		return
	}
	head := entries[len(entries)-1].Id
	if a.recentHeads[conversation] == head {
		return
	}
	if a.recentHeads == nil {
		a.recentHeads = make(map[string]string)
		a.unreadConversations = make(map[string]bool)
	}
	a.recentHeads[conversation] = head
	if a.readHeads[conversation] != head {
		a.unreadConversations[conversation] = true
	} else {
		delete(a.unreadConversations, conversation)
	}
}
