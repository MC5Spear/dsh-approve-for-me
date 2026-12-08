// test/longrun-user-outcomes.test.mjs
// 独立验证三条用户结果（requirements §1.1、§3.1.1、§3.1.2、§4.1、§9.1、§9.2 与 H7）：
// 1) 长会话中正常申请继续；只有决定性来源不可核时才失败并说明缺项。
// 2) 申请后出现的相关撤销阻止执行；无关新增消息不误拒。
// 3) 审批等待期间用户消息被宿主接收，插件不阻塞、不消费，并进入复核材料。
// 另验证 ISS-639：长会话的审查任务仍在按需续查时人工先答，结果立即交宿主、不等记录写入。
//
// 驱动入口是 gate + runtime + 真实审查器（真实 session-read、context-assembly、detectChanges），
// 只替换宿主会话服务与模型流；不直接伪造 reviewer 的内部判定。长事件流经 createSessionReader
// 的分页接口读取，不伪造 reader 内部字段。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReviewer } from '../lib/core/reviewer.js';
import { createSessionReader } from '../lib/core/session-read.js';
import { createIntakeLedger } from '../lib/core/intake.js';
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
    /** 宿主存活会话对象：`seq` 是下一个事件编号（日志长度），供接件账本采样祖先位置。 */
    live: (id) => (sessions.has(id) ? { id, seq: nextSeq(id), header: sessionOf(id).header } : undefined),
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
 * `withIntake` 提供接件账本：宿主 `ctx.sessions.get` 按当前日志长度报告存活会话，测试在申请前记下 asked 事件。
 * `records` 建立记录存储；`redact` 替换出口处理（用于让记录写入停在写链里）。
 * @returns {{clock: object, world: object, reviewer: object|undefined, llm: object|undefined, env: object, ledger: object|undefined}}
 */
function setup(t, { specs, config = {}, llm, review, recheckLog, liveAgents = [], withIntake = false, records = false, redact }) {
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
  const ledger = withIntake ? createIntakeLedger({ sessions: () => ({ get: (id) => world.live(id) }) }) : undefined;
  const env = harness({
    clock,
    config: mergedConfig,
    sessions: ids,
    headers: new Map(ids.map((id) => [id, world.header(id)])),
    presets: new Map(ids.map((id) => [id, 'auto-approve'])),
    services: { sessionQuery: () => world.host, sessionController: () => world.controller, ...(ledger === undefined ? {} : { intake: () => ledger }) },
    review: reviewPort,
    records,
    ...(redact === undefined ? {} : { redact }),
  });
  t.after(async () => {
    await env.runtime.stop();
    env.cleanup();
  });
  return { clock, world, reviewer, llm, env, ledger };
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

test('需求 §3.1.1/§9.1：1.6 万事件与压缩摘要的当前长会话，连续三次正常申请均允许；申请后的流水不触发重判', async (t) => {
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
  assert.equal(llm.calls.length, 3, '每个正常申请只应调用一次审查（申请后的流水不重判）');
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
  // 多层委派在真实路径上带接件依据：申请前记下 asked 事件，祖先各用自己采样到的位置作为上界；
  // 没有接件依据时祖先按缺项处理，历史工具不会去读它们的最新尾部。
  const { env, world, reviewer, ledger } = setup(t, {
    specs,
    llm,
    withIntake: true,
    review: async (binding, ctx) => {
      const verdict = await reviewer.review(binding, ctx);
      verdicts.push(verdict);
      return verdict;
    },
  });
  ledger.onSessionEvent(world.agent('child').session, { type: 'approval/asked', seq: world.nextSeq('child'), data: { id: 'asked-1', toolName: 'pwsh', callId: 'c1' } });
  const outcome = await request(env, world, 'child', 'c1', { command: 'npm run build' });
  assert.equal(outcome, 'allowed-once', '任务和风险未变时的正常委派申请应继续');
  assert.equal(llm.calls.length, 2, '首次材料没有根委托时应经工具补取后重判');
  assert.equal(llm.calls[0].text.includes('ROOT DELEGATION'), false, '构造确认：根委托已被 2000 条流水挤出首次材料');
  assert.equal(llm.calls[1].text.includes('ROOT DELEGATION'), true, 'history_search 应返回根委托原文');
  assert.equal(verdicts[0].tools?.calls, 1, '补取使用真实历史工具');
  assert.equal(decisionFor(env, 'c1')?.source, 'model');
  assert.equal(decisionFor(env, 'c1')?.outcome, 'allowed-once');
});


// ── 结果 2：相关撤销阻止执行；无关新增消息不误拒 ─────────────────────────────

// 独立验证发现的最小缺口：复核已经检出根会话新增撤销，随后重新装配的材料只取根会话近端窗口，
// 撤销被大量流水挤出后第二次模型调用看不到它并给出允许。重新装配把检出的相关变化按检出内容并入材料
// （块来源标 recheck），本用例核对重判材料含该撤销、旧允许不执行。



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






// ── 结果 3：审批等待期间用户消息被接收、不消费，并进入复核材料 ─────────────────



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

// ── ISS-639：长会话的审查任务仍在按需续查时人工先答——结果立即交宿主，不等记录写入 ─────

test('ISS-639/需求 §4.1：1.6 万事件长会话的审查任务续查中人工先答——结果立即交宿主、不等记录写入；迟到的审查结论丢弃，记录与宿主一致', async (t) => {
  const specs = [{ id: 's1', header: { id: 's1' }, events: longSessionEvents() }];
  // 模型流：首轮发起 history_search 续查早期委托（真实历史工具读长事件流）；第二轮挂在闸门上，
  // 模拟人工作答到达时审查任务仍在运行。
  let releaseModel;
  const modelGate = new Promise((resolve) => { releaseModel = resolve; });
  const llm = {
    calls: [],
    listProviders: () => [{ id: 'p' }],
    resolveModelInfo: async (provider, model) => ({ ...MODEL_INFO, provider, id: model }),
    stream: (options) => {
      const call = { options, text: textOfMessages(options), number: llm.calls.length + 1 };
      llm.calls.push(call);
      if (llm.calls.length === 1) return chunked(toolRound('t1', 'history_search', { query: 'Long project', scope: 'current' }));
      return (async function* () {
        await modelGate;
        yield* textStop(allowJson('late allow after the human answered'));
      })();
    },
  };
  // 出口处理挂起：审查行与结算行停在写链里，放行前写入不会完成。
  let releaseOutlet;
  const outletGate = new Promise((resolve) => { releaseOutlet = resolve; });
  // 真实路径带接件依据：申请前记下 asked 事件，历史工具才按已核实的上界读当前会话（没有依据时不读最新历史）。
  const { env, world, ledger } = setup(t, { specs, llm, withIntake: true, records: true, redact: async (text) => { await outletGate; return text; } });
  ledger.onSessionEvent(world.agent('s1').session, { type: 'approval/asked', seq: world.nextSeq('s1'), data: { id: 'asked-1', toolName: 'pwsh', callId: 'c1' } });
  const run = request(env, world, 's1', 'c1', { command: 'Get-ChildItem dist' });
  // 审查任务完成首轮续查并挂在第二轮模型调用上；此时审查卡片已可作答。
  await waitFor(() => llm.calls.length >= 2 && env.runtime.pendingState('s1').entries.length === 1, '审查任务续查后仍在运行，卡片可作答');
  assert.equal(llm.calls[1].text.includes('Long project: maintain the repository'), true, '构造确认：续查已从长历史取得早期委托');
  const card = env.runtime.pendingState('s1').entries[0];
  assert.equal(card.answerable, true);
  assert.equal(env.runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once', note: 'go ahead' }).status, 'answered');
  try {
    let settled;
    run.then((value) => { settled = value; });
    // 可控时钟不推进、记录写入挂在出口处理上：宿主此刻必须已拿到人工结果。
    await waitFor(() => settled !== undefined, '人工先答立即交宿主，不等记录写入');
    assert.equal(settled, 'allowed-once');
    assert.equal(env.runtime.stats().scheduler.running, 1, '审查任务未返回：执行位按 review-stream-pending 保留');
    const rows = (await env.runtime.traceRecords('s1')).records;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].finalOutcome, 'allowed-once');
    assert.equal(rows[0].decisionSource, 'human');
    assert.equal(rows[0].unpersisted, true, '写入未完成前不宣称已持久化');
    // 之后到达的点击无效；迟到的人工答复不改判。
    assert.equal(env.runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected' }).status, 'no-pending');
  } finally {
    // 断言不通过时也放行模型流与出口：收尾钩子的 stop() 不因挂起的任务或写入停住。
    releaseOutlet();
    releaseModel();
  }
  await waitFor(() => env.runtime.stats().scheduler.running === 0, '审查任务返回后归还执行位');
  await env.runtime.idle();
  const after = (await env.runtime.traceRecords('s1')).records;
  assert.equal(after.length, 1);
  assert.equal(after[0].finalOutcome, 'allowed-once', '迟到的模型允许不改判');
  assert.equal(after[0].decisionSource, 'human');
  assert.equal(after[0].unpersisted, false, '放行后写入完成，记录与宿主一致');
  assert.equal(after[0].modelOutcome, null, '人工结果不伪造模型结论');
  assert.equal(decisionFor(env, 'c1')?.outcome, 'allowed-once');
  assert.equal(await run, 'allowed-once');
});
