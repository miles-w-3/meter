package gui

import (
	"pi-workspace.local/workspace/internal/protocol"
)

func (a *app) send(p *pane, id string, mode protocol.SubmitInputMode, retry bool) {
	if !p.connected {
		return
	}
	if retry {
		if !a.mayRetry || !p.submission.Uncertain() {
			return
		}
	} else {
		images := make([]protocol.ImageAttachment, len(p.images))
		for i, image := range p.images {
			images[i] = image.attachment
		}
		if !p.submission.Begin(mode, p.draft, images...) {
			return
		}
		p.draft = ""
		p.images = nil
		p.list.ScrollToEnd()
	}
	input, ok := p.submission.Take()
	if !ok {
		return
	}
	p.notice = "Sending…"
	ctx := p.sessionContext(a.ctx)
	go func() {
		_, err := a.api.Submit(ctx, id, input)
		a.update(func() {
			if ctx.Err() != nil {
				return
			}
			p.submission.Resolve(err)
			p.notice = ""
			if err == nil {
				return
			}
			p.notice = err.Error()
			if p.submission.Uncertain() {
				p.notice = "Couldn't confirm your message was sent."
			} else if p.draft == "" && len(p.images) == 0 {
				p.restoreSubmission()
			} else {
				p.rejected = true
			}
		})
	}()
}

func (a *app) history(p *pane, id string) {
	if p.loading || p.state.Before == nil || !p.connected {
		return
	}
	p.loading = true
	cursor := p.state.Before
	ctx := p.sessionContext(a.ctx)
	go func() {
		page, err := a.api.History(ctx, id, cursor)
		a.update(func() {
			if ctx.Err() != nil {
				return
			}
			p.loading = false
			if err != nil {
				p.notice = err.Error()
				return
			}
			p.state.Prepend(cursor, page)
		})
	}()
}

func (a *app) abort(p *pane, id, target string) {
	ctx := p.sessionContext(a.ctx)
	go func() {
		err := a.api.Abort(ctx, id, target)
		a.update(func() {
			if ctx.Err() != nil {
				return
			}
			p.notice = "Stopping…"
			if err != nil {
				p.notice = err.Error()
			}
		})
	}()
}
