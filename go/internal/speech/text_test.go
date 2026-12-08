package speech

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestChunksBoundedAndPreserveText(t *testing.T) {
	for _, text := range []string{
		strings.Repeat("A short sentence. ", 80),
		strings.Repeat("extraordinary ", 100),
		strings.Repeat("é", 300),
	} {
		parts := chunks(strings.TrimSpace(text))
		for _, part := range parts {
			if len(part) > 200 || !utf8.ValidString(part) || part == "" {
				t.Fatalf("invalid chunk %q", part)
			}
		}
		if strings.ReplaceAll(strings.Join(parts, ""), " ", "") != strings.ReplaceAll(strings.TrimSpace(text), " ", "") {
			t.Fatal("text lost across chunks")
		}
	}
}
