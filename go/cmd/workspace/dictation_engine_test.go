package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDictationEngineSelection(t *testing.T) {
	data := t.TempDir()
	if err := os.Chmod(data, 0700); err != nil {
		t.Fatal(err)
	}
	engine, err := loadDictationEngine(data)
	if err != nil || engine != "nano" {
		t.Fatalf("default = %q, %v; want nano", engine, err)
	}
	if err := saveDictationEngine(data, "parakeet"); err != nil {
		t.Fatal(err)
	}
	engine, err = loadDictationEngine(data)
	if err != nil || engine != "parakeet" {
		t.Fatalf("saved = %q, %v; want parakeet", engine, err)
	}
	if err := saveDictationEngine(data, "other"); err == nil {
		t.Fatal("invalid engine was accepted")
	}
}

func TestDictationInstallStatus(t *testing.T) {
	data := t.TempDir()
	if got := dictationInstallStatus(data, "", "nano"); got != "worker_missing" {
		t.Fatalf("empty status = %q", got)
	}
	workers, model := dictationFileNames("nano")
	if err := os.WriteFile(filepath.Join(data, workers[0]), []byte("worker"), 0o700); err != nil {
		t.Fatal(err)
	}
	if got := dictationInstallStatus(data, "", "nano"); got != "model_missing" {
		t.Fatalf("worker-only status = %q", got)
	}
	if err := os.WriteFile(filepath.Join(data, model), []byte("model"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := dictationInstallStatus(data, "", "nano"); got != "ready" {
		t.Fatalf("complete status = %q", got)
	}
}
