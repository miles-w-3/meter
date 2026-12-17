package client

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/gorilla/websocket"
	"pi-workspace.local/workspace/internal/protocol"
)

type SpeechStatus = protocol.SpeechStatus

func (c *Client) SpeechStatus(ctx context.Context) (SpeechStatus, error) {
	res, err := c.api.GetSpeechStatusWithResponse(ctx)
	if err != nil {
		return SpeechStatus{}, err
	}
	if body := res.GetJSON200(); body != nil {
		return *body, nil
	}
	return SpeechStatus{}, responseError(res.StatusCode(), res.GetBody())
}

func (c *Client) SetSpeechEnabled(ctx context.Context, enabled bool) (SpeechStatus, error) {
	res, err := c.api.SetSpeechSettingsWithResponse(ctx, protocol.SpeechSetting{Enabled: &enabled})
	if err != nil {
		return SpeechStatus{}, err
	}
	if body := res.GetJSON200(); body != nil {
		return *body, nil
	}
	return SpeechStatus{}, responseError(res.StatusCode(), res.GetBody())
}

func (c *Client) SetSpeechTableMode(ctx context.Context, mode protocol.SpeechSettingTableMode) (SpeechStatus, error) {
	res, err := c.api.SetSpeechSettingsWithResponse(ctx, protocol.SpeechSetting{TableMode: &mode})
	if err != nil {
		return SpeechStatus{}, err
	}
	if body := res.GetJSON200(); body != nil {
		return *body, nil
	}
	return SpeechStatus{}, responseError(res.StatusCode(), res.GetBody())
}

func (c *Client) SetSpeechStreaming(ctx context.Context, enabled bool) (SpeechStatus, error) {
	res, err := c.api.SetSpeechSettingsWithResponse(ctx, protocol.SpeechSetting{ReadWhileGenerating: &enabled})
	if err != nil {
		return SpeechStatus{}, err
	}
	if body := res.GetJSON200(); body != nil {
		return *body, nil
	}
	return SpeechStatus{}, responseError(res.StatusCode(), res.GetBody())
}

func (c *Client) SetSpeechSpeed(ctx context.Context, speed protocol.SpeechSettingSpeed) (SpeechStatus, error) {
	res, err := c.api.SetSpeechSettingsWithResponse(ctx, protocol.SpeechSetting{Speed: &speed})
	if err != nil {
		return SpeechStatus{}, err
	}
	if body := res.GetJSON200(); body != nil {
		return *body, nil
	}
	return SpeechStatus{}, responseError(res.StatusCode(), res.GetBody())
}

func (c *Client) InstallSpeech(ctx context.Context) error {
	res, err := c.downloadAPI.InstallSpeechWithResponse(ctx)
	if err != nil {
		return err
	}
	if res.GetJSON200() == nil {
		return responseError(res.StatusCode(), res.GetBody())
	}
	return nil
}

type speechEvent struct {
	Type    string `json:"type"`
	Message string `json:"message"`
	data    []byte
}

// Speak holds one daemon session and consumes complete paragraphs in order.
func (c *Client) Speak(ctx context.Context, text <-chan string, audio func([]byte) error, revoked func()) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	ws, err := c.dialStream(ctx, "/v1/tts")
	if err != nil {
		return err
	}
	defer ws.Close()
	stop := context.AfterFunc(ctx, func() { _ = ws.Close() })
	defer stop()
	ws.SetReadLimit(128 * 1024)
	_ = ws.SetReadDeadline(time.Now().Add(35 * time.Second))
	var ready speechEvent
	if err := ws.ReadJSON(&ready); err != nil {
		return err
	}
	if ready.Type == "error" {
		return errors.New(ready.Message)
	}
	if ready.Type != "ready" {
		return errors.New("speech session did not become ready")
	}
	_ = ws.SetReadDeadline(time.Time{})
	events := make(chan speechEvent, 8)
	go func() {
		defer close(events)
		for {
			kind, data, err := ws.ReadMessage()
			if err != nil {
				select {
				case events <- speechEvent{Type: "closed", Message: err.Error()}:
				case <-ctx.Done():
				}
				return
			}
			event := speechEvent{data: data}
			if kind == websocket.BinaryMessage {
				event.Type = "audio"
			} else if json.Unmarshal(data, &event) != nil {
				event.Type = "invalid"
			}
			if event.Type == "replaced" && revoked != nil {
				revoked()
			}
			select {
			case events <- event:
			case <-ctx.Done():
				return
			}
		}
	}()
	var pending <-chan string = text
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case item, ok := <-pending:
			if !ok {
				return nil
			}
			if err := ws.WriteJSON(map[string]string{"text": item}); err != nil {
				return err
			}
			pending = nil
		case event, ok := <-events:
			if !ok {
				return errors.New("speech connection closed")
			}
			switch event.Type {
			case "audio":
				if err := audio(event.data); err != nil {
					return err
				}
			case "finished":
				pending = text
			case "replaced":
				return errors.New("speech was activated in another pane")
			case "error", "closed":
				return errors.New(event.Message)
			default:
				return fmt.Errorf("unexpected speech event %q", event.Type)
			}
		}
	}
}
