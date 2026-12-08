package client

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"pi-workspace.local/workspace/internal/protocol"
	"pi-workspace.local/workspace/internal/speech"
)

// Run by scripts/tts-go-e2e.mjs against a disposable fixture daemon.
func TestSpeechGoClientDaemonE2E(t *testing.T) {
	data := os.Getenv("METER_TTS_E2E_HOME")
	if data == "" {
		t.Skip("run scripts/tts-go-e2e.mjs")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	c, err := New(data, "tcp")
	if err != nil {
		t.Fatal(err)
	}
	status, err := c.SpeechStatus(ctx)
	if err != nil || status.Enabled || status.Status != "ready" {
		t.Fatalf("initial status: %+v %v", status, err)
	}
	if _, err = c.SetSpeechEnabled(ctx, true); err != nil {
		t.Fatal(err)
	}
	conversation, err := c.Create(ctx, data)
	if err != nil {
		t.Fatal(err)
	}
	events := c.Subscribe(ctx, conversation.Id)
	select {
	case event := <-events:
		if event.View == nil {
			t.Fatalf("missing initial snapshot: %v", event.Err)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	_, err = c.Submit(ctx, conversation.Id, protocol.SubmitInput{RequestId: "go-tts-e2e", Mode: protocol.SubmitInputMode("prompt"), Content: "fixture speech test"})
	if err != nil {
		t.Fatal(err)
	}
	var response string
	for response == "" {
		select {
		case event := <-events:
			if event.View != nil {
				for _, entry := range event.View.Entries {
					if entry.Kind == "pi.assistant" && entry.Text != "" {
						response = entry.Text
						break
					}
				}
			}
		case <-ctx.Done():
			t.Fatal("waiting for assistant fixture: ", ctx.Err())
		}
	}
	if !strings.Contains(response, "Fixture completed") {
		t.Fatalf("unexpected fixture: %q", response)
	}
	paragraphs := speech.Paragraphs(response)
	if len(paragraphs) == 0 {
		t.Fatal("no spoken paragraph")
	}
	start := func(minBytes int64) (context.CancelFunc, <-chan error, <-chan struct{}, *atomic.Int64, <-chan struct{}) {
		tctx, tCancel := context.WithCancel(ctx)
		text := make(chan string, 1)
		text <- paragraphs[0]
		done := make(chan error, 1)
		first := make(chan struct{})
		replaced := make(chan struct{})
		var audioBytes atomic.Int64
		var firstOnce, replaceOnce sync.Once
		go func() {
			done <- c.Speak(tctx, text, func(b []byte) error {
				if audioBytes.Add(int64(len(b))) >= minBytes {
					firstOnce.Do(func() { close(first) })
				}
				return nil
			}, func() { replaceOnce.Do(func() { close(replaced) }); tCancel() })
		}()
		return tCancel, done, first, &audioBytes, replaced
	}
	cancel1, done1, first1, bytes1, replaced := start(1)
	defer cancel1()
	select {
	case <-first1:
	case err := <-done1:
		t.Fatal("first session: ", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	minSecond := int64(4)
	if os.Getenv("METER_TTS_REAL_DIR") != "" {
		minSecond = 48_000
	}
	cancel2, done2, first2, bytes2, _ := start(minSecond)
	defer cancel2()
	select {
	case <-replaced:
	case err := <-done1:
		t.Fatal("missing takeover notification: ", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	select {
	case <-first2:
	case err := <-done2:
		t.Fatal("second session: ", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if bytes1.Load() == 0 || bytes2.Load() == 0 {
		t.Fatal("missing audio from Go client")
	}
	if _, err := c.SetSpeechEnabled(ctx, false); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done2:
	case <-ctx.Done():
		t.Fatal("second session survived disable")
	}
	select {
	case err := <-done1:
		if err != nil && !errors.Is(err, context.Canceled) {
			t.Logf("takeover closed first client: %v", err)
		}
	case <-ctx.Done():
		t.Fatal("first session survived takeover")
	}
	fmt.Printf("Go client received fixture response and PCM from two sessions; takeover and disable passed (%d, %d bytes)\n", bytes1.Load(), bytes2.Load())
}
