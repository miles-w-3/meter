package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"pi-workspace.local/workspace/internal/theme"
)

const themeFile = "theme"

// loadTheme is the palette saved from Settings, or "" when none is saved.
func loadTheme(data string) (string, error) {
	raw, err := os.ReadFile(filepath.Join(data, themeFile))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	p, err := theme.Lookup(strings.TrimSpace(string(raw)))
	if err != nil {
		return "", fmt.Errorf("invalid saved theme: %w", err)
	}
	return p.Name, nil
}

func saveTheme(data, name string) error {
	p, err := theme.Lookup(name)
	if err != nil {
		return err
	}
	if err := privateData(data); err != nil {
		return err
	}
	staged, err := stageFile(data, ".theme-*", strings.NewReader(p.Name+"\n"), 0o600)
	if err != nil {
		return err
	}
	defer os.Remove(staged)
	return os.Rename(staged, filepath.Join(data, themeFile))
}

// useTheme picks this launch's palette: --theme, else $METER_THEME, else the
// one saved from Settings, else the default. A bad flag or variable is an
// error; a bad saved file only warns, so the app still opens. override names
// the flag or variable when one of them chose the palette.
func useTheme(flagValue, data string) (override string, err error) {
	if flagValue != "" {
		return "--theme " + flagValue, theme.Use(flagValue)
	}
	if name := os.Getenv(theme.EnvVar); name != "" {
		return "$" + theme.EnvVar, theme.Use(name)
	}
	name, err := loadTheme(data)
	if err != nil {
		fmt.Fprintln(os.Stderr, "meter: ignoring saved theme:", err)
		name = ""
	}
	return "", theme.Use(name)
}
