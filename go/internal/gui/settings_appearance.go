package gui

import (
	"github.com/egoist/mygo/ui"
	palette "pi-workspace.local/workspace/internal/theme"
)

func (a *app) appearancePanel(c *ui.Context) {
	settingsPage(c, "Appearance", func() {
		labels := make([]string, len(palette.Palettes))
		for i, p := range palette.Palettes {
			labels[i] = p.Label
			if p == palette.Active() {
				a.themeChoice = i
			}
		}
		if settingChoice(c, "color-scheme", "Color scheme", "", &a.themeChoice, false, labels...) {
			a.setTheme(palette.Palettes[a.themeChoice])
		}
		themeSwatches(c, palette.Active())
		if a.themeError != "" {
			noticeLine(c, a.themeError)
		}
		if a.backend.ThemeOverride != "" {
			text(c, "This window was opened with a color scheme set from the command line. Your choice here is used from the next launch.", 12, muted)
		}
	})
}

// themeSwatches previews the active palette's surfaces and signal colors.
func themeSwatches(c *ui.Context, p *palette.Palette) {
	ui.Row(c).Gap(6).Children(func() {
		for _, swatch := range []struct{ name, hex string }{
			{"Background", p.Background}, {"Surface", p.Surface}, {"Panel", p.Panel},
			{"Accent", p.Accent}, {"Info", p.Info}, {"Warning", p.Warning},
			{"Danger", p.Danger}, {"Branches", p.Fork},
		} {
			ui.Box(c.Key(swatch.name)).Size(22, 22).Radius(controlRadius).Background(ui.Hex(swatch.hex)).
				Border(1, theme.Border).Tooltip(swatch.name)
		}
	})
}

// setTheme switches the palette for the whole app at once and remembers it.
// Colors are read while building, so the next frame draws in the new scheme;
// cached diagrams redraw themselves when next shown.
func (a *app) setTheme(p *palette.Palette) {
	if err := palette.Use(p.Name); err != nil {
		a.themeError = err.Error()
		return
	}
	applyPalette(p)
	a.themeError = ""
	if a.backend.SaveTheme != nil {
		if err := a.backend.SaveTheme(p.Name); err != nil {
			a.themeError = "Changed for now, but couldn't save it for next time: " + err.Error()
		}
	}
	if a.update != nil {
		a.update(func() {})
	}
}
