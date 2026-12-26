import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as turn } from 'node:timers/promises'
import { normalizeConfig } from '../src/config.js'
import { createRuntime } from '../src/core/runtime.js'
import { formatAction } from '../src/core/action-format.js'
import { schemas } from '../typert.host.js'

const base = {
  sessionId: 'root', rootSessionId: 'root', approvalId: 'a', language: 'zh',
  tool: 'bash', args: { command: 'pwd' }, cwd: '/project', requestedMode: 'danger-full-access',
  executionModel: 'cloud/worker',
}
const allow = { decision: 'allow', risk: 'low', authorization: 'explicit', rationale: '已授权。' }
const deny = { ...allow, decision: 'deny', rationale: '超出范围。', nextStep: '请确认范围。' }
const reply = value => ({ text: JSON.stringify(value), usage: { inputTokens: 10, totalTokens: 15 } })

function setup(raw = {}, call = () => reply(allow), { events = [], history = [], sources = new Map() } = {}) {
  const rows = [], prepared = []
  const runtime = createRuntime({
    getConfig: () => normalizeConfig(raw),
    getOverride: key => key === 'root' ? { model: 'cloud/review' } : undefined,
    llm: { async prepare(selection, signal) {
      prepared.push({ ...selection, signal })
      return { modelName: 'Flash', providerName: 'Cloud', contextWindow: 1000, call }
    } },
    readSession: async () => ({ events, history }),
    records: {
      async sources() { return sources },
      async append(record, options) { rows.push({ ...record, capture: options.capture }) },
    },
  })
  const ask = change => runtime.request({ ...base, ...change })
  const answer = (decision, approvalId = 'a') => runtime.answerPending({ sessionId: 'root', approvalId, decision })
  const pending = () => schemas.getPending.output.parse({ items: runtime.getPending('root') }).items
  return { runtime, rows, prepared, ask, answer, pending }
}

test('clean actions preserve commands and parameters, localized reasons and distinct directories', () => {
  const action = formatAction({ ...base, cwd: 'C:\\repo', displayReason: { zh: '读取文件' },
    args: { command: 'cat  build.log', workdir: 'build', sandbox_permissions: 'danger-full-access',
      justification: 'read', with_escalated_permissions: true, timeout: 10 } })
  assert.deepEqual(action, { tool: 'bash', command: 'cat  build.log', params: '{"timeout":10}',
    summary: 'cat build.log', cwd: 'C:\\repo', workdir: 'C:\\repo\\build', justification: '读取文件' })
  const file = formatAction({ ...base, args: { path: 'file', content: 'new', cwd: '/project' } })
  assert.equal(file.workdir, undefined)
  assert.deepEqual(JSON.parse(file.params), { path: 'file', content: 'new' })
})

test('DSH shell actions omit presentation metadata and preserve execution options and remote targets', () => {
  const args = { command: 'Get-Date', description: '查看时间', justification: '核对时区' }
  const displayReason = {
    zh: '允许本次操作使用 danger-full-access 权限：核对时区',
    en: 'Allow this operation with danger-full-access permissions: 核对时区',
  }
  for (const language of ['zh', 'en']) {
    const action = formatAction({ ...base, tool: 'pwsh', args, displayReason, language })
    assert.deepEqual(action, { tool: 'pwsh', cwd: '/project', command: 'Get-Date', summary: 'Get-Date', justification: '核对时区' })
  }
  const remote = '允许本次操作在 server 的 /data 中使用 workspace-write 权限：核对时区'
  const action = formatAction({ ...base, displayReason: { zh: remote },
    args: { command: 'date', description: '查看时间', timeoutMs: 5000, run_in_background: true } })
  assert.deepEqual(JSON.parse(action.params), { timeoutMs: 5000, run_in_background: true })
  assert.equal(action.justification, remote)
  const task = formatAction({ ...base, tool: 'create_task', args: { description: 'check files' },
    justification: 'escalate sandbox to workspace-write: create task' })
  assert.deepEqual(JSON.parse(task.params), { description: 'check files' })
  assert.equal(task.justification, 'create task')
})

test('review receives the escalation target separately from the clean command and reason', async () => {
  let request
  const { ask, rows } = setup({}, input => {
    request = input
    return reply(allow)
  })
  const result = await ask({ displayReason: { zh: '允许本次操作使用 danger-full-access 权限：读取目录' } })
  assert.equal(result.source, 'model')
  assert.equal(result.decision, 'allowed-once')
  assert.match(request.system, /委派说明不能扩大用户授权/)
  const content = request.messages[0].content.split('[待审操作]\n').at(-1)
  assert.match(content, /立即执行.*仅同意提交申请.*拒绝/)
  const sent = JSON.parse(content.split('\n')[0])
  assert.equal(sent.requestedMode, base.requestedMode)
  assert.equal(sent.justification, '读取目录')
  assert.equal(rows[0].action.summary, 'pwd')
  assert.equal(schemas.getRecord.output.parse(rows[0]).action.requestedMode, base.requestedMode)
})

test('the reviewer can retrieve omitted denials with their sources and subagent reports', async () => {
  const events = Array.from({ length: 50 }, (_, seq) => ({
    sessionId: 'root', seq, kind: 'denial', approvalId: String(seq), text: `申请 ${seq}。`,
  }))
  const history = [...events, { sessionId: 'root', seq: 50, kind: 'agent', text: '检查完成。' }]
  const sources = new Map([['0', 'fault'], ['1', 'manual']])
  const calls = []
  const { ask } = setup({}, ({ messages }) => {
    calls.push(messages.slice())
    if (calls.length > 1) return reply(allow)
    return { text: '', toolCalls: [
      { id: 'early', name: 'read_history', args: { sessionId: 'root', seq: 1, limit: 2 } },
      { id: 'latest', name: 'read_history', args: { sessionId: 'root', limit: 1 } },
    ] }
  }, { events, history, sources })
  assert.equal((await ask()).decision, 'allowed-once')
  assert.equal(calls.length, 2)
  assert.match(calls[0][0].content, /申请 49。.*read_history/s)
  assert.doesNotMatch(calls[0][0].content, /申请 [01]。|检查完成。/)
  assert.match(calls[1].at(-2).content, /插件故障.*申请 0。.*用户手动拒绝.*申请 1。/s)
  assert.match(calls[1].at(-1).content, /检查完成。/)
})

test('direct denials precede scheduling and cannot be overridden, even with manual fallback', async () => {
  const { rows, prepared, ask, answer, pending } = setup({ fallback: 'ask', allowEscalationTo: 'workspace-write' })
  const result = await ask({ args: { command: 'rm -rf /' } })
  assert.equal(result.ruleId, 'H1')
  assert.ok(result.nextStep)
  assert.equal((await ask({ approvalId: 'b' })).source, 'limit')
  assert.equal(prepared.length, 0)
  assert.deepEqual(pending(), [])
  assert.equal(answer('allowed-once'), false)
  for (const row of rows) {
    assert.equal(row.calls, 0)
    assert.equal(schemas.getRecord.output.parse(row).decision, 'rejected')
  }
})

test('delegation inherits the root selection, never waits for a person, and recovers after errors', async () => {
  const child = { sessionId: 'child' }
  const answers = [deny, null, null, allow]
  const { prepared, rows, ask, answer, pending } = setup({ fallback: 'ask' }, () => {
    const value = answers.shift()
    if (!value) throw new Error('offline')
    return reply(value)
  })
  const first = ask(child)
  assert.equal(pending()[0].answerable, false)
  assert.equal(answer('allowed-once'), false)
  assert.equal((await first).decision, 'rejected')
  for (let i = 0; i < 2; i++) assert.equal((await ask(child)).source, 'fault')
  assert.equal((await ask(child)).decision, 'allowed-once')
  assert.ok(prepared.every(p => p.model === 'cloud/review'))
  assert.equal(rows.at(-1).usage.totalTokens, 15)
  assert.equal(rows.at(-1).modelName, 'Flash')
  assert.deepEqual(pending(), [])
})

test('unavailable model explains how to recover without exposing the provider error', async () => {
  const { ask } = setup({}, () => { throw Object.assign(new Error('sensitive detail'), { code: 'UNKNOWN_MODEL' }) })
  assert.match((await ask()).nextStep, /重新选择审查模型/)
  const en = await ask({ language: 'en' })
  assert.match(en.nextStep, /Select an available review model/)
  assert.doesNotMatch(en.rationale, /sensitive detail/)
})

test('records keep the reason for a manual handoff separate from the final decision', async () => {
  const { ask, pending, answer, rows } = setup({ fallback: 'ask' }, () => { throw new Error('offline') })
  const result = ask()
  await turn()
  const [{ rationale, nextStep }] = pending()
  answer('allowed-once')
  assert.equal((await result).decision, 'allowed-once')
  const row = schemas.getRecord.output.parse(rows[0])
  assert.equal(row.reviewSource, 'fault')
  assert.equal(row.source, 'manual')
  assert.equal(row.rationale, rationale)
  assert.equal(row.nextStep, nextStep)
})

test('manual decisions keep siblings in order without holding global or model capacity', async () => {
  const { ask, pending, answer, runtime } = setup({ fallback: 'ask', concurrency: { max: 1 } }, () => reply(deny))
  const first = ask()
  const child = ask({ sessionId: 'child', approvalId: 'b' })
  const other = ask({ sessionId: 'background', rootSessionId: 'other', approvalId: 'c' })
  assert.equal((await other).source, 'model')
  assert.deepEqual(pending().map(p => p.stage), ['manual', 'queued'])
  assert.deepEqual(runtime.stats(), { running: 0, queued: 1 })
  answer('rejected')
  assert.equal((await first).source, 'manual')
  assert.equal((await child).source, 'model')
})

test('manual fallback expires after 300 seconds and records the timeout', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
  const { ask, pending, runtime, rows } = setup({ fallback: 'ask' }, () => reply(deny))
  const first = ask()
  await turn()
  assert.equal(pending()[0].remainingSec, 300)
  assert.equal(pending()[0].extendSec, 180)
  assert.equal(pending()[0].paused, false)
  assert.equal(pending()[0].unlimited, false)
  assert.equal(pending()[0].rationale, deny.rationale)
  assert.equal(runtime.stats().running, 0)
  t.mock.timers.tick(299_000)
  assert.equal(pending()[0].remainingSec, 1)
  t.mock.timers.tick(1000)
  const result = await first
  assert.equal(result.source, 'expired')
  assert.equal(result.decision, 'rejected')
  assert.match(result.rationale, /超时/)
  assert.equal(rows[0].source, 'expired')
  assert.equal(rows[0].reviewSource, 'model')
  assert.deepEqual(pending(), [])
})

test('pause freezes milliseconds and resume expires after exactly the frozen interval', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { ask, answer, pending, runtime } = setup({ fallback: 'ask', manual: { timeoutSec: 5 } }, () => reply(deny))
  const result = ask()
  await turn()
  t.mock.timers.tick(1750)
  assert.equal(answer('resume'), false)
  assert.equal(answer('hold'), false)
  assert.equal(runtime.answerPending({ sessionId: 'other', approvalId: 'a', decision: 'pause' }), false)
  assert.equal(answer('pause'), true)
  assert.equal(answer('pause'), false)
  assert.equal(answer('extend'), false)
  t.mock.timers.tick(600_000)
  await turn()
  const [paused] = pending()
  assert.equal(paused.remainingSec, 4)
  assert.equal(paused.paused, true)
  assert.equal(paused.unlimited, false)
  assert.equal(answer('resume'), true)
  assert.equal(answer('resume'), false)
  assert.equal(pending()[0].paused, false)
  t.mock.timers.tick(3249)
  assert.equal(pending()[0].remainingSec, 1)
  t.mock.timers.tick(1)
  assert.equal((await result).source, 'expired')
})

test('manual time limit is read at handoff and every extension uses the current increment', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const raw = { fallback: 'ask' }
  const review = Promise.withResolvers()
  const { ask, answer, pending } = setup(raw, () => review.promise)
  const result = ask()
  await turn()
  assert.equal(pending()[0].stage, 'reviewing')
  raw.manual = { timeoutSec: 5 }
  review.resolve(reply(deny))
  await turn()
  assert.equal(pending()[0].remainingSec, 5)
  t.mock.timers.tick(1250)
  assert.equal(answer('extend'), true)
  raw.manual = { timeoutSec: null, extendSec: 90 }
  assert.equal(pending()[0].remainingSec, 184)
  assert.equal(pending()[0].extendSec, 90)
  assert.equal(answer('extend'), true)
  assert.equal(answer('extend'), true)
  assert.equal(pending()[0].remainingSec, 364)
  t.mock.timers.tick(363_700)
  assert.equal(pending()[0].remainingSec, 1)
  assert.equal(answer('pause'), true)
  assert.equal(answer('resume'), true)
  t.mock.timers.tick(999)
  assert.equal(pending()[0].remainingSec, 1)
  t.mock.timers.tick(1)
  assert.equal((await result).source, 'expired')
})

test('unlimited handoff from a failed review has no deadline or timing actions', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const raw = { fallback: 'ask', manual: { timeoutSec: null } }
  const { ask, answer, pending, runtime } = setup(raw, () => { throw new Error('offline') })
  const result = ask()
  await turn()
  raw.manual = { timeoutSec: 1 }
  t.mock.timers.tick(86_400_000)
  await turn()
  const [item] = pending()
  assert.equal(item.unlimited, true)
  assert.equal(item.paused, false)
  assert.equal(item.remainingSec, null)
  for (const action of ['pause', 'resume', 'extend']) assert.equal(answer(action), false)
  assert.equal(runtime.answerPending({ sessionId: 'other', approvalId: 'a', decision: 'allowed-once' }), false)
  assert.equal(answer('allowed-once'), true)
  assert.equal((await result).decision, 'allowed-once')
})

test('long manual waits span multiple timers and cancellation ends a paused wait', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { ask, pending, answer } = setup({ fallback: 'ask', manual: { timeoutSec: 2_147_484 } }, () => reply(deny))
  const first = ask()
  await turn()
  t.mock.timers.tick(2_147_483_647)
  assert.equal(pending()[0].remainingSec, 1)
  t.mock.timers.tick(353)
  assert.equal((await first).source, 'expired')
  const controller = new AbortController()
  const second = ask({ signal: controller.signal })
  await turn()
  assert.equal(answer('pause'), true)
  controller.abort()
  assert.equal((await second).source, 'cancelled')
  assert.deepEqual(pending(), [])
})

test('late input cannot revive a manual request before a delayed timer callback runs', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { ask, answer } = setup({ fallback: 'ask', manual: { timeoutSec: 1 } }, () => reply(deny))
  const result = ask()
  await turn()
  t.mock.timers.setTime(1000)
  assert.equal(answer('allowed-once'), false)
  assert.equal((await result).source, 'expired')
})

test('time starts on dispatch, takeover and disposal release slots even if the model never finishes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
  const { ask, answer, pending, prepared, runtime } = setup({ reviewer: { timeoutSec: 2 } }, () => new Promise(() => {}))
  const one = ask()
  const two = ask({ approvalId: 'b' })
  const three = ask({ approvalId: 'c' })
  await turn()
  assert.deepEqual(pending().map(item => item.stage), ['reviewing', 'queued', 'queued'])
  for (const item of pending()) {
    assert.equal(item.paused, false)
    assert.equal(item.unlimited, false)
    for (const action of ['pause', 'resume', 'extend']) assert.equal(answer(action, item.approvalId), false)
  }
  assert.equal(pending()[2].queueAhead, 1)
  assert.equal(answer('rejected', 'c'), true)
  assert.equal((await three).source, 'manual')
  t.mock.timers.tick(2000)
  assert.equal((await one).source, 'timeout')
  assert.equal(prepared[0].signal.aborted, true)
  assert.equal(pending()[0].remainingSec, 2)
  assert.equal(answer('allowed-once', 'b'), true)
  assert.equal(prepared[1].signal.aborted, true)
  assert.equal((await two).decision, 'allowed-once')
  const last = ask()
  const waiting = ask({ approvalId: 'd' })
  runtime.stop()
  assert.deepEqual(runtime.stats(), { running: 0, queued: 0 })
  for (const result of await Promise.all([last, waiting, ask()])) assert.equal(result.source, 'cancelled')
  assert.equal(prepared.length, 3)
})
