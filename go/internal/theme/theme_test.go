package theme

import (
	"math"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestMeterCellColor(t *testing.T) {
	tests := []struct {
		cell    int
		percent float64
		want    string
	}{
		{0, 0, Forest.MeterEmpty},
		{0, 10, Forest.Accent},
		{1, 10, Forest.MeterEmpty},
		{1, 11, "#2d3c2f"},
		{1, 15, "#596f51"},
		{1, 19, "#84a172"},
		{1, 20, Forest.Accent},
		{7, 75, "#7a6c43"},
		{8, 85, "#7a6c43"},
		{9, 95, "#755041"},
		{9, 100, Forest.Danger},
		{9, 200, Forest.Danger},
		{0, -1, Forest.MeterEmpty},
	}
	for _, tt := range tests {
		if got := Forest.MeterCellColor(tt.cell, tt.percent); got != tt.want {
			t.Errorf("MeterCellColor(%d, %v) = %s; want %s", tt.cell, tt.percent, got, tt.want)
		}
	}
}

func TestLiveToolStats(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	start := int(now.Add(-10 * time.Second).UnixMilli())
	if got := LiveToolStats("running", &start, now.Add(-time.Millisecond)); got != "" {
		t.Fatalf("before threshold = %q", got)
	}
	if got := LiveToolStats("running", &start, now); got != "10s" {
		t.Fatalf("at threshold = %q", got)
	}
	if got := LiveToolStats("running", &start, now.Add(3*time.Second)); got != "13s" {
		t.Fatalf("later = %q", got)
	}
	if LiveToolStats("pending", &start, now) != "" || LiveToolStats("done", &start, now) != "" || LiveToolStats("running", nil, now) != "" {
		t.Fatal("non-running or unknown start must not show a duration")
	}
	future := int(now.Add(time.Second).UnixMilli())
	if LiveToolStats("running", &future, now) != "" {
		t.Fatal("future timestamp must not show a duration")
	}
}

func TestLookup(t *testing.T) {
	for name, want := range map[string]*Palette{
		"": &Forest, "forest": &Forest, "Forest": &Forest,
		"deep-sea": &DeepSea, "Deep Sea": &DeepSea, "deep_sea": &DeepSea, "deepsea": &DeepSea,
	} {
		if got, err := Lookup(name); err != nil || got != want {
			t.Errorf("Lookup(%q) = %v, %v", name, got, err)
		}
	}
	if _, err := Lookup("lagoon"); err == nil || !strings.Contains(err.Error(), "deep-sea") {
		t.Fatalf("unknown theme error should list the choices: %v", err)
	}
}

// The forest diagram tokens are the string the renderer used before palettes.
func TestForestDiagramTokens(t *testing.T) {
	const want = "--pele-bg:#17211b;--pele-fg:#edf3ee;--pele-muted:#b5c5b9;--pele-line:#c7d4c9;--pele-surface:#314137;--pele-surface-alt:#405347;--pele-border:#91a997;--pele-accent:#9abb91;"
	if got := Forest.Diagram.Tokens(); got != want {
		t.Fatalf("Tokens() = %s", got)
	}
}

// Every palette fills every color, as #rrggbb, except the optional code
// colors, which may be empty.
func TestPalettesComplete(t *testing.T) {
	for _, p := range Palettes {
		check := func(v reflect.Value, path string, optional map[string]bool) {
			for i := range v.NumField() {
				name := path + v.Type().Field(i).Name
				f := v.Field(i)
				if f.Kind() != reflect.String || name == "Name" || name == "Label" {
					continue
				}
				s := f.String()
				if s == "" && optional[name] {
					continue
				}
				if len(s) != 7 || s[0] != '#' {
					t.Errorf("%s.%s = %q, want #rrggbb", p.Name, name, s)
					continue
				}
				if _, err := strconv.ParseUint(s[1:], 16, 32); err != nil {
					t.Errorf("%s.%s = %q is not hex", p.Name, name, s)
				}
			}
		}
		check(reflect.ValueOf(*p), "", map[string]bool{"CodeString": true, "CodeNumber": true})
		check(reflect.ValueOf(p.Diagram), "Diagram.", nil)
		if p.Name == "" || p.Label == "" {
			t.Errorf("palette without a name: %+v", p)
		}
	}
}

// Text stays readable on every surface it can sit on (WCAG contrast).
func TestPaletteContrast(t *testing.T) {
	for _, p := range Palettes {
		for _, c := range []struct {
			role, color string
			min         float64
		}{
			{"Text", p.Text, 7}, {"Body", p.Body, 7}, {"Thinking", p.Thinking, 4.5},
			{"Placeholder", p.Placeholder, 4.5}, {"Muted", p.Muted, 4.5},
			{"Accent", p.Accent, 4.5}, {"Info", p.Info, 4.5}, {"Link", p.Link, 4.5},
			{"Warning", p.Warning, 4.5}, {"Success", p.Success, 4.5},
			{"Danger", p.Danger, 3}, {"Faint", p.Faint, 3},
		} {
			for _, surface := range []string{p.Background, p.Surface, p.Panel} {
				if got := contrast(c.color, surface); got < c.min {
					t.Errorf("%s: %s %s on %s has contrast %.2f, want >= %v", p.Name, c.role, c.color, surface, got, c.min)
				}
			}
		}
		if got := contrast(p.Background, p.Accent); got < 4.5 {
			t.Errorf("%s: accent button text contrast %.2f", p.Name, got)
		}
	}
}

func contrast(a, b string) float64 {
	l := func(hex string) float64 {
		v, _ := strconv.ParseUint(hex[1:], 16, 32)
		lin := func(c uint64) float64 {
			x := float64(c&0xff) / 255
			if x <= 0.03928 {
				return x / 12.92
			}
			return math.Pow((x+0.055)/1.055, 2.4)
		}
		return 0.2126*lin(v>>16) + 0.7152*lin(v>>8) + 0.0722*lin(v)
	}
	hi, lo := l(a), l(b)
	if lo > hi {
		hi, lo = lo, hi
	}
	return (hi + 0.05) / (lo + 0.05)
}
