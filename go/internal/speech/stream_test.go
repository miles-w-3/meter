package speech

import (
	"reflect"
	"strings"
	"testing"
)

func TestStreamingBoundaries(t *testing.T) {
	var s Stream
	for _, tc := range []struct{ src, want string }{
		{"Try v1.", ""},
		{"Try v1.2. ", "Try v1.2."},
		{"Try v1.2. Check Dr. Lee", ""},
		{"Try v1.2. Check Dr. Lee! Next", "Check Dr. Lee!"},
		{"Try v1.2. Check Dr. Lee! Next", ""},
		{"Try v1.2. Check Dr. Lee! Last", ""},
	} {
		if got := strings.Join(s.Update(tc.src, Adaptive), " "); got != tc.want {
			t.Errorf("%q got %q want %q", tc.src, got, tc.want)
		}
	}
	if got := s.Finish("Try v1.2. Check Dr. Lee! Last words", Adaptive); !reflect.DeepEqual(got, []string{"Last words"}) {
		t.Fatal(got)
	}
}
func TestStreamingFragmentedMarkdown(t *testing.T) {
	for _, src := range []string{
		"First sentence. More words here.\n\n```go\nsecret()\n\nnever speak. More.\n```\n\nNext sentence. End",
		"See [the docs. More](https://example.com).\n\nThen read on.",
		"Before.\n\n| Name | Number |\n|---|---|\n| Red | 3 |\n| Blue | 4 |\n\nAfter.",
		"Name | Number\n---|---\nRed | 3\nBlue | 4\n\nAfter.",
		"This is **bold**. And here is `fmt.Print`.",
		"Intro.\n\n~~~\nignore.\n~~~\nTail",
	} {
		for _, mode := range []TableMode{Adaptive, Skip, Read, Announce} {
			for step := 1; step <= len(src); step++ {
				var s Stream
				var got []string
				for n := step; n <= len(src); n += step {
					got = append(got, s.Update(src[:n], mode)...)
				}
				got = append(got, s.Finish(src, mode)...)
				if strings.Join(got, " ") != strings.Join(WithTables(src, mode), " ") {
					t.Errorf("step %d mode %d input %q got %q want %q", step, mode, src, got, WithTables(src, mode))
					break
				}
			}
		}
	}
}

func TestSpeechInlineAndDelayedTable(t *testing.T) {
	var s Stream
	src := "Open `main.go` and [read this. First](https://example.org). "
	if got := strings.Join(s.Update(src, Adaptive), " "); got != "Open main.go and read this. First." {
		t.Fatal(got)
	}
	src += "\n\n| A | B |\n|---|---|\n| Cat | Dog |\n"
	if got := s.Update(src, Adaptive); len(got) != 0 {
		t.Fatal("open table", got)
	}
	if got := strings.Join(s.Update(src+"\n", Adaptive), " "); got != "Cat, Dog." {
		t.Fatal(got)
	}
}

func TestSpeechRevisedPrefix(t *testing.T) {
	var s Stream
	s.Update("Count three. Next", Adaptive)
	if got := s.Update("Count four. Next. ", Adaptive); len(got) != 0 {
		t.Fatal(got)
	}
	if got := strings.Join(s.Finish("Count four. Next.", Adaptive), " "); got != "Next." {
		t.Fatal(got)
	}
}
