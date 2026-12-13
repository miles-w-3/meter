package gui

import (
	"context"
	"time"

	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/client"
)

// Each binding gets its own cancellation signal, including A -> B -> A.
// Detached panes used by previews have no subscription.
func (p *pane) sessionContext(parent context.Context) context.Context {
	if p.session != nil {
		return p.session
	}
	return parent
}

func (a *app) syncPanes() {
	active := make(map[uuid.UUID]bool)
	for _, tab := range a.layout.Tabs {
		if projectClosed(a.layout, tab.ProjectId) {
			continue
		}
		for _, node := range tab.Nodes {
			active[node.Id] = true
			if node.ClientManaged != nil {
				// Restore layout eagerly, but start a shell only when its tab opens.
				if a.layout.ActiveTab != nil && *a.layout.ActiveTab == tab.Id {
					a.ensureTerminal(tab, node)
				}
				continue
			}
			p := a.panes[node.Id]
			if node.ConversationId == nil {
				if a.tree != nil && a.tree.pane == node.Id {
					a.tree = nil
				}
				if p == nil {
					p = &pane{}
					a.panes[node.Id] = p
				}
				continue
			}
			if p != nil && p.conversation == *node.ConversationId {
				if node.PendingFork != nil {
					a.resumeFork(tab.Id, node, p)
				}
				continue
			}
			if a.tree != nil && a.tree.pane == node.Id {
				a.tree = nil
			}
			if p == nil {
				p = &pane{}
				a.panes[node.Id] = p
			}
			p.transcriptImages = nil
			if a.speech != nil && a.speech.target == p {
				a.stopSpeech()
			}
			a.stopScreenWatch(p, "")
			if p.cancel != nil {
				p.cancel()
			}
			ctx, cancel := context.WithCancel(a.ctx)
			p.session, p.cancel, p.conversation = ctx, cancel, *node.ConversationId
			p.loading, p.titlePending, p.queuePending = false, false, ""
			p.submission, p.rejected = client.Submission{}, false
			p.notice = ""
			p.state, p.connected = client.State{}, false
			p.backgroundJobs, p.backgroundError = nil, ""
			if a.api != nil && a.update != nil && a.mayBackground {
				go a.watchBackground(ctx, node.Id, p, *node.ConversationId)
			}
			if _, found := a.metadata(p.conversation); !found && a.api != nil && a.ctx != nil && a.update != nil {
				go func(conversation string) {
					info, err := a.api.Conversation(ctx, conversation)
					a.update(func() {
						if err == nil && ctx.Err() == nil && p.conversation == conversation {
							if _, exists := a.metadata(conversation); !exists {
								a.catalog.Conversations = append(a.catalog.Conversations, info)
								a.conversationIndex = nil
								a.saveNewPaneTitles()
							}
						}
					})
				}(p.conversation)
			}
			if node.PendingFork != nil {
				a.resumeFork(tab.Id, node, p)
			}
			go func(id uuid.UUID, conversation string) {
				for event := range a.api.Subscribe(ctx, conversation) {
					a.update(func() {
						if ctx.Err() == nil && a.panes[id] == p && p.conversation == conversation {
							p.connected = event.View != nil
							if event.Fatal {
								p.notice = event.Err.Error()
							}
							old := p.state.Current.Entries
							p.state.Apply(event)
							a.observeSpeech(id, p, old, event)
							if event.View != nil {
								a.noteRecentHead(conversation, p.state.Current.Entries)
							}
							if p.connected && p.pendingFirst {
								p.pendingFirst, p.starting = false, false
								a.send(p, p.conversation, "prompt", false)
							}
							p.updateMeter(time.Now())
							a.startToolClock(id, p)
							if event.View != nil && !event.EntriesUnchanged {
								a.fetchTitle(p)
							}
							a.updateBadge()
							current := p.state.Current.Entries
							if !event.Reset && len(current) > 0 && (len(old) == 0 || old[len(old)-1].Id != current[len(current)-1].Id) {
								a.recordPaneActivity(id, p.conversation, current[len(current)-1])
							}
						}
					})
				}
			}(node.Id, *node.ConversationId)
		}
	}
	for id := range a.terminals {
		if !active[id] {
			a.closeTerminal(a.terminals[id])
			delete(a.terminals, id)
			delete(a.terminalErrors, id)
		}
	}
	for id := range a.terminalErrors {
		if !active[id] {
			delete(a.terminalErrors, id)
		}
	}
	for id, p := range a.panes {
		if !active[id] {
			if a.tree != nil && a.tree.pane == id {
				a.tree = nil
			}
			a.stopScreenWatch(p, "")
			if p.cancel != nil {
				p.cancel()
			}
			if a.speech != nil && a.speech.pane == id {
				a.stopSpeech()
			}
			delete(a.panes, id)
		}
	}
	a.updateBadge()
}

// Keep live durations fresh even when a quiet tool emits no further updates.
// Only one timer is active per pane, and it stops when the tool or pane goes away.
func (a *app) startToolClock(id uuid.UUID, p *pane) {
	if p.toolClock || !p.connected || a.update == nil || a.ctx == nil || a.ctx.Err() != nil {
		return
	}
	active := false
	for _, tool := range p.state.Current.Tools {
		if tool.Status == "running" && tool.StartedAt != nil {
			active = true
			break
		}
	}
	if !active {
		return
	}
	p.toolClock = true
	time.AfterFunc(time.Second, func() {
		if a.ctx.Err() != nil {
			return
		}
		a.update(func() {
			p.toolClock = false
			if a.panes[id] == p {
				a.startToolClock(id, p)
			}
		})
	})
}
