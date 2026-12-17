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
	"strings"
)

type speechSession struct {
	pane   uuid.UUID
	target *pane
	cancel context.CancelFunc
	text   chan string
	stream speech.Stream
}

func (a *app) stopSpeech() {
	if a.speech != nil {
		a.speech.cancel()
		a.speech = nil
	}
}
func (a *app) toggleSpeech(id uuid.UUID, p *pane) {
	a.stopSpeechPreview()
	if a.speech != nil && a.speech.pane == id {
		a.stopSpeech()
		return
	}
	a.stopSpeech()
	if !a.speechEnabled || !audio.Available || p == nil || !p.connected {
		return
	}
	ctx, cancel := context.WithCancel(a.ctx)
	s := &speechSession{pane: id, target: p, cancel: cancel, text: make(chan string, 512)}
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
		s.stream = speech.Stream{}
		return
	}
	view := &p.state.Current
	mode := speech.TableMode(a.speechTableMode)
	if !event.EntriesUnchanged {
		known := make(map[string]bool, len(old))
		for _, entry := range old {
			known[entry.Id] = true
		}
		for _, entry := range view.Entries {
			if known[entry.Id] || entry.Kind != "pi.assistant" {
				continue
			}
			if entry.Error != nil {
				s.stream = speech.Stream{}
				continue
			}
			if !a.queueSpeech(s, s.stream.Finish(entry.Text, mode)) {
				return
			}
		}
	}
	if view.Status == protocol.Idle || view.Status == protocol.Failed || view.Failure != nil {
		s.stream = speech.Stream{}
		return
	}
	if !a.speechAfterCompletion && view.Partial != nil {
		src := *view.Partial
		if view.PartialBlocks != nil && len(*view.PartialBlocks) > 1 {
			var parts []string
			for _, b := range *view.PartialBlocks {
				if b.Type == "text" {
					parts = append(parts, b.Text)
				}
			}
			src = strings.Join(parts, "\n")
		}
		a.queueSpeech(s, s.stream.Update(src, mode))
	}
}

func (a *app) queueSpeech(s *speechSession, parts []string) bool {
	for _, part := range parts {
		select {
		case s.text <- part:
		default:
			s.target.notice = "Stopped reading aloud: replies arrived faster than they could be read."
			a.stopSpeech()
			return false
		}
	}
	return true
}

func (a *app) refreshSpeechStatus() {
	go func() {
		status, err := a.api.SpeechStatus(a.ctx)
		a.update(func() {
			a.speechStatus = status
			if err == nil {
				a.speechEnabled = status.Enabled
				a.applySpeechTableMode(status.TableMode)
				a.speechAfterCompletion = !status.ReadWhileGenerating
				if !status.Enabled {
					a.stopSpeechPreview()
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
			a.applySpeechTableMode(status.TableMode)
			a.speechAfterCompletion = !status.ReadWhileGenerating
			if !a.speechEnabled {
				a.stopSpeechPreview()
				a.stopSpeech()
			}
		})
	}()
}
func (a *app) setSpeechStreaming(enabled bool) {
	a.speechTablePending = true
	go func() {
		status, err := a.api.SetSpeechStreaming(a.ctx, enabled)
		a.update(func() {
			a.speechTablePending = false
			if err != nil {
				a.speechNotice = "Couldn't save the read-aloud preference: " + err.Error()
				return
			}
			a.speechStatus = status
			a.speechAfterCompletion = !status.ReadWhileGenerating
			a.applySpeechTableMode(status.TableMode)
			a.speechNotice = ""
		})
	}()
}

func (a *app) setSpeechSpeed(speed protocol.SpeechSettingSpeed) {
	a.speechTablePending = true
	go func() {
		status, err := a.api.SetSpeechSpeed(a.ctx, speed)
		a.update(func() {
			a.speechTablePending = false
			if err != nil {
				a.speechNotice = "Couldn't save speaking speed: " + err.Error()
				return
			}
			a.speechStatus = status
			a.speechAfterCompletion = !status.ReadWhileGenerating
			a.applySpeechTableMode(status.TableMode)
			a.speechNotice = ""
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
		if enabled, changed := settingSwitch(c, "tts", "Read replies aloud", description, a.speechEnabled, a.speechDownloading || a.speechTablePending); changed {
			a.setSpeechEnabled(enabled)
		}
		speeds := []protocol.SpeechSettingSpeed{100, 110, 115, 120, 125}
		index := 4
		for i, speed := range speeds {
			if float32(speed) == float32(a.speechStatus.Speed) {
				index = i
			}
		}
		if settingChoice(c, "speech-speed", "Speaking speed", "Approximate. Applies to the next passage; buffered audio keeps its pace.", &index, a.api == nil || a.speechDownloading || a.speechTablePending, "1×", "1.1×", "1.15×", "1.2×", "1.25×") {
			a.setSpeechSpeed(speeds[index])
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
		if on, changed := settingSwitch(c, "speech-stream", "Read while generating", "Start at the first complete sentence. Turn off to wait for each finished message.", !a.speechAfterCompletion, a.speechDownloading || a.speechTablePending); changed {
			a.setSpeechStreaming(on)
		}
		a.tableSettings(c)
		if a.speechNotice != "" {
			noticeLine(c, a.speechNotice)
		}
	})
}
