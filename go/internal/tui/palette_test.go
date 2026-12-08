package tui

import (
	"testing"

	"github.com/charmbracelet/colorprofile"
)

// On 16-color terminals each color falls back by its job, not its value, so
// a palette may reuse a hue for two jobs without confusing the fallback.
func TestANSIFallbackFollowsRole(t *testing.T) {
	var c terminalTheme
	c.set(false, false, colorprofile.ANSI)
	s := c.swatches
	for name, tc := range map[string]struct {
		s    swatch
		want string
	}{
		"accent": {s.accent, "2"}, "warning": {s.warning, "3"}, "info": {s.info, "6"}, "tool": {s.tool, "6"},
		"danger": {s.danger, "1"}, "muted": {s.muted, "8"}, "faint": {s.faint, "8"}, "text": {s.text, "7"}, "user": {s.user, "7"},
	} {
		if got := c.color(tc.s); got != tc.want {
			t.Errorf("%s falls back to %q, want %q", name, got, tc.want)
		}
	}
	if got := c.color(swatch{hex: s.accent.hex, ansi: "3"}); got != "3" {
		t.Fatalf("a shared hue took another role's fallback: %q", got)
	}
	c.set(false, false, colorprofile.TrueColor)
	if got := c.color(s.accent); got != s.accent.hex {
		t.Fatalf("true color = %q, want %q", got, s.accent.hex)
	}
}
