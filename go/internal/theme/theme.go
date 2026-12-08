package theme

import (
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// EnvVar names the environment variable that picks a palette when no
// --theme flag is given. Child processes (the Mermaid helper) receive the
// active palette through it too.
const EnvVar = "METER_THEME"

// Palette is every color the GUI, TUI and diagram renderer use, named by the
// job it does rather than by its hue. Colors are "#rrggbb"; translucent uses
// (borders, selection, focus rings) apply their alpha where they are drawn,
// so a palette only chooses hues.
type Palette struct {
	Name, Label string

	// Surfaces, each lighter than the one it sits on: the window frame, a
	// conversation pane, and anything to type into or press.
	Background, Surface, Panel string
	// Pressed is a control held down.
	Pressed string

	// Text, from most to least prominent. Body is transcript prose, and
	// Thinking the dimmer prose of reasoning blocks.
	Text, Body, Thinking, Placeholder string
	UserText, ToolText                string
	Muted, Subtle, Faint, Idle        string

	// Accent marks the primary action, selection and focus outline.
	Accent, AccentHover, AccentPressed string
	// Info is the cool highlight: focus ring, TUI links and the TUI sweep.
	// Link is GUI links and the GUI meter wave.
	Info, Link string
	// Warning also marks a running turn and the meter's middle band.
	Warning, Danger, Success string
	// Fork marks conversation branches; Recording is live dictation.
	Fork, Recording string

	// Tint is the hue of hairline borders, and Scrollbar of scroll thumbs.
	Tint, Scrollbar string
	// MeterEmpty is an unfilled context-meter cell.
	MeterEmpty string

	// CodeString and CodeNumber color syntax-highlighted code. Empty keeps the
	// component library's defaults.
	CodeString, CodeNumber string

	Diagram Diagram
}

// Diagram is the Mermaid preview's palette, passed as Pele CSS tokens.
type Diagram struct {
	Background, Foreground, Muted, Line, Surface, SurfaceAlt, Border, Accent string
}

// Tokens is the style prefix that resolves Pele's CSS variables.
func (d Diagram) Tokens() string {
	return "--pele-bg:" + d.Background + ";--pele-fg:" + d.Foreground + ";--pele-muted:" + d.Muted +
		";--pele-line:" + d.Line + ";--pele-surface:" + d.Surface + ";--pele-surface-alt:" + d.SurfaceAlt +
		";--pele-border:" + d.Border + ";--pele-accent:" + d.Accent + ";"
}

// Forest is the original palette: fir, moss, chanterelle, rain and madrone.
var Forest = Palette{
	Name: "forest", Label: "Forest",

	Background: "#0e1511", Surface: "#141d18", Panel: "#1a251f", Pressed: "#222f27",

	Text: "#d3dcd0", Body: "#e0e9dc", Thinking: "#a3aea6", Placeholder: "#abbcb0",
	UserText: "#aebbb1", ToolText: "#9fbac9",
	Muted: "#8e9f92", Subtle: "#7e9183", Faint: "#647568", Idle: "#6b7b70",

	Accent: "#8fae7a", AccentHover: "#a3bf8e", AccentPressed: "#7a9966",
	Info: "#86a5b5", Link: "#7f9fb0",
	Warning: "#d2a85f", Danger: "#c8705a", Success: "#86a878",
	Fork: "#b79ad6", Recording: "#da6a68",

	Tint: "#c8dccd", Scrollbar: "#bed2c3", MeterEmpty: "#222f27",

	Diagram: Diagram{
		Background: "#17211b", Foreground: "#edf3ee", Muted: "#b5c5b9", Line: "#c7d4c9",
		Surface: "#314137", SurfaceAlt: "#405347", Border: "#91a997", Accent: "#9abb91",
	},
}

// DeepSea is a lighthouse out at sea: night water, seafoam, and a warm beam.
var DeepSea = Palette{
	Name: "deep-sea", Label: "Deep Sea",

	Background: "#0a1220", Surface: "#0f1a2c", Panel: "#15233a", Pressed: "#1c2d48",

	Text: "#d4e2ea", Body: "#e0ebf1", Thinking: "#a1b3c0", Placeholder: "#a7bacb",
	UserText: "#abc0ce", ToolText: "#96bfd6",
	Muted: "#889db0", Subtle: "#788da1", Faint: "#5d7288", Idle: "#667b8f",

	Accent: "#7ccdb6", AccentHover: "#97dbc8", AccentPressed: "#5fb19b",
	Info: "#8ab6d8", Link: "#7eaed4",
	Warning: "#f0c46a", Danger: "#e3735f", Success: "#74c39b",
	Fork: "#a89cea", Recording: "#ec6f6a",

	Tint: "#c2d6e8", Scrollbar: "#b2c6d9", MeterEmpty: "#1c2d48",

	CodeString: "#9fdcc4", CodeNumber: "#f2cd85",

	Diagram: Diagram{
		Background: "#111d31", Foreground: "#ebf3f7", Muted: "#b1c4d3", Line: "#c3d3e0",
		Surface: "#233853", SurfaceAlt: "#2e4766", Border: "#8da7bf", Accent: "#8dd5c1",
	},
}

// Palettes lists every built-in palette; the first is the default.
var Palettes = []*Palette{&Forest, &DeepSea}

var active atomic.Pointer[Palette]

func init() {
	if err := Use(os.Getenv(EnvVar)); err != nil {
		active.Store(Palettes[0])
	}
}

// Active is the palette in use.
func Active() *Palette { return active.Load() }

// Lookup finds a palette by name, ignoring case, spaces and underscores, so
// "Deep Sea", "deep_sea" and "deepsea" all name DeepSea. Empty is the default.
func Lookup(name string) (*Palette, error) {
	key := normalize(name)
	if key == "" {
		return Palettes[0], nil
	}
	for _, p := range Palettes {
		if normalize(p.Name) == key {
			return p, nil
		}
	}
	return nil, fmt.Errorf("unknown theme %q (choose %s)", name, strings.Join(Names(), ", "))
}

// Use makes the named palette active. Call it before any UI is built.
func Use(name string) error {
	p, err := Lookup(name)
	if err != nil {
		return err
	}
	active.Store(p)
	return nil
}

// Names are the palettes' names, in order.
func Names() []string {
	names := make([]string, len(Palettes))
	for i, p := range Palettes {
		names[i] = p.Name
	}
	return names
}

func normalize(name string) string {
	return strings.Map(func(r rune) rune {
		if strings.ContainsRune(" _-", r) {
			return -1
		}
		return r
	}, strings.ToLower(strings.TrimSpace(name)))
}

const MeterCells = 10

// MeterColor is a cell's band: accent, then warning, then danger.
func (p *Palette) MeterColor(cell int) string {
	switch {
	case cell < 7:
		return p.Accent
	case cell < 9:
		return p.Warning
	default:
		return p.Danger
	}
}

// MeterCellColor blends the empty and band colors according to how much of
// this cell's 10% interval is used. Completed and future cells stay solid.
func (p *Palette) MeterCellColor(cell int, percent float64) string {
	fraction := min(1, max(0, percent*MeterCells/100-float64(cell)))
	if fraction <= 0 {
		return p.MeterEmpty
	}
	full := p.MeterColor(cell)
	if fraction >= 1 {
		return full
	}
	emptyRGB, _ := strconv.ParseUint(p.MeterEmpty[1:], 16, 32)
	fullRGB, _ := strconv.ParseUint(full[1:], 16, 32)
	channel := func(shift uint) int {
		start := float64((emptyRGB >> shift) & 0xff)
		end := float64((fullRGB >> shift) & 0xff)
		return int(math.Round(start + (end-start)*fraction))
	}
	return fmt.Sprintf("#%02x%02x%02x", channel(16), channel(8), channel(0))
}

// MeterCellColor is the active palette's meter cell color.
func MeterCellColor(cell int, percent float64) string {
	return Active().MeterCellColor(cell, percent)
}

func Percent(tokens, window int) float64 {
	if window <= 0 {
		return 0
	}
	return min(100, max(0, 100*float64(tokens)/float64(window)))
}

func PercentLabel(percent float64) string {
	if percent > 0 && percent < 1 {
		return "<1%"
	}
	return fmt.Sprintf("%.0f%%", percent)
}

// LiveToolStats reports elapsed time only for a running tool at least ten
// seconds old. Missing or future timestamps are intentionally not guessed.
func LiveToolStats(status string, startedAt *int, now time.Time) string {
	if status != "running" || startedAt == nil || *startedAt <= 0 {
		return ""
	}
	elapsed := now.Sub(time.UnixMilli(int64(*startedAt)))
	if elapsed < 10*time.Second {
		return ""
	}
	return fmt.Sprintf("%ds", int64(elapsed/time.Second))
}

func Stats(duration, tokens *int) string {
	value := ""
	if duration != nil {
		value = fmt.Sprintf("%.1fs", float64(*duration)/1000)
	}
	if tokens != nil && *tokens > 0 {
		if value != "" {
			value += " · "
		}
		if *tokens >= 1000 {
			return value + fmt.Sprintf("%.1fk tok", float64(*tokens)/1000)
		}
		return value + fmt.Sprintf("%d tok", *tokens)
	}
	return value
}
