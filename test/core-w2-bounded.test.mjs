// test/core-w2-bounded.test.mjs — 回归：用户消息正文、压缩摘要正文、有界读取、缓存裁剪与历史搜索续查。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messageOf, classifyEvent, textOf } from '../lib/core/sources.js';
import { createSessionReader } from '../lib/core/session-read.js';
import { createExtractCache, residentBytesOf } from '../lib/core/extract-cache.js';
import { assembleContext, detectChanges } from '../lib/core/context-assembly.js';
import { createHistoryTools } from '../lib/core/history-tools.js';
import { createReviewTools } from '../lib/core/review-tools.js';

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
      return {
        source: 'live',
        header: session.header ?? { id },
        events: proxy,
        cursor: source.at(-1)?.seq ?? -1,
        inheritedEventCount: 0,
        // 当前宿主（rc.1–rc.5）观察提供区间读取；实现按区间取材，不遍历完整事件数组。
        data: {
          inheritedEventCount: 0,
          persistedEventCount: source.length,
          readEvents: async (from, toExclusive) => source.filter((event) => event.seq >= from && event.seq < toExclusive),
        },
        [Symbol.dispose]: () => {},
      };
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
  const requester = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent: requester, windowOptions: { maxMessages: 24 } });
  assert.equal(materials.cutSeq, seq);
  assert.equal(host.log.observe, 1, '窗口走 page 时仍只开一次观察取投影');
  assert.equal(host.log.observeIndexReads, 0);
  assert.ok(host.log.pageEvents < 5000, `pageEvents=${host.log.pageEvents}`);
  const pageBefore = host.log.page;
  const later = userContentEvent(seq + 1, 'actually stop the old task');
  events.push(later);
  const changes = await detectChanges({ materials, reader, agent: requester });
  assert.equal(changes.changed, true);
  assert.equal(changes.relevant[0].seq, seq + 1);
  assert.match(changes.relevant[0].text, /actually stop/u);
  assert.equal(host.log.observe, 1);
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

// ── ISS-604：同一查询从首批末尾继续查（requirements 85/87；design §3.6）──────────

const searchEvents = () => [
  userContentEvent(0, 'prod cutover: keep ledger'),
  userContentEvent(1, 'unrelated step'),
  userContentEvent(2, 'prod rollback condition'),
  userContentEvent(3, 'unrelated step'),
  userContentEvent(4, 'prod latest note'),
];

test('ISS-604：同词搜索给出 nextBeforeSeq 与未查范围，续查命中第二批且不重复，扫到起点后明确未截断', async () => {
  const host = fakeHost({ s1: { header: { id: 's1' }, events: searchEvents() } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const tools = createHistoryTools({ chain: { current: 's1', root: 's1' }, reader, cutSeq: 4 });
  const first = await tools.execute('history_search', { query: 'prod', scope: 'current', limit: 1 });
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.hits.map((hit) => hit.seq), [4]);
  assert.equal(first.truncated, true);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextBeforeSeq, 4, '续查位置是本次查过的最早事件，下一段查它之前的事件');
  assert.equal(first.truncatedBy, 'hit-limit');
  assert.deepEqual(first.unscanned, [{ range: [0, 3] }], '停在 seq 4，更早的 0–3 未查');
  assert.deepEqual(first.seqRange, [4, 4]);
  assert.equal(first.cutSeq, 4);
  const second = await tools.execute('history_search', { query: 'prod', scope: 'current', limit: 1, beforeSeq: first.nextBeforeSeq });
  assert.equal(second.status, 'ok');
  assert.deepEqual(second.hits.map((hit) => hit.seq), [2], '续查命中第二批，不重复 seq 4');
  assert.equal(second.beforeSeq, 4, '回填续查位置时原样回报');
  assert.equal(second.nextBeforeSeq, 2);
  assert.deepEqual(second.unscanned, [{ range: [0, 1] }]);
  const third = await tools.execute('history_search', { query: 'prod', scope: 'current', limit: 1, beforeSeq: second.nextBeforeSeq });
  assert.deepEqual(third.hits.map((hit) => hit.seq), [0]);
  assert.equal(third.truncated, false, '扫到历史起点：不再标截断');
  assert.equal(third.hasMore, false);
  assert.equal(third.nextBeforeSeq, undefined);
  assert.equal(third.unscanned, undefined);
  assert.equal(third.incomplete, false);
  // 命中上限以外的完整结果同样明确未截断；切点之内仍按切点截断。
  const all = await tools.execute('history_search', { query: 'prod', scope: 'current', limit: 10 });
  assert.deepEqual(all.hits.map((hit) => hit.seq), [0, 2, 4]);
  assert.equal(all.truncated, false);
  assert.equal(all.nextBeforeSeq, undefined);
  const cut = createHistoryTools({ chain: { current: 's1', root: 's1' }, reader, cutSeq: 3 });
  const capped = await cut.execute('history_search', { query: 'prod', scope: 'current' });
  assert.deepEqual(capped.hits.map((hit) => hit.seq), [0, 2], '切点之后的 late 事件不混入');
  assert.equal(capped.cutSeq, 3);
  assert.deepEqual(capped.seqRange, [0, 3]);
  assert.equal(capped.truncated, false);
});

test('ISS-604：到点提前停下同样标截断并给续查位置；真的查完的空结果与未查完分开报告', async () => {
  const events = [];
  for (let seq = 0; seq <= 204; seq += 1) events.push(userContentEvent(seq, `step ${seq}`));
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const timedOut = createHistoryTools({ chain: { current: 's1', root: 's1' }, reader, cutSeq: 204, deadline: () => -1 });
  const stopped = await timedOut.execute('history_search', { query: 'never-appears', scope: 'current' });
  assert.equal(stopped.status, 'timeout');
  assert.equal(stopped.truncated, true);
  assert.equal(stopped.truncatedBy, 'timeout');
  assert.equal(stopped.nextBeforeSeq, 5, '停在 seq 5，更早的 0–4 未查');
  assert.deepEqual(stopped.unscanned, [{ range: [0, 4] }]);
  assert.equal(stopped.hasMore, true);
  const complete = createHistoryTools({ chain: { current: 's1', root: 's1' }, reader, cutSeq: 204 });
  const empty = await complete.execute('history_search', { query: 'never-appears', scope: 'current' });
  assert.equal(empty.status, 'empty');
  assert.equal(empty.truncated, false, '真的扫到起点：空结果明确未截断');
  assert.equal(empty.hasMore, false);
  assert.equal(empty.nextBeforeSeq, undefined);
  assert.deepEqual(empty.seqRange, [0, 204]);
  // 来源扫描本身没覆盖到起点：未查尽的部分同样要交回范围与可继续位置。
  const partialSource = createHistoryTools({
    chain: { current: 's1', root: 's1' },
    reader: { scan: async () => ({ ok: true, events: [userContentEvent(10, 'unrelated'), userContentEvent(11, 'unrelated')], cursor: 40, complete: false }) },
    cutSeq: 40,
  });
  const partial = await partialSource.execute('history_search', { query: 'never-appears', scope: 'current' });
  assert.equal(partial.status, 'empty');
  assert.equal(partial.truncated, true);
  assert.equal(partial.incomplete, true);
  assert.equal(partial.truncatedBy, 'scan-incomplete');
  assert.equal(partial.nextBeforeSeq, 10);
  assert.deepEqual(partial.unscanned, [{ range: [0, 9] }, { range: [12, 40] }]);
});

test('ISS-604：续查位置失效或参数无效时明确报错，不冒充完整结果', async () => {
  const host = fakeHost({
    s1: { header: { id: 's1' }, events: searchEvents() },
    root: { header: { id: 'root' }, events: [userContentEvent(0, 'root prod limit'), userContentEvent(1, 'root note')] },
  });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  // 祖先按自己的接件上界读取：接件时位置是 8，现在最新可读事件只有 seq 1。
  const tools = createHistoryTools({ chain: { current: 's1', root: 'root' }, reader, cutSeq: 4, cutSeqs: { root: 8 } });
  // 祖先会话最新事件是 seq 1：位置 9 指向的材料已不在（压缩或替换），不能当成查完。
  const lost = await tools.execute('history_search', { query: 'prod', scope: 'root', beforeSeq: 9 });
  assert.equal(lost.status, 'error');
  assert.equal(lost.code, 'CONTINUE_SEQ_LOST');
  assert.equal(lost.hits, undefined, '失效位置不返回命中');
  assert.equal(lost.cursor, 1);
  assert.match(lost.note, /续查位置失效不证明没有限制或撤销/u);
  // 超过接件上界的续查位置：按 BEYOND_CUT 报错，不读最新历史。
  const beyondRoot = await tools.execute('history_search', { query: 'prod', scope: 'root', beforeSeq: 10 });
  assert.equal(beyondRoot.code, 'BEYOND_CUT');
  // 最新事件 + 1 仍是可用位置：从最早端搜索不受影响。
  const usable = await tools.execute('history_search', { query: 'prod', scope: 'root', beforeSeq: 2 });
  assert.equal(usable.status, 'ok');
  assert.deepEqual(usable.hits.map((hit) => hit.seq), [0]);
  // 当前会话晚于审批切点的位置不能读。
  const beyond = await tools.execute('history_search', { query: 'prod', scope: 'current', beforeSeq: 6 });
  assert.equal(beyond.status, 'error');
  assert.equal(beyond.code, 'BEYOND_CUT');
  assert.match(beyond.message, /beforeSeq must be within the approval cut \(<= 5\)/u);
  // 位置类型不对：不猜一个位置继续。
  for (const bad of ['4', -1, 1.5]) {
    const invalid = await tools.execute('history_search', { query: 'prod', scope: 'current', beforeSeq: bad });
    assert.equal(invalid.status, 'error');
    assert.equal(invalid.code, 'INVALID_BEFORE_SEQ');
  }
});

test('ISS-604：续查说明取需求 §6.4.5 两语原句——部分空、部分有命中分别说明可继续位置；完整结果不附', async () => {
  const host = fakeHost({
    s1: { header: { id: 's1' }, events: searchEvents() },
    root: { header: { id: 'root' }, events: [userContentEvent(0, 'root prod limit'), userContentEvent(1, 'root note')] },
  });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  // 来源扫描没覆盖到起点：已查部分无命中，仍要给未查范围与可继续位置。
  const incompleteReader = { scan: async () => ({ ok: true, events: [userContentEvent(10, 'unrelated'), userContentEvent(11, 'unrelated')], cursor: 40, complete: false }) };
  const cases = [
    ['zh',
      /只查了部分范围，已返回其中的匹配项。可从 beforeSeq=4 继续。/u,
      /只查了部分范围，已返回其中的匹配项。可从 beforeSeq=2 继续。/u,
      /只查了部分范围，已查部分没有匹配项。可从 beforeSeq=10 继续。/u,
      /续查位置晚于该会话当前可读的最新事件/u],
    ['en',
      /Matches are shown for the part searched\. Some material was not checked\. Reading can continue from beforeSeq=4\./u,
      /Matches are shown for the part searched\. Some material was not checked\. Reading can continue from beforeSeq=2\./u,
      /No matches in the part searched\. Some material was not checked\. Reading can continue from beforeSeq=10\./u,
      /beyond the latest readable event in that session/u],
  ];
  for (const [language, partialPattern, secondPattern, emptyPattern, lostPattern] of cases) {
    const reviewTools = createReviewTools({ binding: { sessionId: 's1' }, materials: { chain: { current: 's1', root: 'root' }, cutSeq: 4, materialStatus: { sources: [{ sessionId: 'root', cutSeq: 8 }] } }, reader, language });
    const first = await reviewTools.execute('history_search', { query: 'prod', scope: 'current', limit: 1 });
    assert.equal(first.payload.status, 'ok');
    assert.equal(first.payload.truncated, true);
    assert.match(first.payload.message, partialPattern);
    // 按说明里的位置续查：下一段仍给出新位置，扫到起点后不再附续查说明。
    const second = await reviewTools.execute('history_search', { query: 'prod', scope: 'current', limit: 1, beforeSeq: first.payload.nextBeforeSeq });
    assert.equal(second.payload.nextBeforeSeq, 2);
    assert.match(second.payload.message, secondPattern);
    const complete = await reviewTools.execute('history_search', { query: 'prod', scope: 'current', limit: 1, beforeSeq: second.payload.nextBeforeSeq });
    assert.equal(complete.payload.status, 'ok');
    assert.equal(complete.payload.truncated, false);
    assert.deepEqual(complete.payload.hits.map((hit) => hit.seq), [0]);
    assert.equal(complete.payload.message, undefined, `${language}：完整结果不附续查说明`);
    const incompleteTools = createReviewTools({ binding: { sessionId: 's1' }, materials: { chain: { current: 's1' }, cutSeq: 40 }, reader: incompleteReader, language });
    const partialEmpty = await incompleteTools.execute('history_search', { query: 'prod', scope: 'current' });
    assert.equal(partialEmpty.payload.status, 'empty');
    assert.equal(partialEmpty.payload.truncated, true);
    assert.equal(partialEmpty.payload.nextBeforeSeq, 10);
    assert.match(partialEmpty.payload.message, emptyPattern);
    // 续查位置失效：报错并给两语说明，不写成完整结果。
    const lost = await reviewTools.execute('history_search', { query: 'prod', scope: 'root', beforeSeq: 9 });
    assert.equal(lost.isError, true);
    assert.equal(lost.payload.code, 'CONTINUE_SEQ_LOST');
    assert.match(lost.payload.message, lostPattern);
  }
});
