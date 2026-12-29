import { React, h, models, GuardNotice } from './components.js'
import { ReviewAction, visualLabel } from './visual-preview.js'

function recordModel(row, catalog, t) {
  if (row.source === 'guard' || row.source === 'limit') return t('rNoModel')
  const model = catalog.get(row.model)
  const name = row.modelName && row.modelName !== row.model ? row.modelName : model?.name
  const effort = model?.efforts.find(option => option.id === row.effort)?.name
  return [name || t('rUnknownModel'), effort].filter(Boolean).join(' · ')
}

function duration(ms) {
  return ms > 0 && ms < 1000 ? ms + ' ms' : Number((ms / 1000).toFixed(2)) + ' s'
}

function Metrics({ row, model, t }) {
  const metric = (label, value, note) => h('div', { className: 'afm-metric' },
    h('span', { className: 'afm-muted' }, t(label)), h('strong', null, value), note && h('div', null, note))
  const { inputTokens, cacheReadTokens, outputTokens, totalTokens } = row.usage
  const reported = [inputTokens, cacheReadTokens, outputTokens, totalTokens].some(n => n != null)
  const tokens = reported ? t('rTokens', {
    input: inputTokens ?? '—', cache: cacheReadTokens ?? '—', output: outputTokens ?? '—',
  }) : t(row.calls ? 'rNoUsage' : 'rUnused')
  return h('div', { className: 'afm-metrics' },
    metric('rModel', model, !['guard', 'limit'].includes(row.source) &&
      [row.providerName, t('rFrom_' + row.modelSource)].filter(Boolean).join(' · ')),
    metric('rSource', t('rBy_' + row.source), t('rCalls', { n: row.calls }) +
      (row.toolCalls ? ' · ' + t('rTools', { n: row.toolCalls }) : '')),
    metric('rTime', t('rTotal', { n: duration(row.durationMs) }), t('rBreakdown', {
      queue: duration(row.queueMs), review: duration(row.reviewMs), manual: duration(row.manualMs),
    })),
    metric('rUsage', tokens, totalTokens != null && t('rTotal', { n: totalTokens + ' token' })))
}

function auditText(row) {
  const lines = []
  function append(source, keys, prefix = '') {
    for (const key of keys) {
      const value = source?.[key]
      if (value != null && value !== '') lines.push(prefix + key + ': ' + value)
    }
  }
  append(row, ['sessionId', 'rootSessionId', 'approvalId', 'ruleId', 'model', 'effort', 'createdAt'])
  append(row.fault, ['stage', 'code', 'status', 'message'], 'fault.')
  append(row.visual, ['imageCapturedAt', 'imageId', 'imageSource', 'snapshotId', 'staleReason', 'weaveToolsOffered'])
  if (row.toolNames?.length) lines.push('toolNames: ' + row.toolNames.join(', '))
  return lines.join('\n')
}

function Drawers({ row, t }) {
  const [active, setActive] = React.useState(null)
  const fields = ['reasoning', 'input', 'systemPrompt', 'rawOutput']
    .filter(key => row.capture === 'full' && row[key]?.trim())
  const visualSummary = row.capture === 'summary' && row.category === 'visual'
  const hint = visualSummary ? 'rVisualFullHint' : row.capture === 'full' ? 'rNoText' : 'rFullHint'
  return h('div', null,
    h('div', { className: 'afm-record-line' },
      [...fields, 'audit'].map(key => h('button', {
        key, type: 'button', className: 'afm-btn', 'aria-expanded': active === key,
        onClick: () => setActive(active === key ? null : key),
      }, t('rShow_' + key))),
      !fields.length && (visualSummary || row.calls > 0) && h('span', { className: 'afm-muted' }, t(hint))),
    active && h('pre', { className: 'afm-record-text' }, active === 'audit' ? auditText(row) : row[active]))
}

function RecordDetail({ rpc, sessionId, approvalId, model, t }) {
  const [row, setRow] = React.useState()
  const [retry, setRetry] = React.useState(0)
  React.useEffect(() => {
    let current = true
    rpc.getRecord({ sessionId, approvalId }).then(
      result => { if (current) setRow(result) },
      () => { if (current) setRow(null) })
    return () => { current = false }
  }, [rpc, sessionId, approvalId, retry])
  if (!row) return h('div', { className: 'afm-body afm-record-detail', role: 'status' },
    row === undefined ? t('rLoading') : h('div', { className: 'afm-record-line' }, t('rFailed'),
      h('button', { type: 'button', className: 'afm-btn', onClick: () => {
        setRow(undefined)
        setRetry(retry + 1)
      } }, t('rRetry'))))
  return h('div', { className: 'afm-body afm-record-detail' },
    (row.risk || row.authorization) && h('div', { className: 'afm-record-line' },
      row.risk && h('span', { className: 'afm-record-tag' }, t('rRisk_' + row.risk)),
      row.authorization && h('span', { className: 'afm-record-tag' }, t('rAuth_' + row.authorization))),
    row.source === 'guard' ? h(GuardNotice, { item: row, t }) : h(React.Fragment, null,
      row.rationale && h('div', null,
        h('strong', null, t(row.reviewSource ? 'rHandoff' : 'rRationale'),
          row.reviewSource && ' · ' + t('rBy_' + row.reviewSource)),
        h('div', { className: 'afm-record-reason' }, row.rationale)),
      row.nextStep && h('div', null, h('strong', null, t('rAdvice')), h('div', null, row.nextStep))),
    h(ReviewAction, { row, rpc, sessionId, copy: true, t }),
    h(Metrics, { row, model, t }), h(Drawers, { row, t }))
}

function RecordCard({ row, model, t, rpc, sessionId, open, toggle }) {
  const allowed = row.decision === 'allowed-once'
  const badge = row.source === 'manual' ? (allowed ? 'rManualAllow' : 'rManualReject')
    : row.source === 'model' ? (allowed ? 'rAllow' : 'rReject') : 'rBy_' + row.source
  const tone = allowed ? 'ok' : row.source === 'guard' ? 'danger' : 'warn'
  const date = new Date(row.createdAt)
  // 旧记录可能直接用截断的参数 JSON 作摘要，原文仍可在详情中查看。
  const summary = row.summary.startsWith('{"') ? row.tool : row.summary
  return h('article', { className: 'afm-card afm-record' },
    h('button', { type: 'button', className: 'afm-head afm-record-head', 'aria-expanded': open, onClick: toggle },
      h('span', { className: 'afm-record-line' },
        h('span', { className: 'afm-record-tag', 'data-tone': tone }, t(badge)),
        row.category === 'visual' && h('span', { className: 'afm-record-tag' }, visualLabel(t, 'scope_' + row.allowScope)),
        row.sessionId !== row.rootSessionId && h('span', { className: 'afm-record-tag', 'data-tone': 'agent' }, t('rAgent')),
        h('span', { className: 'afm-record-summary', title: summary }, summary),
        h('time', { className: 'afm-muted', title: date.toLocaleString(t.lang) },
          duration(row.durationMs) + ' · ' + date.toLocaleTimeString(t.lang, { hour12: false }))),
      h('span', { className: 'afm-muted' },
        [row.tool, model, t('rCalls', { n: row.calls })].filter(Boolean).join(' · '))),
    open && h(RecordDetail, { rpc, sessionId, approvalId: row.approvalId, model, t }))
}

function SessionRecords({ bridge: { rpc }, sessionId, state, t }) {
  const [query, setQuery] = React.useState({ filter: 'all', cursor: 0 })
  const [page, setPage] = React.useState({ items: [] })
  const [status, setStatus] = React.useState('loading')
  const [open, setOpen] = React.useState(null)
  const catalog = React.useMemo(() => new Map(models(state?.catalog || []).map(m => [m.id, m])), [state?.catalog])
  const load = (filter, cursor = 0) => {
    if (!cursor) {
      setOpen(null)
      setPage(previous => ({ items: [], counts: previous.counts }))
    }
    setStatus('loading')
    setQuery({ filter, cursor })
  }
  React.useEffect(() => {
    let current = true
    rpc.listRecords({ sessionId, ...query }).then(result => {
      if (!current) return
      setPage(previous => {
        if (!query.cursor) return result
        // 翻页期间可能写入新记录，后续页会再次包含上一页的末条记录。
        const seen = new Set(previous.items.map(row => row.approvalId))
        return { ...result, items: [...previous.items, ...result.items.filter(row => !seen.has(row.approvalId))] }
      })
      setStatus('ready')
    }, () => { if (current) setStatus('error') })
    return () => { current = false }
  }, [rpc, sessionId, query])

  return h('section', { className: 'afm afm-records', 'aria-label': t('rTitle') },
    h('div', { className: 'afm-record-line afm-record-filters' },
      ['all', 'rejected', 'manual'].map(filter => h('button', {
        type: 'button', key: filter, className: 'afm-btn', 'aria-pressed': query.filter === filter,
        onClick: () => load(filter),
      }, t('rFilter_' + filter, { n: page.counts?.[filter] ?? '—' }))),
      h('button', { type: 'button', className: 'afm-btn', onClick: () => load(query.filter) }, t('rRefresh'))),
    page.items.map(row => h(RecordCard, {
      key: row.approvalId, row, model: recordModel(row, catalog, t), t, rpc, sessionId,
      open: open === row.approvalId, toggle: () => setOpen(open === row.approvalId ? null : row.approvalId),
    })),
    status === 'error' ? h('div', { role: 'alert', className: 'afm-record-line' }, t('rFailed'),
      h('button', { type: 'button', className: 'afm-btn', onClick: () => load(query.filter, query.cursor) }, t('rRetry')))
      : status === 'loading' || !page.items.length ? h('div', { role: 'status', className: 'afm-muted' },
        t(status === 'loading' ? 'rLoading' : query.filter === 'all' ? 'rEmpty' : 'rNoMatch'))
        : page.nextCursor != null && h('button', {
          type: 'button', className: 'afm-btn', onClick: () => load(query.filter, page.nextCursor),
        }, t('rMore')))
}

export function RecordsView({ bridge, state, t, sessionId }) {
  return h(SessionRecords, { key: sessionId, bridge, state, t, sessionId })
}
