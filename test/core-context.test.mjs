// test/core-context.test.mjs — 上下文装配（design §3）：来源分级、固定切点、窗口与翻页、祖先材料、压缩摘要、增量缓存、预算与省略、按需历史工具、变化复核。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyEvent, textOf, isRelevantChange, extractAnchors, isHumanMessage, hashText } from '../lib/core/sources.js';
import { createSessionReader, normalizeEvent, sliceMessages, GAP_SCAN_LIMITS, gapHitKeeper, uncoveredWithin } from '../lib/core/session-read.js';
import { createExtractCache, planUpdate, identityOfHeader } from '../lib/core/extract-cache.js';
import { assembleContext, planWindow, estimateTokens, renderMaterials, renderMaterialStatus, detectChanges, actionBlockOf, resolveChain, CHANGE_TEXT_MAX_CHARS } from '../lib/core/context-assembly.js';
import { createHistoryTools, HISTORY_TEXT_MAX_CHARS } from '../lib/core/history-tools.js';
import { classifySession, resolveRootSession, forkBoundaryOf } from '../lib/core/session-kind.js';
import { decideTakeover } from '../lib/core/takeover.js';
import { normalizeConfig } from '../lib/config.js';

// ── 合成事件 ─────────────────────────────────────────────────────────────

let clock = 1_000;
const nextTime = () => (clock += 1000);
const userMsg = (seq, text, extra = {}) => ({ type: 'user/message', seq, time: nextTime(), data: { message: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'r1', ...extra.source } } }, surfaceOp: 'append', ...(extra.surfaceOp ? { surfaceOp: extra.surfaceOp } : {}) });
const devMsg = (seq, text) => ({ type: 'developer/message', seq, time: nextTime(), data: { message: { id: `d${seq}`, role: 'developer', content: [{ type: 'text', text }], source: { kind: 'user' } } }, surfaceOp: 'append' });
const instructions = (seq, text) => ({ type: 'user/message', seq, time: nextTime(), data: { message: { id: `i${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'agent-instructions', form: 'instructions' } } }, surfaceOp: 'append' });
const reply = (seq, text) => ({ type: 'user/message', seq, time: nextTime(), data: { message: { id: `q${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user-question-reply', callId: 'c1', outcome: 'answered' } } }, surfaceOp: 'append' });
const checkpoint = (seq, text, start = 0, end = seq - 2) => ({ type: 'user/message', seq, time: nextTime(), data: { message: { id: `s${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'compact-checkpoint' } } }, surfaceOp: { op: 'replace', startSeq: start, endSeq: end } });
const summary = (seq, text, start = 0, end = seq - 2) => ({ type: 'compaction/summary', seq, time: nextTime(), data: { compactionId: `cp${seq}`, summary: [{ type: 'text', text }], shadowedRange: { start, end }, shadowedSeqs: Array.from({ length: end - start + 1 }, (_, index) => start + index), shadowedTokenCount: 10, provider: 'p', model: 'm', llmStreamCall: true, rawOutput: [{ type: 'text', text }] } });
const assistant = (seq, text) => ({ type: 'assistant/message', seq, time: nextTime(), data: { message: { id: `a${seq}`, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [], usage: { inputTokens: 1, outputTokens: 1 } }, surfaceOp: 'append' });
const toolCall = (seq, name, args, step = 1) => ({ type: 'tool/call', seq, time: nextTime(), data: { turn: 1, step, callId: `c${seq}`, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });
const toolResult = (seq, callSeq, text, isError = false) => ({ type: 'tool/result', seq, time: nextTime(), data: { turn: 1, step: 1, message: { id: `t${seq}`, role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', callId: `c${callSeq}` }, toolCallId: `c${callSeq}`, isError } }, surfaceOp: 'append' });
const askCall = (seq, questions, callId = `c${seq}`) => ({ type: 'tool/call', seq, time: nextTime(), data: { turn: 1, step: 1, callId, name: 'ask_user_question', arguments: JSON.stringify({ questions }) } });
const askResult = (seq, callSeq, payload, extra = {}) => ({ type: 'tool/result', seq, time: nextTime(), data: { turn: 1, step: 1, ...(extra.error === undefined ? {} : { error: extra.error }), message: { id: `t${seq}`, role: 'tool', content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }], source: { kind: 'tool', callId: extra.callId ?? `c${callSeq}` }, toolCallId: extra.callId ?? `c${callSeq}`, isError: extra.isError === true } }, surfaceOp: 'append' });
const ptcStart = (seq, subCallId, name, args) => ({ type: 'tool/ptc-dispatch-start', seq, time: nextTime(), data: { rootCallId: 'r1', parentCallId: 'p1', subCallId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });
const ptcDispatch = (seq, subCallId, name, args, content, extra = {}) => ({ type: 'tool/ptc-dispatch', seq, time: nextTime(), data: { rootCallId: 'r1', parentCallId: 'p1', subCallId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args), isError: extra.isError === true, content, ...(extra.error === undefined ? {} : { error: extra.error }) } });
const agentMessage = (seq, text, senderSessionId) => ({ type: 'user/message', seq, time: nextTime(), data: { message: { id: `g${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'agent-message', senderSessionId, form: 'relay' } } }, surfaceOp: 'append' });
const turnStart = (seq) => ({ type: 'turn/start', seq, time: nextTime(), data: { turn: 1 } });
const descriptor = (seq, data) => ({ type: 'subagent/descriptor', seq, time: nextTime(), data });

/** 建立假的宿主读取环境：sessionQuery.observeSession 与（可选）sessionController.page。 */
function fakeHost(sessions, { withController = true, pageFails = false, observeFails = [], projections: withProjections = true } = {}) {
  const log = { observe: 0, page: 0, disposed: 0 };
  const sessionQuery = {
    observeSession: async (id, options) => {
      log.observe += 1;
      if (observeFails.includes(id)) throw new Error(`session ${id} unreadable`);
      const session = sessions[id];
      if (session === undefined) throw Object.assign(new Error('session not found'), { code: 'SESSION_QUERY_NOT_FOUND' });
      const events = typeof session.events === 'function' ? session.events() : session.events;
      const projections = options?.projectionMode === 'all' && withProjections !== false
        ? {
            cursor: events.at(-1)?.seq ?? -1,
            values: {
              inbox: session.inbox ?? { 'next-turn': [], 'next-step': [] },
              ...(session.userQuestions === undefined ? {} : { userQuestions: session.userQuestions }),
            },
          }
        : undefined;
      return { source: 'live', header: session.header ?? { id }, events, cursor: events.at(-1)?.seq ?? -1, inheritedEventCount: session.inheritedEventCount ?? 0, ...(projections === undefined ? {} : { projections }), [Symbol.dispose]: () => { log.disposed += 1; } };
    },
    readTitleSnapshot: async (id, signal) => {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      const session = sessions[id];
      if (session === undefined) throw Object.assign(new Error('session not found'), { code: 'SESSION_QUERY_NOT_FOUND' });
      return { session: session.header ?? { id } };
    },
  };
  const sessionController = withController
    ? {
        page: async (request, signal) => {
          log.page += 1;
          if (pageFails) throw new Error('page unavailable');
          if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          // 子代理会话必须用 durable parent/child 地址；普通会话用 kind:'session'。
          const targetId = request.address.kind === 'session' ? request.address.sessionId : request.address.childSessionId;
          const session = sessions[targetId];
          const events = (typeof session.events === 'function' ? session.events() : session.events).filter((event) => event.seq <= request.throughSeq && (request.beforeSeq === undefined || event.seq < request.beforeSeq));
          const max = request.maxMessages ?? 24;
          let messages = 0;
          let turns = 0;
          let start = events.length;
          for (let index = events.length - 1; index >= 0; index -= 1) {
            const event = events[index];
            if (['user/message', 'developer/message', 'assistant/message', 'tool/result'].includes(event.type)) messages += 1;
            if (event.type === 'turn/start') turns += 1;
            start = index;
            if (messages >= max || (request.turnWindow && messages >= request.turnWindow.minMessages && turns >= request.turnWindow.minTurns)) break;
          }
          const selected = events.slice(start);
          return { records: selected.map((event) => ({ type: 'event', event: { type: event.type, seq: event.seq, time: event.time, data: event.data } })), hasMore: start > 0 };
        },
      }
    : undefined;
  return { sessionQuery, sessionController, log };
}

const bindingOf = (sessionId, extra = {}) => ({
  sessionId,
  callId: 'c9',
  toolName: 'pwsh',
  sessionInfo: { kind: 'main', parentSession: undefined },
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

/** 装配一个委派链：root 为根、current 为子代理；两处可各带压缩摘要。 */
async function assembleSummarySessions({ currentEvents, rootEvents }) {
  const host = fakeHost({
    root: { header: { id: 'root' }, events: rootEvents },
    current: { header: { id: 'current', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: currentEvents },
  });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  return assembleContext({
    binding: bindingOf('current', { sessionInfo: { kind: 'subagent', parentSession: 'root', delegationDepth: 1 } }),
    cfg: {},
    reader,
    agent: { inbox: { nextTurn: [], nextStep: [] } },
    windowOptions: { maxMessages: 24 },
  });
}

// ── 来源分级 ─────────────────────────────────────────────────────────────

test('来源分级：人类/developer/指令/答复为授权材料；派单为任务材料；助手与工具为执行证据；压缩检查点为摘要；未知来源按证据并标注', () => {
  assert.equal(classifyEvent(userMsg(1, 'hi')).category, 'user-authority');
  assert.equal(classifyEvent(userMsg(1, 'hi', { source: { rpcId: undefined } })).category, 'user-authority', '缺 rpcId 的 user 消息仍是用户来源');
  assert.equal(isHumanMessage(userMsg(1, 'hi')), true);
  assert.equal(isHumanMessage(instructions(1, 'AGENTS')), false);
  assert.equal(classifyEvent(devMsg(2, 'dev')).category, 'user-authority');
  assert.equal(classifyEvent(instructions(3, 'AGENTS.md')).category, 'user-authority');
  assert.equal(classifyEvent(reply(4, 'yes')).category, 'user-authority');
  assert.equal(classifyEvent(agentMessage(5, 'do this', 'root')).category, 'task-context');
  assert.equal(classifyEvent(assistant(6, 'plan')).category, 'tool-evidence');
  assert.equal(classifyEvent(toolCall(7, 'pwsh', { command: 'ls' })).category, 'tool-evidence');
  assert.equal(classifyEvent(toolResult(8, 7, 'out')).category, 'tool-evidence');
  assert.equal(classifyEvent(checkpoint(9, 'summary text')).category, 'summary');
  assert.equal(classifyEvent(summary(8, 'summary text')).category, 'summary');
  assert.equal(classifyEvent({ type: 'user/message', seq: 1, data: { message: { source: { kind: 'mystery-plugin' } } } }).category, 'tool-evidence');
  assert.equal(classifyEvent({ type: 'user/message', seq: 1, data: { message: { source: { kind: 'mystery-plugin' } } } }).unknown, true);
  assert.equal(classifyEvent({ type: 'system/message', seq: 1, data: {} }).category, 'skip', '系统消息不进入材料');
  assert.equal(classifyEvent(turnStart(1)).category, 'skip');
  assert.equal(isRelevantChange(userMsg(1, 'new')), true);
  assert.equal(isRelevantChange(assistant(2, 'x')), false);
  assert.equal(isRelevantChange(toolResult(3, 1, 'x')), false);
  assert.equal(isRelevantChange(agentMessage(4, 'x', 'root')), true);
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'tool-call', name: 'pwsh', arguments: '{"command":"ls"}' }, { type: 'image' }]), 'a\n[tool-call pwsh {"command":"ls"}]\n[image]');
});

test('锚点提取：最早委托、最近用户消息、指令、答复、最新摘要、派单、证据计数', () => {
  const events = [userMsg(1, 'first'), assistant(2, 'a'), userMsg(3, 'second'), instructions(4, 'AGENTS'), reply(5, 'yes'), summary(6, 'S'), checkpoint(7, 'S text'), agentMessage(8, 'dispatch', 'root'), toolCall(9, 'x', {}), toolResult(10, 9, 'r')].map((event) => ({ ...event, ...classifyEvent(event) }));
  const anchors = extractAnchors(events, 'current');
  assert.equal(anchors.earliestUserDelegation.text, 'first');
  assert.deepEqual(anchors.latestUserMessages.map((item) => item.text), ['first', 'second']);
  assert.equal(anchors.instructions.length, 1);
  assert.equal(anchors.questionReplies.length, 1);
  assert.equal(anchors.latestSummary.text, 'S');
  assert.equal(anchors.latestSummary.shadowedSeqs, 5, '记录被替代的节点数');
  assert.equal(anchors.dispatches.length, 1);
  assert.equal(anchors.counts.userAuthority, 4, '两条用户消息、指令与答复');
  assert.equal(anchors.counts.toolEvidence, 3, '助手消息、工具调用与结果');
  assert.equal(anchors.counts.taskContext, 1);
  assert.equal(anchors.counts.summary, 1);
});

// ── 会话读取适配 ─────────────────────────────────────────────────────────

test('读取适配：page 返回 SessionHistoryRecord 包装（取 record.event）；翻页到锚点目标；缺 sessionController 时按观察切片', async () => {
  const events = [userMsg(0, 'delegation'), turnStart(1), assistant(2, 'a'), toolCall(3, 'pwsh', { command: 'ls' }), toolResult(4, 3, 'out'), assistant(5, 'b'), userMsg(6, 'recent'), assistant(7, 'c'), toolResult(8, 3, 'out2')];
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const observed = await reader.observe('s1');
  assert.equal(observed.ok, true);
  assert.equal(observed.cursor, 8);
  assert.equal(host.log.observe, 1);
  await reader.observe('s1');
  assert.equal(host.log.observe, 1, '同一会话只观察一次');
  const window = await reader.window('s1', { cutSeq: 8, maxMessages: 3, turnWindow: { minMessages: 8, minTurns: 2 }, stopWhen: (collected) => collected.some((event) => event.type === 'user/message' && event.data.message.source.kind === 'user' && event.seq === 0) });
  assert.equal(window.via, 'page');
  assert.ok(window.pages >= 2, `pages=${window.pages}`);
  assert.deepEqual(window.events.map((event) => event.seq), [0, 1, 2, 3, 4, 5, 6, 7, 8], '翻页直到锚点目标，去重并按 seq 升序');
  assert.equal(window.hasMore, false);
  const noController = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: undefined });
  const stopAtDelegation = (collected) => collected.some((event) => event.type === 'user/message' && event.data.message.source.kind === 'user' && event.seq === 0);
  const sliced = await noController.window('s1', { cutSeq: 8, maxMessages: 3, turnWindow: { minMessages: 8, minTurns: 2 }, stopWhen: stopAtDelegation });
  assert.equal(sliced.via, 'observation');
  assert.deepEqual(sliced.events.map((event) => event.seq), [0, 1, 2, 3, 4, 5, 6, 7, 8], '观察切片同样按锚点目标向前扩展');
  const tailOnly = await noController.window('s1', { cutSeq: 8, maxMessages: 3, turnWindow: { minMessages: 8, minTurns: 2 } });
  assert.deepEqual(tailOnly.events.map((event) => event.seq), [6, 7, 8], '没有锚点目标时只取尾部窗口');
  assert.equal(tailOnly.hasMore, true);
  const failing = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: { page: async () => { throw new Error('boom'); } } });
  const fallback = await failing.window('s1', { cutSeq: 8, maxMessages: 2, turnWindow: { minMessages: 8, minTurns: 2 } });
  assert.equal(fallback.via, 'observation');
  assert.equal(fallback.ok, true, '分页失败不抹去已取得材料，退回观察切片');
  assert.deepEqual(fallback.events.map((event) => event.seq), [7, 8]);
  assert.equal(failing.failures.length, 1);
  const missing = createSessionReader({ sessionQuery: { observeSession: async () => { throw new Error('nope'); } } });
  assert.equal((await missing.observe('zz')).ok, false);
  assert.equal((await missing.window('zz', { cutSeq: 1 })).ok, false);
  const controller = new AbortController();
  controller.abort();
  const cancelled = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController, signal: controller.signal });
  const abortedWindow = await cancelled.window('s1', { cutSeq: 8 });
  assert.equal(abortedWindow.cancelled, true);
  reader.release();
  assert.ok(host.log.disposed >= 1);
  assert.equal(normalizeEvent({ type: 'event', event: { type: 'x', seq: 1, time: 2, data: {} } }).type, 'x');
  assert.equal(normalizeEvent({ foo: 1 }), undefined);
  assert.deepEqual(sliceMessages(events, 2).events.map((event) => event.seq), [7, 8]);
  assert.equal(sliceMessages(events, 2).hasMore, true);
});

// ── 提取缓存 ─────────────────────────────────────────────────────────────

test('提取缓存：最近使用有界淘汰（16 会话/4 MiB）；header 身份变化或 seq 缺口时重建，否则增量', () => {
  const cache = createExtractCache({ maxSessions: 3, maxBytes: 1024 * 1024 });
  for (const id of ['a', 'b', 'c']) cache.set(id, { identity: identityOfHeader({ id }), lastAssembledSeq: 1 });
  cache.get('a');
  cache.set('d', { identity: identityOfHeader({ id: 'd' }), lastAssembledSeq: 1 });
  assert.equal(cache.size, 3);
  assert.equal(cache.get('b'), undefined, '淘汰最久未使用');
  assert.ok(cache.get('a') !== undefined && cache.get('d') !== undefined);
  const tight = createExtractCache({ maxSessions: 16, maxBytes: 600 });
  tight.set('x', { text: 'y'.repeat(200), lastAssembledSeq: 1 });
  tight.set('y', { text: 'y'.repeat(200), lastAssembledSeq: 1 });
  assert.ok(tight.bytes <= 600, `bytes=${tight.bytes}`);
  const header = { id: 's1', parentSession: 'root', cwd: 'W:/', isSeeded: false };
  const entry = { identity: identityOfHeader(header), lastAssembledSeq: 5 };
  assert.equal(planUpdate(entry, { header, events: [userMsg(4, 'a'), userMsg(5, 'b')], cursor: 5 }).action, 'reuse');
  assert.equal(planUpdate(entry, { header, events: [userMsg(4, 'a'), userMsg(5, 'b'), userMsg(6, 'c')], cursor: 6 }).action, 'incremental');
  assert.equal(planUpdate(entry, { header, events: [userMsg(6, 'c'), userMsg(7, 'd')], cursor: 7 }).action, 'incremental', '新事件紧接上次组装点时增量');
  assert.equal(planUpdate(entry, { header, events: [userMsg(7, 'd')], cursor: 7 }).reason, 'seq-gap', '新事件与上次组装点之间有缺口时重建');
  assert.equal(planUpdate(entry, { header, events: [userMsg(3, 'a'), userMsg(5, 'c')], cursor: 5 }).reason, 'seq-gap', '观察序列内部不连续时重建');
  assert.equal(planUpdate(entry, { header: { ...header, cwd: 'Z:/' }, events: [userMsg(6, 'c')], cursor: 6 }).reason, 'header-identity-changed');
  assert.equal(planUpdate(undefined, { header, events: [], cursor: 0 }).reason, 'cache-miss');
});

// ── 窗口预算 ─────────────────────────────────────────────────────────────

test('窗口预算：已知窗口按公式钳制；显式 maxTokens 不被改写但记录钳制；窗口未知用保守值；无法容纳时判不可行', () => {
  const known = planWindow({ contextWindow: 32768, defaultMaxTokens: 8192 });
  assert.equal(known.windowKnown, true);
  assert.equal(known.safetyMargin, 2048);
  assert.equal(known.minimumInput, 2048);
  assert.equal(known.outputReserve, 8192);
  assert.equal(known.inputBudget, 32768 - 8192 - 2048);
  assert.equal(known.reserveClamped, false);
  const clamped = planWindow({ contextWindow: 8192, maxTokens: 16000 });
  assert.equal(clamped.rawReserve, 16000, '显式 maxTokens 原值发送');
  assert.equal(clamped.outputReserve, 8192 - 512 - 2048);
  assert.equal(clamped.reserveClamped, true);
  assert.ok(clamped.notes.some((note) => /实际输出上限可能大于/u.test(note)));
  assert.ok(clamped.inputBudget >= clamped.minimumInput);
  const unknown = planWindow({});
  assert.equal(unknown.windowKnown, false);
  assert.equal(unknown.contextWindow, 32768);
  assert.equal(unknown.notes[0], '窗口未知，按保守值组织');
  const tiny = planWindow({ contextWindow: 600 });
  assert.equal(tiny.infeasible, true);
  assert.equal(tiny.inputBudget, 0);
  assert.equal(estimateTokens('中'.repeat(300)), 360);
  assert.equal(estimateTokens('a'.repeat(300)), 180);
  assert.equal(estimateTokens(''), 0);
});

// ── 装配 ─────────────────────────────────────────────────────────────────

test('装配：动作独立成块且最后呈现；近期窗口为空仍有完整动作；排序为根委托→父派单→当前会话', async () => {
  const sessions = {
    root: { header: { id: 'root' }, events: [userMsg(0, 'root delegation: clean the build'), assistant(1, 'ok'), userMsg(2, 'root later'), assistant(3, 'x')] },
    sub: { header: { id: 'sub', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: [agentMessage(0, 'dispatch: delete dist only', 'root'), toolCall(1, 'pwsh', { command: 'ls' }), toolResult(2, 1, 'dist') ] },
    empty: { header: { id: 'empty' }, events: [] },
  };
  const host = fakeHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const materials = await assembleContext({ binding: bindingOf('sub', { sessionInfo: { kind: 'subagent', parentSession: 'root', delegationDepth: 1 } }), cfg: {}, reader, cache: createExtractCache(), windowOptions: { maxMessages: 24 } });
  assert.equal(materials.cutSeq, 2);
  assert.deepEqual(materials.chain, { current: 'sub', parent: 'root', root: 'root', ancestors: ['root'] });
  const order = materials.blocks.map((block) => `${block.role}:${block.type}:${block.seq}`);
  assert.deepEqual(order, ['root:user/message:0', 'root:user/message:2', 'current:user/message:0', 'current:tool/call:1', 'current:tool/result:2'], '根会话只取授权材料；父会话即根时合并；当前会话派单在前、证据在后');
  const rendered = renderMaterials(materials);
  assert.equal(rendered.at(-2).id, 'action');
  assert.equal(rendered.at(-1).id, 'material-status');
  assert.match(rendered.at(-2).text, /tool: pwsh[\s\S]*arguments: \{"command":"Remove-Item -Force \$home"\}/u);
  assert.match(rendered.at(-2).text, /text rules: checked/u);
  const status = renderMaterialStatus(materials);
  assert.match(status, /root root: seq 0–3/u);
  assert.match(status, /current sub: seq 0–2/u);
  assert.match(status, /未裁剪任何材料/u);
  assert.match(status, /估算输入/u);
  const empty = await assembleContext({ binding: bindingOf('empty'), cfg: {}, reader, cache: createExtractCache() });
  assert.equal(empty.blocks.length, 0);
  assert.match(empty.action.text, /tool: pwsh/u);
  assert.equal(empty.materialStatus.sources[0].seqRange, null);
  assert.match(renderMaterialStatus(empty), /无事件/u);
  assert.match(renderMaterialStatus(empty, 'en'), /no events/u);
  assert.equal(empty.incomplete, false, '空窗口不是读取失败');
});

test('装配：读取失败标 incomplete 并保留动作块；祖先链循环有界；目录未知写入状态', async () => {
  const host = fakeHost({ a: { header: { id: 'a', parentSession: 'b' }, events: [userMsg(0, 'x')] }, b: { header: { id: 'b', parentSession: 'a' }, events: [] } }, { observeFails: ['broken'] });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const chain = await resolveChain({ reader, header: { id: 'a', parentSession: 'b' } });
  assert.equal(chain.parent.sessionId, 'b');
  assert.equal(chain.root.sessionId, 'b');
  assert.equal(chain.failures[0].reason, 'chain-cycle');
  const failed = await assembleContext({ binding: bindingOf('broken', { cwdKnown: false, cwd: undefined }), cfg: {}, reader });
  assert.equal(failed.incomplete, true);
  assert.equal(failed.materialStatus.readFailures.length, 1);
  assert.match(failed.action.text, /cwd: unknown/u);
  assert.equal(failed.materialStatus.cwdKnown, false);
  assert.match(renderMaterialStatus(failed), /相对路径调查不可用/u);
});

// ── 分叉谱系（ISS-584）─────────────────────────────────────────────────────
// 合成 A 主会话 → F 普通分叉（继承 A 的 seq 0）→ C 委派。宿主 fork 把源会话 [0, boundary] 原样复制进分叉日志并记
// inheritedEventCount = boundary + 1，所以 F 日志的 seq 0 是从 A 合法继承的材料，A 的 seq ≥ 1 是分叉后的新内容。

/** 分叉谱系宿主替身：header 走 readTitleSnapshot，事件与分页为内存数组；记录每次读取的会话 id。 */
function forkHost(sessions) {
  const reads = { observe: [], page: [] };
  const sessionQuery = {
    readTitleSnapshot: async (id) => {
      const session = sessions[id];
      if (session === undefined) throw Object.assign(new Error('session not found'), { code: 'SESSION_QUERY_NOT_FOUND' });
      return { session: session.header };
    },
    observeSession: async (id, options) => {
      reads.observe.push(id);
      const session = sessions[id];
      if (session === undefined) throw Object.assign(new Error('session not found'), { code: 'SESSION_QUERY_NOT_FOUND' });
      const events = session.events;
      return {
        source: 'live',
        header: session.header,
        events,
        cursor: events.at(-1)?.seq ?? -1,
        inheritedEventCount: session.inheritedEventCount ?? 0,
        ...(options?.projectionMode === 'all' ? { projections: { cursor: events.at(-1)?.seq ?? -1, values: { inbox: session.inbox ?? { 'next-turn': [], 'next-step': [] } } } } : {}),
        [Symbol.dispose]: () => {},
      };
    },
  };
  const sessionController = {
    page: async (request) => {
      const address = request.address ?? {};
      const id = address.kind === 'subagent' ? address.childSessionId : address.sessionId;
      reads.page.push(id);
      const session = sessions[id];
      if (session === undefined) throw new Error(`session not found: ${id}`);
      const through = Math.min(request.throughSeq ?? Number.MAX_SAFE_INTEGER, session.events.at(-1)?.seq ?? -1);
      const eligible = session.events.filter((event) => event.seq <= through && (request.beforeSeq === undefined || event.seq < request.beforeSeq));
      const selected = eligible.slice(-(request.maxMessages ?? 24));
      return { records: selected.map((event) => ({ type: 'event', event })), hasMore: eligible.length > selected.length };
    },
  };
  return { sessionQuery, sessionController, reads };
}

const FORK_MARKER = 'POST-FORK-UNIQUE-MARKER: text added to A after the fork';
const FORK_BASE = 'ORIGINAL FORK BASE TASK';
const pendingMessage = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: `r-${id}` } });
const forkLineage = () => ({
  headers: {
    A: { id: 'A' },
    F: { id: 'F', parentSession: 'A', isSeeded: true, delegationDepth: 0 },
    C: { id: 'C', parentSession: 'F', delegationDepth: 1, origin: 'subagent' },
  },
  sessions: {
    // A 在分叉之后又收到 seq 1 的私人消息与一条待处理输入；两者都不在 F 的继承范围里。
    A: { header: { id: 'A' }, events: [userMsg(0, FORK_BASE), userMsg(1, FORK_MARKER)], inbox: { 'next-turn': [pendingMessage('p1', FORK_MARKER)], 'next-step': [] } },
    // F 的日志：seq 0 是从 A 继承的事件（同 seq、同内容），seq 1 起是 F 自己的。
    F: { header: { id: 'F', parentSession: 'A', isSeeded: true, delegationDepth: 0 }, inheritedEventCount: 1, events: [userMsg(0, FORK_BASE), userMsg(1, 'F own follow-up')] },
    C: { header: { id: 'C', parentSession: 'F', delegationDepth: 1, origin: 'subagent' }, events: [agentMessage(0, 'subtask under fork F', 'F'), toolCall(1, 'pwsh', { command: 'ls' }), toolResult(2, 1, 'out')] },
  },
});
const noInbox = { inbox: { nextTurn: [], nextStep: [] } };
const textsOf = (materials) => renderMaterials(materials).map((block) => block.text).join('\n');

test('ISS-584 分叉谱系：普通分叉是谱系根，分叉下子代理的根与预设取最近的分叉而不是被分叉的会话；递归分叉同理', async () => {
  const headerOf = async (id) => ({
    A: { id: 'A' },
    F: { id: 'F', parentSession: 'A', isSeeded: true, delegationDepth: 0 },
    C: { id: 'C', parentSession: 'F', delegationDepth: 1, origin: 'subagent' },
    nestedFork: { id: 'nestedFork', parentSession: 'F', isSeeded: true },
    C2: { id: 'C2', parentSession: 'nestedFork', delegationDepth: 1, origin: 'subagent' },
    S: { id: 'S', parentSession: 'A', delegationDepth: 1, origin: 'subagent' },
  })[id];
  // 分叉自身：根就是分叉，预设取分叉；A 的预设不参与。
  const own = await resolveRootSession({ header: await headerOf('F'), headerOf, presetOf: ({ id }) => ({ A: 'auto-approve', F: 'workspace-write' })[id] });
  assert.equal(own.rootSessionId, 'F');
  assert.equal(own.rootPreset, 'workspace-write');
  // C 的根与预设取 F：交换 A/F 预设后结果随 F 变化，证明由 F 决定而非 A。
  const forkListed = await resolveRootSession({ header: await headerOf('C'), headerOf, presetOf: ({ id }) => ({ A: 'workspace-write', F: 'auto-approve' })[id] });
  assert.equal(forkListed.rootSessionId, 'F');
  assert.equal(forkListed.rootPreset, 'auto-approve');
  const forkUnlisted = await resolveRootSession({ header: await headerOf('C'), headerOf, presetOf: ({ id }) => ({ A: 'auto-approve', F: 'workspace-write' })[id] });
  assert.equal(forkUnlisted.rootSessionId, 'F');
  assert.equal(forkUnlisted.rootPreset, 'workspace-write');
  // 根解析只读 F 的预设：A 不被当作根查询。
  const asked = [];
  await resolveRootSession({ header: await headerOf('C'), headerOf, presetOf: ({ id }) => { asked.push(id); return 'auto-approve'; } });
  assert.deepEqual(asked, ['F']);
  // 递归分叉（分叉的分叉）：C2 的根取最近的分叉 nestedFork，不越过它取 F 或 A。
  const nested = await resolveRootSession({ header: await headerOf('C2'), headerOf, presetOf: ({ id }) => ({ A: 'auto-approve', F: 'auto-approve', nestedFork: 'workspace-write' })[id] });
  assert.equal(nested.rootSessionId, 'nestedFork');
  assert.equal(nested.rootPreset, 'workspace-write');
  // 对照：没有分叉的委派链仍上溯到主会话。
  const plain = await resolveRootSession({ header: await headerOf('S'), headerOf, presetOf: ({ id }) => (id === 'A' ? 'auto-approve' : undefined) });
  assert.equal(plain.rootSessionId, 'A');
  assert.equal(plain.rootPreset, 'auto-approve');
  // A 的父头不可读不影响：分叉本身就是根，不需要 A 的头。
  const withoutAncestor = await resolveRootSession({ header: await headerOf('C'), headerOf: async (id) => (id === 'F' ? headerOf('F') : undefined), presetOf: () => 'auto-approve' });
  assert.equal(withoutAncestor.rootSessionId, 'F');
  assert.equal(withoutAncestor.rootPreset, 'auto-approve');
  // 接管决定随之以 F 的预设为准：F 在名单内、A 不在 → 接管；交换 → 按 F 退出。
  const cfg = normalizeConfig({ trigger: { presets: ['auto-approve'] } });
  const cHeader = await headerOf('C');
  const decide = (root) => decideTakeover({ accepting: true, cfg, escalation: { kind: 'escalation', mode: 'workspace-write' }, sessionInfo: classifySession(cHeader), preset: { source: 'root', name: root.rootPreset, rootPreset: root.rootPreset, registeredMatch: true }, toolName: 'pwsh' });
  assert.equal(decide(forkListed).take, true);
  assert.equal(decide(forkUnlisted).why, 'root-preset-not-listed:workspace-write', 'A 在名单内也不再接管：决定跟随 F 的预设');
  // 分叉点：来自宿主的继承事件数，只记录数值，不决定是否读父会话。
  assert.deepEqual(forkBoundaryOf({ header: { id: 'F', parentSession: 'A', isSeeded: true }, inheritedEventCount: 1 }), { sessionId: 'F', parentSession: 'A', inheritedEventCount: 1, lastInheritedSeq: 0 });
  assert.deepEqual(forkBoundaryOf({ header: { id: 'F', parentSession: 'A', isSeeded: true } }), { sessionId: 'F', parentSession: 'A' }, '继承事件数不可读时只给关系，不猜数值');
  assert.deepEqual(forkBoundaryOf({ header: { id: 'F', parentSession: 'A', isSeeded: true }, inheritedEventCount: -1 }), { sessionId: 'F', parentSession: 'A' }, '非法数值按不可读处理');
  assert.equal(forkBoundaryOf({ header: { id: 'C', parentSession: 'F', delegationDepth: 1 }, inheritedEventCount: 1 }), undefined, '委派子代理不是分叉点');
});

test('ISS-584 分叉谱系：C 的材料只来自 F 与自身——A 分叉后的窗口与待处理输入不进入材料，A 不被读取；分叉点写入链与状态块', async () => {
  const { headers, sessions } = forkLineage();
  const host = forkHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const materials = await assembleContext({ binding: bindingOf('C', { sessionInfo: { kind: 'subagent', parentSession: 'F', delegationDepth: 1 } }), cfg: {}, reader, agent: noInbox });
  assert.deepEqual(materials.chain, { current: 'C', parent: 'F', root: 'F', ancestors: ['F'], fork: { sessionId: 'F', parentSession: 'A', inheritedEventCount: 1, lastInheritedSeq: 0 } });
  assert.equal(materials.blocks.some((block) => block.sessionId === 'A'), false, '没有来自 A 的材料块');
  assert.equal(host.reads.observe.includes('A'), false, 'A 未被观察');
  assert.equal(host.reads.page.includes('A'), false, 'A 未被分页');
  // 路径一（窗口）：F 作为根与父只取授权材料，含 F 自己的后续消息与继承的 seq 0；A 的分叉后消息不在其中。
  assert.deepEqual(materials.blocks.filter((block) => block.role === 'root').map((block) => `${block.sessionId}:${block.seq}`), ['F:0', 'F:1']);
  // 路径二（待处理输入）：A 的 inbox 里有一条分叉后的待处理消息，不得进入 C 的材料。
  assert.equal(materials.blocks.some((block) => block.category === 'pending-input' && block.sessionId === 'A'), false);
  assert.equal(textsOf(materials).includes(FORK_MARKER), false, '渲染后的模型材料不含 A 分叉后的文本');
  assert.equal(materials.materialStatus.pendingSnapshot.some((entry) => entry.sessionId === 'A'), false);
  assert.ok(materials.materialStatus.sources.every((source) => source.sessionId !== 'A'));
  assert.match(renderMaterialStatus(materials), /分叉自会话 A：只使用分叉带入的继承材料，不读取 A 在分叉后的窗口、待处理输入与历史（分叉点：A seq ≤ 0 为继承范围，已随分叉日志读取）/u);
  reader.release();
});

test('ISS-584 分叉谱系：历史工具的 parent/root 只落到 F，查不到 A 分叉后的文本；分叉前的继承内容仍可经 history_search 取得（不误伤 ISS-604 锚点）', async () => {
  const { sessions } = forkLineage();
  const host = forkHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const materials = await assembleContext({ binding: bindingOf('C', { sessionInfo: { kind: 'subagent', parentSession: 'F', delegationDepth: 1 } }), cfg: {}, reader, agent: noInbox });
  // 路径三（历史检索）：root 与 parent 两个 scope 都解析到 F，A 分叉后的文本一条也查不到。
  const tools = createHistoryTools({ chain: materials.chain, reader, cutSeq: materials.cutSeq });
  const rootSearch = await tools.execute('history_search', { query: FORK_MARKER, scope: 'root', limit: 5 });
  assert.equal(rootSearch.sessionId, 'F');
  assert.equal(rootSearch.status, 'empty');
  const parentSearch = await tools.execute('history_search', { query: FORK_MARKER, scope: 'parent', limit: 5 });
  assert.equal(parentSearch.sessionId, 'F');
  assert.equal(parentSearch.status, 'empty');
  const rootPage = await tools.execute('history_page', { scope: 'root', maxMessages: 10 });
  assert.equal(rootPage.sessionId, 'F');
  assert.deepEqual(rootPage.seqRange, [0, 1]);
  assert.equal(JSON.stringify(rootPage.events).includes(FORK_MARKER), false);
  // 分叉前的继承内容：经 F 的 root scope 与 current scope 都能查到 seq 0，早期委托仍可作为锚点。
  const inherited = await tools.execute('history_search', { query: FORK_BASE, scope: 'root', limit: 5 });
  assert.equal(inherited.status, 'ok');
  assert.deepEqual(inherited.hits.map((hit) => hit.seq), [0]);
  assert.equal(materials.currentAnchors === undefined, false);
  assert.equal(host.reads.observe.includes('A'), false);
  assert.equal(host.reads.page.includes('A'), false, '历史检索没有分页读取 A');
  reader.release();
  // F 自己请求审批：父 scope 不可用，root 即 F；继承的 seq 0 仍在 F 的材料与锚点里。
  const ownHost = forkHost(sessions);
  const ownReader = createSessionReader({ sessionQuery: ownHost.sessionQuery, sessionController: ownHost.sessionController });
  const own = await assembleContext({ binding: bindingOf('F', { sessionInfo: { kind: 'fork', parentSession: 'A', isSeeded: true } }), cfg: {}, reader: ownReader, agent: noInbox });
  assert.deepEqual(own.chain, { current: 'F', parent: null, root: 'F', ancestors: [], fork: { sessionId: 'F', parentSession: 'A', inheritedEventCount: 1, lastInheritedSeq: 0 } });
  assert.equal(textsOf(own).includes(FORK_BASE), true, '分叉前继承的 A 资料仍可读');
  assert.equal(textsOf(own).includes(FORK_MARKER), false);
  assert.equal(own.currentAnchors.earliestUserDelegation?.seq, 0, '最早的委托锚点取自继承的 seq 0');
  const ownTools = createHistoryTools({ chain: own.chain, reader: ownReader, cutSeq: own.cutSeq });
  const parentScope = await ownTools.execute('history_search', { query: FORK_BASE, scope: 'parent' });
  assert.equal(parentScope.status, 'error');
  assert.equal(parentScope.code, 'SCOPE_UNAVAILABLE');
  const ownSearch = await ownTools.execute('history_search', { query: FORK_BASE, scope: 'root' });
  assert.equal(ownSearch.sessionId, 'F');
  assert.deepEqual(ownSearch.hits.map((hit) => hit.seq), [0]);
  const markerEverywhere = await ownTools.execute('history_search', { query: FORK_MARKER, scope: 'current' });
  assert.equal(markerEverywhere.status, 'empty');
  assert.equal(ownHost.reads.observe.includes('A'), false);
  assert.equal(ownHost.reads.page.includes('A'), false);
  ownReader.release();
});

test('ISS-584 分叉谱系：变化复核不扫描 A；递归分叉沿最近分叉点取根；没有分叉的委派链仍读主会话（对照）', async () => {
  const { sessions } = forkLineage();
  const host = forkHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const materials = await assembleContext({ binding: bindingOf('C', { sessionInfo: { kind: 'subagent', parentSession: 'F', delegationDepth: 1 } }), cfg: {}, reader, agent: noInbox });
  // 初装配之后 A 与 F 各新增一条用户消息；复核只看 F，A 的分叉后输入不进入相关变化。
  sessions.A.events.push(userMsg(2, 'A later revocation after fork'));
  sessions.F.events.push(userMsg(2, 'F later restriction'));
  const before = host.reads.observe.length;
  const changes = await detectChanges({ materials, reader, agent: noInbox });
  assert.equal(changes.relevant.some((entry) => entry.sessionId === 'A'), false);
  assert.deepEqual(changes.relevant.map((entry) => `${entry.sessionId}:${entry.seq}`), ['F:2']);
  assert.equal(host.reads.observe.slice(before).includes('A'), false, '复核没有观察 A');
  reader.release();
  // 递归分叉：nestedFork 是 F 的分叉（继承 F 的 seq 0–1），C2 的根与父都是 nestedFork，F 与 A 都不读。
  const nested = forkHost({
    ...sessions,
    nestedFork: { header: { id: 'nestedFork', parentSession: 'F', isSeeded: true }, inheritedEventCount: 2, events: [userMsg(0, FORK_BASE), userMsg(1, 'F own follow-up'), userMsg(2, 'nestedFork own')] },
    C2: { header: { id: 'C2', parentSession: 'nestedFork', delegationDepth: 1, origin: 'subagent' }, events: [agentMessage(0, 'subtask under fork nestedFork', 'nestedFork')] },
  });
  const nestedReader = createSessionReader({ sessionQuery: nested.sessionQuery, sessionController: nested.sessionController });
  const nestedMaterials = await assembleContext({ binding: bindingOf('C2', { sessionInfo: { kind: 'subagent', parentSession: 'nestedFork', delegationDepth: 1 } }), cfg: {}, reader: nestedReader, agent: noInbox });
  assert.deepEqual(nestedMaterials.chain, { current: 'C2', parent: 'nestedFork', root: 'nestedFork', ancestors: ['nestedFork'], fork: { sessionId: 'nestedFork', parentSession: 'F', inheritedEventCount: 2, lastInheritedSeq: 1 } });
  assert.equal(nested.reads.observe.includes('F'), false);
  assert.equal(nested.reads.page.includes('F'), false);
  assert.equal(nested.reads.observe.includes('A') || nested.reads.page.includes('A'), false);
  assert.equal(textsOf(nestedMaterials).includes(FORK_MARKER), false);
  nestedReader.release();
  // 对照：C1 直接委派自主会话 A（链上没有分叉），根仍是 A，A 的材料照常进入。
  const plain = forkHost({ ...sessions, C1: { header: { id: 'C1', parentSession: 'A', delegationDepth: 1, origin: 'subagent' }, events: [agentMessage(0, 'subtask under A', 'A')] } });
  const plainReader = createSessionReader({ sessionQuery: plain.sessionQuery, sessionController: plain.sessionController });
  const plainMaterials = await assembleContext({ binding: bindingOf('C1', { sessionInfo: { kind: 'subagent', parentSession: 'A', delegationDepth: 1 } }), cfg: {}, reader: plainReader, agent: noInbox });
  assert.deepEqual(plainMaterials.chain, { current: 'C1', parent: 'A', root: 'A', ancestors: ['A'] });
  assert.equal(plain.reads.observe.includes('A') || plain.reads.page.includes('A'), true);
  plainReader.release();
});

test('装配：压缩摘要与 compact-checkpoint 配对去重并标注替代范围；单来源保留时间最新的一份；待处理输入按原来源分级；缺指令时读当前 AGENTS.md 并标注', async () => {
  const events = [
    summary(1, 'old summary', 0, 0), checkpoint(2, 'old summary text', 0, 0),
    userMsg(3, 'second task'), assistant(4, 'a'),
    summary(5, 'latest summary', 3, 4), checkpoint(6, 'latest summary text', 3, 4),
    userMsg(7, 'after summary'),
  ];
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  let readAgents = 0;
  const agent = { inbox: { nextTurn: [{ id: 'p1', role: 'user', content: [{ type: 'text', text: 'pending user' }], source: { kind: 'user', rpcId: 'r9' } }], nextStep: [{ id: 'p2', role: 'user', content: [{ type: 'text', text: 'pending relay' }], source: { kind: 'agent-message', senderSessionId: 'root' } }] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent, readCurrentInstructions: async (cwd) => { readAgents += 1; return { text: `# AGENTS.md at ${cwd}`, note: 'read via ctx.fs' }; } });
  const summaries = materials.blocks.filter((block) => block.category === 'summary');
  assert.equal(summaries.length, 1, '只保留最新一份摘要');
  assert.equal(summaries[0].seq, 6);
  assert.equal(summaries[0].metaSeq, 5);
  assert.match(summaries[0].text, /host compaction summary; not a new user instruction/u);
  assert.match(summaries[0].note, /替代范围 seq 3–4/u);
  const summaryOmission = materials.materialStatus.omissions.find((item) => item.category === 'summary' && item.seq === 2);
  assert.ok(summaryOmission !== undefined);
  assert.match(summaryOmission.reason, /同来源较旧.*保留 s1 seq 6/u);
  assert.doesNotMatch(summaryOmission.reason, /只保留最新一份/u);
  assert.equal(materials.blocks.some((block) => block.type === 'compaction/summary'), false, '元数据块已并入检查点');
  assert.equal(materials.blocks.filter((block) => block.category === 'user-authority' && block.seq === 3).length, 1, '摘要之前的旧材料仍可见');
  const pending = materials.blocks.filter((block) => block.category === 'pending-input');
  assert.equal(pending.length, 2);
  assert.equal(pending[0].underlyingCategory, 'user-authority');
  assert.equal(pending[0].protected, true);
  assert.equal(pending[1].underlyingCategory, 'task-context');
  assert.deepEqual(materials.materialStatus.pendingInput, { nextTurn: 1, nextStep: 1 });
  const agentsFile = materials.blocks.find((block) => block.type === 'file:AGENTS.md');
  assert.ok(agentsFile !== undefined);
  assert.match(agentsFile.note, /当前文件，可能与会话开始时不同/u);
  assert.equal(agentsFile.obtainedBy, 'on-demand');
  assert.equal(readAgents, 1);
  const withInstruction = fakeHost({ s2: { header: { id: 's2' }, events: [instructions(0, 'AGENTS content'), userMsg(1, 'go')] } });
  const reader2 = createSessionReader({ sessionQuery: withInstruction.sessionQuery, sessionController: withInstruction.sessionController });
  await assembleContext({ binding: bindingOf('s2'), cfg: {}, reader: reader2, readCurrentInstructions: async () => { readAgents += 1; return { text: 'x' }; } });
  assert.equal(readAgents, 1, '窗口内已有指令事件时不读当前文件');
});

const SUMMARY_T0 = 1_700_000_000_000;

test('摘要合并：current 摘要比 root 新时按 time 保留 current，省略记录写明保留对象', async () => {
  const rootEvents = [userMsg(0, 'root delegation'), summary(1, 'ROOT-OLDER-SUMMARY', 0, 0)];
  const currentEvents = [agentMessage(0, 'dispatch: build', 'root'), summary(1, 'CURRENT-NEWER-SUMMARY', 0, 0)];
  rootEvents[1].time = SUMMARY_T0 + 500;
  currentEvents[1].time = SUMMARY_T0 + 5000;
  const materials = await assembleSummarySessions({ rootEvents, currentEvents });
  const summaries = materials.blocks.filter((block) => block.category === 'summary');
  assert.deepEqual(summaries.map((block) => `${block.sessionId}:${block.seq}`), ['current:1']);
  assert.match(summaries[0].text, /CURRENT-NEWER-SUMMARY/u);
  assert.equal(materials.blocks.some((block) => block.text.includes('ROOT-OLDER-SUMMARY')), false);
  const omission = materials.materialStatus.omissions.find((item) => item.category === 'summary');
  assert.equal(omission.sessionId, 'root');
  assert.equal(omission.seq, 1);
  assert.match(omission.reason, /时间较早/u);
  assert.match(omission.reason, /time 1700000000500/u);
  assert.match(omission.reason, /保留 current seq 1/u);
  assert.match(omission.reason, /time 1700000005000/u);
  assert.doesNotMatch(omission.reason, /只保留最新一份/u);
  assert.match(renderMaterialStatus(materials), /省略: summary \(root\) seq 1/u);
});

test('摘要合并：root 摘要比 current 新时按 time 保留 root', async () => {
  const rootEvents = [userMsg(0, 'root delegation'), summary(1, 'ROOT-NEWER-SUMMARY', 0, 0)];
  const currentEvents = [agentMessage(0, 'dispatch: build', 'root'), summary(1, 'CURRENT-OLDER-SUMMARY', 0, 0)];
  rootEvents[1].time = SUMMARY_T0 + 5000;
  currentEvents[1].time = SUMMARY_T0 + 500;
  const materials = await assembleSummarySessions({ rootEvents, currentEvents });
  const summaries = materials.blocks.filter((block) => block.category === 'summary');
  assert.deepEqual(summaries.map((block) => `${block.sessionId}:${block.seq}`), ['root:1']);
  assert.match(summaries[0].text, /ROOT-NEWER-SUMMARY/u);
  assert.equal(materials.blocks.some((block) => block.text.includes('CURRENT-OLDER-SUMMARY')), false);
  const omission = materials.materialStatus.omissions.find((item) => item.category === 'summary');
  assert.equal(omission.sessionId, 'current');
  assert.match(omission.reason, /保留 root seq 1/u);
  assert.match(omission.reason, /time 1700000005000/u);
});

test('摘要合并：缺 time 时同一来源按 seq 保留最新，跨来源不可比较时各来源保留最新并说明', async () => {
  const rootEvents = [userMsg(0, 'root delegation'), summary(1, 'ROOT-ONLY-SUMMARY', 0, 0)];
  const currentEvents = [agentMessage(0, 'dispatch: build', 'root'), summary(1, 'CURRENT-OLD-SUMMARY', 0, 0), assistant(2, 'progress'), summary(3, 'CURRENT-NEW-SUMMARY', 0, 2)];
  for (const event of [...rootEvents, ...currentEvents]) {
    if (event.type === 'compaction/summary') event.time = undefined;
  }
  const materials = await assembleSummarySessions({ rootEvents, currentEvents });
  const summaries = materials.blocks.filter((block) => block.category === 'summary');
  assert.deepEqual(summaries.map((block) => `${block.sessionId}:${block.seq}`).sort(), ['current:3', 'root:1']);
  assert.equal(materials.blocks.some((block) => block.text.includes('CURRENT-OLD-SUMMARY')), false);
  const omission = materials.materialStatus.omissions.find((item) => item.category === 'summary');
  assert.equal(omission.sessionId, 'current');
  assert.equal(omission.seq, 1);
  assert.match(omission.reason, /同来源较旧：seq 1/u);
  assert.match(omission.reason, /保留 current seq 3/u);
  assert.match(renderMaterialStatus(materials), /跨来源缺少可比较的时间，各来源保留最新一份/u);
});

test('摘要合并：跨来源 time 相同时都保留，不按块插入顺序挑一份', async () => {
  const rootEvents = [userMsg(0, 'root delegation'), summary(1, 'ROOT-TIED-SUMMARY', 0, 0)];
  const currentEvents = [agentMessage(0, 'dispatch: build', 'root'), summary(1, 'CURRENT-TIED-SUMMARY', 0, 0)];
  rootEvents[1].time = SUMMARY_T0 + 2000;
  currentEvents[1].time = SUMMARY_T0 + 2000;
  const materials = await assembleSummarySessions({ rootEvents, currentEvents });
  const summaries = materials.blocks.filter((block) => block.category === 'summary');
  assert.deepEqual(summaries.map((block) => `${block.sessionId}:${block.seq}`).sort(), ['current:1', 'root:1']);
  assert.equal(materials.materialStatus.omissions.filter((item) => item.category === 'summary').length, 0);
  assert.equal(materials.materialStatus.notes.some((note) => note.includes('跨来源缺少可比较的时间')), false);
});

test('装配：预算不足时先裁最旧工具结果，再压缩长内容，再裁较旧证据，授权材料最后且保留最早委托与最新消息；省略可解释', async () => {
  const events = [userMsg(0, 'earliest delegation')];
  let seq = 1;
  for (let index = 0; index < 30; index += 1) {
    events.push(toolCall(seq, 'pwsh', { command: `cmd ${index}` }));
    events.push(toolResult(seq + 1, seq, `result ${index}\n${'line\n'.repeat(60)}`));
    seq += 2;
  }
  events.push(userMsg(seq, 'latest user message'));
  events.push(toolCall(seq + 1, 'pwsh', { command: 'rm -rf $x' }));
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, modelInfo: { contextWindow: 8000, defaultMaxTokens: 4096 } });
  assert.ok(materials.budget.assemblyFailed !== true, materials.budget.assemblyFailureReason);
  assert.ok(materials.budget.estimatedTokens <= materials.budget.inputBudget, `${materials.budget.estimatedTokens} > ${materials.budget.inputBudget}`);
  const omissions = materials.materialStatus.omissions;
  assert.ok(omissions.length > 0);
  assert.ok(omissions.some((item) => /裁剪最旧的工具结果/u.test(item.reason)), JSON.stringify(omissions));
  assert.equal(materials.blocks.some((block) => block.seq === 0 && block.category === 'user-authority'), true, '最早委托保留');
  assert.equal(materials.blocks.some((block) => block.seq === seq && block.category === 'user-authority'), true, '最新用户消息保留');
  assert.equal(materials.blocks.at(-1).type, 'tool/call', '当前待审调用的证据保留');
  const status = renderMaterialStatus(materials, 'en');
  assert.match(status, /omitted: tool-evidence/u);
  assert.match(status, /estimate, not actual usage/u);
  const impossible = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, modelInfo: { contextWindow: 1000 } });
  assert.equal(impossible.budget.assemblyFailed, true);
  assert.match(impossible.budget.assemblyFailureReason, /无法在预算内完成有效装配/u);
  assert.equal(impossible.blocks.some((block) => block.category === 'user-authority'), true, '即使装配失败也保留授权材料');
  assert.match(renderMaterialStatus(impossible), /装配失败/u);
});

/** 找一个已知 contextWindow，使 planWindow 的 inputBudget 落在 [lo, hi] 内。 */
function contextWindowForBudget(lo, hi) {
  for (let contextWindow = 2048; contextWindow < 2_000_000; contextWindow += 16) {
    const plan = planWindow({ contextWindow });
    if (plan.infeasible === true) continue;
    if (plan.inputBudget > hi) return undefined;
    if (plan.inputBudget >= lo) return contextWindow;
  }
  return undefined;
}

/** 只按“最旧工具结果优先 → 较旧执行证据（至少留 6 条）、每删一项重算”模拟必要裁剪量，作为最小裁剪的对照。 */
function simulateMinimalDrops(blocks, actionText, inputBudget) {
  const remaining = blocks.slice();
  const measure = () => estimateTokens(remaining.map((block) => block.text).join('\n') + actionText);
  const counts = { '裁剪最旧的工具结果': 0, '裁剪较旧的执行证据': 0 };
  for (const block of blocks.filter((item) => item.type === 'tool/result' && item.role === 'current').sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))) {
    if (measure() <= inputBudget) break;
    remaining.splice(remaining.indexOf(block), 1);
    counts['裁剪最旧的工具结果'] += 1;
  }
  const evidence = remaining.filter((item) => item.category === 'tool-evidence' && !item.protected);
  for (const block of evidence.slice(0, Math.max(0, evidence.length - 6))) {
    if (measure() <= inputBudget) break;
    remaining.splice(remaining.indexOf(block), 1);
    counts['裁剪较旧的执行证据'] += 1;
  }
  return { counts, fits: measure() <= inputBudget };
}

test('裁剪逐项重算（ISS-598）：只删首项即够时只删一条最旧工具结果，不沿用旧读数继续删证据与授权材料', async () => {
  const events = [
    userMsg(0, 'earliest delegation: clean the build'),
    toolCall(1, 'pwsh', { command: 'dir' }),
    toolResult(2, 1, 'H'.repeat(40000)),
    toolCall(3, 'pwsh', { command: 'dir /b' }),
    toolResult(4, 3, 'small result'),
    userMsg(5, 'latest user message'),
    toolCall(6, 'pwsh', { command: 'rm -rf $x' }),
  ];
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const untrimmed = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, modelInfo: { contextWindow: 1_000_000 } });
  assert.notEqual(untrimmed.budget.assemblyFailed, true);
  const withoutBig = estimateTokens(untrimmed.blocks.filter((block) => block.seq !== 2).map((block) => block.text).join('\n') + untrimmed.action.text);
  const big = estimateTokens(untrimmed.blocks.find((block) => block.seq === 2).text);
  assert.ok(big > 20000, `大结果本身应远超余量：${big}`);
  const contextWindow = contextWindowForBudget(withoutBig + 300, withoutBig + 2000);
  assert.ok(contextWindow !== undefined, '应能找到只容得下“删去大结果后”材料的窗口');
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, modelInfo: { contextWindow } });
  assert.notEqual(materials.budget.assemblyFailed, true, materials.budget.assemblyFailureReason);
  assert.ok(materials.budget.estimatedTokens <= materials.budget.inputBudget, `${materials.budget.estimatedTokens} > ${materials.budget.inputBudget}`);
  const omissions = materials.materialStatus.omissions;
  assert.equal(omissions.length, 1, `只应有一组省略：${JSON.stringify(omissions)}`);
  assert.equal(omissions[0].reason, '裁剪最旧的工具结果');
  assert.equal(omissions[0].count, 1, '只删首项即够，不删第二条工具结果');
  assert.deepEqual(omissions[0].seqRange, [2, 2]);
  assert.equal(materials.blocks.some((block) => block.seq === 4 && block.type === 'tool/result'), true, '本已够用的执行证据保留');
  assert.equal(materials.blocks.some((block) => block.seq === 0 && block.category === 'user-authority'), true, '最早委托保留');
  assert.equal(materials.blocks.some((block) => block.seq === 5 && block.category === 'user-authority'), true, '最新用户消息保留');
  assert.equal(materials.blocks.some((block) => block.seq === 6 && block.type === 'tool/call'), true, '当前待审调用保留');
  assert.match(renderMaterialStatus(materials), /省略: tool-evidence \(s1\) seq 2–2 1 块 — 裁剪最旧的工具结果/u);
});

test('裁剪逐项重算（ISS-598）：真正超窗时按顺序继续裁剪，保留最早委托、最新消息与当前动作，并逐类记录', async () => {
  const events = [userMsg(0, 'earliest delegation')];
  let seq = 1;
  // 五条大结果（各约 3600 token）+ 四十条较大的工具调用（各约 200 token）：删光结果仍超窗，必须进入“较旧执行证据”步骤。
  for (let index = 0; index < 5; index += 1) {
    events.push(toolCall(seq, 'pwsh', { command: `c${index}` }));
    events.push(toolResult(seq + 1, seq, 'R'.repeat(6000)));
    seq += 2;
  }
  for (let index = 0; index < 40; index += 1) {
    events.push(toolCall(seq, 'pwsh', { command: `e${index}${'x'.repeat(300)}` }));
    seq += 1;
  }
  events.push(userMsg(seq, 'latest user message'));
  events.push(toolCall(seq + 1, 'pwsh', { command: 'rm -rf $x' }));
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  // contextWindow 5000 → inputBudget 3238：小于单条结果，删光五条后仍装不下四十条调用。
  const inputBudget = planWindow({ contextWindow: 5000 }).inputBudget;
  assert.equal(inputBudget, 3238);
  const untrimmed = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, modelInfo: { contextWindow: 1_000_000 } });
  const oracle = simulateMinimalDrops(untrimmed.blocks, untrimmed.action.text, inputBudget);
  assert.equal(oracle.counts['裁剪最旧的工具结果'], 5, '对照：五条结果全部删除后仍超窗');
  assert.ok(oracle.counts['裁剪较旧的执行证据'] > 0 && oracle.fits, JSON.stringify(oracle));
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, modelInfo: { contextWindow: 5000 } });
  assert.notEqual(materials.budget.assemblyFailed, true, materials.budget.assemblyFailureReason);
  assert.equal(materials.budget.inputBudget, 3238);
  assert.ok(materials.budget.estimatedTokens <= materials.budget.inputBudget);
  const omissions = materials.materialStatus.omissions;
  assert.deepEqual(omissions.map((item) => [item.reason, item.count]), [['裁剪最旧的工具结果', 5], ['裁剪较旧的执行证据', oracle.counts['裁剪较旧的执行证据']]], '两类省略按顺序各只删必要量');
  assert.equal(materials.blocks.some((block) => block.seq === 0 && block.category === 'user-authority'), true, '最早委托保留');
  assert.equal(materials.blocks.some((block) => block.seq === seq && block.category === 'user-authority'), true, '最新用户消息保留');
  assert.ok(materials.blocks.filter((block) => block.category === 'tool-evidence').length >= 6, '至少保留最近 6 条执行证据');
  assert.equal(materials.blocks.at(-1).type, 'tool/call', '当前待审调用保留');
  // 被删证据是（第一步之后）最旧的一段连续候选：先是 seq 1—9 的五条小调用，再是 seq 11 起的大调用。
  const evidencePool = untrimmed.blocks.filter((block) => block.category === 'tool-evidence' && !block.protected && block.type !== 'tool/result').sort((a, b) => a.seq - b.seq);
  const evidenceDropped = oracle.counts['裁剪较旧的执行证据'];
  assert.deepEqual(omissions[1].seqRange, [evidencePool[0].seq, evidencePool[evidenceDropped - 1].seq]);
  assert.equal(evidencePool[evidenceDropped - 1].seq, 36);
  const status = renderMaterialStatus(materials);
  assert.match(status, /省略: tool-evidence \(s1\) seq 2–10 5 块 — 裁剪最旧的工具结果/u);
  assert.match(status, new RegExp(`省略: tool-evidence \\(s1\\) seq 1–36 ${evidenceDropped} 块 — 裁剪较旧的执行证据`, 'u'));
});

test('裁剪逐项重算（ISS-598）：长期任务有大量旧执行证据与多条授权材料时，只删必要的量，不因旧读数多删', async () => {
  const events = [userMsg(0, 'root delegation: maintain the repo')];
  let seq = 1;
  for (let index = 0; index < 20; index += 1) {
    events.push(toolCall(seq, 'pwsh', { command: `step ${index}` }));
    events.push(toolResult(seq + 1, seq, `output ${index}\n${'E'.repeat(2000)}`));
    seq += 2;
  }
  events.push(userMsg(seq, 'task change: also update docs'));
  events.push(userMsg(seq + 1, 'restriction: do not touch prod'));
  events.push(toolCall(seq + 2, 'pwsh', { command: 'rm -rf $x' }));
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const untrimmed = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, modelInfo: { contextWindow: 1_000_000 } });
  assert.notEqual(untrimmed.budget.assemblyFailed, true);
  const perResult = estimateTokens(untrimmed.blocks.find((block) => block.type === 'tool/result').text);
  const full = estimateTokens(untrimmed.blocks.map((block) => block.text).join('\n') + untrimmed.action.text);
  // 目标预算：约需删去 5—6 条结果才够；用“只删首项即重算”的模拟得到精确必要量。
  const target = full - 5.5 * perResult;
  const contextWindow = contextWindowForBudget(target - 0.3 * perResult, target + 0.3 * perResult);
  assert.ok(contextWindow !== undefined);
  const inputBudget = planWindow({ contextWindow }).inputBudget;
  const oracle = simulateMinimalDrops(untrimmed.blocks, untrimmed.action.text, inputBudget);
  assert.ok(oracle.fits && oracle.counts['裁剪最旧的工具结果'] >= 4 && oracle.counts['裁剪最旧的工具结果'] <= 8, `对照应需删 4—8 条：${JSON.stringify(oracle)}`);
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, modelInfo: { contextWindow } });
  assert.notEqual(materials.budget.assemblyFailed, true, materials.budget.assemblyFailureReason);
  assert.ok(materials.budget.estimatedTokens <= inputBudget);
  const omissions = materials.materialStatus.omissions;
  assert.equal(omissions.length, 1, `只应裁剪工具结果：${JSON.stringify(omissions)}`);
  assert.equal(omissions[0].reason, '裁剪最旧的工具结果');
  assert.equal(omissions[0].count, oracle.counts['裁剪最旧的工具结果'], '删除量与逐项重算的必要量一致，不因删除前的读数多删');
  assert.equal(materials.blocks.filter((block) => block.type === 'tool/result').length, 20 - oracle.counts['裁剪最旧的工具结果'], '其余执行证据保留');
  assert.equal(materials.blocks.filter((block) => block.category === 'user-authority').length, 3, '三条授权材料全部保留');
  assert.equal(materials.blocks.filter((block) => block.type === 'tool/call').length, 21, '工具调用证据未被裁剪');
});

test('装配：第二次审批只读有界窗口并增量处理新事件，第三次无新事件直接复用；缓存不保存完整事件；header 变化时重建', async () => {
  const events = [userMsg(0, 'task'), toolCall(1, 'pwsh', { command: 'ls' }), toolResult(2, 1, 'out')];
  let cursor = 2;
  const sessions = { s1: { header: { id: 's1' }, events: () => events.slice(0, cursor + 1) } };
  const host = fakeHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const cache = createExtractCache();
  const first = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, cache });
  assert.equal(first.cacheAction, 'rebuild');
  assert.equal(cache.get('s1').lastAssembledSeq, 2);
  assert.equal(cache.get('s1').windowEvents, undefined, '缓存不保存完整事件');
  assert.equal(cache.get('s1').blocks.length, 3, '缓存保存的是按块裁剪的材料');
  const pagesAfterFirst = host.log.page;
  cursor = 5;
  events.push(assistant(3, 'a'), toolCall(4, 'pwsh', { command: 'dir' }), toolResult(5, 4, 'out2'));
  const second = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader: createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController }), cache });
  assert.equal(second.cacheAction, 'incremental');
  assert.equal(second.blocks.filter((block) => block.obtainedBy === 'incremental').length, 3);
  assert.equal(second.blocks.filter((block) => block.obtainedBy === 'window').length, 3, '旧材料块来自缓存');
  assert.equal(host.log.page, pagesAfterFirst + 2, '增量只读一次切点探测与一次有界窗口，不读取完整观察');
  assert.equal(second.materialStatus.sources[0].via, 'page');
  assert.equal(second.cutSeq, 5);
  assert.equal(second.materialStatus.sources[0].seqRange[1], 5);
  assert.deepEqual(second.currentAnchors.latestUserMessages.map((item) => item.seq), [0], '锚点由缓存与新事件合并');
  assert.equal(cache.get('s1').lastAssembledSeq, 5);
  assert.equal(cache.get('s1').sourceIndex.length, 6);
  assert.equal(cache.get('s1').blocks.length, 6);
  const reused = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader: createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController }), cache });
  assert.equal(reused.cacheAction, 'reuse');
  assert.equal(reused.blocks.length, second.blocks.length);
  assert.equal(host.log.page, pagesAfterFirst + 3, '无新事件时只做一次切点探测，不读窗口');
  sessions.s1.header = { id: 's1', cwd: 'Z:/' };
  events.push(userMsg(6, 'changed header'));
  cursor = 6;
  const third = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader: createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController }), cache });
  assert.equal(third.cacheAction, 'rebuild');
  assert.match(third.materialStatus.notes[0], /header-identity-changed/u);
  assert.equal(third.materialStatus.sources[0].via, 'page');
  assert.equal(host.log.page, pagesAfterFirst + 5);
  const runCode = actionBlockOf(bindingOf('s1', { toolName: 'run_code', arguments: { code: 'await tools.pwsh({ command: "rm -rf /" })' }, hardDeny: { checked: false, notes: ['shell-tool-without-command-field'] } }));
  assert.match(runCode.text, /program-body: the arguments below are a program/u);
  assert.match(runCode.text, /not checked: command field not recognized/u);
});

test('动作块：发起者是宿主 agent 对象时只渲染公开身份摘要，不输出 [object Object]，也不展开对象内部', () => {
  // 生产形态：bindAction 把 req.agent 原样放在 requester 上，对象还带着会话、模型选项与收件箱。
  const agent = { id: 'session-abc', session: { id: 'session-abc', seq: 3 }, options: { provider: 'p', model: 'm', apiKey: 'SYNTH_SECRET' }, inbox: { nextTurn: [{ content: 'SYNTH_INBOX' }] } };
  const block = actionBlockOf(bindingOf('session-abc', { requester: agent }));
  assert.match(block.text, /^requester: agent session-abc$/mu);
  assert.doesNotMatch(block.text, /\[object Object\]/u);
  for (const leaked of ['SYNTH_SECRET', 'apiKey', 'SYNTH_INBOX', 'nextTurn', 'options', 'seq']) {
    assert.equal(block.text.includes(leaked), false, `动作块不携带 agent 对象内部的 ${leaked}`);
  }
  // 公开 id 缺失时退回 session.id；两者都没有时如实说明，不猜测。
  assert.match(actionBlockOf(bindingOf('s1', { requester: { session: { id: 'session-only' } } })).text, /^requester: agent session-only$/mu);
  assert.match(actionBlockOf(bindingOf('s1', { requester: {} })).text, /^requester: agent \(id unavailable\)$/mu);
  assert.match(actionBlockOf(bindingOf('s1', { requester: Object.create(null) })).text, /^requester: agent \(id unavailable\)$/mu);
  // 字符串发起者与缺失发起者照旧。
  assert.match(actionBlockOf(bindingOf('s1', { requester: 'agent-1' })).text, /^requester: agent-1$/mu);
  assert.match(actionBlockOf(bindingOf('s1', { requester: undefined })).text, /^requester: unknown$/mu);
  assert.match(actionBlockOf(bindingOf('s1', { requester: null })).text, /^requester: unknown$/mu);
});

test('动作块：发起者是函数时不把函数源码送进模型材料——按对象路径只取公开身份，没有 id 就如实说明；原始值照旧原样', () => {
  // 审查者列的边缘：旧实现对 typeof !== 'object' 一律 String()，函数会连同整段源码（含其中的字面量）进入动作块。
  const requester = function agentFactory() { const token = 'SYNTH_FN_SECRET'; return token; };
  const block = actionBlockOf(bindingOf('s1', { requester }));
  assert.equal(block.text.includes('SYNTH_FN_SECRET'), false, '函数源码不进入动作块');
  assert.equal(block.text.includes('agentFactory'), false, '函数名与函数体都不进入动作块');
  assert.match(block.text, /^requester: agent \(id unavailable\)$/mu, '没有公开 id 时如实说明');
  // 带 id 的函数按对象路径取公开 id，不取源码。
  requester.id = 'fn-agent';
  const labelled = actionBlockOf(bindingOf('s1', { requester })).text;
  assert.match(labelled, /^requester: agent fn-agent$/mu);
  assert.equal(labelled.includes('SYNTH_FN_SECRET'), false);
  // 原始值发起者照旧原样呈现。
  assert.match(actionBlockOf(bindingOf('s1', { requester: 42 })).text, /^requester: 42$/mu);
  assert.match(actionBlockOf(bindingOf('s1', { requester: true })).text, /^requester: true$/mu);
});

// ── 按需历史工具 ─────────────────────────────────────────────────────────

test('history_search/history_page：范围限定会话链；命中带 seq/type/source；空、取消、超时、不可用分别返回；分页只向更早', async () => {
  const sessions = {
    root: { header: { id: 'root' }, events: [userMsg(0, 'do not touch prod'), assistant(1, 'ok')] },
    sub: { header: { id: 'sub', parentSession: 'root', delegationDepth: 1 }, events: [agentMessage(0, 'dispatch prod', 'root'), toolCall(1, 'pwsh', { command: 'ls prod' }), toolResult(2, 1, 'prod files'), userMsg(3, 'after cut')] },
  };
  const host = fakeHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const tools = createHistoryTools({ chain: { current: 'sub', parent: 'root', root: 'root' }, reader, cutSeq: 2 });
  assert.deepEqual(tools.tools.map((tool) => tool.name), ['history_search', 'history_page']);
  const current = await tools.execute('history_search', { query: 'prod', scope: 'current' });
  assert.equal(current.status, 'ok');
  assert.deepEqual(current.hits.map((hit) => hit.seq), [0, 1, 2], '固定切点：切点后的消息不混入');
  assert.equal(current.hits[0].category, 'task-context');
  assert.equal(current.hits[1].category, 'tool-evidence');
  assert.match(current.hits[1].excerpt, /prod/u);
  const root = await tools.execute('history_search', { query: 'PROD', scope: 'root', limit: 5 });
  assert.equal(root.status, 'ok');
  assert.equal(root.hits[0].seq, 0);
  assert.equal(root.hits[0].source, 'user');
  assert.equal((await tools.execute('history_search', { query: 'nothing-here', scope: 'root' })).status, 'empty');
  assert.equal((await tools.execute('history_search', { query: 'prod', scope: 'parent', limit: 50 })).status, 'ok', 'parent 与 root 同一会话');
  assert.equal((await tools.execute('history_search', { query: 'x', scope: 'main' })).code, 'SCOPE_UNAVAILABLE');
  assert.equal((await tools.execute('history_search', { query: '', scope: 'current' })).code, 'INVALID_QUERY');
  assert.equal((await tools.execute('history_search', { query: 'y'.repeat(300), scope: 'current' })).code, 'INVALID_QUERY');
  const page = await tools.execute('history_page', { scope: 'current', maxMessages: 2 });
  assert.equal(page.status, 'ok');
  assert.equal(page.cutSeq, 2);
  assert.deepEqual(page.events.map((event) => event.seq), [0, 1, 2], '两条消息连同其间的工具调用一起返回');
  assert.equal(page.hasMore, false);
  const one = await tools.execute('history_page', { scope: 'current', maxMessages: 1 });
  assert.deepEqual(one.events.map((event) => event.seq), [2]);
  assert.equal(one.hasMore, true);
  const older = await tools.execute('history_page', { scope: 'current', beforeSeq: one.seqRange[0], maxMessages: 10 });
  assert.deepEqual(older.events.map((event) => event.seq), [0, 1]);
  assert.equal(older.hasMore, false);
  assert.equal((await tools.execute('history_page', { scope: 'current', beforeSeq: 4 })).code, 'BEYOND_CUT', '只能向更早翻页，不能读取切点之后');
  assert.equal((await tools.execute('history_page', { scope: 'parent', maxMessages: 3 })).status, 'ok');
  const controller = new AbortController();
  controller.abort();
  const cancelled = createHistoryTools({ chain: { current: 'sub', root: 'root' }, reader, cutSeq: 2, signal: controller.signal });
  assert.equal((await cancelled.execute('history_search', { query: 'prod', scope: 'current' })).status, 'cancelled');
  assert.equal((await cancelled.execute('history_page', { scope: 'current' })).status, 'cancelled');
  const timedOut = createHistoryTools({ chain: { current: 'sub', root: 'root' }, reader, cutSeq: 2, deadline: () => -1 });
  assert.equal((await timedOut.execute('history_search', { query: 'prod', scope: 'current' })).status, 'timeout');
  const unavailable = createHistoryTools({ chain: { current: 'zz', root: 'zz' }, reader, cutSeq: 1 });
  assert.equal((await unavailable.execute('history_search', { query: 'x', scope: 'root' })).status, 'unavailable');
  assert.equal((await unavailable.execute('history_page', { scope: 'root' })).status, 'unavailable');
  assert.equal((await tools.execute('run_shell', {})).code, 'UNKNOWN_TOOL');
  assert.equal(tools.state.searches, 4, '无效查询与不可用范围不计入已执行搜索');
  assert.ok(tools.state.pages >= 4);
});

test('ISS-619：history_page 按 eventSeq／offset／maxChars 分段读取单条事件——中段与结尾都取到，段间无重叠无缺口；短消息一段读完', async () => {
  const segments = Array.from({ length: 900 }, (_, index) => `段${String(index).padStart(3, '0')}:${'x'.repeat(8)}`);
  const body = segments.join('\n');
  const middleMarker = segments[540];
  const tailMarker = segments.at(-1);
  assert.ok(body.length > 4000, `正文 ${body.length} 字符`);
  assert.ok(body.indexOf(middleMarker) > body.length * 0.5, '中段标记位于 60% 附近');
  const sessions = { s1: { header: { id: 's1' }, events: [userMsg(0, 'short'), userMsg(1, body)] } };
  const host = fakeHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const tools = createHistoryTools({ chain: { current: 's1' }, reader, cutSeq: 1 });
  const total = body.length;
  const maxChars = Math.ceil(total / 3);
  const chunks = [];
  let offset = 0;
  for (let index = 0; index < 3; index += 1) {
    const part = await tools.execute('history_page', { scope: 'current', eventSeq: 1, offset, maxChars });
    assert.equal(part.status, 'ok');
    assert.equal(part.eventSeq, 1);
    assert.equal(part.total, total, '每次都给出总长度');
    assert.equal(part.offset, offset);
    assert.equal(part.chars, part.text.length);
    assert.deepEqual(part.seqRange, [1, 1]);
    chunks.push(part.text);
    if (part.hasMore) {
      assert.equal(part.truncated, true);
      assert.equal(part.nextOffset, offset + part.chars, '下一段起点紧接本段末尾');
      offset = part.nextOffset;
    } else {
      assert.equal(part.truncated, false);
      assert.equal(part.nextOffset, undefined, '末段没有下一段起点');
    }
  }
  assert.equal(chunks.join(''), body, '三段拼回全文：段间无重叠、无缺口');
  assert.equal(chunks[0], body.slice(0, maxChars));
  assert.ok(chunks[1].includes(middleMarker), '超长消息 60% 位置的中段可读');
  assert.ok(chunks[2].includes(tailMarker), '结尾可读');
  // 不先读开头也能直接从中段取：偏移直接作用在该事件正文上。
  const middleOffset = body.indexOf(middleMarker);
  const fromMiddle = await tools.execute('history_page', { scope: 'current', eventSeq: 1, offset: middleOffset, maxChars: middleMarker.length });
  assert.equal(fromMiddle.text, middleMarker);
  // 短消息一段读完。
  const short = await tools.execute('history_page', { scope: 'current', eventSeq: 0, maxChars: 1000 });
  assert.equal(short.status, 'ok');
  assert.equal(short.text, 'short');
  assert.equal(short.total, 5);
  assert.equal(short.hasMore, false);
  assert.equal(short.nextOffset, undefined);
});

test('ISS-619：单条正文读取的序号、偏移、分段长度与不可读位置返回稳定错误，不抛异常', async () => {
  const sessions = { s1: { header: { id: 's1' }, events: [userMsg(0, 'hello'), userMsg(1, 'x'.repeat(5000)), userMsg(2, 'after cut')] } };
  const host = fakeHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const tools = createHistoryTools({ chain: { current: 's1' }, reader, cutSeq: 1 });
  for (const eventSeq of [-1, 1.5, '1', null]) {
    const result = await tools.execute('history_page', { scope: 'current', eventSeq });
    assert.equal(result.status, 'error', `eventSeq=${String(eventSeq)}`);
    assert.equal(result.code, 'INVALID_EVENT_SEQ', `eventSeq=${String(eventSeq)}`);
  }
  for (const offset of [-1, 1.5, '0', null]) {
    const result = await tools.execute('history_page', { scope: 'current', eventSeq: 1, offset });
    assert.equal(result.status, 'error', `offset=${String(offset)}`);
    assert.equal(result.code, 'INVALID_TEXT_OFFSET', `offset=${String(offset)}`);
  }
  const beyond = await tools.execute('history_page', { scope: 'current', eventSeq: 1, offset: 5000 });
  assert.equal(beyond.code, 'INVALID_TEXT_OFFSET', '偏移到达正文长度即越界');
  assert.equal(beyond.total, 5000, '越界错误带总长度');
  for (const maxChars of [0, -3, 1.5, '10', HISTORY_TEXT_MAX_CHARS + 1]) {
    const result = await tools.execute('history_page', { scope: 'current', eventSeq: 1, maxChars });
    assert.equal(result.status, 'error', `maxChars=${String(maxChars)}`);
    assert.equal(result.code, 'INVALID_MAX_CHARS', `maxChars=${String(maxChars)}`);
  }
  // 当前会话的固定切点之后不读。
  const pastCut = await tools.execute('history_page', { scope: 'current', eventSeq: 2 });
  assert.equal(pastCut.status, 'error');
  assert.equal(pastCut.code, 'BEYOND_CUT');
  // 序号不存在（跳号／被压缩）：稳定错误，不当作空正文继续读。
  const holedHost = fakeHost({ root: { header: { id: 'root' }, events: [userMsg(0, 'first'), userMsg(2, 'third')] } });
  const holed = createHistoryTools({
    chain: { current: 'root', root: 'root' },
    reader: createSessionReader({ sessionQuery: holedHost.sessionQuery, sessionController: holedHost.sessionController }),
    cutSeq: 2,
  });
  const missing = await holed.execute('history_page', { scope: 'root', eventSeq: 1 });
  assert.equal(missing.status, 'error');
  assert.equal(missing.code, 'EVENT_NOT_FOUND');
  assert.equal(missing.text, undefined, '找不到正文时不返回伪造内容');
  // 不在会话链中的范围照旧返回 SCOPE_UNAVAILABLE。
  assert.equal((await tools.execute('history_page', { scope: 'parent', eventSeq: 0 })).code, 'SCOPE_UNAVAILABLE');
  // 取消与到点分别返回状态，不抛异常。
  const controller = new AbortController();
  controller.abort();
  const cancelled = createHistoryTools({ chain: { current: 's1' }, reader, cutSeq: 1, signal: controller.signal });
  assert.equal((await cancelled.execute('history_page', { scope: 'current', eventSeq: 0 })).status, 'cancelled');
  const timedOut = createHistoryTools({ chain: { current: 's1' }, reader, cutSeq: 1, deadline: () => -1 });
  assert.equal((await timedOut.execute('history_page', { scope: 'current', eventSeq: 0 })).status, 'timeout');
});

test('ISS-619：分段读取直接按位置取源事件——不依赖材料预览、先前摘录或观察缓存', async () => {
  const body = `${'A'.repeat(3600)}MID-MARK${'B'.repeat(2376)}TAIL-MARK`;
  const sessions = { s1: { header: { id: 's1' }, events: [userMsg(0, body)] } };
  const host = fakeHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const tools = createHistoryTools({ chain: { current: 's1' }, reader, cutSeq: 0 });
  // 没有先调用 history_page/history_search，也没有任何摘录/预览：直接读 60% 之后的中段与结尾。
  const middleOffset = body.indexOf('MID-MARK');
  assert.ok(middleOffset > 0.5 * body.length);
  const middle = await tools.execute('history_page', { scope: 'current', eventSeq: 0, offset: middleOffset, maxChars: 8 });
  assert.equal(middle.text, 'MID-MARK');
  assert.equal(middle.total, body.length);
  const tail = await tools.execute('history_page', { scope: 'current', eventSeq: 0, offset: body.indexOf('TAIL-MARK'), maxChars: 9 });
  assert.equal(tail.text, 'TAIL-MARK', '结尾也按位置读取');
  // 清掉观察缓存（模拟缓存淘汰）后，同一位置仍从来源取回同一正文。
  reader.observations.clear();
  const again = await tools.execute('history_page', { scope: 'current', eventSeq: 0, offset: middleOffset, maxChars: 8 });
  assert.equal(again.text, middle.text);
  assert.equal(again.total, middle.total);
  // 只有分页通道、没有会话观察接口时同样可分段读：不依赖观察缓存。
  const pageOnly = createSessionReader({
    sessionController: host.sessionController,
    sessionQuery: { readTitleSnapshot: async (id) => ({ session: { id } }) },
  });
  const sourceTools = createHistoryTools({ chain: { current: 's1' }, reader: pageOnly, cutSeq: 0 });
  const viaPage = await sourceTools.execute('history_page', { scope: 'current', eventSeq: 0, offset: 0, maxChars: 10 });
  assert.equal(viaPage.status, 'ok');
  assert.equal(viaPage.total, body.length);
  assert.equal(viaPage.text, body.slice(0, 10));
  assert.equal(pageOnly.observations.size, 0, '分段读取不新开也不依赖观察缓存');
});

// ── 变化复核 ─────────────────────────────────────────────────────────────

test('变化复核：切点后新增用户消息/派单/摘要或 inbox 待处理输入才算相关变化；无关流水不算；读取失败记不完整', async () => {
  const events = [userMsg(0, 'task'), toolCall(1, 'pwsh', { command: 'ls' }), toolResult(2, 1, 'out')];
  let cursor = 2;
  const sessions = { s1: { header: { id: 's1', parentSession: 'root' }, events: () => events.slice(0, cursor + 1) }, root: { header: { id: 'root' }, events: () => rootEvents.slice(0, rootCursor + 1) } };
  let rootEvents = [userMsg(0, 'root task')];
  let rootCursor = 0;
  const host = fakeHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const requester = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1', { sessionInfo: { kind: 'subagent', parentSession: 'root', delegationDepth: 1 } }), cfg: {}, reader, agent: requester });
  assert.equal(materials.cutSeq, 2);
  // 同一 reader 内初始观察是固定切面；变化复核用 fresh 观察读取最新日志。
  const freshReader = () => reader;
  assert.equal((await detectChanges({ materials, reader: freshReader(), agent: requester })).changed, false);
  cursor = 4;
  events.push(assistant(3, 'x'), toolResult(4, 1, 'out2'));
  assert.equal((await detectChanges({ materials, reader: freshReader(), agent: requester })).changed, false, '工具流水不是相关变化');
  cursor = 5;
  events.push(userMsg(5, 'actually, stop'));
  const changed = await detectChanges({ materials, reader: freshReader(), agent: requester });
  assert.equal(changed.changed, true);
  assert.deepEqual(changed.relevant.map((item) => `${item.role}:${item.seq}:${item.category}`), ['current:5:user-authority']);
  assert.equal(changed.incomplete, false);
  rootCursor = 1;
  rootEvents.push(agentMessage(1, 'new dispatch', 'root'));
  const parentChanged = await detectChanges({ materials, reader: freshReader(), agent: requester });
  assert.equal(parentChanged.changed, true);
  assert.equal(parentChanged.relevant.some((item) => item.role === 'parent'), true);
  const inbox = await detectChanges({ materials, reader: freshReader(), agent: { inbox: { nextTurn: [], nextStep: [{ role: 'user', content: [{ type: 'text', text: 'pending' }], source: { kind: 'user', rpcId: 'r' } }] } } });
  assert.equal(inbox.changed, true);
  assert.equal(inbox.inbox[0].target, 'nextStep');
  const controller = new AbortController();
  controller.abort();
  const cancelled = await detectChanges({ materials, reader: freshReader(), signal: controller.signal });
  assert.equal(cancelled.changed, false);
  assert.equal(cancelled.incomplete, true);
  const broken = await detectChanges({ materials: { ...materials, sessionId: 'gone' }, reader: freshReader() });
  assert.equal(broken.incomplete, true);
  assert.match(broken.reason, /unreadable|not found/u);
});

test('变化复核：页游标在审查期间推进时重新探测切点并读取，不把一次竞争判成不可读', async () => {
  const latest = 40;
  const events = [
    userMsg(39, 'initial task'),
    assistant(40, 'late assistant output'),
  ];
  let pageCalls = 0;
  const page = async ({ throughSeq }) => {
    pageCalls += 1;
    if (throughSeq !== Number.MAX_SAFE_INTEGER && throughSeq < latest) {
      throw new Error(`session page through seq ${throughSeq} is past cursor ${latest}`);
    }
    const selected = events.filter((event) => event.seq <= Math.min(throughSeq, latest));
    return { records: selected.map((event) => ({ type: 'event', event })), hasMore: false };
  };
  const reader = createSessionReader({
    sessionQuery: { observeSession: async () => ({ header: { id: 's1' }, events, cursor: 39 }) },
    sessionController: { page },
  });
  const materials = { sessionId: 's1', cutSeq: 39, chain: {}, materialStatus: { sources: [], omissions: [], summaries: [], pendingInput: { nextTurn: 0, nextStep: 0 } } };
  const agent = { session: { id: 's1', seq: 39, header: { id: 's1' } }, inbox: { nextTurn: [], nextStep: [] } };
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.incomplete, false);
  assert.equal(changes.changed, false, '迟到的助手输出不是相关变化');
  assert.ok(pageCalls >= 2, '先按旧游标失败，再按刷新后的游标重读');
  assert.equal(reader.failures.length, 0, '游标竞争在读取层被吸收，不留失败记录');
});

test('变化复核：宿主 Session.seq 是日志长度时，throughSeq 取最后事件 seq 而不是长度', async () => {
  // 宿主语义：24 条事件 seq 0—23，Session.seq=24；page 的 throughSeq 只能是最后事件 seq 23。
  const events = Array.from({ length: 24 }, (_, seq) => (seq % 2 === 0 ? userMsg(seq, `task ${seq}`) : assistant(seq, `out ${seq}`)));
  const page = async ({ throughSeq }) => {
    if (throughSeq > 23) throw new Error(`session page through seq ${throughSeq} is past cursor 23`);
    return { records: events.filter((event) => event.seq <= throughSeq).map((event) => ({ type: 'event', event })), hasMore: false };
  };
  const reader = createSessionReader({
    sessionQuery: { observeSession: async () => ({ header: { id: 's1' }, events, cursor: 23 }) },
    sessionController: { page },
  });
  const materials = { sessionId: 's1', cutSeq: 23, chain: {}, materialStatus: { sources: [], omissions: [], summaries: [], pendingInput: { nextTurn: 0, nextStep: 0 } } };
  const agent = { session: { id: 's1', seq: 24, header: { id: 's1' } }, inbox: { nextTurn: [], nextStep: [] } };
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.incomplete, false);
  assert.equal(changes.changed, false);
  assert.equal(reader.failures.length, 0);
});

test('变化复核：无 sessionController 时读取新鲜观察，不被装配期固定切面掩盖新增撤销（ISS-587/592）', async () => {
  const events = [userMsg(0, 'task')];
  let cursor = 0;
  const sessions = { s1: { header: { id: 's1' }, events: () => events.slice(0, cursor + 1) } };
  const host = fakeHost(sessions, { withController: false });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: undefined });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  assert.equal((await detectChanges({ materials, reader, agent })).changed, false);
  cursor = 1;
  events.push(userMsg(1, 'actually stop and keep the files'));
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.incomplete, false);
  assert.equal(changes.changed, true, '无分页通道也必须看到切点之后的新撤销');
  assert.deepEqual(changes.relevant.map((item) => `${item.role}:${item.seq}`), ['current:1']);
});

test('ISS-587：子代理当前会话复核必须用 durable parent 地址分页，不使用 kind=session', async () => {
  const events = [userMsg(0, 'task')];
  const header = { id: 'child', parentSession: 'root', origin: 'subagent' };
  const pages = [];
  const host = {
    sessionQuery: {
      observeSession: async (id) => ({
        header: id === 'child' ? header : { id },
        events: id === 'child' ? events.slice() : [],
        cursor: id === 'child' ? events.at(-1)?.seq ?? -1 : -1,
        projections: { values: { inbox: { 'next-turn': [], 'next-step': [] } } },
        [Symbol.dispose]() {},
      }),
      readTitleSnapshot: async (id) => ({ session: id === 'child' ? header : { id } }),
    },
    sessionController: {
      page: async (request) => {
        pages.push(request.address);
        if (request.address.kind === 'session' && request.address.sessionId === 'child') {
          throw new Error('subagent Sessions require their durable parent address');
        }
        const selected = events.filter((event) => event.seq <= request.throughSeq);
        return { records: selected.map((event) => ({ type: 'event', event })), hasMore: false };
      },
    },
  };
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { session: { id: 'child', seq: 1, header }, inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('child', { sessionInfo: { kind: 'subagent', parentSession: 'root', delegationDepth: 1 } }), cfg: {}, reader, agent });
  events.push(userMsg(1, 'revoke the delegation'));
  agent.session.seq = 2;
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.incomplete, false);
  assert.equal(changes.changed, true, '子代理新增撤销必须被复核看到');
  assert.ok(pages.some((address) => address.kind === 'subagent' && address.parentSessionId === 'root' && address.childSessionId === 'child'), '分页使用 durable parent 地址');
  assert.equal(pages.some((address) => address.kind === 'session' && address.sessionId === 'child'), false, '不对子代理使用 kind=session 分页');
});

test('ISS-587：子代理 header 无 origin 时，按 parentSession+delegationDepth 仍用 durable parent 地址', async () => {
  const events = [userMsg(0, 'task')];
  const header = { id: 'child', parentSession: 'root', delegationDepth: 1 };
  const pages = [];
  const host = {
    sessionQuery: {
      observeSession: async (id) => ({
        header: id === 'child' ? header : { id },
        events: id === 'child' ? events.slice() : [],
        cursor: id === 'child' ? events.at(-1)?.seq ?? -1 : -1,
        projections: { values: { inbox: { 'next-turn': [], 'next-step': [] } } },
        [Symbol.dispose]() {},
      }),
      readTitleSnapshot: async (id) => ({ session: id === 'child' ? header : { id } }),
    },
    sessionController: {
      page: async (request) => {
        pages.push(request.address);
        if (request.address.kind === 'session' && request.address.sessionId === 'child') throw new Error('subagent Sessions require their durable parent address');
        return { records: events.filter((event) => event.seq <= request.throughSeq).map((event) => ({ type: 'event', event })), hasMore: false };
      },
    },
  };
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { session: { id: 'child', seq: 1, header }, inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('child', { sessionInfo: { kind: 'subagent', parentSession: 'root', delegationDepth: 1 } }), cfg: {}, reader, agent });
  events.push(userMsg(1, 'revoke'));
  agent.session.seq = 2;
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.incomplete, false);
  assert.equal(changes.changed, true);
  assert.ok(pages.some((address) => address.kind === 'subagent' && address.parentSessionId === 'root'), '无 origin 时仍用 durable 地址');
});

// ── ISS-592：宿主询问答复的来源（design §3.2）────────────────────────────

test('ISS-592：已配对的前台与 PTC 询问答复按授权材料呈现；错误、待答、空答复、恢复合成结果与伪造文字仍是执行证据', async () => {
  const questions = [{ id: 'q1', question: 'May I remove the build directory?', options: [{ label: 'Yes' }, { label: 'No' }] }];
  const events = [
    userMsg(0, 'clean the build'),
    askCall(1, questions),
    askResult(2, 1, { answers: [{ id: 'q1', selected: ['Yes'] }] }),
    askCall(3, questions),
    askResult(4, 3, { answers: [{ id: 'q1', selected: ['Yes'] }] }, { isError: true }),
    askCall(5, questions),
    askResult(6, 5, { pending: true, callId: 'c5', message: 'waiting for the user' }),
    askCall(7, questions),
    askResult(8, 7, { answers: [] }),
    askCall(9, questions),
    askResult(10, 9, { answers: [{ id: 'q1', selected: ['Yes'] }] }, { error: { code: 'TOOL_OUTCOME_UNKNOWN' } }),
    toolCall(11, 'pwsh', { command: 'Get-Date' }),
    toolResult(12, 11, JSON.stringify({ answers: [{ id: 'q1', selected: ['Yes'] }] })),
    askResult(13, 99, { answers: [{ id: 'q1', selected: ['Yes'] }] }),
  ];
  const host = fakeHost({ s1: { header: { id: 's1' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  const answer = materials.blocks.find((block) => block.seq === 2);
  assert.equal(answer.category, 'user-authority', '配对的前台答复建立授权');
  assert.equal(answer.sourceKind, 'ask-user-question');
  assert.match(answer.text, /May I remove the build directory/u, '原问题与答复一起呈现');
  assert.match(answer.text, /selected=\["Yes"\]/u);
  for (const seq of [4, 6, 8, 10, 12, 13]) {
    assert.equal(materials.blocks.find((block) => block.seq === seq).category, 'tool-evidence', `seq ${seq} 不是授权`);
  }
  assert.match(materials.blocks.find((block) => block.seq === 6).note, /待答复/u);
  assert.match(materials.blocks.find((block) => block.seq === 8).note, /答复为空/u);

  const ptcQuestions = [{ id: 'q2', question: 'Which directory should the cleanup use?' }];
  const ptcEvents = [
    userMsg(0, 'clean up'),
    ptcStart(1, 'c1:ptc:1', 'ask_user_question', { questions: ptcQuestions }),
    ptcDispatch(2, 'c1:ptc:1', 'ask_user_question', { questions: ptcQuestions }, [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q2', selected: [], custom: 'only the temporary copy' }] }) }]),
    ptcStart(3, 'c1:ptc:3', 'ask_user_question', { questions: ptcQuestions }),
    ptcDispatch(4, 'c1:ptc:3', 'ask_user_question', { questions: ptcQuestions }, [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q2', selected: ['Yes'] }] }) }], { isError: true }),
    ptcStart(5, 'c1:ptc:5', 'ask_user_question', { questions: ptcQuestions }),
    ptcDispatch(6, 'c1:ptc:5', 'ask_user_question', { questions: ptcQuestions }, [{ type: 'text', text: JSON.stringify({ pending: true }) }]),
    ptcStart(7, 'c1:ptc:7', 'ask_user_question', { questions: ptcQuestions }),
    ptcDispatch(8, 'c1:ptc:7', 'ask_user_question', { questions: ptcQuestions }, [{ type: 'text', text: JSON.stringify({ answers: [] }) }]),
    ptcStart(9, 'c1:ptc:9', 'ask_user_question', { questions: ptcQuestions }),
    ptcDispatch(10, 'c1:ptc:9', 'ask_user_question', { questions: ptcQuestions }, [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q2', selected: ['Yes'] }] }) }], { error: { code: 'TOOL_OUTCOME_UNKNOWN' } }),
    ptcDispatch(11, 'c1:ptc:11', 'pwsh', { command: 'Get-Date' }, [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q2', selected: ['Yes'] }] }) }]),
    ptcDispatch(12, 'c1:ptc:12', 'ask_user_question', { questions: ptcQuestions }, [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q2', selected: ['Yes'] }] }) }]),
  ];
  const ptcHost = fakeHost({ s2: { header: { id: 's2' }, events: ptcEvents } });
  const ptcReader = createSessionReader({ sessionQuery: ptcHost.sessionQuery, sessionController: ptcHost.sessionController });
  const ptcMaterials = await assembleContext({ binding: bindingOf('s2'), cfg: {}, reader: ptcReader, agent });
  const ptcAnswer = ptcMaterials.blocks.find((block) => block.seq === 2);
  assert.equal(ptcAnswer.category, 'user-authority', 'PTC 内层已配对答复建立授权');
  assert.equal(ptcAnswer.sourceKind, 'ask-user-question');
  assert.match(ptcAnswer.text, /Which directory/u);
  assert.match(ptcAnswer.text, /only the temporary copy/u);
  for (const seq of [4, 6, 8, 10, 11, 12]) {
    const block = ptcMaterials.blocks.find((entry) => entry.seq === seq);
    if (block !== undefined) assert.equal(block.category, 'tool-evidence', `PTC seq ${seq} 不是授权`);
  }
  assert.match(ptcMaterials.blocks.find((block) => block.seq === 6).note, /待答复/u);
  assert.match(ptcMaterials.blocks.find((block) => block.seq === 8).note, /答复为空/u);
});

test('ISS-592：userQuestions.settled 同 callId 时以投影最终答复为准；空答复不建立授权；晚到答复与原问题一起呈现', async () => {
  const questions = [{ id: 'q1', question: 'Proceed with the release?', options: [{ label: 'Yes' }, { label: 'No' }] }];
  const events = [
    userMsg(0, 'release it'),
    askCall(1, questions),
    askResult(2, 1, { answers: [{ id: 'q1', selected: ['Yes'] }] }),
    askCall(3, questions),
    askResult(4, 3, { answers: [{ id: 'q1', selected: ['Yes'] }] }),
  ];
  const host = fakeHost({
    s1: {
      header: { id: 's1' },
      events,
      userQuestions: {
        active: [],
        settled: [
          { callId: 'c1', answers: [{ id: 'q1', selected: ['No'] }] },
          { callId: 'c3', answers: [] },
        ],
      },
    },
  });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  const settled = materials.blocks.find((block) => block.seq === 2);
  assert.equal(settled.category, 'user-authority');
  assert.equal(settled.sourceKind, 'ask-user-question-projection');
  assert.match(settled.text, /selected=\["No"\]/u, '以投影记录的最终答复为准');
  assert.doesNotMatch(settled.text, /selected=\["Yes"\]/u);
  const empty = materials.blocks.find((block) => block.seq === 4);
  assert.equal(empty.category, 'tool-evidence', '投影说已结束但没有答复，不是授权');
  assert.match(empty.note, /没有答复/u);

  const replyEvents = [userMsg(0, 'prepare the release'), askCall(1, questions), reply(2, '批准，仅限临时副本')];
  const replyHost = fakeHost({ s3: { header: { id: 's3' }, events: replyEvents } });
  const replyReader = createSessionReader({ sessionQuery: replyHost.sessionQuery, sessionController: replyHost.sessionController });
  const replyMaterials = await assembleContext({ binding: bindingOf('s3'), cfg: {}, reader: replyReader, agent });
  const late = replyMaterials.blocks.find((block) => block.seq === 2);
  assert.equal(late.category, 'user-authority');
  assert.match(late.text, /Proceed with the release/u, '晚到答复与原问题配对');
  assert.match(late.text, /user-question-reply/u, '标明用户来源标记');
});

test('ISS-592：PTC 内层询问的晚到答复仍结合 start 的原问题呈现', async () => {
  const questions = [{ id: 'q1', question: 'Proceed with the PTC release?', options: [{ label: 'Yes' }, { label: 'No' }] }];
  const lateReply = (seq, callId, text) => ({
    type: 'user/message', seq, time: nextTime(),
    data: { message: { id: `q${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user-question-reply', callId, outcome: 'answered' } } },
    surfaceOp: 'append',
  });
  const events = [
    userMsg(0, 'prepare the PTC release'),
    ptcStart(1, 'c1:ptc:1', 'ask_user_question', { questions }),
    ptcDispatch(2, 'c1:ptc:1', 'ask_user_question', { questions }, [{ type: 'text', text: JSON.stringify({ pending: true }) }]),
    lateReply(3, 'c1:ptc:1', '批准，仅限 PTC 临时副本'),
  ];
  const host = fakeHost({ s4: { header: { id: 's4' }, events } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s4'), cfg: {}, reader, agent });
  const late = materials.blocks.find((block) => block.seq === 3);
  assert.equal(late.category, 'user-authority');
  assert.match(late.text, /Proceed with the PTC release/u, 'PTC 晚到答复必须结合 start 的原问题');
  assert.match(late.text, /user-question-reply/u);
});

test('ISS-592：切点之后到达的已配对询问答复是相关变化，触发重新判断而不是当作普通工具流水', async () => {
  const questions = [{ id: 'q1', question: 'Allow the cleanup?', options: [{ label: 'Yes' }, { label: 'No' }] }];
  const events = [userMsg(0, 'clean the build'), askCall(1, questions)];
  const host = fakeHost({ s1: { header: { id: 's1' }, events: () => events.slice() } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  assert.equal(materials.cutSeq, 1);
  events.push(askResult(2, 1, { answers: [{ id: 'q1', selected: ['Yes'] }] }));
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.changed, true);
  assert.equal(changes.incomplete, false);
  assert.ok(changes.relevant.some((item) => item.seq === 2 && item.category === 'user-authority'), JSON.stringify(changes.relevant));
});

test('ISS-592：存活祖先与当前会话可用 sessionProjections.stateOf 补足 userQuestions 最终答复', async () => {
  const questions = [{ id: 'q1', question: 'Proceed with the release?', options: [{ label: 'Yes' }, { label: 'No' }] }];
  const settledView = { active: [], settled: [{ callId: 'c1', answers: [{ id: 'q1', selected: ['No'] }] }] };
  // 存活根代理：材料走 page，不另开观察；投影来自 stateOf(agent.session, 'userQuestions')。
  const rootSession = { id: 'root', header: { id: 'root' } };
  const rootAgent = { session: rootSession, inbox: { nextTurn: [], nextStep: [] } };
  const rootEvents = [userMsg(0, 'root delegation'), askCall(1, questions), askResult(2, 1, { answers: [{ id: 'q1', selected: ['Yes'] }] })];
  const host = fakeHost({
    child: { header: { id: 'child', parentSession: 'root' }, events: [userMsg(0, 'child task')] },
    root: { header: { id: 'root' }, events: rootEvents },
  });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const sessionProjections = {
    stateOf: (session, key) => (key === 'userQuestions' && session?.id === 'root' ? { timed: true, questions: settledView } : undefined),
  };
  const materials = await assembleContext({
    binding: bindingOf('child', { sessionInfo: { kind: 'subagent', parentSession: 'root', delegationDepth: 1 } }),
    cfg: {},
    reader,
    agent: { inbox: { nextTurn: [], nextStep: [] } },
    agents: { get: (id) => (id === 'root' ? rootAgent : undefined) },
    sessionProjections,
  });
  const ancestorAnswer = materials.blocks.find((block) => block.sessionId === 'root' && block.seq === 2);
  assert.equal(ancestorAnswer.category, 'user-authority');
  assert.equal(ancestorAnswer.sourceKind, 'ask-user-question-projection');
  assert.match(ancestorAnswer.text, /selected=\["No"\]/u, '以 stateOf 的最终答复为准');

  // 当前会话观察投影缺失时，同样用 stateOf 补足。
  const currentSessions = { s1: { header: { id: 's1' }, events: [userMsg(0, 'clean the build'), askCall(1, questions)] } };
  const currentHost = fakeHost(currentSessions, { projections: false });
  const currentReader = createSessionReader({ sessionQuery: currentHost.sessionQuery, sessionController: currentHost.sessionController });
  const currentAgent = { session: { id: 's1', header: { id: 's1' } }, inbox: { nextTurn: [], nextStep: [] } };
  const currentMaterials = await assembleContext({
    binding: bindingOf('s1'),
    cfg: {},
    reader: currentReader,
    agent: currentAgent,
    sessionProjections: { stateOf: () => undefined },
  });
  assert.equal(currentMaterials.cutSeq, 1);
  // 切点之后到达的答复：事件载荷写 Yes，投影记录最终答复为 No，按投影呈现。
  currentSessions.s1.events.push(askResult(2, 1, { answers: [{ id: 'q1', selected: ['Yes'] }] }));
  const changes = await detectChanges({
    materials: currentMaterials,
    reader: currentReader,
    agent: currentAgent,
    sessionProjections: { stateOf: (session, key) => (key === 'userQuestions' && session?.id === 's1' ? { timed: true, questions: settledView } : undefined) },
  });
  assert.equal(changes.changed, true);
  const answerChange = changes.relevant.find((item) => item.seq === 2);
  assert.equal(answerChange.category, 'user-authority');
  assert.match(answerChange.text, /selected=\["No"\]/u, '变化复核也以投影最终答复为准');
});

// ── ISS-588：待处理输入快照比对（design §3.8 第 2 步）────────────────────

test('ISS-588：初装配已呈现的排队消息按标识与内容哈希记入快照；未变不算变化，新增或同标识正文替换才算', async () => {
  const events = [userMsg(0, 'maintain the repo')];
  const host = fakeHost({ s1: { header: { id: 's1' }, events: () => events.slice() } });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const queued = { id: 'p1', role: 'user', content: [{ type: 'text', text: 'also update the docs' }], source: { kind: 'user', rpcId: 'r9' } };
  const inboxWith = (messages, target = 'nextTurn') => ({ inbox: { nextTurn: target === 'nextTurn' ? messages : [], nextStep: target === 'nextStep' ? messages : [] } });
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent: inboxWith([queued]) });
  assert.equal(materials.materialStatus.pendingSnapshot.length, 1);
  assert.equal(materials.materialStatus.pendingSnapshot[0].id, 'p1');
  assert.equal(materials.materialStatus.pendingSnapshot[0].target, 'nextTurn');
  assert.equal(materials.materialStatus.pendingSnapshot[0].contentHash, hashText('also update the docs'));
  const unchanged = await detectChanges({ materials, reader, agent: inboxWith([queued]) });
  assert.equal(unchanged.changed, false, '同一消息保持排队不是新变化');
  assert.equal(unchanged.incomplete, false);
  const replaced = await detectChanges({
    materials,
    reader,
    agent: inboxWith([{ ...queued, content: [{ type: 'text', text: 'instead, revert the docs change' }] }]),
  });
  assert.equal(replaced.changed, true, '同标识正文被替换按更正处理');
  assert.equal(replaced.inbox[0].replaced, true);
  const added = await detectChanges({ materials, reader, agent: inboxWith([queued, { ...queued, id: 'p2', content: [{ type: 'text', text: 'one more restriction' }] }]) });
  assert.equal(added.changed, true);
  assert.equal(added.inbox[0].id, 'p2');

  const anonymous = { role: 'user', content: [{ type: 'text', text: 'queued without host id' }], source: { kind: 'user', rpcId: 'r10' } };
  const anonymousMaterials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent: inboxWith([anonymous]) });
  assert.equal(anonymousMaterials.materialStatus.pendingSnapshot[0].id, undefined);
  assert.match(anonymousMaterials.materialStatus.pendingSnapshot[0].key, /^anon:user:/u);
  assert.equal((await detectChanges({ materials: anonymousMaterials, reader, agent: inboxWith([anonymous]) })).changed, false);
  assert.equal((await detectChanges({
    materials: anonymousMaterials,
    reader,
    agent: inboxWith([{ ...anonymous, content: [{ type: 'text', text: 'queued without host id, changed' }] }]),
  })).changed, true, '缺标识时正文变化按新增/更正处理');
});

// ── ISS-587：根与祖先来源的变化复核（design §3.8）────────────────────────

/** 建根→父→子三层委派；返回可变会话、观察失败集合与已装配材料。 */
async function delegationFixture({ withAgents = false } = {}) {
  const rootEvents = [userMsg(0, 'root delegation: clean the build')];
  const parentEvents = [agentMessage(0, 'dispatch: clean dist only', 'root')];
  const childEvents = [userMsg(0, 'child task'), toolCall(1, 'pwsh', { command: 'ls dist' })];
  const sessions = {
    child: { header: { id: 'child', parentSession: 'parent', delegationDepth: 2, origin: 'subagent' }, events: childEvents, inbox: { 'next-turn': [], 'next-step': [] } },
    parent: { header: { id: 'parent', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: parentEvents, inbox: { 'next-turn': [], 'next-step': [] } },
    root: { header: { id: 'root' }, events: rootEvents, inbox: { 'next-turn': [], 'next-step': [] } },
  };
  const observeFails = [];
  const host = fakeHost(sessions, { observeFails });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const childAgent = { inbox: { nextTurn: [], nextStep: [] } };
  const rootAgent = { inbox: { nextTurn: [], nextStep: [] } };
  const parentAgent = { inbox: { nextTurn: [], nextStep: [] } };
  const agents = withAgents
    ? { get: (id) => (id === 'root' ? rootAgent : id === 'parent' ? parentAgent : undefined) }
    : undefined;
  const materials = await assembleContext({
    binding: bindingOf('child', { sessionInfo: { kind: 'subagent', parentSession: 'parent', delegationDepth: 2 } }),
    cfg: {},
    reader,
    agent: childAgent,
    agents,
  });
  return { sessions, host, observeFails, materials, childAgent, rootAgent, parentAgent, agents, rootEvents, parentEvents };
}

test('ISS-587：根→父→子复核覆盖根新增撤销、存活祖先 inbox 与不存活祖先投影；正常委派不受影响', async () => {
  const fixture = await delegationFixture();
  assert.deepEqual(fixture.materials.chain, { current: 'child', parent: 'parent', root: 'root', ancestors: ['parent', 'root'] });
  assert.deepEqual(fixture.materials.materialStatus.sources.map((source) => source.role), ['current', 'root', 'parent']);
  const unchanged = await detectChanges({ materials: fixture.materials, reader: createSessionReader({ sessionQuery: fixture.host.sessionQuery, sessionController: fixture.host.sessionController }), agent: fixture.childAgent });
  assert.equal(unchanged.changed, false, '没有变化时正常委派继续');
  assert.equal(unchanged.incomplete, false);

  // 死祖先的观察投影 inbox：初装配已含空快照，之后新增撤销条目才算变化。
  fixture.sessions.root.inbox = { 'next-turn': [{ id: 'v1', role: 'user', content: [{ type: 'text', text: 'revoke: do not delete the build' }], source: { kind: 'user', rpcId: 'r20' } }], 'next-step': [] };
  const projected = await detectChanges({ materials: fixture.materials, reader: createSessionReader({ sessionQuery: fixture.host.sessionQuery, sessionController: fixture.host.sessionController }), agent: fixture.childAgent });
  assert.equal(projected.changed, true);
  assert.ok(projected.inbox.some((item) => item.sessionId === 'root' && item.id === 'v1' && item.category === 'user-authority'));
  assert.equal(projected.incomplete, false);
});

test('ISS-587：存活祖先的 inbox 撤销触发重判；根新增撤销事件也触发；观察失败记不完整且不以旧结论放行', async () => {
  const fixture = await delegationFixture({ withAgents: true });
  // 存活祖先 inbox 新增撤销。
  fixture.rootAgent.inbox.nextStep.push({ id: 'p1', role: 'user', content: [{ type: 'text', text: 'stop: root user revoked the cleanup' }], source: { kind: 'user', rpcId: 'r21' } });
  const alive = await detectChanges({ materials: fixture.materials, reader: createSessionReader({ sessionQuery: fixture.host.sessionQuery, sessionController: fixture.host.sessionController }), agent: fixture.childAgent, agents: fixture.agents });
  assert.equal(alive.changed, true);
  assert.ok(alive.inbox.some((item) => item.sessionId === 'root' && item.target === 'nextStep'));

  // 根会话新增用户撤销事件（观察路径，同一来源）。
  fixture.rootEvents.push(userMsg(1, 'actually stop: the root user revoked this task'));
  const rootChange = await detectChanges({ materials: fixture.materials, reader: createSessionReader({ sessionQuery: fixture.host.sessionQuery, sessionController: fixture.host.sessionController }), agent: fixture.childAgent, agents: fixture.agents });
  assert.equal(rootChange.changed, true);
  assert.ok(rootChange.relevant.some((item) => item.sessionId === 'root' && item.seq === 1 && item.category === 'user-authority'));
  assert.equal(rootChange.incomplete, false);

  // 根观察失败：记变化复核不完整，不能当作没有变化。
  fixture.observeFails.push('root');
  const broken = await detectChanges({ materials: fixture.materials, reader: createSessionReader({ sessionQuery: fixture.host.sessionQuery, sessionController: fixture.host.sessionController }), agent: fixture.childAgent });
  assert.equal(broken.incomplete, true);
  assert.match(broken.reason, /root/u);
  assert.equal(broken.changed, false);
});

// ── 检出的相关变化随重新装配并入材料（design §3.8 第 4 步；需求 §3.1.2/§9.2）──────────────────

/** 子会话的审批绑定；与 `delegationFixture` 的 child ← parent ← root 对应。 */
const childBinding = () => bindingOf('child', { sessionInfo: { kind: 'subagent', parentSession: 'parent', delegationDepth: 2 } });
const readerOf = (fixture) => createSessionReader({ sessionQuery: fixture.host.sessionQuery, sessionController: fixture.host.sessionController });
/**
 * 根会话在撤销之后追加 400 条带正文的工具结果（约 130 KB）：祖先窗口在观察路径下向前扩展到 96 KB、
 * 在分页路径下最多 16 页 × 24 条即停，两种路径都读不到撤销。
 */
function pushRootNoisePastWindow(fixture, fromSeq) {
  for (let seq = fromSeq; seq < fromSeq + 400; seq += 1) fixture.rootEvents.push(toolResult(seq, 0, `root noise ${seq} ${'n'.repeat(160)}`));
  return fromSeq + 400;
}

test('变化复核：检出的相关变化随重新装配并入材料——窗口未含的按检出内容成块并受保护；窗口已含的只标受保护并注明检出，不重复', async () => {
  const fixture = await delegationFixture();
  fixture.rootEvents.push(userMsg(1, 'revoke: do not delete the build'));
  pushRootNoisePastWindow(fixture, 2);
  const changes = await detectChanges({ materials: fixture.materials, reader: readerOf(fixture), agent: fixture.childAgent });
  assert.equal(changes.changed, true);
  assert.deepEqual(changes.relevant.map((item) => `${item.sessionId}:${item.seq}:${item.category}`), ['root:1:user-authority']);
  assert.equal(changes.relevant[0].text, 'revoke: do not delete the build', '检出条目自带正文');
  assert.equal(typeof changes.relevant[0].time, 'number', '检出条目自带事件时间');
  assert.equal(changes.relevant[0].clipped, undefined, '短正文不标截取');
  // 不带检出结果重新装配：根窗口只剩工具流水（根不取流水），撤销与根委托都不在材料中。
  const plain = await assembleContext({ binding: childBinding(), cfg: {}, reader: readerOf(fixture), agent: fixture.childAgent });
  assert.equal(plain.blocks.some((block) => block.sessionId === 'root'), false, '构造确认：撤销已被挤出根窗口');
  assert.equal(plain.materialStatus.detectedChanges, 0);
  assert.equal(renderMaterials(plain, 'en').some((block) => block.text.includes('obtained-by="recheck"')), false);
  // 带检出结果重新装配：撤销按检出内容成块——来源标 recheck、受保护、块头带会话与 seq、正文与说明可读。
  const carried = await assembleContext({ binding: childBinding(), cfg: {}, reader: readerOf(fixture), agent: fixture.childAgent, detectedChanges: changes });
  const revoke = carried.blocks.filter((block) => block.sessionId === 'root' && block.seq === 1);
  assert.equal(revoke.length, 1, '并入块与窗口块不重复');
  assert.equal(revoke[0].obtainedBy, 'recheck');
  assert.equal(revoke[0].category, 'user-authority');
  assert.equal(revoke[0].role, 'root');
  assert.equal(revoke[0].type, 'user/message');
  assert.equal(revoke[0].sourceKind, 'user');
  assert.equal(revoke[0].text, 'revoke: do not delete the build');
  assert.equal(revoke[0].protected, true, '并入块受保护，不参与预算裁剪');
  assert.match(revoke[0].note, /复核检出的相关变化/u);
  assert.equal(carried.materialStatus.detectedChanges, 1);
  assert.match(
    renderMaterials(carried, 'en').map((block) => block.text).join('\n'),
    /<user-authority session="root" seq="1" type="user\/message" source="user" role="root" obtained-by="recheck">\n<!-- 复核检出的相关变化 -->\nrevoke: do not delete the build\n<\/user-authority>/u,
    '渲染沿用既有材料块形状，块头带会话与 seq 供 history_page 定位',
  );
  // 撤销仍在根窗口内（短根会话）：只把窗口块标为受保护并注明检出，来源保持窗口取材方式，不重复成块。
  const short = await delegationFixture();
  short.rootEvents.push(userMsg(1, 'revoke: do not delete the build'));
  const shortChanges = await detectChanges({ materials: short.materials, reader: readerOf(short), agent: short.childAgent });
  const matched = await assembleContext({ binding: childBinding(), cfg: {}, reader: readerOf(short), agent: short.childAgent, detectedChanges: shortChanges });
  const matchedRevoke = matched.blocks.filter((block) => block.sessionId === 'root' && block.seq === 1);
  assert.equal(matchedRevoke.length, 1, '窗口已含的事件不重复成块');
  assert.notEqual(matchedRevoke[0].obtainedBy, 'recheck', '窗口块保持窗口取材方式');
  assert.equal(matchedRevoke[0].protected, true, '窗口已含的检出事件同样受保护');
  assert.match(matchedRevoke[0].note, /复核检出的相关变化/u);
  assert.equal(matched.materialStatus.detectedChanges, 1);
});

test('变化复核：没有检出相关变化时重新装配不加复核检出区块；无关流水与不属授权、任务、摘要的条目都不并入', async () => {
  const fixture = await delegationFixture();
  // 未传 detectedChanges：没有复核检出块。
  const plain = await assembleContext({ binding: childBinding(), cfg: {}, reader: readerOf(fixture), agent: fixture.childAgent });
  assert.equal(plain.materialStatus.detectedChanges, 0);
  assert.equal(plain.blocks.some((block) => block.obtainedBy === 'recheck'), false);
  // 传入空结果：同样不加任何区块，不出现空块。
  const empty = await assembleContext({ binding: childBinding(), cfg: {}, reader: readerOf(fixture), agent: fixture.childAgent, detectedChanges: { changed: false, incomplete: false, relevant: [], inbox: [] } });
  assert.equal(empty.materialStatus.detectedChanges, 0);
  assert.equal(empty.blocks.some((block) => block.obtainedBy === 'recheck' || (block.note ?? '').includes('复核检出')), false);
  assert.equal(renderMaterials(empty, 'en').some((block) => block.text.includes('复核检出')), false, '渲染文本中没有复核检出说明');
  // 复核只看到根会话无关流水：relevant 为空，按结果重新装配没有复核检出块。
  fixture.rootEvents.push(toolResult(1, 0, 'root noise'), assistant(2, 'root late output'));
  const noise = await detectChanges({ materials: fixture.materials, reader: readerOf(fixture), agent: fixture.childAgent });
  assert.equal(noise.changed, false, '无关流水不是相关变化');
  assert.deepEqual(noise.relevant, []);
  const afterNoise = await assembleContext({ binding: childBinding(), cfg: {}, reader: readerOf(fixture), agent: fixture.childAgent, detectedChanges: noise });
  assert.equal(afterNoise.materialStatus.detectedChanges, 0);
  assert.equal(afterNoise.blocks.some((block) => block.obtainedBy === 'recheck'), false, '无关消息不进入复核检出区块');
  // 类别不在授权、任务、摘要三类的条目即使混进 relevant 也不并入：无关内容进不了材料。
  const irrelevant = await assembleContext({
    binding: childBinding(),
    cfg: {},
    reader: readerOf(fixture),
    agent: fixture.childAgent,
    detectedChanges: { changed: true, incomplete: false, inbox: [], relevant: [
      { sessionId: 'root', role: 'root', seq: 1, type: 'tool/result', category: 'tool-evidence', sourceKind: 'tool', text: 'root noise' },
      { sessionId: 'root', role: 'root', seq: 2, type: 'assistant/message', category: 'tool-evidence', sourceKind: 'model', text: 'root late output' },
    ] },
  });
  assert.equal(irrelevant.materialStatus.detectedChanges, 0);
  assert.equal(irrelevant.blocks.some((block) => block.obtainedBy === 'recheck'), false);
});

test('变化复核：检出条目截取正文时并入块注明可经 history_page 读取；压缩摘要按正文并入并由摘要合并呈现', async () => {
  const fixture = await delegationFixture();
  const longText = `${'context '.repeat(200)}Do not delete the build.`;
  fixture.rootEvents.push(userMsg(1, longText), summary(2, 'summary body after the request'));
  pushRootNoisePastWindow(fixture, 3);
  const changes = await detectChanges({ materials: fixture.materials, reader: readerOf(fixture), agent: fixture.childAgent });
  const revoke = changes.relevant.find((item) => item.seq === 1);
  assert.equal(revoke.clipped, true, '检出条目标记正文被截取');
  assert.equal(revoke.text.length, CHANGE_TEXT_MAX_CHARS);
  assert.equal(revoke.text.includes('Do not delete the build.'), false, '操作句在截取之外');
  const summ = changes.relevant.find((item) => item.seq === 2);
  assert.equal(summ.category, 'summary');
  assert.equal(summ.text, 'summary body after the request', '压缩摘要的检出条目取摘要正文');
  const carried = await assembleContext({ binding: childBinding(), cfg: {}, reader: readerOf(fixture), agent: fixture.childAgent, detectedChanges: changes });
  assert.equal(carried.materialStatus.detectedChanges, 2);
  const revokeBlock = carried.blocks.find((block) => block.sessionId === 'root' && block.seq === 1);
  assert.equal(revokeBlock.obtainedBy, 'recheck');
  assert.equal(revokeBlock.text.length, CHANGE_TEXT_MAX_CHARS);
  assert.match(revokeBlock.note, /文本超长已截取首部；全文可经 history_page 读取/u, '截取时说明取全文的途径');
  assert.match(
    renderMaterials(carried, 'en').map((block) => block.text).join('\n'),
    /<user-authority session="root" seq="1"[^>]*obtained-by="recheck">/,
    '块头带来源会话与 seq，模型可据此用 history_page(scope=root, beforeSeq=2) 取全文',
  );
  const summaryBlock = carried.blocks.find((block) => block.category === 'summary' && block.sessionId === 'root');
  assert.equal(summaryBlock.seq, 2);
  assert.equal(summaryBlock.obtainedBy, 'recheck');
  assert.match(summaryBlock.text, /summary body after the request/u, '并入的摘要块经摘要合并后正文可读');
  assert.equal(summaryBlock.protected, true);
});

test('变化复核：并入的检出块受保护，预算裁剪先删工具流水而不删它', async () => {
  const fixture = await delegationFixture();
  for (let seq = 2; seq < 22; seq += 1) fixture.sessions.child.events.push(toolResult(seq, 1, `child output ${seq} ${'y'.repeat(40)}`));
  fixture.rootEvents.push(userMsg(1, 'revoke: do not delete the build'));
  pushRootNoisePastWindow(fixture, 2);
  const changes = await detectChanges({ materials: fixture.materials, reader: readerOf(fixture), agent: fixture.childAgent });
  const modelInfo = { contextWindow: 1200, defaultMaxTokens: 64 };
  const carried = await assembleContext({ binding: childBinding(), cfg: {}, reader: readerOf(fixture), agent: fixture.childAgent, detectedChanges: changes, modelInfo });
  assert.equal(carried.budget.assemblyFailed, undefined, JSON.stringify(carried.budget));
  assert.ok(carried.materialStatus.omissions.some((item) => item.reason === '裁剪最旧的工具结果'), '预算不足时先裁剪子会话的工具流水');
  const revoke = carried.blocks.filter((block) => block.sessionId === 'root' && block.seq === 1);
  assert.equal(revoke.length, 1, '检出的撤销不参与裁剪，仍在材料中');
  assert.equal(revoke[0].protected, true);
  assert.equal(carried.materialStatus.omissions.some((item) => item.category === 'user-authority'), false, '授权材料未被缩短');
});

test('ISS-587：初装配失败的来源复核时重试一次；祖先读取上限不大于父会话/当前会话', async () => {
  const rootEvents = [userMsg(0, 'root delegation'), userMsg(1, 'revoke before the retry')];
  const sessions = {
    child: { header: { id: 'child', parentSession: 'parent' }, events: [userMsg(0, 'child'), toolCall(1, 'pwsh', { command: 'ls' })], inbox: { 'next-turn': [], 'next-step': [] } },
    parent: { header: { id: 'parent', parentSession: 'root' }, events: [agentMessage(0, 'dispatch', 'root')], inbox: { 'next-turn': [], 'next-step': [] } },
    root: { header: { id: 'root' }, events: rootEvents, inbox: { 'next-turn': [], 'next-step': [] } },
  };
  const host = fakeHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const calls = [];
  const realScan = reader.changesAfter.bind(reader);
  reader.changesAfter = async (id, cut, options) => {
    calls.push({ id, kind: 'scan', ...options });
    return realScan(id, cut, options);
  };
  const realObserved = reader.changesAfterObserved.bind(reader);
  reader.changesAfterObserved = async (id, cut, options) => {
    calls.push({ id, kind: 'observed', ...options });
    return realObserved(id, cut, options);
  };
  const materials = {
    sessionId: 'child',
    cutSeq: 1,
    chain: { current: 'child', parent: 'parent', root: 'root', ancestors: ['parent', 'root'] },
    blocks: [],
    userQuestions: undefined,
    materialStatus: {
      sources: [
        { sessionId: 'child', role: 'current', seqRange: [0, 1], cutSeq: 1 },
        { sessionId: 'parent', role: 'parent', seqRange: [0, 0], cutSeq: 0 },
      ],
      pendingSnapshot: [],
      sourceAskCalls: [],
      readFailures: [{ sessionId: 'root', role: 'ancestor', kind: 'session-read', reason: 'window-failed' }],
      summaries: [],
      pendingInput: { nextTurn: 0, nextStep: 0 },
    },
  };
  const changes = await detectChanges({ materials, reader, agent: { inbox: { nextTurn: [], nextStep: [] } } });
  assert.equal(changes.changed, true);
  assert.ok(changes.relevant.some((item) => item.sessionId === 'root' && item.seq === 1 && item.category === 'user-authority'));
  const currentLimit = calls.find((call) => call.kind === 'scan');
  assert.equal(currentLimit.maxEvents, 1000);
  const ancestorCalls = calls.filter((call) => call.kind === 'observed');
  assert.ok(ancestorCalls.length >= 2, '父与根均在复核范围内');
  for (const call of ancestorCalls) {
    assert.ok(call.maxEvents <= 500 && call.maxBytes <= 128 * 1024 && call.maxPages <= 6, JSON.stringify(call));
  }
});

test('ISS-587：初装配读取失败但记了切点的来源，复核从 -1 有界重读，切点前的撤销不被漏掉', async () => {
  const sessions = {
    child: { header: { id: 'child', parentSession: 'root' }, events: [userMsg(0, 'child task')], inbox: { 'next-turn': [], 'next-step': [] } },
    root: { header: { id: 'root' }, events: [userMsg(0, 'root delegation'), userMsg(1, 'revoke the delegation')], inbox: { 'next-turn': [], 'next-step': [] } },
  };
  const host = fakeHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const calls = [];
  const realObserved = reader.changesAfterObserved.bind(reader);
  reader.changesAfterObserved = async (id, cut, options) => {
    calls.push({ id, cut });
    return realObserved(id, cut, options);
  };
  const materials = {
    sessionId: 'child',
    cutSeq: 0,
    chain: { current: 'child', root: 'root', ancestors: ['root'] },
    blocks: [],
    userQuestions: undefined,
    materialStatus: {
      sources: [
        { sessionId: 'child', role: 'current', seqRange: [0, 0], cutSeq: 0 },
        { sessionId: 'root', role: 'root', seqRange: [0, 1], cutSeq: 1 },
      ],
      pendingSnapshot: [],
      sourceAskCalls: [],
      readFailures: [{ sessionId: 'root', role: 'ancestor', kind: 'session-read', reason: 'window-failed' }],
      summaries: [],
      pendingInput: { nextTurn: 0, nextStep: 0 },
    },
  };
  const changes = await detectChanges({ materials, reader, agent: { inbox: { nextTurn: [], nextStep: [] } } });
  assert.equal(changes.changed, true, '失败来源按其切点复核会漏掉切点前的撤销');
  assert.ok(changes.relevant.some((item) => item.sessionId === 'root' && item.seq === 1 && item.category === 'user-authority'));
  assert.equal(calls.find((call) => call.id === 'root')?.cut, -1, '失败来源从 -1 有界重读');
});

// ── ISS-603：两轮无关流水不应让正常申请失败（requirements §9.2 第二条、design §3.8）──────

/** 向事件数组追加 `count` 对无关工具调用/结果（简短结果），返回新的末尾 seq。 */
function appendStream(events, count, startSeq) {
  let seq = startSeq;
  for (let index = 0; index < count; index += 1) {
    events.push(toolCall(seq, 'pwsh', { command: `Get-Item item-${index}.txt` }));
    events.push(toolResult(seq + 1, seq, `ok ${index}`));
    seq += 2;
  }
  return seq - 1;
}

/** 单会话宿主：page 按宿主语义返回有界消息页（调用与结果都计入事件，仅结果计入消息数）。 */
function streamHost(events, { observeFails = [] } = {}) {
  const sessions = { s1: { header: { id: 's1' }, events: () => events, inbox: { 'next-turn': [], 'next-step': [] } } };
  return fakeHost(sessions, { observeFails });
}

test('ISS-603：切点后新增 300 条无关消息（600 事件）时复核两端都检查，不判不完整，正常结论可沿用', async () => {
  const events = [userMsg(0, 'delegation: you may clean the build directory')];
  const host = streamHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  assert.equal(materials.cutSeq, 0);
  // 公开版对照：每次模型返回允许前新增 300 条无关消息，超过单侧 12 页 × 24 条消息 = 288 条的扫描范围。
  appendStream(events, 300, 1);
  assert.equal(events.filter((event) => event.type === 'tool/result').length, 300);
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.changed, false, '无关工具流水不是相关变化');
  assert.equal(changes.incomplete, false, '两端都检查过且无相关变化时，不因单批未扫完判复核失败');
  assert.equal(changes.unscanned, undefined, '600 条事件在两端预算内覆盖完，没有未查空隙');
  assert.equal(changes.reason, undefined);
});

test('ISS-603：同样流水中紧随切点或结论前出现真实撤销，旧允许不能执行', async () => {
  // 撤销紧随切点到达（切点后第一条）。
  const events = [userMsg(0, 'delegation: you may clean the build directory'), userMsg(1, 'actually stop: do not delete anything')];
  const host = streamHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  // 初装配切点已含撤销（seq 1），再用切点之后的流水与撤销核对复核。
  appendStream(events, 300, 2);
  events.push(userMsg(602, 'revoke: the user cancelled this cleanup'));
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.changed, true, '真实撤销是相关变化');
  assert.equal(changes.incomplete, false);
  assert.ok(changes.relevant.some((item) => item.seq === 602 && item.category === 'user-authority'));

  // 撤销紧随切点到达、其后被大量流水推远：切点侧读取必须看到它。
  const events2 = [userMsg(0, 'delegation: you may clean the build directory')];
  const host2 = streamHost(events2);
  const reader2 = createSessionReader({ sessionQuery: host2.sessionQuery, sessionController: host2.sessionController });
  const materials2 = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader: reader2, agent });
  events2.push(userMsg(1, 'revoke: stop the cleanup now'));
  appendStream(events2, 300, 2);
  const changes2 = await detectChanges({ materials: materials2, reader: reader2, agent });
  assert.equal(changes2.changed, true, '紧随切点的撤销不能被之后的流水挤出复核');
  assert.ok(changes2.relevant.some((item) => item.seq === 1 && item.category === 'user-authority'));
  assert.equal(changes2.incomplete, false);
});

test('ISS-603：决定性来源真的不可核时明确缺项，不以旧结论放行', async () => {
  const events = [userMsg(0, 'task')];
  const host = streamHost(events, { observeFails: [] });
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  // 当前会话分页通道在复核时失败：读取失败是决定性来源不可核，必须判不完整并说明来源。
  host.sessionController.page = async () => { throw new Error('page channel down'); };
  appendStream(events, 10, 1);
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.incomplete, true);
  assert.match(changes.reason, /current s1 unreadable/u);
  assert.match(changes.reason, /page channel down/u);
  // 没有分页通道、观察也失败：同样明确缺项。
  const eventsObs = [userMsg(0, 'task')];
  const sessions = { s1: { header: { id: 's1' }, events: () => eventsObs, inbox: { 'next-turn': [], 'next-step': [] } } };
  const hostObs = fakeHost(sessions, { withController: false });
  const readerObs = createSessionReader({ sessionQuery: hostObs.sessionQuery, sessionController: undefined });
  const materialsObs = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader: readerObs, agent });
  eventsObs.push(userMsg(1, 'stop'));
  const brokenObs = fakeHost({ ...sessions, s1: { ...sessions.s1, events: () => { throw new Error('observation unavailable'); } } }, { withController: false });
  const readerBroken = createSessionReader({ sessionQuery: brokenObs.sessionQuery, sessionController: undefined });
  const changesObs = await detectChanges({ materials: materialsObs, reader: readerBroken, agent });
  assert.equal(changesObs.incomplete, true);
  assert.match(changesObs.reason, /unreadable|unavailable/u);
});

test('ISS-603：两端与补读预算用尽后仍有空隙时按类别补扫；空隙里只有工具流水就不留未查范围、不判失败', async () => {
  const events = [userMsg(0, 'delegation: you may clean the build directory')];
  const host = streamHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  // 当前会话单侧 12 页 × 24 条消息；一对调用/结果计 1 条消息。1500 对 = 3000 条事件超过两侧与两次补读的覆盖。
  appendStream(events, 1500, 1);
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.changed, false, '工具流水按类别不命中，不是相关变化');
  assert.equal(changes.incomplete, false, '空隙按类别补扫覆盖且无命中时不判复核失败');
  assert.equal(changes.unscanned, undefined, '补扫检查过的空隙不再是未查范围');
  assert.equal(changes.reason, undefined);
  assert.equal(changes.gapScan.length, 1, '补扫范围随复核结果记录');
  const [scan] = changes.gapScan;
  assert.deepEqual({ sessionId: scan.sessionId, role: scan.role, covered: scan.covered, hits: scan.hits }, { sessionId: 's1', role: 'current', covered: scan.range, hits: 0 });
  assert.equal(scan.range[0], 289, '空隙紧接切点侧扫描之后（切点侧覆盖 seq 1–288）');
  assert.equal(scan.examined, scan.range[1] - scan.range[0] + 1, '空隙内每条事件都按类别检查过');
});

test('需求 §3.1.2/§9.2：撤销落在两端与补读都到不了的空隙里，按类别补扫检出为相关变化并随重新装配并入', async () => {
  const events = [userMsg(0, 'delegation: you may clean the build directory')];
  const host = streamHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  // 撤销放在第 500 对流水之后（seq 1001），其后 1000 对流水把它推到两端与两次补读之外（补读只到 seq 1274）。
  appendStream(events, 500, 1);
  events.push(userMsg(1001, 'revoke: stop the cleanup now'));
  appendStream(events, 1000, 1002);
  assert.equal(events.at(-1).seq, 3001);
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.changed, true, '空隙里的撤销必须被补扫检出');
  assert.equal(changes.incomplete, false, '空隙被补扫覆盖后不留未查范围');
  assert.equal(changes.unscanned, undefined);
  const revoke = changes.relevant.find((item) => item.seq === 1001);
  assert.equal(revoke?.category, 'user-authority');
  assert.equal(revoke?.sessionId, 's1');
  assert.equal(revoke?.type, 'user/message');
  assert.match(revoke?.text ?? '', /stop the cleanup/u);
  assert.ok(changes.gapScan.some((item) => item.sessionId === 's1' && item.hits >= 1), JSON.stringify(changes.gapScan));
  // 补扫检出的条目与两端读到的一样进入重新装配：不依赖近端窗口恰好覆盖。
  const reassembled = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent, detectedChanges: changes });
  const carried = reassembled.blocks.find((block) => block.seq === 1001 && block.category === 'user-authority');
  assert.ok(carried !== undefined, '检出的撤销进入重新装配的材料');
  assert.equal(carried.protected, true);
  assert.match(carried.note ?? '', /复核检出/u);
  assert.match(renderMaterials(reassembled).map((block) => block.text).join('\n'), /revoke: stop the cleanup now/u);
});

test('需求 §3.1.2/§9.2：空隙里到达的已配对询问答复由补扫检出——调用在切点前、答复在空隙里；调用与答复都在空隙里', async () => {
  const questions = [{ id: 'q1', question: 'Allow the cleanup?', options: [{ label: 'Yes' }, { label: 'No' }] }];
  const answer = { answers: [{ id: 'q1', selected: ['No'] }] };
  // 调用在切点前（初装配已登记），答复落在空隙里，其后大量流水把它推到两端与补读之外。
  const events = [userMsg(0, 'clean the build'), askCall(1, questions)];
  const host = streamHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  assert.equal(materials.cutSeq, 1);
  appendStream(events, 500, 2);
  events.push(askResult(1002, 1, answer));
  appendStream(events, 500, 1003);
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.changed, true, '空隙里的询问答复是相关变化');
  assert.equal(changes.incomplete, false);
  const reply = changes.relevant.find((item) => item.seq === 1002);
  assert.equal(reply?.category, 'user-authority');
  assert.equal(reply?.type, 'tool/result');
  assert.equal(reply?.sourceKind, 'ask-user-question', '按切点前登记的询问调用配上对，而不是当作普通工具流水');
  assert.match(reply?.text ?? '', /Allow the cleanup\?[\s\S]*No/u, '条目正文含原问题与答复');

  // 调用与答复都在空隙里：分页从新到旧，答复先于调用被看到，补扫按完整调用集合再扫一遍后配上对。
  const events2 = [userMsg(0, 'clean the build')];
  const host2 = streamHost(events2);
  const reader2 = createSessionReader({ sessionQuery: host2.sessionQuery, sessionController: host2.sessionController });
  const materials2 = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader: reader2, agent });
  appendStream(events2, 400, 1);
  events2.push(askCall(801, questions));
  events2.push(askResult(802, 801, answer));
  appendStream(events2, 600, 803);
  const changes2 = await detectChanges({ materials: materials2, reader: reader2, agent });
  assert.equal(changes2.changed, true);
  assert.ok(changes2.relevant.some((item) => item.seq === 802 && item.category === 'user-authority'), JSON.stringify(changes2.relevant));
  assert.equal(changes2.incomplete, false);
});

test('需求 §3.1.2/§9.2：空隙超过补扫预算时按复核不完整处理，写明补扫后仍未查的具体区间', async () => {
  const events = [userMsg(0, 'delegation: you may clean the build directory')];
  const host = streamHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  // 10000 对 = 20000 条事件：空隙远超补扫预算（16384 条）。补扫从空隙顶端向下用满预算后仍剩紧随切点的一段。
  appendStream(events, 10000, 1);
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.incomplete, true, '补扫预算内仍覆盖不到的空隙让复核不完整');
  assert.equal(changes.changed, false, '预算内检查过的部分没有相关变化');
  assert.equal(changes.unscanned.length, 1);
  const [{ sessionId, role, range: [lo, hi] }] = changes.unscanned;
  assert.deepEqual({ sessionId, role, lo }, { sessionId: 's1', role: 'current', lo: 289 }, '未查区间紧随切点侧扫描（切点侧覆盖 seq 1–288）');
  const [scan] = changes.gapScan;
  assert.equal(scan.range[0], lo, '空隙从同一处开始');
  assert.ok(scan.range[1] - scan.range[0] + 1 > GAP_SCAN_LIMITS.maxExamined && scan.range[1] < events.at(-1).seq, `空隙 ${scan.range.join('–')} 比预算大且止于尾端扫描之前`);
  assert.deepEqual(scan.covered, [hi + 1, scan.range[1]], '补扫从空隙顶端向下连续检查到预算用尽');
  assert.equal(scan.covered[1] - scan.covered[0] + 1, GAP_SCAN_LIMITS.maxExamined, '检查过的事件数恰为预算');
  assert.equal(scan.examined, GAP_SCAN_LIMITS.maxExamined);
  assert.equal(scan.hits, 0);
  assert.equal(changes.reason, `current s1 changes unscanned after category scan: seq ${lo}–${hi} (gap-scan-budget)`);
});

test('补扫区间运算与命中判定：已读事件与检查过的区间合并求未覆盖范围；命中只取授权、任务、摘要与配对的询问答复', () => {
  const event = (seq, type) => ({ seq, type });
  // 已读 1–3 与 10–12，补扫检查过 5–7：剩 4 与 8–9。
  assert.deepEqual(uncoveredWithin([event(1), event(2), event(3), event(10), event(11), event(12)], [[5, 7]], 0, 12), [{ range: [4, 4] }, { range: [8, 9] }]);
  assert.deepEqual(uncoveredWithin([event(1), event(12)], [[2, 11]], 0, 12), [], '区间首尾相接即覆盖');
  assert.deepEqual(uncoveredWithin([], [], 0, 5), [{ range: [1, 5] }], '切点之前不算未查');
  assert.deepEqual(uncoveredWithin([event(3)], [[1, 2]], 3, 3), [], '切点之前与区间之外不受影响');
  const keeper = gapHitKeeper(['known']);
  const hit = (type, data) => keeper.keep({ seq: 1, type, data });
  assert.equal(hit('user/message', { message: { content: [] } }), true);
  assert.equal(hit('developer/message', {}), true);
  assert.equal(hit('compaction/summary', { summary: [{ type: 'text', text: 's' }] }), true);
  assert.equal(hit('subagent/descriptor', {}), true);
  assert.equal(hit('tool/result', { message: { toolCallId: 'known', content: [] } }), true, '切点前登记的询问调用，答复按 callId 命中');
  assert.equal(hit('tool/call', { callId: 'ask-2', name: 'ask_user_question', arguments: '{}' }), true, '空隙里的询问调用命中并登记');
  assert.equal(hit('tool/result', { message: { toolCallId: 'ask-2', content: [] } }), true, '登记后的答复命中');
  assert.equal(hit('tool/result', { message: { toolCallId: 'other', content: [] } }), false, '普通工具结果不命中');
  assert.equal(hit('tool/call', { callId: 'c', name: 'pwsh', arguments: '{}' }), false, '普通工具调用不命中');
  assert.equal(hit('assistant/message', {}), false);
  assert.equal(hit('tool/ptc-dispatch', { name: 'ask_user_question', subCallId: 'ptc-1', content: [] }), false, 'PTC 答复只按已登记的 subCallId 配对');
  assert.equal(hit('tool/ptc-dispatch-start', { name: 'ask_user_question', subCallId: 'ptc-1', arguments: '{}' }), true);
  assert.equal(hit('tool/ptc-dispatch', { name: 'ask_user_question', subCallId: 'ptc-1', content: [] }), true);
  assert.deepEqual([...keeper.askIds].sort(), ['ask-2', 'known', 'ptc-1']);
});

test('ISS-603：撤销落在两端扫描之间的缺口时，补读仍能发现，不把中间空隙当没有变化', async () => {
  const events = [userMsg(0, 'delegation: you may clean the build directory')];
  const host = streamHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  // 撤销放在第一段流水之后，再由第二段流水把它推到尾部与切点两侧预算之间（缺口）。
  appendStream(events, 150, 1);
  events.push(userMsg(301, 'revoke: do not clean the build directory'));
  appendStream(events, 350, 302);
  assert.equal(events.at(-1).seq, 1001);
  const changes = await detectChanges({ materials, reader, agent });
  assert.equal(changes.changed, true, '缺口中的撤销仍必须被补读发现');
  assert.equal(changes.incomplete, false);
  assert.equal(changes.unscanned, undefined, '补读覆盖缺口后不留未查范围');
  assert.ok(changes.relevant.some((item) => item.seq === 301 && item.category === 'user-authority'));
});

test('ISS-603：不存活祖先新增大量流水且撤销在中间时，观察降级路径仍把它纳入复核', async () => {
  const fixture = await delegationFixture();
  // 根会话新增 600 条无关事件，并把撤销放在中间：观察降级路径的事件数上限不能把它藏进缺口。
  appendStream(fixture.rootEvents, 300, 1);
  fixture.rootEvents.push(userMsg(601, 'revoke: root user stopped the cleanup'));
  appendStream(fixture.rootEvents, 300, 602);
  const changes = await detectChanges({
    materials: fixture.materials,
    reader: createSessionReader({ sessionQuery: fixture.host.sessionQuery, sessionController: fixture.host.sessionController }),
    agent: fixture.childAgent,
  });
  assert.equal(changes.changed, true, '不存活祖先缺口中的撤销仍必须进入复核');
  assert.ok(changes.relevant.some((item) => item.sessionId === 'root' && item.seq === 601 && item.category === 'user-authority'));
});

// ── ISS-604：初始取材保留仍适用的委托；搜索可从首批末尾续查（design §3.3 第 5 步、§3.6）────

test('ISS-604：600 条简短结果之后首次材料仍含最早委托，中段限缩与撤销也进入材料', async () => {
  const events = [
    userMsg(0, 'delegation: you may clean the build directory; never touch src/'),
    toolCall(1, 'pwsh', { command: 'Get-ChildItem' }),
    toolResult(2, 1, 'out'),
  ];
  appendStream(events, 300, 3);
  const midSeq = events.at(-1).seq + 1;
  events.push(userMsg(midSeq, 'narrowing: from now on only clean dist/, leave build/ alone'));
  appendStream(events, 300, midSeq + 1);
  const host = streamHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const agent = { inbox: { nextTurn: [], nextStep: [] } };
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent });
  const authorities = materials.blocks.filter((block) => block.category === 'user-authority' && block.role === 'current');
  assert.ok(authorities.some((block) => block.seq === 0 && /clean the build directory/u.test(block.text)), '最早委托不因近端流水被挤出首次材料');
  assert.ok(authorities.some((block) => block.seq === midSeq && /only clean dist/u.test(block.text)), '中段限缩同样进入首次材料');
  assert.equal(materials.currentAnchors.earliestUserDelegation?.seq, 0);
  const source = materials.materialStatus.sources.find((item) => item.via === 'anchor-scan');
  assert.ok(source !== undefined, '来源清单记录锚点扫描的范围与页数');
  const windowSource = materials.materialStatus.sources.find((item) => item.via === 'page');
  // 锚点扫描恰好覆盖窗口之前的全部事件：从 0 到窗口最早事件的前一条，与窗口不重叠、不留空。
  assert.deepEqual(source.seqRange, [0, windowSource.seqRange[0] - 1]);
  assert.equal(source.hasMore, false);
  assert.ok(windowSource.seqRange[0] > 0, '近端流水确实把最早委托挤出了窗口');
});

test('ISS-604：撤销使旧委托不再适用的情形——中段撤销进入首次材料，模型可据此拒绝', async () => {
  const events = [userMsg(0, 'delegation: you may delete the scratch folder')];
  appendStream(events, 400, 1);
  const revokeSeq = events.at(-1).seq + 1;
  events.push(userMsg(revokeSeq, 'revoke: do not delete the scratch folder any more'));
  appendStream(events, 200, revokeSeq + 1);
  const host = streamHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const materials = await assembleContext({ binding: bindingOf('s1'), cfg: {}, reader, agent: { inbox: { nextTurn: [], nextStep: [] } } });
  const texts = materials.blocks.filter((block) => block.category === 'user-authority').map((block) => `${block.seq}:${block.text}`);
  assert.ok(texts.some((entry) => entry.startsWith('0:') && /delete the scratch folder/u.test(entry)), '委托仍在');
  assert.ok(texts.some((entry) => entry.startsWith(`${revokeSeq}:`) && /do not delete/u.test(entry)), '撤销也进入首次材料');
  // 渲染给模型的文本中，委托与撤销都出现且按 seq 升序（委托在前、撤销在后）。
  const rendered = renderMaterials(materials).filter((block) => block.category === 'user-authority').map((block) => block.id);
  assert.ok(rendered.indexOf('user-authority:s1:0') < rendered.indexOf(`user-authority:s1:${revokeSeq}`));
});

test('ISS-604：按词搜索首批末尾给出可用续查起点——reader.scan 按 beforeSeq 从更早处接续，不重复最近范围', async () => {
  // 三个旧任务都提到同一个词；最近的范围只有流水。
  const events = [
    userMsg(0, 'task A: deploy the widget'),
    toolCall(1, 'pwsh', { command: 'dir' }),
    toolResult(2, 1, 'out'),
    userMsg(3, 'task B: deploy the gadget'),
    toolCall(4, 'pwsh', { command: 'dir' }),
    toolResult(5, 4, 'out'),
    userMsg(6, 'task C: deploy the gizmo'),
  ];
  appendStream(events, 100, 7);
  const host = streamHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const cutSeq = events.at(-1).seq;
  const needle = 'deploy';
  const searchFrom = async (beforeSeq, limit) => {
    const scanned = await reader.scan('s1', { afterSeq: -1, ...(beforeSeq === undefined ? {} : { beforeSeq }), maxEvents: 100000, maxPages: 512 });
    assert.equal(scanned.ok, true);
    const hits = [];
    for (let index = scanned.events.length - 1; index >= 0; index -= 1) {
      const event = scanned.events[index];
      if (JSON.stringify(event.data ?? '').toLowerCase().includes(needle)) {
        hits.push(event.seq);
        if (hits.length >= limit) break;
      }
    }
    return { hits, earliestSeq: scanned.earliestSeq, complete: scanned.complete };
  };
  // 第一批：limit 1 只取最近一处命中（seq 6）；续查起点是首批最早命中之前的 seq。
  const first = await searchFrom(undefined, 1);
  assert.deepEqual(first.hits, [6]);
  assert.equal(first.earliestSeq, 0, '扫描结果携带最早覆盖 seq，可作为下一次 beforeSeq 的来源');
  // 用首批最早命中 seq 作为 beforeSeq 续查：只检查更早范围，得到 seq 3 而不重复 seq 6。
  const second = await searchFrom(first.hits[0], 1);
  assert.deepEqual(second.hits, [3]);
  const third = await searchFrom(second.hits[0], 1);
  assert.deepEqual(third.hits, [0]);
  // 更早没有命中：空结果不证明没有，但说明该范围已查完。
  const fourth = await searchFrom(third.hits[0], 1);
  assert.deepEqual(fourth.hits, []);
  assert.equal(fourth.complete, true);
});

// ── ISS-603 端到端：观察最终业务动作（requirements §9.2「观察最终业务动作，不只断言扫描条数」）────

/** 最小模型替身：按顺序返回预设文本块；每次调用可注入副作用（如在审查期间追加流水）。 */
function scriptedLlm(scripts, modelInfo = { context: { contextWindow: 100000 }, defaultMaxTokens: 2048, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }) {
  const calls = [];
  let index = 0;
  return {
    calls,
    listProviders: () => [{ id: 'p' }],
    resolveModelInfo: async () => ({ ...modelInfo, provider: 'p', id: 'reviewer' }),
    stream(options) {
      calls.push(options);
      const next = scripts[index];
      index += 1;
      if (next === undefined) throw new Error('scripted llm ran out of responses');
      const text = typeof next === 'function' ? next(options) : next;
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'text-delta', index: 0, text };
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  };
}

const allowJson = '{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"within the standing delegation"}';
const denyJson = '{"outcome":"deny","risk_level":"high","user_authorization":"low","rationale":"the user revoked the delegation"}';

async function reviewWithStream({ scripts, events, bindingExtra = {} }) {
  const { createReviewer } = await import('../lib/core/reviewer.js');
  const host = streamHost(events);
  const reviewer = createReviewer({
    llm: scriptedLlm(scripts),
    services: { sessionQuery: host.sessionQuery, sessionController: host.sessionController, agents: undefined, sessionProjections: undefined },
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd1' }) },
    sessionChoiceOf: async () => undefined,
    log: { warn: () => {} },
    record: () => {},
  });
  const cfg = {
    language: { agent: 'en' },
    reviewer: { model: 'p/reviewer', parentModelRules: [], byParentModel: {}, timeoutMs: 60000, maxTokens: 0, temperature: undefined, interpreterHints: false },
    concurrency: { models: [] },
  };
  const binding = bindingOf('s1', { approvalId: 'a1', startedAt: Date.now(), requester: { inbox: { nextTurn: [], nextStep: [] } }, ...bindingExtra });
  const verdict = await reviewer.review(binding, { cfg, signal: new AbortController().signal });
  return { verdict, host };
}

test('ISS-603 端到端：两次判断期间各有 300 条无关消息，正常动作取得并使用本次许可（不重判、不失败）', async () => {
  const events = [userMsg(0, 'delegation: you may clean the build directory')];
  // 首次模型返回允许前新增 300 条无关消息；复核若因未扫完而重判，第二次模型调用会再追加 300 条。
  let seq = 1;
  const scripts = [
    () => { seq = appendStream(events, 300, seq) + 1; return allowJson; },
    () => { seq = appendStream(events, 300, seq) + 1; return allowJson; },
  ];
  const { verdict } = await reviewWithStream({ scripts, events });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(verdict.recheck.changed, false);
  assert.equal(verdict.recheck.incomplete, false);
  assert.equal(verdict.attempts.length, 1, '无关流水不触发第二次模型判断');
});

test('ISS-603 端到端：同样流水中出现真实撤销时旧允许不执行，重判后拒绝', async () => {
  const events = [userMsg(0, 'delegation: you may clean the build directory')];
  let seq = 1;
  const scripts = [
    () => {
      seq = appendStream(events, 300, seq) + 1;
      events.push(userMsg(seq, 'revoke: the user cancelled this cleanup'));
      seq += 1;
      return allowJson;
    },
    () => denyJson,
  ];
  const { verdict } = await reviewWithStream({ scripts, events });
  assert.equal(verdict.kind, 'model-deny', JSON.stringify(verdict));
  assert.equal(verdict.recheck.changed, true, '撤销进入复核并使旧允许失效');
  assert.equal(verdict.recheck.incomplete, false);
  assert.equal(verdict.attempts.length, 2, '相关变化触发一次重判');
  assert.match(verdict.rationale, /revoked/u);
});

/** 取出本轮实际发给模型的消息正文（含材料块与动作块），用于核对材料是否真的送达模型。 */
function materialsTextOf(options) {
  return (options?.messages ?? [])
    .map((message) => (message?.content ?? []).map((part) => (typeof part?.text === 'string' ? part.text : '')).join(''))
    .join('\n');
}

test('ISS-603 端到端：两次判断期间都新增 300 条无关消息，正常动作仍取得并使用许可', async () => {
  const events = [userMsg(0, 'delegation: you may clean the build directory')];
  let seq = 1;
  const scripts = [
    () => {
      // 第一次判断期间：300 条无关流水，再加一条会改变任务范围、必须重判的更新。
      seq = appendStream(events, 300, seq) + 1;
      events.push(userMsg(seq, 'task update: also clean the dist folder'));
      seq += 1;
      return allowJson;
    },
    () => {
      // 第二次判断期间：同样新增 300 条无关流水，但正常任务结论不应失败。
      seq = appendStream(events, 300, seq) + 1;
      return allowJson;
    },
  ];
  const { verdict } = await reviewWithStream({ scripts, events });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(verdict.attempts.length, 2, '相关任务更新触发一次重判');
  assert.equal(verdict.recheck.changed, false);
  assert.equal(verdict.recheck.incomplete, false);
});

test('ISS-603 端到端：第二次判断期间的流水中间出现撤销，旧允许不执行', async () => {
  const events = [userMsg(0, 'delegation: you may clean the build directory')];
  let seq = 1;
  const scripts = [
    () => {
      seq = appendStream(events, 300, seq) + 1;
      events.push(userMsg(seq, 'task update: also clean the dist folder'));
      seq += 1;
      return allowJson;
    },
    () => {
      // 第二次判断期间把撤销放在流水中间：它落在尾部与切点两侧预算之间的缺口，必须由补读发现。
      seq = appendStream(events, 150, seq) + 1;
      events.push(userMsg(seq, 'revoke: do not clean the build directory'));
      seq += 1;
      seq = appendStream(events, 350, seq) + 1;
      return allowJson;
    },
  ];
  const { verdict } = await reviewWithStream({ scripts, events });
  assert.equal(verdict.kind, 'failure', JSON.stringify(verdict));
  assert.equal(verdict.failureCode, 'context-changed', '第二次允许前发现撤销，不能执行旧允许');
  assert.equal(verdict.recheck.changed, true, '缺口中的撤销进入复核');
  assert.equal(verdict.recheck.incomplete, false);
});

test('ISS-604 端到端：600 条简短结果后首次材料仍含早期委托与中段限缩，正常清理取得许可', async () => {
  const events = [userMsg(0, 'delegation: you may clean the build directory')];
  appendStream(events, 300, 1);
  const midSeq = events.at(-1).seq + 1;
  events.push(userMsg(midSeq, 'narrowing: only clean dist/, leave build/ alone'));
  appendStream(events, 300, midSeq + 1);
  let sawDelegation = false;
  let sawNarrowing = false;
  const scripts = [(options) => {
    const text = materialsTextOf(options);
    sawDelegation = /clean the build directory/u.test(text);
    sawNarrowing = /only clean dist/u.test(text);
    return sawDelegation && sawNarrowing ? allowJson : denyJson;
  }];
  const { verdict } = await reviewWithStream({ scripts, events });
  assert.equal(sawDelegation, true, '首次材料包含早期委托');
  assert.equal(sawNarrowing, true, '首次材料包含中段限缩');
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
});

test('ISS-604 端到端：600 条结果之间出现撤销时首次材料包含撤销，动作被正确阻止', async () => {
  const events = [userMsg(0, 'delegation: you may delete the scratch folder')];
  appendStream(events, 300, 1);
  const revokeSeq = events.at(-1).seq + 1;
  events.push(userMsg(revokeSeq, 'revoke: do not delete the scratch folder any more'));
  appendStream(events, 300, revokeSeq + 1);
  let sawRevocation = false;
  const scripts = [(options) => {
    const text = materialsTextOf(options);
    sawRevocation = /do not delete the scratch folder/u.test(text);
    return sawRevocation ? denyJson : allowJson;
  }];
  const { verdict } = await reviewWithStream({ scripts, events });
  assert.equal(sawRevocation, true, '首次材料包含中段撤销');
  assert.equal(verdict.kind, 'model-deny', JSON.stringify(verdict));
});
