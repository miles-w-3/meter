package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/term"
	"pi-workspace.local/workspace/internal/client"
	"pi-workspace.local/workspace/internal/gui"
	"pi-workspace.local/workspace/internal/mermaid"
	"pi-workspace.local/workspace/internal/protocol"
	"pi-workspace.local/workspace/internal/theme"
	"pi-workspace.local/workspace/internal/tui"
)

var bundledRevision, bundledDirty string

var themeUsage = "color theme: " + strings.Join(theme.Names(), " or ") + " (overrides $" + theme.EnvVar + " and the choice saved in Settings)"

func main() {
	if len(os.Args) == 2 && os.Args[1] == "__mermaid_render" {
		if err := mermaid.Helper(os.Stdin, os.Stdout); err != nil {
			os.Exit(1)
		}
		return
	}
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	useLoginPath := false
	if len(args) == 0 {
		// Finder launches the executable without arguments and normally with / as
		// its working directory. Start the GUI in the user's home instead.
		binary, err := os.Executable()
		if err == nil && isAppExecutable(binary) {
			home, err := os.UserHomeDir()
			if err != nil {
				return err
			}
			useLoginPath = !term.IsTerminal(os.Stdin.Fd()) && !term.IsTerminal(os.Stdout.Fd())
			args = []string{"gui", "--cwd", home}
		} else {
			return errors.New("usage: meter gui [--workspace NAME] [--theme NAME] | meter tui [--cwd PATH | --conversation ID] [--workspace NAME] [--no-mouse] [--transparent] [--theme NAME] | meter server start|stop|status|logs | meter dictation")
		}
	}
	data := os.Getenv("METER_HOME")
	if data == "" {
		config, err := os.UserConfigDir()
		if err != nil {
			return err
		}
		data = filepath.Join(config, "meter")
	}
	data, err := filepath.Abs(data)
	if err != nil {
		return err
	}
	api, err := client.New(data, os.Getenv("PI_TRANSPORT"))
	if err != nil {
		return err
	}
	ctx := context.Background()
	switch args[0] {
	case "server":
		if len(args) != 2 {
			return errors.New("usage: workspace server start|stop|status|logs")
		}
		switch args[1] {
		case "start":
			info, err := ensureServer(ctx, api, data, useLoginPath)
			if err == nil {
				fmt.Println("Workspace ready", info.Id, info.Provider)
			}
			return err
		case "stop":
			return api.Stop(ctx)
		case "status":
			info, err := api.Info(ctx)
			if err == nil {
				fmt.Println("Workspace ready", info.Id, info.Provider)
			}
			return err
		case "logs":
			return showLogs(data)
		}
	case "dictation":
		if len(args) != 1 {
			return errors.New("usage: workspace dictation < audio.pcm (16 kHz mono signed 16-bit little-endian)")
		}
		if _, err := ensureServer(ctx, api, data, useLoginPath); err != nil {
			return err
		}
		text, err := api.Dictate(ctx, os.Stdin, nil)
		if err == nil {
			fmt.Println(text)
		}
		return err
	case "gui":
		flags := flag.NewFlagSet("gui", flag.ContinueOnError)
		name := flags.String("workspace", "default", "server-side workspace name")
		cwdFlag := flags.String("cwd", "", "initial execution-host project directory")
		themeName := flags.String("theme", "", themeUsage)
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		if flags.NArg() != 0 || !regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`).MatchString(*name) {
			return errors.New("usage: workspace gui [--workspace NAME] [--cwd PATH] [--theme NAME]")
		}
		themeOverride, err := useTheme(*themeName, data)
		if err != nil {
			return err
		}
		cwd, err := filepath.Abs(*cwdFlag)
		if err != nil {
			return err
		}
		if err := setDefaultGUIShell(ctx, useLoginPath, loginShell); err != nil {
			return err
		}
		info, startErr := ensureServer(ctx, api, data, useLoginPath)
		release := bundledServer()
		return gui.Run(ctx, api, info, data, *name, cwd, gui.BackendControls{
			Revision: bundledRevision, Dirty: bundledDirty == "true", StartupError: startErr,
			CanRedeploy: release != "" && os.Getenv("PI_WORKSPACE_SERVER") == "",
			Restart: func(ctx context.Context, redeploy bool) (protocol.ServerInfo, error) {
				return restartBackend(ctx, api, data, release, redeploy, useLoginPath)
			},
			Download:            func(ctx context.Context, engine string) error { return downloadModel(ctx, data, engine) },
			LoadDictationEngine: func() (string, error) { return loadDictationEngine(data) },
			SaveDictationEngine: func(engine string) error { return saveDictationEngine(data, engine) },
			DictationStatus:     func(engine string) string { return dictationInstallStatus(data, release, engine) },
			LoadAgentPath:       func() (string, error) { return loadAgentPath(data) },
			SaveAgentPath:       func(path string) error { return saveAgentPath(data, path) },
			SaveTheme:           func(name string) error { return saveTheme(data, name) },
			ThemeOverride:       themeOverride,
		})
	case "tui":
		flags := flag.NewFlagSet("tui", flag.ContinueOnError)
		cwd := flags.String("cwd", "", "start a conversation in the project for this directory")
		id := flags.String("conversation", "", "existing conversation ID")
		name := flags.String("workspace", "default", "workspace layout for the conversation switcher")
		noMouse := flags.Bool("no-mouse", false, "leave mouse input to the terminal for selection")
		transparent := flags.Bool("transparent", false, "use the terminal background")
		themeName := flags.String("theme", "", themeUsage)
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		if flags.NArg() != 0 || (*id != "" && *cwd != "") {
			return errors.New("usage: workspace tui [--cwd PATH | --conversation ID] [--workspace NAME] [--no-mouse] [--transparent] [--theme NAME]")
		}
		if _, err := useTheme(*themeName, data); err != nil {
			return err
		}
		info, err := ensureServer(ctx, api, data, useLoginPath)
		if err != nil {
			return err
		}
		var start tui.Start
		switch {
		case *id != "":
			conversation, err := api.Conversation(ctx, *id)
			if err != nil {
				return err
			}
			start.Conversation = &conversation
		case *cwd != "":
			path, err := filepath.Abs(*cwd)
			if err != nil {
				return err
			}
			start.Cwd, start.Create = path, true
		default:
			start.Cwd, _ = os.Getwd()
		}
		tuiCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		options := tui.Options{NoMouse: *noMouse, Transparent: *transparent, Workspace: *name}
		if slices.Contains(info.Capabilities, "tool-settings") {
			settingsCtx, stop := context.WithTimeout(tuiCtx, time.Second)
			status, err := api.Tools(settingsCtx)
			stop()
			options.HideThinking = err == nil && status.ShowThinking != nil && !*status.ShowThinking
		}
		app := tui.NewApp(tuiCtx, api, info, options, start)
		_, err = tea.NewProgram(app, tea.WithContext(tuiCtx)).Run()
		if id := app.ConversationID(); id != "" {
			fmt.Println("Conversation", id)
		}
		return err
	}
	return errors.New("expected workspace gui, tui, server, or dictation")
}

// ensureServer returns the running backend, starting one if none answers.
func ensureServer(ctx context.Context, api *client.Client, data string, useLoginPath bool) (protocol.ServerInfo, error) {
	info, err := api.Info(ctx)
	if err == nil || !backendDown(err) {
		return info, err
	}
	// Serialize launches between clients. Without this, two clients starting
	// at once both launch a backend and the loser, which exits because the
	// winner holds the writer lock, would be reported as a startup crash.
	unlock, err := lockLaunch(ctx, data)
	if err != nil {
		return info, err
	}
	defer unlock()
	// Another client may have started the backend while this one waited.
	if info, err = api.Info(ctx); err == nil || !backendDown(err) {
		return info, err
	}
	_, info, err = startServer(ctx, api, data, useLoginPath, "")
	return info, err
}

func privateData(data string) error {
	if err := os.MkdirAll(data, 0o700); err != nil {
		return err
	}
	dir, err := os.Lstat(data)
	if err != nil {
		return err
	}
	if !dir.IsDir() || dir.Mode().Perm()&0o077 != 0 || dir.Sys().(*syscall.Stat_t).Uid != uint32(os.Getuid()) {
		return errors.New("workspace data directory must be private and owned by the current user")
	}
	return nil
}

// launch starts a detached backend and returns its handle. The caller owns
// the startup wait; the backend itself keeps running after this client exits.
func launch(ctx context.Context, data string, useLoginPath bool) (*backendChild, error) {
	if err := privateData(data); err != nil {
		return nil, err
	}
	path, pathSource, err := agentPath(ctx, data, useLoginPath)
	if err != nil {
		return nil, err
	}
	entry := os.Getenv("PI_WORKSPACE_SERVER")
	release := bundledServer()
	if entry == "" {
		managed := filepath.Join(data, "meter-server")
		if isExecutable(managed) {
			entry = managed
		} else if release != "" {
			entry = release
		} else {
			binary, err := os.Executable()
			if err != nil {
				return nil, err
			}
			entry = filepath.Join(filepath.Dir(binary), "..", "server", "main.ts")
		}
	}
	entry, err = filepath.Abs(entry)
	if err != nil {
		return nil, err
	}
	entryInfo, err := os.Stat(entry)
	if err != nil {
		return nil, fmt.Errorf("locate daemon entrypoint with PI_WORKSPACE_SERVER: %w", err)
	}
	logfile, err := os.OpenFile(filepath.Join(data, "server.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, err
	}
	defer logfile.Close()
	// Remember where this child's output starts so startup errors can quote it.
	var logStart int64
	if stat, err := logfile.Stat(); err == nil {
		logStart = stat.Size()
	}
	cmd := exec.Command(entry)
	switch filepath.Ext(entry) {
	case ".ts", ".mts", ".cts", ".js", ".mjs", ".cjs":
		cmd = exec.Command("node", entry)
	default:
		if entryInfo.Mode().Perm()&0o111 == 0 {
			cmd = exec.Command("node", entry)
		}
	}
	cmd.Env = append(os.Environ(), "METER_HOME="+data, "METER_AGENT_PATH_SOURCE="+pathSource)
	if _, overridden := os.LookupEnv("METER_DICTATION_ENGINE"); !overridden {
		engine, err := loadDictationEngine(data)
		if err != nil {
			return nil, err
		}
		cmd.Env = append(cmd.Env, "METER_DICTATION_ENGINE="+engine)
	}
	if path != "" {
		cmd.Env = append(cmd.Env, "PATH="+path)
	}
	// Finder does not inherit the user's shell PATH. For the app bundle only,
	// fall back to Claude Code's standard user installation when PATH and
	// the explicit provider command do not resolve it.
	if _, configured := os.LookupEnv("PI_CLAUDE_CLI_COMMAND"); !configured && !pathHasClaude(path) {
		binary, binaryErr := os.Executable()
		home, homeErr := os.UserHomeDir()
		if binaryErr == nil && homeErr == nil {
			if command := appClaudeCommand(binary, home); command != "" {
				cmd.Env = append(cmd.Env, "PI_CLAUDE_CLI_COMMAND="+command)
			}
		}
	}
	if release != "" && os.Getenv("PI_DICTATION_DIR") == "" && os.Getenv("PI_WORKSPACE_SERVER") == "" {
		// Keep the old override for older backends; new backends recognize the
		// marker and can fall back to legacy workers in the data directory.
		cmd.Env = append(cmd.Env, "PI_DICTATION_DIR="+filepath.Dir(release), "PI_DICTATION_DEFAULT_DIR=1")
	}
	if release != "" && os.Getenv("PI_SPEECH_DIR") == "" && os.Getenv("PI_WORKSPACE_SERVER") == "" {
		cmd.Env = append(cmd.Env, "PI_SPEECH_DIR="+filepath.Dir(release))
	}
	// The managed backend can live outside the bundle after redeployment.
	// Pass the app's ripgrep path explicitly instead of resolving next to it.
	if release != "" && os.Getenv("PI_WORKSPACE_SERVER") == "" {
		if _, configured := os.LookupEnv("METER_RG_PATH"); !configured {
			if rg := bundledRG(release); rg != "" {
				cmd.Env = append(cmd.Env, "METER_RG_PATH="+rg)
			}
		}
	}
	cmd.Stdout, cmd.Stderr = logfile, logfile
	// A new session detaches the backend from this client's terminal and
	// process group: it is shared by every client and must outlive this one.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	child := &backendChild{process: cmd.Process, done: make(chan struct{}), logPath: logfile.Name(), logStart: logStart}
	// Reap the child in the background and publish its exit on done. This
	// lets the startup wait notice a crash at once, and keeps a backend that
	// exits while a long-lived client runs from lingering as a zombie. If this
	// client exits first, the backend keeps running and is reparented.
	go func() {
		child.err = cmd.Wait()
		close(child.done)
	}()
	return child, nil
}

func pathHasClaude(path string) bool {
	for dir := range strings.SplitSeq(path, string(os.PathListSeparator)) {
		if isExecutable(filepath.Join(dir, "claude")) {
			return true
		}
	}
	return false
}

func showLogs(data string) error {
	file, err := os.Open(filepath.Join(data, "server.log"))
	if err != nil {
		return err
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil {
		return err
	}
	if _, err := file.Seek(max(0, stat.Size()-64*1024), io.SeekStart); err != nil {
		return err
	}
	_, err = io.Copy(os.Stdout, file)
	return err
}
