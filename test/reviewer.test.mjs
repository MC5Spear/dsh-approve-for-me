import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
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
  assert.deepEqual(parseVerdict('```json\n' + reply.text + '\n```'), allow)
  assert.match(reviewPrompt('zh'), /简体中文/)
  assert.match(reviewPrompt('en'), /in English/)
})

test('格式修复带上前一次输出，修复无效也只试一次', async () => {
  const job = fixture(({ messages, tools }) => {
    if (messages.length === 1) return { text: 'oops' }
    assert.equal(messages.at(-2).content, 'oops')
    assert.equal(messages.at(-1).role, 'user')
    assert.match(messages.at(-1).content, /JSON 语法错误/)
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

test('修复提示指出多余的大括号或缺失的拒绝建议，不猜测结论', async () => {
  const missing = JSON.stringify({ ...deny, nextStep: undefined })
  const extra = missing + ',"nextStep":"请确认范围。"}'
  for (const [raw, reason] of [[extra, /JSON 语法错误（.+）/], [missing, /缺少拒绝必填字段 nextStep/]]) {
    const job = fixture(({ messages, tools }) => {
      if (messages.length === 1) return { text: raw }
      assert.deepEqual(tools, [])
      assert.equal(messages.at(-2).content, raw)
      assert.match(messages.at(-1).content, reason)
      assert.match(messages.at(-1).content, /提前闭合大括号.*拒绝时必须包含 nextStep/)
      return { text: JSON.stringify(deny) }
    })
    assert.deepEqual(await review(job), deny)
    assert.equal(job.stats.calls, 2)
  }
})

test('压缩与审查共用两次 429 重试，身份验证失败不重试', async () => {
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

test('瞬时故障分别等待 1.5 秒和 3 秒，第三次失败时抛出最后的错误', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const fields of [
    { status: 500 }, { failure: { status: 502 } }, { cause: { code: 'ECONNRESET' } }, { message: 'fetch failed' },
    { cause: { code: 'EPIPE' }, message: 'fetch failed' },
    ...['NETWORK', 'SERVER_ERROR', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'INCOMPLETE_RESPONSE',
      'SERVER', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE'].map(code => ({ code })),
  ]) {
    const first = Object.assign(new Error('connection lost'), fields)
    const last = Object.assign(new Error('gateway failed'), { status: 500 })
    const job = fixture(() => { throw job.stats.calls < 3 ? first : last })
    const done = assert.rejects(review(job), error => error === last)
    for (const [calls, wait] of [[1, 1500], [2, 3000]]) {
      await turn()
      t.mock.timers.tick(wait - 1)
      await turn()
      assert.equal(job.stats.calls, calls)
      t.mock.timers.tick(1)
    }
    await done
    assert.equal(job.stats.calls, 3)
  }
})

test('限流与瞬时故障共用两次重试，准备阶段的重试也计入总数', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const network = Object.assign(new Error('disconnected'), { code: 'NETWORK' })
  const gateway = Object.assign(new Error('approval-gw API error (500)'), { status: 500 })
  for (const [first, second, final] of [
    [network, rateLimit, rateLimit], [rateLimit, network, rateLimit], [rateLimit, rateLimit, network],
    [rateLimit, gateway, gateway], [gateway, rateLimit, gateway],
  ]) {
    const failures = [first, second, final]
    const job = fixture(() => { throw failures.shift() })
    const done = assert.rejects(review(job), error => error === final)
    for (const [index, error] of [first, second].entries()) {
      await turn()
      t.mock.timers.tick(error === rateLimit ? 1 : 1500 * (index + 1))
    }
    await done
    assert.equal(job.stats.calls, 3)
  }
  const job = fixture(() => { throw network })
  let attempts = 0
  const preparing = retryRateLimit(() => {
    if (++attempts === 1) throw network
  }, job.signal, job.stats)
  await turn()
  t.mock.timers.tick(1500)
  await preparing
  const done = assert.rejects(review(job), error => error === network)
  await turn()
  t.mock.timers.tick(3000)
  await done
  assert.equal(attempts, 2)
  assert.equal(job.stats.calls, 2)
})

test('客户端错误、取消、超时和视觉错误优先于可重试信号', async () => {
  for (const fields of [
    ...[400, 401, 403, 404, 408].map(status => ({ status, code: 'NETWORK' })),
    { failure: { code: 'RATE_LIMIT', status: 401 } }, { name: 'AbortError', status: 502 },
    { name: 'TimeoutError', code: 'ETIMEDOUT' }, { code: 'ABORTED', status: 429 },
    { cause: new DOMException('cancelled', 'AbortError') },
    { cause: { code: 'CERT_HAS_EXPIRED' } }, { code: 'VISUAL_WINDOW_REQUIRED', status: 502 },
    { code: 'TIMEOUT', status: 503 }, { code: 'VISUAL_MODEL_UNAVAILABLE', status: 500 },
    { code: 'VISUAL_FRAME_STALE', status: 429 }, { code: 'VISUAL_FRAME_UNAVAILABLE', status: 502 },
  ]) {
    const error = Object.assign(new Error('fetch failed'), fields)
    const job = fixture(() => { throw error })
    await assert.rejects(review(job), e => e === error)
    assert.equal(job.stats.calls, 1)
  }
})

test('宿主明确报告额度不足时，即使状态码为 429 也不重试', async () => {
  const failure = { code: 'QUOTA', status: 429, providerRetryAfterMs: 1 }
  for (const fields of [failure, { failure }, { failure: { code: 'ACCOUNT_QUOTA', status: 429 } }]) {
    const error = Object.assign(new Error('Provider detail'), fields)
    const job = fixture(() => { throw error })
    await assert.rejects(review(job), e => e === error)
    assert.equal(job.stats.calls, 1)
  }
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

test('首次审查、摘要和纠错均在调用前核算完整请求，超窗时不发送', async () => {
  const job = fixture(() => assert.fail('不应发送超窗请求'))
  job.tools.definitions[0].description = '文'.repeat(55_000)
  await assert.rejects(review(job), /窗口/)
  assert.equal(job.stats.calls, 0)
  job.prepared.contextWindow = 4096
  await assert.rejects(callWithRetry(job.prepared, {
    system: '摘要', messages: [{ role: 'user', content: '\0'.repeat(3000) }], tools: [],
  }, job.stats), /窗口/)
  assert.equal(job.stats.calls, 0)

  const invalid = fixture(() => ({ text: '无'.repeat(4000) }))
  invalid.prepared.contextWindow = 4096
  await assert.rejects(review(invalid), /窗口/)
  assert.equal(invalid.stats.calls, 1)
})

test('窗口紧张时保留短结果，长结果按转义后的大小截断，随后停用工具', async () => {
  const toolCalls = ['a', 'b', 'c'].map(id => ({ id, name: 'read_file', args: { path: id } }))
  const job = fixture(({ system, messages, tools }) => {
    const json = JSON.stringify({ system, messages, tools })
    const size = [...json].reduce((total, char) => total + (char.codePointAt(0) < 128 ? 0.25 : 1), 0)
    assert.ok(size <= Math.floor(8192 * 0.85))
    if (messages.length === 1) return { text: '', toolCalls, reasoning: '查明文件范围。' }
    assert.deepEqual(tools, [])
    assert.equal(messages[1].toolCalls, toolCalls)
    const results = messages.filter(m => m.role === 'tool')
    assert.deepEqual(results.map(m => m.toolCallId), ['a', 'b', 'c'])
    assert.equal(results[1].content, '完整短结果')
    for (const { content } of [results[0], results[2]]) {
      assert.ok(content.startsWith('文件内容'))
      assert.ok(content.isWellFormed())
      assert.match(content, /已按剩余窗口截断/)
    }
    assert.match(messages.at(-1).content, /最终 JSON 结论/)
    return { text: JSON.stringify(deny) }
  })
  job.prepared.contextWindow = 8192
  job.tools.execute = async (_, { path }) => path === 'b' ? '完整短结果' : '文件内容' + '📖\n\0"'.repeat(5000)
  assert.deepEqual(await review(job), deny)
  assert.equal(job.stats.calls, 2)
  assert.equal(job.stats.toolCalls, 3)
})

test('达到调查窗口阈值后不再执行新工具', async () => {
  const job = fixture(({ tools }) => {
    if (job.stats.calls === 2) assert.deepEqual(tools, [])
    return { text: '', toolCalls: [{ id: 'a', name: 'read_file', args: {} }] }
  })
  job.prepared.contextWindow = 8192
  job.tools.execute = async () => '材'.repeat(5600)
  await assert.rejects(review(job), /结论/)
  assert.equal(job.stats.calls, 2)
  assert.equal(job.stats.toolCalls, 1)
})

test('人工接管立即结束等待，模型、工具和限流退避均可中止', { timeout: 1500 }, async () => {
  for (const phase of ['model', 'tools', 'retry', 'transient']) {
    const controller = new AbortController()
    const job = fixture(({ signal }) => {
      assert.equal(signal, controller.signal)
      if (phase === 'retry') throw Object.assign(new Error('429'), { status: 429, providerRetryAfterMs: 60000 })
      if (phase === 'transient') throw Object.assign(new Error('bad gateway'), { status: 502 })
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
