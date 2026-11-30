//go:build windows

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
	const script = `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($i); try { $g.CopyFromScreen($b.Left,$b.Top,0,0,$i.Size); $i.Save($env:METER_SCREENSHOT_PATH,[System.Drawing.Imaging.ImageFormat]::Png) } finally { $g.Dispose(); $i.Dispose() }`
	command := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script)
	command.Env = append(os.Environ(), "METER_SCREENSHOT_PATH="+path)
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
