package gui

import (
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/protocol"
)

func TestConduitPinAndSiblings(t *testing.T) {
	project := uuid.New()
	g := &protocol.ConduitInfo{Id: uuid.New(), Tab: uuid.New(), Pane: uuid.New(), Active: "42", Mode: "manual", Pending: 3}
	a := &app{ctx: t.Context(), loaded: true, panes: map[uuid.UUID]*pane{g.Pane: {conversation: "42", connected: true}},
		catalog: protocol.Catalog{Projects: []protocol.Project{{Id: project.String(), Name: "Migration", Cwd: "/scratch", Conduit: g}},
			Conversations: []protocol.Conversation{{Id: "42", Cwd: "/scratch", ProjectId: &project}}}}
	a.restoreProjectTab(&a.layout, project)
	a.restoreProjectTab(&a.layout, project)
	if len(a.layout.Tabs) != 1 || a.activeTab().Id != g.Tab {
		t.Fatal("expected one pinned tab")
	}
	driver := ui.NewTester(a.view, 1190, 780)
	driver.Advance(200 * time.Millisecond)
	if _, ok := driver.Find("Process"); !ok {
		t.Fatal("missing mailbox control")
	}
	for _, label := range []string{"Close pane", "Close tab Conduit", "Drag Conduit · Migration"} {
		if _, ok := driver.Find(label); ok {
			t.Fatalf("unexpected %s", label)
		}
	}
	tab := a.activeTab()
	sibling, terminal := emptyPane(), terminalPane("/scratch")
	setPanes(tab, []protocol.LayoutNode{sibling, orderedPanes(tab)[0], terminal})
	a.selectedPane = sibling.Id
	if a.pinned(sibling.Id) || a.pinned(terminal.Id) || !a.pinned(g.Pane) {
		t.Fatal("focus changed pin")
	}
	closePane(tab, sibling.Id)
	closePane(tab, terminal.Id)
	if tab.Root != g.Pane || *tab.Nodes[0].ConversationId != g.Active {
		t.Fatal("closing siblings detached supervisor")
	}
}

func TestConduitRefreshDefersEditorsAndPreservesDraft(t *testing.T) {
	id := uuid.New()
	conversation := "42"
	a := &app{loaded: true, panes: map[uuid.UUID]*pane{id: {conversation: conversation, draft: "unsent"}}}
	a.layout.Revision = 1
	if !a.canRefreshConduitLayout(2) || a.canRefreshConduitLayout(1) {
		t.Fatal("revision detection")
	}
	a.projectForm = true
	if a.canRefreshConduitLayout(2) {
		t.Fatal("discarded unsaved project form")
	}
	a.projectForm = false
	a.tabEditor = &editor{}
	if a.canRefreshConduitLayout(2) {
		t.Fatal("discarded tab editor")
	}
	a.tabEditor = nil
	a.saving = true
	if a.canRefreshConduitLayout(2) {
		t.Fatal("raced a layout save")
	}
	a.saving = false
	a.layout.Tabs = []protocol.LayoutTab{{Id: uuid.New(), Root: id, Nodes: []protocol.LayoutNode{{Id: id, ConversationId: &conversation}}}}
	a.syncPanes()
	if a.panes[id].draft != "unsent" {
		t.Fatal("lost draft during layout refresh")
	}
}

func TestConduitInboxPanelAndScope(t *testing.T) {
	project := uuid.New()
	g := &protocol.ConduitInfo{Id: uuid.New(), Tab: uuid.New(), Pane: uuid.New(), Active: "42", Mode: "manual", Pending: 1}
	p := protocol.Project{Id: project.String(), Name: "Test", Cwd: "/tmp", Conduit: g}
	a := &app{ctx: t.Context(), loaded: true, panes: map[uuid.UUID]*pane{g.Pane: {conversation: "42", connected: true}}, catalog: protocol.Catalog{Projects: []protocol.Project{p}}}
	a.restoreProjectTab(&a.layout, project)
	a.inbox = &conduitInboxState{project: p, selected: map[string]bool{}, expanded: map[string]bool{}, data: protocol.ConduitInbox{Pending: 1, Events: []protocol.ConduitInboxEvent{{Event: "e1", Source: "9", Kind: "settled", Text: "Worker result", Evidence: "{}"}}}}
	driver := ui.NewTester(a.view, 1190, 780)
	driver.Advance(200 * time.Millisecond)
	for _, label := range []string{"Inbox · 1 pending", "Process selected", "Dismiss selected", "Open worker", "Expand"} {
		if _, ok := driver.Find(label); !ok {
			t.Errorf("missing %s", label)
		}
	}
}

func TestProjectIconDistinguishesConduit(t *testing.T) {
	if got := projectIcon(protocol.Project{}); got != folderIcon {
		t.Fatal("ordinary project should use the folder icon")
	}
	if got := projectIcon(protocol.Project{Conduit: &protocol.ConduitInfo{}}); got != conduitProjectIcon || got == folderIcon {
		t.Fatal("Conduit should use its own icon")
	}
}
