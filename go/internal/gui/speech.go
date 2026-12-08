package gui

import (
	"context"
	"fmt"
	"github.com/egoist/mygo/ui"
	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/audio"
	"pi-workspace.local/workspace/internal/client"
	"pi-workspace.local/workspace/internal/protocol"
	"pi-workspace.local/workspace/internal/speech"
)

type speechSession struct {
	pane   uuid.UUID
	target *pane
	cancel context.CancelFunc
	text   chan string
}

func (a *app) stopSpeech() {
	if a.speech != nil {
		a.speech.cancel()
		a.speech = nil
	}
}
func (a *app) toggleSpeech(id uuid.UUID, p *pane) {
	if a.speech != nil && a.speech.pane == id {
		a.stopSpeech()
		return
	}
	a.stopSpeech()
	if !a.speechEnabled || !audio.Available || p == nil || !p.connected {
		return
	}
	ctx, cancel := context.WithCancel(a.ctx)
	s := &speechSession{pane: id, target: p, cancel: cancel, text: make(chan string, 32)}
	a.speech = s
	go func() {
		out, err := audio.Open()
		if err == nil {
			defer out.Close()
			err = a.api.Speak(ctx, s.text, func(data []byte) error { return out.Write(ctx, data) }, cancel)
		}
		a.update(func() {
			if a.speech == s {
				a.speech = nil
				a.refreshSpeechStatus()
				if err != nil && ctx.Err() == nil {
					p.notice = fmt.Sprintf("Speech: %v", err)
				}
			}
		})
	}()
}
func (a *app) observeSpeech(id uuid.UUID, p *pane, old []protocol.Entry, event client.Event) {
	s := a.speech
	if s == nil || s.pane != id || s.target != p {
		return
	}
	if event.View == nil {
		a.stopSpeech()
		return
	}
	if event.Reset {
		return
	}
	known := make(map[string]bool, len(old))
	for _, entry := range old {
		known[entry.Id] = true
	}
	for _, entry := range p.state.Current.Entries {
		if known[entry.Id] || entry.Kind != "pi.assistant" || entry.Error != nil {
			continue
		}
		for _, paragraph := range speech.Paragraphs(entry.Text) {
			select {
			case s.text <- paragraph:
			default:
				p.notice = "Speech queue is full"
				a.stopSpeech()
				return
			}
		}
	}
}

func (a *app) refreshSpeechStatus() {
	go func() {
		status, err := a.api.SpeechStatus(a.ctx)
		a.update(func() {
			a.speechStatus = status
			if err == nil {
				a.speechEnabled = status.Enabled
				if !status.Enabled {
					a.stopSpeech()
				}
			}
			if err != nil {
				a.speechNotice = err.Error()
			}
		})
	}()
}
func (a *app) setSpeechEnabled(enabled bool) {
	a.speechDownloading = true
	go func() {
		status, err := a.api.SetSpeechEnabled(a.ctx, enabled)
		a.update(func() {
			a.speechDownloading = false
			if err != nil {
				a.speechNotice = err.Error()
				return
			}
			a.speechStatus = status
			a.speechEnabled = status.Enabled
			if !a.speechEnabled {
				a.stopSpeech()
			}
		})
	}()
}
func (a *app) speechPanel(c *ui.Context) {
	ui.Column(c).Gap(12).Children(func() {
		text(c, "Voice", 16, ink).FontWeight(650)
		text(c, "Dictation", 14, ink).FontWeight(650)
		a.dictationEngineSettings(c, a.backendInfo)
		text(c, "Text-to-speech", 14, ink).FontWeight(650)
		label := "Enable text-to-speech"
		if a.speechEnabled {
			label = "Disable text-to-speech"
		}
		toggle := ui.ButtonBase(c).Label(label).Role(ui.RoleToggleButton).Checked(a.speechEnabled).Tooltip(label).Padding(6, 8).Radius(4).Background(panel)
		toggle.Children(func() {
			state := "Off"
			if a.speechEnabled {
				state = "On"
			}
			text(c, "Text-to-speech: "+state, 13, ink)
		})
		if toggle.Clicked() && !a.speechDownloading {
			a.setSpeechEnabled(!a.speechEnabled)
		}
		status := string(a.speechStatus.Status)
		state := map[string]string{"ready": "Ready", "model_missing": "Model not installed", "worker_missing": "Speech worker not installed"}[status]
		if state == "" {
			state = "Checking…"
		}
		if a.speechStatus.Downloading || a.speechDownloading {
			state = "Downloading…"
		}
		backendField(c, "Phonon 31M English Q8 · Zoey", state)
		if status == "worker_missing" {
			text(c, "This Meter installation is missing its speech worker. Install a complete Meter build, then restart the backend and reopen Voice settings.", 12, warning)
		}
		if status == "model_missing" {
			text(c, "Download the Phonon model and Zoey voice for offline speech (about 62 MiB). Existing Pocket downloads are not removed.", 12, muted)
			if action(c, "Download speech model", a.speechDownloading) {
				a.speechDownloading = true
				go func() {
					err := a.api.InstallSpeech(a.ctx)
					status, statusErr := a.api.SpeechStatus(a.ctx)
					a.update(func() {
						a.speechDownloading = false
						a.speechStatus = status
						if err != nil {
							a.speechNotice = err.Error()
						} else if statusErr != nil {
							a.speechNotice = statusErr.Error()
						}
					})
				}()
			}
		}
		if a.speechNotice != "" {
			text(c, clean(a.speechNotice), 12, muted)
		}
	})
}
