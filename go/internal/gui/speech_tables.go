package gui

import (
	"context"
	"strings"

	"pi-workspace.local/workspace/internal/audio"

	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
	"pi-workspace.local/workspace/internal/speech"
)

var tableChoices = []string{"Adaptive", "Read", "Announce", "Skip"}

var tableModeValues = []protocol.SpeechSettingTableMode{"adaptive", "read", "announce", "skip"}

func (a *app) applySpeechTableMode(mode protocol.SpeechStatusTableMode) {
	for i, value := range tableModeValues {
		if string(value) == string(mode) {
			a.speechTableMode = i
			return
		}
	}
	a.speechTableMode = 0
}

func (a *app) tableSettings(c *ui.Context) {
	sectionHeading(c, "Markdown tables")
	previous := a.speechTableMode
	if settingChoice(c, "speech-tables", "Read tables", "Adaptive reads short tables and announces larger ones.", &a.speechTableMode, a.speechDownloading || a.speechTablePending, tableChoices...) {
		mode := tableModeValues[a.speechTableMode]
		a.speechTablePending = true
		go func() {
			status, err := a.api.SetSpeechTableMode(a.ctx, mode)
			a.update(func() {
				a.speechTablePending = false
				if err != nil {
					a.speechTableMode = previous
					a.speechNotice = "Couldn't save the table preference: " + err.Error()
					return
				}
				a.speechStatus = status
				a.applySpeechTableMode(status.TableMode)
				a.speechAfterCompletion = !status.ReadWhileGenerating
				a.speechNotice = ""
			})
		}()
	}
	if a.speechExample == "" {
		a.speechExample = "Simple"
	}
	settingRow(c, "table-example", "Example", "Choose a table to preview.", func() {
		ui.Select(c, &a.speechExample, []string{"Simple", "Complex"}).Label("Example")
	})
	sample := tableExample(a.speechExample)
	a.prose(c, sample, false)
	paragraphs := speech.WithTables(sample, speech.TableMode(a.speechTableMode))
	preview := strings.Join(paragraphs, " ")
	ui.Row(c).FillWidth().Gap(8).AlignItems(ui.Center).Children(func() {
		label := "Read example aloud"
		if a.speechPreview != nil {
			label = "Stop reading example"
		}
		button := iconButton(c, speakerIcon, label, a.speechPreview == nil && (!a.speechEnabled || !audio.Available || a.speechStatus.Status != "ready"))
		if button.Clicked() {
			if a.speechPreview != nil {
				a.stopSpeechPreview()
			} else {
				a.playSpeechPreview(paragraphs)
			}
		}
		text(c, "“"+preview+"”", 14, muted).Grow(1).MinWidth(0).LineHeight(1.5)
	})
	if !audio.Available {
		text(c, "Audio playback is unavailable in this build.", 12, muted)
	} else if !a.speechEnabled || a.speechStatus.Status != "ready" {
		text(c, "Enable read aloud and install the voice to hear this example.", 12, muted)
	}
}

func tableExample(example string) string {
	sample := "Here is the train schedule.\n\n| Train | Platform | Status |\n|---|---|---|\n| Local | 3 | On time |\n| Express | 6 | Delayed |"
	if example == "Complex" {
		sample += "\n| Coastal | 2 | Boarding |\n| Airport | 4 | On time |\n| Regional | 1 | Delayed |"
	}
	return sample + "\n\nThat is the schedule."
}

type speechPreviewSession struct{ cancel context.CancelFunc }

func (a *app) stopSpeechPreview() {
	if a.speechPreview != nil {
		a.speechPreview.cancel()
		a.speechPreview = nil
	}
}

func (a *app) playSpeechPreview(paragraphs []string) {
	if len(paragraphs) == 0 || a.api == nil || a.ctx == nil {
		return
	}
	a.stopSpeechPreview()
	a.stopSpeech()
	ctx, cancel := context.WithCancel(a.ctx)
	s := &speechPreviewSession{cancel: cancel}
	a.speechPreview = s
	items := make(chan string, len(paragraphs))
	for _, paragraph := range paragraphs {
		items <- paragraph
	}
	close(items)
	go func() {
		out, err := audio.Open()
		if err == nil {
			defer out.Close()
			err = a.api.Speak(ctx, items, func(data []byte) error { return out.Write(ctx, data) }, cancel)
			if err == nil {
				err = out.Drain(ctx)
			}
		}
		a.update(func() {
			if a.speechPreview != s {
				return
			}
			a.speechPreview = nil
			if err != nil && ctx.Err() == nil {
				a.speechNotice = "Couldn't read the example: " + err.Error()
			}
			cancel()
		})
	}()
}
