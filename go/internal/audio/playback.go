//go:build cgo && (linux || darwin)

package audio

import (
	"context"
	"fmt"
	"github.com/gen2brain/malgo"
	"runtime"
	"sync"
	"time"
)

const Available = true

// Playback buffers at most four seconds; the audio callback never blocks on IO.
type Player struct {
	mu     sync.Mutex
	data   []byte
	audio  *malgo.AllocatedContext
	device *malgo.Device
}

func Open() (*Player, error) {
	backends := []malgo.Backend{malgo.BackendPulseaudio, malgo.BackendAlsa}
	if runtime.GOOS == "darwin" {
		backends = []malgo.Backend{malgo.BackendCoreaudio}
	}
	audio, err := malgo.InitContext(backends, malgo.ContextConfig{}, nil)
	if err != nil {
		return nil, fmt.Errorf("open speakers: %w", err)
	}
	p := &Player{audio: audio}
	config := malgo.DefaultDeviceConfig(malgo.Playback)
	config.Playback.Format = malgo.FormatS16
	config.Playback.Channels = 1
	config.SampleRate = 24_000
	config.PeriodSizeInMilliseconds = 20
	p.device, err = malgo.InitDevice(audio.Context, config, malgo.DeviceCallbacks{Data: func(out, _ []byte, _ uint32) {
		clear(out)
		p.mu.Lock()
		n := copy(out, p.data)
		p.data = p.data[n:]
		p.mu.Unlock()
	}})
	if err != nil {
		_ = audio.Uninit()
		audio.Free()
		return nil, fmt.Errorf("open speakers: %w", err)
	}
	if err = p.device.Start(); err != nil {
		p.device.Uninit()
		_ = audio.Uninit()
		audio.Free()
		return nil, fmt.Errorf("start speakers: %w", err)
	}
	return p, nil
}
func (p *Player) Write(ctx context.Context, data []byte) error {
	for len(data) > 0 {
		p.mu.Lock()
		available := 192_000 - len(p.data)
		n := min(len(data), max(available, 0))
		p.data = append(p.data, data[:n]...)
		p.mu.Unlock()
		data = data[n:]
		if len(data) > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	return nil
}

// Drain waits for buffered PCM to reach the device before closing playback.
func (p *Player) Drain(ctx context.Context) error {
	for {
		p.mu.Lock()
		empty := len(p.data) == 0
		p.mu.Unlock()
		if empty {
			// The callback may have handed the final frame to the device already.
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(40 * time.Millisecond):
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
}
func (p *Player) Close() { p.device.Uninit(); _ = p.audio.Uninit(); p.audio.Free() }
