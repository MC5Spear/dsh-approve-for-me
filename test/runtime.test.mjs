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

function setup(raw = {}, call = () => reply(allow), { events = [], history = [], sources = new Map(), readSession } = {}) {
  const rows = [], prepared = []
  const runtime = createRuntime({
    getConfig: () => normalizeConfig(raw),
    getOverride: key => key === 'root' ? { model: 'cloud/review' } : undefined,
    llm: { async prepare(selection, signal) {
      prepared.push({ ...selection, signal })
      return { modelName: 'Flash', providerName: 'Cloud', contextWindow: 8000, call }
    } },
    readSession: readSession ?? (async () => ({ events, history })),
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
  for (const justification of [
    '  允许本次操作使用 danger-full-access 权限: 核对时区',
    'Allow this operation with danger-full-access permissions:\n核对时区',
    'escalate sandbox to danger-full-access: 核对时区',
  ]) {
    assert.equal(formatAction({ ...base, justification }).justification, '核对时区')
  }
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

test('each summary batch requests authorization changes in order with their original history references', async () => {
  const padding = '文'.repeat(1500)
  const events = ['核对两份文件。', '允许修改两份文件。' + padding, '只许修改甲。' + padding,
    '撤销写入授权。' + padding, '继续核对。'].map((text, seq) => ({ sessionId: 'root', seq, kind: 'user', text }))
  const prompts = []
  const { ask, rows } = setup({}, ({ system, messages, tools }) => {
    if (tools.length) return reply(deny)
    prompts.push(system)
    return { text: messages[0].content.replaceAll(padding, '') }
  }, { events })
  assert.equal((await ask()).source, 'model')
  assert.equal(prompts.length, 2)
  for (const prompt of prompts) {
    assert.match(prompt, /scope.*chronological order.*grants.*restrictions.*revocations/)
    assert.match(prompt, /session#seq.*each key instruction.*read_history/)
  }
  assert.match(rows[0].input, /root#1\n允许修改两份文件。.*root#2\n只许修改甲。.*root#3\n撤销写入授权。/s)
})

test('the reviewer can retrieve omitted denials with their sources and subagent reports', async () => {
  const events = Array.from({ length: 200 }, (_, seq) => ({
    sessionId: 'root', seq, kind: 'denial', approvalId: String(seq), text: `申请 ${seq}。`,
  }))
  const history = [...events, { sessionId: 'root', seq: 200, kind: 'agent', text: '检查完成。' }]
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
  assert.match(calls[0][0].content, /申请 199。.*read_history/s)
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

test('quota failures explain how to recover in both languages without exposing the provider response', async () => {
  const failure = { code: 'QUOTA', status: 429, message: 'Private provider response', providerRetryAfterMs: 1 }
  const { ask, rows } = setup({}, () => { throw Object.assign(new Error(failure.message), failure) })
  const zh = await ask()
  assert.equal(zh.source, 'fault')
  assert.equal(zh.decision, 'rejected')
  assert.match(zh.rationale, /额度不足/)
  assert.match(zh.nextStep, /其他审查模型/)
  assert.equal(rows[0].calls, 1)
  assert.doesNotMatch(JSON.stringify([zh, rows]), /Private provider response/)

  const manual = setup({ fallback: 'ask' }, () => { throw Object.assign(new Error(failure.message), { failure }) })
  const result = manual.ask({ language: 'en' })
  await turn()
  const [card] = manual.pending()
  assert.equal(card.stage, 'manual')
  assert.match(card.rationale, /quota/)
  assert.match(card.nextStep, /another review model/)
  assert.equal(manual.answer('rejected'), true)
  assert.equal((await result).source, 'manual')
  assert.equal(manual.rows[0].reviewSource, 'fault')
  assert.equal(manual.rows[0].calls, 1)
  assert.doesNotMatch(JSON.stringify([card, manual.rows]), /Private provider response/)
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

test('the root session gets the next free slot ahead of queued children in serial and parallel modes', async t => {
  for (const parallel of [false, true]) {
    const gate = Promise.withResolvers()
    const raw = parallel ? { concurrency: { allowParallelTask: true, perTaskMax: 2 } } : {}
    const { ask, pending, prepared, runtime } = setup(raw, async () => {
      await gate.promise
      return reply(allow)
    })
    t.after(() => runtime.stop())
    const running = parallel ? ['active1', 'active2'] : ['active1']
    const children = ['child1', 'child2', 'child3']
    const submit = sessionId => ask({ sessionId, approvalId: sessionId })
    const queued = () => Object.fromEntries(pending().filter(item => item.stage === 'queued')
      .map(item => [item.sessionId, item.queueAhead]))
    const jobs = [...running, ...children].map(submit)
    assert.deepEqual(queued(), { child1: 0, child2: 1, child3: 2 })
    jobs.push(submit('root'))
    await turn()
    assert.deepEqual(prepared.map(item => item.sessionId), running)
    assert.deepEqual(queued(), { root: 0, child1: 1, child2: 2, child3: 3 })
    assert.deepEqual(runtime.stats(), { running: running.length, queued: 4 })
    gate.resolve()
    assert.ok((await Promise.all(jobs)).every(result => result.decision === 'allowed-once'))
    assert.deepEqual(prepared.map(item => item.sessionId), [...running, 'root', ...children])
    assert.deepEqual(runtime.stats(), { running: 0, queued: 0 })
  }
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
  const result = await first
  assert.equal(result.source, 'manual')
  assert.equal(result.handoff, undefined)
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
  assert.deepEqual(result.handoff, { reviewSource: 'model', rationale: deny.rationale, nextStep: deny.nextStep })
  assert.equal(rows[0].source, 'expired')
  assert.equal(rows[0].reviewSource, 'model')
  assert.equal(rows[0].rationale, deny.rationale)
  assert.equal(rows[0].nextStep, deny.nextStep)
  assert.equal(rows[0].handoff, undefined)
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

test('new input supersedes an in-flight review, coalesces a burst and keeps only the latest judgment', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const old = Promise.withResolvers()
  const calls = [], reads = []
  const events = [{ sessionId: 'root', seq: 0, kind: 'user', text: '生成封面。' }]
  const { ask, runtime, rows, prepared } = setup({}, input => {
    calls.push(input)
    if (calls.length === 1) return { ...reply(allow), text: '', reasoning: '原计划', toolCalls: [
      { id: 'check', name: 'read_history', args: { sessionId: 'root' } },
    ] }
    if (calls.length === 2) return { ...reply(allow), text: 'invalid', reasoning: '旧判断' }
    if (calls.length === 3) return old.promise
    return { ...reply(deny), reasoning: '用户已调整范围。' }
  }, { readSession: async (_, signal) => {
    reads.push(signal)
    return { events: events.slice(), history: events.slice() }
  } })
  const result = ask({ sessionId: 'child' })
  await turn()
  assert.equal(calls.length, 3)
  events.push({ sessionId: 'root', seq: 1, kind: 'user', text: '暂停生成。' })
  runtime.notifyUserInput('root')
  assert.equal(calls[2].signal.aborted, true)
  assert.equal(prepared[0].signal.aborted, false)
  await turn()
  t.mock.timers.tick(150)
  events.push({ sessionId: 'root', seq: 2, kind: 'user', text: '只核对尺寸。' })
  runtime.notifyUserInput('root')
  t.mock.timers.tick(199)
  await turn()
  assert.equal(reads.length, 1)
  t.mock.timers.tick(1)
  await turn()
  assert.equal(reads.length, 2)
  assert.equal(reads[1].aborted, false)
  assert.match(calls[3].messages[0].content, /暂停生成。.*只核对尺寸。/s)
  assert.equal((await result).decision, 'rejected')
  old.resolve(reply(allow))
  await turn()
  assert.equal(rows.length, 1)
  const [row] = rows
  assert.equal(row.source, 'model')
  assert.equal(row.calls, 4)
  assert.equal(row.toolCalls, 1)
  assert.deepEqual(row.toolNames, ['read_history'])
  assert.deepEqual(row.usage, { inputTokens: 30, totalTokens: 45 })
  assert.equal(row.input, calls[3].messages[0].content)
  assert.equal(row.reasoning, '用户已调整范围。')
  assert.equal(row.rawOutput, JSON.stringify(deny))
  assert.equal(row.rationale, deny.rationale)
})

test('a stale session read cannot hold up the next review or start a late model call', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const stale = Promise.withResolvers()
  let reads = 0, calls = 0
  const { ask, runtime } = setup({}, () => { calls++; return reply(allow) }, {
    readSession: async () => ++reads === 1 ? stale.promise : { events: [], history: [] },
  })
  const result = ask()
  await turn()
  runtime.notifyUserInput('root')
  await turn()
  t.mock.timers.tick(200)
  assert.equal((await result).decision, 'allowed-once')
  stale.resolve({ events: [], history: [] })
  await turn()
  assert.equal(reads, 2)
  assert.equal(calls, 1)
})

test('only reviews running in the same task restart, including concurrent subagents', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const signals = []
  const { ask, pending, runtime, rows } = setup({ concurrency: { allowParallelTask: true } }, ({ signal }) => {
    signals.push(signal)
    return signals.length <= 3 ? new Promise(() => {}) : reply(allow)
  })
  const tasks = [ask(), ask({ sessionId: 'child', approvalId: 'b' }), ask({ approvalId: 'c' })]
  const other = ask({ sessionId: 'other', rootSessionId: 'other', approvalId: 'd' })
  await turn()
  runtime.notifyUserInput('root')
  assert.deepEqual(signals.map(s => s.aborted), [true, true, false])
  assert.deepEqual(pending().map(p => p.stage), ['reviewing', 'reviewing', 'queued'])
  await turn()
  t.mock.timers.tick(200)
  assert.ok((await Promise.all(tasks)).every(r => r.decision === 'allowed-once'))
  assert.equal(rows.find(r => r.approvalId === 'c').calls, 1)
  assert.equal(signals[2].aborted, false)
  runtime.stop()
  assert.equal((await other).source, 'cancelled')
})

test('a new instruction does not reset the one format correction per approval', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  let calls = 0
  const { ask, runtime } = setup({}, () => ++calls === 2 ? new Promise(() => {}) : { text: '{}' })
  const result = ask()
  await turn()
  assert.equal(calls, 2)
  runtime.notifyUserInput('root')
  await turn()
  t.mock.timers.tick(200)
  assert.equal((await result).source, 'fault')
  assert.equal(calls, 3)
})

test('a fourth interruption discards the stale review and uses the configured fallback', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  for (const fallback of ['reject', 'ask']) {
    const calls = []
    const { ask, answer, pending, rows, runtime } = setup({ fallback }, ({ signal }) => {
      calls.push(signal)
      return new Promise(() => {})
    })
    const result = ask()
    await turn()
    for (let i = 0; i < 4; i++) {
      assert.equal(calls.length, i + 1)
      runtime.notifyUserInput('root')
      assert.equal(calls[i].aborted, true)
      await turn()
      t.mock.timers.tick(200)
      await turn()
    }
    if (fallback === 'ask') {
      const [manual] = pending()
      assert.equal(manual.stage, 'manual')
      assert.match(manual.rationale, /最新要求/)
      runtime.notifyUserInput('root')
      t.mock.timers.tick(1000)
      await turn()
      assert.equal(pending()[0].remainingSec, manual.remainingSec - 1)
      assert.equal(answer('rejected'), true)
    }
    assert.equal((await result).source, fallback === 'ask' ? 'manual' : 'fault')
    assert.equal(calls.length, 4)
    assert.equal(rows[0].decision, 'rejected')
    assert.equal(rows[0].rawOutput, undefined)
    assert.equal(rows[0].input, undefined)
  }
})

test('takeover, host cancellation and the original deadline stop both debounce and restarted calls', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  for (const phase of ['debounce', 'restarted']) {
    for (const source of ['manual', 'cancelled', 'timeout']) {
      const controller = new AbortController()
      const signals = []
      const { ask, answer, runtime, pending, rows } = setup({ reviewer: { timeoutSec: 1 } }, ({ signal }) => {
        signals.push(signal)
        return new Promise(() => {})
      })
      const result = ask({ signal: controller.signal })
      await turn()
      t.mock.timers.tick(phase === 'debounce' ? 900 : 700)
      runtime.notifyUserInput('root')
      await turn()
      if (phase === 'restarted') {
        t.mock.timers.tick(200)
        await turn()
      }
      if (source === 'manual') assert.equal(answer('allowed-once'), true)
      if (source === 'cancelled') controller.abort()
      if (source === 'timeout') t.mock.timers.tick(100)
      assert.equal((await result).source, source)
      assert.deepEqual(pending(), [])
      assert.deepEqual(runtime.stats(), { running: 0, queued: 0 })
      t.mock.timers.tick(1000)
      await turn()
      assert.equal(signals.length, phase === 'debounce' ? 1 : 2)
      assert.ok(signals.every(s => s.aborted))
      assert.equal(rows.length, 1)
      assert.equal(rows[0].reviewMs, source === 'timeout' ? 1000 : 900)
    }
  }
})

test('a delayed timeout callback cannot let a restart or a late approval pass the deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  for (const phase of ['debounce', 'model', 'takeover']) {
    const late = Promise.withResolvers()
    let calls = 0
    const { ask, runtime, answer, rows } = setup({ reviewer: { timeoutSec: 1 } }, () => {
      calls++
      return late.promise
    })
    const result = ask()
    await turn()
    runtime.notifyUserInput('root')
    await turn()
    t.mock.timers.tick(200)
    if (phase !== 'debounce') await turn()
    t.mock.timers.setTime(Date.now() + 801)
    if (phase === 'takeover') assert.equal(answer('allowed-once'), false)
    late.resolve(reply(allow))
    assert.equal((await result).source, 'timeout')
    assert.equal(calls, phase === 'debounce' ? 1 : 2)
    assert.equal(rows[0].decision, 'rejected')
  }
})

test('takeover or cancellation immediately after input cannot record obsolete reasoning', async () => {
  for (const source of ['manual', 'cancelled']) {
    const controller = new AbortController()
    const { ask, runtime, answer, rows } = setup({}, ({ messages }) => messages.length === 1
      ? { ...reply(allow), text: 'invalid', reasoning: '原计划' } : new Promise(() => {}))
    const result = ask({ signal: controller.signal })
    await turn()
    runtime.notifyUserInput('root')
    if (source === 'manual') assert.equal(answer('rejected'), true)
    else controller.abort()
    assert.equal((await result).source, source)
    assert.equal(rows[0].calls, 2)
    assert.equal(rows[0].usage.totalTokens, 15)
    assert.equal(rows[0].reasoning, undefined)
    assert.equal(rows[0].rawOutput, undefined)
  }
})
