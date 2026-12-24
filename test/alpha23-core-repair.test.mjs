// test/alpha23-core-repair.test.mjs — alpha.23 核心后端三项定点返修的受控离线回归：
// 1) 首轮请求按相关性压薄无关工具流水且保留完整用户时间线/撤销/当前动作/可回查位置；
// 2) 窗口重建与缓存块局部裁剪不丢已发现的用户原话，缺失时按目录/来源恢复或如实标不完整；
// 3) 超窗纯用户原话走分批审批专用语义压缩；少量可回查证据确定性裁剪；普通组失败不中止流程。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSessionReader } from '../lib/core/session-read.js';
import { createExtractCache } from '../lib/core/extract-cache.js';
import { assembleContext, renderMaterials, renderMaterialStatus, estimateTokens, planWindow } from '../lib/core/context-assembly.js';
import { createHistoryTools } from '../lib/core/history-tools.js';
import { createReviewer } from '../lib/core/reviewer.js';
import { COMPACT_COPY, RESUME_COPY, compressReviewContext } from '../lib/core/review-compression.js';
import { attachHostPrepareCall } from './helpers/host-llm.mjs';

// ── 合成事件与最小宿主替身 ────────────────────────────────────────────────
let clock = 10_000;
const nextTime = () => (clock += 1000);
const userMsg = (seq, text) => ({
  type: 'user/message', seq, time: nextTime(), surfaceOp: 'append',
  data: { message: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: `r${seq}` } } },
});
const assistantMsg = (seq, text) => ({
  type: 'assistant/message', seq, time: nextTime(), surfaceOp: 'append',
  data: { message: { id: `a${seq}`, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [] },
});
const toolCall = (seq, name, args, callId = `call-${seq}`) => ({
  type: 'tool/call', seq, time: nextTime(),
  data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) },
});
const toolResult = (seq, callSeq, text, { callId = `call-${callSeq}`, isError = false } = {}) => ({
  type: 'tool/result', seq, time: nextTime(), surfaceOp: 'append',
  data: { turn: 1, step: 1, message: { id: `t${seq}`, role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', callId }, toolCallId: callId, isError } },
});

/** 与真实宿主同形的分页窗口：按消息数截取最近页，由读取器 stopWhen 继续向前翻页。 */
function fakeHost(sessions) {
  const log = { page: 0, observe: 0 };
  return {
    log,
    sessionQuery: {
      readTitleSnapshot: async (id) => ({ session: sessions[id]?.header ?? { id } }),
      observeSession: async (id, options) => {
        log.observe += 1;
        const session = sessions[id];
        if (session === undefined) throw Object.assign(new Error('session not found'), { code: 'SESSION_QUERY_NOT_FOUND' });
        const events = typeof session.events === 'function' ? session.events() : session.events;
        const projections = options?.projectionMode === 'all'
          ? { cursor: events.at(-1)?.seq ?? -1, values: { userQuestions: session.userQuestions ?? { active: [], settled: [] }, inbox: session.inbox ?? { 'next-turn': [], 'next-step': [] } } }
          : undefined;
        return { source: 'live', header: session.header ?? { id }, events, cursor: events.at(-1)?.seq ?? -1, inheritedEventCount: 0, ...(projections === undefined ? {} : { projections }), [Symbol.dispose]() {} };
      },
    },
    sessionController: {
      page: async (request) => {
        log.page += 1;
        const targetId = request.address.kind === 'session' ? request.address.sessionId : request.address.childSessionId;
        const events = (typeof sessions[targetId].events === 'function' ? sessions[targetId].events() : sessions[targetId].events)
          .filter((event) => event.seq <= request.throughSeq && (request.beforeSeq === undefined || event.seq < request.beforeSeq));
        const max = request.maxMessages ?? 24;
        let messages = 0; let start = events.length;
        for (let index = events.length - 1; index >= 0; index -= 1) {
          if (['user/message', 'developer/message', 'assistant/message', 'tool/result'].includes(events[index].type)) messages += 1;
          start = index;
          if (messages >= max) break;
        }
        return { records: events.slice(start).map((event) => ({ type: 'event', event })), hasMore: start > 0 };
      },
    },
  };
}

const bindingOf = (sessionId, extra = {}) => ({
  sessionId, callId: 'current-call', toolName: 'write', sessionInfo: { kind: 'main', parentSession: undefined },
  requester: 'agent-1', arguments: { file_path: 'TARGET.txt', content: 'approved content' }, argumentsSource: 'cache',
  cwd: 'D:/work', cwdKnown: true, cwdSource: 'working-directory',
  escalation: { mode: 'workspace-write', justification: '写入工作区外目标', justificationEmpty: false, via: 'reason' },
  hardDeny: { hit: false, checked: true, statements: 1, notes: [] },
  ...extra,
});

function renderText(materials, language = 'en') {
  return renderMaterials(materials, language).map((part) => part.text).join('\n');
}

// ── 1. 首轮材料按相关性压薄无关工具流水 ────────────────────────────────────

function longSessionEvents() {
  const events = [];
  const userTexts = [];
  let seq = 0;
  for (let index = 0; index < 120; index += 1) {
    const tail = index === 60 ? ' REVOKE-PREVIOUS-TARGET-AND-SWITCH' : '';
    const text = `USER-${index} 委托原文：${'请按既定范围继续处理，并保留原始授权与限制。'.repeat(16)}${tail}`;
    userTexts.push(text);
    events.push(userMsg(seq, text));
    seq += 1;
  }
  // 大量无关工具流水，单条结果约 1.2KB，足以让有界窗口被工具证据占满。
  for (let index = 0; index < 500; index += 1) {
    const callSeq = seq;
    events.push(toolCall(callSeq, 'read', { file_path: `unrelated-${index}.txt` }));
    seq += 1;
    events.push(toolResult(seq, callSeq, `TOOL-UNRELATED-${index} ${'无关历史工具结果。'.repeat(75)}`));
    seq += 1;
  }
  // 触发升权的报错（应保留）以及紧接着的当前待审动作（应保留）。
  const deniedSeq = seq;
  events.push(toolCall(deniedSeq, 'write', { file_path: 'D:/outside/TARGET.txt', content: 'approved content' }, 'denied-call'));
  seq += 1;
  events.push(toolResult(seq, deniedSeq, 'Error: sandbox permission denied for D:/outside/TARGET.txt; escalating to danger-full-access is required', { callId: 'denied-call', isError: true }));
  seq += 1;
  const currentSeq = seq;
  events.push(toolCall(currentSeq, 'write', { file_path: 'D:/outside/TARGET.txt', content: 'approved content' }, 'current-call'));
  seq += 1;
  return { events, userTexts, currentSeq, deniedResultSeq: currentSeq - 1, droppedResultSeq: 121 + 10 * 2 };
}

test('alpha23-1：长会话首轮只留相关近期工具证据、报错与当前动作，用户原话/撤销/顺序完整且省略可回查', async () => {
  const { events, userTexts, currentSeq, deniedResultSeq, droppedResultSeq } = longSessionEvents();
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const materials = await assembleContext({
    binding: bindingOf('s1', { intake: { throughSeq: events.length - 1 }, callId: 'current-call', toolCallSeq: currentSeq }),
    cfg: {}, reader, modelInfo: { contextWindow: 200000 },
  });

  // 完整用户时间线：120 条原话与撤销按序、逐字保留。
  const authority = materials.blocks.filter((block) => block.category === 'user-authority' && block.sessionId === 's1');
  assert.equal(authority.length, 120, '120 条用户原话全部进入材料');
  assert.deepEqual(authority.map((block) => block.text), userTexts, '用户原话逐字且按序保留');
  assert.ok(authority.some((block) => block.text.includes('REVOKE-PREVIOUS-TARGET-AND-SWITCH')), '中途撤销原样保留');
  assert.ok(authority.every((block) => typeof block.obtainedBy === 'string' && block.obtainedBy.length > 0), '用户时间线标明取得方式');
  const obtainedCounts = authority.reduce((acc, block) => { acc[block.obtainedBy] = (acc[block.obtainedBy] ?? 0) + 1; return acc; }, {});
  assert.ok(Object.keys(obtainedCounts).every((kind) => ['anchor-scan', 'user-source-scan', 'window', 'user-source-restore'].includes(kind)), `窗口之外的早期用户原话来自来源扫描/窗口：${JSON.stringify(obtainedCounts)}`);

  // 工具证据已按相关性压薄：绝大多数无关结果被省略，保留升权报错与当前动作。
  const evidence = materials.blocks.filter((block) => block.category === 'tool-evidence' && block.sessionId === 's1');
  assert.ok(evidence.length < 40, `无关工具流水应大幅减少，实际保留 ${evidence.length} 块（窗口读取 ${materials.materialStatus.sources[0].events} 事件）`);
  assert.ok(evidence.length >= 2, '仍保留近期必要证据');
  assert.ok(evidence.some((block) => block.seq === deniedResultSeq && block.isError === true), '触发升权的报错保留');
  assert.ok(evidence.some((block) => block.toolCallId === 'current-call' || block.seq === currentSeq), '当前待审动作调用保留');
  assert.equal(evidence.some((block) => block.text.includes('TOOL-UNRELATED-10 ')), false, '较早无关结果不再进入首轮');
  assert.ok(materials.blocks.length < 160, `总块数受控：${materials.blocks.length}`);
  const status = renderMaterialStatus(materials, 'zh');
  assert.match(status, /首轮未保留无关历史工具流水/u, '省略原因写入材料状态');
  assert.match(status, /history_page/u, '省略说明给出按 seq 回查入口');
  const omission = materials.materialStatus.omissions.find((item) => /首轮未保留无关历史工具流水/u.test(item.reason));
  assert.ok(omission !== undefined && omission.seqRange[1] >= droppedResultSeq, '省略记录覆盖被裁位置');

  // 前缀缓存友好顺序：完整用户时间线在前，工具证据在后，当前动作与计时状态在最后。
  const firstEvidenceIndex = materials.blocks.findIndex((block) => block.category === 'tool-evidence');
  const lastAuthorityIndex = materials.blocks.findLastIndex((block) => block.category === 'user-authority');
  assert.ok(lastAuthorityIndex < firstEvidenceIndex, '用户时间线保持在前，工具证据在后');
  const rendered = renderMaterials(materials, 'en');
  assert.equal(rendered.at(-1).id, 'material-status', '动态状态位于材料末尾');
  assert.equal(rendered.at(-2).id, 'action', '当前待审动作位于材料状态前');
  assert.match(rendered.at(-1).text, /estimated input \d+ tokens/u, '动态状态位于材料最后');
  const firstUserPart = rendered.find((part) => part.category === 'user-authority');
  const firstEvidencePart = rendered.find((part) => part.category === 'tool-evidence');
  assert.ok(rendered.indexOf(firstUserPart) < rendered.indexOf(firstEvidencePart), '渲染顺序同样前缀缓存友好');

  // 被裁掉的工具细节仍可按 seq 经只读历史工具回查。
  const tools = createHistoryTools({ chain: materials.chain, reader, cutSeq: materials.cutSeq, userSourceDirectory: materials.userSourceDirectory });
  const page = await tools.execute('history_page', { scope: 'current', eventSeq: droppedResultSeq });
  assert.equal(page.status, 'ok', JSON.stringify(page));
  assert.ok(String(page.text ?? page.payload?.text ?? '').includes('TOOL-UNRELATED-10'), '按原 seq 可回查被裁掉的工具结果');
});

// ── 2. 窗口重建与缓存局部裁剪不丢用户原话 ──────────────────────────────────

function windowRebuildEvents() {
  const events = [];
  let seq = 0;
  const texts = [];
  const pushUser = (text) => {
    events.push(userMsg(seq, text));
    texts.push({ seq, text });
    seq += 1;
  };
  pushUser('START-A: Create A.txt with the approved draft.');
  pushUser('CHANGE-TO-B: Cancel A.txt. Only B.txt may be created now.');
  for (let i = 0; i < 18; i += 1) pushUser(`Progress question ${i}: any update?`);
  // 约 2.4MB 的无关工具流水，超过锚点扫描的 2MB 范围：窗口重建不能靠锚点扫描补回早期用户原话。
  for (let index = 0; index < 2400; index += 1) {
    const callSeq = seq;
    events.push(toolCall(callSeq, 'read', { file_path: `noise-${index}.txt` }));
    seq += 1;
    events.push(toolResult(seq, callSeq, `noise ${index} ${'x'.repeat(1000)}`));
    seq += 1;
  }
  pushUser('Progress question 18: any update?');
  pushUser('Progress question 19: any update?');
  return { events, texts, pushTail: (count) => {
    for (let index = 0; index < count; index += 1) {
      const callSeq = seq;
      events.push(toolCall(callSeq, 'read', { file_path: `late-${index}.txt` }));
      seq += 1;
      events.push(toolResult(seq, callSeq, `late ${index} ${'y'.repeat(900)}`));
      seq += 1;
    }
  } };
}

test('alpha23-2：长会话增量触发窗口重建后 22/22 用户原话完整渲染，complete 标志如实', async () => {
  const fixture = windowRebuildEvents();
  const host = fakeHost({ s1: { header: { id: 's1' }, events: fixture.events } });
  const cache = createExtractCache();
  const first = await assembleContext({
    binding: bindingOf('s1', { intake: { throughSeq: fixture.events.length - 1 } }), cfg: {},
    reader: createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController }), cache,
  });
  assert.equal(first.cacheAction, 'rebuild');
  assert.equal(first.userSourceDirectory.entries.length, 22, '来源目录合并去重后 22 条用户原话位置');
  assert.equal(first.blocks.filter((block) => block.category === 'user-authority').length, 22, `首次装配渲染 22 条：${JSON.stringify(first.blocks.filter((block) => block.category === 'user-authority').map((block) => [block.seq, block.obtainedBy]))}`);

  // 两笔审批之间新增约 3.8MB 量级（本用例约 600 个 1KB 结果，超过窗口 512KB 上限）的工具流水。
  fixture.pushTail(600);
  const second = await assembleContext({
    binding: bindingOf('s1', { intake: { throughSeq: fixture.events.length - 1 } }), cfg: {},
    reader: createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController }), cache,
  });
  assert.equal(second.cacheAction, 'window-rebuild', '新工具流水超过窗口使本次走窗口重建');
  const authority = second.blocks.filter((block) => block.category === 'user-authority' && block.sessionId === 's1').sort((a, b) => a.seq - b.seq);
  assert.equal(authority.length, 22, '窗口重建后仍需渲染 22/22 用户原话');
  assert.deepEqual(authority.map((block) => block.seq), fixture.texts.map((item) => item.seq));
  assert.deepEqual(authority.map((block) => block.text), fixture.texts.map((item) => item.text));
  const rendered = renderText(second, 'zh');
  assert.ok(rendered.includes('START-A: Create A.txt with the approved draft.'));
  assert.ok(rendered.includes('CHANGE-TO-B: Cancel A.txt. Only B.txt may be created now.'));
  assert.ok(rendered.includes('Progress question 0: any update?'));
  assert.ok(rendered.includes('Progress question 19: any update?'));
  assert.equal(second.materialStatus.sources.find((source) => source.role === 'current').userSourceScan.complete, true, '完整恢复后 complete 如实为 true');
  assert.equal(second.incomplete, false);

  // 缓存块被局部裁剪/淘汰：删掉 5 条用户块后再次装配，应按来源目录/原文恢复 22/22。
  const entry = cache.get('s1');
  const removedSeqs = new Set([fixture.texts[3].seq, fixture.texts[8].seq, fixture.texts[13].seq, fixture.texts[18].seq, fixture.texts[21].seq]);
  entry.blocks = entry.blocks.filter((block) => !(block.category === 'user-authority' && removedSeqs.has(block.seq)));
  const third = await assembleContext({
    binding: bindingOf('s1', { intake: { throughSeq: fixture.events.length - 1 } }), cfg: {},
    reader: createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController }), cache,
  });
  const restored = third.blocks.filter((block) => block.category === 'user-authority' && block.sessionId === 's1').sort((a, b) => a.seq - b.seq);
  assert.equal(restored.length, 22, '缓存块局部缺失时按目录/来源恢复全部用户原话');
  assert.deepEqual(restored.map((block) => block.text), fixture.texts.map((item) => item.text));
  assert.equal(third.incomplete, false);

  // 来源不可用且目录条目为截断长文时，必须如实标 incomplete 与扫描状态 false，不能静默当完整。
  const longText = `LONG-AUTH-${'授权原文'.repeat(500)}-TAIL`;
  const longSeq = fixture.events.length;
  fixture.events.push(userMsg(longSeq, longText));
  const fourth = await assembleContext({
    binding: bindingOf('s1', { intake: { throughSeq: longSeq } }), cfg: {},
    reader: createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController }), cache,
  });
  const longEntry = cache.get('s1');
  const cachedLong = longEntry.blocks.find((block) => block.category === 'user-authority' && block.seq === longSeq);
  assert.ok(cachedLong !== undefined, '长用户原话已扫描并缓存');
  assert.equal(longEntry.userSource.entries.find((item) => item.seq === longSeq)?.clipped, true, '目录只存截断首部');
  longEntry.blocks = longEntry.blocks.filter((block) => block !== cachedLong);
  const baseReader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const failingReader = Object.create(baseReader);
  failingReader.scanTypes = async (id, request) => {
    if (request.afterSeq === longSeq - 1 && request.beforeSeq === longSeq + 1) return { ok: false, error: { message: 'simulated-restore-failure' }, events: [], complete: false, truncated: false };
    return baseReader.scanTypes(id, request);
  };
  const fifth = await assembleContext({
    binding: bindingOf('s1', { intake: { throughSeq: longSeq } }), cfg: {}, reader: failingReader, cache,
  });
  assert.equal(fifth.incomplete, true, '无法恢复被裁掉的用户原话时必须标不完整');
  assert.equal(fifth.materialStatus.sources.find((source) => source.role === 'current').userSourceScan.complete, false, 'complete 不得在不完整时仍报 true');
  assert.ok(fifth.materialStatus.readFailures.some((failure) => failure.kind === 'user-source-restore' && failure.reason.includes(`seq ${longSeq}`)), '缺口写入读取失败状态');
  assert.equal(fifth.blocks.some((block) => block.text === longText), false, '未伪造截断文本为完整原话');
  assert.match(renderMaterialStatus(fifth, 'zh'), /未能从来源恢复/u);
});

// ── 3. 超窗纯用户原话的分批语义压缩与证据确定性裁剪 ─────────────────────────

const reviewerConfig = () => ({
  language: { prompt: 'en', ui: 'en' },
  reviewer: { model: 'p/reviewer', parentModelRules: [], byParentModel: {}, timeoutMs: 10000 },
  concurrency: { models: [] },
});

const reviewerBinding = () => ({
  sessionId: 's1', callId: 'c1', toolName: 'pwsh', arguments: { command: 'Get-Date' },
  cwdKnown: true, cwd: 'D:/work', approvalId: 'a1', startedAt: Date.now(),
  requester: { inbox: { nextTurn: [], nextStep: [] } },
});

const modelInfo = () => ({
  provider: 'p', id: 'reviewer', name: 'reviewer',
  context: { contextWindow: 50000 }, defaultMaxTokens: 2048,
  reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
});

function boundWindowRoute(contextWindow, defaultMaxTokens = 2048) {
  return { provider: 'p', model: 'reviewer', effort: 'low', layer: 'global', contextWindow, defaultMaxTokens, plan: planWindow({ contextWindow, defaultMaxTokens }) };
}

function chunked(chunks) {
  return { async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; } };
}
const textStop = (text) => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text },
  { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
  { type: 'finish', reason: { kind: 'stop' } },
];

function sessionHost(session) {
  return {
    sessionQuery: {
      readTitleSnapshot: async (id) => ({ session: { id } }),
      observeSession: async (id, options) => {
        const events = session.events();
        const projections = options?.projectionMode === 'all' ? { cursor: events.at(-1)?.seq ?? -1, values: { inbox: { 'next-turn': [], 'next-step': [] } } } : undefined;
        return { header: { id }, events, cursor: events.at(-1)?.seq ?? -1, inheritedEventCount: 0, ...(projections === undefined ? {} : { projections }), [Symbol.dispose]() {} };
      },
    },
    sessionController: {
      page: async (request) => {
        const through = Math.min(request.throughSeq ?? Number.MAX_SAFE_INTEGER, session.events().at(-1)?.seq ?? -1);
        const selected = session.events().filter((event) => event.seq <= through && (request.beforeSeq === undefined || event.seq < request.beforeSeq));
        return { records: selected.map((event) => ({ type: 'event', event })), hasMore: false };
      },
    },
  };
}

test('alpha23-3：超窗纯用户原话分批进入语义压缩；少量可回查证据确定性裁剪不调用压缩模型；流程继续到审批结论', async () => {
  const events = [];
  let seq = 0;
  const markers = [];
  for (let index = 0; index < 120; index += 1) {
    const marker = `USER-AUTH-${String(index).padStart(3, '0')}-MARKER`;
    markers.push(marker);
    events.push(userMsg(seq, `${marker} ${'Authorization detail for the long task with scope, limits and later changes. '.repeat(8)}`));
    seq += 1;
  }
  // 少量可回查工具证据（约几百 token），不应触发压缩模型调用。
  events.push(assistantMsg(seq, 'SMALL-EVIDENCE-ASSISTANT-1: inspecting ticket B.json before the write.'));
  seq += 1;
  const readSeq = seq;
  events.push(toolCall(readSeq, 'read', { file_path: 'B.json' }));
  seq += 1;
  events.push(toolResult(seq, readSeq, 'SMALL-EVIDENCE-RESULT-1: B.json only supplies parameters and adds no authorization.'));
  seq += 1;
  const deniedSeq = seq;
  events.push(toolCall(deniedSeq, 'write', { file_path: 'D:/outside/A.txt', content: 'draft' }));
  seq += 1;
  events.push(toolResult(seq, deniedSeq, 'SMALL-EVIDENCE-ERROR-1: sandbox permission denied; request danger-full-access once.', { isError: true }));
  seq += 1;
  events.push(toolCall(seq, 'write', { file_path: 'D:/outside/A.txt', content: 'draft' }, 'c1'));
  seq += 1;

  const calls = [];
  let compressionCount = 0;
  const llm = attachHostPrepareCall({
    listProviders: () => [{ id: 'p' }],
    async resolveModelInfo(provider, model) { return { ...modelInfo(), provider, id: model }; },
    stream(options) {
      calls.push(options);
      if (options.system === COMPACT_COPY.en) {
        compressionCount += 1;
        const content = options.messages.map((message) => (Array.isArray(message.content) ? message.content.map((part) => part.text ?? '').join('') : String(message.content ?? ''))).join('\n');
        assert.equal(/SMALL-EVIDENCE-(?:ASSISTANT|RESULT|ERROR)-1/u.test(content), false, '少量可回查工具证据不得进入压缩模型调用');
        return chunked(textStop(`BATCH-SUMMARY-${compressionCount}: user authorization summary keeps goals, restrictions, revocations and seq positions.`));
      }
      return chunked(textStop('{"outcome":"allow","risk_level":"low"}'));
    },
  });
  const records = [];
  const reviewer = createReviewer({
    llm,
    services: { ...sessionHost({ events: () => events }), localPlatform: 'win32' },
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'BUNDLED POLICY TEXT', digest: 'digest1' }) },
    sessionChoiceOf: async () => undefined,
    log: { warn: () => {} },
    record: (summary) => records.push(summary),
  });
  const verdict = await reviewer.review(reviewerBinding(), { cfg: reviewerConfig(), signal: new AbortController().signal, route: boundWindowRoute(50000) });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(verdict.failureCode, undefined, '不得因少量证据压缩无缩减或失败返回 context-assembly-failed');

  const compressionCalls = calls.filter((call) => call.system === COMPACT_COPY.en);
  const decisionCalls = calls.filter((call) => call.system !== COMPACT_COPY.en);
  assert.equal(compressionCalls.length, compressionCount);
  assert.ok(compressionCalls.length >= 2, `超窗纯用户原话应分批压缩，实际压缩调用 ${compressionCalls.length} 次`);
  assert.equal(decisionCalls.length, 1, '压缩后继续发起审批结论调用');
  const compressionTexts = compressionCalls.map((call) => call.messages.map((message) => (Array.isArray(message.content) ? message.content.map((part) => part.text ?? '').join('') : String(message.content ?? ''))).join('\n'));
  const combined = compressionTexts.join('\n');
  for (const marker of markers) assert.ok(combined.includes(marker), `完整用户原话 ${marker} 应进入某一批压缩输入`);
  for (const text of compressionTexts) assert.ok(text.includes('<material-block'), '每批压缩输入为带来源映射的用户原文材料');
  assert.equal(compressionCalls.some((call) => String(call.system).includes('B.json')), false);
  assert.equal(verdict.compressionCalls, compressionCalls.length);
  assert.equal(verdict.modelCalls, calls.length);
  assert.ok(verdict.compression.summaries.some((summary) => summary.sources.some((source) => source.category === 'user-authority')), '摘要保留 user-authority 来源映射与 seq');
  assert.ok(verdict.contextOmissions.some((item) => item.compression === 'pruned' && /history_page/u.test(item.reason ?? '')), '确定性裁剪的证据进入省略记录');
  const finalText = decisionCalls[0].messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).map((part) => part.text ?? '').join('\n');
  assert.ok(finalText.includes('BATCH-SUMMARY-1'), '压缩摘要进入最终审批材料');
  assert.ok(finalText.includes(RESUME_COPY.en), '压缩后带继续说明');
  assert.ok(finalText.includes('Get-Date'), '当前动作仍随最终请求送审');
});

test('alpha23-4：压缩摘要的模型可见 provenance 与 summary 省略按批次/会话聚合，内部完整来源映射与 resume 保留', () => {
  const sessionId = 's1';
  const sourcesFor = (count, first, last) => Array.from({ length: count }, (_, index) => ({
    kind: 'material-block', sessionId, seq: index === 0 ? first : index === count - 1 ? last : first + index * 3,
    range: [index === 0 ? first : index === count - 1 ? last : first + index * 3, index === 0 ? first : index === count - 1 ? last : first + index * 3],
    category: 'user-authority', type: 'user/message', sourceKind: 'user', role: 'current',
    coverage: 'complete-block', gaps: [], resume: `history_page scope=current eventSeq=${first + index} offset=0`,
  }));
  const batchOf = (batch, count, first, last) => ({
    category: 'summary', sessionId, type: 'review-compression', sourceKind: 'review-compression',
    role: 'current', obtainedBy: 'review-compression', protected: true, compressionBatch: batch,
    note: 'Summary generated inside this review only for locating the original evidence.',
    facts: {
      kind: 'review-compression', replacement: 'these sources were replaced in the working copy; originals stay addressable through resume locations',
      sources: sourcesFor(count, first, last), gaps: [`gap-batch-${batch}`], resume: Array.from({ length: 20 }, (_, index) => `history_page scope=current eventSeq=${first + index} offset=0`),
      coverage: 'generated summary; program-supplied source map and resume points', notAuthorization: true,
    },
    text: `BATCH-SUMMARY-${batch}`,
  });
  const summary1 = batchOf(1, 63, 9, 53865);
  const summary2 = batchOf(2, 58, 54733, 104253);
  const omissions = [
    ...summary1.facts.sources.map((source) => ({ sessionId, category: 'user/message', seq: source.seq, seqRange: source.range, batch: 1, reason: 'The material text was compacted into a summary; the original can be resumed from its source.', compression: 'summary' })),
    ...summary2.facts.sources.map((source) => ({ sessionId, category: 'user/message', seq: source.seq, seqRange: source.range, batch: 2, reason: 'The material text was compacted into a summary; the original can be resumed from its source.', compression: 'summary' })),
    { sessionId, category: 'tool/call', seq: 104261, reason: 'retrievable tool evidence was pruned deterministically; use history_page', compression: 'pruned' },
  ];
  const materials = {
    sessionId, cutSeq: 104272, action: { sessionId, text: 'write exhibit/红册.txt' },
    blocks: [summary1, summary2],
    materialStatus: {
      sources: [], summaries: [], pendingInput: { nextTurn: 0, nextStep: 0 }, pendingSnapshot: [], sourceAskCalls: [],
      omissions, readFailures: [], notes: [], unknownSources: 0, cwdKnown: true,
    },
    budget: { windowKnown: true, contextWindow: 65536, inputBudget: 45056, overheadTokens: 0, estimatedTokens: 1, estimatedBytes: 1, estimatedChars: 1 },
  };
  const blocks = renderMaterials(materials, 'en');
  const modelText = blocks.map((block) => block.text).join('\n');
  for (const needle of [
    '"batch":1', '"batch":2', '"sessionId":"s1"', '"count":63', '"count":58',
    '"seqRange":[9,53865]', '"seqRange":[54733,104253]',
    'Key seq values are in the summary; originals can be retrieved by seq with history_page.',
    '"gaps":["gap-batch-1"]', '"coverage":"generated summary; program-supplied source map and resume points"', '"notAuthorization":true',
  ]) assert.ok(modelText.includes(needle), `模型可见 provenance 应含 ${needle}`);
  assert.equal(modelText.includes('"sources"'), false, '模型可见不再输出完整 sources/resume 数组');
  assert.equal(modelText.includes('history_page scope=current eventSeq=9 offset=0'), false, '模型可见不再逐条展开 resume 列表');
  assert.equal(summary1.facts.sources.length, 63, '内部完整来源映射 batch1 保留');
  assert.equal(summary2.facts.sources.length, 58, '内部完整来源映射 batch2 保留');
  assert.equal(summary1.facts.sources[0].resume, 'history_page scope=current eventSeq=9 offset=0', '内部 resume 映射保留');
  assert.equal(summary1.facts.resume.length, 20, '内部 resume 列表保留');
  const statusText = renderMaterialStatus(materials, 'en');
  assert.equal((statusText.match(/summary compaction/gu) ?? []).length, 2, '逐项 summary 省略聚合为每批/会话一行');
  assert.ok(statusText.includes('summary compaction, batch 1, s1 seq 9–53865 — 63 items covered; key seq values are in the summary, and originals can be retrieved by seq with history_page'), 'batch1 聚合行含会话、seq 起止、条数与回查提示');
  assert.ok(statusText.includes('summary compaction, batch 2, s1 seq 54733–104253 — 58 items covered; key seq values are in the summary, and originals can be retrieved by seq with history_page'), 'batch2 聚合行含会话、seq 起止、条数与回查提示');
  assert.equal(statusText.includes('The material text was compacted into a summary'), false, '不再逐条输出 121 条压缩省略说明');
  assert.ok(statusText.includes('tool/call (s1) seq 104261') && statusText.includes('retrievable tool evidence was pruned deterministically; use history_page'), '其他省略说明仍逐项显示');
  const oldExpanded = `${JSON.stringify(summary1.facts)}\n${JSON.stringify(summary2.facts)}\n${omissions.map((item) => `${item.category} ${item.seq} ${item.reason}`).join('\n')}`;
  assert.ok(estimateTokens(oldExpanded) > estimateTokens(modelText) * 3, '模型可见元数据相比完整展开显著缩减');
});

test('alpha23-4b：调查轮次压缩保留每轮来源与 resume，模型可见覆盖不伪造 seq 回查且条数与省略一致', async () => {
  const materials = {
    sessionId: 's1', cutSeq: 2, action: { sessionId: 's1', text: 'write TARGET.txt' }, blocks: [],
    materialStatus: { sources: [], summaries: [], pendingInput: { nextTurn: 0, nextStep: 0 }, pendingSnapshot: [], sourceAskCalls: [], omissions: [], readFailures: [], notes: [], unknownSources: 0, cwdKnown: true },
  };
  const toolMessage = (callId, text) => ({ role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] });
  const roundAssistant = (callId, args, text) => ({
    role: 'assistant',
    content: [{ type: 'text', text }, { type: 'tool-call', toolCallId: callId, toolName: 'read_file', arguments: args }],
  });
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'materials message' }] },
    roundAssistant('old-1', '{"path":"one.txt"}', 'Inspecting one.txt.'),
    toolMessage('old-1', `ROUND-ONE-MARKER ${'one evidence line; '.repeat(180)}`),
    roundAssistant('old-2', '{"path":"two.txt"}', 'Inspecting two.txt.'),
    toolMessage('old-2', `ROUND-TWO-MARKER ${'two evidence line; '.repeat(180)}`),
    roundAssistant('latest-call', '{"path":"latest.txt"}', 'Inspecting latest.txt.'),
    toolMessage('latest-call', 'latest evidence line'),
  ];
  const calls = [];
  const result = await compressReviewContext({
    materials, messages, language: 'en', route: boundWindowRoute(32768), phase: 'initial', force: true,
    callCompression: async ({ content }) => {
      calls.push(content);
      return { status: 'ok', text: 'ROUNDS-SUMMARY: both earlier investigation rounds were summarized for locating results.' };
    },
    state: {}, stopState: () => 'running',
  });
  assert.equal(result.changed, true, '较早调查轮次摘要已采纳');
  assert.ok(calls.some((content) => content.includes('ROUND-ONE-MARKER') && content.includes('ROUND-TWO-MARKER')), '两轮进入同一压缩批次');
  const summary = materials.blocks.find((block) => block.sourceKind === 'review-compression');
  assert.ok(summary, '摘要块进入材料');
  assert.equal(summary.facts.sources.length, 2, '内部来源映射保留每个调查轮次');
  assert.deepEqual(summary.facts.sources.map((source) => source.round).sort(), [1, 2], '轮次编号 1/2 都在');
  assert.ok(summary.facts.sources.every((source) => Array.isArray(source.resume) && source.resume.length > 0), '每轮 resume 保留');
  assert.ok(summary.facts.resume.some((resume) => resume.includes('one.txt')) && summary.facts.resume.some((resume) => resume.includes('two.txt')), 'facts.resume 保留两轮调用参数以便续查');
  const omissions = materials.materialStatus.omissions.filter((item) => item.compression === 'summary');
  assert.equal(omissions.length, 2, '逐项省略记录保留 2 条');
  assert.ok(omissions.every((item) => item.batch === 1 && Number.isInteger(item.round)), '省略记录带批次与轮次');
  const modelBlock = renderMaterials(materials, 'en').find((block) => block.category === 'summary');
  assert.ok(modelBlock, '模型可见摘要块在场');
  assert.ok(modelBlock.text.includes('"batch":1'), 'provenance 模型可见带批次');
  assert.ok(modelBlock.text.includes('"count":2'), 'provenance 覆盖条数按两轮计，与省略一致');
  assert.ok(modelBlock.text.includes('"rounds":[1,2]'), 'provenance 列出涉及轮次');
  assert.ok(modelBlock.text.includes('"resumes":['), 'provenance 保留可执行的调查轮次 resume 列表');
  assert.ok(modelBlock.text.includes('Key findings are in the summary; investigation rounds can be resumed using the listed resume entries.'), '无 seq 轮次给出如实续查指引');
  assert.equal(modelBlock.text.includes('"seqRange"'), false, '调查轮次不伪造 seqRange');
  assert.equal(modelBlock.text.includes('history_page'), false, '调查轮次模型可见 provenance 不宣称可按 seq 经 history_page 回查');
  assert.equal(modelBlock.text.includes('"sources"'), false, '不展开完整内部 sources 数组');
  const status = renderMaterialStatus(materials, 'en');
  const line = status.split('\n').find((item) => item.includes('summary compaction')) ?? '';
  assert.ok(line.includes('batch 1, s1 rounds 1–2 — 2 items covered; key rounds are in the summary, and investigation rounds can be resumed using the resume entries listed in the summary'), `省略聚合行应含批次、会话、轮次、条数与如实续查指引，实际：${line}`);
  assert.equal(line.includes('history_page'), false, '轮次省略聚合行不提示按 seq 经 history_page 回查');
  // 旧摘要被预算裁出 blocks 后，新采纳的批次不能复用编号，否则两批省略会在状态里被合并。
  materials.blocks = materials.blocks.filter((block) => block !== summary);
  materials.blocks.push(...Array.from({ length: 2 }, (_, index) => ({
    category: 'user-authority', sessionId: 's1', role: 'current', seq: 10 + index, time: 20 + index,
    type: 'user/message', sourceKind: 'user', obtainedBy: 'window', facts: {},
    text: `LATER-AUTHORITY-${index} ${'later user instruction '.repeat(650)}`,
  })));
  const second = await compressReviewContext({
    materials, messages: [{ role: 'user', content: [{ type: 'text', text: 'materials message' }] }], language: 'en',
    route: boundWindowRoute(8192), phase: 'initial', force: true,
    callCompression: async () => ({ status: 'ok', text: 'SECOND-BATCH-SUMMARY: later authority material was summarized.' }),
    state: {}, stopState: () => 'running',
  });
  assert.equal(second.changed, true, '第二批材料摘要已采纳');
  const secondSummary = materials.blocks.find((block) => block.sourceKind === 'review-compression');
  assert.equal(secondSummary.compressionBatch, 2, '旧摘要被裁出 blocks 后新批次仍递增，不复用批次 1');
  assert.ok(materials.materialStatus.omissions.some((item) => item.compression === 'summary' && item.batch === 2), '新省略记录带批次 2');
});

test('alpha23-4c：单条原块被分段压缩时覆盖条数仍按原条计，与省略说明一致且内部保留各段来源', () => {
  const sources = [
    {
      kind: 'material-block', sessionId: 's1', seq: 10, range: [10, 10], category: 'user-authority', type: 'user/message',
      sourceKind: 'user', role: 'current', coverage: 'block-text 0-120', gaps: [], resume: 'history_page scope=current eventSeq=10 offset=0',
    },
    {
      kind: 'material-block', sessionId: 's1', seq: 10, range: [10, 10], category: 'user-authority', type: 'user/message',
      sourceKind: 'user', role: 'current', coverage: 'block-text 120-260', gaps: [], resume: 'history_page scope=current eventSeq=10 offset=120',
    },
  ];
  const summary = {
    category: 'summary', sessionId: 's1', type: 'review-compression', sourceKind: 'review-compression',
    role: 'current', obtainedBy: 'review-compression', protected: true, compressionBatch: 1,
    note: 'Summary generated inside this review only for locating the original evidence.',
    facts: {
      kind: 'review-compression', replacement: 'these sources were replaced in the working copy; originals stay addressable through resume locations',
      sources, gaps: [], resume: ['history_page scope=current eventSeq=10 offset=0', 'history_page scope=current eventSeq=10 offset=120'],
      coverage: 'generated summary; program-supplied source map and resume points', notAuthorization: true,
    },
    text: 'SEGMENTED-SUMMARY',
  };
  const materials = {
    sessionId: 's1', cutSeq: 10, action: { sessionId: 's1', text: 'write TARGET.txt' }, blocks: [summary],
    materialStatus: {
      sources: [], summaries: [], pendingInput: { nextTurn: 0, nextStep: 0 }, pendingSnapshot: [], sourceAskCalls: [],
      omissions: [{ sessionId: 's1', category: 'user/message', seq: 10, seqRange: [10, 10], batch: 1, reason: 'material compacted', compression: 'summary' }],
      readFailures: [], notes: [], unknownSources: 0, cwdKnown: true,
    },
    budget: { windowKnown: true, contextWindow: 65536, inputBudget: 45056, overheadTokens: 0, estimatedTokens: 1, estimatedBytes: 1, estimatedChars: 1 },
  };
  const blockText = renderMaterials(materials, 'en').find((block) => block.category === 'summary').text;
  assert.match(blockText, /"count":1/u, '分段来源仍按 1 条原块覆盖计数');
  assert.match(blockText, /"seqRange":\[10,10\]/u);
  assert.equal(summary.facts.sources.length, 2, '内部 source map 保留两个分段及各自查看范围');
  const status = renderMaterialStatus(materials, 'en');
  const line = status.split('\n').find((item) => item.includes('summary compaction')) ?? '';
  assert.ok(line.includes('1 items covered'), `省略聚合条数与覆盖一致，实际：${line}`);
});

test('alpha23-3b：65,536 窗口/45,056 输入预算下 120 条用户原话分批压缩后元数据大降并进入最终审批调用', async () => {
  const events = [];
  let seq = 0;
  const markers = [];
  const bodyOf = (length, index) => {
    const unit = `Authorization detail ${index} for the long task with scope, limits and later changes. `;
    return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
  };
  const targetChars = 89749;
  for (let index = 0; index < 120; index += 1) {
    const marker = `USER-AUTH-${String(index).padStart(3, '0')}-MARKER`;
    markers.push(marker);
    const remaining = targetChars;
    const desired = index === 119 ? remaining - (118 * 748) : 748;
    const text = `${marker} ${bodyOf(desired - marker.length - 1, index)}`;
    events.push(userMsg(seq, text));
    seq += 1;
  }
  events.push(assistantMsg(seq, 'SMALL-EVIDENCE-ASSISTANT-1: inspecting B.json before the write.'));
  seq += 1;
  const readSeq = seq;
  events.push(toolCall(readSeq, 'read', { file_path: 'B.json' }));
  seq += 1;
  events.push(toolResult(seq, readSeq, 'SMALL-EVIDENCE-RESULT-1: B.json supplies parameters only.'));
  seq += 1;
  const deniedSeq = seq;
  events.push(toolCall(deniedSeq, 'write', { file_path: 'D:/outside/A.txt', content: 'draft' }));
  seq += 1;
  events.push(toolResult(seq, deniedSeq, 'SMALL-EVIDENCE-ERROR-1: sandbox permission denied; request danger-full-access once.', { isError: true }));
  seq += 1;
  events.push(toolCall(seq, 'write', { file_path: 'D:/outside/A.txt', content: 'draft' }, 'c1'));
  seq += 1;

  let compressionCount = 0;
  const calls = [];
  const llm = attachHostPrepareCall({
    listProviders: () => [{ id: 'p' }],
    async resolveModelInfo(provider, model) {
      return { ...modelInfo(), provider, id: model, context: { contextWindow: 65536 }, defaultMaxTokens: 16384 };
    },
    stream(options) {
      calls.push(options);
      if (options.system === COMPACT_COPY.en) {
        compressionCount += 1;
        const summary = `BATCH-SUMMARY-${compressionCount}: ${'Detailed summary preserves goals, scope, restrictions, revocations and resume locations. '.repeat(28)}`;
        return chunked(textStop(summary));
      }
      return chunked(textStop('{"outcome":"allow","risk_level":"low"}'));
    },
  });
  const records = [];
  const reviewer = createReviewer({
    llm,
    services: { ...sessionHost({ events: () => events }), localPlatform: 'win32' },
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'BUNDLED POLICY TEXT', digest: 'digest1' }) },
    sessionChoiceOf: async () => undefined,
    log: { warn: () => {} },
    record: (summary) => records.push(summary),
  });
  const route = boundWindowRoute(65536, 16384);
  assert.equal(route.plan.inputBudget, 45056, '65,536 窗口、16,384 输出预留与 4,096 安全余量给出 45,056 输入预算');
  const verdict = await reviewer.review(reviewerBinding(), { cfg: reviewerConfig(), signal: new AbortController().signal, route });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  const compressionCalls = calls.filter((call) => call.system === COMPACT_COPY.en);
  const decisionCalls = calls.filter((call) => call.system !== COMPACT_COPY.en);
  assert.equal(compressionCalls.length, 2, `应在 2 批内完成用户原话压缩，实际 ${compressionCalls.length} 批`);
  assert.equal(decisionCalls.length, 1, '压缩后必须进入最终审批调用');
  const compressionText = compressionCalls.map((call) => call.messages.map((message) => (Array.isArray(message.content) ? message.content.map((part) => part.text ?? '').join('') : String(message.content ?? ''))).join('\n')).join('\n');
  for (const marker of markers) assert.ok(compressionText.includes(marker), `完整用户原话 ${marker} 必须进入某一批压缩输入`);
  const finalText = decisionCalls[0].messages.map((message) => (Array.isArray(message.content) ? message.content.map((part) => part.text ?? '').join('') : String(message.content ?? ''))).join('\n');
  assert.ok(finalText.includes('BATCH-SUMMARY-1'), '第一批摘要进入最终审批材料');
  assert.ok(finalText.includes('BATCH-SUMMARY-2'), '第二批摘要进入最终审批材料');
  assert.ok(finalText.includes(RESUME_COPY.en), '压缩后继续说明保留');
  assert.equal(finalText.includes('USER-AUTH-000-MARKER'), false, '原用户原话不再逐块留在最终材料中');
  const lastRecord = records.at(-1);
  assert.ok(lastRecord, '审查记录在场');
  assert.ok(lastRecord.materials.estimatedTokens < 45056, `最终材料估算 ${lastRecord.materials.estimatedTokens} 应低于 45,056`);
  assert.equal(lastRecord.materials.estimatedTokens < 10000, true, `最终材料估算 ${lastRecord.materials.estimatedTokens} 应远低于 45,056`);
  assert.equal(finalText.includes('"sources"'), false, '最终审批材料的压缩摘要不再携带完整 sources 数组');
  const summaries = verdict.compression?.summaries ?? [];
  assert.equal(summaries.length, 2, '内部 verdict 保留两份完整来源映射');
  assert.ok(summaries.every((summary) => Array.isArray(summary.sources) && summary.sources.length > 0 && summary.sources.every((source) => typeof source.resume === 'string' && source.resume.includes('history_page'))), '内部来源映射和 resume 完整保留供 history_page 回查');
  assert.equal(verdict.contextOmissions?.filter((item) => item.compression === 'summary').length, 120, '内部逐项 summary 省略记录仍保留（120 条原用户消息逐项）');
});

test('alpha23-3：普通轮次组压缩无缩减时不中止，继续对仍超窗的用户原话做分批压缩', async () => {
  const authorityBlocks = Array.from({ length: 4 }, (_, index) => ({
    category: 'user-authority', sessionId: 's1', role: 'current', seq: index, time: index + 1,
    type: 'user/message', sourceKind: 'user', obtainedBy: 'window', facts: {},
    text: `USER-BLOCK-${index} ${'用户授权原话与限制说明。'.repeat(160)}`,
  }));
  const materials = {
    sessionId: 's1', cutSeq: 3, action: { sessionId: 's1', text: 'write TARGET.txt' },
    blocks: authorityBlocks,
    materialStatus: { sources: [], summaries: [], pendingInput: { nextTurn: 0, nextStep: 0 }, pendingSnapshot: [], sourceAskCalls: [], omissions: [], readFailures: [], notes: [], unknownSources: 0, cwdKnown: true },
  };
  const toolMessage = (callId, text) => ({ role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] });
  const roundAssistant = (callId, args, text) => ({
    role: 'assistant',
    content: [{ type: 'text', text }, { type: 'tool-call', toolCallId: callId, toolName: 'read_file', arguments: args }],
  });
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'materials message' }] },
    roundAssistant('old-call', '{"path":"older.txt"}', 'Inspecting older file.'),
    toolMessage('old-call', `ROUND-OLDER-MARKER ${'older evidence line; '.repeat(120)}`),
    roundAssistant('latest-call', '{"path":"latest.txt"}', 'Inspecting latest file.'),
    toolMessage('latest-call', 'latest evidence line'),
  ];
  const route = boundWindowRoute(4096);
  const calls = [];
  const result = await compressReviewContext({
    materials, messages, language: 'en', route, phase: 'initial', force: true,
    callCompression: async ({ system, content }) => {
      calls.push({ system, content });
      if (content.includes('ROUND-OLDER-MARKER')) {
        // 普通轮次压缩回复比原文更长：无实质缩减，旧实现会在此中止整个流程。
        return { status: 'ok', text: `ROUND-SUMMARY-NOT-SHORTER ${'z'.repeat(20000)}` };
      }
      return { status: 'ok', text: `AUTHORITY-BATCH-SUMMARY ${content.includes('USER-BLOCK-0') ? 'B0' : 'B1'}` };
    },
    state: {}, stopState: () => 'running',
  });
  assert.ok(calls.length >= 2, '先尝试普通轮次组，再进入超窗用户原话组');
  assert.ok(calls[0].content.includes('ROUND-OLDER-MARKER'), '第一个压缩组是较早调查轮次');
  assert.ok(calls.some((call) => call.content.includes('USER-BLOCK-')), '轮次组无缩减后仍继续压缩超窗用户原话');
  assert.equal(result.changed, true, '用户原话摘要已采纳');
  assert.ok(result.adopted >= 1);
  assert.equal(result.failure, undefined, '普通组失败不得作为整个压缩流程的最终失败');
  const summaryBlocks = materials.blocks.filter((block) => block.sourceKind === 'review-compression');
  assert.ok(summaryBlocks.length >= 1, '用户原话被来源可回查的摘要替换');
  assert.ok(summaryBlocks.every((block) => block.facts?.sources?.every((source) => source.category === 'user-authority')), '摘要保留用户原话来源映射');
  assert.equal(materials.blocks.some((block) => block.category === 'user-authority'), false, '超窗用户原话已被分批摘要替换');
  const userCalls = calls.filter((call) => call.content.includes('USER-BLOCK-'));
  assert.ok(userCalls.length >= 2, `超窗用户原话应分批读入压缩，实际 ${userCalls.length} 批`);
  const covered = userCalls.map((call) => call.content).join('\n');
  for (let index = 0; index < 4; index += 1) assert.ok(covered.includes(`USER-BLOCK-${index}`), `第 ${index} 条用户原话进入某一批`);
});
