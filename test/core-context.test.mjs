// test/core-context.test.mjs — 上下文装配（design §3）：来源分级、固定切点、窗口与翻页、祖先材料、压缩摘要、增量缓存、预算与省略、按需历史工具、变化复核。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyEvent, textOf, isRelevantChange, extractAnchors, isHumanMessage } from '../lib/core/sources.js';
import { createSessionReader, normalizeEvent, sliceMessages } from '../lib/core/session-read.js';
import { createExtractCache, planUpdate, identityOfHeader } from '../lib/core/extract-cache.js';
import { assembleContext, planWindow, estimateTokens, renderMaterials, renderMaterialStatus, detectChanges, actionBlockOf, resolveChain } from '../lib/core/context-assembly.js';
import { createHistoryTools } from '../lib/core/history-tools.js';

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
const agentMessage = (seq, text, senderSessionId) => ({ type: 'user/message', seq, time: nextTime(), data: { message: { id: `g${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'agent-message', senderSessionId, form: 'relay' } } }, surfaceOp: 'append' });
const turnStart = (seq) => ({ type: 'turn/start', seq, time: nextTime(), data: { turn: 1 } });
const descriptor = (seq, data) => ({ type: 'subagent/descriptor', seq, time: nextTime(), data });

/** 建立假的宿主读取环境：sessionQuery.observeSession 与（可选）sessionController.page。 */
function fakeHost(sessions, { withController = true, pageFails = false, observeFails = [] } = {}) {
  const log = { observe: 0, page: 0, disposed: 0 };
  const sessionQuery = {
    observeSession: async (id, options) => {
      log.observe += 1;
      if (observeFails.includes(id)) throw new Error(`session ${id} unreadable`);
      const session = sessions[id];
      if (session === undefined) throw Object.assign(new Error('session not found'), { code: 'SESSION_QUERY_NOT_FOUND' });
      const events = typeof session.events === 'function' ? session.events() : session.events;
      return { source: 'live', header: session.header ?? { id }, events, cursor: events.at(-1)?.seq ?? -1, inheritedEventCount: session.inheritedEventCount ?? 0, [Symbol.dispose]: () => { log.disposed += 1; } };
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
          const session = sessions[request.address.sessionId];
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

test('装配：压缩摘要与 compact-checkpoint 配对去重并标注替代范围；只保留最新一份；待处理输入按原来源分级；缺指令时读当前 AGENTS.md 并标注', async () => {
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
  assert.ok(materials.materialStatus.omissions.some((item) => item.category === 'summary' && item.seq === 2 && /最新一份/u.test(item.reason)));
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

// ── 变化复核 ─────────────────────────────────────────────────────────────

test('变化复核：切点后新增用户消息/派单/摘要或 inbox 待处理输入才算相关变化；无关流水不算；读取失败记不完整', async () => {
  const events = [userMsg(0, 'task'), toolCall(1, 'pwsh', { command: 'ls' }), toolResult(2, 1, 'out')];
  let cursor = 2;
  const sessions = { s1: { header: { id: 's1', parentSession: 'root' }, events: () => events.slice(0, cursor + 1) }, root: { header: { id: 'root' }, events: () => rootEvents.slice(0, rootCursor + 1) } };
  let rootEvents = [userMsg(0, 'root task')];
  let rootCursor = 0;
  const host = fakeHost(sessions);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const materials = await assembleContext({ binding: bindingOf('s1', { sessionInfo: { kind: 'subagent', parentSession: 'root', delegationDepth: 1 } }), cfg: {}, reader });
  assert.equal(materials.cutSeq, 2);
  // 同一 reader 内初始观察是固定切面；变化复核用 fresh 观察读取最新日志。
  const freshReader = () => reader;
  assert.equal((await detectChanges({ materials, reader: freshReader() })).changed, false);
  cursor = 4;
  events.push(assistant(3, 'x'), toolResult(4, 1, 'out2'));
  assert.equal((await detectChanges({ materials, reader: freshReader() })).changed, false, '工具流水不是相关变化');
  cursor = 5;
  events.push(userMsg(5, 'actually, stop'));
  const changed = await detectChanges({ materials, reader: freshReader() });
  assert.equal(changed.changed, true);
  assert.deepEqual(changed.relevant.map((item) => `${item.role}:${item.seq}:${item.category}`), ['current:5:user-authority']);
  assert.equal(changed.incomplete, false);
  rootCursor = 1;
  rootEvents.push(agentMessage(1, 'new dispatch', 'root'));
  const parentChanged = await detectChanges({ materials, reader: freshReader() });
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
