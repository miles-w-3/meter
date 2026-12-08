package gui

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/client"
	"pi-workspace.local/workspace/internal/protocol"
)

func voiceTestClient(t *testing.T, handler http.HandlerFunc) *client.Client {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	address, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	_, portString, err := net.SplitHostPort(address.Host)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portString)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	endpoint, err := json.Marshal(map[string]any{"port": port, "token": strings.Repeat("a", 64)})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "endpoint.json"), endpoint, 0o600); err != nil {
		t.Fatal(err)
	}
	api, err := client.New(dir, "tcp")
	if err != nil {
		t.Fatal(err)
	}
	return api
}

func receiveUpdate(t *testing.T, updates <-chan func()) {
	t.Helper()
	select {
	case update := <-updates:
		update()
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for download update")
	}
}

func TestVoiceDownloadButtonInstallsAndHandlesErrors(t *testing.T) {
	for _, fail := range []bool{false, true} {
		t.Run(map[bool]string{false: "success", true: "failure and status unavailable"}[fail], func(t *testing.T) {
			started := make(chan struct{}, 1)
			release := make(chan struct{})
			api := voiceTestClient(t, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/v1/tts/install":
					if r.Method != http.MethodPost {
						t.Errorf("unexpected method %s", r.Method)
					}
					started <- struct{}{}
					<-release
					if fail {
						http.Error(w, "download failed", http.StatusInternalServerError)
						return
					}
					_, _ = w.Write([]byte(`{"status":"ready","downloading":false,"enabled":true}`))
				case "/v1/tts/status":
					if fail {
						http.Error(w, "status failed", http.StatusServiceUnavailable)
						return
					}
					_, _ = w.Write([]byte(`{"status":"ready","downloading":false,"enabled":true}`))
				default:
					http.NotFound(w, r)
				}
			})
			var releaseOnce sync.Once
			releaseDownload := func() { releaseOnce.Do(func() { close(release) }) }
			t.Cleanup(releaseDownload)
			updates := make(chan func(), 2)
			a := &app{ctx: context.Background(), api: api, update: func(f func()) { updates <- f },
				dictationEngineLoaded: true, speechStatus: protocol.SpeechStatus{Status: "model_missing"},
				backend: BackendControls{DictationStatus: func(string) string { return "ready" }}}
			driver := ui.NewTester(func(c *ui.Context) { c.SetTheme(theme); a.speechPanel(c) }, 700, 650)
			driver.Frame()
			if err := driver.Click("Download voice"); err != nil {
				t.Fatal(err)
			}
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("voice installer was not called")
			}
			if !a.speechDownloading {
				t.Fatal("download was not marked pending")
			}
			releaseDownload()
			receiveUpdate(t, updates)
			driver.Frame()
			if a.speechDownloading {
				t.Fatal("download remained pending")
			}
			if fail {
				if a.speechNotice == "" || a.speechStatus.Status != "model_missing" {
					t.Fatalf("failed download should remain retryable: %+v %q", a.speechStatus, a.speechNotice)
				}
				if _, ok := driver.Find("Download voice"); !ok {
					t.Fatal("retry button disappeared")
				}
			} else if a.speechStatus.Status != "ready" || a.speechNotice != "" {
				t.Fatalf("unexpected result: %+v %q", a.speechStatus, a.speechNotice)
			}
		})
	}
}

func TestVoiceDownloadOnlyOfferedWhenModelMissing(t *testing.T) {
	for _, test := range []struct {
		status      protocol.SpeechStatusStatus
		downloading bool
		wantButton  bool
	}{
		{"model_missing", false, true},
		{"model_missing", true, false},
		{"worker_missing", false, false},
		{"ready", false, false},
	} {
		a := &app{dictationEngineLoaded: true, speechStatus: protocol.SpeechStatus{Status: test.status, Downloading: test.downloading},
			backend: BackendControls{DictationStatus: func(string) string { return "ready" }}}
		driver := ui.NewTester(func(c *ui.Context) { c.SetTheme(theme); a.speechPanel(c) }, 700, 650)
		driver.Frame()
		_, found := driver.Find("Download voice")
		if found != test.wantButton {
			t.Errorf("status=%s downloading=%v: button=%v", test.status, test.downloading, found)
		}
	}
}

func TestDictationDownloadButtonsCallSelectedInstaller(t *testing.T) {
	for _, engine := range []string{"nano", "parakeet"} {
		t.Run(engine, func(t *testing.T) {
			api := voiceTestClient(t, func(w http.ResponseWriter, r *http.Request) {
				http.Error(w, "unavailable", http.StatusServiceUnavailable)
			})
			calls := make(chan string, 1)
			release := make(chan struct{})
			updates := make(chan func(), 2)
			a := &app{ctx: context.Background(), api: api, update: func(f func()) { updates <- f }, backendOnline: true,
				dictationEngineLoaded: true, dictationEngineDraft: engine,
				backend: BackendControls{DictationStatus: func(string) string { return "model_missing" },
					Download: func(_ context.Context, selected string) error {
						calls <- selected
						<-release
						return errors.New("install failed")
					}}}
			driver := ui.NewTester(func(c *ui.Context) { c.SetTheme(theme); a.dictationEngineSettings(c, a.backendInfo) }, 700, 300)
			driver.Frame()
			if err := driver.Click("Download " + dictationEngineLabel(engine)); err != nil {
				t.Fatal(err)
			}
			select {
			case selected := <-calls:
				if selected != engine {
					t.Fatalf("downloaded %s, want %s", selected, engine)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("dictation installer was not called")
			}
			if a.backendPending != "Download model" {
				t.Fatal("download was not marked pending")
			}
			close(release)
			receiveUpdate(t, updates)
			if a.backendPending != "" || !strings.Contains(a.dictationDownloadNotice, "install failed") || !a.backendOnline {
				t.Fatalf("failure state: pending=%q notice=%q online=%v", a.backendPending, a.dictationDownloadNotice, a.backendOnline)
			}
		})
	}
}
