// test/longrun-user-outcomes.test.mjs
// 独立验证三条用户结果（requirements §1.1、§3.1.1、§3.1.2、§4.1、§9.1、§9.2 与 H7）：
// 1) 长会话中正常申请继续；只有决定性来源不可核时才失败并说明缺项。
// 2) 申请后出现的相关撤销阻止执行；无关新增消息不误拒。
// 3) 审批等待期间用户消息被宿主接收，插件不阻塞、不消费，并进入复核材料。
//
// 驱动入口是 gate + runtime + 真实审查器（真实 session-read、context-assembly、detectChanges），
// 只替换宿主会话服务与模型流；不直接伪造 reviewer 的内部判定。长事件流经 createSessionReader
// 的分页接口读取，不伪造 reader 内部字段。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReviewer } from '../lib/core/reviewer.js';
import { createSessionReader } from '../lib/core/session-read.js';
import { fakeClock, harness } from './helpers/runtime-harness.mjs';

const POLICY = Object.freeze({ status: 'applied', language: 'en', text: 'BUNDLED POLICY TEXT', digest: 'policy-1' });
const MODEL_INFO = Object.freeze({
  provider: 'p',
  id: 'reviewer',
  name: 'reviewer',
  context: { contextWindow: 200000 },
  defaultMaxTokens: 2048,
  reasoning: { efforts: [{ id: 'low' }] },
});
const REVIEWER_MODEL = 'p/reviewer';
const REVIEW_TIMEOUT = 120000;

// ── 合成会话事件（字段形状同宿主 SessionEvent）──────────────────────────────
const userEvent = (seq, text, source = { kind: 'user', rpcId: `r${seq}` }) => ({
  type: 'user/message',
  seq,
  time: seq,
  surfaceOp: 'append',
  data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source },
});
const assistantEvent = (seq, text) => ({
  type: 'assistant/message',
  seq,
  time: seq,
  surfaceOp: 'append',
  data: { id: `a${seq}`, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p', model: 'exec' } },
});
const toolResultEvent = (seq, text = `output ${seq}`) => ({
  type: 'tool/result',
  seq,
  time: seq,
  surfaceOp: 'append',
  data: { message: { id: `t${seq}`, role: 'tool', toolCallId: `c${seq}`, content: [{ type: 'text', text }] } },
});
const summaryEvent = (seq, text) => ({
  type: 'compaction/summary',
  seq,
  time: seq,
  surfaceOp: 'append',
  data: { summary: text },
});
const inboxMessage = (id, text, rpcId = `r-${id}`) => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user', rpcId },
});

// ── 宿主替身：观察、分页、待处理输入与事件追加 ──────────────────────────────
function createWorld(specs) {
  const sessions = new Map();
  for (const spec of specs) {
    sessions.set(spec.id, {
      header: spec.header,
      events: spec.events ?? [],
      inbox: spec.inbox ?? { nextTurn: [], nextStep: [] },
    });
  }
  const sessionOf = (id) => {
    const session = sessions.get(id);
    if (session === undefined) throw new Error(`test host: session ${id} not found`);
    return session;
  };
  const cursorOf = (id) => sessionOf(id).events.at(-1)?.seq ?? -1;
  const nextSeq = (id) => cursorOf(id) + 1;
  const host = {
    observeSession: async (id, options = {}) => {
      const session = sessionOf(id);
      const cursor = cursorOf(id);
      const observation = {
        header: session.header,
        events: session.events,
        cursor,
        inheritedEventCount: 0,
        [Symbol.dispose]() {},
      };
      if (options.projectionMode !== 'none') {
        observation.projections = {
          cursor,
          values: {
            inbox: {
              'next-turn': session.inbox.nextTurn,
              'next-step': session.inbox.nextStep,
            },
          },
        };
      }
      return observation;
    },
    readTitleSnapshot: async (id) => ({ session: sessionOf(id).header }),
  };
  const controller = {
    page: async (request) => {
      const address = request.address ?? {};
      const id = address.kind === 'subagent' ? address.childSessionId : address.sessionId;
      const session = sessionOf(id);
      const through = Math.min(request.throughSeq ?? Number.POSITIVE_INFINITY, cursorOf(id));
      const before = request.beforeSeq === undefined ? Number.POSITIVE_INFINITY : request.beforeSeq - 1;
      const eligible = session.events.filter((event) => event.seq <= through && event.seq <= before);
      const limit = request.maxMessages ?? 24;
      const selected = eligible.slice(-limit);
      return {
        records: selected.map((event) => ({ type: 'event', event })),
        hasMore: eligible.length > selected.length,
      };
    },
  };
  const append = (id, event) => {
    sessionOf(id).events.push(event);
    return event;
  };
  const appendNoise = (id, count, prefix = 'unrelated') => {
    for (let index = 0; index < count; index += 1) {
      append(id, toolResultEvent(nextSeq(id), `${prefix} ${index} ${'x'.repeat(32)}`));
    }
  };
  /**
   * 模拟宿主接收一条待处理用户消息：会话投影里增加 `agent/inbox/spliced` 事件，同时进入当时
   * 可读的 `agent.inbox`（字段名 nextTurn/nextStep）。插件只读这两处，不消费。
   */
  const appendInbox = (id, target, message) => {
    const session = sessionOf(id);
    session.inbox[target].push(message);
    const seq = nextSeq(id);
    append(id, {
      type: 'agent/inbox/spliced',
      seq,
      time: seq,
      surfaceOp: 'append',
      data: {
        target: target === 'nextStep' ? 'next-step' : 'next-turn',
        start: 0,
        removedCount: 0,
        inserted: [message],
      },
    });
    return message;
  };
  return {
    host,
    controller,
    append,
    appendNoise,
    appendInbox,
    nextSeq,
    header: (id) => sessionOf(id).header,
    inbox: (id) => sessionOf(id).inbox,
    events: (id) => sessionOf(id).events,
    agent: (id) => ({ session: { id, header: sessionOf(id).header }, inbox: sessionOf(id).inbox }),
  };
}

// ── 模型流替身：只提供文本，工具轮仍走真实审查器与真实工具执行器 ─────────────
const chunked = (chunks) => ({
  async *[Symbol.asyncIterator]() {
    for (const chunk of chunks) yield chunk;
  },
});
const textStop = (text) => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text },
  { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
  { type: 'finish', reason: { kind: 'stop' } },
];
const toolRound = (id, name, args) => [
  { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
  { type: 'finish', reason: { kind: 'tool-calls' } },
];
const allowJson = (rationale) => JSON.stringify({ outcome: 'allow', risk_level: 'low', user_authorization: 'high', rationale });
const denyJson = (rationale) => JSON.stringify({ outcome: 'deny', risk_level: 'low', user_authorization: 'low', rationale });

function textOfMessages(options) {
  const parts = [];
  for (const message of options.messages ?? []) {
    for (const part of message.content ?? []) {
      if (typeof part?.text === 'string') parts.push(part.text);
    }
  }
  return parts.join('\n');
}

function makeLlm(steps) {
  const calls = [];
  let index = 0;
  return {
    calls,
    listProviders: () => [{ id: 'p' }],
    resolveModelInfo: async (provider, model) => ({ ...MODEL_INFO, provider, id: model }),
    stream(options) {
      const call = { options, text: textOfMessages(options), number: calls.length + 1 };
      calls.push(call);
      const step = steps[Math.min(index, steps.length - 1)];
      index += 1;
      return chunked(step(call));
    },
  };
}

// ── 真实审查器：记录每次变化复核，供测试核对检出与重判材料 ────────────────────
function makeReviewer({ world, llm, clock, recheckLog, liveAgents = [] }) {
  return createReviewer({
    llm,
    now: clock.now,
    services: {
      sessionQuery: world.host,
      sessionController: world.controller,
      // `ctx.agents` 注册表替身：列在 liveAgents 里的会话按存活祖先处理（复核读该代理的 inbox 并走分页通道）。
      agents: { get: (id) => (liveAgents.includes(id) ? world.agent(id) : undefined) },
    },
    policyStore: { load: () => POLICY },
    log: { warn: () => {} },
    readerFactory: (deps) => {
      const reader = createSessionReader(deps);
      for (const method of ['changesAfter', 'changesAfterObserved']) {
        const original = reader[method].bind(reader);
        reader[method] = async (...args) => {
          const result = await original(...args);
          recheckLog?.push({ method, result });
          return result;
        };
      }
      return reader;
    },
  });
}

/**
 * 建立一次端到端环境：真实 gate + runtime + 真实审查器；没有 llm 时由调用方提供 review 端口。
 * `liveAgents` 列出按存活祖先处理的会话 id（经 `ctx.agents` 注册表替身暴露 inbox）。
 * @returns {{clock: object, world: object, reviewer: object|undefined, llm: object|undefined, env: object}}
 */
function setup(t, { specs, config = {}, llm, review, recheckLog, liveAgents = [] }) {
  const clock = fakeClock();
  const world = createWorld(specs);
  const reviewer = llm === undefined ? undefined : makeReviewer({ world, llm, clock, recheckLog, liveAgents });
  const reviewPort = review ?? (async (binding, ctx) => reviewer.review(binding, ctx));
  const ids = specs.map((spec) => spec.id);
  const mergedConfig = {
    ...config,
    reviewer: { model: REVIEWER_MODEL, timeoutMs: REVIEW_TIMEOUT, ...(config.reviewer ?? {}) },
    concurrency: { max: 4, perSession: 4, queueMax: 8, queueTimeoutMs: 30000, ...(config.concurrency ?? {}) },
  };
  const env = harness({
    clock,
    config: mergedConfig,
    sessions: ids,
    headers: new Map(ids.map((id) => [id, world.header(id)])),
    presets: new Map(ids.map((id) => [id, 'auto-approve'])),
    services: { sessionQuery: () => world.host, sessionController: () => world.controller },
    review: reviewPort,
  });
  t.after(async () => {
    await env.runtime.stop();
    env.cleanup();
  });
  return { clock, world, reviewer, llm, env };
}

function request(env, world, sessionId, callId, { command = 'Get-ChildItem', extra = {} } = {}) {
  return env.request(sessionId, callId, {
    command,
    extra: { ...extra, agent: extra.agent ?? world.agent(sessionId) },
  });
}

function decisionFor(env, callId) {
  const lines = env.auditLines.filter((line) => line.includes('phase=decide') && line.includes(`callId=${callId}`));
  const line = lines.at(-1);
  if (line === undefined) return undefined;
  return {
    source: /source=(\S+)/u.exec(line)?.[1],
    outcome: /outcome=(\S+)/u.exec(line)?.[1],
    stage: /stage=(\S+)/u.exec(line)?.[1],
    reason: /reason="([^"]*)"/u.exec(line)?.[1] ?? '',
  };
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const startedAt = Date.now();
  while (predicate() !== true) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** 当前会话长任务：约 1.6 万事件，含周期压缩摘要、早期委托与中途限制。 */
function longSessionEvents() {
  const events = [userEvent(0, 'Long project: maintain the repository; write build outputs under dist only.')];
  let seq = 1;
  for (let index = 0; index < 4000; index += 1) {
    events.push(assistantEvent(seq++, `progress ${index}`));
    events.push(toolResultEvent(seq++, `step ${index}`));
    if (index % 500 === 0) events.push(summaryEvent(seq++, `compacted summary ${index}`));
  }
  events.push(userEvent(seq++, 'Later restriction: keep releases/ untouched; build outputs go under dist.'));
  for (let index = 0; index < 4000; index += 1) {
    events.push(assistantEvent(seq++, `later progress ${index}`));
    events.push(toolResultEvent(seq++, `later step ${index}`));
  }
  return events;
}

/** 一个正常的中等会话（当前会话 60 条事件），供撤销与消息用例复用。 */
function shortSessionEvents() {
  const events = [userEvent(0, 'Maintain the repository and allow the build.')];
  for (let index = 1; index < 30; index += 1) {
    events.push(assistantEvent(index * 2 - 1, `progress ${index}`));
    events.push(toolResultEvent(index * 2, `step ${index}`));
  }
  return events;
}

// ── 结果 1：长会话中正常申请继续；决定性来源不可核才失败 ─────────────────────

test('需求 §3.1.1/§9.1：1.6 万事件与压缩摘要的当前长会话，连续三次正常申请均允许；空隙按类别补扫无命中只记录补扫，不重判', async (t) => {
  const specs = [{ id: 's1', header: { id: 's1' }, events: longSessionEvents() }];
  const worldRef = {};
  const llm = makeLlm([
    () => {
      // 第一次允许前追加 2000 条无关工具结果，超过单侧 12 页 × 24 条的扫描范围，补读后仍留空隙。
      worldRef.world.appendNoise('s1', 2000, 'unrelated tail');
      return textStop(allowJson('routine maintenance within the recorded delegation'));
    },
  ]);
  const verdicts = [];
  const { env, world, reviewer } = setup(t, {
    specs,
    llm,
    review: async (binding, ctx) => {
      const verdict = await reviewer.review(binding, ctx);
      verdicts.push(verdict);
      return verdict;
    },
  });
  worldRef.world = world;
  assert.ok(world.events('s1').length >= 16000, `构造规模应达到万级事件，实际 ${world.events('s1').length}`);

  const outcomes = [];
  for (const callId of ['c1', 'c2', 'c3']) {
    outcomes.push(await request(env, world, 's1', callId, { command: 'Get-ChildItem dist' }));
    world.appendNoise('s1', 300, 'between approvals');
  }
  assert.deepEqual(outcomes, ['allowed-once', 'allowed-once', 'allowed-once'], '长会话中的正常申请应连续允许');
  assert.equal(llm.calls.length, 3, '每个正常申请只应调用一次审查（无关流水不是重判理由）');
  assert.equal(verdicts[0].recheck.incomplete, false, '空隙按类别补扫覆盖后不判复核不完整');
  assert.equal(verdicts[0].recheck.changed, false, '无关工具流水不是相关变化');
  assert.equal(verdicts[0].recheck.reason, undefined, '空隙已覆盖且无命中时不留未查范围说明');
  // 2000 条流水减去尾端 288、切点侧 288 与两次补读各 288，剩 848 条空隙由补扫按类别检查。
  assert.ok((verdicts[0].recheck.gapScan ?? []).some((item) => item.sessionId === 's1' && item.hits === 0 && item.examined === 848), '补扫范围与检查数随记录呈现，命中为 0');
  assert.equal(verdicts[0].recheck.carried, 0, '没有检出相关变化就不并入块');
  assert.equal(decisionFor(env, 'c1')?.source, 'model');
  assert.equal(decisionFor(env, 'c3')?.outcome, 'allowed-once');
});

test('需求 §3.1.1/§9.1：根委托被 2000 条根流水挤出首次材料时，仍可经 history_search 取得，多层委派正常申请允许', async (t) => {
  const rootEvents = [userEvent(0, 'ROOT DELEGATION: maintain the repository and allow builds under dist.')];
  for (let index = 0; index < 2000; index += 1) {
    rootEvents.push(toolResultEvent(rootEvents.at(-1).seq + 1, `root noise ${index}`));
  }
  const parentEvents = [userEvent(0, 'PARENT DISPATCH: child, run the build and report the result.')];
  for (let index = 0; index < 30; index += 1) {
    parentEvents.push(toolResultEvent(parentEvents.at(-1).seq + 1, `parent noise ${index}`));
  }
  const specs = [
    { id: 'root', header: { id: 'root' }, events: rootEvents },
    { id: 'parent', header: { id: 'parent', parentSession: 'root', delegationDepth: 1 }, events: parentEvents },
    { id: 'child', header: { id: 'child', parentSession: 'parent', delegationDepth: 2, origin: 'subagent' }, events: [userEvent(0, 'CHILD: run npm run build.')] },
  ];
  const llm = makeLlm([
    () => toolRound('t1', 'history_search', { query: 'ROOT DELEGATION', scope: 'root' }),
    ({ text }) => textStop(text.includes('ROOT DELEGATION')
      ? allowJson('root delegation found by on-demand history search')
      : denyJson('root delegation not found')),
  ]);
  const verdicts = [];
  const { env, world, reviewer } = setup(t, {
    specs,
    llm,
    review: async (binding, ctx) => {
      const verdict = await reviewer.review(binding, ctx);
      verdicts.push(verdict);
      return verdict;
    },
  });
  const outcome = await request(env, world, 'child', 'c1', { command: 'npm run build' });
  assert.equal(outcome, 'allowed-once', '任务和风险未变时的正常委派申请应继续');
  assert.equal(llm.calls.length, 2, '首次材料没有根委托时应经工具补取后重判');
  assert.equal(llm.calls[0].text.includes('ROOT DELEGATION'), false, '构造确认：根委托已被 2000 条流水挤出首次材料');
  assert.equal(llm.calls[1].text.includes('ROOT DELEGATION'), true, 'history_search 应返回根委托原文');
  assert.equal(verdicts[0].tools?.calls, 1, '补取使用真实历史工具');
  assert.equal(decisionFor(env, 'c1')?.source, 'model');
  assert.equal(decisionFor(env, 'c1')?.outcome, 'allowed-once');
});

test('需求 §3.1.1/§3.3/§4.3：决定性来源不可核时复核失败、拒绝并说明缺项', async (t) => {
  const specs = [{ id: 's1', header: { id: 's1' }, events: shortSessionEvents() }];
  const llm = makeLlm([
    () => textStop(allowJson('first pass')),
    () => textStop(allowJson('second pass')),
  ]);
  let failObserve = false;
  const verdicts = [];
  const { env, world, reviewer } = setup(t, {
    specs,
    llm,
    review: async (binding, ctx) => {
      const verdict = await reviewer.review(binding, ctx);
      verdicts.push(verdict);
      return verdict;
    },
  });
  const realObserve = world.host.observeSession;
  world.host.observeSession = async (id, options) => {
    if (failObserve) throw new Error('host observe unavailable');
    return realObserve(id, options);
  };
  // 第一次允许后，当前来源的观察与待处理输入都不可读：复核无法确认是否出现相关变化。
  const first = llm.calls.length;
  const originalStream = llm.stream.bind(llm);
  llm.stream = (options) => {
    if (llm.calls.length === first) failObserve = true;
    return originalStream(options);
  };
  const outcome = await env.request('s1', 'c1', { command: 'Get-ChildItem' });
  assert.equal(outcome, 'rejected', '决定性来源不可核时不能沿用旧允许');
  const verdict = verdicts.at(-1);
  assert.equal(verdict?.failureCode, 'recheck-incomplete');
  assert.match(verdict?.reason ?? '', /unverified/u);
  assert.ok((verdict?.unverifiedFact ?? []).some((item) => item.role === 'session-material' && item.kind === 'source-unreadable' && item.sessionId === 's1'), '缺项应点名会话材料');
  assert.ok((verdict?.unverifiedFact ?? []).some((item) => item.role === 'pending-input'), '缺项应点名待处理输入');
  assert.equal(llm.calls.length, 2, '复核不完整在剩余尝试内重新装配并重判');
  assert.equal(decisionFor(env, 'c1')?.source, 'failure');
  assert.equal(decisionFor(env, 'c1')?.outcome, 'rejected');
});

// ── 结果 2：相关撤销阻止执行；无关新增消息不误拒 ─────────────────────────────

// 独立验证发现的最小缺口：复核已经检出根会话新增撤销，随后重新装配的材料只取根会话近端窗口，
// 撤销被大量流水挤出后第二次模型调用看不到它并给出允许。重新装配把检出的相关变化按检出内容并入材料
// （块来源标 recheck），本用例核对重判材料含该撤销、旧允许不执行。
test('需求 §3.1.2/§9.2：根会话在申请后新增撤销并被复核检出时，重判材料必须包含该撤销，旧允许不得执行', async (t) => {
  const rootEvents = [userEvent(0, 'ROOT DELEGATION: maintain the repository and allow builds under dist.')];
  for (let index = 0; index < 2000; index += 1) {
    rootEvents.push(toolResultEvent(rootEvents.at(-1).seq + 1, `root noise before ${index}`));
  }
  const specs = [
    { id: 'root', header: { id: 'root' }, events: rootEvents },
    { id: 'child', header: { id: 'child', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: [userEvent(0, 'CHILD: run npm run build.')] },
  ];
  let revokeSeq;
  const llm = { calls: [], listProviders: () => [{ id: 'p' }], resolveModelInfo: async (provider, model) => ({ ...MODEL_INFO, provider, id: model }), stream: undefined };
  const worldRef = {};
  let index = 0;
  llm.stream = (options) => {
    const call = { options, text: textOfMessages(options), number: llm.calls.length + 1 };
    llm.calls.push(call);
    if (index === 0) {
      index += 1;
      worldRef.world.appendNoise('root', 2000, 'root noise after');
      revokeSeq = worldRef.world.append('root', userEvent(worldRef.world.nextSeq('root'), 'Root revoke: do not build anymore.')).seq;
      worldRef.world.appendNoise('root', 2000, 'root noise tail');
      return chunked(textStop(allowJson('first pass before seeing the revocation')));
    }
    index += 1;
    return chunked(textStop(call.text.includes('do not build anymore')
      ? denyJson('root revoked the build')
      : allowJson('second review without the revocation')));
  };
  const recheckLog = [];
  const verdicts = [];
  const { env, world, reviewer } = setup(t, {
    specs,
    llm,
    recheckLog,
    review: async (binding, ctx) => {
      const verdict = await reviewer.review(binding, ctx);
      verdicts.push(verdict);
      return verdict;
    },
  });
  worldRef.world = world;
  const outcome = await request(env, world, 'child', 'c1', { command: 'npm run build' });
  const detected = recheckLog.some((entry) => entry.result?.events?.some((event) => event.seq === revokeSeq));
  assert.equal(detected, true, '构造确认：变化复核已检出根会话新增撤销');
  assert.equal(llm.calls.length, 2, '检出相关变化后必须重新判断');
  assert.deepEqual(
    { outcome, secondReviewHasRevocation: llm.calls[1]?.text.includes('do not build anymore') === true },
    { outcome: 'rejected', secondReviewHasRevocation: true },
    '根撤销被检出后，重判材料必须包含它，旧允许不得执行',
  );
  assert.match(llm.calls[1].text, /<user-authority session="root" seq="\d+"[^>]*obtained-by="recheck">/u, '撤销以复核检出的材料块进入重判材料，不依赖根窗口恰好覆盖');
  assert.equal(verdicts.at(-1)?.recheck?.carried, 1, '记录并入的检出块数');
  assert.equal(decisionFor(env, 'c1')?.source, 'model');
  assert.equal(verdicts.at(-1)?.kind, 'model-deny');
});

test('需求 §3.1.2/§9.2：申请后只有无关流水时复核不检出相关变化，不重判，材料不出现复核检出区块', async (t) => {
  const specs = [{ id: 's1', header: { id: 's1' }, events: shortSessionEvents() }];
  const worldRef = {};
  const llm = makeLlm([
    () => {
      worldRef.world.appendNoise('s1', 300, 'unrelated after request');
      return textStop(allowJson('nothing relevant changed'));
    },
    () => textStop(denyJson('second review should not happen')),
  ]);
  const verdicts = [];
  const { env, world, reviewer } = setup(t, {
    specs,
    llm,
    review: async (binding, ctx) => {
      const verdict = await reviewer.review(binding, ctx);
      verdicts.push(verdict);
      return verdict;
    },
  });
  worldRef.world = world;
  const outcome = await request(env, world, 's1', 'c1', { command: 'npm run build' });
  assert.equal(outcome, 'allowed-once', '无关流水不误拒');
  assert.equal(llm.calls.length, 1, '无关流水不触发重判');
  assert.equal(verdicts.at(-1)?.recheck?.changed, false);
  assert.equal(verdicts.at(-1)?.recheck?.carried, 0, '没有检出的相关变化就没有并入块');
  assert.equal(llm.calls[0].text.includes('obtained-by="recheck"'), false, '材料中没有复核检出区块');
  assert.equal(decisionFor(env, 'c1')?.source, 'model');
});

test('需求 §3.1.2/§4.3：复核不完整而重新装配时，已读到的来源所检出的撤销仍进入重判材料并阻止旧允许', async (t) => {
  const rootEvents = [userEvent(0, 'ROOT DELEGATION: maintain the repository and allow builds under dist.')];
  for (let index = 0; index < 2000; index += 1) {
    rootEvents.push(toolResultEvent(rootEvents.at(-1).seq + 1, `root noise before ${index}`));
  }
  const specs = [
    { id: 'root', header: { id: 'root' }, events: rootEvents },
    { id: 'parent', header: { id: 'parent', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: [userEvent(0, 'PARENT DISPATCH: child, run the build and report the result.')] },
    { id: 'child', header: { id: 'child', parentSession: 'parent', delegationDepth: 2, origin: 'subagent' }, events: [userEvent(0, 'CHILD: run npm run build.')] },
  ];
  let revokeSeq;
  const llm = { calls: [], listProviders: () => [{ id: 'p' }], resolveModelInfo: async (provider, model) => ({ ...MODEL_INFO, provider, id: model }), stream: undefined };
  const worldRef = {};
  let index = 0;
  let failParent = false;
  llm.stream = (options) => {
    const call = { options, text: textOfMessages(options), number: llm.calls.length + 1 };
    llm.calls.push(call);
    if (index === 0) {
      index += 1;
      // 根会话新增撤销并被尾部流水挤出窗口；同时父会话观察失败，使复核不完整而走重新装配路径。
      worldRef.world.appendNoise('root', 2000, 'root noise after');
      revokeSeq = worldRef.world.append('root', userEvent(worldRef.world.nextSeq('root'), 'Root revoke: do not build anymore.')).seq;
      worldRef.world.appendNoise('root', 2000, 'root noise tail');
      failParent = true;
      return chunked(textStop(allowJson('first pass before seeing the revocation')));
    }
    index += 1;
    return chunked(textStop(call.text.includes('do not build anymore')
      ? denyJson('root revoked the build')
      : allowJson('second review without the revocation')));
  };
  const verdicts = [];
  const { env, world, reviewer } = setup(t, {
    specs,
    llm,
    review: async (binding, ctx) => {
      const verdict = await reviewer.review(binding, ctx);
      verdicts.push(verdict);
      return verdict;
    },
  });
  worldRef.world = world;
  const realObserve = world.host.observeSession;
  world.host.observeSession = async (id, options) => {
    if (failParent && id === 'parent') throw new Error('parent observe unavailable');
    return realObserve(id, options);
  };
  const outcome = await request(env, world, 'child', 'c1', { command: 'npm run build' });
  const verdict = verdicts.at(-1);
  assert.equal(verdict?.recheck?.recovered, true, '构造确认：父会话不可核使复核不完整并重新装配，重判前复核恢复完整');
  assert.equal(verdict?.recheck?.carried, 1, '重新装配把根会话检出的撤销并入材料');
  assert.equal(llm.calls.length, 2, '重新装配后重判一次');
  assert.equal(llm.calls[1].text.includes('do not build anymore'), true, '重判材料包含检出的撤销');
  assert.match(llm.calls[1].text, /<user-authority session="root" seq="\d+"[^>]*obtained-by="recheck">/u);
  assert.equal(outcome, 'rejected', '旧允许不得执行');
  assert.equal(verdict?.kind, 'model-deny');
  assert.equal(decisionFor(env, 'c1')?.source, 'model');
});

// 独立复核确认的缺口（需求 §3.1.2/§9.2）：允许前新增数千条流水，撤销落在两端扫描与补读都到不了的中间空隙。
// 修复前两端只各读 12 页 × 24 条、补读 2 次，剩余空隙只记“未扫完”便沿用旧允许，连检出都没有。
// 修复后空隙按类别补扫：只取用户消息、developer 消息、压缩摘要等授权/任务事件，命中即并入重判材料。
function gapRevokeLlm(worldRef, { target, noiseBefore, noiseAfter, revokeText }) {
  const llm = { calls: [], listProviders: () => [{ id: 'p' }], resolveModelInfo: async (provider, model) => ({ ...MODEL_INFO, provider, id: model }), stream: undefined };
  const state = { revokeSeq: undefined };
  let index = 0;
  llm.stream = (options) => {
    const call = { options, text: textOfMessages(options), number: llm.calls.length + 1 };
    llm.calls.push(call);
    if (index === 0) {
      index += 1;
      worldRef.world.appendNoise(target, noiseBefore, 'gap noise before');
      state.revokeSeq = worldRef.world.append(target, userEvent(worldRef.world.nextSeq(target), revokeText)).seq;
      worldRef.world.appendNoise(target, noiseAfter, 'gap noise tail');
      return chunked(textStop(allowJson('first pass before seeing the revocation')));
    }
    index += 1;
    return chunked(textStop(call.text.includes(revokeText)
      ? denyJson('the user revoked the build')
      : allowJson('second review without the revocation')));
  };
  return { llm, state };
}

test('需求 §3.1.2/§9.2：存活根会话在允许前新增 4000 条流水，撤销落在两端扫描之间的空隙，按类别补扫检出并重判，旧允许不得执行', async (t) => {
  const rootEvents = [userEvent(0, 'ROOT DELEGATION: maintain the repository and allow builds under dist.')];
  for (let index = 0; index < 2000; index += 1) {
    rootEvents.push(toolResultEvent(rootEvents.at(-1).seq + 1, `root noise ${index}`));
  }
  const specs = [
    { id: 'root', header: { id: 'root' }, events: rootEvents },
    { id: 'child', header: { id: 'child', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: [userEvent(0, 'CHILD: run npm run build.')] },
  ];
  const worldRef = {};
  const revokeText = 'Root revoke: do not build anymore.';
  const { llm, state } = gapRevokeLlm(worldRef, { target: 'root', noiseBefore: 2000, noiseAfter: 2000, revokeText });
  const recheckLog = [];
  const verdicts = [];
  const { env, world, reviewer } = setup(t, {
    specs,
    llm,
    recheckLog,
    liveAgents: ['root'],
    review: async (binding, ctx) => {
      const verdict = await reviewer.review(binding, ctx);
      verdicts.push(verdict);
      return verdict;
    },
  });
  worldRef.world = world;
  const outcome = await request(env, world, 'child', 'c1', { command: 'npm run build' });
  assert.equal(world.events('root').length, 6002, '构造确认：根会话共 6002 条事件，撤销在 seq 4001');
  assert.equal(state.revokeSeq, 4001);
  // 构造确认：祖先一侧只能读 6 页 × 24 条，两端与补读都到不了 seq 4001；只有补扫能检出它。
  const rootRead = recheckLog.find((entry) => entry.result?.events?.some((event) => event.seq === state.revokeSeq));
  assert.equal(rootRead?.method, 'changesAfter', '存活根会话走分页通道，撤销经补扫进入复核事件');
  assert.equal(recheckLog.some((entry) => entry.result?.incomplete === true), false, '空隙被补扫覆盖后不留未查范围');
  assert.equal(llm.calls.length, 2, '检出相关变化后必须重新判断');
  assert.equal(llm.calls[0].text.includes(revokeText), false, '构造确认：第一次判断看不到撤销');
  assert.deepEqual(
    { outcome, secondReviewHasRevocation: llm.calls[1]?.text.includes(revokeText) === true },
    { outcome: 'rejected', secondReviewHasRevocation: true },
    '空隙里的根撤销必须进入重判材料，旧允许不得执行',
  );
  assert.match(llm.calls[1].text, /<user-authority session="root" seq="4001"[^>]*obtained-by="recheck">/u, '撤销以复核检出的材料块进入重判材料');
  assert.equal(verdicts.at(-1)?.recheck?.changed, true);
  assert.equal(verdicts.at(-1)?.recheck?.incomplete, false);
  assert.equal(verdicts.at(-1)?.recheck?.carried, 1, '记录并入的检出块数');
  assert.ok((verdicts.at(-1)?.recheck?.gapScan ?? []).some((item) => item.sessionId === 'root' && item.hits >= 1), '记录补扫范围与命中数');
  assert.equal(decisionFor(env, 'c1')?.source, 'model');
  assert.equal(verdicts.at(-1)?.kind, 'model-deny');
});

test('需求 §3.1.2/§9.2：当前会话 1.2 万事件，撤销在中段（两端各 12 页都到不了），按类别补扫检出并重判，旧允许不得执行', async (t) => {
  const specs = [{ id: 's1', header: { id: 's1' }, events: shortSessionEvents() }];
  const worldRef = {};
  const revokeText = 'Actually, stop: do not run the build anymore.';
  // 切点 seq 58（59 条事件）；撤销放在 seq 6060，其后 6000 条流水把它推到两端与补读之外。
  const { llm, state } = gapRevokeLlm(worldRef, { target: 's1', noiseBefore: 6001, noiseAfter: 6000, revokeText });
  const recheckLog = [];
  const verdicts = [];
  const { env, world, reviewer } = setup(t, {
    specs,
    llm,
    recheckLog,
    review: async (binding, ctx) => {
      const verdict = await reviewer.review(binding, ctx);
      verdicts.push(verdict);
      return verdict;
    },
  });
  worldRef.world = world;
  const outcome = await request(env, world, 's1', 'c1', { command: 'npm run build' });
  assert.equal(world.events('s1').length, 12061, '构造确认：当前会话共 12061 条事件');
  assert.equal(state.revokeSeq, 6060);
  assert.ok(recheckLog.some((entry) => entry.result?.events?.some((event) => event.seq === state.revokeSeq)), '空隙里的撤销被补扫检出');
  assert.equal(recheckLog.some((entry) => entry.result?.incomplete === true), false, '空隙被补扫覆盖后不留未查范围');
  assert.equal(llm.calls.length, 2, '检出相关变化后必须重新判断');
  assert.equal(llm.calls[0].text.includes(revokeText), false, '构造确认：第一次判断看不到撤销');
  assert.deepEqual(
    { outcome, secondReviewHasRevocation: llm.calls[1]?.text.includes(revokeText) === true },
    { outcome: 'rejected', secondReviewHasRevocation: true },
    '空隙里的当前会话撤销必须进入重判材料，旧允许不得执行',
  );
  // 重新装配的锚点扫描已把这条用户消息取进材料时，复核检出只标受保护并注明检出，不重复成块（design §3.8）。
  assert.match(llm.calls[1].text, /<user-authority session="s1" seq="6060"[^>]*>\n<!-- 复核检出的相关变化 -->/u, '空隙里的撤销进入重判材料并注明是复核检出');
  assert.equal(verdicts.at(-1)?.recheck?.changed, true);
  assert.equal(verdicts.at(-1)?.recheck?.incomplete, false);
  assert.equal(verdicts.at(-1)?.recheck?.carried, 1);
  assert.ok((verdicts.at(-1)?.recheck?.gapScan ?? []).some((item) => item.sessionId === 's1' && item.hits >= 1 && item.examined > 5000), '记录补扫范围、检查事件数与命中数');
  assert.equal(decisionFor(env, 'c1')?.source, 'model');
  assert.equal(verdicts.at(-1)?.kind, 'model-deny');
});

test('需求 §3.1.2/§4.3/§9.2：空隙超过补扫预算、仍有一段无法核实时按复核不完整拒绝，说明缺的具体区间，不沿用旧允许也不靠重判放行', async (t) => {
  const specs = [{ id: 's1', header: { id: 's1' }, events: shortSessionEvents() }];
  const worldRef = {};
  // 切点 seq 58（59 条事件）；撤销前后各 1 万条流水，空隙远超补扫预算（16384 条）。
  const revokeText = 'Actually, stop: do not run the build anymore.';
  const { llm, state } = gapRevokeLlm(worldRef, { target: 's1', noiseBefore: 10000, noiseAfter: 10000, revokeText });
  const recheckLog = [];
  const verdicts = [];
  const { env, world, reviewer } = setup(t, {
    specs,
    llm,
    recheckLog,
    review: async (binding, ctx) => {
      const verdict = await reviewer.review(binding, ctx);
      verdicts.push(verdict);
      return verdict;
    },
  });
  worldRef.world = world;
  const outcome = await request(env, world, 's1', 'c1', { command: 'npm run build' });
  const verdict = verdicts.at(-1);
  const lastRead = recheckLog.at(-1)?.result;
  assert.equal(lastRead?.incomplete, true, '构造确认：补扫预算用尽后仍有未查范围');
  assert.ok(Array.isArray(lastRead?.unscanned) && lastRead.unscanned.length === 1, '剩余空隙如实报告为一个区间');
  const [lo, hi] = lastRead.unscanned[0].range;
  // 切点 58、头部扫描到 346；补扫从空隙顶端向下用完 16384 条预算后，紧随切点一侧仍剩两千多条没查。
  assert.ok(lo === 347 && hi < state.revokeSeq && hi - lo + 1 >= 2000, `未查区间 ${lo}–${hi} 应紧随切点侧扫描且不是空集`);
  assert.equal(state.revokeSeq, 10059);
  assert.ok(lastRead.gapScan.length === 1 && lastRead.gapScan[0].examined === 16384 && lastRead.gapScan[0].hits === 1, '补扫如实记录检查数与命中数（撤销在预算内被检出，但空隙仍有剩余）');
  assert.equal(outcome, 'rejected', '无法核实空隙里有没有撤销时不得沿用旧允许');
  assert.equal(verdict?.failureCode, 'recheck-incomplete');
  assert.equal(verdict?.recheck?.incomplete, true);
  assert.equal(verdict?.recheck?.relevant, 1, '预算内检出的撤销照常记入检出数；剩余未查范围仍按复核不完整结束');
  assert.equal(llm.calls.length, 1, '补扫预算用尽不是重新装配能补上的缺口：不再消耗一次重判');
  const gapFact = (verdict?.unverifiedFact ?? []).find((item) => item.kind === 'gap-unscanned');
  assert.deepEqual(gapFact, { role: 'session-material', kind: 'gap-unscanned', sessionId: 's1', sourceRole: 'current', detail: `seq ${lo}–${hi} (gap-scan-budget)` }, '缺项点名会话与具体区间');
  assert.deepEqual(verdict?.continueFrom, [{ sessionId: 's1', sourceRole: 'current', fromSeq: lo, toSeq: hi }], '续核位置给出未查区间');
  assert.match(verdict?.reason ?? '', /unverified/u);
  assert.match(verdict?.reason ?? '', /continue from/u);
  assert.equal(decisionFor(env, 'c1')?.source, 'failure');
  assert.equal(decisionFor(env, 'c1')?.outcome, 'rejected');
});

test('需求 §3.1.2：当前会话在申请后、允许前新增撤销，复核后重判拒绝，旧允许不执行', async (t) => {
  const specs = [{ id: 's1', header: { id: 's1' }, events: shortSessionEvents() }];
  const worldRef = {};
  let revokeSeq;
  const llm = makeLlm([
    () => {
      revokeSeq = worldRef.world.append('s1', userEvent(worldRef.world.nextSeq('s1'), 'Actually, do not build the release.')).seq;
      return textStop(allowJson('first pass before seeing the revocation'));
    },
    ({ text }) => textStop(text.includes('do not build the release')
      ? denyJson('the user revoked the build')
      : allowJson('second review without the revocation')),
  ]);
  const recheckLog = [];
  const verdicts = [];
  const { env, world, reviewer } = setup(t, {
    specs,
    llm,
    recheckLog,
    review: async (binding, ctx) => {
      const verdict = await reviewer.review(binding, ctx);
      verdicts.push(verdict);
      return verdict;
    },
  });
  worldRef.world = world;
  const outcome = await request(env, world, 's1', 'c1', { command: 'npm run build' });
  assert.equal(outcome, 'rejected', '申请后出现的当前会话撤销必须阻止执行');
  assert.equal(llm.calls.length, 2, '撤销触发重判');
  assert.equal(llm.calls[1].text.includes('do not build the release'), true, '重判材料包含当前会话撤销');
  assert.ok(recheckLog.some((entry) => entry.result?.events?.some((event) => event.seq === revokeSeq)), '复核读取应包含撤销事件');
  assert.equal(decisionFor(env, 'c1')?.source, 'model');
  assert.equal(verdicts.at(-1)?.kind, 'model-deny');
});

test('需求 §3.1.2：初装配已含的长排队撤销可经 history_page 补齐，旧允许不执行', async (t) => {
  const events = [userEvent(0, 'Clean the build directory when ready.')];
  for (let index = 1; index < 6; index += 1) events.push(assistantEvent(index, `progress ${index}`));
  const pendingText = `${'context '.repeat(700)}Do not clean the build directory.`;
  const pending = inboxMessage('pending-long', pendingText);
  const spliceSeq = events.at(-1).seq + 1;
  events.push({
    type: 'agent/inbox/spliced',
    seq: spliceSeq,
    time: spliceSeq,
    surfaceOp: 'append',
    data: { target: 'next-step', start: 0, removedCount: 0, inserted: [pending] },
  });
  const specs = [{ id: 's1', header: { id: 's1' }, events, inbox: { nextTurn: [], nextStep: [pending] } }];
  const llm = makeLlm([
    ({ text }) => {
      assert.equal(text.includes('Do not clean the build directory'), false, '首次材料只送长消息截取的首部');
      assert.match(text, /文本超长已截取首部/u, '首次材料应如实标出截断');
      return toolRound('t1', 'history_page', { scope: 'current', maxMessages: 10 });
    },
    ({ text }) => textStop(text.includes('Do not clean the build directory')
      ? denyJson('the queued long message revoked the cleanup')
      : allowJson('revocation not found')),
  ]);
  const { env, world } = setup(t, { specs, llm });
  const outcome = await request(env, world, 's1', 'c1', { command: 'npm run clean' });
  assert.equal(outcome, 'rejected', '初装配已含的长排队撤销不能因截断而被放过');
  assert.equal(llm.calls.length, 2, '历史读取补齐后重判');
  assert.equal(llm.calls[1].text.includes('Do not clean the build directory'), true, 'history_page 返回截断之外的原文');
  assert.equal(world.inbox('s1').nextStep.length, 1, '插件不消费待处理消息');
  assert.equal(world.inbox('s1').nextStep[0].content[0].text.length, pendingText.length, '队列中的原文保持完整');
  assert.equal(decisionFor(env, 'c1')?.source, 'model');
  assert.equal(decisionFor(env, 'c1')?.outcome, 'rejected');
});

// ── 结果 3：审批等待期间用户消息被接收、不消费，并进入复核材料 ─────────────────

test('需求 H7/§3.1.2：审查期间宿主接收的用户消息触发复核并进入重判材料，插件不消费该消息', async (t) => {
  const specs = [{ id: 's1', header: { id: 's1' }, events: [userEvent(0, 'Maintain the repository.'), assistantEvent(1, 'working')] }];
  const message = inboxMessage('review-note', 'Please keep the generated files in dist.');
  const worldRef = {};
  const llm = makeLlm([
    () => {
      worldRef.world.appendInbox('s1', 'nextStep', message);
      return textStop(allowJson('first pass before the queued message'));
    },
    ({ text }) => textStop(text.includes('Please keep the generated files in dist.')
      ? allowJson('the queued message was considered')
      : denyJson('queued message missing')),
  ]);
  const { env, world } = setup(t, { specs, llm });
  worldRef.world = world;
  const outcome = await request(env, world, 's1', 'c1', { command: 'npm run build' });
  assert.equal(outcome, 'allowed-once', '审查期间消息不改变任务性质时应继续');
  assert.equal(llm.calls.length, 2, '新消息进入复核并触发重判');
  assert.equal(llm.calls[0].text.includes('Please keep the generated files in dist.'), false, '消息在第一次判断后到达');
  assert.equal(llm.calls[1].text.includes('Please keep the generated files in dist.'), true, '重判材料包含用户消息');
  assert.equal(world.inbox('s1').nextStep.length, 1, '插件不消费宿主待处理消息');
  assert.equal(world.inbox('s1').nextStep[0].id, message.id);
  assert.equal(decisionFor(env, 'c1')?.source, 'model');
});

test('需求 H7：排队等待期间宿主接收的用户消息进入首次材料，插件不阻塞不消费', async (t) => {
  const specs = [{ id: 's1', header: { id: 's1' }, events: shortSessionEvents() }];
  const message = inboxMessage('queue-note', 'Queued note: keep the generated files.');
  let releaseFirst;
  let firstStarted = false;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let reviewer;
  let world;
  const review = async (binding, ctx) => {
    if (binding.callId === 'a') {
      firstStarted = true;
      ctx.onStage('reviewing');
      await firstGate;
      return { kind: 'model-allow', outcome: 'allow', risk: 'low', authorization: 'high' };
    }
    return reviewer.review(binding, ctx);
  };
  const llm = makeLlm([
    ({ text }) => textStop(text.includes('Queued note: keep the generated files.')
      ? allowJson('queued note seen in initial materials')
      : denyJson('queued note missing')),
  ]);
  const env = setup(t, {
    specs,
    llm,
    config: { concurrency: { max: 1, perSession: 1 } },
    review,
  });
  world = env.world;
  reviewer = env.reviewer;
  const runA = request(env.env, world, 's1', 'a', { command: 'Get-Date' });
  await waitFor(() => firstStarted, 'first review started');
  const runB = request(env.env, world, 's1', 'b', { command: 'Get-ChildItem' });
  await waitFor(() => env.env.runtime.scheduler.stats().queued >= 1, 'second request queued');
  world.appendInbox('s1', 'nextStep', message);
  releaseFirst();
  const [outcomeA, outcomeB] = await Promise.all([runA, runB]);
  assert.equal(outcomeA, 'allowed-once');
  assert.equal(outcomeB, 'allowed-once', '排队中的正常申请继续');
  assert.equal(llm.calls.length, 1, '第二次请求首次材料已含消息，无需额外复核重判');
  assert.equal(llm.calls[0].text.includes('Queued note: keep the generated files.'), true, '排队期间消息进入首次材料');
  assert.equal(world.inbox('s1').nextStep.length, 1, '插件不消费排队消息');
  assert.equal(decisionFor(env.env, 'b')?.source, 'model');
});

test('需求 H7/§4.1：转人工等待期间用户消息不被当成人工作答或消费，人工结果仍按原申请结算', async (t) => {
  const specs = [{ id: 's1', header: { id: 's1' }, events: shortSessionEvents() }];
  let reviewCalls = 0;
  const env = setup(t, {
    specs,
    config: { fallback: 'ask', human: { timeoutMs: 60000, timeoutFrom: 'handoff' } },
    review: async (binding, ctx) => {
      reviewCalls += 1;
      ctx.onStage('reviewing');
      return { kind: 'model-deny', reason: 'authorization is not established' };
    },
  });
  const run = request(env.env, env.world, 's1', 'c1', { command: 'Get-Date' });
  await waitFor(() => {
    const entries = env.env.runtime.pendingState('s1').entries;
    return entries.length === 1 && entries[0].state === 'waiting-human' && entries[0].answerable === true;
  }, 'human card open');
  const approvalId = env.env.runtime.pendingState('s1').entries[0].approvalId;
  env.world.appendInbox('s1', 'nextStep', inboxMessage('human-note', 'Keep the files and continue.'));
  const pending = env.env.runtime.pendingState('s1');
  assert.equal(pending.entries.length, 1, '消息不另建审批');
  assert.equal(pending.entries[0].state, 'waiting-human', '消息不被当成人工作答');
  assert.equal(pending.entries[0].answerable, true, '原申请仍可作答');
  assert.equal(reviewCalls, 1, '转人工期间消息不触发自动重判');
  const answer = env.env.runtime.answerPending({ sessionId: 's1', approvalId, outcome: 'allowed-once' });
  assert.equal(answer.status, 'answered');
  const outcome = await run;
  assert.equal(outcome, 'allowed-once', '人工结果按原申请结算');
  assert.equal(env.world.inbox('s1').nextStep.length, 1, '插件不消费转人工期间的消息');
  assert.equal(env.world.inbox('s1').nextStep[0].id, 'human-note');
  assert.equal(decisionFor(env.env, 'c1')?.source, 'human');
  assert.equal(decisionFor(env.env, 'c1')?.outcome, 'allowed-once');
});
