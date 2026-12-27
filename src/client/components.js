import * as ReactLibrary from 'react'

export const React = ReactLibrary

export const h = React.createElement

export function Icon({ size = 20 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true,
    fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
  }, h('path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z M9 12l2 2 4-4' }))
}

export function hasProviderSuffix(name, provider) {
  const suffix = name.match(/\(([^()]+)\)\s*$/)?.[1]
  const normalize = text => text.trim().toLowerCase().replace(/[\s_-]+/g, '-')
  return !!(provider && suffix && normalize(suffix) === normalize(provider))
}

export function models(catalog) {
  return catalog.flatMap(provider => provider.models.map(model => ({
    ...model, id: provider.id + '/' + model.id, providerName: provider.name,
    label: provider.name && !hasProviderSuffix(model.name, provider.name)
      ? model.name + ' (' + provider.name + ')' : model.name,
  })))
}

export function modelName(catalog, id, fallback) {
  return models(catalog).find(model => model.id === id)?.name || fallback
}

export function Action({ action, t, copy }) {
  const [feedback, setFeedback] = React.useState('')
  const timer = React.useRef()
  React.useEffect(() => () => clearTimeout(timer.current), [])
  const operation = action.command || action.params
  const hasTargets = action.targetPaths?.length > 0
  const access = action.requestedMode && t(action.requestedMode === 'workspace-write' ? 'sWorkspace' : 'sFullAccess')
  const directory = action.workdir || action.cwd
  async function copyAction(event) {
    const clipboard = event.currentTarget.ownerDocument.defaultView.navigator.clipboard
    try {
      await clipboard.writeText(operation || action.summary)
      setFeedback('copied')
    } catch {
      setFeedback('copyFailed')
    }
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setFeedback(''), 2400)
  }
  return h('div', { className: 'afm-action' },
    h('div', { className: 'afm-action-title' },
      h('strong', null, [t(operation ? 'operation' : 'summary'), action.tool,
        access && t('requestedAccess', { level: access })].filter(Boolean).join(' · ')),
      copy && h('button', { type: 'button', className: 'afm-btn', onClick: copyAction }, t(feedback || 'copy'))),
    action.targetPaths?.map((file, index) => h('div', { key: index }, t('targetPath'), ' ', h('code', null, file))),
    !hasTargets && h('pre', null, operation || action.summary),
    (action.command || hasTargets) && action.params && h('details', null,
      h('summary', null, t(action.command ? 'options' : 'parameters')), h('pre', null, action.params)),
    directory && h('div', null, t('directory'), ' ', h('code', null, directory)),
    action.justification && h('div', { className: 'afm-muted' }, t('justification'), ' ', action.justification))
}

export function GuardNotice({ item, t }) {
  const { ruleId, rationale, nextStep, notified } = item
  const reason = rationale || (ruleId && t(ruleId))
  const advice = nextStep || (ruleId && t(ruleId + 'Advice'))
  return h('div', { className: 'afm-guard', role: 'status' },
    h('strong', null, t('blocked')),
    reason && h('div', null, reason),
    advice && h('div', null, h('b', null, t(notified ? 'notified' : 'advice')), ' ', advice))
}
