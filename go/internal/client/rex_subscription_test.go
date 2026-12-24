package client

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestSubscribeConcurrentCancellationIsolation(t *testing.T) {
	const generation = "d6f2c699-f2dc-4884-86af-ccc78f16a35d"
	snapshot := frameJSON(t, "snapshot", 0, generation, 0, 0, "initial")
	update := frameJSON(t, "update", 1, generation, 0, 1, "later")
	sendUpdate := make(chan struct{})
	release := make(chan struct{})
	upgrader := websocket.Upgrader{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/conversations/2/stream" || r.Header.Get("X-Meter-Partial-Deltas") != "1" {
			http.Error(w, "unexpected request", http.StatusBadRequest)
			return
		}
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		if ws.WriteMessage(websocket.TextMessage, snapshot) != nil {
			return
		}
		select {
		case <-sendUpdate:
			if ws.WriteMessage(websocket.TextMessage, update) != nil {
				return
			}
		case <-release:
			return
		}
		<-release
	}))
	defer server.Close()
	defer close(release)
	c := &Client{dialer: websocket.Dialer{NetDialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
	}}}
	ctx1, cancel1 := context.WithCancel(context.Background())
	defer cancel1()
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	first, second := c.Subscribe(ctx1, "2"), c.Subscribe(ctx2, "2")
	receive := func(ch <-chan Event, want []string, reset bool) {
		t.Helper()
		select {
		case event, ok := <-ch:
			if !ok || event.Err != nil || event.Reset != reset || !slices.Equal(entryIDs(event.View), want) {
				t.Fatalf("got event %+v (open=%v), want entries %v reset=%v", event, ok, want, reset)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for subscription event")
		}
	}
	receive(first, []string{"initial"}, true)
	receive(second, []string{"initial"}, true)
	cancel1()
	select {
	case event, ok := <-first:
		if ok {
			t.Fatalf("canceled subscription delivered event: %+v", event)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("canceled subscription did not close")
	}
	close(sendUpdate)
	receive(second, []string{"initial", "later"}, false)
	cancel2()
	select {
	case event, ok := <-second:
		if ok {
			t.Fatalf("canceled subscription delivered event: %+v", event)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("second subscription did not close")
	}
}
