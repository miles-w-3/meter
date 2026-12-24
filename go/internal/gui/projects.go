package gui

import (
	"strings"

	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/protocol"
)

func (a *app) selectProject(id uuid.UUID) {
	a.tabEditor, a.cwdEditor = nil, nil
	a.tabScroll.X, a.paneScroll.X = 0, 0
	a.save(func(layout *protocol.Layout) { a.restoreProjectTab(layout, id) })
}

func (a *app) register() { a.registerMode(false) }
func (a *app) registerMode(conduit bool) {
	name, path := strings.TrimSpace(a.projectName), expandHome(a.projectPath)
	if a.busy() || (!conduit && path == "") || name == "" {
		return
	}
	a.creating = true
	go func() {
		var project protocol.Project
		var err error
		if conduit {
			project, err = a.api.CreateConduit(a.ctx, name)
		} else {
			project, err = a.api.RegisterProject(a.ctx, path, name)
		}
		a.update(func() {
			a.creating = false
			if err != nil {
				a.pathError = err.Error()
				return
			}
			id, err := uuid.Parse(project.Id)
			if err != nil {
				a.notice = err.Error()
				return
			}
			updated := false
			for i, old := range a.catalog.Projects {
				if old.Id == project.Id {
					a.catalog.Projects[i], updated = project, true
					break
				}
			}
			if !updated {
				a.catalog.Projects = append(a.catalog.Projects, project)
			}
			a.projectForm = false
			a.projectPath, a.projectName = "", ""
			a.save(func(layout *protocol.Layout) {
				selectProject(layout, id)
				a.pin(layout, id)
				if layout.ActiveTab == nil {
					addTab(layout, id, suggestTabName(*layout, id))
				}
			})
		})
	}()
}

func (a *app) create(tabID uuid.UUID, node protocol.LayoutNode, cwd string, p *pane) {
	if a.busy() || p.starting || strings.TrimSpace(p.draft) == "" && len(p.images) == 0 {
		return
	}
	input := protocol.CreateInput{Cwd: cwd, ProjectId: a.layout.ActiveProject, Selection: p.modelDraft}
	p.starting, p.notice = true, "Creating conversation…"
	a.creating = true
	go func() {
		conversation, err := a.api.CreateConversation(a.ctx, input)
		a.update(func() {
			a.creating = false
			if err != nil {
				p.starting, p.notice = false, err.Error()
				return
			}
			a.catalog.Conversations = append([]protocol.Conversation{conversation}, a.catalog.Conversations...)
			a.conversationIndex = nil
			p.pendingFirst, p.notice = true, "Connecting…"
			a.openIn(tabID, node.Id, conversation.Id)
		})
	}()
}

func (a *app) openIn(tabID, nodeID uuid.UUID, id string) {
	a.save(func(layout *protocol.Layout) {
		tab := &layout.Tabs[tabIndex(layout, tabID)]
		i := nodeIndex(tab, nodeID)
		node := &tab.Nodes[i]
		node.ConversationId, node.Empty, node.Cwd, node.TreePosition, node.PendingFork = &id, nil, nil, nil, nil
	})
}

func (a *app) recent(id string) {
	tab := a.activeTab()
	if tab == nil {
		if a.layout.ActiveProject != nil && len(a.layout.Tabs) < 24 {
			a.save(func(layout *protocol.Layout) {
				addTab(layout, *layout.ActiveProject, suggestTabName(*layout, *layout.ActiveProject))
				tab := &layout.Tabs[len(layout.Tabs)-1]
				tab.Nodes[0] = protocol.LayoutNode{Id: tab.Root, ConversationId: &id}
			})
		}
		return
	}
	panes := orderedPanes(tab)
	for _, node := range panes {
		if node.Empty != nil {
			a.openIn(tab.Id, node.Id, id)
			return
		}
	}
	if len(panes) < maxPanes {
		a.appendPane(tab.Id, protocol.LayoutNode{Id: uuid.New(), ConversationId: &id})
	}
}

func (a *app) appendPane(tabID uuid.UUID, node protocol.LayoutNode) {
	a.save(func(layout *protocol.Layout) {
		tab := &layout.Tabs[tabIndex(layout, tabID)]
		setPanes(tab, append(orderedPanes(tab), node))
	})
	a.revealPane = node.Id
}

func (a *app) changeCwd(tabID uuid.UUID, node protocol.LayoutNode, cwd string) {
	if a.busy() || cwd == "" {
		return
	}
	if node.TreePosition != nil && node.PendingFork != nil {
		return
	}
	a.creating = true
	go func() {
		if node.TreePosition != nil {
			path, err := a.api.ResolveCwd(a.ctx, cwd)
			a.update(func() {
				a.creating = false
				if err != nil {
					a.pathError = err.Error()
					return
				}
				i := tabIndex(&a.layout, tabID)
				if i < 0 {
					return
				}
				j := nodeIndex(&a.layout.Tabs[i], node.Id)
				if j < 0 || !sameEditablePreview(a.layout.Tabs[i].Nodes[j], node.TreePosition) {
					return
				}
				a.cwdEditor = nil
				a.save(func(layout *protocol.Layout) {
					tab := &layout.Tabs[tabIndex(layout, tabID)]
					tab.Nodes[nodeIndex(tab, node.Id)].TreePosition.Cwd = &path
				})
			})
			return
		}
		if node.ConversationId == nil {
			path, err := a.api.ResolveCwd(a.ctx, cwd)
			a.update(func() {
				a.creating = false
				if err != nil {
					a.pathError = err.Error()
					return
				}
				a.cwdEditor = nil
				a.save(func(layout *protocol.Layout) {
					tab := &layout.Tabs[tabIndex(layout, tabID)]
					tab.Nodes[nodeIndex(tab, node.Id)].Cwd = &path
				})
			})
			return
		}
		id := *node.ConversationId
		conversation, err := a.api.SetConversationCwd(a.ctx, id, cwd)
		a.update(func() {
			a.creating = false
			if err != nil {
				a.pathError = err.Error()
				return
			}
			a.cwdEditor = nil
			a.notice = ""
			if i, ok := a.conversationPosition(id); ok {
				a.catalog.Conversations[i] = conversation
				return
			}
			a.catalog.Conversations = append(a.catalog.Conversations, conversation)
			a.conversationIndex = nil
		})
	}()
}
