package main

import (
	"bytes"
	tea "charm.land/bubbletea/v2"
	"context"
	"encoding/json"
	"errors"
	"github.com/charmbracelet/colorprofile"
	"io"
	"os"
	"path/filepath"
	"pi-workspace.local/workspace/internal/protocol"
	"pi-workspace.local/workspace/internal/theme"
	"reflect"
	"strings"
	"testing"
)

func TestServe(t *testing.T) {
	input := strings.Join([]string{
		`{"type":"hello","api_revision":69}`,
		`{"type":"block.create","id":1,"block_id":"b"}`,
		`{"type":"block.call","id":2,"block_id":"b","method":"get_status"}`,
		`{"type":"block.snapshot","id":3,"block_id":"b"}`,
		`{"type":"block.close","id":4,"block_id":"b"}`,
		`{"type":"block.call","id":5,"block_id":"b","method":"get_status"}`,
		`{"type":"ping","id":6}`,
		`{"type":"shutdown"}`,
	}, "\n")
	var out bytes.Buffer
	if err := serve(strings.NewReader(input), &out); err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(&out)
	var replies []map[string]any
	for decoder.More() {
		var v map[string]any
		if err := decoder.Decode(&v); err != nil {
			t.Fatal(err)
		}
		replies = append(replies, v)
	}
	if len(replies) != 8 {
		t.Fatalf("got %d messages: %v", len(replies), replies)
	}
	if replies[0]["type"] != "welcome" || replies[0]["api_revision"] != float64(69) {
		t.Fatalf("bad welcome: %v", replies[0])
	}
	if replies[1]["id"] != float64(1) || replies[1]["result"] == nil {
		t.Fatalf("bad create: %v", replies[1])
	}
	status, ok := replies[2]["result"].(map[string]any)
	if !ok || status["status"] != "waiting" || status["block_id"] != "b" {
		t.Fatalf("bad status: %v", replies[2])
	}
	if replies[5]["error"] == nil || replies[7]["type"] != "bye" {
		t.Fatalf("bad close/shutdown: %v", replies)
	}
}

func TestServeRejectsWrongRevision(t *testing.T) {
	var out bytes.Buffer
	if err := serve(strings.NewReader(`{"type":"hello","api_revision":68}`), &out); err == nil || out.Len() != 0 {
		t.Fatalf("expected rejection without welcome, err=%v output=%q", err, out.String())
	}
}

func TestForwardSizes(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sizes := make(chan tea.WindowSizeMsg, 3)
	sizes <- tea.WindowSizeMsg{Width: 0, Height: 10}
	sizes <- tea.WindowSizeMsg{Width: 100, Height: 30}
	sizes <- tea.WindowSizeMsg{Width: 120, Height: 40}
	close(sizes)
	var got []tea.WindowSizeMsg
	forwardSizes(ctx, sizes, func(msg tea.Msg) { got = append(got, msg.(tea.WindowSizeMsg)) })
	if !reflect.DeepEqual(got, []tea.WindowSizeMsg{{Width: 100, Height: 30}, {Width: 120, Height: 40}}) {
		t.Fatalf("sizes: %v", got)
	}
}

func TestRunPaneSizedRejectsInvalidSize(t *testing.T) {
	if err := runPaneSized(context.Background(), strings.NewReader(""), io.Discard, 0, 24, nil); err == nil {
		t.Fatal("expected invalid size error")
	}
}

func TestPaneEnvironmentAndProfiles(t *testing.T) {
	base := []string{"TERM=old", "OTHER=value"}
	a := paneEnvironment(base, []string{"TERM=xterm-256color", "COLORTERM=truecolor"})
	b := paneEnvironment(base, []string{"TERM=dumb", "NO_COLOR="})
	p, dumb := paneProfile(a)
	if p != colorprofile.TrueColor || dumb {
		t.Fatalf("first pane profile %v dumb=%v", p, dumb)
	}
	p, dumb = paneProfile(b)
	if p != colorprofile.Ascii || !dumb {
		t.Fatalf("second pane profile %v dumb=%v", p, dumb)
	}
	if !reflect.DeepEqual(base, []string{"TERM=old", "OTHER=value"}) {
		t.Fatalf("base modified: %v", base)
	}
	p, dumb = paneProfile(paneEnvironment(base, []string{"NO_COLOR="}))
	if p != colorprofile.Ascii || dumb {
		t.Fatalf("NO_COLOR profile %v dumb=%v", p, dumb)
	}
	var req request
	if err := json.Unmarshal([]byte(`{"type":"terminal.open","env":["TERM=dumb","NO_COLOR="]}`), &req); err != nil || !reflect.DeepEqual(req.Env, []string{"TERM=dumb", "NO_COLOR="}) {
		t.Fatalf("stream env: %+v %v", req.Env, err)
	}
}

func TestConfigureTheme(t *testing.T) {
	t.Cleanup(func() { _ = theme.Use("") })
	dir := t.TempDir()
	t.Setenv("METER_HOME", dir)
	t.Setenv(theme.EnvVar, "")
	if err := os.WriteFile(filepath.Join(dir, "theme"), []byte("deep-sea\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := configureTheme(); err != nil || theme.Active().Name != "deep-sea" {
		t.Fatalf("saved theme: %v %s", err, theme.Active().Name)
	}
	t.Setenv(theme.EnvVar, "forest")
	if err := configureTheme(); err != nil || theme.Active().Name != "forest" {
		t.Fatalf("env theme: %v %s", err, theme.Active().Name)
	}
	t.Setenv(theme.EnvVar, "unknown")
	if err := configureTheme(); err == nil {
		t.Fatal("invalid theme accepted")
	}
}

func TestPaneOptionsThinking(t *testing.T) {
	show := false
	calls := 0
	fetch := func(ctx context.Context) (protocol.ToolsStatus, error) {
		calls++
		if _, ok := ctx.Deadline(); !ok {
			t.Error("missing timeout")
		}
		return protocol.ToolsStatus{ShowThinking: &show}, nil
	}
	if paneOptions(context.Background(), nil, fetch).HideThinking || calls != 0 {
		t.Fatal("queried without capability")
	}
	if !paneOptions(context.Background(), []string{"tool-settings"}, fetch).HideThinking || calls != 1 {
		t.Fatal("did not hide thinking")
	}
	show = true
	if paneOptions(context.Background(), []string{"tool-settings"}, fetch).HideThinking {
		t.Fatal("show thinking ignored")
	}
	failed := func(context.Context) (protocol.ToolsStatus, error) {
		return protocol.ToolsStatus{}, errors.New("unavailable")
	}
	if paneOptions(context.Background(), []string{"tool-settings"}, failed).HideThinking {
		t.Fatal("failed query hid thinking")
	}
}

func TestRawRexOutput(t *testing.T) {
	var out bytes.Buffer
	p := []byte("\033[31mhello\nworld\n")
	n, err := (rexOutput{&out}).Write(p)
	if err != nil || n != len(p) || out.String() != "\033[31mhello\r\nworld\r\n" {
		t.Fatalf("write %d %v: %q", n, err, out.String())
	}
}

func TestRemotePaneDisablesHostMicrophone(t *testing.T) {
	if !paneOptions(context.Background(), []string{"dictation"}, nil).NoDictation {
		t.Fatal("remote pane enabled host microphone")
	}
}
