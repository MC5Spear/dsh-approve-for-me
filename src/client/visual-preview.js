import { React, h, Action } from './components.js'

const labels = {
  session: ['允许本会话', 'Allow for this session'],
  batch: ['允许本批', 'Allow this batch'],
  once: ['允许一次', 'Allow once'],
  scope_session: ['视觉审批 · 本会话', 'Visual review · Session'],
  scope_batch: ['视觉审批 · 本批', 'Visual review · Batch'],
  scope_once: ['视觉审批 · 单次', 'Visual review · One action'],
  original: ['原图', 'Original'],
  annotated: ['标点图', 'Annotated'],
  crop: ['局部放大', 'Close-up'],
  enlarge: ['查看大图', 'Enlarge image'],
  close: ['关闭', 'Close'],
  loading: ['正在加载截图…', 'Loading screenshot…'],
  failed: ['暂时无法查看截图。', 'The screenshot is unavailable.'],
  noImage: ['本次审批未附截图', 'No screenshot was attached to this review.'],
  details: ['查看操作详情', 'Operation details'],
}

export function visualLabel(t, key) {
  return labels[key][t.lang === 'zh' ? 0 : 1]
}

function ImagePreview({ rpc, sessionId, approvalId, variant, t }) {
  const [src, setSrc] = React.useState()
  const [attempt, retry] = React.useReducer(n => n + 1, 0)
  const dialog = React.useRef()
  const label = visualLabel(t, variant)
  React.useEffect(() => {
    let current = true
    rpc.getVisualPreview({ sessionId, approvalId, variant }).then(
      ({ mediaType, base64 }) => { if (current) setSrc('data:' + mediaType + ';base64,' + base64) },
      () => { if (current) setSrc(null) })
    return () => { current = false }
  }, [rpc, sessionId, approvalId, variant, attempt])
  if (src === undefined) return h('span', { className: 'afm-muted', role: 'status' }, visualLabel(t, 'loading'))
  if (!src) return h('div', { className: 'afm-record-line afm-muted', role: 'status' },
    visualLabel(t, 'failed'), h('button', {
      type: 'button', className: 'afm-btn', onClick: () => { setSrc(undefined); retry() },
    }, t('rRetry')))
  const enlarge = visualLabel(t, 'enlarge')
  return h(React.Fragment, null,
    h('button', {
      type: 'button', className: 'afm-visual-thumb', 'aria-label': enlarge + ' · ' + label,
      title: enlarge, onClick: () => dialog.current.showModal(),
    }, h('img', { src, alt: label, onError: () => setSrc(null) })),
    h('dialog', {
      ref: dialog, className: 'afm-visual-dialog', 'aria-label': label,
      onClick: e => { if (e.target === e.currentTarget) dialog.current.close() },
    }, h('div', { className: 'afm-action-title' }, label,
      h('button', { type: 'button', className: 'afm-btn', onClick: () => dialog.current.close() }, visualLabel(t, 'close'))),
    h('img', { src, alt: label })))
}

function Screenshots({ row, rpc, sessionId, t }) {
  const variants = ['annotated', 'original', 'crop'].filter(key => row.visualPreview.some(v => v.variant === key))
  const [choice, choose] = React.useState()
  const variant = variants.includes(choice) ? choice : variants[0]
  return h(React.Fragment, null,
    variants.length > 1 && h('div', { className: 'afm-segment afm-visual-tabs' },
      variants.map(key => h('button', {
        type: 'button', key, 'aria-pressed': key === variant, onClick: () => choose(key),
      }, visualLabel(t, key)))),
    h(ImagePreview, { key: variant, rpc, sessionId, approvalId: row.approvalId, variant, t }))
}

export function ReviewAction({ row, rpc, sessionId, t, copy }) {
  const action = row.action || { summary: row.summary }
  if (row.category !== 'visual') return h(Action, { action, t, copy })
  const full = row.capture === 'full'
  const preview = (full || row.stage === 'manual') && row.visualPreview?.length > 0
  return h('div', { className: 'afm-visual' },
    h('strong', null, action.justification || action.summary),
    row.visual?.anchor && h('div', { className: 'afm-muted' }, row.visual.anchor),
    full && row.visual?.usedImages === false && h('div', { className: 'afm-muted' }, visualLabel(t, 'noImage')),
    preview && row.visual?.annotationSkippedReason && h('div', { className: 'afm-muted' }, row.visual.annotationSkippedReason),
    preview && h(Screenshots, { row, rpc, sessionId, t }),
    (action.command || action.params) && h('details', null,
      h('summary', null, visualLabel(t, 'details')),
      h(Action, { action: { ...action, justification: '', cwd: '' }, t, copy })))
}
