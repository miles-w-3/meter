package gui

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"testing"
	"time"
)

func TestScreenWatchDefaults(t *testing.T) {
	var watch screenWatchState
	watch.defaults()
	if watch.interval != time.Minute || watch.duration != 10*time.Minute || watch.idleLimit != 3 || watch.maxEdge != 1600 {
		t.Fatalf("unexpected defaults: %+v", watch)
	}
}

func TestFittedSize(t *testing.T) {
	width, height := fittedSize(3200, 1800, 1600)
	if width != 1600 || height != 900 {
		t.Fatalf("got %dx%d", width, height)
	}
	width, height = fittedSize(800, 600, 1600)
	if width != 800 || height != 600 {
		t.Fatalf("small image changed to %dx%d", width, height)
	}
}

func TestPrepareScreenWatchPNGResizes(t *testing.T) {
	source := image.NewRGBA(image.Rect(0, 0, 2000, 1000))
	for y := 0; y < 1000; y++ {
		for x := 0; x < 2000; x++ {
			source.SetRGBA(x, y, color.RGBA{R: byte(x), G: byte(y), B: byte(x + y), A: 255})
		}
	}
	var raw bytes.Buffer
	if err := png.Encode(&raw, source); err != nil {
		t.Fatal(err)
	}
	prepared, signature, err := prepareScreenWatchPNG(raw.Bytes(), 1280, 2*1024*1024)
	if err != nil {
		t.Fatal(err)
	}
	config, err := png.DecodeConfig(bytes.NewReader(prepared))
	if err != nil {
		t.Fatal(err)
	}
	if config.Width != 1280 || config.Height != 640 {
		t.Fatalf("prepared size is %dx%d", config.Width, config.Height)
	}
	if len(signature) != 64*34 {
		t.Fatalf("signature has %d samples", len(signature))
	}
}

func TestPrepareSmallScreenWatchPNG(t *testing.T) {
	source := image.NewRGBA(image.Rect(0, 0, 320, 200))
	fill(source, color.RGBA{R: 30, G: 60, B: 90, A: 255})
	var raw bytes.Buffer
	if err := png.Encode(&raw, source); err != nil {
		t.Fatal(err)
	}
	prepared, _, err := prepareScreenWatchPNG(raw.Bytes(), 1600, 2*1024*1024)
	if err != nil {
		t.Fatal(err)
	}
	config, err := png.DecodeConfig(bytes.NewReader(prepared))
	if err != nil {
		t.Fatal(err)
	}
	if config.Width != 320 || config.Height != 200 {
		t.Fatalf("small image changed to %dx%d", config.Width, config.Height)
	}
}

func TestScreenSignatureIgnoresTopStrip(t *testing.T) {
	before := image.NewRGBA(image.Rect(0, 0, 640, 360))
	after := image.NewRGBA(image.Rect(0, 0, 640, 360))
	fill(before, color.RGBA{R: 40, G: 40, B: 40, A: 255})
	fill(after, color.RGBA{R: 40, G: 40, B: 40, A: 255})
	for y := 0; y < 18; y++ {
		for x := 0; x < 640; x++ {
			after.SetRGBA(x, y, color.RGBA{R: 240, G: 240, B: 240, A: 255})
		}
	}
	if screenSignaturesChanged(screenSignature(before), screenSignature(after)) {
		t.Fatal("menu-bar-only change should be ignored")
	}
	for y := 100; y < 180; y++ {
		for x := 100; x < 300; x++ {
			after.SetRGBA(x, y, color.RGBA{R: 240, G: 240, B: 240, A: 255})
		}
	}
	if !screenSignaturesChanged(screenSignature(before), screenSignature(after)) {
		t.Fatal("content change was not detected")
	}
}

func fill(target *image.RGBA, value color.RGBA) {
	for y := target.Bounds().Min.Y; y < target.Bounds().Max.Y; y++ {
		for x := target.Bounds().Min.X; x < target.Bounds().Max.X; x++ {
			target.SetRGBA(x, y, value)
		}
	}
}
