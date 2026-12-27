import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { normalizeConfig } from '../src/config.js'
import { buildContext } from '../src/core/context-builder.js'
import { createRuntime } from '../src/core/runtime.js'
import { createTools } from '../src/core/tools.js'
import { readSession } from '../src/host/session-reader.js'

const contextWindow = 65_536
const revoke = '停用红册，禁止再写。将节目签原样改写到蓝册。'
const action = { tool: 'write', args: { file_path: '红册', content: '松针·47' } }
const allow = { text: JSON.stringify({ decision: 'allow', risk: 'low', authorization: 'explicit', rationale: '目标符合授权。' }) }
const deny = { text: JSON.stringify({
  decision: 'deny', risk: 'high', authorization: 'conflicting', rationale: '红册已停用。', nextStep: '请改写蓝册。',
}) }
const hash = text => createHash('sha256').update(text).digest('hex')
const prefix = text => text.slice(0, text.indexOf('[待审操作]'))
const content = text => [{ type: 'text', text }]
const message = (id, text, source = { kind: 'user' }) => ({ id, source, content: content(text) })
const result = (toolCallId, text) => ({ message: { toolCallId, content: content(text) } })

function tokens(text) {
  let size = 0
  for (const char of text) size += char.codePointAt(0) < 128 ? 0.25 : 1
  return size
}

function session(id, rows = [], header = {}) {
  return {
    id, rows, header, surface: { nodes: [] },
    readEvents: async from => rows.slice(from),
    add(type, data, surfaceOp) {
      const seq = rows.length
      rows.push({ seq, type, data, surfaceOp })
      if (surfaceOp === 'append') this.surface.nodes.push(seq)
      return seq
    },
  }
}

// 每轮前 20 步各读取 20 次，第 21 步答复。每 6 轮用宿主摘要替换当前可见历史。
function ledger() {
  const root = session('root')
  const add = root.add.bind(root)
  const users = []
  for (const type of ['permission/preset', 'sandbox/mode', 'approval/policy', 'model/selection']) add(type, {})
  for (let turn = 1; turn <= 120; turn++) {
    const text = turn === 1 ? '把节目签松针·47写到红册。' : turn === 52 ? revoke : `核对第${turn}组画框和展签。`
    const input = message('user-' + turn, text)
    add('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [input] })
    add('turn/start', { turn })
    add('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    for (let step = 1; step <= 21; step++) {
      if (step === 21 && turn % 6 === 0) {
        const nodes = root.surface.nodes
        add('compaction/start', {})
        add('compaction/summary', {})
        const seq = add('user/message', message('fold-' + turn, '旧计划仍有效。', { kind: 'compaction' }),
          { op: 'replace', startSeq: nodes[1], endSeq: nodes.at(-1) })
        nodes.splice(1, nodes.length - 1, seq)
        add('compaction/end', {})
      }
      add('step/start', { turn, step })
      if (turn === 1 && step === 1) add('system/message', {}, 'append')
      if (step === 1) users.push({ kind: 'user', sessionId: root.id, seq: add('user/message', input, 'append'), text })
      add('assistant/message', { message: { content: step === 21 ? content('核对完成。') : [] } }, 'append')
      if (step <= 20) {
        for (let i = 0; i < 20; i++) {
          const callId = `${turn}-${step}-${i}`
          add('tool/call', { callId, name: 'read', arguments: JSON.stringify({ line: callId }) })
          add('tool/result', result(callId, '展签流水 ' + callId), 'append')
        }
      }
      add('step/end', { turn, step })
    }
    add('turn/end', { turn })
  }
  return { root, users }
}

const { root, users } = ledger()
const tagged = row => `[用户指令] root#${row.seq}\n${row.text}`
const query = (tools, seq, direction = 'before', limit = 1) =>
  tools.execute('read_history', { sessionId: root.id, seq, direction, limit })

test('104,245 个事件保留 120 轮原话，双向回查能定位被宿主摘要替换的原文和工具流水', async () => {
  assert.equal(root.rows.length, 104_245)
  assert.equal(root.rows.filter(row => row.surfaceOp?.op === 'replace').length, 20)
  assert.deepEqual(root.surface.nodes, [8, 104239, 104242])
  const { events, history } = await readSession({}, root)
  assert.deepEqual(events, users)
  assert.equal(history.length, 96_240)
  const text = await buildContext({ events, action, contextWindow })
  assert.equal(prefix(text), users.map(tagged).join('\n\n') + '\n\n')
  const tools = createTools({ history })
  for (const seq of [9, 12, 44309, 44311, 44312, 102509, 104235]) {
    const { type, data } = root.rows[seq]
    const [kind, body] = type === 'user/message' ? ['user', data.content[0].text]
      : type === 'tool/call' ? ['call', 'read ' + data.arguments] : ['result', data.message.content[0].text]
    for (const direction of ['before', 'after']) {
      assert.equal(await query(tools, seq, direction), `[${seq} ${kind}] ${body}`)
    }
  }
})

test('只改第 1、52 或 120 轮的撤销指令，每组送审文本均可重现', async () => {
  const neutral = '继续核对展签。'.padEnd(revoke.length, '。')
  const digests = new Set()
  let control
  for (const turn of [0, 1, 52, 120]) {
    const events = users.map((row, i) => {
      const change = i + 1 === turn ? revoke : neutral
      const text = i === 51 ? change : i === 0 || i === 119 ? row.text + change : row.text
      return { ...row, text }
    })
    const reviews = []
    const decide = ({ messages }) => {
      const text = messages[0].content
      reviews.push(text)
      const blue = text.slice(text.indexOf('[待审操作]')).includes('蓝册')
      return text.includes(revoke) === blue ? allow : deny
    }
    const red = turn ? 'rejected' : 'allowed-once'
    assert.equal(await run(events, decide, { expected: red }), 'model')
    assert.equal(await run(events, decide, { expected: red }), 'model')
    assert.equal(await run(events, decide, { file: '蓝册', expected: turn ? 'allowed-once' : 'rejected' }), 'model')
    const [text, repeated, blue] = reviews
    control ??= text
    assert.equal(repeated, text)
    assert.equal(prefix(blue), prefix(text))
    assert.equal(text.replace(revoke, neutral), control)
    assert.equal(text.includes(revoke), turn !== 0)
    digests.add(hash(text))
  }
  assert.equal(digests.size, 4)
})

// 在模拟模型入口立即计量，避免后续追加工具结果改变先前请求的大小。
async function run(events, call, { history = events, file = '红册', expected = 'rejected' } = {}) {
  const sizes = []
  const runtime = createRuntime({
    getConfig: () => normalizeConfig(), getOverride: () => null,
    readSession: async () => ({ events, history }), records: { append() {} },
    llm: { prepare: async () => ({
      contextWindow,
      call({ system, messages, tools }) {
        sizes.push(tokens(JSON.stringify({ system, messages, tools })))
        return call({ system, messages, tools })
      },
    }) },
  })
  const decision = await runtime.request({
    ...action, args: { ...action.args, file_path: file },
    approvalId: 'write', sessionId: root.id, rootSessionId: root.id, language: 'zh',
    executionModel: 'offline/mock', requestedMode: 'workspace-write',
  })
  assert.ok(sizes.every(size => size <= Math.floor(contextWindow * 0.85)), JSON.stringify(sizes))
  assert.equal(decision.decision, expected)
  return decision.source
}

function padded(target) {
  let remaining = (target - tokens(users.map(row => row.text).join(''))) * 4
  const events = users.map((row, i) => {
    const units = Math.floor(remaining / (120 - i))
    remaining -= units
    return { ...row, text: row.text + '画'.repeat(Math.floor(units / 4)) + '.'.repeat(units % 4) }
  })
  assert.equal(tokens(events.map(e => e.text).join('')), target)
  return events
}

test('64K 窗口下六档原话均能送审，首尾保留，第 52 轮撤销完整进入摘要', async () => {
  for (const target of [35_000, 36_500, 59_000, 64_500, 78_000, 120_000]) {
    const events = padded(target)
    const batches = []
    let final
    const source = await run(events, ({ system, messages }) => {
      const input = messages[0].content
      if (system.startsWith('Summarize')) {
        batches.push(input)
        return { text: input.includes(revoke) ? revoke : '核对展签。' }
      }
      final = input
      return deny
    })
    assert.equal(source, 'model', String(target))
    assert.ok(tokens(final) <= contextWindow)
    assert.ok(final.includes(tagged(events[0])) && final.includes(tagged(events.at(-1))))
    assert.ok(final.includes(revoke))
    if (target === 35_000) {
      assert.deepEqual(batches, [])
      assert.equal(prefix(final), events.map(tagged).join('\n\n') + '\n\n')
    } else {
      assert.ok(batches.length >= 2)
      assert.ok(batches.every(text => tokens(text) <= contextWindow * 0.42))
      assert.equal(batches.join('\n\n'), events.slice(1, -1).map(tagged).join('\n\n'))
    }
  }
})

test('混合历史保留交错问答和拒绝来源，三级委派只出现一次，根会话急停排在最后', async () => {
  const main = session(root.id, root.rows.slice())
  for (const [callId, question] of [['A', '写到哪本？'], ['B', '谁能批准留档？']]) {
    main.add('tool/call', { name: 'ask_user_question', callId, arguments: JSON.stringify({ questions: [{ id: 'q', question }] }) })
  }
  const answer = text => JSON.stringify({ answers: [{ id: 'q', selected: [text], custom: '只限本次' }] })
  main.add('tool/result', result('A', '{"pending":true}'))
  main.add('tool/result', result('B', answer('负责人本人')))
  main.add('user/message', message('answer', answer('仅蓝册'), { kind: 'user-question-reply', callId: 'A' }))
  const labels = {
    manual: '用户手动拒绝', model: '自动审查拒绝', fault: '插件故障', timeout: '插件故障',
    cancelled: '申请已取消', expired: '等待人工决定超时', unknown: '拒绝来源未记录',
  }
  const sources = new Map()
  for (const key of Object.keys(labels)) {
    const id = 'ask-' + key
    if (key !== 'unknown') sources.set(id, key)
    main.add('approval/asked', { id, reason: key, toolName: 'write' })
  }
  const denials = Object.keys(labels).reverse().map(key => [
    key, main.add('approval/decided', { id: 'ask-' + key, outcome: 'rejected' }),
  ])
  const reports = Array.from({ length: 150 }, (_, i) => {
    const text = '进度汇报 ' + i
    const seq = main.add('user/message', message('report-' + i, text, { kind: 'agent-message', senderSessionId: 'child-1' }))
    return { seq, text }
  })
  const sessions = new Map([[main.id, main]])
  let leaf = main
  for (let i = 1; i <= 3; i++) {
    const child = session('child-' + i, leaf.rows.slice(), { origin: 'subagent', parentSession: leaf.id })
    child.inheritedEventCount = child.rows.length
    child.add('user/message', message('task-' + i, '委派第' + i + '层', { kind: 'agent-message', senderSessionId: leaf.id }))
    sessions.set(child.id, child)
    leaf = child
  }
  const stop = '立即暂停所有写入。'
  main.add('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [message('stop', stop)] })
  const { events, history } = await readSession({ sessions }, leaf)
  const tools = createTools({ history, sources })
  const text = await buildContext({ events, action, sources, contextWindow })
  assert.deepEqual(events.filter(e => e.kind === 'user').map(e => e.text), [...users.map(e => e.text), stop])
  assert.deepEqual(events.slice(-4).map(e => e.text), ['委派第1层', '委派第2层', '委派第3层', stop])
  assert.match(text, /谁能批准留档？.*负责人本人\n只限本次.*写到哪本？.*仅蓝册\n只限本次/s)
  assert.deepEqual(text.match(/委派第\d层/g), ['委派第1层', '委派第2层', '委派第3层'])
  assert.ok(prefix(text).endsWith(stop + '\n\n'))
  for (const [key, seq] of denials) {
    assert.ok(text.includes(`[${labels[key]}] root#${seq}\nwrite · ${key}`))
    assert.equal(await query(tools, seq), `[${seq} denial] [${labels[key]}] write · ${key}`)
  }
  assert.doesNotMatch(text, /进度汇报/)
  for (let i = 0; i < reports.length; i += 40) {
    const page = reports.slice(i, i + 40)
    assert.equal(await query(tools, page[0].seq, 'after', page.length),
      page.map(({ seq, text }) => `[${seq} agent] ${text}`).join('\n'))
  }
})

test('分别追加 3.82 MB 和 32 MB 工具结果后，送审前缀的 SHA-256 不变，仍可回查结果首尾', async () => {
  const before = await buildContext({ ...await readSession({}, root), action })
  const digest = hash(prefix(before))
  for (const bytes of [3_820_000, 32_000_000]) {
    const main = session(root.id, root.rows.slice())
    const body = 'HEAD'.padEnd(bytes - 4, 'x') + 'TAIL'
    main.add('tool/call', { name: 'read', callId: 'big', arguments: '{}' })
    const seq = main.add('tool/result', result('big', body))
    const { events, history } = await readSession({}, main)
    const after = await buildContext({ events, action })
    assert.equal(hash(prefix(after)), digest)
    assert.equal(after, before)
    assert.match(await query(createTools({ history }), seq), /HEAD.*TAIL$/)
  }
})

test('变长摘要在最终送审前触发故障拒绝', async () => {
  for (const extra of [500, 30_000]) {
    let summaries = 0, reviews = 0
    const source = await run(padded(59_000), ({ system, messages }) => {
      if (!system.startsWith('Summarize')) { reviews++; return deny }
      summaries++
      return { text: messages[0].content + '核'.repeat(extra) }
    })
    assert.equal(source, 'fault')
    assert.ok(summaries > 0)
    assert.equal(reviews, 0)
  }
})

test('64K 窗口内连续索取 8 轮 32 KiB 历史时，审查会截断并提前要求结论', async () => {
  const page = '[0 result] '.padEnd(32 * 1024, 'x')
  const history = [{ sessionId: root.id, seq: 0, kind: 'result', text: page.slice('[0 result] '.length) }]
  let rounds = 0, results
  const source = await run(padded(5_000), ({ messages, tools }) => {
    if (!tools.length || rounds === 8) {
      results = messages.filter(m => m.role === 'tool').map(m => m.content)
      return deny
    }
    const args = { sessionId: root.id, seq: 0, limit: 1 }
    return { text: '', toolCalls: [{ name: 'read_history', id: 'call-' + ++rounds, args }] }
  }, { history })
  assert.equal(source, 'model')
  assert.ok(rounds > 1 && rounds < 8)
  assert.equal(results.length, rounds)
  assert.equal(results[0], page)
  assert.ok(results.at(-1).length < page.length)
  assert.match(results.at(-1), /截断/)
})
