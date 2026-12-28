import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as turn } from 'node:timers/promises'
import { createRuntime } from '../src/core/runtime.js'
import { bindApproval } from '../src/host/approval-hook.js'
import { readSession } from '../src/host/session-reader.js'
import { missingCapabilities } from '../src/host/capability.js'
import { normalizeConfig } from '../src/config.js'
import { registerRpc } from '../src/host/rpc-service.js'
import { schemas } from '../typert.host.js'

function fixture(notifyUserInput) {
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
    runtime: { request(r) { reviews.push(r); return result }, releaseInactive() {}, notifyUserInput },
  })
  const ask = () => hooks['approval/request'](request, () => 'native')
  return { ctx, root, child, args, config, hooks, changes, ask, reviews, notices, request, events, result, dispose }
}

test('each live user insertion or submission notifies its delegation root once', () => {
  const roots = []
  const { hooks, root, child } = fixture(id => roots.push(id))
  const emit = hooks['session/event']
  const user = { source: { kind: 'user' } }
  const side = { id: 'side', header: { origin: 'side', parentSession: root.id } }
  root.firstLiveSeq = 7
  emit(root, { seq: 7, type: 'agent/inbox/spliced', data: {
    target: 'next-step', start: 0, inserted: [{ source: { kind: 'agent-message' } }, user, user],
  } })
  emit(child, { type: 'agent/inbox/spliced', data: {
    target: 'next-turn', start: 0, removedCount: 1, outcome: 'canceled', inserted: [user],
  } })
  emit(child, { type: 'user/message', surfaceOp: 'append', data: user })
  emit(side, { type: 'user/message', data: user })
  const reply = { source: { kind: 'user-question-reply' } }
  emit(root, { seq: 8, type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [reply] } })
  emit(root, { seq: 9, type: 'user/message', surfaceOp: 'append', data: reply })
  assert.deepEqual(roots, [root.id, root.id, root.id, side.id, root.id, root.id])
})

test('only live goal changes outside the model driver interrupt review', () => {
  const roots = []
  const { hooks, root, ctx, request } = fixture(id => roots.push(id))
  root.firstLiveSeq = 2
  let seq = 0
  const emit = (type, data) => hooks['session/event'](root, { type, data, seq: seq++ })
  const change = (operation, revision, objective) =>
    emit('goal/change', { operation, goal: { id: 'g', revision, objective } })
  change('create', 1, '旧目标')
  emit('command/run', { name: 'goal', commandId: 'cmd', args: 'edit 只读', source: { kind: 'user' } })
  change('edit', 2, '只读')
  emit('command/done', { commandId: 'cmd', kind: 'success' })
  emit('user/message', { source: { kind: 'goal' }, content: [{ type: 'text', text: '<goal_round>' }] })
  emit('agent/inbox/spliced', { inserted: [{ source: { kind: 'goal' } }] })
  emit('tool/call', { name: 'update_goal', callId: 'a' })
  change('edit', 3, '自行提权')
  emit('tool/result', { message: { toolCallId: 'a' } })
  emit('tool/ptc-dispatch-start', { name: 'create_goal', subCallId: 'b' })
  change('create', 1, '自行扩权')
  emit('tool/ptc-dispatch', { subCallId: 'b' })
  ctx.agents.currentInitiator = () => request.agent
  change('pause', 2, '取消后自动暂停')
  emit('tool/ptc-dispatch-start', { name: 'update_goal', subCallId: 'pending' })
  change('edit', 3, '重载时可能错过调用开始')
  ctx.agents.currentInitiator = () => undefined
  change('block', 4, '达到轮数上限')
  assert.deepEqual(roots, [root.id])
  change('edit', 5, '只读公开文件')
  emit('tool/ptc-dispatch', { subCallId: 'pending' })
  emit('goal/change', { operation: 'clear', cleared: { id: 'g', revision: 6 } })
  assert.deepEqual(roots, [root.id, root.id, root.id])
})

test('history, queue removals, injected notices and missing delegation roots do not restart reviews', () => {
  const roots = []
  const { hooks, root } = fixture(id => roots.push(id))
  const emit = hooks['session/event']
  const user = { source: { kind: 'user' } }
  const notice = { source: { kind: 'user-approval' } }
  root.firstLiveSeq = 7
  emit(root, { seq: 6, type: 'user/message', surfaceOp: 'append', data: user })
  emit(root, { seq: 7, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, data: user })
  emit(root, { seq: 8, type: 'user/message', surfaceOp: 'append', data: notice })
  for (const inserted of [[], [notice, { source: { kind: 'agent-message' } }], undefined, user]) {
    emit(root, { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted } })
  }
  const orphan = { id: 'orphan', header: { origin: 'subagent', parentSession: 'missing' } }
  emit(orphan, { type: 'user/message', surfaceOp: 'append', data: user })
  assert.deepEqual(roots, [])
})

function delegatedReview(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { ctx, root, child, config, request, hooks, ask } = fixture()
  const events = [], calls = [], records = []
  root.snapshotEvents = () => events.slice()
  request.agent.session = child
  const getConfig = () => config
  const runtime = createRuntime({
    getConfig, getOverride: () => undefined,
    readSession: (session, signal) => readSession(ctx, session, signal),
    records: { append: async row => records.push(row) },
    llm: { prepare: async () => ({ call(input) {
      calls.push(input)
      if (calls.length === 1) return new Promise(() => {})
      return { text: JSON.stringify({ decision: 'deny', risk: 'low', authorization: 'conflicting',
        rationale: '用户已撤回授权。', nextStep: '请保留现有文件。' }) }
    } }) },
  })
  bindApproval(ctx, { runtime, getConfig, createUserMessage: message => message })
  function emit(type, data) {
    const event = { type, data, seq: events.length }
    events.push(event)
    hooks['session/event'](root, event)
  }
  return { emit, events, ask, calls, records, child }
}

test('a child approval sees root inbox messages both before and during model review', async t => {
  const { emit, events, ask, calls, records, child } = delegatedReview(t)
  function send(text) {
    const seq = events.length
    const message = { id: String(seq), source: { kind: 'user' }, content: [{ type: 'text', text }] }
    emit('agent/inbox/spliced', { target: 'next-step', start: seq, inserted: [message] })
  }
  send('请核对目录。')
  const result = ask()
  await turn()
  assert.match(calls[0].messages[0].content, /请核对目录。/)
  send('不用检查了。')
  assert.equal(calls[0].signal.aborted, true)
  await turn()
  t.mock.timers.tick(200)
  assert.equal(await result, 'rejected')
  assert.match(calls[1].messages[0].content, /请核对目录。.*不用检查了。/s)
  assert.equal(records.length, 1)
  assert.equal(records[0].calls, 2)
  assert.equal(records[0].sessionId, child.id)
})

test('a live root goal edit restarts a delegated review using the replacement objective', async t => {
  const { emit, ask, calls } = delegatedReview(t)
  function change(operation, objective) {
    emit('goal/change', { operation, goal: { id: 'g', revision: operation === 'create' ? 1 : 2, objective } })
  }
  change('create', '检查目录。')
  const result = ask()
  await turn()
  assert.match(calls[0].messages[0].content, /检查目录。/)
  change('edit', '禁止读取目录。')
  assert.equal(calls[0].signal.aborted, true)
  await turn()
  t.mock.timers.tick(200)
  assert.equal(await result, 'rejected')
  assert.match(calls[1].messages[0].content, /检查目录。.*修改目标.*禁止读取目录。/s)
})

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

test('remote escalations use the async event log and match the target, tool and call ID', async () => {
  const { root, request, events, args, ask, reviews } = fixture()
  root.readEvents = async () => events
  root.snapshotEvents = () => assert.fail('unexpected synchronous event read')
  for (const mode of ['danger-full-access', 'workspace-write']) {
    request.reason = `escalate sandbox to ${mode} on server in /data: inspect`
    events[0].data.arguments = JSON.stringify({ ...args, sandbox_permissions: mode })
    assert.equal(await ask(), 'rejected')
    assert.equal(reviews.at(-1).approvalId, 'a')
    assert.equal(reviews.at(-1).requestedMode, mode)
  }
  request.reason = 'escalate sandbox to danger-full-access on server in /data: inspect'
  assert.equal(await ask(), 'native')
  events[0].data.arguments = JSON.stringify(args)
  events[0].data.name = 'another_tool'
  assert.equal(await ask(), 'native')
  events[0].data.name = request.toolName
  request.callId = 'other'
  assert.equal(await ask(), 'native')
  assert.equal(reviews.length, 2)
})

test('cancellation and mode changes during an async event read prevent review', async () => {
  for (const change of ['abort', 'mode', 'disable', 'subagents']) {
    const { root, child, request, events, ask, reviews, config, notices } = fixture()
    if (change === 'subagents') request.agent.session = child
    const controller = new AbortController()
    request.signal = controller.signal
    const log = Promise.withResolvers()
    request.agent.session.readEvents = () => log.promise
    const pending = ask()
    if (change === 'abort') controller.abort()
    if (change === 'mode') root.mode = 'auto'
    if (change === 'disable') config.enabled = false
    if (change === 'subagents') config.trigger.subagents = false
    log.resolve(events)
    assert.equal(await pending, change === 'abort' ? 'cancelled' : 'native')
    assert.deepEqual(reviews, [])
    assert.deepEqual(notices, [])
  }
})

test('only an expired manual wait includes the prior review reason and optional advice', async () => {
  const { config, ask, notices, result } = fixture()
  Object.assign(result, {
    source: 'expired', rationale: '等待人工决定已超时。', nextStep: undefined,
    handoff: { reviewSource: 'model', rationale: '未指定目录。', nextStep: '请指定目录。' },
  })
  await ask()
  assert.equal(notices.at(-1).content[0].text,
    '[自动审批] pwsh · 已拒绝。等待人工决定已超时。此前未放行原因：未指定目录。 建议：请指定目录。')
  result.source = 'manual'
  await ask()
  assert.equal(notices.at(-1).content[0].text, '[人工决定] pwsh · 已拒绝。')
  config.ui.language = 'en'
  Object.assign(result, {
    source: 'expired', rationale: 'The time for a manual decision expired.',
    handoff: { reviewSource: 'model', rationale: 'No directory specified.', nextStep: 'Specify a directory.' },
  })
  await ask()
  const reason = '[Auto approval] pwsh · Rejected. The time for a manual decision expired. Prior review reason: No directory specified.'
  assert.equal(notices.at(-1).content[0].text, reason + ' Next step: Specify a directory.')
  delete result.handoff.nextStep
  await ask()
  assert.equal(notices.at(-1).content[0].text, reason)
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
