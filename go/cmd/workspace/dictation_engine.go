package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

const dictationEngineFile = "dictation-engine"

func validDictationEngine(engine string) bool {
	return engine == "nano" || engine == "parakeet"
}

func loadDictationEngine(data string) (string, error) {
	raw, err := os.ReadFile(filepath.Join(data, dictationEngineFile))
	if errors.Is(err, os.ErrNotExist) {
		return "nano", nil
	}
	if err != nil {
		return "", err
	}
	engine := strings.TrimSpace(string(raw))
	if !validDictationEngine(engine) {
		return "", errors.New("invalid saved dictation engine")
	}
	return engine, nil
}

func saveDictationEngine(data, engine string) error {
	if !validDictationEngine(engine) {
		return errors.New("invalid dictation engine")
	}
	if err := privateData(data); err != nil {
		return err
	}
	staged, err := stageFile(data, ".dictation-engine-*", strings.NewReader(engine+"\n"), 0o600)
	if err != nil {
		return err
	}
	defer os.Remove(staged)
	return os.Rename(staged, filepath.Join(data, dictationEngineFile))
}

func dictationFileNames(engine string) (workers []string, model string) {
	if engine == "parakeet" {
		return []string{"meter-dictation"}, parakeetModel.name
	}
	return []string{"meter-speech", "meter-dictation-nano"}, nanoModel.name
}

func dictationInstallStatus(data, release, engine string) string {
	workers, model := dictationFileNames(engine)
	directories := []string{data}
	if release != "" {
		directories = append(directories, filepath.Dir(release))
	}
	workerReady, modelReady := false, false
	for _, directory := range directories {
		for _, worker := range workers {
			if isExecutable(filepath.Join(directory, worker)) {
				workerReady = true
			}
		}
		if info, err := os.Stat(filepath.Join(directory, model)); err == nil && info.Mode().IsRegular() {
			modelReady = true
		}
	}
	if !workerReady {
		return "worker_missing"
	}
	if !modelReady {
		return "model_missing"
	}
	return "ready"
}
