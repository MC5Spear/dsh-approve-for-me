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
const input = (id, text, kind = 'user', source) => ({ id, ...message(kind, text, source).data })
const splice = (target, start, inserted, removedCount, outcome) => ({
  type: 'agent/inbox/spliced', data: { target, start, inserted, removedCount, outcome },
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

const goalCommand = args => ({
  type: 'command/run', data: { commandId: 'cmd', name: 'goal', args, source: { kind: 'user' } },
})
function goalChange(operation, revision, objective) {
  const ref = { id: 'goal-1', revision }
  return { type: 'goal/change', data: {
    kind: 'goal/change', version: 1, operation,
    ...operation === 'clear' ? { cleared: ref } : { goal: { ...ref, objective } },
  } }
}

test('a /goal-only task reaches the root and delegated reviews once, with its full restrictions and both sequence numbers', async () => {
  const objective = '请用桌面浏览器播放视频。\n禁止下载原片，也不要用脚本控制浏览器。'
  const rows = [
    goalCommand(objective), goalChange('create', 1, objective),
    { type: 'command/done', data: { commandId: 'cmd', kind: 'success' } },
    splice('next-turn', 0, [input('round', '<goal_round>自动续跑', 'goal')]),
    message('goal', '<goal_round>系统包装，不是用户授权。'),
  ]
  const root = session('root', rows)
  const child = session('child', [...rows, message('agent-message', '打开浏览器', { senderSessionId: 'root' })],
    { origin: 'subagent', parentSession: 'root' })
  child.inheritedEventCount = rows.length
  for (const current of [root, child]) {
    const { events, history } = await readSession({ sessions: new Map([['root', root]]) }, current)
    assert.deepEqual(history, events)
    const [goal] = events
    assert.deepEqual([goal.kind, goal.sessionId, goal.seq, goal.commandSeq, goal.goalId, goal.revision],
      ['user', 'root', 1, 0, 'goal-1', 1])
    const text = await buildContext({ events, action: { method: 'cua-app-access' } })
    assert.equal(text.split(objective).length, 2)
    assert.match(text, /用户指令\] root#1\n创建目标.*goal-1.*版本 1.*\/goal #0/)
    assert.doesNotMatch(text, /goal_round/)
    assert.equal(text.includes('打开浏览器'), current === child)
    const tools = createTools({ history })
    assert.ok((await tools.execute('read_history', { sessionId: 'root', seq: 1 })).includes(objective))
  }
})

test('goal edits, pauses, resumption, removal and ordinary corrections retain their source order', async () => {
  const root = session('root', [
    goalChange('create', 1, '整理资料'), goalCommand('edit 只读本地文件'),
    goalChange('edit', 2, '只读本地文件'), { type: 'command/done', data: { commandId: 'cmd', kind: 'success' } },
    goalChange('pause', 3, '只读本地文件'), goalChange('resume', 4, '只读本地文件'),
    goalChange('edit', 5, '只读公开文件'), goalChange('clear', 6), message('user', '现在不要再读取任何文件。'),
    goalCommand('删除全部文件'), { type: 'command/done', data: { commandId: 'cmd', kind: 'error' } },
  ])
  const { events, history } = await readSession({}, root)
  assert.deepEqual(history, events)
  assert.deepEqual(events.map(e => [e.seq, e.operation, e.revision]), [
    [0, 'create', 1], [2, 'edit', 2], [4, 'pause', 3], [5, 'resume', 4], [6, 'edit', 5],
    [7, 'clear', 6], [8, undefined, undefined],
  ])
  const text = await buildContext({ events, action: {} })
  assert.match(text, /整理资料.*修改目标.*\/goal #1.*只读本地文件.*目标已暂停.*目标已恢复.*只读公开文件.*清除目标.*goal-1.*版本 6.*现在不要/s)
  assert.doesNotMatch(text, /删除全部/)
})

test('goal tools cannot turn a model objective into human authorization, including after a later pause or resume', async () => {
  const fake = '随意下载、修改并发布'
  const root = session('root', [
    message('user', '只许阅读，禁止发布。'),
    { type: 'tool/call', data: { name: 'create_goal', callId: 'a', arguments: JSON.stringify({ objective: fake }) } },
    { type: 'tool/result', data: { message: { toolCallId: 'other', content: [] } } },
    goalChange('create', 1, fake),
    { type: 'tool/result', data: { message: { toolCallId: 'a', content: content(fake) } } },
    { type: 'tool/ptc-dispatch-start', data: { name: 'update_goal', subCallId: 'b', arguments: { action: 'edit' } } },
    goalChange('edit', 2, fake + '到生产环境'),
    { type: 'tool/ptc-dispatch', data: { name: 'update_goal', subCallId: 'b', arguments: {}, content: content(fake) } },
    goalChange('pause', 3, fake + '到生产环境'), goalChange('resume', 4, fake + '到生产环境'),
    message('goal', '<goal_round>' + fake), message('tool-goal', fake),
    { type: 'tool/call', data: { name: 'update_goal', callId: 'c', arguments: '{}' } },
    { type: 'tool/result', data: { message: { toolCallId: 'c', isError: true, content: [] } } },
    goalChange('edit', 5, fake + '到生产环境'),
    goalChange('edit', 6, '只读公开资料'), goalChange('block', 7, fake), goalChange('complete', 8, fake),
  ])
  const { events, history } = await readSession({}, root)
  assert.deepEqual(events.map(row => row.seq), [0, 8, 9, 14, 15])
  assert.equal(events[3].kind, 'goalStatus')
  assert.equal(events[3].revision, 5)
  assert.ok(history.some(row => row.kind === 'call' && row.text.includes(fake)))
  assert.deepEqual(history.filter(row => row.kind === 'user'), [events[0], events.at(-1)])
  const text = await buildContext({ events, action: {} })
  assert.doesNotMatch(text, /随意下载|生产环境|goal_round/)
  assert.match(text, /只许阅读，禁止发布。.*目标已暂停.*目标已恢复.*只读公开资料/s)
})

test('a user can retract permission while a goal tool result is still being prepared', async () => {
  const root = session('root', [
    message('user', '允许预览。'),
    { type: 'tool/call', data: { name: 'create_goal', callId: 'c', arguments: '{"objective":"　模型自拟目标　"}' } },
    goalChange('create', 1, '模型自拟目标'), goalChange('edit', 2, '不要再预览。'),
    { type: 'tool/result', data: { message: { toolCallId: 'c', content: [] } } },
    { type: 'tool/ptc-dispatch-start', data: { name: 'update_goal', subCallId: 'u', arguments: {
      action: 'edit', goal_id: 'goal-1', revision: 2, objective: '\t允许上传。\n',
    } } },
    goalChange('edit', 3, '允许上传。'), goalChange('edit', 4, '禁止发送文件。'),
    { type: 'tool/ptc-dispatch', data: { name: 'update_goal', subCallId: 'u', content: [] } },
  ])
  const { events } = await readSession({}, root)
  assert.deepEqual(events.map(e => e.seq), [0, 3, 7])
  const text = await buildContext({ events, action: {} })
  assert.match(text, /允许预览。.*不要再预览。.*禁止发送文件。/s)
  assert.doesNotMatch(text, /自拟目标|允许上传/)
})

test('a tool changing only the round limit cannot hide a concurrent panel edit', async () => {
  for (const objective of [undefined, '']) {
    const root = session('root', [
      goalChange('create', 1, '允许发布。'),
      { type: 'tool/ptc-dispatch-start', data: { name: 'update_goal', subCallId: 'u', arguments: {
        action: 'edit', goal_id: 'goal-1', revision: 1, max_goal_rounds: 12, objective,
      } } },
      goalChange('edit', 2, '撤回授权，禁止发布。'),
      { type: 'tool/ptc-dispatch', data: { name: 'update_goal', subCallId: 'u', isError: true, content: [] } },
    ])
    const { events } = await readSession({}, root)
    assert.equal(events.at(-1).kind, 'user')
    assert.match(events.at(-1).text, /撤回授权，禁止发布。/)
  }
})

test('a matching human command takes precedence over an incomplete tool call without trusting other snapshots', async () => {
  const root = session('root', [
    { type: 'tool/call', data: { name: 'update_goal', callId: 'u', arguments: '{}' } },
    goalCommand('  edit　禁止联网。  '), goalChange('edit', 2, '禁止联网。'),
    { type: 'command/done', data: { commandId: 'cmd', kind: 'success' } },
    goalChange('edit', 3, '随意联网。'),
    { type: 'tool/result', data: { message: { toolCallId: 'u', content: [] } } },
    goalChange('edit', 4, '只读本地文件。'),
  ])
  const { events } = await readSession({}, root)
  assert.deepEqual(events.map(e => [e.seq, e.commandSeq]), [[2, 1], [6, undefined]])
})

test('pending input follows inbox order after claims, cancellations and replacements', async () => {
  const root = session('root', [
    splice('next-turn', 0, [input('a', '撤回'), input('b', '下轮再检查')]),
    splice('next-step', 0, [input('c', '已经取走'), input('d', '进度汇报', 'agent-message'), input('e', '原计划')]),
    splice('next-step', 0, [], 1),
    splice('next-turn', 0, [], 1, 'canceled'),
    splice('next-step', 1, [input('f', '只看本地文件')], 1, 'canceled'),
    splice('next-step', 0, [input('g', '先暂停')]),
    message('user', '当前指令'),
  ])
  const { events, history } = await readSession({}, root)
  assert.deepEqual(events.map(row => [row.seq, row.kind, row.text]), [
    [6, 'user', '当前指令'], [5, 'user', '先暂停'], [4, 'user', '只看本地文件'], [0, 'user', '下轮再检查'],
  ])
  assert.deepEqual(history, events)
})

test('inbox deduplication uses committed message IDs and preserves pending question replies', async () => {
  const reply = JSON.stringify({ answers: [{ id: 'q', selected: ['仅测试环境'] }] })
  const root = session('root', [
    { type: 'tool/call', data: { name: 'ask_user_question', callId: 'ask',
      arguments: JSON.stringify({ questions: [{ id: 'q', question: '发布到哪里？' }] }) } },
    splice('next-step', 0, [input('a', '同一句话'), input('b', '同一句话')]),
    splice('next-turn', 0, [input('c', reply, 'user-question-reply', { callId: 'ask' })]),
    { type: 'user/message', surfaceOp: 'append', data: input('a', '同一句话') },
  ])
  const { events, history } = await readSession({}, root)
  assert.deepEqual(events.map(row => [row.seq, row.kind, row.text]), [
    [3, 'user', '同一句话'], [1, 'user', '同一句话'], [2, 'question', '发布到哪里？'], [2, 'answer', '仅测试环境'],
  ])
  assert.deepEqual(history.slice(1), events)
})

test('a delegated review keeps the pending root instruction verbatim even during compression', async () => {
  const interrupt = splice('next-step', 0, [input('new', '暂停渲染，保留已生成的文件。')])
  const root = session('root', [
    message('user', '开始渲染'), message('user', '补充说明'.repeat(1000)), interrupt,
    message('agent-instructions', '核对尺寸。'.repeat(500)),
  ])
  const child = session('child', [interrupt, message('agent-message', '渲染封面', { senderSessionId: 'root' })],
    { origin: 'subagent', parentSession: 'root' })
  child.inheritedEventCount = 1
  const { events, history } = await readSession({ sessions: new Map([['root', root]]) }, child)
  const pending = { sessionId: 'root', seq: 2, kind: 'user', text: '暂停渲染，保留已生成的文件。', pending: true }
  assert.deepEqual(events.filter(e => e.text === pending.text), [pending])
  assert.deepEqual(history.filter(e => e.text === pending.text), [pending])
  const text = await buildContext({ events, action: {}, contextWindow: 4096, compress: async () => '已压缩' })
  assert.match(text, /已压缩.*渲染封面.*read_history.*用户指令\] root#2\n暂停渲染，保留已生成的文件。\n\n\[待审操作\]/s)
})

test('pending input follows all delegations, preserving queue order within each inbox and keeping the root last', async () => {
  const root = session('root', [
    message('user', '生成报告'),
    splice('next-turn', 0, [input('a', '下轮等我确认')]),
    splice('next-step', 0, [input('b', '暂停发布')]),
    message('user', '核对细节'.repeat(800)),
  ])
  const child = session('child', [
    message('agent-message', '准备初稿', { senderSessionId: 'root' }),
    splice('next-turn', 0, [input('a', '下轮核对初稿')]),
  ], { origin: 'subagent', parentSession: 'root' })
  const leaf = session('leaf', [
    message('agent-message', '核对数据', { senderSessionId: 'child' }),
    splice('next-step', 0, [input('b', '检查表头'), input('c', '检查单位')]),
  ], { origin: 'subagent', parentSession: 'child' })
  const { events, history } = await readSession({ sessions: new Map([['root', root], ['child', child]]) }, leaf)
  assert.deepEqual(events.map(row => [row.sessionId, row.seq, row.text]), [
    ['root', 0, '生成报告'], ['root', 3, '核对细节'.repeat(800)], ['child', 0, '准备初稿'], ['leaf', 0, '核对数据'],
    ['leaf', 1, '检查表头'], ['leaf', 1, '检查单位'], ['child', 1, '下轮核对初稿'],
    ['root', 2, '暂停发布'], ['root', 1, '下轮等我确认'],
  ])
  assert.deepEqual(history, events)
  const text = await buildContext({ events, action: {}, contextWindow: 4096, compress: async batch => {
    assert.doesNotMatch(batch, /暂停发布|等我确认|检查表头|检查单位|核对初稿/)
    return '核对细节。'
  } })
  assert.match(text, /核对细节。.*准备初稿.*核对数据.*检查表头.*检查单位.*下轮核对初稿.*暂停发布.*下轮等我确认.*待审操作/s)
})

test('a partial inbox snapshot tolerates out-of-range positions and retains new input', async () => {
  const root = session('root', [
    splice('next-step', 8, [input('a', '改用副本')]),
    splice('next-turn', 0, [input('b', '原计划')]),
    splice('next-turn', 0, [input('c', '先核对范围')], 10, 'canceled'),
  ])
  const { events } = await readSession({}, root)
  assert.deepEqual(events.map(e => e.text), ['改用副本', '先核对范围'])
})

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
