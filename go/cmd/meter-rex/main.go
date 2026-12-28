// meter-rex is a native Rex plugin. Terminal transport is supplied separately;
// runPane is the byte-stream entry point for that transport.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/charmbracelet/colorprofile"
	"github.com/charmbracelet/x/ansi"
	"pi-workspace.local/workspace/internal/protocol"
	"pi-workspace.local/workspace/internal/theme"

	tea "charm.land/bubbletea/v2"
	"pi-workspace.local/workspace/internal/client"
	"pi-workspace.local/workspace/internal/tui"
)

const apiRevision = 69

type request struct {
	Env          []string                    `json:"env"`
	Seq          uint64                      `json:"seq"`
	DataEndpoint string                      `json:"data_endpoint"`
	Token        string                      `json:"token"`
	Size         struct{ Columns, Rows int } `json:"size"`
	Type         string                      `json:"type"`
	ID           json.RawMessage             `json:"id"`
	APIRevision  int                         `json:"api_revision"`
	BlockID      string                      `json:"block_id"`
	Method       string                      `json:"method"`
}

func main() {
	if err := pluginMain(); err != nil {
		fmt.Fprintln(os.Stderr, "meter-rex:", err)
		os.Exit(1)
	}
}

func pluginMain() error {
	parts := strings.Split(os.Getenv("REX_PLUGIN_PIPES"), ",")
	if len(parts) != 2 {
		return errors.New("REX_PLUGIN_PIPES must contain read and write file descriptors")
	}
	rd, err := strconv.Atoi(parts[0])
	if err != nil || rd < 3 {
		return errors.New("invalid Rex read file descriptor")
	}
	wr, err := strconv.Atoi(parts[1])
	if err != nil || wr < 3 || rd == wr {
		return errors.New("invalid Rex write file descriptor")
	}
	in, out := os.NewFile(uintptr(rd), "rex-input"), os.NewFile(uintptr(wr), "rex-output")
	if in == nil || out == nil {
		return errors.New("invalid Rex pipe descriptors")
	}
	defer in.Close()
	defer out.Close()
	if err := configureTheme(); err != nil {
		return err
	}
	return serve(in, out)
}

// serve implements the revision-69 message exchange demonstrated by rex-probe.
func serve(in io.Reader, out io.Writer) error {
	decoder, encoder := json.NewDecoder(in), json.NewEncoder(out)
	var hello request
	if err := decoder.Decode(&hello); err != nil {
		return fmt.Errorf("read hello: %w", err)
	}
	if hello.Type != "hello" || hello.APIRevision != apiRevision {
		return fmt.Errorf("expected Rex hello revision %d", apiRevision)
	}
	creator := map[string]any{
		"name": "dev.meter", "title": "Meter", "description": "Meter conversation",
		"flavors": []any{map[string]any{"name": "conversation", "title": "Conversation", "description": "Meter conversation", "ui": []string{"terminal"}}},
		"api": map[string]any{"methods": map[string]any{"get_status": map[string]any{
			"description":  "Return block transport status",
			"input_schema": map[string]any{"type": "object", "additionalProperties": false},
			"output_schema": map[string]any{"type": "object", "properties": map[string]any{
				"status": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}, "message": map[string]any{"type": "string"},
			}, "required": []string{"status", "block_id", "message"}, "additionalProperties": false},
		}}},
	}
	if err := encoder.Encode(map[string]any{"type": "welcome", "api_revision": apiRevision, "creators": []any{creator}}); err != nil {
		return err
	}
	panes := map[string]context.CancelFunc{}
	defer func() {
		for _, stop := range panes {
			stop()
		}
	}()
	blocks := make(map[string]bool)
	for {
		var req request
		if err := decoder.Decode(&req); err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return fmt.Errorf("read request: %w", err)
		}
		if req.Type == "shutdown" {
			return encoder.Encode(map[string]any{"type": "bye"})
		}
		reply := map[string]any{"type": "reply", "id": req.ID}
		switch req.Type {
		case "block.create", "block.restore":
			if req.BlockID == "" {
				reply["error"] = map[string]string{"code": "invalid_request", "message": "Missing block ID"}
			} else {
				blocks[req.BlockID] = true
				reply["result"] = map[string]any{"ui": []string{"terminal"}}
			}
		case "block.event", "block.action":
			if err := encoder.Encode(map[string]any{"type": "ack", "block_id": req.BlockID, "seq": req.Seq}); err != nil {
				return err
			}
			continue
		case "stopping", "cancel":
			continue
		case "terminal.open":
			if !blocks[req.BlockID] {
				continue
			}
			stop, err := attach(hello.DataEndpoint, req)
			if err != nil {
				reply["error"] = map[string]string{"code": "internal", "message": err.Error()}
			} else {
				if old := panes[req.BlockID]; old != nil {
					old()
				}
				panes[req.BlockID] = stop
				reply["result"] = map[string]any{}
			}
		case "block.close":
			if stop := panes[req.BlockID]; stop != nil {
				stop()
				delete(panes, req.BlockID)
			}
			delete(blocks, req.BlockID)
			reply["result"] = map[string]any{}
		case "block.snapshot", "ping":
			reply["result"] = map[string]any{}
		case "block.call":
			if blocks[req.BlockID] && req.Method == "get_status" {
				reply["result"] = map[string]string{"status": "waiting", "block_id": req.BlockID, "message": "Terminal transport not attached"}
				if panes[req.BlockID] != nil {
					reply["result"] = map[string]string{"status": "attached", "block_id": req.BlockID, "message": "Terminal stream opened"}
				}
			} else {
				reply["error"] = map[string]string{"code": "not_found", "message": "Unknown block or method"}
			}
		default:
			reply["error"] = map[string]string{"code": "not_found", "message": "Unknown request"}
		}
		if err := encoder.Encode(reply); err != nil {
			return err
		}
	}
}

// runPane runs the actual Meter TUI over caller-owned streams, without a PTY.
// METER_CONVERSATION_ID optionally opens a conversation instead of the launcher.
// The caller owns closing the streams and should cancel ctx on block closure.
func runPane(ctx context.Context, in io.Reader, out io.Writer) error {
	return runPaneSized(ctx, in, out, 80, 24, nil)
}

// runPaneSized takes the initial terminal dimensions and subsequent resize events.
// A nil or closed sizes channel leaves the last size in effect. The caller owns
// the streams and channel; cancel ctx when the pane is closed.
func runPaneSized(ctx context.Context, in io.Reader, out io.Writer, width, height int, sizes <-chan tea.WindowSizeMsg) error {
	return runPaneWithEnv(ctx, in, out, width, height, sizes, nil)
}

func runPaneWithEnv(ctx context.Context, in io.Reader, out io.Writer, width, height int, sizes <-chan tea.WindowSizeMsg, streamEnv []string) error {
	if width <= 0 || height <= 0 {
		return errors.New("pane dimensions must be positive")
	}
	if in == nil || out == nil {
		return errors.New("pane input and output are required")
	}
	data := os.Getenv("METER_HOME")
	if data == "" {
		config, err := os.UserConfigDir()
		if err != nil {
			return err
		}
		data = filepath.Join(config, "meter")
	}
	data, err := filepath.Abs(data)
	if err != nil {
		return err
	}
	api, err := client.New(data, os.Getenv("PI_TRANSPORT"))
	if err != nil {
		return err
	}
	info, err := api.Info(ctx)
	if err != nil {
		return fmt.Errorf("connect to Meter: %w", err)
	}
	var start tui.Start
	if id := os.Getenv("METER_CONVERSATION_ID"); id != "" {
		conversation, err := api.Conversation(ctx, id)
		if err != nil {
			return fmt.Errorf("open conversation: %w", err)
		}
		start.Conversation = &conversation
	} else {
		start.Cwd, _ = os.Getwd()
	}
	paneCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	options := paneOptions(paneCtx, info.Capabilities, api.Tools)
	env := paneEnvironment(os.Environ(), streamEnv)
	profile, dumb := paneProfile(env)
	app := tui.NewApp(paneCtx, api, info, options, start)
	model := &paneModel{app: app, plain: profile == colorprofile.Ascii, dumb: dumb}
	// Hide any Fd method on caller-owned streams: Bubble Tea must not probe,
	// resize, or change the mode of a real terminal belonging to the host.
	input := struct{ io.Reader }{in}
	output := struct{ io.Writer }{out}
	program := tea.NewProgram(model, tea.WithContext(paneCtx), tea.WithInput(input), tea.WithOutput(output), tea.WithWindowSize(width, height), tea.WithEnvironment(env), tea.WithColorProfile(profile), tea.WithoutSignalHandler())
	if sizes != nil {
		go forwardSizes(paneCtx, sizes, program.Send)
	}
	_, err = program.Run()
	if ctx.Err() != nil && errors.Is(err, tea.ErrProgramKilled) {
		return nil
	}
	return err
}

// Send may block before the program starts; Bubble Tea unblocks it when the
// program exits, while paneCtx stops the channel-reading loop.
func forwardSizes(ctx context.Context, sizes <-chan tea.WindowSizeMsg, send func(tea.Msg)) {
	for {
		select {
		case <-ctx.Done():
			return
		case size, ok := <-sizes:
			if !ok {
				return
			}
			if size.Width > 0 && size.Height > 0 {
				send(size)
			}
		}
	}
}

// Rex supplies environment per terminal.open. Merge without changing process
// environment: several panes can be active at once.
func paneEnvironment(base []string, overrides []string) []string {
	values := make(map[string]string, len(base)+len(overrides))
	for _, pair := range base {
		if key, value, ok := strings.Cut(pair, "="); ok {
			values[key] = value
		}
	}
	for _, pair := range overrides {
		key, value, ok := strings.Cut(pair, "=")
		if ok && key != "" && !strings.ContainsRune(key, '\x00') && !strings.ContainsRune(value, '\x00') {
			values[key] = value
		}
	}
	result := make([]string, 0, len(values))
	for key, value := range values {
		result = append(result, key+"="+value)
	}
	return result
}

func paneProfile(env []string) (colorprofile.Profile, bool) {
	term, noColor := "", false
	for _, item := range env {
		key, value, _ := strings.Cut(item, "=")
		if key == "TERM" {
			term = value
		}
		if key == "NO_COLOR" {
			noColor = true
		}
	}
	dumb := term == "dumb"
	if dumb || noColor {
		return colorprofile.Ascii, dumb
	}
	return colorprofile.TrueColor, false
}

type paneModel struct {
	app         *tui.App
	plain, dumb bool
}

func (m *paneModel) Init() tea.Cmd { return m.app.Init() }
func (m *paneModel) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	_, cmd := m.app.Update(msg)
	return m, cmd
}
func (m *paneModel) View() tea.View {
	v := m.app.View()
	if m.plain {
		v.Content = ansi.Strip(v.Content)
		v.BackgroundColor = nil
		v.ForegroundColor = nil
	}
	if m.dumb {
		v.AltScreen = false
		v.MouseMode = tea.MouseModeNone
		v.KeyboardEnhancements = tea.KeyboardEnhancements{}
	}
	return v
}

// Theme is process-wide in the TUI, so resolve it once before any panes start.
func configureTheme() error {
	if name := os.Getenv(theme.EnvVar); name != "" {
		return theme.Use(name)
	}
	data := os.Getenv("METER_HOME")
	if data == "" {
		config, err := os.UserConfigDir()
		if err != nil {
			return err
		}
		data = filepath.Join(config, "meter")
	}
	file, err := os.ReadFile(filepath.Join(data, "theme"))
	if errors.Is(err, os.ErrNotExist) {
		return theme.Use("")
	}
	if err == nil {
		_, err = theme.Lookup(strings.TrimSpace(string(file)))
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "meter: ignoring saved theme:", err)
		return theme.Use("")
	}
	return theme.Use(strings.TrimSpace(string(file)))
}

func paneOptions(ctx context.Context, capabilities []string, fetch func(context.Context) (protocol.ToolsStatus, error)) tui.Options {
	options := tui.Options{Workspace: "default", NoDictation: true}
	for _, capability := range capabilities {
		if capability == "tool-settings" {
			settingsCtx, stop := context.WithTimeout(ctx, time.Second)
			status, err := fetch(settingsCtx)
			stop()
			options.HideThinking = err == nil && status.ShowThinking != nil && !*status.ShowThinking
			break
		}
	}
	return options
}
