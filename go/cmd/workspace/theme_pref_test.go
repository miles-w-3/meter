package main

import (
	"os"
	"path/filepath"
	"testing"

	"pi-workspace.local/workspace/internal/theme"
)

func TestThemePreference(t *testing.T) {
	data := t.TempDir()
	if err := os.Chmod(data, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv(theme.EnvVar, "")
	t.Cleanup(func() { _ = theme.Use("") })

	if name, err := loadTheme(data); err != nil || name != "" {
		t.Fatalf("nothing saved = %q, %v", name, err)
	}
	if err := saveTheme(data, "Deep Sea"); err != nil {
		t.Fatal(err)
	}
	if name, err := loadTheme(data); err != nil || name != "deep-sea" {
		t.Fatalf("saved = %q, %v", name, err)
	}
	if err := saveTheme(data, "lagoon"); err == nil {
		t.Fatal("saved an unknown theme")
	}

	// The saved choice applies when nothing overrides it.
	if override, err := useTheme("", data); err != nil || override != "" || theme.Active() != &theme.DeepSea {
		t.Fatalf("saved choice: %q, %v, %s", override, err, theme.Active().Name)
	}
	// The flag, then the variable, take precedence and are reported.
	if override, err := useTheme("forest", data); err != nil || override != "--theme forest" || theme.Active() != &theme.Forest {
		t.Fatalf("flag: %q, %v, %s", override, err, theme.Active().Name)
	}
	t.Setenv(theme.EnvVar, "forest")
	if override, err := useTheme("", data); err != nil || override != "$"+theme.EnvVar || theme.Active() != &theme.Forest {
		t.Fatalf("variable: %q, %v, %s", override, err, theme.Active().Name)
	}
	if _, err := useTheme("lagoon", data); err == nil {
		t.Fatal("unknown --theme accepted")
	}
	t.Setenv(theme.EnvVar, "")

	// A corrupt saved file falls back to the default instead of failing.
	if err := os.WriteFile(filepath.Join(data, themeFile), []byte("lagoon\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := useTheme("", data); err != nil || theme.Active() != &theme.Forest {
		t.Fatalf("corrupt file: %v, %s", err, theme.Active().Name)
	}
}
