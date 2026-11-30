//go:build linux

package gui

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

var linuxScreenCaptureSupported = func() bool {
	for _, name := range []string{"grim", "gnome-screenshot", "scrot", "import"} {
		if _, err := exec.LookPath(name); err == nil {
			return true
		}
	}
	return false
}()

func screenCaptureSupported() bool { return linuxScreenCaptureSupported }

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

	var command *exec.Cmd
	switch {
	case available("grim"):
		command = exec.CommandContext(ctx, "grim", path)
	case available("gnome-screenshot"):
		command = exec.CommandContext(ctx, "gnome-screenshot", "-f", path)
	case available("scrot"):
		command = exec.CommandContext(ctx, "scrot", path)
	case available("import"):
		command = exec.CommandContext(ctx, "import", "-window", "root", path)
	default:
		return nil, fmt.Errorf("install grim, gnome-screenshot, scrot, or ImageMagick import")
	}
	output, err := command.CombinedOutput()
	if err != nil {
		message := strings.TrimSpace(string(output))
		if message == "" {
			message = err.Error()
		}
		return nil, fmt.Errorf("%s", message)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("screen capture returned an empty image")
	}
	return data, nil
}

func available(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}
