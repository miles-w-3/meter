package gui

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

func TestFriendlyError(t *testing.T) {
	for in, want := range map[string]string{
		"": "",
		"dial unix /tmp/meter.sock: connect: connection refused": "Couldn't reach the meter service. Check Settings → Connection.",
		"unexpected EOF":          "Couldn't reach the meter service. Check Settings → Connection.",
		"layout conflict":         "Layout conflict",
		"first line\nsecond line": "First line",
		"élan":                    "Élan",
	} {
		if got, _ := friendlyError(in); got != want {
			t.Errorf("friendlyError(%q) = %q, want %q", in, got, want)
		}
	}
	if _, detail := friendlyError("first line\nsecond line"); detail != "first line\nsecond line" {
		t.Fatalf("detail should keep the full message: %q", detail)
	}
}

func TestPluralAndThinkingLabels(t *testing.T) {
	if plural(1, "image", "images") != "1 image" || plural(3, "image", "images") != "3 images" {
		t.Fatal("plural")
	}
	for level, want := range map[string]string{"off": "Off", "": "Off", "minimal": "Minimal", "xhigh": "Extra high", "high": "High"} {
		if got := thinkingLabel(level); got != want {
			t.Errorf("thinkingLabel(%q) = %q, want %q", level, got, want)
		}
	}
}

func TestSettingSwitchShowsLabelAndDescription(t *testing.T) {
	driver := ui.NewTester(func(c *ui.Context) {
		c.SetTheme(theme)
		settingSwitch(c, "k", "Feature", "What it does.", false, false)
	}, 500, 80)
	driver.Frame()
	if !driver.HasText("Feature") || !driver.HasText("What it does.") {
		t.Fatalf("row text missing: %v", driver.Texts())
	}
}

func TestNoticeLineTreatsProgressAndInfoAsNeutral(t *testing.T) {
	for _, message := range []string{"Sending…", noticeWatchStopped, "Something failed"} {
		driver := ui.NewTester(func(c *ui.Context) { c.SetTheme(theme); noticeLine(c, message) }, 400, 60)
		driver.Frame()
		if !driver.HasText(message) {
			t.Fatalf("notice %q not shown: %v", message, driver.Texts())
		}
	}
}
