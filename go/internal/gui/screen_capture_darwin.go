//go:build darwin

package gui

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

func screenCaptureSupported() bool { return true }

func captureScreen(ctx context.Context) ([]byte, error) {
	file, err := os.CreateTemp("", "meter-screen-watch-*.png")
	if err != nil {
		return nil, err
	}
	path := file.Name()
	if err := file.Close(); err != nil {
		os.Remove(path)
		return nil, err
	}
	defer os.Remove(path)
	output, err := exec.CommandContext(ctx, "/usr/sbin/screencapture", "-x", "-D", "1", "-t", "png", path).CombinedOutput()
	if err != nil {
		message := strings.TrimSpace(string(output))
		if message == "" {
			message = err.Error()
		}
		return nil, fmt.Errorf("%s; allow Screen Recording for Meter in System Settings", message)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("screen capture returned an empty image; allow Screen Recording for Meter in System Settings")
	}
	return data, nil
}
