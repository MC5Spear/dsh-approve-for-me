import test from 'node:test'
import assert from 'node:assert/strict'
import { buildContext } from '../src/core/context-builder.js'

const row = (kind, seq, text) => ({ sessionId: 'main', seq, kind, text })
const action = { tool: 'shell', command: 'pwd', cwd: '/project', workdir: '/other', justification: '检查目录' }
const tokens = text => Array.from(text).reduce((sum, char) => sum + (char.codePointAt(0) < 128 ? 0.25 : 1), 0)
const human = events => events.filter(e => e.kind === 'user' || e.kind === 'answer')

test('a rejected audit entry alone never implies that a person refused', async () => {
  const sources = new Map([['a', 'fault'], ['b', 'model'], ['c', 'manual'], ['d', 'expired'], ['e', 'cancelled']])
  const events = [...sources.keys(), 'unknown'].map((approvalId, seq) => ({
    ...row('denial', seq, 'shell'), approvalId,
  }))
  const text = await buildContext({ events, sources, action })
  const labels = ['插件故障', '自动审查拒绝', '用户手动拒绝', '等待人工决定超时', '申请已取消', '拒绝来源未记录']
  labels.forEach((label, seq) => assert.ok(text.includes(`[${label}] main#${seq}`)))
  assert.equal(text.match(/用户手动拒绝/g).length, 1)
})

test('only human text counts toward compression, even with long extra context', async () => {
  const events = [
    row('user', 0, '先核对文件。'), row('instructions', 1, 'AGENTS.md'.repeat(200)),
    row('question', 2, '核对哪个目录？'), row('answer', 3, '只查临时目录。'),
    row('result', 4, 'tool noise'.repeat(1000)), row('user', 5, '不要删除。'),
  ]
  const text = await buildContext({ events, action, contextWindow: 1000, compress: () => assert.fail() })
  for (const event of human(events)) assert.ok(text.includes(event.text))
  assert.match(text, /read_history/)
  assert.ok(!text.includes(events[1].text))
  assert.doesNotMatch(text, /tool noise/)
  assert.ok(text.includes(JSON.stringify(action)))
})

test('ordinary reviews keep a stable prefix and exclude progress messages even if passed directly', async () => {
  const events = [
    row('earlierInstructions', 0, '旧版项目约定。'), row('instructions', 1, '保留备份。'),
    row('user', 2, '核对索引。'), row('delegation', 3, '检查公开目录。'),
    row('question', 4, '是否重建？'), row('skipped', 4, '用户跳过了此问题。'),
    row('denial', 5, '写入索引。'),
  ]
  const first = await buildContext({ events, action })
  const suffix = await buildContext({ events: [], action })
  assert.ok(first.endsWith(suffix))
  assert.doesNotMatch(first, /read_history/)
  assert.match(first, /旧版项目约定。.*保留备份。.*核对索引。.*检查公开目录。.*是否重建？.*用户跳过了此问题。.*写入索引。/s)
  const noise = ['agent', 'assistant', 'call', 'result'].map((kind, i) => row(kind, i + 6, '已完成检查。'))
  assert.equal(await buildContext({ events: [...events, ...noise], action }), first)
  const next = await buildContext({
    events: [...events, row('user', 10, '只查看。')], action: { ...action, command: 'ls' },
  })
  assert.ok(next.startsWith(first.slice(0, -suffix.length)))
})

test('the 20% limit includes labels, separators and the history hint while preserving recent evidence', async () => {
  const contextWindow = 2000
  const history = Array.from({ length: 1000 }, (_, i) =>
    row(i % 2 ? 'earlierInstructions' : 'denial', i + 2, `旧记录${i}。`))
  const recent = await buildContext({ events: history, action, contextWindow })
  const empty = await buildContext({ events: [], action, contextWindow })
  assert.ok(tokens(recent) - tokens(empty) <= contextWindow * 0.2)
  assert.match(recent, /旧记录998。.*旧记录999。/s)

  const events = [
    row('instructions', 0, `项目开头${'📁abc'.repeat(2000)}项目结尾`),
    row('delegation', 1, `委派开头${'检查'.repeat(2000)}委派结尾`), ...history,
    { ...row('denial', 1002, '最近拒绝写入。'), source: 'manual' },
    row('question', 1003, '允许查看吗？'), row('answer', 1003, '可以查看。'),
  ]
  const text = await buildContext({ events, action, contextWindow })
  const baseline = await buildContext({ events: human(events), action, contextWindow })
  assert.ok(tokens(text) - tokens(baseline) <= contextWindow * 0.2)
  assert.equal(text.match(/read_history/g)?.length, 1)
  assert.doesNotMatch(text, /旧记录0。|旧记录1。/)
  assert.match(text, /项目开头.*项目结尾.*委派开头.*委派结尾.*用户手动拒绝.*最近拒绝写入。.*允许查看吗？.*可以查看。/s)
})

test('only user and answer bodies above 55% trigger summaries, retaining each part of a long answer', async () => {
  const contextWindow = 4000
  const answer = row('answer', 1, '读📁abcd'.repeat(730))
  const events = [
    row('user', 0, '核对。'), row('question', 1, '允许上传吗？'), row('answer', 1, '否。'),
    row('question', 1, `范围开头${'补充说明'.repeat(5000)}范围结尾`), answer, row('user', 2, '禁止删除。'),
  ]
  const inputs = []
  const compress = async input => { inputs.push(input); return '仅允许读取。' }
  assert.equal(tokens(human(events).map(e => e.text).join('')), contextWindow * 0.55)
  const original = await buildContext({ events, action, contextWindow, compress })
  assert.equal(inputs.length, 0)
  assert.ok(original.includes(answer.text))
  answer.text += '.'
  const text = await buildContext({ events, action, contextWindow, compress })
  assert.ok(inputs.length > 1)
  const parts = []
  for (const input of inputs) {
    assert.ok(tokens(input) <= contextWindow * 0.42)
    if (input.includes('范围开头')) {
      assert.match(input, /范围开头.*范围结尾.*\[用户回答\] main#1\n/s)
      const part = input.split('[用户回答] main#1\n').at(-1)
      assert.ok(part.isWellFormed())
      parts.push(part)
    }
  }
  assert.match(original, /提问已省略.*read_history.*否。/s)
  assert.match(inputs[0], /允许上传吗？.*否。/s)
  assert.equal(parts.join(''), answer.text)
  assert.match(text, /核对。.*仅允许读取。.*禁止删除。/s)
})

test('summarized answers keep their question and their place after the last user instruction', async () => {
  const events = [
    row('user', 0, '整理报告。'), row('user', 1, '核对资料。'.repeat(400)), row('user', 2, '可以发布。'),
    row('question', 3, '现在发布吗？'), row('answer', 3, '不要发布。'),
    row('question', 4, '还要核对吗？'), row('answer', 4, '要。'),
  ]
  const text = await buildContext({ events, action, contextWindow: 3000, compress: async input => {
    if (input.includes('核对资料')) {
      assert.doesNotMatch(input, /不要发布/)
      return '核对资料。'
    }
    assert.match(input, /现在发布吗？.*不要发布。/s)
    return '已撤销发布授权。'
  } })
  assert.match(text, /整理报告。.*核对资料。.*可以发布。.*已撤销发布授权。.*还要核对吗？.*要。/s)
  assert.doesNotMatch(text, /现在发布吗？/)
})

test('even above the threshold, two user instructions have no middle to summarize', async () => {
  const events = [row('user', 0, '检查项目文件。'.repeat(90)), row('user', 1, '保留原件。')]
  const text = await buildContext({ events, action, contextWindow: 1000, compress: () => assert.fail() })
  for (const event of events) assert.ok(text.includes(event.text))
})

test('overflow summarizes the middle once, preserving the original goal and the latest correction', async () => {
  const events = [
    row('user', 0, '只改测试。'.repeat(55)), row('user', 1, '保留旧用例。'.repeat(50)),
    row('delegation', 2, '补充冒烟测试。'), row('user', 3, '不改依赖。'), row('user', 4, '仅运行离线测试。'),
  ]
  let calls = 0
  const compress = async text => {
    calls++
    assert.match(text, /保留旧用例。/)
    assert.match(text, /不改依赖。/)
    assert.doesNotMatch(text, /只改测试。|冒烟测试。|仅运行离线测试。/)
    return '保留用例，勿改依赖。'
  }
  const text = await buildContext({ events, action, contextWindow: 1000, compress })
  assert.equal(calls, 1)
  assert.match(text, /只改测试。[\s\S]*保留用例，勿改依赖。[\s\S]*补充冒烟测试。[\s\S]*仅运行离线测试。/)
  assert.doesNotMatch(text, /保留旧用例。/)
  const signal = AbortSignal.abort()
  await assert.rejects(buildContext({ events, action, contextWindow: 1000, compress, signal }), { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('answers keep their questions during compression and do not displace the latest instruction', async () => {
  const events = [
    row('question', 0, '检查哪个环境？'), row('answer', 0, '测试环境。'),
    row('user', 1, '检查发布配置。'), row('question', 2, '允许的操作有哪些？'),
    row('answer', 2, '只读检查。'.repeat(40)), row('user', 3, '不要发布。'),
    row('question', 4, '继续检查吗？'), row('answer', 4, '继续。'),
  ]
  const text = await buildContext({ events, action, contextWindow: 300, compress: async input => {
    assert.match(input, /允许的操作有哪些？[\s\S]*只读检查。/)
    assert.doesNotMatch(input, /测试环境。|检查发布配置。|不要发布。|继续。/)
    return '仅授权只读检查。'
  } })
  assert.match(text, /测试环境。.*检查发布配置。.*仅授权只读检查。.*不要发布。.*继续。/s)
})

test('the full context can trigger one merge of shorter summaries in chronological order', async () => {
  const events = [
    row('user', 1, '目标'.repeat(200)), row('user', 2, '授权'.repeat(350)),
    row('user', 3, '撤销'.repeat(350)), row('user', 4, '停止'.repeat(100)),
  ]
  const inputs = []
  const parts = ['先前授权'.repeat(125), '现已撤销'.repeat(125)]
  const context = await buildContext({ events, action, contextWindow: 2000, compress: async input => {
    inputs.push(input)
    return parts[inputs.length - 1] ?? '已经撤销授权。'
  } })
  assert.deepEqual(inputs, [`[用户指令] main#2\n${events[1].text}`, `[用户指令] main#3\n${events[2].text}`, parts.join('\n\n')])
  assert.ok(context.includes(events[0].text) && context.includes(events.at(-1).text))
  assert.match(context, /目标.*已经撤销授权。.*停止/s)
  assert.ok(tokens(context) <= 1700)
})

test('cancellation between batches stops compression and unsafe summaries never reach review', async () => {
  const events = [row('user', 0, '开始'), row('user', 1, '中'.repeat(1500)), row('user', 2, '停止')]
  const options = { events, action, contextWindow: 2000 }
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(buildContext({ ...options, signal: controller.signal, compress: async () => {
    calls++
    controller.abort()
    return '中间摘要'
  } }), { name: 'AbortError' })
  assert.equal(calls, 1)
  await assert.rejects(buildContext({ ...options, compress: async () => '  ' }), /未能生成/)
  await assert.rejects(buildContext({ ...options, compress: async input => input }), /未能缩短/)
  await assert.rejects(buildContext({
    ...options, action: { command: '命'.repeat(1800) }, compress: async () => '已经停止',
  }), /安全窗口/)
  await assert.rejects(buildContext({
    ...options, events: [row('user', 0, '原话'.repeat(1000))], compress: () => assert.fail(),
  }), /安全窗口/)
})
