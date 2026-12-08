package gui

import (
	"testing"

	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

func TestModelPickerShortThinkingOptionsStayOnOneRow(t *testing.T) {
	levels := []protocol.ThinkingLevel{"off", "low", "high", "max"}
	a := &app{modelsLoaded: true, modelsInventory: protocol.ModelInventory{
		Providers: []protocol.ProviderInfo{{Id: "test", Name: "Test", Status: "configured"}},
		Models:    []protocol.ModelInfo{{Provider: "test", ModelId: "model", Name: "Model", ThinkingLevels: levels}},
	}}
	p := &pane{}
	p.modelPicker.draft = protocol.SelectionInput{Model: protocol.ModelRef{Provider: "test", ModelId: "model"}, ThinkingLevel: "high"}
	driver := ui.NewTester(func(c *ui.Context) { a.modelPickerPanel(c, protocol.LayoutNode{}, p) }, 410, 550)
	driver.Frame()
	first, ok := driver.Find("Off")
	if !ok {
		t.Fatal("Off option missing")
	}
	for _, label := range []string{"Low", "High", "Max"} {
		box, ok := driver.Find(label)
		if !ok || box.Y != first.Y || box.X+box.W > 410 {
			t.Fatalf("%s should fit on the first row: %+v (first %+v)", label, box, first)
		}
	}
}

func TestModelPickerThinkingOptionsFitAndRemainSelectable(t *testing.T) {
	levels := []protocol.ThinkingLevel{"off", "minimal", "low", "medium", "high", "xhigh"}
	a := &app{modelsLoaded: true, modelsInventory: protocol.ModelInventory{
		Providers: []protocol.ProviderInfo{{Id: "test", Name: "Test", Status: "configured"}},
		Models:    []protocol.ModelInfo{{Provider: "test", ModelId: "model", Name: "Model", ThinkingLevels: levels}},
	}}
	p := &pane{}
	p.modelPicker.draft = protocol.SelectionInput{Model: protocol.ModelRef{Provider: "test", ModelId: "model"}, ThinkingLevel: "high"}
	p.modelPicker.open = true
	driver := ui.NewTester(func(c *ui.Context) { a.modelPickerPanel(c, protocol.LayoutNode{}, p) }, 410, 550)
	driver.Frame()
	for _, label := range []string{"Off", "Minimal", "Low", "Medium", "High", "Extra high"} {
		if !driver.HasText(label) {
			t.Fatalf("missing option %q: %v", label, driver.Texts())
		}
	}
	if err := driver.Click("Extra high"); err != nil {
		t.Fatal(err)
	}
	driver.Frame()
	if p.modelDraft == nil || p.modelDraft.ThinkingLevel != "xhigh" || p.modelPicker.open {
		t.Fatalf("thinking selection was not applied: %+v", p.modelDraft)
	}
}

func TestModelPickerAppliesOnClick(t *testing.T) {
	a := &app{modelsLoaded: true, modelsInventory: protocol.ModelInventory{
		Providers: []protocol.ProviderInfo{{Id: "test", Name: "Test", Status: "configured"}},
		Models: []protocol.ModelInfo{
			{Provider: "test", ModelId: "first", Name: "First", ThinkingLevels: []protocol.ThinkingLevel{"off", "high"}},
			{Provider: "test", ModelId: "second", Name: "Second", ThinkingLevels: []protocol.ThinkingLevel{"off", "high"}},
		},
	}}
	p := &pane{}
	driver := ui.NewTester(func(c *ui.Context) {
		ui.Column(c).Padding(200).Children(func() { a.modelChip(c, protocol.LayoutNode{}, p, false) })
	}, 900, 700)
	click := func(label string) {
		t.Helper()
		if err := driver.Click(label); err != nil {
			t.Fatalf("click %q: %v; visible: %v", label, err, driver.Texts())
		}
		driver.Frame()
	}
	// Choosing a model applies it at once and keeps the picker open for
	// thinking; choosing a thinking level applies it and closes the picker.
	click("Choose model and thinking")
	click("Second · test")
	if p.modelDraft == nil || p.modelDraft.Model.ModelId != "second" || !p.modelPicker.open {
		t.Fatalf("model click should apply and stay open: %+v open=%v", p.modelDraft, p.modelPicker.open)
	}
	click("High")
	if p.modelDraft.Model.ModelId != "second" || p.modelDraft.ThinkingLevel != "high" {
		t.Fatalf("wrong applied selection: %+v", p.modelDraft)
	}
	if p.modelPicker.open {
		t.Fatal("choosing thinking should close the picker")
	}
	// Switching model keeps a thinking level the new model supports.
	click("Choose model and thinking")
	click("First · test")
	if p.modelDraft.Model.ModelId != "first" || p.modelDraft.ThinkingLevel != "high" {
		t.Fatalf("switching model lost the thinking level: %+v", p.modelDraft)
	}
}
