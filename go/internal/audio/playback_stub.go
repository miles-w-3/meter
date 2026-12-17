//go:build !cgo || (!linux && !darwin)

package audio

import (
	"context"
	"errors"
)

const Available = false

type Player struct{}

func Open() (*Player, error) { return nil, errors.New("audio playback unavailable") }
func (*Player) Write(context.Context, []byte) error {
	return errors.New("audio playback unavailable")
}
func (*Player) Drain(context.Context) error { return errors.New("audio playback unavailable") }
func (*Player) Close()                      {}
