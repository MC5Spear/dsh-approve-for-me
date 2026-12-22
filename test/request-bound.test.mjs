// test/request-bound.test.mjs — 接件上界（design §2.1、§3.3、§3.6）：账本、装配与历史工具都不读申请之后的事件。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createIntakeLedger } from '../lib/core/intake.js';
import { assembleContext } from '../lib/core/context-assembly.js';
import { createHistoryTools } from '../lib/core/history-tools.js';

const userMsg = (seq, text) => ({
  type: 'user/message',
  seq,
  time: 1_000 + seq,
  data: { message: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } },
  surfaceOp: 'append',
});

const bindingOf = (sessionId, extra = {}) => ({
  sessionId,
  callId: 'c9',
  toolName: 'pwsh',
  sessionInfo: { kind: 'main' },
  requester: 'agent-1',
  arguments: { command: 'Remove-Item -Force $home' },
  argumentsSource: 'cache',
  cwd: 'W:/',
  cwdKnown: true,
  cwdSource: 'working-directory',
  escalation: { mode: 'workspace-write', justification: '需要写入', justificationEmpty: false, via: 'reason' },
  hardDeny: { hit: false, checked: true, statements: 1, notes: [] },
  ...extra,
});

function fakeReader(sessions) {
  const eventMap = new Map(Object.entries(sessions).map(([id, item]) => [id, Array.isArray(item) ? item : item.events]));
  const observe = async (id) => {
    const events = eventMap.get(id) ?? [];
    return { ok: true, cursor: events.at(-1)?.seq ?? -1, events, projections: { values: {} } };
  };
  return {
    locate: async (id) => ({ ok: true, cursor: (eventMap.get(id) ?? []).at(-1)?.seq ?? -1 }),
    observe,
    scan: async (id, options = {}) => {
      const events = (eventMap.get(id) ?? []).filter((event) => options.beforeSeq === undefined || event.seq < options.beforeSeq);
      return { ok: true, events, cursor: events.at(-1)?.seq ?? -1, complete: true };
    },
    window: async (id, options = {}) => {
      const cut = Number.isFinite(options.cutSeq) ? options.cutSeq : (eventMap.get(id) ?? []).at(-1)?.seq ?? -1;
      if (cut < 0) return { ok: true, events: [], pages: 0, hasMore: false, via: 'intake-bound' };
      return { ok: true, events: (eventMap.get(id) ?? []).filter((event) => event.seq <= cut), pages: 1, hasMore: false, via: 'page' };
    },
    release: async () => {},
  };
}

test('接件账本：asked 记账、callId 唯一匹配、祖先按当时 seq 采样', () => {
  const root = { id: 'root', seq: 5, header: { id: 'root' } };
  const current = { id: 'current', seq: 3, header: { id: 'current', parentSession: 'root', delegationDepth: 1, origin: 'subagent' } };
  const sessions = new Map([['root', root], ['current', current]]);
  const ledger = createIntakeLedger({ sessions: () => ({ get: (id) => sessions.get(id) }), now: () => 1_000 });
  ledger.onSessionEvent(current, {
    type: 'approval/asked', seq: 2, data: { id: 'a1', toolName: 'shell', callId: 'c1', reason: 'write' },
  });
  assert.equal(ledger.size(), 1);
  const resolved = ledger.resolve({ agent: { session: current }, toolName: 'shell', callId: 'c1' });
  assert.equal(resolved.throughSeq, 1, 'askedSeq-1 是申请前最后一个可提交事件');
  assert.equal(resolved.ambiguous, false);
  assert.equal(resolved.ancestors.length, 1);
  const [ancestor] = resolved.ancestors;
  assert.equal(ancestor.sessionId, 'root');
  assert.equal(ancestor.live, true);
  assert.equal(ancestor.throughSeq, 4);
  assert.equal(ancestor.depth, 1, '祖先深度按委派链逐级编号');
  assert.equal(ancestor.relation, 'ancestor:1');
  assert.equal(ancestor.basis, 'intake', '存活祖先按接件时的 seq 采样');
  assert.equal(ledger.size(), 0, '匹配即消费');
});

test('接件账本：无 callId 的多候选取最早一条并标范围不确定；decided 清理', () => {
  const current = { id: 'current', seq: 6, header: { id: 'current' } };
  const sessions = new Map([['current', current]]);
  let now = 1_000;
  const ledger = createIntakeLedger({ sessions: () => ({ get: (id) => sessions.get(id) }), now: () => now });
  ledger.onSessionEvent(current, { type: 'approval/asked', seq: 2, data: { id: 'a1', toolName: 'shell', reason: 'write' } });
  now += 10;
  ledger.onSessionEvent(current, { type: 'approval/asked', seq: 4, data: { id: 'a2', toolName: 'shell', reason: 'write' } });
  const resolved = ledger.resolve({ agent: { session: current }, toolName: 'shell', reason: 'write' });
  assert.equal(resolved.id, 'a1');
  assert.equal(resolved.throughSeq, 1);
  assert.equal(resolved.ambiguous, true);
  assert.equal(resolved.candidateCount, 2);
  assert.equal(ledger.size(), 2, '多候选有歧义时不消费任何条目，等 decided 清理');
  ledger.onSessionEvent(current, { type: 'approval/decided', seq: 5, data: { id: 'a2' } });
  assert.equal(ledger.size(), 1, 'decided 只清理对应条目');
  ledger.onSessionEvent(current, { type: 'approval/decided', seq: 6, data: { id: 'a1' } });
  assert.equal(ledger.size(), 0);
});

test('装配：current 与祖先都只读接件上界以内的事件，申请后的消息与摘要不进入材料', async () => {
  const currentEvents = [userMsg(0, 'delegation: clean build'), userMsg(1, 'restriction: only dist'), userMsg(2, 'after-request revoke')];
  const rootEvents = [userMsg(0, 'root delegation'), userMsg(9, 'root after-request change')];
  const reader = fakeReader({ current: currentEvents, root: rootEvents });
  const materials = await assembleContext({
    binding: bindingOf('current', {
      sessionInfo: { header: { id: 'current', parentSession: 'root', delegationDepth: 1, origin: 'subagent' } },
      intake: { throughSeq: 1, ancestors: [{ sessionId: 'root', throughSeq: 0 }] },
    }),
    cfg: {},
    reader,
  });
  const text = JSON.stringify(materials.blocks);
  assert.ok(materials.blocks.length > 0, JSON.stringify(materials.materialStatus));
  assert.match(text, /delegation: clean build/u);
  assert.match(text, /restriction: only dist/u);
  assert.doesNotMatch(text, /after-request revoke/u, '当前会话申请后的消息不进入材料');
  assert.doesNotMatch(text, /root after-request change/u, '祖先后来的变化不进入材料');
  assert.deepEqual(materials.materialStatus.sources.map((source) => [source.sessionId, source.cutSeq]), [['current', 1], ['root', 0]]);
});

test('历史工具：父来源超过接件上界时返回 BEYOND_CUT，上界内可检索', async () => {
  const currentEvents = [userMsg(0, 'current material')];
  const rootEvents = [userMsg(0, 'root secret delegation'), userMsg(5, 'later root text')];
  const reader = fakeReader({ current: currentEvents, root: rootEvents });
  const tools = createHistoryTools({
    chain: { current: 'current', parent: 'root', root: 'root' },
    reader,
    cutSeq: 0,
    cutSeqs: { root: 0 },
  });
  const refused = await tools.execute('history_search', { query: 'later', scope: 'root', beforeSeq: 6 });
  assert.equal(refused.status, 'error');
  assert.equal(refused.code, 'BEYOND_CUT');
  const found = await tools.execute('history_search', { query: 'secret', scope: 'root' });
  assert.equal(found.status, 'ok');
  assert.equal(found.hits.length, 1);
  assert.equal(found.hits[0].seq, 0);
  const hidden = await tools.execute('history_search', { query: 'later', scope: 'root' });
  assert.equal(hidden.status, 'empty', '上界之后的事件不参与检索');
});
