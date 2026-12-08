package gui

import (
	"testing"

	"github.com/egoist/mygo/ui"
	palette "pi-workspace.local/workspace/internal/theme"
)

func TestSetThemeSwitchesLiveAndSaves(t *testing.T) {
	t.Cleanup(func() { _ = palette.Use(""); applyPalette(palette.Active()) })
	saved := ""
	a := &app{backend: BackendControls{SaveTheme: func(name string) error { saved = name; return nil }}}
	driver := ui.NewTester(func(c *ui.Context) {
		c.SetTheme(theme)
		a.appearancePanel(c)
	}, 640, 240)
	driver.Frame()

	a.setTheme(&palette.DeepSea)
	driver.Frame()
	if palette.Active() != &palette.DeepSea || saved != "deep-sea" {
		t.Fatalf("active %s, saved %q", palette.Active().Name, saved)
	}
	if accent != ui.Hex(palette.DeepSea.Accent) || background != ui.Hex(palette.DeepSea.Background) || theme.Accent != accent {
		t.Fatal("GUI colors did not follow the palette")
	}
	if titleImage() != lighthouseTitle {
		t.Fatal("Deep Sea should use the lighthouse title image")
	}
	if a.themeChoice != 1 {
		t.Fatalf("picker shows %d", a.themeChoice)
	}

	a.setTheme(&palette.Forest)
	if accent != ui.Hex(palette.Forest.Accent) || saved != "forest" {
		t.Fatal("switching back did not restore Forest")
	}
	if titleImage() != firTitle {
		t.Fatal("Forest should use the fir title image")
	}
}
