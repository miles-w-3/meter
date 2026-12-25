package main

import (
	"bytes"
	tea "charm.land/bubbletea/v2"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"time"
)

func attach(endpoint string, r request) (context.CancelFunc, error) {
	token, err := base64.RawURLEncoding.DecodeString(r.Token)
	if err != nil || len(token) != 16 {
		return nil, errors.New("invalid stream token")
	}
	conn, err := net.DialTimeout("unix", endpoint, time.Second)
	if err != nil {
		return nil, err
	}
	if _, err = conn.Write(append([]byte{1}, token...)); err != nil {
		conn.Close()
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	in, w := io.Pipe()
	sizes := make(chan tea.WindowSizeMsg, 1)
	context.AfterFunc(ctx, func() { conn.Close(); in.Close(); w.Close() })
	go func() { defer cancel(); readFrames(ctx, conn, w, sizes) }()
	go func() {
		defer cancel()
		if err := runPaneWithEnv(ctx, in, rexOutput{conn}, r.Size.Columns, r.Size.Rows, sizes, r.Env); err != nil && ctx.Err() == nil {
			fmt.Fprintln(os.Stderr, err)
		}
	}()
	return cancel, nil
}
func readFrames(ctx context.Context, c io.Reader, w io.Writer, sizes chan<- tea.WindowSizeMsg) {
	var h [5]byte
	for {
		if _, err := io.ReadFull(c, h[:]); err != nil {
			return
		}
		n := binary.BigEndian.Uint32(h[1:])
		if n > 4<<20 {
			return
		}
		b := make([]byte, n)
		if _, err := io.ReadFull(c, b); err != nil {
			return
		}
		switch h[0] {
		case 1:
			if _, err := w.Write(b); err != nil {
				return
			}
		case 2:
			if n == 16 {
				select {
				case sizes <- tea.WindowSizeMsg{Width: int(binary.BigEndian.Uint32(b)), Height: int(binary.BigEndian.Uint32(b[4:]))}:
				case <-ctx.Done():
					return
				}
			}
		}
	}
}

// Bubble Tea assumes non-TTY streams translate LF to CRLF. Rex uses a raw socket.
type rexOutput struct{ io.Writer }

func (w rexOutput) Write(p []byte) (int, error) {
	if !bytes.Contains(p, []byte{'\n'}) {
		return w.Writer.Write(p)
	}
	b := bytes.ReplaceAll(p, []byte("\n"), []byte("\r\n"))
	_, err := w.Writer.Write(b)
	if err != nil {
		return 0, err
	}
	return len(p), nil
}
