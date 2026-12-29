import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { Window } from 'happy-dom'
import React, { act } from 'react'
import * as zod from 'zod'
import { schemas } from '../typert.host.js'
import { normalizeConfig } from '../src/config.js'
import { formatAction } from '../src/core/action-format.js'

const window = new Window({ width: 420, height: 820 })
const { document } = window
Object.defineProperty(document.documentElement, 'clientWidth', { value: window.innerWidth })
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
after(() => window.close())

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const sessionId = 'root'
const model = 'vendor/private-route'
const catalog = [{ id: 'vendor', name: 'North', models: [
  { id: 'private-route', name: 'Flash', supportsImage: true, efforts: [{ id: 'think-lo', name: '快速' }, { id: 'think-hi', name: '细致' }] },
  { id: 'second', name: 'Pro', supportsImage: false, efforts: [] },
] }]
const action = { tool: 'shell', summary: 'Run a check', cwd: '/project', workdir: '/docs', command: 'node --check sample.js' }
const common = { sessionId, rootSessionId: sessionId, approvalId: 'req', model, modelName: 'Flash', providerName: 'North', effort: '' }
const review = {
  ...common, action, stage: 'reviewing', remainingSec: 173, queueAhead: 0, answerable: true,
  paused: false, unlimited: false, extendSec: 180,
}
const manual = { ...review, stage: 'manual', remainingSec: 300, rationale: '请确认写入位置。' }
const record = {
  ...common, capture: 'summary', createdAt: 1730386800000, tool: action.tool, summary: action.summary,
  decision: 'rejected', source: 'model', modelSource: 'execution', calls: 1, risk: 'medium', authorization: 'missing',
  rationale: '缺少路径授权。', durationMs: 1900, queueMs: 400, reviewMs: 1500, manualMs: 0,
  usage: { inputTokens: 670, cacheReadTokens: 510, cacheWriteTokens: 40, outputTokens: 73, totalTokens: 743 },
}
const recordPage = (row = record) => ({
  items: [row], nextCursor: null, counts: { all: 1, rejected: 1, manual: 0 },
})

function store(snapshot) {
  const listeners = new Set()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    update(patch) {
      snapshot = { ...snapshot, ...patch }
      for (const listener of listeners) listener()
    },
  }
}

// 只模拟宿主提供的服务。用发布入口加载插件，让 React 自己执行钩子和事件。
async function host(t, timers = { setTimeout, clearTimeout }) {
  const state = {
    config: normalizeConfig(), active: true, missingMode: false, catalog, executionModel: model, visualWeaveAvailable: false,
    selection: { model, effort: '', source: 'execution' }, concurrency: { running: 0, queued: 0 },
  }
  const locale = store({ active: 'zh' })
  const form = store({ status: 'ready', value: state.config, revision: 5, writable: true })
  const writes = []
  form.mutate = async (operations, revision) => {
    const ops = structuredClone(operations)
    writes.push({ ops, revision })
    if (revision !== form.getSnapshot().revision) return false
    const config = structuredClone(state.config)
    for (const { op, path, value } of ops) {
      assert.equal(op, 'set')
      const target = path.slice(0, -1).reduce((obj, key) => obj[key], config)
      target[path.at(-1)] = value
    }
    state.config = normalizeConfig(config)
    form.update({ value: state.config, revision: revision + 1 })
    return true
  }
  const handlers = {
    getState: () => state,
    setSessionModel: ({ model: selected, effort = '' }) => {
      state.selection = { model: selected || model, effort, source: selected ? 'session' : 'execution' }
      return { ok: true }
    },
    repairAccessMode: () => {
      state.missingMode = false
      return { ok: true, message: '' }
    },
    getPending: () => ({ items: [] }),
    answerPending: () => ({ ok: true }),
    listRecords: () => recordPage(),
    getRecord: () => ({ ...record, action }),
  }
  const calls = Object.fromEntries(Object.keys(schemas).map(method => [method, []]))
  const approveForMe = Object.fromEntries(Object.entries(schemas).map(([method, schema]) => [method, async args => {
    // 连被严格校验拒绝的调用也要计数，以免漏掉界面误发的操作。
    calls[method].push(structuredClone(args))
    const input = schema.input.parse(args)
    return { ok: true, value: schema.output.parse(await handlers[method](input)) }
  }]))
  const slots = new Map()
  let mounted = false
  const ctx = {
    locale, remote: {
      approveForMe,
      async $mount({ package: name, descriptors }) {
        assert.equal(name, pkg.name)
        assert.deepEqual(Array.from(descriptors, d => d.method).sort(), Object.keys(schemas).sort())
        mounted = true
        return () => { mounted = false }
      },
    },
    inject(services, apply) {
      assert.ok(services.includes('remote:approveForMe'))
      assert.ok(mounted)
      apply(ctx)
      return { dispose() { slots.clear() } }
    },
    slots: {
      inject: (_, register) => register(),
      register(options, component) {
        slots.set(options.name, { ...options, component })
        return () => slots.delete(options.name)
      },
    },
    configForms: { get(id) { assert.equal(id, 'approve-for-me'); return form } },
  }
  let entry
  window.__ModuleLoader__ = { load(registration) { entry = registration } }
  runInNewContext(source, {
    window, document, navigator: window.navigator, console, structuredClone,
    ...timers,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    ResizeObserver: window.ResizeObserver, HTMLElement: window.HTMLElement, Node: window.Node,
  })
  const plugin = entry.factory(id => {
    assert.ok(['react', 'zod'].includes(id), id)
    return id === 'react' ? React : zod
  })
  const uninstall = await plugin.apply(ctx)
  const container = document.body.appendChild(document.createElement('main'))
  const root = createRoot(container)
  t.after(async () => {
    await act(() => root.unmount())
    await uninstall()
    assert.equal(mounted, false)
    assert.equal(slots.size, 0)
    container.remove()
  })
  const projections = { permissions: { currentValue: 'auto-approve' }, modelSelection: { model: 'second' } }
  async function show(name, id = sessionId, copies = 1) {
    const slot = slots.get(name)
    assert.ok(slot, name)
    const useSessions = select => select({ byId: {
      other: { id: 'other', retainedBy: { mainView: 0 } }, current: { id, retainedBy: { mainView: 1 } },
    } })
    const props = name.startsWith('settings.') ? { close() {}, useSessions } : name === 'plugins.bundle.config' ? { view: 'page', useSessions } : {
      sessionId: id, useProjection: key => projections[key], useSession: select => select({ running: true }),
      useDocumentPortal: () => React.Fragment,
    }
    const elements = Array.from({ length: copies }, (_, key) =>
      React.createElement(slot.component, { key, ...props, ...slot.inject?.(id) }))
    await act(async () => root.render(elements))
  }
  return { entry, slots, show, state, calls, handlers, locale, form, writes, projections, container, ctx }
}

function button(label, parent = document) {
  const buttons = [...parent.querySelectorAll('button')]
  const result = buttons.find(node => label.test(node.textContent.trim()) || label.test(node.getAttribute('aria-label') || ''))
  assert.ok(result, `Missing ${label} among ${buttons.map(b => b.textContent).join(' | ')}`)
  return result
}
const click = async target => act(async () => (target instanceof RegExp ? button(target) : target).click())
const key = async (target, key, mods = {}) => act(async () => {
  target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods }))
})
const select = async (node, value) => act(async () => {
  node.value = value
  node.dispatchEvent(new window.Event('change', { bubbles: true }))
})
const numberField = label => document.querySelector(`input[type="number"][aria-label="${label}"]`)
const enterNumber = async (label, value) => act(async () => {
  const input = numberField(label)
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, String(value))
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
})

test('the web bundle registers settings, a matching icon and a labelled session view', async t => {
  const { entry, slots } = await host(t)
  assert.equal(entry.id, pkg.name)
  assert.equal(pkg.dsh.client.platform, 'web')
  const styles = Object.values(entry.meta().stylesheets)
  assert.ok(styles.some(item => item.text({}).length > 0))
  assert.equal(slots.get('settings.section').id, slots.get('settings.section.icon').id)
  assert.equal(slots.get('settings.section').label(), '自动审批')
  assert.equal(slots.get('plugins.bundle.config').key, pkg.name)
  assert.equal(slots.get('conversation.view').label(), '审查记录')
  assert.ok(!slots.has('conversation.input.permission') && !slots.has('conversation.input.model'))
})

test('settings save catalog IDs and unlimited concurrency in one revision-checked edit', async t => {
  const { show, container, writes, state } = await host(t)
  await show('settings.section')
  assert.doesNotMatch(container.textContent, /一键补入|private-route/)
  const groups = [...container.querySelectorAll('section > button[aria-expanded]')]
  assert.deepEqual(groups.map(header => header.getAttribute('aria-expanded')), ['true', 'false', 'false', 'false', 'false'])
  const [reviewer, effort] = container.querySelectorAll('select')
  assert.match(reviewer.textContent, /Flash \(North\)/)
  assert.ok(effort.disabled)
  await select(reviewer, model)
  assert.equal(effort.disabled, false)
  assert.match(effort.textContent, /细致/)
  await select(effort, 'think-hi')
  await click(/并发与模型规则/)
  await click(/设为不限/)
  assert.match(container.textContent, /3 项未保存/)
  await key(document, 's', { ctrlKey: true, shiftKey: true })
  assert.equal(writes.length, 0)
  await key(document, 's', { ctrlKey: true })
  assert.equal(writes.length, 1)
  assert.equal(writes[0].revision, 5)
  assert.deepEqual([...new Set(writes[0].ops.map(op => op.path[0]))].sort(), ['concurrency', 'reviewer'])
  assert.equal(state.config.reviewer.model, model)
  assert.equal(state.config.reviewer.effort, 'think-hi')
  assert.equal(state.config.concurrency.max, null)
  assert.match(container.textContent, /已保存/)
})

test('both settings entry points use the main session and refresh optional visual services without discarding edits', async t => {
  const tasks = new Set()
  const { show, calls, state, container, locale } = await host(t, {
    setTimeout(fn) { tasks.add(fn); return fn },
    clearTimeout(fn) { tasks.delete(fn) },
  })
  await show('plugins.bundle.config', 'selected')
  assert.equal(calls.getState.at(-1).sessionId, 'selected')
  await show('settings.section')
  assert.equal(calls.getState.at(-1).sessionId, sessionId)
  await click(/视觉自动审批（CUA）/)
  await click(/^按批（推荐）$/)
  const panel = container.querySelector('.afm-vision-settings')
  assert.equal(panel.querySelector('[role=switch]'), null)
  state.visualWeaveAvailable = true
  state.selection = { model: 'vendor/second', source: 'session', effort: '' }
  await act(async () => { for (const run of [...tasks]) run() })
  assert.equal(panel.querySelector('[role=switch]').getAttribute('aria-checked'), 'false')
  assert.match(panel.textContent, /使用视觉交织分析截图/)
  const batch = button(/^按批（推荐）$/, panel)
  assert.equal(batch.getAttribute('aria-pressed'), 'true')
  assert.equal(batch.disabled, true)
  assert.match(panel.textContent, /视觉审批会直接拒绝/)
  assert.match(container.textContent, /1 项未保存/)
  await act(async () => locale.update({ active: 'en' }))
  assert.match(panel.textContent, /Analyze screenshots with Visual Weave/)
})

test('manual limits keep valid drafts when hidden and restore the saved extension after unlimited waiting', async t => {
  const { show, state, writes } = await host(t)
  await show('settings.section')
  assert.equal(numberField('人工等待时限'), null)
  assert.equal(numberField('每次手动加时'), null)
  await click(/^交给人工决定$/)
  assert.equal(numberField('人工等待时限').value, '300')
  assert.equal(numberField('每次手动加时').value, '180')
  assert.match(document.querySelector('.afm-settings .afm-head').textContent, /审查限时 180 秒/)
  await enterNumber('人工等待时限', 42)
  await enterNumber('每次手动加时', 90)
  await click(/^直接拒绝$/)
  assert.equal(numberField('人工等待时限'), null)
  assert.equal(numberField('每次手动加时'), null)
  await click(/^交给人工决定$/)
  assert.equal(numberField('人工等待时限').value, '42')
  assert.equal(numberField('每次手动加时').value, '90')
  await click(/^设为不限$/)
  assert.equal(numberField('人工等待时限').value, '')
  assert.doesNotMatch(numberField('人工等待时限').parentElement.textContent, /秒/)
  assert.equal(numberField('每次手动加时'), null)
  await click(/^保存设置$/)
  assert.equal(writes.length, 1)
  assert.equal(state.config.fallback, 'ask')
  assert.deepEqual(state.config.manual, { timeoutSec: null, extendSec: 90 })
  await enterNumber('人工等待时限', 75)
  assert.match(numberField('人工等待时限').parentElement.textContent, /秒/)
  assert.equal(numberField('每次手动加时').value, '90')
  await click(/^直接拒绝$/)
  await key(document, 's', { ctrlKey: true })
  assert.equal(state.config.fallback, 'reject')
  assert.deepEqual(state.config.manual, { timeoutSec: 75, extendSec: 90 })
})

test('only visible manual fields block saving and hidden invalid values revert to the saved values', async t => {
  const { show, state, writes } = await host(t)
  state.config = normalizeConfig({ fallback: 'ask', manual: { timeoutSec: 84, extendSec: 37 } })
  await show('settings.section')
  await enterNumber('每次手动加时', 0)
  assert.ok(button(/^保存设置$/).disabled)
  await enterNumber('人工等待时限', '')
  assert.equal(numberField('每次手动加时'), null)
  await key(document, 's', { metaKey: true })
  assert.equal(writes.length, 1)
  assert.deepEqual(state.config.manual, { timeoutSec: null, extendSec: 37 })
  await enterNumber('人工等待时限', 84)
  await click(/^保存设置$/)
  await enterNumber('每次手动加时', '')
  await enterNumber('人工等待时限', -2)
  assert.ok(button(/^保存设置$/).disabled)
  await click(/^直接拒绝$/)
  await click(/^保存设置$/)
  assert.equal(writes.length, 3)
  assert.equal(state.config.fallback, 'reject')
  assert.deepEqual(state.config.manual, { timeoutSec: 84, extendSec: 37 })
  await click(/^交给人工决定$/)
  await enterNumber('人工等待时限', 1.5)
  assert.ok(button(/^保存设置$/).disabled)
})

test('model labels show a provider suffix once in settings, rules and the composer', async t => {
  const { show, container, state } = await host(t)
  state.catalog = structuredClone(catalog)
  state.catalog[0].models[0].name = 'Flash (North)'
  await show('settings.section')
  const reviewer = container.querySelector('select')
  await select(reviewer, model)
  assert.equal(reviewer.title, 'Flash (North)')
  assert.equal(reviewer.querySelector('option[value="vendor/private-route"]').textContent, 'Flash (North)')
  await click(/并发与模型规则/)
  await click(/添加规则/)
  assert.equal(container.querySelector('.afm-rule select').title, 'Flash (North)')
  await show('conversation.input.left')
  const trigger = container.querySelector('.afm-review-trigger')
  assert.match(trigger.title, /Flash \(North\) · /)
  assert.equal(trigger.querySelector('.afm-review-short').textContent, '审查 Flash')
  assert.equal(trigger.getAttribute('aria-label'), trigger.title)
})

test('a failed read after saving retries without writing the draft twice', async t => {
  const tasks = new Set()
  const { show, handlers, state, writes, container } = await host(t, {
    setTimeout(fn) { tasks.add(fn); return fn },
    clearTimeout(fn) { tasks.delete(fn) },
  })
  await show('settings.section')
  handlers.getState = () => { throw new Error('offline') }
  await click(/启用自动审批/)
  await click(/^保存设置$/)
  assert.equal(state.config.enabled, false)
  assert.match(container.textContent, /读取最新设置，正在重试/)
  handlers.getState = () => state
  await act(async () => { for (const run of [...tasks]) run() })
  assert.equal(writes.length, 1)
  assert.equal(container.querySelector('fieldset').disabled, false)
  assert.equal(container.querySelector('[role=switch]').getAttribute('aria-checked'), 'false')
  assert.doesNotMatch(container.textContent, /重试|正在同步/)
})

test('repair appears only when needed and stale drafts cannot overwrite newer settings', async t => {
  const { show, container, state, calls, writes, form } = await host(t)
  state.missingMode = true
  await show('plugins.bundle.config')
  await click(/一键补入/)
  assert.deepEqual(calls.repairAccessMode, [{}])
  assert.doesNotMatch(container.textContent, /一键补入/)
  await click(/并发与模型规则/)
  const parallel = button(/允许同一任务并发审批/)
  await click(parallel)
  assert.match(container.textContent, /重复放行|乱序/)
  assert.ok(container.querySelector('input[min="2"]'))
  await act(async () => form.update({ revision: 6 }))
  assert.ok(button(/保存设置/).disabled)
  await key(document, 's', { metaKey: true })
  assert.equal(writes.length, 0)
  await click(/放弃修改/)
  assert.equal(container.querySelector('input[min="2"]'), null)
})

test('model rules, limits and segmented choices keep their own values across group changes', async t => {
  const { show, container, state } = await host(t)
  await show('settings.section')
  await click(/范围与体验/)
  await click(/^直接展开$/)
  await click(/并发与模型规则/)
  await click(/添加规则/)
  await click(/添加上限/)
  const [match, limit] = container.querySelectorAll('select[aria-label="审查模型"]')
  assert.match(match.textContent, /Pro \(North\)/)
  await select(match, 'vendor/second')
  await select(limit, 'vendor/second')
  await click(/添加规则/)
  const [first, second] = container.querySelectorAll('select[aria-label="执行模型"]')
  assert.equal(second.querySelector('option[value="' + first.value + '"]').disabled, true)
  await select(second, first.value)
  assert.equal(second.value, 'vendor/second')
  await click(/记录、语言与通知/)
  await click(/^完整详情$/)
  await key(document, 's', { metaKey: true })
  assert.deepEqual(state.config.reviewer.modelRules, [
    { parent: model, model: 'vendor/second', effort: '' },
    { parent: 'vendor/second', model: 'vendor/second', effort: '' },
  ])
  assert.deepEqual(state.config.concurrency.models, [{ model: 'vendor/second', max: 1 }])
  assert.equal(state.config.ui.cardStyle, 'expanded')
  assert.equal(state.config.records.capture, 'full')
})

test('composer follows the live access mode and locale and restores the session default', async t => {
  const { show, container, projections, locale, calls, state } = await host(t)
  const render = () => show('conversation.input.left')
  projections.permissions = { currentValue: 'auto' }
  await render()
  assert.equal(container.childElementCount, 0)
  projections.permissions = { currentValue: 'auto-approve' }
  await render()
  const trigger = container.querySelector('[aria-haspopup="dialog"]')
  assert.match(trigger.textContent, /Flash/)
  trigger.getBoundingClientRect = () => ({ width: 80, left: 150, top: 750 })
  const dialog = () => document.querySelector('[role="dialog"]')
  await click(trigger)
  assert.match(dialog().textContent, /North/)
  assert.doesNotMatch(dialog().textContent, /private-route|think-hi/)
  assert.ok(parseFloat(dialog().style.bottom) > window.innerHeight - 750)
  assert.ok(parseFloat(dialog().style.left) + parseFloat(dialog().style.width) <= 410)
  await key(document, 'Escape')
  assert.equal(dialog(), null)
  await click(trigger)
  await act(async () => document.body.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true })))
  assert.equal(dialog(), null)
  await click(trigger)
  await click(/^细致$/)
  assert.deepEqual(calls.setSessionModel[0], { sessionId, model, effort: 'think-hi' })
  assert.equal(dialog(), null)
  await click(trigger)
  await click(/默认（跟随当前执行模型）/)
  assert.equal(calls.setSessionModel[1].model, '')
  await act(async () => locale.update({ active: 'en' }))
  assert.match(container.textContent, /Review/)
  assert.deepEqual(calls.getState.at(-1), { sessionId, clientLanguage: 'en' })
  projections.permissions = { currentValue: 'workspace-write' }
  await render()
  assert.equal(container.childElementCount, 0)
  state.active = false
  projections.permissions = { currentValue: 'auto-approve' }
  await show('conversation.input.left', 'inactive')
  assert.equal(container.childElementCount, 0)
})

test('a saved session model is not reported as rejected if the directory refresh fails', async t => {
  const { show, container, handlers, state, calls } = await host(t)
  await show('conversation.input.left')
  const trigger = container.querySelector('[aria-haspopup="dialog"]')
  trigger.getBoundingClientRect = () => ({ width: 94, left: 260, top: 610 })
  await click(trigger)
  handlers.getState = () => { throw new Error('offline') }
  await click(/^Pro$/)
  assert.equal(state.selection.model, 'vendor/second')
  assert.match(trigger.textContent, /同步中/)
  assert.doesNotMatch(container.textContent, /未能保存|Flash/)
  handlers.getState = () => state
  await click(trigger)
  assert.match(trigger.textContent, /Pro/)
  assert.equal(calls.setSessionModel.length, 1)
})

test('two panels of one session share catalog reads and reflect the same saved override', async t => {
  const { show, container, calls } = await host(t)
  await show('conversation.input.left', sessionId, 2)
  const buttons = [...container.querySelectorAll('[aria-haspopup="dialog"]')]
  assert.equal(buttons.length, 2)
  assert.equal(calls.getState.length, 1)
  buttons[0].getBoundingClientRect = () => ({ width: 86, left: 60, top: 570 })
  await click(buttons[0])
  await click(/^Pro$/)
  assert.equal(calls.getState.length, 2)
  for (const button of buttons) assert.match(button.textContent, /Pro/)
})

test('compact reviews show a single-line justification and fall back to the action summary', async t => {
  const { show, container, handlers } = await host(t)
  const justification = '  检查脚本\n  sample.js 的语法。  '
  handlers.getPending = () => ({ items: [
    { ...review, action: { ...action, justification } },
    { ...review, approvalId: 'blank', action: { ...action, justification: ' \n\t ' } },
    { ...review, approvalId: 'missing' },
  ] })
  await show('conversation.input.dock')
  const summaries = [...container.querySelectorAll('.afm-pending-summary')]
  assert.deepEqual(summaries.map(node => node.textContent), [
    '检查脚本 sample.js 的语法。', action.summary, action.summary,
  ])
  await click(/人工接管/)
  const expanded = container.querySelector('section')
  assert.equal(expanded.querySelector('.afm-pending-summary'), null)
  assert.ok(expanded.textContent.includes(justification))
  assert.ok(expanded.textContent.includes(action.command))
})

test('a compact review can be taken over, while a queued subagent can only be inspected', async t => {
  const { show, container, handlers, calls } = await host(t)
  const queued = { ...review, approvalId: 'child', sessionId: 'sub', stage: 'queued', remainingSec: null, queueAhead: 2, answerable: false }
  handlers.getPending = () => ({ items: [review, queued] })
  await show('conversation.input.dock')
  assert.deepEqual(calls.getPending, [{ sessionId }])
  assert.match(container.textContent, /Flash.*173/)
  assert.match(container.textContent, /前面还有 2 条/)
  assert.doesNotMatch(container.textContent, /node --check/)
  await click(/^查看$/)
  assert.match(container.textContent, /node --check/)
  assert.doesNotMatch(container.textContent, /允许一次/)
  await click(/人工接管/)
  assert.doesNotMatch(container.textContent, /暂停|恢复计时|\+\d+ (分钟|秒)|转人工/)
  assert.deepEqual(calls.answerPending, [])
  await click(/^拒绝$/)
  assert.deepEqual(calls.answerPending, [{ sessionId, approvalId: 'req', decision: 'rejected' }])
})

test('manual decisions do not wait for the model catalog', async t => {
  const { show, state, handlers, calls, container } = await host(t)
  const directory = Promise.withResolvers()
  handlers.getState = () => directory.promise
  handlers.getPending = () => ({ items: [manual] })
  await show('conversation.input.dock')
  assert.match(container.textContent, /Flash.*请确认写入位置。/)
  await act(async () => container.querySelector('[tabindex="0"]').focus())
  await click(/^拒绝$/)
  assert.deepEqual(calls.answerPending.map(call => call.decision), ['rejected'])
  await act(async () => directory.resolve(state))
})

test('hover, pointer, focus and navigation never pause a manual card and shortcuts target only the focused request', async t => {
  const { show, container, handlers, calls } = await host(t)
  handlers.getPending = () => ({ items: [manual, { ...manual, approvalId: 'second' }] })
  await show('conversation.input.dock')
  assert.match(container.textContent, /还剩 5:00/)
  assert.match(container.textContent, /请确认写入位置。/)
  assert.match(container.textContent, /\/docs/)
  await key(document.body, 'Enter')
  assert.equal(calls.answerPending.length, 0)
  const cards = container.querySelectorAll('[tabindex="0"]')
  await act(async () => {
    cards[1].dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }))
    cards[1].dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }))
    cards[1].focus()
  })
  await key(cards[1], 'ArrowDown')
  await key(cards[1], 'Enter', { repeat: true })
  assert.deepEqual(calls.answerPending, [])
  await key(cards[1], 'Enter')
  assert.deepEqual(calls.answerPending, [{ sessionId, approvalId: 'second', decision: 'allowed-once' }])
  const pause = button(/^暂停$/, cards[0])
  await act(async () => pause.focus())
  await key(pause, 'Escape')
  assert.equal(calls.answerPending.length, 1)
  await act(async () => cards[0].focus())
  await key(cards[0], 'Escape')
  assert.equal(calls.answerPending.length, 2)
  assert.deepEqual(calls.answerPending[1], { sessionId, approvalId: 'req', decision: 'rejected' })
})

test('queued and reviewing cards have no timer controls and handoff keeps the timer running with focus inside', async t => {
  const { show, handlers, container, calls } = await host(t)
  let item = { ...review, stage: 'queued', remainingSec: null }
  handlers.getPending = () => ({ items: [item] })
  const poll = async next => act(async () => {
    item = next
    document.dispatchEvent(new window.Event('visibilitychange'))
  })
  await show('conversation.input.dock')
  await click(/查看 \/ 接管/)
  const card = container.querySelector('section')
  const actions = () => [...card.querySelectorAll('button')].map(b => b.textContent)
  assert.deepEqual(actions(), ['收起', '拒绝', '允许一次'])
  await poll(review)
  assert.deepEqual(actions(), ['收起', '拒绝', '允许一次'])
  await act(async () => button(/^拒绝$/, card).focus())
  // happy-dom 不计算 :focus-within，用真实焦点补上浏览器的匹配结果。
  const matches = card.matches.bind(card)
  t.mock.method(card, 'matches', selector =>
    selector.includes(':focus-within') ? card.contains(document.activeElement) : matches(selector))
  assert.ok(card.matches(':focus-within'))
  await poll(manual)
  assert.match(card.textContent, /还剩 5:00/)
  assert.deepEqual(calls.answerPending, [])
})

test('only explicit timer buttons send actions and the next host snapshot sets the time and extension label', async t => {
  const { show, handlers, container, calls, locale } = await host(t)
  const item = { ...manual, remainingSec: 292, nextStep: '请先核对报告目录。' }
  handlers.getPending = () => ({ items: [item] })
  handlers.answerPending = ({ decision }) => {
    if (decision === 'extend') item.remainingSec += item.extendSec
    if (decision === 'pause') item.paused = true
    if (decision === 'resume') item.paused = false
    return { ok: true }
  }
  await show('conversation.input.dock')
  assert.match(container.textContent, /还剩 4:52（到期自动拒绝）/)
  assert.match(container.querySelector('.afm-reason').textContent, /请确认写入位置。建议：请先核对报告目录。/)
  await click(/^\+3 分钟$/)
  assert.match(container.textContent, /还剩 7:52/)
  await click(/^暂停$/)
  assert.match(container.textContent, /已暂停 · 等待审批/)
  assert.doesNotMatch(container.textContent, /到期自动拒绝/)
  const disabled = button(/^\+3 分钟$/)
  assert.ok(disabled.disabled)
  await click(disabled)
  await click(/^恢复计时$/)
  assert.match(container.textContent, /还剩 7:52/)
  item.extendSec = 90
  await act(async () => document.dispatchEvent(new window.Event('visibilitychange')))
  await click(/^\+90 秒$/)
  assert.match(container.textContent, /还剩 9:22/)
  await act(async () => locale.update({ active: 'en' }))
  assert.match(container.textContent, /9:22 left \(auto-deny\)/)
  assert.match(container.textContent, /Suggestion: 请先核对报告目录。/)
  await click(/^\+90 s$/)
  assert.match(container.textContent, /10:52 left/)
  assert.deepEqual(calls.answerPending, ['extend', 'pause', 'resume', 'extend', 'extend']
    .map(decision => ({ sessionId, approvalId: 'req', decision })))
})

test('unlimited manual waiting keeps final decisions available without timer controls in either language', async t => {
  const { show, handlers, container, locale, calls } = await host(t)
  handlers.getPending = () => ({ items: [{ ...manual, remainingSec: null, unlimited: true }] })
  await show('conversation.input.dock')
  const actions = () => [...container.querySelectorAll('button')].map(b => b.textContent)
  assert.match(container.textContent, /等待人工决定（不限时）/)
  assert.doesNotMatch(container.textContent, /到期自动拒绝|建议：/)
  assert.deepEqual(actions(), ['拒绝', '允许一次'])
  await act(async () => locale.update({ active: 'en' }))
  assert.match(container.textContent, /Waiting · No time limit/)
  assert.doesNotMatch(container.textContent, /auto-deny|Suggestion:/)
  assert.deepEqual(actions(), ['Reject', 'Allow once'])
  await click(/^Allow once$/)
  assert.deepEqual(calls.answerPending.map(call => call.decision), ['allowed-once'])
})

test('Enter and Escape on additional execution options never decide the request', async t => {
  const { show, container, handlers, calls } = await host(t)
  handlers.getPending = () => ({ items: [{ ...manual, action: {
    ...action, requestedMode: 'danger-full-access', params: '{"timeoutMs":3000}',
  } }] })
  await show('conversation.input.dock')
  assert.match(container.textContent, /申请完全权限/)
  assert.doesNotMatch(container.textContent, /danger-full-access/)
  const summary = container.querySelector('.afm-action summary')
  await act(async () => summary.focus())
  await key(summary, 'Enter')
  await click(summary)
  await key(summary, 'Escape')
  assert.deepEqual(calls.answerPending, [])
})

test('guard notices explain a block even when notifications are off and offer no override', async t => {
  const { show, handlers, container } = await host(t)
  handlers.getPending = () => ({ items: [], notices: [
    { approvalId: 'blocked', ruleId: 'H2', rationale: '变量只读', nextStep: '改用普通变量', notified: false },
  ] })
  await show('conversation.input.dock')
  assert.match(container.textContent, /变量只读/)
  assert.match(container.textContent, /改用普通变量/)
  assert.doesNotMatch(container.textContent, /已通知助手|已反馈给助手|允许一次/)
})

test('an explicit UI language leaves the reported DSH language intact and a failed pause can be retried', async t => {
  const { show, state, calls, handlers, container } = await host(t)
  state.config.ui.language = 'en'
  handlers.getPending = () => ({ items: [manual] })
  handlers.answerPending = () => { throw new Error('Offline') }
  await show('conversation.input.dock')
  assert.deepEqual(calls.getState[0], { sessionId, clientLanguage: 'zh' })
  const card = container.querySelector('[tabindex="0"]')
  await click(/^Pause$/)
  assert.ok(container.querySelector('[role="alert"]'))
  assert.match(card.textContent, /5:00 left/)
  handlers.answerPending = () => {
    handlers.getPending = () => ({ items: [{ ...manual, paused: true }] })
    return { ok: true }
  }
  await click(/^Pause$/)
  assert.deepEqual(calls.answerPending.map(call => call.decision), ['pause', 'pause'])
  assert.match(card.textContent, /Paused · Waiting/)
  assert.ok(button(/^\+3 min$/).disabled)
  assert.equal(button(/^Resume$/).disabled, false)
  assert.equal(container.querySelector('[role="alert"]'), null)
})

test('history uses the root session for subagent details, reads totals directly and hides empty drawers', async t => {
  const { show, handlers, calls, container } = await host(t)
  const row = { ...record, sessionId: 'sub' }
  handlers.listRecords = () => recordPage(row)
  handlers.getRecord = () => ({ ...row, action: { ...action, params: '{"timeout_ms":3000}' } })
  const copy = t.mock.method(window.navigator.clipboard, 'writeText', async () => {})
  await show('conversation.view')
  assert.match(container.textContent, /子代理/)
  assert.equal(calls.getRecord.length, 0)
  await click(/Run a check/)
  assert.deepEqual(calls.getRecord, [{ sessionId, approvalId: 'req' }])
  assert.match(container.textContent, /670.*缓存读取 510.*73.*743/)
  assert.equal(container.querySelector('.afm-action > pre').textContent, action.command)
  assert.match(container.querySelector('.afm-action details').textContent, /其他执行参数.*"timeout_ms":3000/)
  assert.doesNotMatch(container.textContent, /1253|模型输入|系统提示词|原始 JSON|推理过程/)
  await click(/^复制$/)
  assert.equal(copy.mock.calls[0].arguments[0], action.command)
  await click(/技术与审计标识/)
  assert.match(container.textContent, /approvalId.*req/)
  await click(/仅拒绝与故障/)
  assert.equal(calls.listRecords.at(-1).filter, 'rejected')
  await click(/仅人工/)
  await click(/^刷新$/)
  assert.equal(calls.listRecords.at(-1).filter, 'manual')
})

test('visual summaries explain future previews and keep screenshot and tool IDs inside the audit drawer', async t => {
  const { show, handlers, container, locale, calls } = await host(t)
  const row = {
    ...record, category: 'visual', allowScope: 'batch', tool: 'cua', summary: 'Close dialog',
    toolNames: ['visual_crop', 'visual_measure'],
    visual: { usedImages: true, weaveToolsOffered: true, imageCapturedAt: 1730386799000, imageId: 'sha256:example',
      imageSource: 'capture', snapshotId: 'tree-b', staleReason: 'tree-newer' },
  }
  handlers.listRecords = () => recordPage(row)
  handlers.getRecord = () => row
  await show('conversation.view')
  await click(/Close dialog/)
  assert.match(container.textContent, /完整详情.*推理、提示词和截图预览/)
  assert.doesNotMatch(container.textContent, /sha256:example|visual_crop|tree-b|weaveToolsOffered/)
  await click(/技术与审计标识/)
  const audit = container.querySelector('.afm-record-text').textContent
  for (const line of ['imageCapturedAt: 1730386799000', 'imageId: sha256:example', 'imageSource: capture',
    'snapshotId: tree-b', 'staleReason: tree-newer', 'weaveToolsOffered: true', 'toolNames: visual_crop, visual_measure']) {
    assert.ok(audit.split('\n').includes(line), line)
  }
  await act(async () => locale.update({ active: 'en' }))
  assert.match(container.textContent, /Full details.*reasoning, prompts and screenshot previews/)
  assert.equal(calls.getVisualPreview.length, 0)
})

test('visual faults and older full records without screenshots do not offer a broken preview', async t => {
  const { show, handlers, container, calls } = await host(t)
  const row = { ...record, category: 'visual', allowScope: 'once', calls: 0, source: 'fault',
    fault: { stage: 'prepare', code: 'SERVER_ERROR', status: 502, message: 'Bad gateway [redacted]' },
    visual: { usedImages: false, weaveToolsOffered: false, imageSource: 'none', imageCapturedAt: null, imageId: null, snapshotId: null } }
  handlers.listRecords = () => recordPage(row)
  handlers.getRecord = () => row
  await show('conversation.view')
  await click(/Run a check/)
  assert.match(container.textContent, /完整详情.*截图预览/)
  assert.doesNotMatch(container.textContent, /SERVER_ERROR|Bad gateway|weaveToolsOffered/)
  await click(/技术与审计标识/)
  assert.match(container.textContent, /imageSource: none/)
  const audit = container.querySelector('.afm-record-text').textContent.split('\n')
  for (const line of ['fault.stage: prepare', 'fault.code: SERVER_ERROR', 'fault.status: 502',
    'fault.message: Bad gateway [redacted]', 'weaveToolsOffered: false']) assert.ok(audit.includes(line), line)
  assert.doesNotMatch(container.textContent, /imageId:|snapshotId:|imageCapturedAt:|toolNames:/)
  row.capture = 'full'
  delete row.fault
  row.visual = { usedImages: false }
  await click(/^刷新$/)
  await click(/Run a check/)
  assert.match(container.textContent, /本次审批未附截图/)
  assert.doesNotMatch(container.textContent, /截图预览/)
  await click(/技术与审计标识/)
  assert.doesNotMatch(container.textContent, /fault\.|weaveToolsOffered/)
  assert.equal(calls.getVisualPreview.length, 0)
})

test('history filters show session totals across pages, empty results and language changes', async t => {
  const { show, handlers, container, locale } = await host(t)
  const counts = { all: 12, rejected: 3, manual: 0 }
  handlers.listRecords = ({ filter, cursor }) => ({
    items: filter === 'manual' ? [] : [{ ...record, approvalId: 'req-' + cursor }],
    nextCursor: !cursor && filter === 'all' ? 1 : null, counts,
  })
  const labels = () => [...container.querySelectorAll('button[aria-pressed]')].map(node => node.textContent)
  await show('conversation.view')
  assert.deepEqual(labels(), ['全部 (12)', '仅拒绝与故障 (3)', '仅人工 (0)'])
  await click(/^加载更多$/)
  assert.equal(container.querySelectorAll('article').length, 2)
  assert.equal(labels()[0], '全部 (12)')
  await click(/^仅人工 \(0\)$/)
  assert.match(container.textContent, /没有符合筛选条件的记录/)
  assert.deepEqual(labels(), ['全部 (12)', '仅拒绝与故障 (3)', '仅人工 (0)'])
  await act(async () => locale.update({ active: 'en' }))
  assert.deepEqual(labels(), ['All (12)', 'Rejections and errors (3)', 'Manual only (0)'])
})

test('write records show a readable title, separate target path and copyable full arguments', async t => {
  const { show, handlers, container } = await host(t)
  const args = { file_path: 'reports/notes.md', content: 'one\ntwo' }
  const write = formatAction({ tool: 'write', language: 'zh', args })
  const row = { ...record, tool: write.tool, summary: write.summary }
  handlers.listRecords = () => recordPage(row)
  handlers.getRecord = () => ({ ...row, action: write })
  const copy = t.mock.method(window.navigator.clipboard, 'writeText', async () => {})
  await show('conversation.view')
  assert.equal(container.querySelector('.afm-record-summary').textContent, '写入 notes.md')
  await click(/写入 notes.md/)
  const detail = container.querySelector('.afm-action')
  assert.match(detail.textContent, /目标路径 reports\/notes\.md/)
  assert.equal(detail.querySelector('summary').textContent, '完整参数')
  assert.equal(detail.querySelector('details pre').textContent, JSON.stringify(args))
  await click(/^复制$/)
  assert.equal(copy.mock.calls[0].arguments[0], JSON.stringify(args))
  row.summary = '{"file_path":"reports/notes.md","content":"one…'
  await click(/^刷新$/)
  assert.doesNotMatch(container.querySelector('.afm-record-head').textContent, /file_path|content/)
})

test('full history only offers populated drawers and treats model output as plain text', async t => {
  const { show, handlers, container } = await host(t)
  handlers.getRecord = () => ({ ...record, capture: 'full', reasoning: '  ', input: '<b>raw input</b>' })
  await show('conversation.view')
  await click(/Run a check/)
  assert.doesNotMatch(container.textContent, /推理过程|系统提示词|原始 JSON/)
  await click(/^模型输入$/)
  assert.match(container.textContent, /<b>raw input<\/b>/)
})

test('a safety block with no model output only offers audit IDs, even at full capture', async t => {
  const { show, handlers, container } = await host(t)
  const guard = { ...record, capture: 'full', source: 'guard', ruleId: 'H2', calls: 0, usage: {},
    rationale: '只读变量', nextStep: '改用其他变量' }
  handlers.listRecords = () => recordPage(guard)
  handlers.getRecord = () => ({ ...guard, reasoning: ' ', rawOutput: '' })
  await show('conversation.view')
  await click(/Run a check/)
  assert.match(container.textContent, /不可人工覆盖.*只读变量.*改用其他变量/)
  assert.doesNotMatch(container.textContent, /在设置页切为|模型输入|原始 JSON/)
  await click(/技术与审计标识/)
  assert.match(container.textContent, /ruleId: H2/)
})

test('a late response cannot replace history from the newly selected session', async t => {
  const { show, handlers, container } = await host(t)
  const old = Promise.withResolvers()
  handlers.listRecords = ({ sessionId: id }) => id === sessionId ? old.promise
    : recordPage({ ...record, sessionId: id, rootSessionId: id, summary: 'New review' })
  await show('conversation.view')
  await show('conversation.view', 'new')
  await act(async () => old.resolve(recordPage()))
  assert.match(container.textContent, /New review/)
  assert.doesNotMatch(container.textContent, /Run a check/)
})

test('settings surface a clear message when a launch patch overrides approve-for-me', async t => {
  const { show, container, ctx, locale } = await host(t)
  let reloaded = 0
  ctx.configForms.describe = () => ({ load: async () => { reloaded++ } })
  ctx.remote.settings = {
    mutate: async () => ({
      ok: false,
      error: {
        code: 'settings/rejected',
        message: 'Configuration for "approve-for-me" is overridden by a home patch or command-line overlay',
      },
    }),
  }
  await show('settings.section')
  await click(/启用自动审批/)
  await click(/^保存设置$/)
  assert.equal(reloaded, 1)
  assert.match(container.textContent, /启动参数 --patch 或全局补丁覆盖了自动审批配置/)
  await act(async () => locale.update({ active: 'en' }))
  assert.match(container.textContent, /--patch or global patch/)
  assert.doesNotMatch(container.textContent, /home patch/)
})

test('save failures show a short host reason, preserve conflict guidance and omit stack traces', async t => {
  const { show, container, ctx } = await host(t)
  const error = { code: 'settings/rejected', message: '配置文件只读。\n    at save (settings.js:5)' }
  ctx.remote.settings = { mutate: async () => ({ ok: false, error }) }
  const notice = () => container.querySelector('.afm-save .afm-err').textContent
  await show('settings.section')
  await click(/启用自动审批/)
  await click(/^保存设置$/)
  assert.equal(notice(), '保存失败。配置文件只读。')
  error.message = '文'.repeat(158) + '📄'.repeat(50)
  await click(/^保存设置$/)
  assert.equal(notice(), '保存失败。' + '文'.repeat(158) + '…')
  error.message = ''
  await click(/^保存设置$/)
  assert.equal(notice(), '保存失败，请检查设置后重试。')
  error.code = 'settings/conflict'
  error.message = 'revision mismatch'
  await click(/^保存设置$/)
  assert.match(notice(), /其他位置已更改设置/)
  assert.doesNotMatch(notice(), /revision mismatch/)
})

test('adding the access mode shows the reason returned or thrown by the host', async t => {
  const { show, container, handlers, state, locale } = await host(t)
  state.missingMode = true
  handlers.repairAccessMode = () => ({ ok: false, message: '请先启用 DSH 的配置编辑和访问模式服务。' })
  await show('settings.section')
  await click(/一键补入/)
  const alert = () => container.querySelector('.afm-repair [role=alert]').textContent
  assert.equal(alert(), '未能补入自动审批模式。请先启用 DSH 的配置编辑和访问模式服务。')
  await act(async () => locale.update({ active: 'en' }))
  handlers.repairAccessMode = () => { throw new Error('Permission denied.\r\n    at edit (host.js:21)') }
  await click(/^Add Auto approval$/)
  assert.equal(alert(), 'Couldn’t add Auto approval. Permission denied.')
})
