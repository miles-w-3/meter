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
					p.notice = fmt.Sprintf("Couldn't read aloud: %v", err)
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
				p.notice = "Stopped reading aloud: replies arrived faster than they could be read."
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
	settingsPage(c, "Voice", func() {
		sectionHeading(c, "Dictation")
		a.dictationEngineSettings(c, a.backendInfo)
		sectionHeading(c, "Read aloud")
		status := string(a.speechStatus.Status)
		downloading := a.speechStatus.Downloading || a.speechDownloading
		description := map[string]string{
			"ready":          "Adds a speaker button to each conversation. The voice runs on this computer.",
			"model_missing":  "Needs a one-time download of about 62 MB. The voice then runs on this computer.",
			"worker_missing": "This build is missing the speech worker. Install a complete Meter build, then restart the service and reopen Voice settings.",
		}[status]
		switch {
		case downloading:
			description = "Downloading the voice…"
		case description == "":
			description = "Checking…"
		}
		if enabled, changed := settingSwitch(c, "tts", "Read replies aloud", description, a.speechEnabled, a.speechDownloading); changed {
			a.setSpeechEnabled(enabled)
		}
		if status == "model_missing" && !downloading && action(c, "Download voice", a.speechDownloading) {
			a.speechDownloading = true
			a.speechNotice = ""
			go func() {
				err := a.api.InstallSpeech(a.ctx)
				status, statusErr := a.api.SpeechStatus(a.ctx)
				a.update(func() {
					a.speechDownloading = false
					if statusErr == nil {
						a.speechStatus = status
					}
					if err != nil {
						a.speechNotice = err.Error()
					} else if statusErr != nil {
						a.speechNotice = statusErr.Error()
					}
				})
			}()
		}
		if a.speechNotice != "" {
			noticeLine(c, a.speechNotice)
		}
	})
}
