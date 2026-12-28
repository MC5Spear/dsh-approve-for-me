import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeConfig, resolveModel } from '../src/config.js'
import { classifyCua, createVisualPolicy, isAppAction, resolveVisualModel } from '../src/core/visual-policy.js'

test('visual selection respects ordinary priority, the session override and the chosen effort', () => {
  const config = normalizeConfig({
    reviewer: { model: 'p/global', effort: 'low', modelRules: [{ parent: 'p/main', model: 'p/rule', effort: 'high' }] },
    visual: { model: 'p/vision', effort: 'medium' },
  })
  const chosen = { model: 'p/vision', effort: 'medium', source: 'visual' }
  const manual = { model: 'p/manual', effort: 'max' }
  const resolve = (execution, override, capable) => resolveVisualModel(config, execution, override, id => id === capable)
  for (const [execution, override] of [['p/main', manual], ['p/main'], ['p/other']]) {
    const normal = resolveModel(config, execution, override)
    config.visual.modelPolicy = 'follow'
    assert.deepEqual(resolve(execution, override), normal)
    config.visual.modelPolicy = 'prefer'
    assert.deepEqual(resolve(execution, override, normal.model), override ? normal : chosen)
    assert.deepEqual(resolve(execution, override), chosen)
    config.visual.modelPolicy = 'fallback'
    assert.deepEqual(resolve(execution, override, normal.model), normal)
    assert.deepEqual(resolve(execution, override), chosen)
  }
  config.reviewer.model = ''
  config.visual.effort = 'auto'
  assert.deepEqual(resolve('p/other', undefined, 'p/other'), { model: 'p/other', effort: 'low', source: 'execution' })
  assert.deepEqual(resolve('p/other'), { ...chosen, effort: '' })
  config.visual.model = ''
  for (const policy of ['prefer', 'fallback']) {
    config.visual.modelPolicy = policy
    assert.deepEqual(resolve('p/main', manual), { ...manual, source: 'session' })
  }
})

test('all 25 Windows CUA operations have a category', () => {
  const groups = {
    read: 'getCapabilities listApps findApps listWindows getState listActions getActionSchema screenshot',
    app: 'getApp',
    write: 'launchApp activate show performAction invoke setValue selectText typeText paste pressKey sendKeyEvent mouseMove toggleMouse click scroll drag',
  }
  const methods = new Set()
  for (const [kind, list] of Object.entries(groups)) {
    for (const method of list.split(' ')) {
      assert.equal(classifyCua(method), kind, method)
      methods.add(method)
    }
  }
  assert.equal(methods.size, 25)
  assert.equal(classifyCua('run_code'), undefined)
  assert.equal(classifyCua('toString'), undefined)
})

test('windowless actions respect host capabilities and do not admit pointer coordinates', () => {
  const windows = { appLevelAccessibility: false, keyboard: ['window'] }
  const app = { appLevelAccessibility: true, keyboard: ['app', 'window'] }
  const action = (method, params = {}) => ({ method, params: { appHandle: 'editor', ...params } })
  for (const method of ['activate', 'launchApp', 'show', 'sendKeyEvent']) {
    assert.equal(isAppAction(action(method), windows), true)
    assert.equal(isAppAction(action(method, { windowId: 'w' }), app), false)
    assert.equal(isAppAction(action(method, { appHandle: undefined })), false)
  }
  for (const method of ['typeText', 'paste', 'pressKey']) {
    assert.equal(isAppAction(action(method), windows), false)
    assert.equal(isAppAction(action(method), app), true)
  }
  const element = { snapshotId: 's', elementId: 'e' }
  for (const method of ['invoke', 'performAction', 'setValue', 'selectText', 'click', 'mouseMove']) {
    assert.equal(isAppAction(action(method, element), windows), false)
    assert.equal(isAppAction(action(method), app), false)
    assert.equal(isAppAction(action(method, element), app), true)
    assert.equal(isAppAction(action(method, { ...element, x: 0, y: 1 }), app), false)
  }
  for (const method of ['drag', 'scroll', 'toggleMouse']) assert.equal(isAppAction(action(method, element), app), false)
})

const agent = { id: 's' }
const outer = {
  agent, name: 'cua_run_code', rootCallId: 'r', callId: 'r',
  arguments: { code: 'await perform()', description: 'edit' },
}
function call(method, params = {}, exec = {}) {
  return {
    ...outer, name: 'cua', callId: 'child', ...exec,
    arguments: { method, params: { appHandle: 'a', windowId: 'w', ...params } },
  }
}

test('batch starts at the first write, stays pending until a final answer, and is scoped to the reviewed window', () => {
  const policy = createVisualPolicy()
  policy.begin(outer)
  const click = call('click')
  assert.deepEqual(policy.program(click), outer.arguments)
  for (const method of ['getApp', 'screenshot', 'getState']) assert.equal(policy.check(call(method), 'batch'), 'pass')
  assert.equal(policy.check(click, 'session'), 'pass')
  assert.equal(policy.check(click, 'batch'), 'review')
  assert.equal(policy.denied(click), false)
  assert.equal(policy.check(click, 'batch'), 'review')
  policy.decide(click, true, 'batch')
  policy.end(click)
  assert.equal(policy.check(call('paste'), 'batch'), 'pass')
  assert.equal(policy.check(click, 'per-action'), 'review')
  assert.equal(policy.check(call('pressKey', { appHandle: 'b' }), 'batch'), 'review')
  assert.equal(policy.check(call('pressKey', { windowId: 'other' }), 'batch'), 'review')
  assert.equal(policy.check(call('typeText', { windowId: undefined }), 'batch'), 'review')
  assert.equal(policy.check({ ...click, rootCallId: 'another' }, 'batch'), 'review')
  assert.equal(policy.check({ ...click, agent: { id: 'other' } }, 'batch'), 'review')
  policy.end(outer)
  assert.equal(policy.program(click), undefined)
  assert.equal(policy.check(click, 'batch'), 'review')
  policy.decide(click, true, 'per-action')
  assert.equal(policy.check(click, 'per-action'), 'review')
  assert.equal(policy.check(click, 'batch'), 'review')
})

test('a final rejection stops the batch without changing unrelated tools or sessions', () => {
  for (const mode of ['batch', 'per-action']) {
    const policy = createVisualPolicy()
    const click = call('click')
    policy.decide(click, true, mode)
    policy.decide(call('getApp'), false, mode)
    assert.equal(policy.denied(click), true)
    for (const method of ['click', 'getApp', 'getState', 'screenshot', 'toggleMouse']) {
      assert.equal(policy.check(call(method), mode), 'deny', method)
    }
    assert.equal(policy.check({ ...click, name: 'shell' }, mode), 'pass')
    assert.equal(policy.check({ ...click, agent: { id: 'other' } }, mode), 'review')
    assert.equal(policy.check({ ...click, rootCallId: 'other' }, mode), 'review')
    policy.end(outer)
    assert.equal(policy.denied(click), false)
  }
})

test('only successful dispatches track matched releases across programs, with separate input routes and Agent identities', () => {
  const dispatched = { value: { dispatched: true } }
  for (const [method, field, input] of [['sendKeyEvent', 'key', 'Shift'], ['toggleMouse', 'mouseButton', 'left']]) {
    const policy = createVisualPolicy()
    const down = call(method, { direction: 'down', [field]: input, useSystemInput: true })
    const up = (extra, owner = agent) => call(method, { ...down.arguments.params, direction: 'up', ...extra },
      { rootCallId: 'later', agent: owner })
    const check = exec => policy.check(exec, 'per-action')
    policy.decide(up(), false)
    for (const bad of [{ isError: true, ...dispatched }, { value: { dispatched: false } }, { value: {} }]) {
      policy.result(down, bad)
      assert.equal(check(up()), 'deny')
    }
    policy.result(down, dispatched)
    policy.result(outer, { value: {} })
    policy.end(outer)
    assert.equal(check(up()), 'pass')
    for (const change of [{ appHandle: 'other' }, { windowId: 'next' }, { [field]: 'other' },
      { direction: 'down' }, { useSystemInput: false }]) {
      assert.equal(check(up(change)), 'deny')
    }
    assert.equal(check(up({}, { id: agent.id })), 'deny')
    policy.result(up(), { value: { dispatched: false } })
    assert.equal(check(up()), 'pass')
    policy.result(up(), dispatched)
    assert.equal(check(up()), 'deny')
    policy.result(down, dispatched)
    policy.result(outer, { isError: true })
    assert.equal(check(up()), 'deny')
    policy.result(down, dispatched)
    policy.invalidate(outer)
    assert.equal(check(up()), 'deny')
  }
})
