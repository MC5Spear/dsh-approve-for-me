import test from 'node:test'
import assert from 'node:assert/strict'
import { buildContext } from '../src/core/context-builder.js'

const row = (kind, seq, text) => ({ sessionId: 'main', seq, kind, text })
const action = { tool: 'shell', command: 'pwd', cwd: '/project', workdir: '/other', justification: '检查目录' }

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
  const text = await buildContext({ events, action, contextWindow: 100, compress: () => assert.fail() })
  for (const event of events.filter(e => e.kind !== 'result')) assert.ok(text.includes(event.text))
  assert.doesNotMatch(text, /tool noise/)
  assert.ok(text.includes(JSON.stringify(action)))
})

test('overflow summarizes the middle once, preserving the original goal and the latest correction', async () => {
  const events = [
    row('user', 0, '只改测试。'), row('user', 1, '保留旧用例。'.repeat(20)),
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
  const text = await buildContext({ events, action, contextWindow: 200, compress })
  assert.equal(calls, 1)
  assert.match(text, /只改测试。[\s\S]*保留用例，勿改依赖。[\s\S]*补充冒烟测试。[\s\S]*仅运行离线测试。/)
  assert.doesNotMatch(text, /保留旧用例。/)
  const signal = AbortSignal.abort()
  await assert.rejects(buildContext({ events, action, contextWindow: 200, compress, signal }), { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('answers keep their questions during compression and do not displace the latest instruction', async () => {
  const events = [
    row('user', 0, '检查发布配置。'), row('question', 1, '允许的操作有哪些？'),
    row('answer', 2, '只读检查。'.repeat(40)), row('user', 3, '不要发布。'),
    row('question', 4, '继续检查吗？'), row('answer', 5, '继续。'),
  ]
  const text = await buildContext({ events, action, contextWindow: 200, compress: async input => {
    assert.match(input, /允许的操作有哪些？[\s\S]*只读检查。/)
    assert.doesNotMatch(input, /不要发布。|继续。/)
    return '仅授权只读检查。'
  } })
  assert.match(text, /仅授权只读检查。[\s\S]*不要发布。[\s\S]*继续。/)
})
