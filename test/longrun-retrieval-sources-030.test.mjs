// test/longrun-retrieval-sources-030.test.mjs — 长会话来源覆盖/缺口扫描/全文重读/目录重读回退、装配预算（代理报告缩短与 needsCompression）、decisionSource 注记（design §6、§7）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSessionReader } from '../lib/core/session-read.js';
import { createExtractCache } from '../lib/core/extract-cache.js';
import { assembleContext, renderMaterials, estimateTokens } from '../lib/core/context-assembly.js';
import { createHistoryTools } from '../lib/core/history-tools.js';
import { HOST_REFUSAL_NOTE_UNINDEXED, HOST_REFUSAL_PATTERN, createRefusalIndex, pluginNoteOf, refusalTagOf } from '../lib/core/decision-sources.js';

const userMsg = (seq, text) => ({ type: 'user/message', seq, time: seq + 1, data: { message: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'r1' } } }, surfaceOp: 'append' });
const plainEvent = (seq) => ({
  type: 'tool/result', seq, time: seq + 1, surfaceOp: 'append',
  data: { turn: 1, step: 1, message: { id: `t${seq}`, role: 'tool', toolCallId: `c${seq}`, source: { kind: 'tool', callId: `c${seq}` }, isError: false, content: [{ type: 'text', text: `ok ${seq}` }] } },
});

/** 最小宿主替身：observeSession + 读标题 + 会话分页。 */
function fakeHost(sessions) {
  const log = { observe: 0, page: 0 };
  const sessionQuery = {
    observeSession: async (id) => {
      log.observe += 1;
      const session = sessions[id];
      if (session === undefined) throw Object.assign(new Error('session not found'), { code: 'SESSION_QUERY_NOT_FOUND' });
      const events = typeof session.events === 'function' ? session.events() : session.events;
      return { source: 'live', header: session.header ?? { id }, events, cursor: events.at(-1)?.seq ?? -1, inheritedEventCount: 0 };
    },
    readTitleSnapshot: async (id) => ({ session: sessions[id]?.header ?? { id } }),
  };
  const sessionController = {
    page: async (request) => {
      log.page += 1;
      const targetId = request.address.kind === 'session' ? request.address.sessionId : request.address.childSessionId;
      const session = sessions[targetId];
      const events = (typeof session.events === 'function' ? session.events() : session.events)
        .filter((event) => event.seq <= request.throughSeq && (request.beforeSeq === undefined || event.seq < request.beforeSeq));
      const max = request.maxMessages ?? 24;
      let messages = 0;
      let start = events.length;
      for (let index = events.length - 1; index >= 0; index -= 1) {
        if (['user/message', 'developer/message', 'assistant/message', 'tool/result'].includes(events[index].type)) messages += 1;
        start = index;
        if (messages >= max) break;
      }
      return { records: events.slice(start).map((event) => ({ type: 'event', event })), hasMore: start > 0 };
    },
  };
  return { sessionQuery, sessionController, log };
}

const bindingOf = (sessionId, extra = {}) => ({
  sessionId,
  callId: 'c9',
  toolName: 'pwsh',
  sessionInfo: { kind: 'main' },
  requester: 'agent-1',
  arguments: { command: 'Get-ChildItem' },
  argumentsSource: 'cache',
  cwd: 'W:/',
  cwdKnown: true,
  cwdSource: 'working-directory',
  escalation: { mode: 'workspace-write', justification: 'need', justificationEmpty: false, via: 'reason' },
  hardDeny: { hit: false, checked: true, statements: 1, notes: [] },
  ...extra,
});

test('ISS-620：缺口 30000 条按 4096 预算多轮翻页，每次 covered 下移且不重叠，最终命中中段用户原话并结束', async () => {
  const userSeqs = new Set([35000, 49800, 45600, 41400, 37200, 33000, 28800, 24600, 20400]);
  const events = Array.from({ length: 60000 }, (_, seq) => (userSeqs.has(seq)
    ? userMsg(seq, seq === 35000 ? 'STOP-OLD-GOAL and switch to the new target' : `note ${seq}`)
    : plainEvent(seq)));
  const host = fakeHost({ s1: { header: { id: 's1' }, events: () => events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const directory = {
    entries: [], earliestVerified: true, currentSessionId: 's1',
    covered: [[0, 19999], [50000, 59999]],
    coveredBySession: { s1: [[0, 19999], [50000, 59999]] },
    dirDroppedRanges: [],
  };
  const tools = createHistoryTools({ chain: { current: 's1' }, reader, cutSeq: 59999, userSourceDirectory: directory, userSourceScanLimits: { maxScanned: 4096 } });
  let beforeSeq;
  let found;
  let previousStop;
  const rounds = [];
  for (let page = 0; page < 16; page += 1) {
    const result = await tools.execute('history_page', { scope: 'current', source: 'user', maxMessages: 10, ...(beforeSeq === undefined ? {} : { beforeSeq }) });
    assert.ok(result.status === 'ok' || result.status === 'empty', JSON.stringify(result));
    if (result.events.some((event) => event.seq === 35000)) found = result;
    if (result.nextBeforeSeq !== undefined) {
      if (beforeSeq !== undefined) assert.ok(result.nextBeforeSeq < beforeSeq, 'scan strictly moves older from beforeSeq');
      rounds.push(result.nextBeforeSeq);
      assert.ok(result.truncatedBy === 'scan-incomplete', result.truncatedBy);
      beforeSeq = result.nextBeforeSeq;
    }
    if (result.hasMore !== true) break;
  }
  assert.ok(found !== undefined, '中段用户原话 must be found across gap scans');
  assert.ok(rounds.length >= 6, `multi-round gap scan expected, got ${rounds.length}`);
  for (let index = 1; index < rounds.length; index += 1) assert.ok(rounds[index] < rounds[index - 1], 'stop point strictly moves older');
  const last = rounds.at(-1);
  assert.ok(last !== undefined && last > 20000, 'stops inside the gap before reaching covered start');
  // 最后一轮（不再给 nextBeforeSeq）确认扫到已知起点后结束。
  const tail = await tools.execute('history_page', { scope: 'current', source: 'user', maxMessages: 10, beforeSeq: last });
  assert.ok(tail.hasMore === false || tail.nextBeforeSeq < last);
});

test('ISS-619：目录只留 1200 字首部时，长消息尾部关键词经 eventAt 重读全文命中；超字节预算标 search-budget', async () => {
  const long = `${'a'.repeat(4500)}REVOKE-OLD-GOAL`;
  const events = [userMsg(5, long)];
  const host = fakeHost({ s1: { header: { id: 's1' }, events: () => events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const directory = {
    entries: [{ sessionId: 's1', seq: 5, time: 6, type: 'user/message', category: 'user-authority', sourceKind: 'user', text: long.slice(0, 1200), chars: long.length, clipped: true }],
    earliestVerified: true, currentSessionId: 's1', covered: [[0, 9]], coveredBySession: { s1: [[0, 9]] }, dirDroppedRanges: [],
  };
  const tools = createHistoryTools({ chain: { current: 's1' }, reader, cutSeq: 9, userSourceDirectory: directory });
  const hit = await tools.execute('history_search', { scope: 'current', source: 'user', query: 'REVOKE-OLD-GOAL' });
  assert.equal(hit.status, 'ok', JSON.stringify(hit));
  assert.ok(hit.hits.some((h) => h.seq === 5), JSON.stringify(hit.hits));
  assert.equal(hit.complete, true);
  const tight = createHistoryTools({ chain: { current: 's1' }, reader, cutSeq: 9, userSourceDirectory: directory, userSourceScanLimits: { maxBytes: 16 } });
  const budget = await tight.execute('history_search', { scope: 'current', source: 'user', query: 'REVOKE-OLD-GOAL' });
  assert.equal(budget.truncatedBy, 'search-budget');
  assert.equal(budget.complete, false);
  assert.equal(budget.hits.length, 0);
  assert.equal(typeof budget.unsearchedAfterChar, 'number');
});

test('ISS-619：目录首部未命中且全文重读失败时返回不可用并保留续查位置，不误报查完', async () => {
  const long = `${'a'.repeat(4500)}REVOKE-OLD-GOAL`;
  const host = fakeHost({ s1: { header: { id: 's1' }, events: [] } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const directory = {
    entries: [{ sessionId: 's1', seq: 5, time: 6, type: 'user/message', category: 'user-authority', sourceKind: 'user', text: long.slice(0, 1200), chars: long.length, clipped: true }],
    earliestVerified: true, currentSessionId: 's1', covered: [[0, 9]], coveredBySession: { s1: [[0, 9]] }, dirDroppedRanges: [],
  };
  const tools = createHistoryTools({ chain: { current: 's1' }, reader, cutSeq: 9, userSourceDirectory: directory });
  const result = await tools.execute('history_search', { scope: 'current', source: 'user', query: 'REVOKE-OLD-GOAL' });
  assert.equal(result.truncatedBy, 'unavailable', JSON.stringify(result));
  assert.equal(result.complete, false, '重读失败不能报告已查完');
  assert.equal(result.hasMore, true);
  assert.equal(result.nextBeforeSeq, 6, '续查包含失败条目的 seq');
});

test('7→5：目录条目重读分类不符或失败时回退目录条目并标 reclassify-mismatch，不静默丢弃；扫描新候选计数 omittedByReclassify', async () => {
  // seq 5 在目录中登记为用户来源，但宿主重读得 tool/result（分类不符）：回退目录条目。
  const events = [
    { type: 'tool/result', seq: 5, time: 6, data: { message: { id: 't5', role: 'tool', toolCallId: 'c5', content: [{ type: 'text', text: 'not a user message' }], isError: false } }, surfaceOp: 'append' },
  ];
  const host = fakeHost({ s1: { header: { id: 's1' }, events: () => events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const directory = {
    entries: [{ sessionId: 's1', seq: 5, time: 6, type: 'user/message', category: 'user-authority', sourceKind: 'user', text: 'directory copy text' }],
    earliestVerified: true, currentSessionId: 's1', covered: [[0, 9]], coveredBySession: { s1: [[0, 9]] }, dirDroppedRanges: [],
  };
  const tools = createHistoryTools({ chain: { current: 's1' }, reader, cutSeq: 9, userSourceDirectory: directory });
  const page = await tools.execute('history_page', { scope: 'current', source: 'user', beforeSeq: 10, maxMessages: 5 });
  assert.equal(page.status, 'ok', JSON.stringify(page));
  const item = page.events.find((event) => event.seq === 5);
  assert.ok(item !== undefined, 'directory entry must not be silently dropped');
  assert.equal(item.text, 'directory copy text');
  assert.equal(item.note, 'reclassify-mismatch');
  assert.equal(page.omittedByReclassify, 0);
});

test('ISS-620：目录裁剪 dropped 区间不当作已覆盖跳过，翻页经过时按类别重读并列出 dirDroppedRanges', async () => {
  const events = [plainEvent(5), userMsg(50, 'hidden in dropped directory range')];
  const host = fakeHost({ s1: { header: { id: 's1' }, events: () => events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const directory = {
    entries: [{ sessionId: 's1', seq: 5, time: 6, type: 'user/message', category: 'user-authority', sourceKind: 'user', text: 'kept entry' }],
    earliestVerified: true, currentSessionId: 's1', covered: [[0, 100]],
    coveredBySession: { s1: [[0, 100]] },
    dirDroppedRanges: [{ sessionId: 's1', range: [40, 60] }],
  };
  const tools = createHistoryTools({ chain: { current: 's1' }, reader, cutSeq: 100, userSourceDirectory: directory });
  const page = await tools.execute('history_page', { scope: 'current', source: 'user', maxMessages: 10 });
  assert.equal(page.status, 'ok', JSON.stringify(page));
  assert.ok(page.events.some((event) => event.seq === 50), `dropped range reread expected: ${JSON.stringify(page.events.map((e) => e.seq))}`);
  assert.ok(page.events.some((event) => event.seq === 5));
  assert.deepEqual(page.dirDroppedRanges, [[40, 60]]);
  assert.equal(page.hasMore, false);
});

test('ISS-716/6.4：finalizeBudget 缩短较早代理报告、保留最近两条；仍放不下置 needsCompression；无可压缩材料才直接失败', async () => {
  const events = Array.from({ length: 30 }, (_, i) => ({
    type: 'user/message', seq: i, time: i + 1,
    data: { message: { id: `g${i}`, role: 'user', content: [{ type: 'text', text: `AGENT-REPORT-${i} ${'x'.repeat(3400)}` }], source: { kind: 'agent-message', senderSessionId: 'child', form: 'relay' } } },
    surfaceOp: 'append',
  }));
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const materials = await assembleContext({
    binding: bindingOf('s1', { intake: { throughSeq: 29 } }), cfg: {}, reader, cache: createExtractCache(),
    modelInfo: { contextWindow: 9000, defaultMaxTokens: 1000 }, windowOptions: { maxMessages: 40 },
  });
  const reports = materials.blocks.filter((b) => b.category === 'task-context' && b.sourceKind === 'agent-message');
  assert.ok(reports.length >= 10, `agent report blocks expected, got ${reports.length}`);
  const newestTwo = reports.slice(-2);
  for (const block of newestTwo) assert.ok(block.text.includes('x'.repeat(1000)), 'newest two keep full text');
  assert.ok(reports.some((block) => /^\[子代理报告已省略；完整原文在 seq \d+，用 history_page 读取\]$/u.test(block.text)), 'older reports omitted with resume line');
  assert.notEqual(materials.budget.assemblyFailed, true);
  // 极小窗口：全部缩到占位行仍放不下 → assemblyFailed 且 needsCompression 为真（等待审查内压缩）。
  const tiny = await assembleContext({
    binding: bindingOf('s1', { intake: { throughSeq: 29 } }), cfg: {}, reader, cache: createExtractCache(),
    modelInfo: { contextWindow: 1300, defaultMaxTokens: 200 }, windowOptions: { maxMessages: 40 },
  });
  assert.equal(tiny.budget.assemblyFailed, true);
  assert.equal(tiny.budget.needsCompression, true);
});

const errorResultEvent = (seq, callId, body) => ({
  type: 'tool/result', seq, time: seq + 1, surfaceOp: 'append',
  data: { turn: 1, step: 1, message: { id: `t${seq}`, role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, isError: true, content: [{ type: 'text', text: body }] } },
});
const callEvent = (seq, callId) => ({ type: 'tool/call', seq, time: seq + 1, data: { turn: 1, step: 1, callId, name: 'pwsh', arguments: '{"command":"rm x"}' } });

test('decisionSource：五类来源标签映射、zh/en 注记；真实用户拒绝/人工允许/取消与无记录不误标', () => {
  assert.equal(refusalTagOf({ decisionSource: 'human', finalOutcome: 'rejected' }), 'none');
  assert.equal(refusalTagOf({ decisionSource: 'human', finalOutcome: 'allowed-once' }), 'none');
  assert.equal(refusalTagOf({ decisionSource: 'rule', decisionRuleKind: 'hard' }), 'hard-rule');
  assert.equal(refusalTagOf({ decisionSource: 'rule', decisionRuleKind: 'guard' }), 'hard-rule');
  assert.equal(refusalTagOf({ decisionSource: 'model', modelOutcome: 'deny' }), 'model-deny');
  assert.equal(refusalTagOf({ decisionSource: 'timeout' }), 'review-timeout');
  assert.equal(refusalTagOf({ decisionSource: 'failure', failureCode: 'provider-rate-limited' }), 'provider-rate-limit');
  assert.equal(refusalTagOf({ decisionSource: 'failure', failureCode: 'rate-limit-wait-exceeded' }), 'provider-rate-limit');
  assert.equal(refusalTagOf({ decisionSource: 'failure', failureCode: 'prepare-failed' }), 'plugin-failure');
  assert.equal(refusalTagOf({ decisionSource: 'cancelled' }), 'plugin-failure');
  assert.equal(refusalTagOf(undefined), 'unindexed');
  const en = pluginNoteOf('review-timeout', 'en');
  assert.equal(en, '[plugin-note: this earlier refusal came from review-timeout, NOT a direct user rejection or mandate revocation]');
  const zh = pluginNoteOf('hard-rule', 'zh');
  assert.match(zh, /plugin-note/u);
  assert.match(zh, /hard-rule/u);
  assert.match(zh, /不是用户直接拒绝或撤销委托/u);
  assert.equal(pluginNoteOf('unindexed', 'en'), HOST_REFUSAL_NOTE_UNINDEXED.en);
  assert.equal(HOST_REFUSAL_PATTERN.test('SANDBOX_ESCALATION_REJECTED'), true);
  assert.equal(HOST_REFUSAL_PATTERN.test('the user rejected escalating to danger-full-access'), true);
  assert.equal(HOST_REFUSAL_PATTERN.test('APPROVAL_REJECTED'), true);
  assert.equal(HOST_REFUSAL_PATTERN.test('ordinary failure'), false);
  const index = createRefusalIndex();
  index.record({ kind: 'settle', sessionId: 's1', callId: 'c1', decisionSource: 'timeout', finalOutcome: 'rejected' });
  index.record({ kind: 'review', sessionId: 's1', callId: 'c2', decisionSource: 'model' });
  assert.equal(index.lookup('s1', 'c1').decisionSource, 'timeout');
  assert.equal(index.lookup('other', 'c1'), undefined);
  assert.equal(index.lookup('s1', 'c2'), undefined);
});

test('decisionSource：装配在通用拒绝文案的 tool/result 上按事件会话查记录并附 plugin-note；人工拒绝与无记录分别不标/标 unindexed', async () => {
  const refusal = 'Error: the user rejected escalating to danger-full-access';
  const build = async (records, language = 'en') => {
    const events = [callEvent(0, 'c-time'), errorResultEvent(1, 'c-time', refusal), callEvent(2, 'c-human'), errorResultEvent(3, 'c-human', refusal), callEvent(4, 'c-none'), errorResultEvent(5, 'c-none', refusal), callEvent(6, 'c-ok'), errorResultEvent(7, 'c-ok', 'normal success')];
    const host = fakeHost({ s1: { header: { id: 's1' }, events } });
    const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
    const index = createRefusalIndex();
    for (const [sessionId, callId, fields] of records) index.record({ kind: 'settle', sessionId, callId, ...fields });
    return assembleContext({ binding: bindingOf('s1', { intake: { throughSeq: 7 } }), cfg: { language: { ui: language } }, reader, cache: createExtractCache(), refusalIndex: index, modelInfo: { contextWindow: 12000, defaultMaxTokens: 1000 } });
  };
  const materials = await build([
    ['s1', 'c-time', { decisionSource: 'timeout', finalOutcome: 'rejected' }],
    ['s1', 'c-human', { decisionSource: 'human', finalOutcome: 'rejected' }],
  ]);
  const byCall = new Map(materials.blocks.filter((b) => b.type === 'tool/result' && b.isError === true).map((b) => [b.toolCallId, b]));
  assert.match(byCall.get('c-time').text, /came from review-timeout, NOT a direct user rejection or mandate revocation/u);
  assert.equal(byCall.get('c-time').pluginNote, 'review-timeout');
  assert.equal(byCall.get('c-human').pluginNote, undefined);
  assert.doesNotMatch(byCall.get('c-human').text, /plugin-note/u);
  assert.equal(byCall.get('c-none').pluginNote, 'unindexed');
  assert.ok(byCall.get('c-none').text.includes(HOST_REFUSAL_NOTE_UNINDEXED.en));
  assert.equal(materials.unindexedRefusals, 1);
  assert.equal(byCall.get('c-ok').pluginNote, undefined);
  assert.doesNotMatch(byCall.get('c-ok').text, /plugin-note/u);
  const zh = await build([['s1', 'c-time', { decisionSource: 'model', modelOutcome: 'deny', finalOutcome: 'rejected' }]], 'zh');
  const zhBlock = zh.blocks.find((b) => b.type === 'tool/result' && b.toolCallId === 'c-time');
  assert.equal(zhBlock.pluginNote, 'model-deny');
  assert.match(zhBlock.text, /不是用户直接拒绝或撤销委托/u);
  // 事件所属 sessionId 优先于 context.sessionId：记录挂在 s1 才命中，挂在别的会话不命中。
  const other = await build([['s2', 'c-time', { decisionSource: 'timeout', finalOutcome: 'rejected' }]]);
  const otherBlock = other.blocks.find((b) => b.type === 'tool/result' && b.toolCallId === 'c-time');
  assert.equal(otherBlock.pluginNote, 'unindexed');
});

test('ISS-658 历史工具翻查旧消息共用拒绝来源注记：已知来源、人工拒绝与无记录分别标注', async () => {
  const refusal = 'Error: the user rejected escalating to danger-full-access';
  const events = [callEvent(0, 'c-time'), errorResultEvent(1, 'c-time', refusal), callEvent(2, 'c-human'), errorResultEvent(3, 'c-human', refusal), callEvent(4, 'c-none'), errorResultEvent(5, 'c-none', refusal), callEvent(6, 'c-ok'), errorResultEvent(7, 'c-ok', 'normal success')];
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const index = createRefusalIndex();
  index.record({ kind: 'settle', sessionId: 's1', callId: 'c-time', decisionSource: 'timeout', finalOutcome: 'rejected' });
  index.record({ kind: 'settle', sessionId: 's1', callId: 'c-human', decisionSource: 'human', finalOutcome: 'rejected' });
  const tools = createHistoryTools({ chain: { current: 's1' }, reader, cutSeq: 7, refusalIndex: index, language: 'zh' });
  const timed = await tools.execute('history_page', { scope: 'current', eventSeq: 1 });
  assert.equal(timed.pluginNote, 'review-timeout', '已知超时拒绝附来源标签');
  assert.match(timed.refusalNote, /review-timeout/u, '带同一中文注记');
  const human = await tools.execute('history_page', { scope: 'current', eventSeq: 3 });
  assert.equal(human.pluginNote, undefined, '人工拒绝不误标');
  assert.equal(human.refusalNote, undefined);
  const none = await tools.execute('history_page', { scope: 'current', eventSeq: 5 });
  assert.equal(none.pluginNote, 'unindexed', '无记录按未索引提示');
  assert.match(none.refusalNote, /没有这次拒绝的记录/u);
  const searched = await tools.execute('history_search', { scope: 'current', query: 'rejected escalating' });
  assert.equal(searched.status, 'ok', '搜索可用');
  assert.ok(searched.hits.some((hit) => hit.seq === 5 && hit.pluginNote === 'unindexed'), '搜索命中同样附注记');
});

test('ISS-620 搜索按位置合并目录与未扫缺口：命中上限不跳过更新的中段撤销', async () => {
  const events = Array.from({ length: 601 }, (_, seq) => {
    if (seq === 5) return userMsg(5, 'needle OLD-GOAL');
    if (seq === 300) return userMsg(300, 'needle REVOKE-NEW');
    return plainEvent(seq);
  });
  const host = fakeHost({ s1: { header: { id: 's1' }, events: () => events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const directory = {
    entries: [{ sessionId: 's1', seq: 5, time: 6, type: 'user/message', category: 'user-authority', sourceKind: 'user', text: 'needle OLD-GOAL', clipped: false }],
    earliestVerified: true, currentSessionId: 's1',
    covered: [[0, 10], [500, 600]],
    coveredBySession: { s1: [[0, 10], [500, 600]] },
    dirDroppedRanges: [],
  };
  const tools = createHistoryTools({
    chain: { current: 's1' }, reader, cutSeq: 600, userSourceDirectory: directory,
    userSourceScanLimits: { maxScanned: 4096 },
  });
  const first = await tools.execute('history_search', { scope: 'current', source: 'user', query: 'needle', limit: 1 });
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.hits.map((hit) => hit.seq), [300], '更新缺口 seq 300 先于旧目录条目命中');
  assert.equal(first.hits[0].excerpt.includes('REVOKE-NEW'), true);
  assert.equal(first.nextBeforeSeq, 300, '续查从已交付命中位置向更早继续，不跳过中段');
  const second = await tools.execute('history_search', { scope: 'current', source: 'user', query: 'needle', limit: 1, beforeSeq: first.nextBeforeSeq });
  assert.equal(second.status, 'ok');
  assert.deepEqual(second.hits.map((hit) => hit.seq), [5], '续查到达旧目录条目，不重复返回已交付命中');
});

test('ISS-620 搜索缺口扫描失败时续查位置留在失败缺口上界，不退回较旧目录条目跳过它', async () => {
  const directory = {
    entries: [{ sessionId: 's1', seq: 5, time: 6, type: 'user/message', category: 'user-authority', sourceKind: 'user', text: 'needle OLD-GOAL', clipped: false }],
    earliestVerified: true, currentSessionId: 's1',
    covered: [[0, 10], [500, 600]],
    coveredBySession: { s1: [[0, 10], [500, 600]] },
    dirDroppedRanges: [],
  };
  const tools = createHistoryTools({
    chain: { current: 's1' }, cutSeq: 600, userSourceDirectory: directory,
    userSourceScanLimits: { maxScanned: 4096 },
    reader: {
      scanTypes: async () => ({ ok: false, error: { message: 'reader temporarily unavailable' } }),
    },
  });
  const result = await tools.execute('history_search', { scope: 'current', source: 'user', query: 'needle', limit: 1 });
  assert.equal(result.status, 'empty');
  assert.equal(result.truncatedBy, 'unavailable');
  assert.equal(result.truncated, true);
  assert.equal(result.nextBeforeSeq, 500, '失败缺口 [11,499] 的续查上界为 500，不退回目录条目 5');
  assert.notEqual(result.nextBeforeSeq, 5, '不得跳到较旧目录条目');
});
