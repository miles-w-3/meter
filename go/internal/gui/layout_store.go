package gui

import (
	"errors"

	"github.com/google/uuid"
	"pi-workspace.local/workspace/internal/client"
	"pi-workspace.local/workspace/internal/protocol"
)

func (a *app) busy() bool {
	return !a.loaded || a.saving || a.fetching || a.creating || a.conflict || a.scheduleClose != nil
}

func (a *app) save(edit func(*protocol.Layout)) { a.saveThen(edit, nil) }

func (a *app) saveThen(edit func(*protocol.Layout), done func()) {
	if a.busy() {
		return
	}
	next := copyLayout(a.layout)
	edit(&next)
	a.seedPaneTitles(&next)
	a.saveLayout(next, done)
}

func (a *app) saveLayout(next protocol.Layout, done func()) {
	if a.maySchedule && next.ScheduleClose == nil {
		next.ScheduleClose = new(protocol.LayoutScheduleCloseAsk)
	}
	a.saving = true
	go func() {
		layout, err := a.api.SaveLayout(a.ctx, a.name, next)
		a.update(func() {
			a.saving = false
			if err != nil {
				var closeErr *client.APIError
				if errors.As(err, &closeErr) && closeErr.Problem.Code == "schedule_close" {
					a.scheduleClose = &scheduleClosure{next, done, closeErr.Problem.Message}
					return
				}
				a.notice = err.Error()
				for _, p := range a.panes {
					if p.pendingFirst {
						p.pendingFirst, p.starting, p.notice = false, false, err.Error()
					}
				}
				a.revealPane = uuid.Nil
				var problem *client.APIError
				a.conflict = !errors.As(err, &problem) || problem.Problem.Code == "layout_conflict"
				return
			}
			a.layout = layout
			a.rememberActiveTab()
			a.notice = ""
			a.syncPanes()
			if done != nil {
				done()
			}
			a.saveNewPaneTitles()
		})
	}()
}

// The early prototype stored top-level conversation tabs. Give tabs rooted
// in a registered project a project and a name on first load.
func (a *app) scopePrototypeTabs() {
	for i := range a.layout.Tabs {
		tab := &a.layout.Tabs[i]
		if tab.ProjectId != nil {
			continue
		}
		for _, node := range orderedPanes(tab) {
			if node.ConversationId == nil {
				continue
			}
			conversation, _ := a.metadata(*node.ConversationId)
			if conversation.ProjectId != nil {
				tab.ProjectId = conversation.ProjectId
				tab.Name = new("Recovered")
				break
			}
		}
	}
	if a.layout.ActiveProject != nil || a.layout.Revision > 0 {
		return
	}
	if tab := a.activeTab(); tab != nil && tab.ProjectId != nil {
		a.layout.ActiveProject = tab.ProjectId
		return
	}
	for _, project := range a.catalog.Projects {
		if id, err := uuid.Parse(project.Id); err == nil {
			selectProject(&a.layout, id)
			a.pin(&a.layout, id)
			return
		}
	}
}

func (a *app) activeProject() (protocol.Project, bool) {
	if a.layout.ActiveProject != nil {
		id := a.layout.ActiveProject.String()
		for _, project := range a.catalog.Projects {
			if project.Id == id {
				return project, true
			}
		}
	}
	return protocol.Project{}, false
}

func (a *app) activeTab() *protocol.LayoutTab {
	if a.layout.ActiveTab != nil {
		if i := tabIndex(&a.layout, *a.layout.ActiveTab); i >= 0 {
			return &a.layout.Tabs[i]
		}
	}
	return nil
}

func (a *app) rememberActiveTab() {
	if a.layout.ActiveProject == nil || a.layout.ActiveTab == nil {
		return
	}
	if a.lastProjectTabs == nil {
		a.lastProjectTabs = make(map[uuid.UUID]uuid.UUID)
	}
	a.lastProjectTabs[*a.layout.ActiveProject] = *a.layout.ActiveTab
}

func (a *app) restoreProjectTab(layout *protocol.Layout, project uuid.UUID) {
	selectProject(layout, project)
	a.pin(layout, project)
	if id, ok := a.lastProjectTabs[project]; ok {
		if i := tabIndex(layout, id); i >= 0 && layout.Tabs[i].ProjectId != nil && *layout.Tabs[i].ProjectId == project {
			layout.ActiveTab = &id
		}
	}
}

// Compare the live head with the last head this client actually viewed.
