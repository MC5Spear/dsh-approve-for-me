import test from 'node:test'
import assert from 'node:assert/strict'
import { readSession, rootSession, sessionInfo } from '../src/host/session-reader.js'
import { buildContext } from '../src/core/context-builder.js'
import { createTools } from '../src/core/tools.js'

const content = text => [{ type: 'text', text }]
const message = (kind, text, source = {}) => ({
  type: 'user/message', surfaceOp: 'append',
  data: { source: { kind, ...source }, content: content(text) },
})
function session(id, rows, header = {}) {
  const events = rows.map((row, seq) => ({ ...row, seq }))
  return {
    id, header: { id, cwd: '/original', ...header },
    surface: { nodes: events.map(e => e.seq) },
    snapshotEvents: from => events.slice(from),
    requestHeader: () => ({ config: { provider: 'provider', model: id } }),
  }
}

test('delegations share the live root selection, retain original prompts and omit inherited copies', async () => {
  const goal = message('user', '重建索引')
  const root = session('root', [
    goal, message('agent-instructions', '保留备份'), message('user-approval', '自动审批通知'),
    { ...message('user', '压缩替代内容'), surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } },
  ])
  root.surface.nodes = [3, 1, 2]
  const child = session('child', [goal, message('agent-message', '只重建公开索引', { senderSessionId: 'root' })],
    { origin: 'subagent', parentSession: 'root' })
  child.inheritedEventCount = 1
  const leaf = session('leaf', [
    message('agent-message', '先核对路径', { senderSessionId: 'child' }),
    message('agent-message', '同级代理已完成检查', { senderSessionId: 'peer' }),
    message('agent-message', '根代理询问进度', { senderSessionId: 'root' }),
  ], { origin: 'subagent', parentSession: 'child' })
  const ctx = {
    sessions: new Map([['root', root], ['child', child]]),
    workingDirectory: { get: s => '/' + s.id },
    configEditor: { entries: () => [{ options: { id: 'locale', config: { preference: 'zh-CN' } } }] },
  }
  assert.equal(rootSession(ctx, leaf), root)
  assert.deepEqual(sessionInfo(ctx, leaf), {
    sessionId: 'leaf', rootSessionId: 'root', cwd: '/leaf', executionModel: 'provider/root', language: 'zh',
  })
  ctx.agents = new Map([['root', { model: { current: () => ({ provider: 'new', model: 'chat' }) } }]])
  assert.equal(sessionInfo(ctx, leaf).executionModel, 'new/chat')
  const { events, history } = await readSession(ctx, leaf)
  assert.deepEqual(events.map(e => [e.kind, e.text]), [
    ['user', '重建索引'], ['instructions', '保留备份'],
    ['delegation', '只重建公开索引'], ['delegation', '先核对路径'],
  ])
  assert.deepEqual(history.filter(e => e.kind === 'delegation'), events.slice(2))
  const text = await buildContext({ events, action: {} })
  assert.match(text, /只重建公开索引[\s\S]*先核对路径/)
  assert.doesNotMatch(text, /同级代理|根代理询问/)
  const tools = createTools({ history })
  assert.equal(await tools.execute('read_history', { sessionId: 'leaf', seq: 1, direction: 'after', limit: 2 }),
    '[1 agent] 同级代理已完成检查\n[2 agent] 根代理询问进度')
  child.header.origin = 'side'
  assert.equal(rootSession(ctx, leaf), child)
  ctx.sessions.delete('child')
  assert.equal(rootSession(ctx, leaf), undefined)
})

test('history can locate a delegation even when the entire parent session was omitted', async () => {
  const root = session('root', [message('user', '核对发布配置。')])
  const child = session('middle', [message('agent-message', '禁止发布。', { senderSessionId: 'root' })],
    { origin: 'subagent', parentSession: 'root' })
  const leaf = session('leaf', [message('agent-message', '逐项核对。'.repeat(2000), { senderSessionId: 'middle' })],
    { origin: 'subagent', parentSession: 'middle' })
  const { events, history } = await readSession({ sessions: new Map([['root', root], ['middle', child]]) }, leaf)
  const text = await buildContext({ events, action: {}, contextWindow: 4096 })
  assert.match(text, /核对发布配置。.*逐项核对。.*read_history/s)
  assert.doesNotMatch(text, /middle|禁止发布/)
  const tools = createTools({ history })
  assert.deepEqual(tools.definitions.find(t => t.name === 'read_history').parameters.required, [])
  const ids = (await tools.execute('read_history', {})).split('\n')
  assert.deepEqual(ids, ['root', 'middle', 'leaf'])
  assert.match(await tools.execute('read_history', { sessionId: ids[1] }), /禁止发布。/)
})

test('subagent reports leave the review input unchanged and remain readable in history', async () => {
  const goal = message('user', '核对索引')
  const reports = Array.from({ length: 150 }, (_, i) => `第 ${i + 1} 批完成\n已核对全部条目`)
  const baseline = await readSession({}, session('root', [goal]))
  const { events, history } = await readSession({}, session('root', [
    goal, ...reports.map(text => message('agent-message', text, { senderSessionId: 'child' })),
  ]))
  assert.equal(events.length, 1)
  assert.equal(await buildContext({ events, action: {} }), await buildContext({ events: baseline.events, action: {} }))
  assert.deepEqual(history.slice(1).map(row => row.text), reports)
  const tools = createTools({ history })
  assert.equal(await tools.execute('read_history', { sessionId: 'root', seq: 101, direction: 'before', limit: 2 }),
    `[100 agent] ${reports[99]}\n[101 agent] ${reports[100]}`)
})

test('DSH question replies and matching rejection IDs survive noisy and interleaved tool events', async () => {
  const question = { questions: [{ id: 'q', question: '发布到哪里？' }] }
  const reply = { answers: [{ id: 'q', selected: ['测试环境'], custom: '只用临时凭据' }] }
  const call = callId => ({ type: 'tool/call', data: {
    name: 'ask_user_question', callId, arguments: JSON.stringify(question),
  } })
  const result = (toolCallId, value) => ({ type: 'tool/result', data: {
    message: { toolCallId, content: content(JSON.stringify(value)) },
  } })
  const s = session('root', [
    call('now'), result('now', reply), call('later'), result('later', { pending: true }),
    message('user-question-reply', JSON.stringify({ ...question, answers: [{ id: 'q', selected: ['已取消发布'] }] })),
    result('other', 'unrelated log'),
    { type: 'approval/asked', data: { id: 'a', toolName: 'write', reason: '写出报告' } },
    { type: 'approval/asked', data: { id: 'b', toolName: 'run' } },
    { type: 'approval/decided', data: { id: 'a', outcome: 'rejected' } },
    { type: 'approval/decided', data: { id: 'b', outcome: 'allowed-once' } },
  ])
  s.readEvents = async from => s.snapshotEvents(from)
  const { events, history } = await readSession({}, s)
  const text = await buildContext({ events, action: {}, sources: new Map([['a', 'manual']]) })
  assert.match(text, /发布到哪里？[\s\S]*测试环境\n只用临时凭据[\s\S]*已取消发布/)
  assert.match(text, /\[用户手动拒绝\] root#8\nwrite · 写出报告/)
  assert.doesNotMatch(text, /unrelated log|pending|run/)
  assert.ok(history.some(row => row.seq === 5 && row.text.includes('unrelated log')))
})
