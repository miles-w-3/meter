package speech

import (
	"regexp"
	"strings"
)

var speechLink = regexp.MustCompile(`!?\[([^\]]*)\]\([^)]*\)`)

func Paragraphs(text string) []string {
	var out, paragraph []string
	fence := ""
	flush := func() {
		if len(paragraph) == 0 {
			return
		}
		s := strings.Join(paragraph, " ")
		s = speechLink.ReplaceAllString(s, "$1")
		s = strings.TrimLeft(s, "# ")
		s = strings.NewReplacer("**", "", "__", "", "`", "").Replace(s)
		if s = strings.TrimSpace(s); s != "" {
			out = append(out, chunks(s)...)
		}
		paragraph = nil
	}
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		marker := ""
		if strings.HasPrefix(trimmed, "```") {
			marker = "```"
		} else if strings.HasPrefix(trimmed, "~~~") {
			marker = "~~~"
		}
		if fence != "" {
			if marker == fence && strings.TrimSpace(strings.TrimPrefix(trimmed, marker)) == "" {
				fence = ""
			}
			continue
		}
		if marker != "" {
			flush()
			fence = marker
			continue
		}
		if trimmed == "" {
			flush()
		} else {
			paragraph = append(paragraph, trimmed)
		}
	}
	flush()
	return out
}

// Pocket TTS is a one-shot model with a finite output length. Feeding it
// entire long paragraphs can truncate or degrade the generated speech. Prefer
// sentence boundaries, falling back to word boundaries for long sentences.
func chunks(text string) []string {
	const limit = 200 // UTF-8 bytes, comfortably below the worker's text limit
	var result []string
	for len(text) > limit {
		cut, sentence := 0, 0
		for i, r := range text {
			if i > limit {
				break
			}
			if r == ' ' || r == '\t' {
				cut = i
				if i > 0 && strings.ContainsRune(".!?", rune(text[i-1])) {
					sentence = i
				}
			}
		}
		if sentence > 0 {
			cut = sentence
		}
		if cut == 0 {
			// A single long word: split on a UTF-8 rune boundary.
			for i := range text {
				if i > limit {
					break
				}
				cut = i
			}
		}
		result = append(result, strings.TrimSpace(text[:cut]))
		text = strings.TrimSpace(text[cut:])
	}
	if text != "" {
		result = append(result, text)
	}
	return result
}
