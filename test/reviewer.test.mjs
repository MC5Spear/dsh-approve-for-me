import assert from 'node:assert/strict'
import test from 'node:test'
import { parseVerdict, reviewPrompt } from '../src/core/prompt.js'
import { callWithRetry, retryRateLimit, review } from '../src/core/reviewer.js'

const allow = { decision: 'allow', risk: 'low', authorization: 'implied', rationale: '只查看构建日志。' }
const deny = { decision: 'deny', risk: 'high', authorization: 'missing', rationale: '会覆盖旧报告。', nextStep: '请先写入临时文件。' }
const reply = { text: JSON.stringify(allow), usage: { inputTokens: 9500, cacheReadTokens: 9000, outputTokens: 483, totalTokens: 9983 } }
const rateLimit = Object.assign(new Error('429'), { code: 'RATE_LIMIT', providerRetryAfterMs: 1 })

function fixture(call) {
  return {
    prepared: { call }, context: '查看构建日志', language: 'zh', signal: new AbortController().signal,
    tools: { definitions: [{ name: 'read_file' }], execute: async (name, args) => args.path },
    stats: { calls: 0, toolCalls: 0, usage: {} },
  }
}

test('结论严格区分允许与拒绝，并按界面语言指定理由语言', () => {
  for (const item of [allow, deny]) assert.deepEqual(parseVerdict(JSON.stringify(item)), item)
  for (const item of [null, [], { ...allow, risk: 'none' }, { ...allow, authorization: 'yes' },
    { ...allow, rationale: '  ' }, { ...allow, nextStep: 'x' }, { ...allow, extra: true },
    { ...deny, nextStep: undefined }, { ...deny, nextStep: 0 }]) {
    assert.equal(parseVerdict(JSON.stringify(item)), null)
  }
  assert.equal(parseVerdict('```json\n' + reply.text + '\n```'), null)
  assert.match(reviewPrompt('zh'), /简体中文/)
  assert.match(reviewPrompt('en'), /in English/)
})

test('格式修复带上前一次输出，修复无效也只试一次', async () => {
  const job = fixture(({ messages, tools }) => {
    if (messages.length === 1) return { text: 'oops' }
    assert.equal(messages.at(-2).content, 'oops')
    assert.equal(messages.at(-1).role, 'user')
    assert.deepEqual(tools, [])
    return reply
  })
  assert.deepEqual(await review(job), allow)
  assert.equal(job.stats.calls, 2)
  assert.equal(job.stats.rawOutput, reply.text)
  const invalid = fixture(() => ({ text: '{}' }))
  await assert.rejects(review(invalid), /格式/)
  assert.equal(invalid.stats.calls, 2)
})

test('压缩与审查共用两次 429 重试，其他错误不重试', async () => {
  const job = fixture(() => {
    if (job.stats.calls !== 2) throw rateLimit
    return reply
  })
  await callWithRetry(job.prepared, { signal: job.signal }, job.stats)
  await assert.rejects(review(job), rateLimit)
  assert.equal(job.stats.calls, 4)
  const rejected = fixture(() => { throw new Error('AUTH') })
  await assert.rejects(review(rejected), /AUTH/)
  assert.equal(rejected.stats.calls, 1)
})

test('模型准备阶段的限流也计入同一次审查，兼容宿主的嵌套错误信息', async () => {
  const failure = { status: 429, providerRetryAfterMs: 1 }
  const limited = Object.assign(new Error('Busy'), { failure })
  const job = fixture(() => { throw limited })
  let preparations = 0
  await retryRateLimit(() => {
    if (++preparations <= 2) throw limited
  }, job.signal, job.stats)
  await assert.rejects(review(job), limited)
  assert.equal(preparations, 3)
  assert.equal(job.stats.calls, 1)
})

test('并行调查后按调用顺序回填，保留原始调用对象并累加各轮用量', { timeout: 1500 }, async () => {
  const toolCalls = ['a', 'b'].map(id => ({ id, name: 'read_file', args: { path: id } }))
  const job = fixture(({ messages }) => {
    if (messages.length === 1) return { ...reply, reasoning: '核对日志', toolCalls }
    assert.equal(messages[1].toolCalls, toolCalls)
    assert.deepEqual(messages.slice(2).map(m => [m.toolCallId, m.content]), [['a', 'a'], ['b', 'b']])
    return reply
  })
  const first = Promise.withResolvers()
  job.tools.execute = async (name, { path }) => {
    if (path === 'a') return first.promise
    first.resolve('a')
    return path
  }
  await review(job)
  assert.equal(job.stats.toolCalls, 2)
  assert.equal(job.stats.reasoning, '核对日志')
  assert.equal(job.stats.input, job.context)
  assert.equal(job.stats.usage.inputTokens, 19000)
  assert.equal(job.stats.usage.totalTokens, 19966)
})

test('第八轮调查后只允许给出结论', async () => {
  const job = fixture(({ tools }) => {
    if (job.stats.calls === 9) assert.deepEqual(tools, [])
    return { text: '', toolCalls: [{ id: 'id', name: 'read_file', args: { path: 'a' } }] }
  })
  await assert.rejects(review(job), /结论/)
  assert.equal(job.stats.calls, 9)
  assert.equal(job.stats.toolCalls, 8)
})

test('人工接管立即结束等待，模型、工具和限流退避均可中止', { timeout: 1500 }, async () => {
  for (const phase of ['model', 'tools', 'retry']) {
    const controller = new AbortController()
    const job = fixture(({ signal }) => {
      assert.equal(signal, controller.signal)
      if (phase === 'retry') throw Object.assign(new Error('429'), { status: 429, providerRetryAfterMs: 60000 })
      if (phase === 'tools') return { text: '', toolCalls: [{ id: 'a', name: 'read_file', args: {} }] }
      return new Promise(() => {})
    })
    job.signal = controller.signal
    job.tools.execute = () => new Promise(() => {})
    const pending = review(job)
    setImmediate(() => controller.abort())
    await assert.rejects(pending, { name: 'AbortError' })
    assert.equal(job.stats.calls, 1)
    assert.equal(job.stats.toolCalls, Number(phase === 'tools'))
  }
})
