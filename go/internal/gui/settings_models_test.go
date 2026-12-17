package gui

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

func TestProviderSessionLimitsShowSavedValues(t *testing.T) {
	// 45 minutes is not one of the usual choices; a saved value still shows.
	sessions := protocol.ProviderSessions{KeepaliveMinutes: 120, ToolWaitMinutes: 45, MaxParked: 3}
	enabled, busy, dateOverride, cacheDiagnostics := true, false, false, false
	sessions.DateOverride = &dateOverride
	sessions.CacheDiagnostics = &cacheDiagnostics
	conversationID, conversationTitle := "42", "Staging networking"
	p := protocol.ProviderInfo{Id: "pi-claude-cli", Name: "Claude Code", Status: protocol.ProviderInfoStatusConfigured, Enabled: &enabled, Sessions: &sessions, SessionsBusy: &busy, SessionStats: &protocol.ProviderSessionStats{LiveProcesses: 3, ActiveTurns: 1, ParkedIdle: 1, ParkedWaitingForTools: 1, Processes: []protocol.ProviderProcessInfo{{Pid: 34575, CliSessionId: "c74c44fd-8875", ConversationId: &conversationID, ConversationTitle: &conversationTitle, Cwd: "/repos/infra/feat-networking", Model: "claude-opus-5-5", State: protocol.ProviderProcessInfoState("waiting_for_tool"), StartedAt: int(time.Now().Add(-time.Minute).UnixMilli())}}}}
	a := &app{modelsInventory: protocol.ModelInventory{Providers: []protocol.ProviderInfo{p}}}
	driver := ui.NewTester(func(c *ui.Context) {
		c.SetTheme(theme)
		a.claudePanel(c)
	}, 640, 320)
	driver.Frame()
	for _, want := range []string{"Keep idle sessions", "2 hours", "Keep sessions waiting on a tool", "45 min", "Maximum parked sessions", "Live processes: 3 · Active turns: 1", "Parked: 1 idle · 1 waiting for tool results", "PROCESSES", "Staging networking", "Waiting for tool", "/repos/infra/feat-networking", "claude-opus-5-5 · PID 34575", "chat 42", "Stabilize date reminders on replay (experimental)", "Capture prompt-cache mismatch bundles", "Off"} {
		if !driver.HasText(want) {
			t.Fatalf("missing %q: %v", want, driver.Texts())
		}
	}
	p.Sessions = nil
	a.modelsInventory.Providers[0] = p
	driver = ui.NewTester(func(c *ui.Context) {
		c.SetTheme(theme)
		a.claudePanel(c)
	}, 640, 320)
	driver.Frame()
	if driver.HasText("Keep idle sessions") {
		t.Fatal("a provider without session limits shows none")
	}
}

func TestMinutesLabel(t *testing.T) {
	for minutes, want := range map[int]string{15: "15 min", 60: "1 hour", 120: "2 hours", 90: "90 min"} {
		if got := minutesLabel(minutes); got != want {
			t.Errorf("minutesLabel(%d) = %q, want %q", minutes, got, want)
		}
	}
}

func TestClaudeSessionControlsWarnWhenBusy(t *testing.T) {
	enabled, busy := true, true
	sessions := protocol.ProviderSessions{KeepaliveMinutes: 60, ToolWaitMinutes: 60, MaxParked: 3}
	p := protocol.ProviderInfo{Id: claudeProviderID, Name: "Claude Code", Status: protocol.ProviderInfoStatusConfigured, Enabled: &enabled, Sessions: &sessions, SessionsBusy: &busy}
	a := &app{modelsInventory: protocol.ModelInventory{Providers: []protocol.ProviderInfo{p}}}
	driver := ui.NewTester(func(c *ui.Context) { c.SetTheme(theme); a.claudePanel(c) }, 640, 320)
	driver.Frame()
	if !driver.HasText("A Claude Code run is still active between provider calls. Wait for it to finish.") {
		t.Fatalf("missing busy warning: %v", driver.Texts())
	}
	if control, ok := driver.AccessByRole(ui.RolePopUpButton, "Maximum parked sessions"); !ok || !control.Disabled {
		t.Fatalf("busy session control should be disabled: %+v (found=%v)", control, ok)
	}
	enabled = false
	if _, ok := a.claudeProvider(); ok {
		t.Fatal("disabled provider should not have a Claude Code settings option")
	}
}

func TestClaudeSettingsSaveFailureRestoresValueAndShowsError(t *testing.T) {
	enabled, busy := true, false
	old := protocol.ProviderSessions{KeepaliveMinutes: 60, ToolWaitMinutes: 60, MaxParked: 3}
	p := protocol.ProviderInfo{Id: claudeProviderID, Enabled: &enabled, Sessions: &old, SessionsBusy: &busy}
	updates := make(chan func(), 1)
	a := &app{ctx: t.Context(), api: layoutTestClient(t), update: func(f func()) { updates <- f }, modelsInventory: protocol.ModelInventory{Providers: []protocol.ProviderInfo{p}}}
	next := old
	next.MaxParked = 1
	a.setProviderSessions(claudeProviderID, next)
	select {
	case f := <-updates:
		f()
	case <-time.After(5 * time.Second):
		t.Fatal("save response timed out")
	}
	if a.modelsError == "" {
		t.Fatal("save error was hidden")
	}
	if a.modelsLoading || *a.modelsInventory.Providers[0].Sessions != old {
		t.Fatal("failed save did not roll back")
	}
}

func TestClaudeSettingsMenuRequiresEnabledProvider(t *testing.T) {
	enabled := true
	a := &app{backendOpen: true, modelsLoaded: true, modelsInventory: protocol.ModelInventory{Providers: []protocol.ProviderInfo{{Id: claudeProviderID, Enabled: &enabled}}}}
	driver := ui.NewTester(func(c *ui.Context) { c.SetTheme(theme); a.backendPanel(c) }, 1000, 700)
	driver.Frame()
	if !driver.HasText("Claude Code") {
		t.Fatalf("enabled provider missing from settings: %v", driver.Texts())
	}
	enabled = false
	driver.Frame()
	if driver.HasText("Claude Code") {
		t.Fatalf("disabled provider remains in settings: %v", driver.Texts())
	}
}

func TestHideUnconfiguredProviders(t *testing.T) {
	a := &app{modelsLoaded: true, modelsInventory: protocol.ModelInventory{
		Providers: []protocol.ProviderInfo{
			{Id: "ready", Name: "Ready", Status: "configured"},
			{Id: "other", Name: "Other", Status: "unconfigured"},
			{Id: "pending", Name: "Pending", Status: "unknown"},
		},
		Models: []protocol.ModelInfo{
			{Provider: "ready", ModelId: "one", Name: "One"},
			{Provider: "other", ModelId: "two", Name: "Two"},
			{Provider: "pending", ModelId: "three", Name: "Three"},
		},
	}}
	recent := protocol.ModelRef{Provider: "other", ModelId: "two"}
	a.rememberModel(recent)
	driver := ui.NewTester(func(c *ui.Context) { c.SetTheme(theme); a.modelsPanel(c) }, 640, 600)
	driver.Frame()
	toggle := func() {
		t.Helper()
		control, ok := driver.AccessByRole(ui.RoleSwitch, "Hide unconfigured providers")
		if !ok {
			t.Fatal("missing provider filter")
		}
		b := control.Bounds
		driver.ClickAt(b.X+b.W/2, b.Y+b.H/2)
		driver.Frame()
	}
	if got := a.matchingModels(""); len(got) != 3 || got[0].Provider != "other" {
		t.Fatal("default should preserve recents")
	}
	toggle()
	if got := a.matchingModels(""); len(got) != 1 || got[0].Provider != "ready" {
		t.Fatalf("filtered models: %+v", got)
	}
	if len(a.matchingModels("two")) != 0 || a.modelInfo(recent) == nil || !driver.HasText("Other") {
		t.Fatal("filter should affect picker search only")
	}
	a.modelsInventory.Providers[1].Status = "configured"
	if len(a.matchingModels("two")) != 1 {
		t.Fatal("new sign-in missing")
	}
	toggle()
	if len(a.matchingModels("")) != 3 {
		t.Fatal("toggle did not restore all models")
	}
}

func TestWindowSettingsProviderFilter(t *testing.T) {
	path := filepath.Join(t.TempDir(), "desktop-window.json")
	settings := loadWindowSettings(path)
	if settings.ConfiguredModelsOnly {
		t.Fatal("picker should show every provider by default")
	}
	settings.ConfiguredModelsOnly = true
	saveWindowSettings(path, settings)
	if got := loadWindowSettings(path); got != settings {
		t.Fatalf("reloaded settings: %+v", got)
	}
}
