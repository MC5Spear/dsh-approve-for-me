// test/core-w2-bounded.test.mjs — 回归：用户消息正文、压缩摘要正文、有界读取与缓存裁剪。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messageOf, classifyEvent, textOf } from '../lib/core/sources.js';
import { createSessionReader } from '../lib/core/session-read.js';
import { createExtractCache, residentBytesOf } from '../lib/core/extract-cache.js';
import { assembleContext, detectChanges } from '../lib/core/context-assembly.js';
import { createHistoryTools } from '../lib/core/history-tools.js';

const bindingOf = (sessionId, extra = {}) => ({
  sessionId,
  callId: 'c9',
  toolName: 'pwsh',
  arguments: { command: 'Set-Content out.txt ok' },
  cwdKnown: true,
  cwd: 'W:/work',
  approvalId: 'a9',
  startedAt: 1000,
  requester: 'main',
  escalation: { mode: 'danger-full-access', justification: 'write output', justificationEmpty: false },
  ...extra,
});

const userContentEvent = (seq, text) => ({
  type: 'user/message',
  seq,
  time: 1000 + seq,
  // 真实 DSH user/message：正文在 data.content，没有 data.message。
  data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'r1' } },
});

function fakeHost(sessions) {
  const log = { observe: 0, observeEvents: 0, observeIndexReads: 0, page: 0, pageEvents: 0 };
  const sessionQuery = {
    readTitleSnapshot: async (id) => ({ session: sessions[id]?.header ?? { id } }),
    observeSession: async (id) => {
      log.observe += 1;
      const session = sessions[id];
      if (session === undefined) throw new Error('session not found');
      const source = session.events;
      log.observeEvents += source.length;
      const proxy = new Proxy(source, {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^(0|[1-9]\d*)$/u.test(key)) log.observeIndexReads += 1;
          return Reflect.get(target, key, receiver);
        },
      });
      return { source: 'live', header: session.header ?? { id }, events: proxy, cursor: source.at(-1)?.seq ?? -1, inheritedEventCount: 0, [Symbol.dispose]: () => {} };
    },
  };
  const sessionController = {
    page: async (request) => {
      log.page += 1;
      const session = sessions[request.address.sessionId];
      if (session === undefined) throw new Error('session not found');
      const events = session.events.filter((event) => event.seq <= request.throughSeq && (request.beforeSeq === undefined || event.seq < request.beforeSeq));
      const max = request.maxMessages ?? 24;
      let messages = 0;
      let turns = 0;
      let start = events.length;
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (['user/message', 'developer/message', 'assistant/message', 'tool/result'].includes(event.type)) messages += 1;
        if (event.type === 'turn/start') turns += 1;
        start = index;
        if (messages >= max || (messages >= (request.turnWindow?.minMessages ?? 0) && turns >= (request.turnWindow?.minTurns ?? 0))) break;
      }
      const selected = events.slice(start);
      log.pageEvents += selected.length;
      return { records: selected.map((event) => ({ type: 'event', event: { type: event.type, seq: event.seq, time: event.time, data: event.data } })), hasMore: start > 0 };
    },
  };
  return { sessionQuery, sessionController, log };
}

test('user/message 的 data.content 正文可用于分级、材料与历史查询', async () => {
  const event = userContentEvent(0, 'the user changed the task to release-pipeline');
  assert.deepEqual(messageOf(event)?.content, event.data.content);
  assert.equal(classifyEvent(event).category, 'user-authority');
  const host = fakeHost({ s1: { header: { id: 's1' }, events: [event] } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader });
  const block = materials.blocks.find((item) => item.category === 'user-authority' && item.seq === 0);
  assert.ok(block !== undefined);
  assert.match(block.text, /release-pipeline/u);
  const tools = createHistoryTools({ chain: { current: 's1', root: 's1' }, reader, cutSeq: 0 });
  const found = await tools.execute('history_search', { query: 'release-pipeline', scope: 'current' });
  assert.equal(found.status, 'ok');
  assert.equal(found.hits[0].seq, 0);
});

test('压缩摘要正文进入初始材料，即使紧随检查点为空', async () => {
  const summary = { type: 'compaction/summary', seq: 1, time: 1001, data: { compactionId: 'cp1', summary: 'early delegation: do not delete TASK.md', shadowedRange: { start: 0, end: 0 }, provider: 'p', model: 'm' } };
  const emptyCheckpoint = { type: 'user/message', seq: 2, time: 1002, data: { content: [], source: { kind: 'compact-checkpoint' }, role: 'user', id: 's2' } };
  const host = fakeHost({ s1: { header: { id: 's1' }, events: [summary, emptyCheckpoint] } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader });
  const block = materials.blocks.find((item) => item.category === 'summary');
  assert.ok(block !== undefined);
  assert.match(block.text, /do not delete TASK\.md/u);
  assert.match(String(block.text), /compaction summary/u);
});

test('装配与变化复核不受会话总事件数线性支配，且不读取 observeSession 事件数组', async () => {
  const events = [userContentEvent(0, 'long-running task: keep ledger')];
  let seq = 1;
  for (let index = 0; index < 1200; index += 1) {
    events.push({ type: 'tool/call', seq, time: 2000 + seq, data: { turn: 1, step: 1, callId: `c${seq}`, name: 'pwsh', arguments: '{"command":"Get-Item ledger.txt"}' } });
    events.push({ type: 'tool/result', seq: seq + 1, time: 2001 + seq, data: { turn: 1, step: 1, message: { id: `t${seq}`, role: 'tool', content: [{ type: 'text', text: `result ${index}` }], source: { kind: 'tool', callId: `c${seq}` }, toolCallId: `c${seq}`, isError: false } } });
    seq += 2;
  }
  events.push(userContentEvent(seq, 'latest user instruction'));
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, windowOptions: { maxMessages: 24 } });
  assert.equal(materials.cutSeq, seq);
  assert.equal(host.log.observe, 0, '定位 header/cursor 与窗口不应退回 observeSession 事件数组');
  assert.equal(host.log.observeIndexReads, 0);
  assert.ok(host.log.pageEvents < 5000, `pageEvents=${host.log.pageEvents}`);
  const pageBefore = host.log.page;
  const later = userContentEvent(seq + 1, 'actually stop the old task');
  events.push(later);
  const changes = await detectChanges({ materials, reader });
  assert.equal(changes.changed, true);
  assert.equal(changes.relevant[0].seq, seq + 1);
  assert.match(changes.relevant[0].text, /actually stop/u);
  assert.equal(host.log.observe, 0);
  assert.ok(host.log.page > pageBefore);
});

test('提取缓存材料块按条数与字节裁剪，不随审批次数累积', async () => {
  const events = [userContentEvent(0, 'long task')];
  let seq = 1;
  for (let index = 0; index < 2400; index += 1) {
    events.push({ type: 'tool/call', seq, time: 3000 + seq, data: { turn: 1, step: 1, callId: `c${seq}`, name: 'pwsh', arguments: '{"command":"dir"}' } });
    events.push({ type: 'tool/result', seq: seq + 1, time: 3001 + seq, data: { turn: 1, step: 1, message: { id: `r${seq}`, role: 'tool', content: [{ type: 'text', text: `output ${index} ${'x'.repeat(80)}` }], source: { kind: 'tool', callId: `c${seq}` }, toolCallId: `c${seq}`, isError: false } } });
    seq += 2;
  }
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const cache = createExtractCache({ maxSessions: 2, maxBytes: 1024 * 1024 });
  const first = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader: createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController }), cache });
  const entry = cache.get('s1');
  assert.ok(entry.blocks.length <= 1200, `blocks=${entry.blocks.length}`);
  assert.ok(residentBytesOf(entry) <= 1024 * 1024, `bytes=${residentBytesOf(entry)}`);
  assert.ok(first.blocks.length <= entry.blocks.length + 1);
  events.push(userContentEvent(seq, 'new instruction'));
  const second = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader: createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController }), cache });
  assert.ok(cache.get('s1').blocks.length <= 1200);
  assert.ok(second.blocks.length < 1500, `second.blocks=${second.blocks.length}`);
  assert.equal(textOf([{ type: 'text', text: 'ok' }]), 'ok');
});
