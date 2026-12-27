import { React, h, models, modelName, GuardNotice } from './components.js'
import { ReviewAction, visualLabel } from './visual-preview.js'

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
  const manual = items.some(item => item.stage === 'manual')
  return h('div', { className: 'afm afm-dock', 'data-manual': manual || undefined },
    warn ? h('div', { className: 'afm-err', role: 'status' }, t('aRetry')) : null,
    items.toSorted((a, b) => Number(b.stage === 'manual') - Number(a.stage === 'manual')).map(item => h(PendingCard, {
      key: item.approvalId, item, rpc, sessionId, t, refresh,
      expanded: state?.config?.ui.cardStyle === 'expanded', catalog: state?.catalog ?? [],
    })),
    notices.map(item => h(GuardNotice, { key: item.approvalId, item, t })))
}

function ManualTimer({ item, t, busy, answer }) {
  const { paused, unlimited, remainingSec, extendSec, answerable } = item
  if (unlimited) return h('span', { className: 'afm-countdown' }, t('aUnlimited'))
  const time = Math.floor(remainingSec / 60) + ':' + String(remainingSec % 60).padStart(2, '0')
  const extension = extendSec % 60 === 0 ? t('aAddMinutes', { n: extendSec / 60 }) : t('aAddSeconds', { n: extendSec })
  return h('div', { className: 'afm-countdown' },
    h('span', null, paused ? t('aPaused') : t('aExpiry', { time })),
    answerable && h('button', {
      type: 'button', className: 'afm-btn', disabled: busy || paused, onClick: () => answer('extend'),
    }, extension),
    answerable && h('button', {
      type: 'button', className: 'afm-btn', disabled: busy, onClick: () => answer(paused ? 'resume' : 'pause'),
    }, t(paused ? 'aResume' : 'aPause')))
}

function PendingCard({ item, rpc, sessionId, t, refresh, expanded, catalog }) {
  const { stage, approvalId, answerable, remainingSec, action } = item
  const manual = stage === 'manual'
  const queued = stage === 'queued'
  const [override, setOpen] = React.useState()
  const open = override ?? expanded
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')

  async function answer(decision) {
    if (!answerable || busy) return
    const timing = ['pause', 'resume', 'extend'].includes(decision)
    setBusy(true)
    setError('')
    try {
      const { ok } = await rpc.answerPending({ sessionId, approvalId, decision })
      if (!ok || timing) setBusy(false)
      if (!ok) setError(timing ? 'aTimerFailed' : 'aClosed')
    } catch {
      setBusy(false)
      setError(timing ? 'aTimerFailed' : 'aFailed')
    }
    refresh()
  }

  function keydown(event) {
    if (!manual || !answerable || event.defaultPrevented || event.ctrlKey || event.metaKey ||
        event.shiftKey || event.altKey || !['Enter', 'Escape'].includes(event.key)) return
    if (event.target !== event.currentTarget) return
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
  const allow = item.category === 'visual' ? visualLabel(t, item.allowScope) : t('aAllow')
  const keys = t('aKeys', { allow: allow.toLowerCase() })
  return h('section', {
    className: 'afm-card afm-pending', 'data-stage': stage,
    ...(manual && { tabIndex: 0, 'aria-label': title, onKeyDown: keydown }),
  },
  h('div', { className: 'afm-pending-head' },
    h('span', { className: 'afm-pending-title' }, h('i', { 'aria-hidden': true }), title),
    manual ? h(ManualTimer, { item, t, busy, answer })
      : h('button', {
        type: 'button', className: 'afm-btn', 'aria-expanded': open, onClick: () => setOpen(!open),
      }, t(open ? 'aCollapse' : toggle))),
  !open && !manual && !queued && h('div', { className: 'afm-pending-summary afm-muted' },
    action.justification?.replace(/\s+/g, ' ').trim() || action.summary),
  (open || manual) && h('div', { className: 'afm-pending-body' },
    manual && h('div', { className: 'afm-reason' },
      h('strong', null, effort ? name + ' · ' + effort.name : name),
      h('div', null, item.rationale || t('aUnconfirmed')),
      item.nextStep && h('div', null, t('aAdvice', { text: item.nextStep }))),
    h(ReviewAction, { row: item, rpc, sessionId, t }),
    error && h('div', { className: 'afm-err', role: 'alert' }, t(error))),
  (open || manual) && answerable && h('div', { className: 'afm-pending-actions' },
    h('span', { className: 'afm-muted' }, manual
      ? h(React.Fragment, null, h('span', { className: 'afm-keys' }, keys),
        h('span', { className: 'afm-focus' }, t('aFocus')))
      : t('aEarly')),
    h('button', {
      type: 'button', className: 'afm-btn', disabled: busy, onClick: () => answer('rejected'),
    }, t('aReject')),
    h('button', {
      type: 'button', className: 'afm-btn afm-primary', disabled: busy, onClick: () => answer('allowed-once'),
    }, allow)))
}
