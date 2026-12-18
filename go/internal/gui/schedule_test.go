package gui

import (
	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
	"testing"
	"time"
)

func TestSchedulePanelEditAndCancel(t *testing.T) {
	item := protocol.ScheduleItem{Id: "task", Spec: protocol.ScheduleSpec{Name: "Review", Kind: "prompt", Repeat: "weekly", Lifetime: new(protocol.ScheduleSpecLifetime("persistent"))}, State: "active", Actions: []string{"update", "delete"}}
	a := &app{loaded: true, schedule: &schedulePanel{scope: "All projects", section: "Upcoming", data: protocol.ScheduleView{Items: []protocol.ScheduleItem{item}}}}
	driver := ui.NewTester(func(c *ui.Context) { c.SetTheme(theme); a.scheduleDialog(c) }, 960, 720)
	driver.Frame()
	for _, label := range []string{"Review", "Edit", "Cancel", "Delete", "Cancel", "Done"} {
		driver.Advance(200 * time.Millisecond)
		if err := driver.Click(label); err != nil {
			t.Fatal(err)
		}
		driver.Frame()
		if label == "Edit" && a.schedule.draft == nil {
			t.Fatal("no draft")
		}
		if label == "Delete" && a.schedule.confirm == nil {
			t.Fatal("no confirmation")
		}
	}
	if a.schedule != nil {
		t.Fatal("panel still open")
	}
}
