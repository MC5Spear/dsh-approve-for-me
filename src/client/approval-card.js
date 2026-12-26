import { React, h, models, modelName, Action, GuardNotice } from './components.js'

export function ApprovalDock(props) {
  return h(PendingFeed, { ...props, key: props.sessionId })
}

function PendingFeed({ bridge, state, t, sessionId, running }) {
  const [feed, setFeed] = React.useState({ items: [] })
  const [failed, setFailed] = React.useState(false)
  const [revision, refresh] = React.useReducer(n => n + 1, 0)
  const rpc = bridge.rpc
  React.useEffect(() => {
    let disposed = false, timer
    async function poll() {
      if (document.hidden) return
      let delay = 5_000
      try {
        const next = await rpc.getPending({ sessionId })
        if (disposed) return
        setFeed(next)
        setFailed(false)
        delay = next.items.length ? 1_000 : running ? 1_500 : next.notices?.length ? 4_000 : 15_000
      } catch {
        if (!disposed) setFailed(true)
      }
      if (!disposed) timer = setTimeout(poll, delay)
    }
    const visible = () => { if (!document.hidden) refresh() }
    document.addEventListener('visibilitychange', visible)
    poll()
    return () => {
      disposed = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [rpc, sessionId, running, revision])

  const { items, notices = [] } = feed
  const warn = failed && (running || items.length)
  if (!items.length && !notices.length && !warn) return null
  return h('div', { className: 'afm afm-dock' },
    warn ? h('div', { className: 'afm-err', role: 'status' }, t('aRetry')) : null,
    items.toSorted((a, b) => Number(b.stage === 'manual') - Number(a.stage === 'manual')).map(item => h(PendingCard, {
      key: item.approvalId, item, rpc, sessionId, t, refresh,
      expanded: state?.config?.ui.cardStyle === 'expanded', catalog: state?.catalog ?? [],
    })),
    notices.map(item => h(GuardNotice, { key: item.approvalId, item, t })))
}

function PendingCard({ item, rpc, sessionId, t, refresh, expanded, catalog }) {
  const { stage, approvalId, answerable, remainingSec, action } = item
  const manual = stage === 'manual'
  const queued = stage === 'queued'
  const [override, setOpen] = React.useState()
  const open = override ?? expanded
  const [held, setHeld] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const holding = React.useRef(false)
  const card = React.useRef(null)
  const paused = held || remainingSec == null

  async function hold() {
    if (!manual || !answerable || paused || holding.current || busy) return
    holding.current = true
    try {
      const { ok } = await rpc.answerPending({ sessionId, approvalId, decision: 'hold' })
      if (!ok) {
        holding.current = false
        return refresh()
      }
      setError('')
      setHeld(true)
    } catch {
      holding.current = false
      setError('aHoldFailed')
    }
  }
  // 转人工时，用户可能已经在阅读展开的操作。
  React.useEffect(() => {
    if (manual && card.current?.matches(':hover, :focus-within')) hold()
  }, [manual])

  async function answer(decision) {
    if (!answerable || busy) return
    setBusy(true)
    setError('')
    try {
      const { ok } = await rpc.answerPending({ sessionId, approvalId, decision })
      if (!ok) {
        setBusy(false)
        setError('aClosed')
      }
    } catch {
      setBusy(false)
      setError('aFailed')
    }
    refresh()
  }

  function keydown(event) {
    if (!manual || !answerable || event.defaultPrevented || event.ctrlKey || event.metaKey ||
        event.shiftKey || event.altKey || !['Enter', 'Escape'].includes(event.key)) return
    if (event.target.closest('input, textarea, select, [contenteditable="true"]')) return
    if (event.key === 'Enter' && event.target.closest('button, a[href]')) return
    event.preventDefault()
    event.stopPropagation()
    if (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229) return
    answer(event.key === 'Enter' ? 'allowed-once' : 'rejected')
  }

  const savedName = item.modelName && item.modelName !== item.model ? item.modelName : t('aModel')
  const name = modelName(catalog, item.model, savedName)
  const effort = models(catalog).find(m => m.id === item.model)?.efforts.find(e => e.id === item.effort)
  const title = manual ? t('aDecide') : queued ? t('aQueued', { n: item.queueAhead })
    : t('aReview', { model: name, n: remainingSec })
  const toggle = !answerable ? 'aView' : queued ? 'aTake' : 'aInspect'
  return h('section', {
    className: 'afm-card afm-pending', 'data-stage': stage, ref: card,
    ...(manual && {
      tabIndex: 0, 'aria-label': title, onMouseEnter: hold, onFocus: hold,
      onPointerDown: hold, onKeyDownCapture: hold, onKeyDown: keydown,
    }),
  },
  h('div', { className: 'afm-pending-head' },
    h('span', { className: 'afm-pending-title' }, h('i', { 'aria-hidden': true }), title),
    manual ? h('span', null, paused ? t('aHeld') : t('aExpiry', { n: remainingSec }))
      : h('button', {
        type: 'button', className: 'afm-btn', 'aria-expanded': open, onClick: () => setOpen(!open),
      }, t(open ? 'aCollapse' : toggle))),
  !open && !manual && !queued && h('div', { className: 'afm-pending-summary afm-muted' }, action.summary),
  (open || manual) && h('div', { className: 'afm-pending-body' },
    manual && h('div', { className: 'afm-reason' },
      h('strong', null, effort ? name + ' · ' + effort.name : name),
      h('div', null, item.rationale || t('aUnconfirmed'))),
    h(Action, { action, t }),
    error && h('div', { className: 'afm-err', role: 'alert' }, t(error))),
  (open || manual) && answerable && h('div', { className: 'afm-pending-actions' },
    h('span', { className: 'afm-muted' }, manual
      ? h(React.Fragment, null, h('span', { className: 'afm-keys' }, t('aKeys')),
        h('span', { className: 'afm-focus' }, t('aFocus')))
      : t('aEarly')),
    h('button', {
      type: 'button', className: 'afm-btn', disabled: busy, onClick: () => answer('rejected'),
    }, t('aReject')),
    h('button', {
      type: 'button', className: 'afm-btn afm-primary', disabled: busy, onClick: () => answer('allowed-once'),
    }, t('aAllow'))))
}
