package main

import (
	"bytes"
	tea "charm.land/bubbletea/v2"
	"context"
	"encoding/json"
	"io"
	"reflect"
	"strings"
	"testing"
)

func TestServe(t *testing.T) {
	input := strings.Join([]string{
		`{"type":"hello","api_revision":69}`,
		`{"type":"block.create","id":1,"block_id":"b"}`,
		`{"type":"block.call","id":2,"block_id":"b","method":"get_status"}`,
		`{"type":"block.snapshot","id":3,"block_id":"b"}`,
		`{"type":"block.close","id":4,"block_id":"b"}`,
		`{"type":"block.call","id":5,"block_id":"b","method":"get_status"}`,
		`{"type":"ping","id":6}`,
		`{"type":"shutdown"}`,
	}, "\n")
	var out bytes.Buffer
	if err := serve(strings.NewReader(input), &out); err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(&out)
	var replies []map[string]any
	for decoder.More() {
		var v map[string]any
		if err := decoder.Decode(&v); err != nil {
			t.Fatal(err)
		}
		replies = append(replies, v)
	}
	if len(replies) != 8 {
		t.Fatalf("got %d messages: %v", len(replies), replies)
	}
	if replies[0]["type"] != "welcome" || replies[0]["api_revision"] != float64(69) {
		t.Fatalf("bad welcome: %v", replies[0])
	}
	if replies[1]["id"] != float64(1) || replies[1]["result"] == nil {
		t.Fatalf("bad create: %v", replies[1])
	}
	status, ok := replies[2]["result"].(map[string]any)
	if !ok || status["status"] != "waiting" || status["block_id"] != "b" {
		t.Fatalf("bad status: %v", replies[2])
	}
	if replies[5]["error"] == nil || replies[7]["type"] != "bye" {
		t.Fatalf("bad close/shutdown: %v", replies)
	}
}

func TestServeRejectsWrongRevision(t *testing.T) {
	var out bytes.Buffer
	if err := serve(strings.NewReader(`{"type":"hello","api_revision":68}`), &out); err == nil || out.Len() != 0 {
		t.Fatalf("expected rejection without welcome, err=%v output=%q", err, out.String())
	}
}

func TestForwardSizes(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sizes := make(chan tea.WindowSizeMsg, 3)
	sizes <- tea.WindowSizeMsg{Width: 0, Height: 10}
	sizes <- tea.WindowSizeMsg{Width: 100, Height: 30}
	sizes <- tea.WindowSizeMsg{Width: 120, Height: 40}
	close(sizes)
	var got []tea.WindowSizeMsg
	forwardSizes(ctx, sizes, func(msg tea.Msg) { got = append(got, msg.(tea.WindowSizeMsg)) })
	if !reflect.DeepEqual(got, []tea.WindowSizeMsg{{Width: 100, Height: 30}, {Width: 120, Height: 40}}) {
		t.Fatalf("sizes: %v", got)
	}
}

func TestRunPaneSizedRejectsInvalidSize(t *testing.T) {
	if err := runPaneSized(context.Background(), strings.NewReader(""), io.Discard, 0, 24, nil); err == nil {
		t.Fatal("expected invalid size error")
	}
}
