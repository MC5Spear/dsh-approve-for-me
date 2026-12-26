import test from 'node:test'
import assert from 'node:assert/strict'
import { bindApproval } from '../src/host/approval-hook.js'
import { missingCapabilities } from '../src/host/capability.js'
import { normalizeConfig } from '../src/config.js'
import { registerRpc } from '../src/host/rpc-service.js'
import { schemas } from '../typert.host.js'

function fixture() {
  const args = { command: 'pwd', sandbox_permissions: 'danger-full-access', justification: '查看目录' }
  const events = [
    { type: 'tool/call', data: { callId: 'c', name: 'pwsh', arguments: JSON.stringify(args) } },
    { type: 'approval/asked', data: { id: 'a', callId: 'c', toolName: 'pwsh' } },
    { type: 'approval/asked', data: { id: 'b', callId: 'other', toolName: 'pwsh' } },
  ]
  const root = {
    id: 'r', header: { id: 'r', cwd: '/project' }, mode: 'auto-approve',
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    snapshotEvents: () => events, surface: { nodes: [] },
  }
  const child = {
    ...root, id: 's', header: { id: 's', parentSession: 'r', origin: 'subagent' },
    mode: 'workspace-write', policy: 'never',
  }
  const hooks = {}, notices = [], changes = [], reviews = []
  const config = normalizeConfig({ ui: { language: 'zh' } })
  const result = { decision: 'rejected', source: 'model', rationale: '范围不明', nextStep: '请指定目录。', notify: 'all' }
  const agent = { session: root, inject: message => notices.push(message) }
  const request = {
    agent, callId: 'c', toolName: 'pwsh', reason: 'escalate sandbox to danger-full-access: inspect',
    displayReason: { en: 'Inspect', zh: '查看目录' }, signal: new AbortController().signal,
  }
  const ctx = {
    guardNotices: new WeakMap(),
    sessions: { get: id => ({ s: child, r: root })[id] },
    approval: { overrideOf: s => s.policy, request() {} },
    llm: { prepareCall() {}, stream() {}, listProviders() {}, listModels() {}, resolveModelInfo() {} },
    permissionPresets: { current: session => session.mode },
    agents: { get: id => id === 'r' ? { inject: msg => notices.push(msg) } : undefined },
    on(name, listener, options) {
      if (name === 'approval/request') assert.equal(options.prepend, true)
      hooks[name] = listener
    },
  }
  const dispose = bindApproval(ctx, {
    getConfig: () => config, createUserMessage: msg => msg,
    setApprovalPolicy(session, policy) { changes.push(policy); session.policy = policy },
    runtime: { request(r) { reviews.push(r); return result }, releaseInactive() {} },
  })
  const ask = () => hooks['approval/request'](request, () => 'native')
  return { ctx, root, child, args, config, hooks, changes, ask, reviews, notices, request, events, result, dispose }
}

test('live children follow root switches and hot updates, preserving user-selected ask on disposal', () => {
  const { ctx, child, root, config, hooks, dispose } = fixture()
  const manual = { ...child, id: 'custom', policy: 'ask' }
  ctx.sessions.list = () => [root, child, manual]
  hooks['loader/volatile-update']()
  assert.equal(child.policy, 'ask')
  config.trigger.subagents = false
  hooks['loader/volatile-update']()
  assert.equal(child.policy, 'never')
  config.trigger.subagents = true
  hooks['loader/volatile-update']()
  assert.equal(child.policy, 'ask')
  root.mode = 'workspace-write'
  hooks['session/event'](root, { type: 'permission/preset' })
  assert.equal(child.policy, 'never')
  root.mode = 'auto-approve'
  hooks['session/event'](root, { type: 'permission/preset' })
  assert.equal(child.policy, 'ask')
  dispose()
  assert.equal(child.policy, 'never')
  assert.equal(manual.policy, 'ask')
})

test('official auto, standard modes, disabled and unrelated requests stay with DSH', async () => {
  const { root, request, config, ask, reviews } = fixture()
  for (root.mode of ['auto', 'read-only', 'workspace-write', 'danger-full-access']) {
    assert.equal(await ask(), 'native')
  }
  root.mode = 'auto-approve'
  config.enabled = false
  assert.equal(await ask(), 'native')
  config.enabled = true
  request.reason = 'Approval required by a hook'
  assert.equal(await ask(), 'native')
  assert.equal(reviews.length, 0)
})

test('approval links the exact call and audit ID, passes translations, and respects notify', async () => {
  const { args, request, result, ask, reviews, notices } = fixture()
  assert.equal(await ask(), 'rejected')
  assert.equal(reviews[0].approvalId, 'a')
  assert.equal(reviews[0].requestedMode, args.sandbox_permissions)
  assert.deepEqual(reviews[0].args, args)
  assert.equal(reviews[0].displayReason, request.displayReason)
  assert.equal(reviews[0].signal, request.signal)
  assert.equal(notices[0].source.kind, 'user-approval')
  assert.match(notices[0].content[0].text, /范围不明.*请指定目录/)
  result.notify = 'off'
  await ask()
  result.notify = 'reject'
  result.decision = 'allowed-once'
  assert.equal(await ask(), 'allowed-once')
  assert.equal(notices.length, 1)
})

test('host-selected escalation also covers plugin management and excludes mismatched requests', async () => {
  const { ask, request, events, reviews } = fixture()
  request.reason = 'escalate sandbox to workspace-write: wrong mode'
  assert.equal(await ask(), 'native')
  request.toolName = events[0].data.name = events[1].data.toolName = 'plugin_manager'
  events[0].data.arguments = '{"action":"list_plugins"}'
  request.reason = 'escalate sandbox to danger-full-access: plugin_manager'
  assert.equal(await ask(), 'rejected')
  assert.equal(reviews[0].requestedMode, 'danger-full-access')
  assert.deepEqual(reviews[0].args, { action: 'list_plugins' })
})

test('guard notices reach only the root, distinguish silent rejections and expire without a pending card', async t => {
  const { ctx, child, ask, request, result, notices, events } = fixture()
  const rpc = registerRpc({}, class {}, { host: ctx, runtime: { getPending: () => [] } })
  const pending = sessionId => schemas.getPending.output.parse(rpc.getPending({ sessionId }))
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  request.agent.session = child
  Object.assign(result, { source: 'guard', ruleId: 'H2', notify: 'off' })
  assert.equal(await ask(), 'rejected')
  assert.equal(notices.length, 0)
  assert.deepEqual(pending('s'), { items: [] })
  assert.deepEqual(pending('r'), { items: [], notices: [{
    approvalId: 'a', ruleId: 'H2', rationale: result.rationale, nextStep: result.nextStep, notified: false,
  }] })
  result.notify = 'reject'
  for (const id of ['b', 'c', 'd']) {
    events[1].data.id = id
    await ask()
  }
  assert.equal(notices.length, 6)
  assert.deepEqual(pending('r').notices.map(item => [item.approvalId, item.notified]),
    [['b', true], ['c', true], ['d', true]])
  now += 30_001
  assert.deepEqual(pending('r'), { items: [] })
})

test('a nested PTC operation binds its own object arguments and subcall ID', async () => {
  const { events, args, ask, reviews } = fixture()
  events[0] = { type: 'tool/ptc-dispatch-start', data: { name: 'pwsh', subCallId: 'c', arguments: args } }
  assert.equal(await ask(), 'rejected')
  assert.equal(reviews[0].args.command, 'pwd')
})

test('local delegation uses the live root mode, sets ask once, and explains refusal to the parent', async () => {
  const { child, root, config, hooks, changes, ask, request, reviews, notices } = fixture()
  request.agent.session = child
  const start = () => hooks['subagent/start']({ id: child.id, local: true, parentSessionId: root.id })
  config.trigger.subagents = false
  start()
  assert.equal(await ask(), 'native')
  config.trigger.subagents = true
  root.mode = 'auto'
  start()
  assert.equal(await ask(), 'native')
  root.mode = 'auto-approve'
  assert.deepEqual(changes, [])
  hooks['agent/created']({ agent: request.agent })
  start()
  assert.deepEqual(changes, ['ask'])
  assert.equal(await ask(), 'rejected')
  assert.equal(reviews[0].rootSessionId, root.id)
  assert.equal(reviews[0].sessionId, child.id)
  assert.equal(notices.length, 2)
  root.mode = 'workspace-write'
  assert.equal(await ask(), 'native')
})

test('subagent/start can enable a local child when agent/created was missed', () => {
  const { child, hooks, changes } = fixture()
  hooks['subagent/start']({ id: child.id, local: false })
  assert.deepEqual(changes, [])
  hooks['subagent/start']({ id: child.id, local: true })
  assert.deepEqual(changes, ['ask'])
})

test('workspace-write children display auto-approve while read-only children keep their sandbox', () => {
  const { ctx, root, child, hooks, dispose } = fixture()
  const readonly = {
    ...child, id: 'ro', mode: 'read-only', sandbox: 'read-only', policy: 'never',
  }
  child.sandbox = 'workspace-write'
  const presetSets = []
  ctx.sandboxPolicy = { resolve: ({ session }) => ({ mode: session.sandbox }) }
  ctx.permissionPresets.set = (session, preset) => {
    presetSets.push([session.id, preset])
    session.mode = preset
    session.policy = 'ask'
  }
  ctx.sessions.list = () => [root, child, readonly]
  hooks['loader/volatile-update']()
  assert.deepEqual(presetSets, [['s', 'auto-approve']])
  assert.equal(child.mode, 'auto-approve')
  assert.equal(child.policy, 'ask')
  assert.equal(readonly.mode, 'read-only')
  assert.equal(readonly.policy, 'ask')
  dispose()
  assert.equal(child.policy, 'never')
  assert.equal(readonly.policy, 'never')
})

test('a child finishes with its original policy and can resume under the current root mode', async () => {
  const { hooks, child, config } = fixture()
  hooks['agent/created']({ agent: { session: child } })
  const end = hooks['session/event'](child, { type: 'turn/end' })
  assert.equal(child.policy, 'ask')
  await end
  assert.equal(child.policy, 'never')
  config.enabled = false
  await hooks['session/event'](child, { type: 'turn/start' })
  assert.equal(child.policy, 'never')
  config.enabled = true
  const start = hooks['session/event'](child, { type: 'turn/start' })
  assert.equal(child.policy, 'never')
  await start
  assert.equal(child.policy, 'ask')
})

test('capabilities identify unavailable service methods', () => {
  const { ctx } = fixture()
  assert.deepEqual(missingCapabilities(ctx), [])
  delete ctx.llm.prepareCall
  delete ctx.sessions
  assert.deepEqual(missingCapabilities(ctx), ['sessions.get', 'llm.prepareCall'])
})
