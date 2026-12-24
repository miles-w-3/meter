// rex-view emits read-only, bounded conversation snapshots as JSON lines.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"unicode"

	"pi-workspace.local/workspace/internal/client"
	"pi-workspace.local/workspace/internal/protocol"
)

const (
	maxLines   = 6
	maxSnippet = 200 // Unicode code points, including an ellipsis when truncated.
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "rex-view:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) != 1 || strings.TrimSpace(args[0]) == "" {
		return errors.New("usage: rex-view CONVERSATION_ID")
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
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	encoder := json.NewEncoder(os.Stdout)
	for event := range api.Subscribe(ctx, args[0]) {
		if event.Err != nil {
			if event.Fatal {
				return event.Err
			}
			fmt.Fprintln(os.Stderr, "rex-view: stream:", event.Err)
			continue
		}
		if event.View != nil {
			if err := encoder.Encode(struct {
				Lines []string `json:"lines"`
			}{Lines: lines(event.View)}); err != nil {
				return err
			}
		}
	}
	return nil
}

// lines uses the current server window rather than accumulating transcript history.
func lines(view *protocol.ConversationView) []string {
	result := make([]string, 0, maxLines)
	add := func(role, text string) {
		text = sanitize(text)
		if text == "" {
			return
		}
		if len(result) == maxLines {
			copy(result, result[1:])
			result = result[:maxLines-1]
		}
		result = append(result, role+": "+text)
	}
	for _, entry := range view.Entries {
		role := ""
		switch entry.Kind {
		case "pi.user", "user":
			role = "user"
		case "pi.assistant", "assistant":
			role = "assistant"
		default:
			continue
		}
		if entry.ToolName != nil {
			continue
		}
		if entry.Blocks != nil {
			add(role, textBlocks(*entry.Blocks))
		} else {
			add(role, entry.Text)
		}
	}
	if view.PartialBlocks != nil {
		add("assistant", textBlocks(*view.PartialBlocks))
	} else if view.Partial != nil {
		add("assistant", *view.Partial)
	}
	return result
}

func textBlocks(blocks []protocol.TranscriptBlock) string {
	var b strings.Builder
	for _, block := range blocks {
		if block.Type == "text" {
			b.WriteString(block.Text)
		}
	}
	return b.String()
}

// Remove terminal escape sequences, control and formatting characters; collapse
// whitespace so every snippet is safe to render as a single line.
func sanitize(s string) string {
	var b strings.Builder
	count := 0
	space := false
	state := byte(0) // 0 text, 1 escape, 2 CSI, 3 OSC, 4 OSC escape
	truncated := false
	for _, r := range s {
		switch state {
		case 1:
			switch r {
			case '[':
				state = 2
			case ']':
				state = 3
			default:
				state = 0
			}
			continue
		case 2:
			if r >= 0x40 && r <= 0x7e {
				state = 0
			}
			continue
		case 3:
			if r == '\a' {
				state = 0
			} else if r == '\x1b' {
				state = 4
			}
			continue
		case 4:
			if r == '\\' {
				state = 0
			} else {
				state = 3
			}
			continue
		}
		if r == '\x1b' {
			state = 1
			continue
		}
		if unicode.IsSpace(r) {
			if count > 0 {
				space = true
			}
			continue
		}
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			continue
		}
		if space {
			if count >= maxSnippet {
				truncated = true
				break
			}
			b.WriteByte(' ')
			count++
			space = false
		}
		if count >= maxSnippet {
			truncated = true
			break
		}
		b.WriteRune(r)
		count++
	}
	out := strings.TrimSpace(b.String())
	if truncated {
		runes := []rune(out)
		if len(runes) >= maxSnippet {
			runes = runes[:maxSnippet-1]
		}
		out = strings.TrimSpace(string(runes)) + "…"
	}
	return out
}
