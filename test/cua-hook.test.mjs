import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as turn } from 'node:timers/promises'
import { normalizeConfig } from '../src/config.js'
import { createRuntime } from '../src/core/runtime.js'
import { decodePng, encodePng } from '../src/core/visual-annotate.js'
import { bindCua } from '../src/host/cua-hook.js'

const allow = { decision: 'allowed-once', source: 'model', notify: 'all' }
const deny = { decision: 'rejected', source: 'model', rationale: '操作超出范围。', nextStep: '请缩小范围。', notify: 'reject' }
const target = { appHandle: 'editor', windowId: 'w' }
const native = () => 'native'
const consent = (id, label) => ({ answers: [{ id, selected: [label] }] })

function fixture({ real = false, mode = 'batch' } = {}) {
  const hooks = {}, reviews = [], notices = [], held = [], records = []
  const config = normalizeConfig({
    ui: { language: 'zh' }, visual: { mode }, allowEscalationTo: 'workspace-write', fallback: 'ask',
  })
  const root = {
    id: 'root', header: {}, mode: 'auto-approve', requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
  }
  const child = { id: 'child', header: { origin: 'subagent', parentSession: root.id }, mode: 'workspace-write' }
  const agent = { id: root.id, session: root, inject: msg => notices.push(msg) }
  const host = {
    sessions: { get: id => id === root.id ? root : child },
    agents: { get: id => id === root.id ? agent : undefined },
    permissionPresets: { current: session => session.mode },
    userQuestions: { holdTimeout: (...args) => held.push(args) },
    on(name, listener, options) {
      if (name === 'user-questions/request') assert.equal(options.prepend, true)
      hooks[name] = listener
    },
  }
  const getConfig = () => config
  const runtime = real ? createRuntime({
    getConfig, getOverride: () => undefined, readSession: async () => ({ events: [], history: [] }),
    records: { append: async record => records.push(record) },
    llm: { prepare: async ({ visual }) => {
      assert.equal(visual, true)
      return { call: async () => ({ text: JSON.stringify({
        decision: 'deny', risk: 'medium', authorization: 'missing', rationale: deny.rationale, nextStep: deny.nextStep,
      }) }) }
    } },
  }) : { request(req) { reviews.push(req); return this.verdict ?? allow } }
  bindCua(host, { runtime, getConfig, createUserMessage: msg => msg })
  let serial = 0
  const exec = (method, params = target, rootCallId = 'batch') => ({
    agent, signal: new AbortController().signal, name: 'cua', arguments: { method, params }, callId: 'step-' + ++serial, rootCallId,
  })
  const program = (callId = 'batch', name = 'cua_run_code') => ({
    agent, name, signal: new AbortController().signal, callId, rootCallId: callId,
    arguments: { code: 'perform(' + callId + ')', description: '编辑文档' },
  })
  const question = (id = 'cua-app-access') => ({
    agent, signal: new AbortController().signal, timeout: { id: 'deadline' },
    questions: [{
      id, question: 'Grant access?', options: ['Allow for this session', 'Deny', 'Always allow', 'Always deny'].map(label => ({ label })),
      intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny',
        ...(id === 'cua-app-access' && { subject: { name: 'Editor', icon: 'icon-bytes' } }) },
    }],
  })
  return {
    host, agent, root, child, config, reviews, notices, held, runtime, records, exec, program, question,
    pre: call => hooks['tools/pre-execute'](call, native), execute: hooks['tools/execute'],
    result: hooks['tools/result'], ask: req => hooks['user-questions/request'](req, native),
    sessionEvent: hooks['session/event'],
  }
}

test('disabled, unmanaged, official auto, native session mode and unrelated tools never start a review', async () => {
  const { pre, exec, ask, question, root, config, reviews, held } = fixture()
  async function untouched() {
    assert.equal(await pre(exec('click')), 'native')
    assert.equal(await ask(question()), 'native')
  }
  for (root.mode of ['auto', 'read-only', 'workspace-write', 'danger-full-access']) await untouched()
  root.mode = 'auto-approve'
  config.enabled = false
  await untouched()
  config.enabled = true
  config.visual.mode = 'session'
  await untouched()
  config.visual.mode = 'batch'
  assert.equal(await pre({ ...exec('click'), name: 'pwsh' }), 'native')
  assert.deepEqual([reviews.length, held.length], [0, 0])
})

test('only the two single CUA approval intents are held and answered with session wire values', async () => {
  const { ask, question, agent, reviews, held, runtime, host, notices } = fixture()
  for (const id of ['cua-first-use', 'other-plugin', 'ask_user_question']) assert.equal(await ask(question(id)), 'native')
  for (const change of [{ kind: 'other' }, { approve: 'Always allow' }, { reject: 'Always deny' }]) {
    const req = question()
    Object.assign(req.questions[0].intent, change)
    assert.equal(await ask(req), 'native')
  }
  for (const options of [undefined, [{ label: 'Allow' }, { label: 'Deny' }], [{ label: 'Allow for this session' }, { label: 'No' }]]) {
    const req = question()
    req.questions[0].options = options
    assert.equal(await ask(req), 'native')
  }
  const many = question()
  many.questions.push(question().questions[0])
  assert.equal(await ask(many), 'native')
  assert.equal(held.length, 0)
  for (const id of ['cua-app-access', 'cua-system-input']) {
    const req = question(id)
    assert.deepEqual(await ask(req), consent(id, 'Allow for this session'))
    assert.deepEqual(held.at(-1), [agent, req.timeout.id])
    const review = reviews.at(-1)
    assert.equal(review.category, 'visual')
    assert.equal(review.allowScope, 'session')
    assert.equal(review.args.method, id)
    assert.equal(review.signal, req.signal)
    assert.equal(review.loadEvidence, undefined)
    assert.doesNotMatch(JSON.stringify(review.args), /icon-bytes/)
    assert.match(notices.at(-1).content[0].text, /本会话/)
  }
  assert.match(reviews[0].justification, /Editor/)
  runtime.verdict = deny
  host.userQuestions.holdTimeout = () => { throw new Error('expired') }
  assert.deepEqual(await ask(question()), consent('cua-app-access', 'Deny'))
  delete host.userQuestions
  assert.deepEqual(await ask(question()), consent('cua-app-access', 'Deny'))
})

test('session permission summaries ask for a decision without asserting that the user granted access', async () => {
  const { ask, question, config, reviews } = fixture()
  for (const language of ['zh', 'en']) {
    config.ui.language = language
    for (const id of ['cua-app-access', 'cua-system-input']) {
      await ask(question(id))
      const { justification, args } = reviews.at(-1)
      assert.match(justification, language === 'zh' ? /^是否允许.*本会话.*？$/ : /^Allow .*this session\?$/)
      assert.match(justification, id === 'cua-app-access' ? /Editor/ : /键盘和鼠标|keyboard and mouse/)
      assert.equal(args.question, 'Grant access?')
    }
  }
})

test('action summaries name the key, direction or mouse button and keep pasted text out of the title', async () => {
  const { pre, exec, reviews, program, config } = fixture({ mode: 'per-action' })
  await pre(program())
  for (const [method, params, zh, en] of [
    ['sendKeyEvent', { direction: 'down', key: 'Ctrl' }, '按下 Ctrl', 'Hold Ctrl'],
    ['sendKeyEvent', { direction: 'up', key: 'Ctrl' }, '松开 Ctrl', 'Release Ctrl'],
    ['toggleMouse', { direction: 'up', mouseButton: 'left' }, '松开鼠标左键', 'Release the left mouse button'],
    ['pressKey', { key: 'Enter' }, '按键 Enter', 'Press Enter'],
    ['pressKey', { key: 'K', modifiers: ['Ctrl', 'Shift'] }, '按键 Ctrl + Shift + K', 'Press Ctrl + Shift + K'],
    ['paste', { text: 'private' }, '粘贴', 'Paste'],
  ]) {
    for (const language of ['zh', 'en']) {
      config.ui.language = language
      await pre(exec(method, { ...target, ...params }))
      assert.equal(reviews.at(-1).justification, (language === 'zh' ? zh : en) + ' · 编辑文档')
    }
  }
})

test('getApp authorization follows its asynchronous CUA call across concurrent programs and only denial stops that program', async () => {
  const { pre, exec, execute, question, ask, reviews, runtime, program, result } = fixture()
  const first = program('A', 'run_code'), second = program('B')
  await pre(first)
  await pre(second)
  const a = exec('getApp', { selector: 'editor' }, 'A'), b = { ...a, rootCallId: 'B', callId: 'b' }
  assert.equal(await pre(a), 'native')
  assert.equal(await pre(b), 'native')
  const later = Promise.withResolvers()
  const pending = execute(a, async () => { await later.promise; return ask(question()) })
  await execute(b, () => ask(question()))
  assert.equal(reviews[0].args.code, 'perform(B)')
  runtime.verdict = deny
  later.resolve()
  assert.deepEqual(await pending, consent('cua-app-access', 'Deny'))
  assert.equal(reviews[1].args.code, 'perform(A)')
  assert.equal(reviews[1].args.params.params.selector, 'editor')
  assert.equal((await pre(exec('screenshot', target, 'A'))).kind, 'deny')
  runtime.verdict = allow
  assert.equal(await pre(exec('click', target, 'B')), 'native')
  assert.equal(reviews.length, 3)
  assert.equal(reviews[2].allowScope, 'batch')
  assert.equal(await pre({ ...exec('click', target, 'A'), name: 'other' }), 'native')
  result(first, { value: {} })
  assert.equal(await pre(exec('getApp', {}, 'A')), 'native')
})

test('a denied system-input question stops a previously approved window without authorizing another Agent', async () => {
  const { agent, pre, exec, execute, question, ask, runtime, program, reviews } = fixture()
  await pre(program())
  const call = exec('pressKey', { ...target, useSystemInput: true, key: 'Enter' })
  assert.equal(await pre(call), 'native')
  const req = question('cua-system-input')
  assert.equal(await execute(call, () => ask({ ...req, agent: { ...agent } })), 'native')
  runtime.verdict = deny
  assert.deepEqual(await execute(call, () => ask(req)), consent('cua-system-input', 'Deny'))
  assert.equal((await pre(call)).kind, 'deny')
  assert.equal(reviews.length, 2)
})

test('launch and activation without a window are reviewed by the model even if there is no reference image', async () => {
  for (const method of ['launchApp', 'activate']) {
    const { config, pre, exec, program, result, records } = fixture({ real: true })
    config.fallback = 'reject'
    await pre(program())
    const app = { appHandle: target.appHandle }
    if (method === 'activate') {
      const bounds = { width: 100, height: 80 }
      result(exec('listWindows', app), { value: [{ windowId: 'one', bounds }, { windowId: 'two', bounds }] })
    }
    const outcome = await pre(exec(method, app))
    assert.equal(outcome.kind, 'deny')
    const [record] = records
    assert.equal(record.calls, 1)
    assert.equal(record.source, 'model')
    assert.equal(record.allowScope, 'once')
    assert.equal(record.visual.imageSource, 'none')
    assert.equal(record.visual.usedImages, false)
  }
})

test('an application approval never grants access to keyboard or mouse input in the same program', async () => {
  const { pre, exec, program, reviews } = fixture()
  await pre(program())
  assert.equal(await pre(exec('activate', { appHandle: target.appHandle })), 'native')
  assert.equal(await pre(exec('click', { ...target, x: 5, y: 3 })), 'native')
  assert.equal(await pre(exec('typeText', { ...target, windowId: 'other', text: 'ok' })), 'native')
  assert.deepEqual(reviews.map(req => [req.args.method, req.allowScope]), [
    ['activate', 'once'], ['click', 'batch'], ['typeText', 'batch'],
  ])
})

test('missing required windows and stale pixel mappings stop before model review with actionable advice', async () => {
  for (const stale of [false, true]) {
    const { host, pre, exec, program, config, result, records } = fixture({ real: true })
    config.fallback = 'reject'
    config.notify = 'reject'
    await pre(program())
    let captures = 0
    host.captureCua = () => { captures++ }
    if (stale) {
      result(exec('screenshot'), { value: { ...target, attachment: { attachmentId: 'A' } } })
      result(exec('pressKey'), { value: { dispatched: true } })
    }
    const outcome = await pre(exec('click', { ...target, windowId: stale ? target.windowId : undefined, x: 2, y: 3 }))
    assert.equal(outcome.kind, 'deny')
    assert.match(outcome.reason, stale ? /重新截屏/ : /windowId/)
    assert.equal(records[0].source, 'fault')
    assert.equal(records[0].calls, 0)
    if (stale) assert.equal(records[0].visual.staleReason, 'mutated')
    assert.equal(captures, 0)
  }
})

test('an approved batch finishes consecutive clicks without mid-batch stalls, while the next batch rejects stale pixel clicks', async t => {
  const { host, pre, exec, program, result, config, records, runtime } = fixture({ real: true })
  const bounds = { x: 0, y: 0, width: 48, height: 48 }
  const data = encodePng({ ...bounds, data: Buffer.alloc(48 * 48 * 4, 255) }).toString('base64')
  const shot = () => result(exec('screenshot'), { value: {
    ...target, bounds, pixelWidth: 48, pixelHeight: 48, mimeType: 'image/png', data,
    attachment: { attachmentId: 'original', width: 48, height: 48, mediaType: 'image/png' },
  } })
  let captures = 0
  host.captureCua = () => { captures++ }
  const batch1 = program('batch-1')
  await pre(batch1)
  shot()
  const first = { ...exec('click', { ...target, x: 10, y: 12 }), rootCallId: 'batch-1' }
  const pending = pre(first)
  await t.waitFor(() => assert.equal(runtime.getPending('root')[0]?.stage, 'manual'))
  const [card] = runtime.getPending('root')
  assert.equal(runtime.answerPending({ sessionId: 'root', approvalId: card.approvalId, decision: 'allowed-once' }), true)
  assert.equal(await pending, 'native')
  result(first, { value: { dispatched: true } })
  config.fallback = 'reject'
  config.notify = 'reject'
  // 同批已审连贯点击顺畅执行，不中途腰斩。
  const second = { ...exec('click', { ...target, x: 20, y: 16 }), rootCallId: 'batch-1' }
  assert.equal(await pre(second), 'native')
  result(second, { value: { dispatched: true } })
  result(batch1, { value: {} })
  assert.equal(records.length, 1)
  // 下一批新脚本若仍沿用上一批写操作前的旧图发绝对像素点击，直接打回要求重新截屏。
  const batch2 = program('batch-2')
  await pre(batch2)
  const stale = await pre({ ...exec('click', { ...target, x: 24, y: 18 }), rootCallId: 'batch-2' })
  assert.equal(stale.kind, 'deny')
  assert.match(stale.reason, /重新截屏/)
  assert.equal(records[1].visual.staleReason, 'mutated')
  assert.equal(records[1].calls, 0)
  assert.equal(captures, 0)
})

test('batch review waits for the final manual decision, rechecks new windows and keeps non-CUA calls independent', async () => {
  const { program, exec, pre, reviews, runtime, result } = fixture()
  const outer = program()
  await pre(outer)
  for (const method of ['listApps', 'getApp', 'getState', 'screenshot']) assert.equal(await pre(exec(method)), 'native')
  const manual = Promise.withResolvers()
  runtime.verdict = manual.promise
  const first = pre(exec('click'))
  let done = false
  const second = pre(exec('paste')).then(value => { done = true; return value })
  await turn()
  assert.equal(done, false)
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0].args.code, outer.arguments.code)
  assert.equal(typeof reviews[0].loadEvidence, 'function')
  assert.equal(await pre({ ...exec('click'), name: 'other' }), 'native')
  manual.resolve({ ...allow, source: 'manual' })
  assert.deepEqual(await Promise.all([first, second]), ['native', 'native'])
  assert.equal(reviews.length, 1)
  runtime.verdict = deny
  assert.equal((await pre(exec('click', { ...target, windowId: 'other' }))).kind, 'deny')
  assert.match((await pre(exec('click'))).reason, /已中止本批/)
  assert.equal(reviews.length, 2)
  result(outer, { value: {} })
  runtime.verdict = allow
  const direct = exec('click')
  direct.rootCallId = direct.callId
  assert.equal(await pre(direct), 'native')
  assert.equal(reviews.at(-1).allowScope, 'once')
})

test('per-action review releases only the exact key confirmed dispatched by a prior program', async () => {
  const { pre, program, exec, result, runtime, reviews } = fixture({ mode: 'per-action' })
  const down = exec('sendKeyEvent', { ...target, key: 'Shift', direction: 'down' })
  await pre(program())
  await pre(down)
  result(down, { value: { dispatched: true } })
  await pre(exec('click'))
  result(program(), { value: {} })
  await pre(program('new'))
  runtime.verdict = deny
  assert.equal((await pre(exec('click', target, 'new'))).kind, 'deny')
  const up = exec('sendKeyEvent', { ...down.arguments.params, direction: 'up' }, 'new')
  assert.equal((await pre(exec('sendKeyEvent', { ...up.arguments.params, key: 'Ctrl' }, 'new'))).kind, 'deny')
  assert.equal(await pre(up), 'native')
  result(up, { value: { dispatched: true } })
  assert.equal((await pre(up)).kind, 'deny')
  assert.equal(reviews.length, 3)
  assert.ok(reviews.every(review => review.allowScope === 'once'))
})

test('an aborted turn clears keys released by the host, while a normal turn retains held keys', async () => {
  const { root, exec, result, sessionEvent, pre, runtime } = fixture()
  const key = { ...target, key: 'Shift' }
  result(exec('sendKeyEvent', { ...key, direction: 'down' }), { value: { dispatched: true } })
  runtime.verdict = deny
  assert.equal((await pre(exec('click'))).kind, 'deny')
  const up = exec('sendKeyEvent', { ...key, direction: 'up' })
  const end = kind => sessionEvent(root, { type: 'turn/end', data: { reason: { kind } } })
  end('completed')
  assert.equal(await pre(up), 'native')
  end('aborted')
  assert.equal((await pre(up)).kind, 'deny')
})

test('official authorization denial uses the same live manual card and closes on caller cancellation', async () => {
  const { question, ask, runtime, records, notices } = fixture({ real: true })
  for (const id of ['cua-app-access', 'cua-system-input']) {
    const controller = new AbortController()
    const answer = ask({ ...question(id), signal: controller.signal })
    await turn()
    const [item] = runtime.getPending('root')
    assert.equal(item.stage, 'manual')
    assert.equal(item.allowScope, 'session')
    assert.equal(item.rationale, deny.rationale)
    assert.equal(item.nextStep, deny.nextStep)
    if (id === 'cua-app-access') {
      assert.equal(runtime.answerPending({ sessionId: 'root', approvalId: item.approvalId, decision: 'allowed-once' }), true)
      assert.deepEqual(await answer, consent(id, 'Allow for this session'))
    } else {
      controller.abort()
      assert.deepEqual(await answer, consent(id, 'Deny'))
    }
    assert.deepEqual(runtime.getPending('root'), [])
  }
  assert.deepEqual(records.map(record => record.source), ['manual', 'cancelled'])
  assert.equal(notices.length, 1)
})

test('a real manual batch card previews the observed window until approval and then allows the next same-window action', async t => {
  const { host, program, pre, exec, result, runtime, records } = fixture({ real: true })
  const bounds = { x: 0, y: 0, width: 48, height: 48 }
  const png = encodePng({ ...bounds, data: Buffer.alloc(48 * 48 * 4, 255) })
  let saved = 0
  host.attachments = { saveImage: async ({ data, mediaType }) => {
    const { width, height } = decodePng(data)
    return { attachmentId: String(++saved), width, height, mediaType }
  } }
  await pre(program())
  result(exec('getState'), { value: { windows: [{ ...target, bounds, title: 'Notes' }], tree: 'Save' } })
  result(exec('screenshot'), { value: {
    ...target, bounds, pixelWidth: 48, pixelHeight: 48, mimeType: 'image/png', data: png.toString('base64'),
    attachment: { attachmentId: 'original', width: 48, height: 48, mediaType: 'image/png' },
  } })
  const pending = pre(exec('click', { ...target, x: 24, y: 16 }))
  await t.waitFor(() => assert.equal(runtime.getPending('root')[0]?.stage, 'manual'))
  const [card] = runtime.getPending('root')
  assert.equal(card.stage, 'manual')
  assert.equal(card.allowScope, 'batch')
  assert.match(card.visual.anchor, /Notes.*Save/)
  assert.deepEqual(card.visualPreview.map(item => item.variant), ['original', 'annotated', 'crop'])
  assert.equal(saved, 2)
  assert.equal(runtime.answerPending({ sessionId: 'root', approvalId: card.approvalId, decision: 'allowed-once' }), true)
  assert.equal(await pending, 'native')
  assert.deepEqual(runtime.getPending('root'), [])
  assert.equal(await pre(exec('typeText')), 'native')
  assert.equal(records.length, 1)
})

test('delegated agents cannot gain session consent or manual fallback; missing evidence denies and notifies the parent', async () => {
  const { root, agent, child, exec, pre, runtime, config, notices, records, ask, question } = fixture({ real: true })
  const delegate = { ...agent, id: child.id, session: child }
  const call = { ...exec('click', { ...target, x: 2, y: 4 }), agent: delegate }
  assert.deepEqual(await ask({ ...question('cua-system-input'), agent: delegate }), consent('cua-system-input', 'Deny'))
  assert.equal((await pre(call)).kind, 'deny')
  assert.deepEqual(runtime.getPending(root.id), [])
  assert.equal(records[0].source, 'fault')
  assert.equal(records[0].calls, 0)
  assert.equal(notices.length, 2)
  config.trigger.subagents = false
  assert.equal(await pre(call), 'native')
  config.trigger.subagents = true
  child.mode = 'auto'
  assert.equal(await pre(call), 'native')
  assert.equal(records.length, 1)
})
