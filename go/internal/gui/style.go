package gui

import (
	_ "embed"
	"errors"
	"path/filepath"
	"strings"
	"sync"

	"github.com/Cyenoch/mygoui"
	uitheme "github.com/Cyenoch/mygoui/theme"
	"github.com/egoist/mygo/ui"
	palette "pi-workspace.local/workspace/internal/theme"
)

const monoFont = "JetBrains Mono"
const terminalFont = "JetBrains Mono, Symbols Nerd Font"

//go:embed fonts/Geist.ttf
var geist []byte

//go:embed fonts/JetBrainsMono.ttf
var jetBrainsMono []byte

//go:embed fonts/SymbolsNerdFont-Regular.ttf
var nerdSymbols []byte

//go:embed fonts/SourceSerif4.ttf
var sourceSerif []byte

//go:embed assets/fir-title.png
var firTitlePNG []byte

//go:embed assets/lighthouse-title.png
var lighthouseTitlePNG []byte

func decodeTitleImage(data []byte) ui.ImageSource {
	image, err := ui.DecodeImage(data)
	if err != nil {
		panic(err)
	}
	return image
}

var (
	firTitle        = decodeTitleImage(firTitlePNG)
	lighthouseTitle = decodeTitleImage(lighthouseTitlePNG)
)

func titleImage() ui.ImageSource {
	if palette.Active().Name == "deep-sea" {
		return lighthouseTitle
	}
	return firTitle
}

var registerFonts = sync.OnceValue(func() error {
	return errors.Join(
		ui.RegisterFont(geist, "Geist"),
		ui.RegisterFont(jetBrainsMono, monoFont),
		ui.RegisterFont(nerdSymbols, "Symbols Nerd Font"),
		ui.RegisterFont(sourceSerif, "Source Serif 4"),
	)
})

// The GUI's colors, resolved from the active palette by applyPalette.
var (
	theme          *ui.Theme
	background     ui.Color
	sidebar        ui.Color
	contentSurface ui.Color
	panel          ui.Color
	ink            ui.Color
	bodyText       ui.Color
	thinkingText   ui.Color
	placeholderInk ui.Color
	muted          ui.Color
	accent         ui.Color
	warning        ui.Color
	idleStatus     ui.Color
	faint          ui.Color
	runningColor   ui.Color
	rain           ui.Color
	recordColor    ui.Color
	selectedFill   ui.Color
	highlight      ui.Color
	treeForkColor  ui.Color
	treeLineColor  ui.Color
	// Borders carry state, not structure: panes separate from the frame by
	// their surface step, and only the focused one is outlined.
	focusBorder ui.Color
)

// Surfaces, each lighter than the one it sits on:
//
//	background      frame: title bar, sidebar, tab strip, behind panes
//	contentSurface  a conversation pane, and the selected tab
//	panel           something to type into or press: composer, code, inputs
//
// Radii: 12 for panes, 8 for inputs, 6 for small controls.
const (
	paneRadius    = 12
	inputRadius   = 8
	controlRadius = 6
)

func init() { applyPalette(palette.Active()) }

// applyPalette resolves the GUI's colors from p and configures the component
// library from the same palette as the native controls. Run calls it again
// in case the palette changed after package initialization.
func applyPalette(p *palette.Palette) {
	theme = meterTheme(p)
	background = theme.Background
	sidebar = theme.Background
	contentSurface = theme.Surface
	panel = theme.SurfaceHover
	ink = theme.Text
	bodyText = ui.Hex(p.Body)
	thinkingText = ui.Hex(p.Thinking)
	placeholderInk = ui.Hex(p.Placeholder)
	muted = theme.TextMuted
	accent = theme.Accent
	warning = theme.Warning
	idleStatus = ui.Hex(p.Idle)
	faint = ui.Hex(p.Subtle)
	runningColor = ui.Hex(p.Warning)
	rain = ui.Hex(p.Link)
	recordColor = ui.Hex(p.Recording)
	selectedFill = accent.Alpha(.17)
	highlight = ui.RGBA(255, 255, 255, .04)
	treeForkColor = ui.Hex(p.Fork)
	treeLineColor = ui.Hex(p.Muted).Alpha(.38)
	focusBorder = accent.Alpha(.55)

	patch := &uitheme.PalettePatch{
		Background: &background, Foreground: &ink,
		Card: &sidebar, CardForeground: &ink, Popover: &panel, PopoverForeground: &ink,
		Primary: &accent, PrimaryForeground: &background,
		Secondary: &panel, SecondaryForeground: &ink,
		MutedBackground: &panel, MutedForeground: &muted,
		Accent: &panel, AccentForeground: &ink,
		Destructive: &theme.Danger, DestructiveForeground: &ink,
		Border: &theme.Border, Input: &theme.Border, Ring: &theme.Focus,
		Sidebar: &sidebar, SidebarForeground: &ink, SidebarBorder: &theme.Border,
		Code: &sidebar, CodeForeground: &ink,
	}
	// Code strings and numbers keep the library's colors unless the palette
	// names its own.
	if p.CodeString != "" {
		str := ui.Hex(p.CodeString)
		patch.SuccessForeground = &str
	}
	if p.CodeNumber != "" {
		number := ui.Hex(p.CodeNumber)
		patch.WarningForeground = &number
	}
	uitheme.Configure(uitheme.Preferences{
		FontFamily: "Geist", MonoFontFamily: monoFont, Radius: controlRadius,
		Palette: uitheme.PaletteOverrides{Dark: patch},
	})
}

func meterTheme(p *palette.Palette) *ui.Theme {
	t := ui.DarkTheme()
	t.Background, t.Surface, t.SurfaceHover = ui.Hex(p.Background), ui.Hex(p.Surface), ui.Hex(p.Panel)
	t.SurfacePressed = ui.Hex(p.Pressed)
	t.Border = ui.Hex(p.Tint).Alpha(.08)
	t.Text, t.TextMuted = ui.Hex(p.Text), ui.Hex(p.Muted)
	t.Accent, t.AccentText = ui.Hex(p.Accent), ui.Hex(p.Background)
	t.AccentHover, t.AccentPressed = ui.Hex(p.AccentHover), ui.Hex(p.AccentPressed)
	t.Danger, t.Warning, t.Success = ui.Hex(p.Danger), ui.Hex(p.Warning), ui.Hex(p.Success)
	t.Focus, t.InactiveAccent = ui.Hex(p.Info), t.Accent
	t.Selection = t.Accent.Alpha(.18)
	t.Scrollbar = ui.Hex(p.Scrollbar).Alpha(.22)
	t.ScrollbarStyle.Hover = ui.Hex(p.Scrollbar).Alpha(.38)
	t.Font, t.Radius = "Geist", controlRadius
	return t
}

func pathLabel(c *ui.Context, path string) ui.Element {
	last, prefix := "", ""
	if path != "" {
		last = filepath.Base(path)
		if strings.HasSuffix(path, last) {
			prefix = strings.TrimSuffix(path, last)
		} else {
			last = path
		}
	}
	return ui.RichText(c, ui.Span{Text: prefix, Color: faint}, ui.Span{Text: last, Color: ink}).
		Font(monoFont).FontSize(12).MinWidth(0).Grow(1).SingleLine().TruncateStart().Tooltip(path)
}

func firstLine(s string) string {
	for line := range strings.SplitSeq(s, "\n") {
		if clean := strings.Join(strings.Fields(line), " "); clean != "" {
			return clean
		}
	}
	return ""
}

const (
	paneGutter    = 12
	paneTextInset = 24
)

func paneContent(c *ui.Context, children func()) {
	ui.Row(c).FillWidth().MinWidth(0).Padding(0, paneGutter).Justify(ui.Center).Children(func() {
		ui.Column(c).Grow(1).MaxWidth(720).MinWidth(0).Children(children)
	})
}

var (
	newPaneIcon        = ui.MustParseSVG([]byte(`<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect x="5" y="2.5" width="14" height="19" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 8v8M8 12h8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`))
	terminalIcon       = ui.MustParseSVG([]byte(`<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect x="3" y="4" width="18" height="16" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M7 9l4 3-4 3M12 15h5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`))
	folderIcon         = ui.MustParseSVG([]byte(`<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M3 7v12h18V8H11L9 5H3z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`))
	conduitProjectIcon = ui.MustParseSVG([]byte(`<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M12 7v3M9.5 13.5l-3 2M14.5 13.5l3 2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="12" cy="5" r="2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="12" cy="12" r="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="5" cy="17" r="2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="19" cy="17" r="2" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`))
	screenWatchIcon    = ui.MustParseSVG([]byte(`<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect x="3" y="4" width="18" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 21h8M12 18v3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M8 11s1.5-2.5 4-2.5 4 2.5 4 2.5-1.5 2.5-4 2.5S8 11 8 11z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><circle cx="12" cy="11" r="1.2" fill="currentColor"/></svg>`))
	bulbIcon           = ui.MustParseSVG([]byte(`<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M9 18h6M10 21h4M8.5 15c0-2-3-3-3-6a6.5 6.5 0 0 1 13 0c0 3-3 4-3 6z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`))
	speakerIcon        = ui.MustParseSVG([]byte(`<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M4 9h4l5-4v14l-5-4H4zM16 9c1.5 1 1.5 5 0 6M19 6c3 3 3 9 0 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`))
	closeIcon          = ui.MustParseSVG([]byte(`<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="m6 6 12 12M6 18 18 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`))
	refreshIcon        = ui.MustParseSVG([]byte(`<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M20 10a8 8 0 0 0-14-4L3 9m0-5v5h5m-4 5a8 8 0 0 0 14 4l3-3m0 5v-5h-5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`))
	settingsIcon       = ui.MustParseSVG([]byte(`<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M12 2h2l.6 2.5 2 .8 2.2-1.3 1.4 1.4-1.3 2.2.8 2L22 10v4l-2.3.5-.8 2 1.3 2.2-1.4 1.4-2.2-1.3-2 .8L14 22h-4l-.5-2.4-2-.8-2.2 1.3-1.4-1.4 1.3-2.2-.8-2L2 14v-4l2.4-.5.8-2-1.3-2.2 1.4-1.4 2.2 1.3 2-.8L10 2z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`))
)

func iconButton(c *ui.Context, icon *ui.SVG, label string, disabled bool) ui.Element {
	return mygoui.Button(c, mygoui.ButtonOptions{
		Label: label, Icon: icon, IconOnly: true, Variant: mygoui.ButtonGhost,
		Size: uitheme.ButtonExtraSmall, Tooltip: label, Disabled: disabled,
	})
}

func ghostPlus(c *ui.Context, label string, disabled bool) ui.Element {
	b := ui.ButtonBase(c).Size(20, 20).Label(label).Tooltip(label).Disabled(disabled)
	if b.Hovered() && !disabled {
		b.Background(panel)
	}
	b.Children(func() { text(c, "+", 17, muted) })
	return b
}

func sectionLabel(c *ui.Context, label string) ui.Element {
	return text(c, label, 12, muted).FontWeight(600)
}
