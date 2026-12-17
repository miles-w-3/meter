package speech

import (
	"strings"

	"github.com/egoist/mygo/ui/markdown/parser"
)

// Stream tracks raw Markdown already queued for one assistant entry. Keep the
// source offset independent of link cleanup, table narration and audio timing.
type Stream struct {
	doc  *parser.Document
	sent string
}

// Update receives the reconstructed text, never a token delta. Leave the last
// incomplete block in the parser so edits to it cost no audio or queue entries.
func (s *Stream) Update(src string, mode TableMode) []string {
	if src == "" || !strings.HasPrefix(src, s.sent) {
		return nil
	}
	if s.doc == nil {
		s.doc = parser.Parse("")
	}
	s.doc.Set(src)
	if s.doc.Len() < 2 {
		return nil
	}
	index := s.doc.Len() - 1
	for s.doc.Block(index).Parent > 0 {
		index = s.doc.Block(index).Parent
	}
	last := s.doc.Block(index)
	// A row consisting of just its first pipe is temporarily a new paragraph.
	// Do not close the preceding table until the new line is unambiguous.
	if index > 1 && !strings.Contains(src[last.Start:], "\n") {
		prev := index - 1
		for s.doc.Block(prev).Parent > 0 {
			prev = s.doc.Block(prev).Parent
		}
		b := s.doc.Block(prev)
		if b.Kind == parser.Table && !strings.Contains(src[b.End:last.Start], "\n\n") {
			return nil
		}
	}
	end := last.Start
	// A blank line terminates prose and tables, but can be inside fenced code.
	switch last.Kind {
	case parser.Paragraph, parser.Heading, parser.Table:
		if strings.HasSuffix(src, "\n\n") || strings.HasSuffix(src, "\r\n\r\n") {
			end = len(src)
		}
	}
	if last.Kind == parser.Paragraph && end < len(src) {
		start := max(end, len(s.sent))
		end = start + sentenceEnd(src[start:])
	}
	if end <= len(s.sent) {
		return nil
	}
	out := WithTables(src[len(s.sent):end], mode)
	s.sent = src[:end]
	return out
}

// Wait for whitespace after punctuation. A pipe may start a table and link
// labels, destinations and inline code may contain sentence punctuation.
func sentenceEnd(text string) int {
	end, word := 0, 0
	for i := 0; i < len(text); i++ {
		switch text[i] {
		case '|':
			return end
		case '`':
			// Only resume in the same block for simple, closed inline spans.
			if strings.HasPrefix(text[i:], "``") {
				return end
			}
			close := strings.IndexByte(text[i+1:], '`')
			if close < 0 {
				return end
			}
			i += close + 1
		case '[':
			link := speechLink.FindStringIndex(text[i:])
			if link == nil || link[0] != 0 {
				return end
			}
			i += link[1] - 1
		case ' ', '\n', '\r', '\t':
			if i == word {
				word = i + 1
				continue
			}
			token := strings.TrimRight(text[word:i], "\"')*”")
			word = i + 1
			if strings.HasSuffix(token, ".") {
				switch strings.ToLower(token) {
				case "e.g.", "i.e.", "mr.", "mrs.", "ms.", "dr.", "vs.", "etc.":
					continue
				}
				if len(token) == 2 && token[0] >= 'A' && token[0] <= 'Z' {
					continue
				}
			}
			if strings.HasSuffix(token, ".") || strings.HasSuffix(token, "!") || strings.HasSuffix(token, "?") || i-end >= 200 {
				end = i + 1
			}
		}
	}
	return end
}

func (s *Stream) Finish(src string, mode TableMode) []string {
	sent := s.sent
	*s = Stream{}
	if strings.HasPrefix(src, sent) {
		return WithTables(src[len(sent):], mode)
	}
	// A provider rewrote a queued sentence. Resume after the edited sentence
	// when its boundary is still identifiable. Never replay the whole prefix.
	n := 0
	for n < len(src) && n < len(sent) && src[n] == sent[n] {
		n++
	}
	if n == 0 {
		return WithTables(src, mode)
	}
	if i := strings.IndexAny(src[n:], ".!?\n"); i >= 0 {
		return WithTables(src[n+i+1:], mode)
	}
	return nil
}
