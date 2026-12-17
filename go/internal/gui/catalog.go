package gui

import (
	"strings"
	"time"

	"pi-workspace.local/workspace/internal/protocol"
)

func (a *app) setCatalog(catalog protocol.Catalog) {
	a.catalog = catalog
	a.conversationIndex = nil
}

func (a *app) conversationPosition(id string) (int, bool) {
	if a.conversationIndex == nil {
		a.conversationIndex = make(map[string]int, len(a.catalog.Conversations))
		for i, c := range a.catalog.Conversations {
			a.conversationIndex[c.Id] = i
		}
	}
	i, ok := a.conversationIndex[id]
	return i, ok
}

func (a *app) metadata(id string) (protocol.Conversation, bool) {
	if i, ok := a.conversationPosition(id); ok {
		return a.catalog.Conversations[i], true
	}
	return protocol.Conversation{Id: id}, false
}

func (a *app) refreshCatalog() {
	if a.fetching || a.creating || a.saving {
		return
	}
	a.fetching = true
	go func() {
		catalog, err := a.api.Catalog(a.ctx)
		a.update(func() {
			a.fetching = false
			if err != nil {
				a.notice = err.Error()
				return
			}
			a.setCatalog(catalog)
		})
	}()
}

// Only the daemon derives canonical titles. A layout may retain a custom name.
func (a *app) fetchTitle(p *pane) {
	id, ctx := p.conversation, p.session
	info, ok := a.metadata(id)
	if !ok || hasFinalTitle(info) || p.titlePending {
		return
	}
	for _, entry := range p.state.Current.Entries {
		if entry.Kind != "pi.user" && entry.Kind != "user" {
			continue
		}
		p.titlePending = true
		go func() {
			for delay := 250 * time.Millisecond; ; delay = min(delay*2, 2*time.Second) {
				updated, err := a.api.Conversation(ctx, id)
				pending := err == nil && updated.TitlePending != nil && *updated.TitlePending
				a.update(func() {
					if ctx.Err() != nil {
						return
					}
					p.titlePending = pending
					if err != nil || updated.Title == nil {
						return
					}
					if i, ok := a.conversationPosition(id); ok && !hasFinalTitle(a.catalog.Conversations[i]) {
						a.catalog.Conversations[i].Title = updated.Title
						a.catalog.Conversations[i].TitlePending = updated.TitlePending
						if !pending {
							a.saveNewPaneTitles()
						}
					}
				})
				if !pending {
					return
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(delay):
				}
			}
		}()
		return
	}
}

// seedPaneTitles copies a canonical title only once. Existing pane names
// belong to the layout, so they survive renames elsewhere and tree remapping.
func (a *app) seedPaneTitles(layout *protocol.Layout) bool {
	changed := false
	for i := range layout.Tabs {
		for j := range layout.Tabs[i].Nodes {
			node := &layout.Tabs[i].Nodes[j]
			if node.Name != nil || node.ConversationId == nil {
				continue
			}
			conversation, _ := a.metadata(*node.ConversationId)
			if !hasFinalTitle(conversation) {
				continue
			}
			name := strings.TrimSpace(clean(*conversation.Title))
			// The layout schema limits names to 80 UTF-16 code units.
			units := 0
			for offset, r := range name {
				units++
				if r > 0xffff {
					units++
				}
				if units > 80 {
					name = strings.TrimSpace(name[:offset])
					break
				}
			}
			if name != "" {
				node.Name = &name
				changed = true
			}
		}
	}
	return changed
}

func (a *app) saveNewPaneTitles() {
	if a.busy() {
		return
	}
	next := copyLayout(a.layout)
	if a.seedPaneTitles(&next) {
		a.saveLayout(next, nil)
	}
}

func hasFinalTitle(c protocol.Conversation) bool {
	return c.Title != nil && (c.TitlePending == nil || !*c.TitlePending)
}
