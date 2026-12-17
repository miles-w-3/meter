package speech

import (
	"fmt"
	"strings"

	"github.com/egoist/mygo/ui/markdown/parser"
)

type TableMode int

const (
	Adaptive TableMode = iota
	Read
	Announce
	Skip
)

func WithTables(src string, mode TableMode) []string {
	if !strings.Contains(src, "|") {
		return Paragraphs(src)
	}
	doc := parser.Parse(src)
	var parts []string
	start := 0
	for i := 0; i < doc.Len(); i++ {
		b := doc.Block(i)
		if b.Kind != parser.Table {
			continue
		}
		parts = append(parts, Paragraphs(src[start:b.Start])...)
		start = b.End
		// The last cell ends before optional padding and the closing pipe.
		for start < len(src) && (src[start] == ' ' || src[start] == '\t' || src[start] == '|') {
			start++
		}
		if mode == Skip {
			continue
		}
		var rows [][]string
		for r := range doc.Children(i) {
			var row []string
			for c := range doc.Children(r) {
				cell := doc.Block(c)
				raw := strings.ReplaceAll(src[cell.Start:cell.End], `\|`, "|")
				row = append(row, strings.TrimSpace(raw))
			}
			rows = append(rows, row)
		}
		if len(rows) < 1 || len(rows[0]) == 0 {
			continue
		}
		headers := rows[0]
		n := len(rows) - 1
		if mode == Announce || (mode == Adaptive && (n > 4 || len(headers) > 3 || b.End-b.Start > 400 || strings.Contains(src[b.Start:b.End], "`"))) {
			label := "rows"
			if n == 1 {
				label = "row"
			}
			parts = append(parts, Paragraphs(fmt.Sprintf("Table with %d %s and %d columns.", n, label, len(headers)))...)
			continue
		}
		for _, row := range rows[1:] {
			var fields []string
			for j, value := range row {
				if value == "" {
					continue
				}
				if j > 0 && len(headers) > 2 && j < len(headers) && headers[j] != "" {
					value = headers[j] + " " + value
				}
				fields = append(fields, value)
			}
			if len(fields) > 0 {
				parts = append(parts, Paragraphs(strings.TrimRight(strings.Join(fields, ", "), ".!?")+".")...)
			}
		}
	}
	return append(parts, Paragraphs(src[start:])...)
}
