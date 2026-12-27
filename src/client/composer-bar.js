import { React, h, models, hasProviderSuffix } from './components.js'

function useReviewMenu(open, close, trigger, menu) {
  React.useLayoutEffect(() => {
    if (!open) return
    const button = trigger.current
    const panel = menu.current
    const page = button.ownerDocument
    const win = page.defaultView
    const viewport = win.visualViewport
    const place = () => {
      const rect = button.getBoundingClientRect()
      const x = viewport?.offsetLeft ?? 0
      const y = viewport?.offsetTop ?? 0
      const right = x + (viewport?.width ?? page.documentElement.clientWidth)
      const end = Math.min(rect.top - 8, y + (viewport?.height ?? win.innerHeight) - 10)
      if (end <= y + 10 || !rect.width) return close()
      const width = Math.min(360, right - x - 20)
      Object.assign(panel.style, {
        width: width + 'px',
        left: Math.max(x + 10, Math.min(rect.left, right - width - 10)) + 'px',
        bottom: win.innerHeight - end + 'px',
        maxHeight: end - y - 10 + 'px',
      })
    }
    const outside = event => {
      if (!button.contains(event.target) && !panel.contains(event.target)) close()
    }
    const escape = event => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close(true)
    }
    place()
    panel.querySelector('button:enabled')?.focus({ preventScroll: true })
    const resize = new win.ResizeObserver(place)
    resize.observe(button)
    resize.observe(page.documentElement)
    page.addEventListener('pointerdown', outside, true)
    page.addEventListener('focusin', outside, true)
    page.addEventListener('keydown', escape, true)
    page.addEventListener('scroll', place, true)
    viewport?.addEventListener('resize', place)
    viewport?.addEventListener('scroll', place)
    return () => {
      resize.disconnect()
      page.removeEventListener('pointerdown', outside, true)
      page.removeEventListener('focusin', outside, true)
      page.removeEventListener('keydown', escape, true)
      page.removeEventListener('scroll', place, true)
      viewport?.removeEventListener('resize', place)
      viewport?.removeEventListener('scroll', place)
    }
  }, [open, close, trigger, menu])
}

function compactName(name, provider) {
  if (hasProviderSuffix(name, provider)) name = name.replace(/\s*\([^()]+\)\s*$/, '') || name
  return name.replace(/^DeepSeek[\s-]+(?:V\d+(?:\.\d+)?[\s-]+)?/i, '').replace(/^Claude\s+(?=\S+\s+\d)/i, '')
}

export function ComposerBar({ bridge, state, t, sessionId, refresh, Portal, failed }) {
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const trigger = React.useRef(null)
  const menu = React.useRef(null)
  const close = React.useCallback(restore => {
    setOpen(false)
    if (restore && menu.current) trigger.current?.focus({ preventScroll: true })
  }, [])
  useReviewMenu(open, close, trigger, menu)

  const { catalog, selection, config } = state
  const current = models(catalog).find(item => item.id === selection.model)
  const effort = !failed && current?.efforts.find(item => item.id === selection.effort)
  const name = failed ? t('cSyncing') : current?.name || t('cReviewModel')
  const label = failed ? t('cRetry') : t('cReview', { name: current?.label || name }) + ' · ' + (effort?.name || t('cAuto'))
  const override = selection.source === 'session'
  const custom = config.reviewer.model || config.reviewer.modelRules.length

  async function choose(model, effort = '') {
    setBusy(true)
    setError('')
    try {
      const result = await bridge.rpc.setSessionModel({ sessionId, model, effort })
      if (!result.ok) return setError('cSaveFailed')
      close(true)
      await refresh()
    } catch {
      setError('cSaveFailed')
    } finally {
      setBusy(false)
    }
  }

  function option(model, text, active, level = '', chip = false) {
    return h('button', {
      type: 'button', key: chip ? level : model, disabled: busy, 'aria-pressed': active,
      className: chip ? 'afm-effort' : 'afm-model-option',
      onClick: () => choose(model, level),
    }, text, active && !chip && h('span', { 'aria-hidden': true }, '✓'))
  }

  function group(provider) {
    const entries = models([provider])
    if (!entries.length) return null
    return h('section', { key: provider.id },
      h('div', { className: 'afm-provider afm-muted' }, entries[0].providerName),
      entries.map(model => {
        const active = override && selection.model === model.id
        const levels = [{ id: '', name: t('cAuto') }, ...model.efforts]
        return h('div', { key: model.id, className: 'afm-model-row' },
          option(model.id, model.name, active && !selection.effort),
          model.efforts.length > 0 && h('div', { className: 'afm-efforts', role: 'group', 'aria-label': model.label },
            levels.map(level => option(model.id, level.name, active && selection.effort === level.id, level.id, true))))
      }))
  }

  return h(React.Fragment, null,
    h('button', {
      type: 'button', className: 'afm afm-review-trigger', ref: trigger,
      title: label, 'aria-label': label, 'aria-haspopup': 'dialog', 'aria-expanded': open,
      'aria-busy': busy, onClick: () => {
        if (busy) return
        if (failed) return refresh()
        setError('')
        setOpen(!open)
      },
    },
    h('span', { 'aria-hidden': true }, '✦'),
    h('span', { className: 'afm-review-long' }, t('cReview', { name }) + (effort ? ' · ' + effort.name : '')),
    h('span', { className: 'afm-review-short' }, t('cReviewShort', { name: compactName(name, current?.providerName) })),
    h('span', { className: 'afm-muted', 'aria-hidden': true }, '▾')),
    open && h(Portal, null,
      h('div', { className: 'afm afm-review-menu', ref: menu, role: 'dialog', 'aria-label': t('cReviewModel') },
        h('div', { className: 'afm-review-head' },
          h('strong', null, t('cReviewModel')), h('span', { className: 'afm-muted' }, t('cSource_' + selection.source))),
        error && h('div', { className: 'afm-err', role: 'alert' }, t(error)),
        option('', t(custom ? 'cDefault' : 'cFollow'), !override),
        catalog.some(provider => provider.models.length) &&
          h('div', { className: 'afm-review-list' }, catalog.map(group)))))
}
