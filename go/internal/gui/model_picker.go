package gui

import (
	"slices"
	"strings"

	"github.com/egoist/mygo/ui"
	"pi-workspace.local/workspace/internal/protocol"
)

type modelPickerState struct {
	open, pending bool
	query, error  string
	lastQuery     string
	index         int
	scroll        ui.ScrollState
	draft         protocol.SelectionInput
	expected      protocol.Selection
}

func (a *app) paneSelection(p *pane) protocol.Selection {
	if p == &a.utilityModelPane {
		return protocol.Selection{Model: a.utilitySettings.Model, ThinkingLevel: a.utilitySettings.ThinkingLevel}
	}
	if p.conversation != "" && p.state.Current.Selection != nil {
		return *p.state.Current.Selection
	}
	if p.modelDraft != nil && p.conversation == "" {
		return protocol.Selection{Model: &p.modelDraft.Model, ThinkingLevel: protocol.ThinkingLevel(p.modelDraft.ThinkingLevel)}
	}
	if p.conversation != "" {
		if info, ok := a.metadata(p.conversation); ok && info.Selection != nil {
			return *info.Selection
		}
		return protocol.Selection{ThinkingLevel: "off"}
	}
	level := protocol.ThinkingLevel("off")
	if a.modelDefaults.ThinkingLevel != nil {
		level = protocol.ThinkingLevel(*a.modelDefaults.ThinkingLevel)
	}
	return protocol.Selection{Model: a.modelDefaults.Model, ThinkingLevel: level}
}

func (a *app) modelInfo(ref protocol.ModelRef) *protocol.ModelInfo {
	for i := range a.modelsInventory.Models {
		m := &a.modelsInventory.Models[i]
		if m.Provider == ref.Provider && m.ModelId == ref.ModelId {
			return m
		}
	}
	return nil
}

func (a *app) providerStatusFor(id string) string {
	for _, p := range a.modelsInventory.Providers {
		if p.Id == id {
			return string(p.Status)
		}
	}
	return "unknown"
}

func (a *app) modelChip(c *ui.Context, node protocol.LayoutNode, p *pane, locked bool) {
	current := a.paneSelection(p)
	if node.TreePosition != nil {
		current = a.previewSelection(node.TreePosition)
	}
	label, tooltip := "Choose model", "Choose a model and how much it thinks"
	if current.Model != nil {
		name := current.Model.ModelId
		if model := a.modelInfo(*current.Model); model != nil {
			name = model.Name
		}
		label = name + " · " + thinkingLabel(string(current.ThinkingLevel))
		tooltip = name + " from " + current.Model.Provider + " · thinking " + strings.ToLower(thinkingLabel(string(current.ThinkingLevel)))
		if a.modelsLoaded && a.modelInfo(*current.Model) == nil {
			label += " · unavailable"
			tooltip += ". This model is no longer offered."
		} else if a.modelsLoaded && a.providerStatusFor(current.Model.Provider) != "configured" {
			label += " · unavailable"
			tooltip += ". Sign in to " + current.Model.Provider + " in Settings → Models."
		}
	}
	if locked {
		tooltip += ". Can be changed while the conversation isn't running."
	}
	button := ui.ButtonBase(c.Key("model-chip")).Label("Choose model and thinking").Tooltip(tooltip).MaxWidth(240).MinWidth(0).Shrink(1).Clip().
		Padding(2, 8).Radius(controlRadius).Border(1, theme.Border).Disabled(locked || p.modelPicker.pending)
	if button.Hovered() && !locked {
		button.Background(panel)
	}
	button.Children(func() { text(c, label+" ⌄", 12, muted).MinWidth(0).Shrink(1).SingleLine() })
	if button.Clicked() {
		picker := &p.modelPicker
		picker.open, picker.query, picker.error, picker.index = true, "", "", 0
		picker.scroll.Y, picker.lastQuery = 0, ""
		picker.expected = current
		picker.draft = protocol.SelectionInput{ThinkingLevel: protocol.ThinkingLevel(current.ThinkingLevel)}
		if current.Model != nil {
			picker.draft.Model = *current.Model
		}
		if !a.modelsLoaded && !a.modelsLoading {
			a.refreshModels()
		}
	}
	ui.Popover(c.Key("model-picker"), button, &p.modelPicker.open, func() { a.modelPickerPanel(c, node, p) })
}

func (a *app) matchingModels(query string) []protocol.ModelInfo {
	return a.matchingModelsFor(query, false)
}

func (a *app) matchingModelsFor(query string, utility bool) []protocol.ModelInfo {
	query = strings.ToLower(strings.TrimSpace(query))
	configured := make(map[string]bool, len(a.modelsInventory.Providers))
	for _, provider := range a.modelsInventory.Providers {
		configured[provider.Id] = provider.Status == protocol.ProviderInfoStatusConfigured
	}
	items := make([]protocol.ModelInfo, 0)
	for _, model := range a.modelsInventory.Models {
		if utility && model.Provider == claudeProviderID {
			continue
		}
		if a.configuredModelsOnly && !configured[model.Provider] {
			continue
		}
		if query == "" || strings.Contains(strings.ToLower(model.Name+" "+model.ModelId+" "+model.Provider), query) {
			items = append(items, model)
		}
	}
	// Rank recent models first, then other configured models.
	slices.SortStableFunc(items, func(x, y protocol.ModelInfo) int {
		rank := func(m protocol.ModelInfo) int {
			for i, r := range a.recentModels {
				if r.Provider == m.Provider && r.ModelId == m.ModelId {
					return i
				}
			}
			if configured[m.Provider] {
				return 100
			}
			return 200
		}
		return rank(x) - rank(y)
	})
	if len(items) > 100 {
		items = items[:100]
	}
	return items
}

func (a *app) choosePickerModel(picker *modelPickerState, model protocol.ModelInfo) {
	picker.draft.Model = protocol.ModelRef{Provider: model.Provider, ModelId: model.ModelId}
	if !slices.Contains(model.ThinkingLevels, protocol.ThinkingLevel(picker.draft.ThinkingLevel)) {
		picker.draft.ThinkingLevel = "off"
		if len(model.ThinkingLevels) > 0 {
			picker.draft.ThinkingLevel = protocol.ThinkingLevel(model.ThinkingLevels[0])
		}
	}
}

// modelPickerPanel applies what is chosen at once: a model when it is
// clicked, leaving the picker open to adjust thinking, and a thinking level
// when it is clicked, closing the picker. Enter applies the highlighted model.
func (a *app) modelPickerPanel(c *ui.Context, node protocol.LayoutNode, p *pane) {
	picker := &p.modelPicker
	if picker.query != picker.lastQuery {
		picker.index, picker.scroll.Y, picker.lastQuery = 0, 0, picker.query
	}
	items := a.matchingModelsFor(picker.query, p == &a.utilityModelPane)
	if picker.index >= len(items) {
		picker.index = 0
	}
	choose := func(model protocol.ModelInfo, close bool) {
		if picker.pending || a.providerStatusFor(model.Provider) != "configured" {
			return
		}
		a.choosePickerModel(picker, model)
		a.applyModelSelection(node, p, close)
	}
	ui.Column(c).Width(410).Padding(14).Gap(10).Children(func() {
		pageTitle(c, "Model")
		ui.TextInputBase(c, &picker.query).Label("Search models").Placeholder("Search models or providers…").AutoFocus().Padding(8, 10).Radius(inputRadius).Background(panel).OnTextKey(func(k ui.TextKey) bool {
			if k.Mods != 0 || len(items) == 0 {
				return false
			}
			switch k.Key {
			case ui.KeyDown:
				picker.index = (picker.index + 1) % len(items)
				picker.scroll.Y = max(0, float32(picker.index*34)-180)
				return true
			case ui.KeyUp:
				picker.index = (picker.index + len(items) - 1) % len(items)
				picker.scroll.Y = max(0, float32(picker.index*34)-180)
				return true
			case ui.KeyEnter:
				choose(items[picker.index], true)
				return true
			}
			return false
		})
		if a.modelsLoading {
			text(c, "Loading models…", 12, muted)
		}
		if a.modelsError != "" {
			noticeLine(c, a.modelsError)
		}
		ui.Scroll(c).TrackScroll(&picker.scroll).Height(230).Children(func() {
			ui.Column(c).Gap(2).Children(func() {
				for i, model := range items {
					status := a.providerStatusFor(model.Provider)
					available := status == "configured"
					chosen := picker.draft.Model.Provider == model.Provider && picker.draft.Model.ModelId == model.ModelId
					row := ui.ButtonBase(c.Key(model.Provider+"/"+model.ModelId)).Label(model.Name+" · "+model.Provider).FillWidth().MinHeight(32).Padding(6, 8).Radius(5).Disabled(!available || picker.pending)
					if chosen || i == picker.index {
						row.Background(selectedFill)
					}
					row.Children(func() {
						mark := "  "
						if chosen {
							mark = "✓ "
						}
						text(c, mark+model.Name, 12, ink).Grow(1).SingleLine()
						label := model.Provider
						if !available {
							label += " · " + strings.ToLower(providerStatusLabel(status))
						}
						text(c, label, 11, muted).SingleLine().MaxWidth(150)
					})
					if row.Clicked() {
						picker.index = i
						choose(model, false)
					}
				}
				if a.modelsLoaded && len(items) == 0 {
					if a.configuredModelsOnly && strings.TrimSpace(picker.query) == "" {
						text(c, "No configured models. Check Settings → Models.", 12, muted)
					} else {
						text(c, "No matching models", 12, muted)
					}
				}
			})
		})
		if selected := a.modelInfo(picker.draft.Model); selected != nil {
			if len(selected.ThinkingLevels) <= 1 {
				text(c, "This model has no thinking options.", 12, muted)
			} else {
				labels := make([]string, len(selected.ThinkingLevels))
				index := 0
				for i, level := range selected.ThinkingLevels {
					labels[i] = thinkingLabel(string(level))
					if string(level) == string(picker.draft.ThinkingLevel) {
						index = i
					}
				}
				before := index
				// Keep one accessible radio group and wrap only when its choices
				// exceed the available width.
				ui.RadioGroup(c, func() {
					for i := range labels {
						i := i
						button := ui.RadioBase(c.Key(i), &index, i).Label(labels[i]).Padding(6, 9).Radius(5).Shrink(0).Disabled(picker.pending)
						if index == i {
							button.Background(selectedFill)
						} else if button.Hovered() {
							button.Background(panel)
						}
						button.Children(func() { text(c, labels[i], 12, ink).SingleLine() })
					}
				}).Label("Thinking level").Row().Wrap().FillWidth().Gap(4)
				if index != before {
					picker.draft.ThinkingLevel = protocol.ThinkingLevel(selected.ThinkingLevels[index])
					a.applyModelSelection(node, p, true)
				}
			}
		}
		if picker.error != "" {
			noticeLine(c, picker.error)
		}
		if action(c, "Manage providers", picker.pending) {
			picker.open = false
			a.settingsSection = "models"
			a.loadSettingsSection("models")
			a.backendOpen = true
		}
	})
}

// previewSelection uses the branch point's conversation, never the attached
// live conversation when the preview points at another parent.
func (a *app) previewSelection(position *protocol.TreePosition) protocol.Selection {
	if position.Selection != nil {
		return *position.Selection
	}
	if info, ok := a.metadata(position.ConversationId); ok && info.Selection != nil {
		return *info.Selection
	}
	return protocol.Selection{ThinkingLevel: "off"}
}

// applyModelSelection saves the picker's choice, closing the picker when
// close is set.
func (a *app) applyModelSelection(node protocol.LayoutNode, p *pane, close bool) {
	picker := &p.modelPicker
	selected := picker.draft
	if p == &a.utilityModelPane {
		value := a.utilitySettings
		value.Model = &selected.Model
		value.ThinkingLevel = selected.ThinkingLevel
		a.saveUtility(value, close)
		return
	}
	if p == &a.defaultModelPane {
		picker.pending, picker.error = true, ""
		level := protocol.ThinkingLevel(selected.ThinkingLevel)
		input := protocol.DefaultSettings{Model: &selected.Model, ThinkingLevel: &level}
		go func() {
			updated, err := a.api.SetDefaults(a.ctx, input)
			a.update(func() {
				picker.pending = false
				if err != nil {
					picker.error = err.Error()
					return
				}
				a.modelDefaults = updated
				picker.open = picker.open && !close
				a.rememberModel(selected.Model)
			})
		}()
		return
	}
	if node.TreePosition != nil {
		if a.busy() || node.PendingFork != nil {
			return
		}
		position := node.TreePosition
		selection := protocol.Selection{Model: &selected.Model, ThinkingLevel: selected.ThinkingLevel}
		for i := range a.layout.Tabs {
			tab := &a.layout.Tabs[i]
			j := nodeIndex(tab, node.Id)
			if j < 0 || !sameEditablePreview(tab.Nodes[j], position) {
				continue
			}
			tabID := tab.Id
			a.saveThen(func(layout *protocol.Layout) {
				t := &layout.Tabs[tabIndex(layout, tabID)]
				t.Nodes[nodeIndex(t, node.Id)].TreePosition.Selection = &selection
			}, func() {
				picker.expected = selection
				picker.open = picker.open && !close
				a.rememberModel(selected.Model)
			})
			return
		}
		return
	}
	if node.ConversationId == nil {
		p.modelDraft = &selected
		picker.open = picker.open && !close
		a.rememberModel(selected.Model)
		return
	}
	id := *node.ConversationId
	picker.pending, picker.error = true, ""
	input := protocol.SelectionChange{Model: selected.Model, ThinkingLevel: protocol.ThinkingLevel(selected.ThinkingLevel), Expected: picker.expected}
	go func() {
		updated, err := a.api.SetConversationModel(a.ctx, id, input)
		a.update(func() {
			picker.pending = false
			if err != nil {
				picker.error = err.Error()
				return
			}
			for i := range a.catalog.Conversations {
				if a.catalog.Conversations[i].Id == id {
					a.catalog.Conversations[i] = updated
					break
				}
			}
			model := selected.Model
			picker.expected = protocol.Selection{Model: &model, ThinkingLevel: protocol.ThinkingLevel(selected.ThinkingLevel)}
			picker.open = picker.open && !close
			a.rememberModel(selected.Model)
		})
	}()
}

func (a *app) rememberModel(model protocol.ModelRef) {
	a.recentModels = slices.DeleteFunc(a.recentModels, func(item protocol.ModelRef) bool { return item == model })
	a.recentModels = append([]protocol.ModelRef{model}, a.recentModels...)
	if len(a.recentModels) > 5 {
		a.recentModels = a.recentModels[:5]
	}
}
