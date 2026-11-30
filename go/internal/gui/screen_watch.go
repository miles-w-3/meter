package gui

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"image"
	"image/png"
	"math"
	"time"

	"golang.org/x/image/draw"

	"github.com/egoist/mygo/ui"
	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/protocol"
)

const (
	defaultScreenWatchInterval = time.Minute
	defaultScreenWatchDuration = 10 * time.Minute
	defaultScreenWatchIdle     = 3
	screenWatchMaxEdge         = 1600
	screenWatchMaxBytes        = 2 * 1024 * 1024
)

type screenWatchState struct {
	open       bool
	active     bool
	starting   bool
	interval   time.Duration
	duration   time.Duration
	idleLimit  int
	maxEdge    int
	startedAt  time.Time
	nextAt     time.Time
	endsAt     time.Time
	lastAt     time.Time
	captures   int
	sent       int
	unchanged  int
	error      string
	cancel     context.CancelFunc
	generation uint64
}

func (w *screenWatchState) defaults() {
	if w.interval <= 0 {
		w.interval = defaultScreenWatchInterval
	}
	if w.duration <= 0 {
		w.duration = defaultScreenWatchDuration
	}
	if w.idleLimit <= 0 {
		w.idleLimit = defaultScreenWatchIdle
	}
	if w.maxEdge <= 0 {
		w.maxEdge = screenWatchMaxEdge
	}
}

func (a *app) screenWatchButton(c *ui.Context, paneID uuid.UUID, p *pane) {
	p.screenWatch.defaults()
	label := "Watch screen"
	if p.screenWatch.active {
		label = "Screen watch active"
	}
	button := iconButton(c, screenWatchIcon, label, !p.connected || !screenCaptureSupported()).Margin(0, 4, 0, 0)
	if p.screenWatch.active {
		button.Background(selectedFill)
	}
	if button.Clicked() {
		p.screenWatch.open = true
	}
	ui.Popover(c.Key("screen-watch-settings"), button, &p.screenWatch.open, func() {
		a.screenWatchPanel(c, paneID, p)
	})
}

func (a *app) screenWatchPanel(c *ui.Context, paneID uuid.UUID, p *pane) {
	w := &p.screenWatch
	w.defaults()
	ui.Column(c).Width(340).Padding(14).Gap(11).Children(func() {
		text(c, "Screen watch", 15, ink).FontWeight(650)
		text(c, "Send short-lived screenshots from this computer to the conversation.", 12, muted)
		if !screenCaptureSupported() {
			text(c, "Screen capture is unavailable on this platform.", 12, warning)
			return
		}
		if w.active {
			now := time.Now()
			text(c, screenWatchStatus(w, now), 12, ink)
			text(c, fmt.Sprintf("%d captures · %d sent · %d unchanged", w.captures, w.sent, w.unchanged), 11, muted)
			if w.error != "" {
				text(c, clean(w.error), 12, warning)
			}
			ui.Row(c).Justify(ui.End).Children(func() {
				if action(c, "Stop watching", false) {
					a.stopScreenWatch(p, "Screen watch stopped")
				}
			})
			return
		}

		watchChoice(c, "Interval", []watchDurationChoice{
			{"30s", 30 * time.Second}, {"1m", time.Minute}, {"2m", 2 * time.Minute},
		}, &w.interval)
		watchChoice(c, "Stop after", []watchDurationChoice{
			{"5m", 5 * time.Minute}, {"10m", 10 * time.Minute}, {"20m", 20 * time.Minute},
		}, &w.duration)
		watchResolutionChoice(c, &w.maxEdge)
		ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
			text(c, "Stop unchanged", 11, muted).Grow(1)
			for _, count := range []int{2, 3, 5} {
				button := ui.ButtonBase(c.Key(count)).Label(fmt.Sprintf("%d unchanged captures", count)).Padding(5, 8).Radius(5)
				if w.idleLimit == count {
					button.Background(selectedFill)
				}
				button.Children(func() { text(c, fmt.Sprint(count), 11, ink) })
				if button.Clicked() {
					w.idleLimit = count
				}
			}
		})
		text(c, "The first capture is immediate. Identical or visually unchanged frames are not sent.", 11, muted)
		if w.error != "" {
			text(c, clean(w.error), 12, warning)
		}
		ui.Row(c).Justify(ui.End).Children(func() {
			if action(c, "Start watching", !p.connected) {
				a.startScreenWatch(paneID, p)
			}
		})
	})
}

type watchDurationChoice struct {
	label string
	value time.Duration
}

func watchChoice(c *ui.Context, label string, choices []watchDurationChoice, selected *time.Duration) {
	ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
		text(c, label, 11, muted).Grow(1)
		for _, choice := range choices {
			choice := choice
			button := ui.ButtonBase(c.Key(choice.label)).Label(label+" "+choice.label).Padding(5, 8).Radius(5)
			if *selected == choice.value {
				button.Background(selectedFill)
			}
			button.Children(func() { text(c, choice.label, 11, ink) })
			if button.Clicked() {
				*selected = choice.value
			}
		}
	})
}

func watchResolutionChoice(c *ui.Context, selected *int) {
	choices := []struct {
		label string
		edge  int
	}{{"Standard", 1280}, {"Auto", 1600}, {"High", 2000}}
	ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
		text(c, "Resolution", 11, muted).Grow(1)
		for _, choice := range choices {
			choice := choice
			button := ui.ButtonBase(c.Key(choice.edge)).Label("Resolution "+choice.label).Padding(5, 8).Radius(5)
			if *selected == choice.edge {
				button.Background(selectedFill)
			}
			button.Children(func() { text(c, choice.label, 11, ink) })
			if button.Clicked() {
				*selected = choice.edge
			}
		}
	})
}

func screenWatchStatus(w *screenWatchState, now time.Time) string {
	if w.starting {
		return "Capturing the first screenshot…"
	}
	next := max(time.Duration(0), w.nextAt.Sub(now).Round(time.Second))
	left := max(time.Duration(0), w.endsAt.Sub(now).Round(time.Second))
	return fmt.Sprintf("Watching display · next in %s · stops in %s", next, left)
}

func (a *app) paneActivityView(c *ui.Context, p *pane) {
	if !p.screenWatch.active && len(p.backgroundJobs) == 0 && p.backgroundError == "" {
		return
	}
	ui.Column(c.Key("pane-activity")).FillWidth().MinWidth(0).Gap(4).Children(func() {
		a.screenWatchView(c, p)
		a.backgroundView(c, p)
	})
}

func (a *app) screenWatchView(c *ui.Context, p *pane) {
	w := &p.screenWatch
	if !w.active {
		return
	}
	ui.Row(c.Key("screen-watch-banner")).FillWidth().MinHeight(36).Padding(5, 9).Gap(8).Radius(6).Background(panel).AlignItems(ui.Center).Children(func() {
		ui.Icon(c, screenWatchIcon).Size(17, 17).TextColor(accent)
		ui.Column(c).Grow(1).MinWidth(0).Gap(2).Children(func() {
			text(c, "Screen watch", 12, ink).FontWeight(600)
			text(c, screenWatchStatus(w, time.Now()), 11, muted).SingleLine()
		})
		if action(c, "Settings", false) {
			w.open = true
		}
		if action(c, "Stop", false) {
			a.stopScreenWatch(p, "Screen watch stopped")
		}
	})
}

func (a *app) startScreenWatch(paneID uuid.UUID, p *pane) {
	if p.screenWatch.active || !p.connected || p.conversation == "" || a.ctx == nil || a.api == nil || a.update == nil {
		return
	}
	p.screenWatch.defaults()
	ctx, cancel := context.WithCancel(a.ctx)
	p.screenWatch.generation++
	generation := p.screenWatch.generation
	now := time.Now()
	p.screenWatch.active = true
	p.screenWatch.starting = true
	p.screenWatch.error = ""
	p.screenWatch.startedAt = now
	p.screenWatch.nextAt = now
	p.screenWatch.endsAt = now.Add(p.screenWatch.duration)
	p.screenWatch.lastAt = time.Time{}
	p.screenWatch.captures = 0
	p.screenWatch.sent = 0
	p.screenWatch.unchanged = 0
	p.screenWatch.cancel = cancel
	p.screenWatch.open = false
	settings := p.screenWatch
	go a.runScreenWatch(ctx, paneID, p, p.conversation, generation, settings)
}

func (a *app) stopScreenWatch(p *pane, notice string) {
	if p == nil {
		return
	}
	if p.screenWatch.cancel != nil {
		p.screenWatch.cancel()
	}
	p.screenWatch.generation++
	p.screenWatch.active = false
	p.screenWatch.starting = false
	p.screenWatch.cancel = nil
	p.screenWatch.open = false
	if notice != "" {
		p.notice = notice
	}
}

func (a *app) runScreenWatch(ctx context.Context, paneID uuid.UUID, p *pane, conversation string, generation uint64, settings screenWatchState) {
	end := settings.startedAt.Add(settings.duration)
	next := settings.startedAt
	var previous []byte
	unchanged := 0
	captureNumber := 0

	finish := func(notice, watchError string) {
		if ctx.Err() != nil && watchError == "" {
			return
		}
		a.update(func() {
			if a.panes[paneID] != p || p.conversation != conversation || p.screenWatch.generation != generation {
				return
			}
			p.screenWatch.active = false
			p.screenWatch.starting = false
			p.screenWatch.cancel = nil
			p.screenWatch.error = watchError
			if watchError != "" {
				p.notice = "Screen watch stopped: " + watchError
			} else if notice != "" {
				p.notice = notice
			}
		})
	}

	for {
		now := time.Now()
		if !now.Before(end) {
			finish("Screen watch reached its time limit", "")
			return
		}
		if !now.Before(next) {
			raw, err := captureScreen(ctx)
			if err != nil {
				finish("", "Screen capture failed: "+err.Error())
				return
			}
			prepared, signature, err := prepareScreenWatchPNG(raw, settings.maxEdge, screenWatchMaxBytes)
			if err != nil {
				finish("", "Prepare screenshot: "+err.Error())
				return
			}
			captureNumber++
			changed := previous == nil || screenSignaturesChanged(previous, signature)
			previous = signature
			if changed {
				unchanged = 0
			} else {
				unchanged++
			}
			next = time.Now().Add(settings.interval)
			capturedAt := time.Now()
			nextAt, captureCount, unchangedCount := next, captureNumber, unchanged
			a.update(func() {
				if a.panes[paneID] != p || p.conversation != conversation || p.screenWatch.generation != generation {
					return
				}
				p.screenWatch.starting = false
				p.screenWatch.lastAt = capturedAt
				p.screenWatch.nextAt = nextAt
				p.screenWatch.captures = captureCount
				p.screenWatch.unchanged = unchangedCount
			})
			if !changed {
				if unchanged >= settings.idleLimit {
					finish("Screen watch stopped after no visual changes", "")
					return
				}
				continue
			}

			images := []protocol.ImageAttachment{{Data: base64.StdEncoding.EncodeToString(prepared), MimeType: "image/png"}}
			content := fmt.Sprintf("[Screen watch frame %d at %s]\nThis is a periodic screenshot from the user's short-lived screen watch. Check whether the action being watched appears complete, failed, or needs attention. Keep routine progress updates concise.", captureNumber, capturedAt.Format(time.RFC3339))
			_, err = a.api.Submit(ctx, conversation, protocol.SubmitInput{
				RequestId: uuid.NewString(), Mode: "followup", Content: content, Images: &images,
			})
			if err != nil {
				finish("", "Send screen watch frame: "+err.Error())
				return
			}
			a.update(func() {
				if a.panes[paneID] == p && p.conversation == conversation && p.screenWatch.generation == generation {
					p.screenWatch.sent++
				}
			})
			continue
		}

		wait := min(time.Second, time.Until(next), time.Until(end))
		if wait < 50*time.Millisecond {
			wait = 50 * time.Millisecond
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			a.update(func() {
				if a.panes[paneID] == p && p.conversation == conversation && p.screenWatch.generation == generation {
					// Redraw the countdown without mutating watch state.
				}
			})
		}
	}
}

func prepareScreenWatchPNG(data []byte, maxEdge, maxBytes int) ([]byte, []byte, error) {
	source, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, nil, err
	}
	bounds := source.Bounds()
	if bounds.Dx() <= 0 || bounds.Dy() <= 0 || int64(bounds.Dx())*int64(bounds.Dy()) > 100_000_000 {
		return nil, nil, fmt.Errorf("invalid screenshot dimensions")
	}
	edge := min(maxEdge, max(bounds.Dx(), bounds.Dy()))
	minimumEdge := min(640, edge)
	for edge >= minimumEdge {
		width, height := fittedSize(bounds.Dx(), bounds.Dy(), edge)
		target := image.NewRGBA(image.Rect(0, 0, width, height))
		draw.CatmullRom.Scale(target, target.Bounds(), source, bounds, draw.Over, nil)
		var encoded bytes.Buffer
		if err := png.Encode(&encoded, target); err != nil {
			return nil, nil, err
		}
		if encoded.Len() <= maxBytes {
			return encoded.Bytes(), screenSignature(target), nil
		}
		if edge == minimumEdge {
			break
		}
		edge = max(minimumEdge, int(math.Floor(float64(edge)*0.8)))
	}
	return nil, nil, fmt.Errorf("screenshot cannot be reduced below %d bytes", maxBytes)
}

func fittedSize(width, height, maxEdge int) (int, int) {
	long := max(width, height)
	if long <= maxEdge {
		return width, height
	}
	scale := float64(maxEdge) / float64(long)
	return max(1, int(math.Round(float64(width)*scale))), max(1, int(math.Round(float64(height)*scale)))
}

func screenSignature(source image.Image) []byte {
	const width, height = 64, 36
	bounds := source.Bounds()
	result := make([]byte, 0, width*(height-2))
	// Ignore the top strip where clocks and menu-bar status items change.
	for y := 2; y < height; y++ {
		sy := bounds.Min.Y + y*bounds.Dy()/height
		for x := 0; x < width; x++ {
			sx := bounds.Min.X + x*bounds.Dx()/width
			r, g, b, _ := source.At(sx, sy).RGBA()
			luma := (299*(r>>8) + 587*(g>>8) + 114*(b>>8)) / 1000
			result = append(result, byte(luma))
		}
	}
	return result
}

func screenSignaturesChanged(before, after []byte) bool {
	if len(before) == 0 || len(before) != len(after) {
		return true
	}
	var total, strong int
	for i := range before {
		difference := int(before[i]) - int(after[i])
		if difference < 0 {
			difference = -difference
		}
		total += difference
		if difference >= 18 {
			strong++
		}
	}
	mean := float64(total) / float64(len(before))
	return mean >= 2 || strong >= max(6, len(before)/200)
}
