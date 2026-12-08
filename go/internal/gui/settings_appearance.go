package gui

import (
	"github.com/egoist/mygo/ui"
	palette "pi-workspace.local/workspace/internal/theme"
)

func (a *app) appearancePanel(c *ui.Context) {
	ui.Column(c).Fill().Gap(16).Children(func() {
		text(c, "Appearance", 16, ink).FontWeight(650)
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(12).Children(func() {
			ui.Column(c).Grow(1).Gap(3).Children(func() {
				text(c, "Color scheme", 13, ink).FontWeight(600)
				text(c, "Switches right away. The terminal UI picks it up the next time it starts.", 12, muted)
			})
			labels := make([]string, len(palette.Palettes))
			for i, p := range palette.Palettes {
				labels[i] = p.Label
				if p == palette.Active() {
					a.themeChoice = i
				}
			}
			previous := a.themeChoice
			ui.Segmented(c, &a.themeChoice, labels...)
			if a.themeChoice != previous {
				a.setTheme(palette.Palettes[a.themeChoice])
			}
		})
		themeSwatches(c, palette.Active())
		if a.themeError != "" {
			text(c, clean(a.themeError), 12, warning)
		}
		if o := a.backend.ThemeOverride; o != "" {
			text(c, "This launch was started with "+o+", which overrides the saved choice at startup.", 12, muted)
		}
	})
}

// themeSwatches shows the scheme's surfaces and signal colors.
func themeSwatches(c *ui.Context, p *palette.Palette) {
	ui.Row(c).Gap(6).Children(func() {
		for _, s := range []struct{ name, hex string }{
			{"Background", p.Background}, {"Surface", p.Surface}, {"Panel", p.Panel},
			{"Accent", p.Accent}, {"Info", p.Info}, {"Warning", p.Warning},
			{"Danger", p.Danger}, {"Branches", p.Fork},
		} {
			ui.Box(c.Key(s.name)).Size(22, 22).Radius(controlRadius).Background(ui.Hex(s.hex)).
				Border(1, theme.Border).Tooltip(s.name)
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
			a.themeError = "Applied, but not saved: " + err.Error()
		}
	}
	if a.update != nil {
		a.update(func() {})
	}
}
