//go:build !darwin && !windows && !linux

package gui

import (
	"context"
	"fmt"
)

func screenCaptureSupported() bool { return false }

func captureScreen(context.Context) ([]byte, error) {
	return nil, fmt.Errorf("screen capture is unavailable on this platform")
}
