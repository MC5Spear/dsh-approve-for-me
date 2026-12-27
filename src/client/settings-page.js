import { React, h, models, modelName, Icon } from './components.js'
import { resolveVisualModel } from '../core/visual-policy.js'

function changedFields(value, base) {
  return Object.entries(value).reduce((total, [key, current]) => {
    if (current && typeof current === 'object' && !Array.isArray(current)) {
      return total + changedFields(current, base[key])
    }
    return total + Number(JSON.stringify(current) !== JSON.stringify(base[key]))
  }, 0)
}

function validLimit(n, min = 1) {
  return Number.isSafeInteger(n) && n >= min
}

function invalidField({ fallback, manual, reviewer, concurrency, records }) {
  if (fallback === 'ask' && manual.timeoutSec !== null) {
    if (!validLimit(manual.timeoutSec)) return 'sManualTimeout'
    if (!validLimit(manual.extendSec)) return 'sManualExtend'
  }
  if (!validLimit(reviewer.timeoutSec)) return 'sTimeout'
  if (concurrency.max !== null && !validLimit(concurrency.max)) return 'sMax'
  if (!validLimit(concurrency.perTaskMax, 2)) return 'sTaskMax'
  if (concurrency.models.some(row => !validLimit(row.max))) return 'sLimits'
  if (records.keepSessions !== null && !validLimit(records.keepSessions)) return 'sKeep'
}

// DSH 按组保存。隐藏输入框时只还原无效值，保留同组中已填写的有效改动。
function restoreHiddenLimits(value, base) {
  const { timeoutSec, extendSec } = value.manual
  if (value.fallback === 'ask' && timeoutSec !== null) return value
  return { ...value, manual: {
    timeoutSec: timeoutSec === null || validLimit(timeoutSec) ? timeoutSec : base.manual.timeoutSec,
    extendSec: validLimit(extendSec) ? extendSec : base.manual.extendSec,
  } }
}

function Group({ title, summary, initial = false, children }) {
  const [open, setOpen] = React.useState(initial)
  return h('section', { className: 'afm-card' },
    h('button', { className: 'afm-head', type: 'button', 'aria-expanded': open, onClick: () => setOpen(!open) },
      h('span', { 'aria-hidden': true }, open ? '▾' : '▸'), h('strong', null, title),
      h('span', { className: 'afm-muted', title: summary }, summary)),
    open && h('div', { className: 'afm-body' }, children))
}

function ModelHelp({ t }) {
  const [open, setOpen] = React.useState(false)
  return h('span', { className: 'afm-help' },
    h('button', {
      type: 'button', 'aria-label': t('sDataTitle'), 'aria-expanded': open,
      onClick: () => setOpen(!open), onBlur: () => setOpen(false),
      onKeyDown(event) {
        if (event.key === 'Escape' && open) {
          event.stopPropagation()
          setOpen(false)
        }
      },
    }, '?'),
    open && h('span', { role: 'note' }, h('strong', null, t('sDataTitle')), t('sData')))
}

function numberInput(t, label, value, set, unit, { min = 1, unlimited = false } = {}) {
  const valid = (unlimited && value === null) || validLimit(value, min)
  return h('div', { className: 'afm-numeric' },
    h('input', {
      type: 'number', min, step: 1, value: value ?? '', placeholder: unlimited ? t('sUnlimited') : '',
      'aria-label': t(label), 'aria-invalid': !valid,
      onChange: ({ target }) => set(target.value === ''
        ? (unlimited && !target.validity.badInput ? null : '') : Number(target.value)),
    }), unit && t(unit),
    unlimited && h('button', {
      type: 'button', className: 'afm-btn', disabled: value === null, onClick: () => set(null),
    }, t('sClear')))
}

function modelSelect(t, list, label, value, set, used = []) {
  function choose({ target }) {
    if (!used.includes(target.value)) set(target.value)
  }
  const selected = list.find(item => item.id === value)
  return h('select', { 'aria-label': t(label), title: selected?.label, value, onChange: choose },
    label === 'sModel' && h('option', { value: '' }, t('sFollow')),
    label === 'sVisualModel' && h('option', { value: '' }, t('sNoVisualModel')),
    value && !selected && h('option', { value }, t('sUnavailable')),
    list.map(({ id, label }) => h('option', { key: id, value: id, disabled: id !== value && used.includes(id) }, label)))
}

function effortSelect(t, list, { model, effort = '' }, set, label = 'sEffort') {
  const rule = label === 'sRuleEffort'
  const efforts = list.find(item => item.id === model)?.efforts ?? []
  return h('select', {
    'aria-label': t(label), value: effort,
    disabled: !effort && (rule ? efforts.length === 0 : efforts.length < 2),
    onChange: event => set(event.target.value),
  }, h('option', { value: '' }, t(rule ? 'cAuto' : 'sEffortAuto')),
  effort && !efforts.some(item => item.id === effort) && h('option', { value: effort }, t('sEffortUnavailable')),
  efforts.map(({ id, name }) => h('option', { key: id, value: id }, rule ? name : t('sEffortName', { name }))))
}

function Rules({ t, list, rows, change, limits = false }) {
  const title = limits ? 'sLimits' : 'sRules'
  const used = rows.map(row => limits ? row.model : row.parent)
  const next = list.find(item => !used.includes(item.id))
  function add() {
    const model = next.id
    change([...rows, limits ? { model, max: 1 } : { parent: model, model, effort: '' }])
  }
  return h('div', { className: 'afm-sfield afm-rules' },
    h('div', { className: 'afm-rule-title' },
      h('strong', null, t(title)),
      h('button', { type: 'button', className: 'afm-btn', disabled: !next, onClick: add }, t(limits ? 'sAddLimit' : 'sAddRule'))),
    h('div', { className: 'afm-muted' }, t(list.length ? (limits ? 'sLimitHelp' : 'sRuleHelp') : 'sNoModels')),
    rows.map((row, index) => {
      const patch = fields => change(rows.map((entry, i) => i === index ? { ...entry, ...fields } : entry))
      return h('div', { className: 'afm-rule', key: index },
        !limits && h('label', null, t('sParent'), modelSelect(t, list, 'sParent', row.parent, parent => patch({ parent }), used)),
        h('label', null, t('sTarget'), modelSelect(t, list, 'sTarget', row.model, model => patch(
          limits ? { model } : { model, effort: '' }), limits ? used : [])),
        limits ? numberInput(t, 'sLimits', row.max, max => patch({ max }), 'sReviews')
          : h('label', null, t('sRuleEffort'), effortSelect(t, list, row, effort => patch({ effort }), 'sRuleEffort')),
        h('button', {
          className: 'afm-btn afm-delete', type: 'button', onClick: () => change(rows.filter((_, i) => i !== index)),
        }, t('sDelete')))
    }))
}

function SettingGroups({ t, value, change, state }) {
  const { catalog, selection, executionModel, visualWeaveAvailable } = state
  const { manual, reviewer, trigger, ui, concurrency, records, visual } = value
  const list = models(catalog)
  const supportsImage = id => list.find(item => item.id === id)?.supportsImage === true
  const resolved = resolveVisualModel(value, executionModel || (selection.source === 'execution' ? selection.model : ''),
    selection.source === 'session' ? selection : undefined, supportsImage)
  const visualModel = list.find(item => item.id === resolved.model)
  const canSee = visualModel?.supportsImage === true
  const patch = (group, fields) => change({ [group]: { ...value[group], ...fields } })
  const update = (group, key) => next => group ? patch(group, { [key]: next }) : change({ [key]: next })
  const row = (title, help, control) => h('div', { className: 'afm-sfield' },
    h('div', { className: 'afm-caption' }, h('strong', null, t(title)),
      title === 'sParallel' && h('span', { className: 'afm-experiment' }, t('sExperiment')),
      help && h('div', { className: 'afm-muted' }, t(help))), control)
  const toggle = (title, checked, set) => row(title, title + 'Help', h('button', {
    role: 'switch', type: 'button', className: 'afm-switch', 'aria-label': t(title),
    'aria-checked': checked, onClick: () => set(!checked),
  }, h('span')))
  const segment = (title, current, set, options, help, disabled = []) => row(title, help,
    h('div', { className: 'afm-segment', role: 'group', 'aria-label': t(title) },
      Object.entries(options).map(([id, key]) => h('button', {
        key: id, type: 'button', 'aria-pressed': current === id, disabled: disabled.includes(id), onClick: () => set(id),
      }, t(key)))))
  const fallback = { reject: 'sReject', ask: 'sAsk' }
  const cardStyle = { compact: 'sCompact', expanded: 'sExpanded' }
  const escalation = { 'workspace-write': 'sWorkspace', 'danger-full-access': 'sFullAccess' }
  const language = { auto: 'sAuto', zh: 'sChinese', en: 'sEnglish' }
  const notify = { all: 'sAll', reject: 'sRejections', off: 'sOff' }
  const capture = { off: 'sBasic', summary: 'sSummary', full: 'sFull' }
  const modes = { session: 'sSession', batch: 'sBatch', 'per-action': 'sPerAction' }
  const policies = { follow: 'sVisualFollow', prefer: 'sVisualPrefer', fallback: 'sVisualFallback' }
  const group = (title, summary, ...children) => h(Group, {
    title: t(title), summary: summary.filter(Boolean).join(' · '), initial: title === 'sCore',
  }, ...children)
  return h(React.Fragment, null,
    group('sCore', [t(value.enabled ? 'sOn' : 'sPaused'),
      reviewer.model ? modelName(catalog, reviewer.model, t('sUnavailable')) : t('sExecution'),
      t(fallback[value.fallback]), reviewer.timeoutSec && t('sTime', { n: reviewer.timeoutSec })],
    toggle('sEnabled', value.enabled, update(null, 'enabled')),
    h('div', { className: 'afm-sfield afm-model' },
      h('strong', null, t('sModel'), h(ModelHelp, { t })),
      h('div', { className: 'afm-pair' },
        modelSelect(t, list, 'sModel', reviewer.model, model => patch('reviewer', { model, effort: '' })),
        effortSelect(t, list, reviewer, update('reviewer', 'effort'))),
      h('div', { className: 'afm-muted' }, t('sModelHelp'))),
    segment('sFallback', value.fallback, update(null, 'fallback'), fallback, 'sFallbackHelp'),
    value.fallback === 'ask' && h('div', { className: 'afm-manual' },
      row('sManualTimeout', 'sManualTimeoutHelp',
        numberInput(t, 'sManualTimeout', manual.timeoutSec, update('manual', 'timeoutSec'),
          manual.timeoutSec === null ? null : 'sSeconds', { unlimited: true })),
      manual.timeoutSec !== null && row('sManualExtend', 'sManualExtendHelp',
        numberInput(t, 'sManualExtend', manual.extendSec, update('manual', 'extendSec'), 'sSeconds'))),
    row('sTimeout', 'sTimeoutHelp', numberInput(t, 'sTimeout', reviewer.timeoutSec, update('reviewer', 'timeoutSec'), 'sSeconds'))),

    group('sScope', [t(cardStyle[ui.cardStyle]), t(trigger.subagents ? 'sWithSubs' : 'sMainOnly'),
      t('sAccessLimit', { level: t(escalation[value.allowEscalationTo]) })],
    segment('sStyle', ui.cardStyle, update('ui', 'cardStyle'), cardStyle, 'sStyleHelp'),
    toggle('sSubagents', trigger.subagents, update('trigger', 'subagents')),
    toggle('sShare', reviewer.allowShareReads, update('reviewer', 'allowShareReads')),
    segment('sEscalation', value.allowEscalationTo, update(null, 'allowEscalationTo'), escalation, 'sEscalationHelp')),

    group('sVisual', [t(modes[visual.mode]), t(policies[visual.modelPolicy])],
    h('div', { className: 'afm-vision-settings' },
      segment('sVisualMode', visual.mode, update('visual', 'mode'), modes, 'sVisualModeHelp',
        canSee ? [] : ['batch', 'per-action']),
      h('div', { className: 'afm-vision-status', role: 'status' },
        visualModel && h('strong', null, t('sVisualResolved', { model: visualModel.label }), ' · ',
          t(canSee ? 'sImageYes' : 'sImageNo')),
        !canSee && visual.mode !== 'session' && h('div', null, t(value.fallback === 'ask' ? 'sImageAsk' : 'sImageReject')),
        !canSee && h('div', null, t(visualModel ? 'sImageHint' : 'sUnknownHint'))),
      segment('sVisualPolicy', visual.modelPolicy, update('visual', 'modelPolicy'), policies,
        policies[visual.modelPolicy] + 'Help'),
      visual.modelPolicy !== 'follow' && h('div', { className: 'afm-pair afm-vision-pair' },
        modelSelect(t, list.map(item => ({
          ...item, label: t(item.supportsImage ? 'sImageYes' : 'sImageNo') + ' · ' + item.label,
        })), 'sVisualModel', visual.model, model => patch('visual', { model, effort: 'auto' })),
        effortSelect(t, list, { ...visual, effort: visual.effort === 'auto' ? '' : visual.effort },
          effort => patch('visual', { effort: effort || 'auto' }), 'sVisualEffort')),
      visualWeaveAvailable === true && toggle('sBorrow', visual.borrowVisualWeave, update('visual', 'borrowVisualWeave')),
      h('div', { className: 'afm-visual-notes afm-muted' },
        ['sVisualInputs', 'sVisualCost', 'sVisualTime', 'sVisualPrivacy', 'sVisualExit'].map(key =>
          h('div', { key }, t(key)))))),

    group('sConcurrency', [t('sGlobal', { n: concurrency.max ?? t('sUnlimited') }),
      concurrency.allowParallelTask ? t('sParallelCount', { n: concurrency.perTaskMax }) : t('sSerial'),
      t('sRuleCount', { n: reviewer.modelRules.length, m: concurrency.models.length })],
    row('sMax', 'sMaxHelp', numberInput(t, 'sMax', concurrency.max, update('concurrency', 'max'), 'sReviews', { unlimited: true })),
    toggle('sParallel', concurrency.allowParallelTask, allowParallelTask => patch('concurrency', {
      allowParallelTask, perTaskMax: validLimit(concurrency.perTaskMax, 2) ? concurrency.perTaskMax : 2,
    })),
    concurrency.allowParallelTask && h('div', { className: 'afm-parallel' },
      h('div', { role: 'note' }, t('sRisk')),
      row('sTaskMax', null, numberInput(t, 'sTaskMax', concurrency.perTaskMax, update('concurrency', 'perTaskMax'), 'sReviews', { min: 2 }))),
    h(Rules, { t, list, rows: reviewer.modelRules, change: update('reviewer', 'modelRules') }),
    h(Rules, { t, list, limits: true, rows: concurrency.models, change: update('concurrency', 'models') })),

    group('sRecords', [t(language[ui.language]), t(notify[value.notify]), t(capture[records.capture])],
    segment('sLanguage', ui.language, update('ui', 'language'), language),
    segment('sNotify', value.notify, update(null, 'notify'), notify),
    segment('sCapture', records.capture, update('records', 'capture'), capture, 'sCaptureHelp'),
    row('sKeep', 'sKeepHelp', numberInput(t, 'sKeep', records.keepSessions, update('records', 'keepSessions'), 'sSessions', { unlimited: true }))))
}

function failureNotice(prefix, error) {
  const message = typeof error?.message === 'string' ? error.message.trim().split(/[\r\n]/, 1)[0] : ''
  if (!message || /^at\s/.test(message)) return { key: prefix + 'Failed' }
  const reason = message.length <= 160 ? message : message.slice(0, 159).replace(/[\uD800-\uDBFF]$/, '') + '…'
  return { key: prefix + 'Reason', reason }
}

function RepairMode({ bridge, t, refresh }) {
  const [busy, setBusy] = React.useState(false)
  const [failure, setFailure] = React.useState(null)
  async function repair() {
    setBusy(true)
    setFailure(null)
    try {
      const result = await bridge.rpc.repairAccessMode({})
      if (!result.ok) setFailure(failureNotice('sRepair', result))
      await refresh()
    } catch (error) {
      setFailure(failureNotice('sRepair', error))
    } finally {
      setBusy(false)
    }
  }
  return h('div', { className: 'afm-repair' },
    h('div', null, h('strong', null, t('sMissing')), h('div', { className: 'afm-muted' }, t('sMissingHelp'))),
    h('button', { type: 'button', className: 'afm-btn', disabled: busy, onClick: repair }, t(busy ? 'sRepairing' : 'sRepair')),
    failure && h('div', { className: 'afm-err', role: 'alert' }, t(failure.key, failure)))
}

export function SettingsPage({ bridge, state, t, refresh, revision, failed }) {
  const page = React.useRef(null)
  const form = bridge.useForm()
  const [edit, setEdit] = React.useState(null)
  const [saving, setSaving] = React.useState(false)
  const [notice, setNotice] = React.useState({})
  const value = edit?.value ?? state.config
  const dirty = edit ? changedFields(edit.value, edit.base) : 0
  const invalid = value && invalidField(value)
  const ready = form.status === 'ready' && form.revision !== undefined
  const current = (edit?.revision ?? revision) === form.revision
  const canSave = dirty && !saving && ready && current && form.writable && !invalid

  function change(fields) {
    const base = edit?.base ?? state.config
    const next = restoreHiddenLimits({ ...value, ...fields }, base)
    setNotice({})
    setEdit(changedFields(next, base) ? { value: next, base, revision: edit?.revision ?? revision } : null)
  }
  function discard() {
    setEdit(null)
    setNotice({})
  }
  async function save() {
    if (!canSave) return
    setSaving(true)
    setNotice({})
    try {
      await bridge.save(value, edit.base, edit.revision)
      setEdit(null)
      setNotice({ key: 'sSaved' })
    } catch (error) {
      if (error?.code === 'settings/conflict') setNotice({ key: 'sConflict' })
      else if (/overridden by a (?:home|global) patch or command-line overlay/i.test(error?.message || '')) {
        setNotice({ key: 'sSaveOverridden' })
      } else setNotice(failureNotice('sSave', error))
    } finally {
      setSaving(false)
    }
  }
  React.useEffect(() => {
    if (notice.key !== 'sSaved') return
    const timer = setTimeout(() => setNotice({}), 2600)
    return () => clearTimeout(timer)
  }, [notice])
  React.useEffect(() => {
    const doc = page.current.ownerDocument
    function onKey(event) {
      if (event.defaultPrevented || event.altKey || event.shiftKey || event.isComposing ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return
      if (page.current.closest('[hidden], [inert], [aria-hidden="true"]')) return
      event.preventDefault()
      if (!event.repeat) void save()
    }
    doc.addEventListener('keydown', onKey)
    return () => doc.removeEventListener('keydown', onKey)
  })

  let problem
  if (form.status === 'unavailable' || (ready && !form.writable)) problem = t('sReadOnly')
  else if (failed) problem = t('sRefreshFailed')
  else if (!ready || (!current && !dirty)) problem = t('sSyncing')
  else if (!current && !saving) problem = t('sConflict')
  else if (invalid) problem = t('sInvalid', { label: t(invalid), min: invalid === 'sTaskMax' ? 2 : 1 })
  else if (notice.key && notice.key !== 'sSaved') problem = t(notice.key, notice)
  const status = saving ? 'sSaving' : dirty ? 'sDirty' : notice.key || 'sSynced'
  return h('div', { className: 'afm afm-settings', ref: page },
    h('header', { className: 'afm-intro' },
      h('span', null, h(Icon, { size: 22 })),
      h('div', null, h('strong', null, t('sTitle')), h('div', { className: 'afm-muted' }, t('sIntro')))),
    state.missingMode === true && !failed && h(RepairMode, { bridge, t, refresh }),
    value ? h('fieldset', { disabled: saving || !ready || !form.writable || (!current && !dirty) },
      h(SettingGroups, { t, value, change, state }))
      : h('div', { className: 'afm-err', role: 'alert' }, t('sBadConfig')),
    value && h('footer', { className: 'afm-save' },
      h('div', { role: 'status', className: 'afm-message', 'data-status': status },
        problem && h('div', { className: problem === t('sSyncing') ? 'afm-muted' : 'afm-err' }, problem),
        (!problem || dirty > 0) && h('span', null, t(status, { n: dirty }))),
      dirty > 0 && h('div', { className: 'afm-actions' },
        h('button', { className: 'afm-btn', type: 'button', disabled: saving, onClick: discard }, t('sDiscard')),
        h('button', {
          className: 'afm-btn afm-primary', type: 'button', disabled: !canSave,
          'aria-keyshortcuts': 'Control+s Meta+s', onClick: save,
        }, t('sSave')))))
}
