package speech

import (
	"strings"
	"testing"
)

func TestTableModes(t *testing.T) {
	table := "Train | Platform | Status\n---|---|---\nLocal | 3 | On time"
	for _, tc := range []struct {
		mode      TableMode
		src, want string
	}{
		{Skip, "Before\n\n| A | B |\n|---|---|\n| X | Y |\n\nAfter", "Before After"},
		{Adaptive, table, "Local, Platform 3, Status On time."},
		{Read, table, "Local, Platform 3, Status On time."},
		{Announce, table, "Table with 1 row and 3 columns."},
		{Skip, "Before\n\n" + table + "\n\nAfter", "Before After"},
		{Adaptive, table + strings.Repeat("\nExtra | 1 | Late", 4), "Table with 5 rows and 3 columns."},
		{Read, "~~~\n" + table + "\n~~~", ""},
		{Adaptive, "|Name|Value|\n|---|---|\n|**Size**|2 MB|", "Size, 2 MB."},
	} {
		if got := strings.Join(WithTables(tc.src, tc.mode), " "); got != tc.want {
			t.Errorf("%q want %q", got, tc.want)
		}
	}
}
