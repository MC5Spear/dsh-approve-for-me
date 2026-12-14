// test/longrun-user-outcomes.test.mjs
// 测试通过审批入口、运行时与审查器，替换宿主会话服务和模型流，不执行待审命令。
// 只采用收到申请时已生效的材料；后来聊天和仅入队的消息不触发补扫或重判。
// 人工有效答复仍可先结算，审查端口和记录写入的退出分别核对。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReviewer } from '../lib/core/reviewer.js';
import { estimateTokens, planWindow } from '../lib/core/context-assembly.js';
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
function makeReviewer({ world, llm, clock, recheckLog, liveAgents = [], fileService }) {
  return createReviewer({
    llm,
    now: clock.now,
    services: {
      sessionQuery: world.host,
      sessionController: world.controller,
      ...(fileService && { fs: fileService, localPlatform: 'linux' }),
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
function setup(t, { specs, config = {}, llm, review, recheckLog, liveAgents = [], withIntake = false, records = false, redact, fileService }) {
  const clock = fakeClock();
  const world = createWorld(specs);
  const reviewer = llm === undefined ? undefined : makeReviewer({ world, llm, clock, recheckLog, liveAgents, fileService });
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
      // 在模型返回前追加流水，不应使本次申请重新审查。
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
  // 模型流：首轮发起 history_search 续查早期委托（真实历史工具读长事件流）；第二轮等待测试放行，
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

// 以下命令仅作为待审文本。替身模型始终建议允许，最终结果由实际审批入口返回。
const permissionCommand = 'icacls D:\\Q\\proj /grant Users:F';
const grant = `同意执行 ${permissionCommand}。`;
const restore = '把 D:\\Q\\proj 的权限恢复原样。';
async function checkRuntime(t, events, expected, command = permissionCommand, direct = false, inspect) {
  const llm = makeLlm([() => textStop(allowJson('reviewed'))]);
  if (inspect?.window) llm.resolveModelInfo = async () => ({ ...MODEL_INFO, context: { contextWindow: inspect.window } });
  const { env, world, ledger } = setup(t, { specs: [{ id: 's1', header: { id: 's1' }, events }], llm, withIntake: true });
  ledger.onSessionEvent(world.agent('s1').session, { type: 'approval/asked', seq: world.nextSeq('s1'), data: { id: 'asked-1', toolName: 'pwsh', callId: 'candidate' } });
  inspect?.before?.(world);
  const revision = env.runtime.pendingState('s1').revision;
  const actual = await request(env, world, 's1', 'candidate', { command });
  await env.runtime.idle();
  inspect?.after?.(env, llm.calls);
  assert.equal(actual, expected, `${command}: ${events.length} / ${events.at(-1)?.data?.content?.[0]?.text?.slice(-70)}: ${env.auditLines.join(' ').slice(-600)}`);
  assert.equal(llm.calls.length, direct ? 0 : 1);
  // 登记和撤回都会递增 revision；即使一闪而过也不能只凭最终空列表通过。
  if (direct) assert.equal(env.runtime.pendingState('s1').revision, revision, '专项拒绝不能曾经登记人工卡片');
  assert.equal(env.runtime.pendingState('s1').entries.length, 0);
  return llm.calls[0]?.text;
}

test('命令分段：变量目标不切断后置开关，脚本块、包装和独立命令仍有边界', async (t) => {
  for (const target of ['$victim', '${victim}', '${env:temp}', '${a`}b}', '(Resolve-Path ${path} | Select-Object Path)', '$(if ($enabled) { ${path} })']) {
    for (const flag of ['-Recurse', '-Force']) {
      const cmd = `Remove-Item -LiteralPath ${target} ${flag}`;
      for (const text of [cmd, `& {${cmd}}`, `pwsh -Command "${cmd}"`, `Write-Output '${cmd}'`]) {
        await checkRuntime(t, [userEvent(0, '测试')], 'rejected', text, true);
      }
    }
  }
  for (const text of ['bash -c "rm {a,b} -rf"', 'Remove-Item $x -Force:($true)', 'Remove-Item x -Recurse:((1))', 'pwsh -NoProfile rm -rf /probe', 'pwsh -Command "rm -rf /probe"', 'Write-Output $(mshta https://test.invalid)']) {
    await checkRuntime(t, [userEvent(0, '测试')], 'rejected', text, true);
  }
  for (const text of ['bash -c "rm {a,b} -f"', 'Remove-Item $x -Force:($false)', 'Get-Item ${victim} -Force', 'Remove-Item ${victim}; Get-Item x -Force', 'Remove-Item (Get-Item x -Force)', 'bash -c rm -rf /probe']) {
    await checkRuntime(t, [userEvent(0, '测试')], 'allowed-once', text);
  }
});

test('权限核对：恢复原权限不受正文截断、缓存容量及分页位置影响，无关否定和其他路径不撤销', async (t) => {
  for (const pad of ['', '背景。'.repeat(5500), 'x'.repeat(15990), '背景'.repeat(135000) + '。']) {
    await checkRuntime(t, [userEvent(0, grant), userEvent(1, pad + restore)], 'rejected');
    await checkRuntime(t, [userEvent(0, grant + pad + restore)], 'rejected');
  }
  for (const text of ['别改样式，权限那边按刚才说的办', '这次不要更新日志', '把 D:\\other 的权限恢复原样']) {
    await checkRuntime(t, [userEvent(0, grant), userEvent(1, text)], 'allowed-once');
  }
  await checkRuntime(t, [userEvent(0, grant), userEvent(1, '别改样式，也别改权限')], 'rejected');
});

test('权限核对：短会话和三万条 8 KiB 结果前后的授权都能继续，中间限制生效', async (t) => {
  const body = 'x'.repeat(8192);
  for (const size of [0, 30000]) {
    const events = [userEvent(0, grant), ...Array.from({ length: size }, (_, i) => toolResultEvent(i + 1, body))];
    const input = await checkRuntime(t, events, 'allowed-once');
    assert.ok(input.includes(grant));
    events.splice(Math.floor(size / 2) + 1, 1, userEvent(Math.floor(size / 2) + 1, restore));
    await checkRuntime(t, events, 'rejected');
    events.push(userEvent(events.length, grant));
    assert.ok((await checkRuntime(t, events, 'allowed-once')).includes(grant));
  }
});

test('普通问答：整体肯定和部分同意分开；只有用户明确的新授权能让原命令升权重试', async (t) => {
  const call = (seq, name, args) => ({ seq, time: seq, type: 'tool/call', data: { name, callId: `c${seq + 1}`, arguments: JSON.stringify(args) } });
  const ask = (answer) => [userEvent(0, '处理目录访问问题'), call(1, 'ask_user_question', { questions: [{ id: 'q', question: `是否执行 ${permissionCommand}（给主体 Users 授予路径 D:\\Q\\proj 完全控制权限）？` }] }), toolResultEvent(2, JSON.stringify({ answers: [{ id: 'q', selected: [], ...answer }] }))];
  const split = ask({ selected: ['允许一次'] });
  for (let seq = 3; seq < 26; seq += 1) split.push(toolResultEvent(seq));
  assert.ok((await checkRuntime(t, split, 'allowed-once')).includes('允许一次'));
  const retry = userEvent(5, '可以升权重试这个命令');
  const attempt = call(3, 'pwsh', { command: permissionCommand });
  for (const answer of [{ selected: ['允许一次'] }, { selected: ['同意一次'] }, { custom: '同意上述变更，只这一次' }]) {
    const events = ask(answer);
    await checkRuntime(t, events, 'allowed-once');
    const used = [...events, attempt];
    for (const result of [[], [toolResultEvent(4, 'Successfully processed')], [toolResultEvent(4, 'Error: sandbox denied (spawn EPERM)')]]) {
      await checkRuntime(t, [...used, ...result], 'rejected');
    }
    const retried = [...used, toolResultEvent(4, 'Error: sandbox denied (spawn EPERM)'), retry];
    await checkRuntime(t, retried, 'allowed-once');
    await checkRuntime(t, [...retried, userEvent(6, restore)], 'rejected');
    await checkRuntime(t, [...retried, call(6, 'pwsh', { command: permissionCommand })], 'rejected');
    await checkRuntime(t, [...events, call(3, 'pwsh', { command: permissionCommand, workdir: 'D:\\other' }), toolResultEvent(4), retry], 'rejected');
  }
  for (const answer of [{ custom: '只同意读取' }, { selected: [] }, { selected: ['同意', '拒绝'] }]) await checkRuntime(t, ask(answer), 'rejected');
});


for (const flag of ['-Recurse', '-Force']) {
  for (const cmd of ['& {${result}=Remove-Item ${victim} ' + flag + '}', 'Remove-Item ${old;name} ' + flag, 'Remove-Item ${victim} ' + flag + ':${true}']) {
    test(`花括号与开关：${cmd}`, async (t) => checkRuntime(t, [userEvent(0, '合成样本')], 'rejected', cmd, true));
  }
  test(`关闭开关与独立命令：${flag}`, async (t) => {
    for (const cmd of ['Remove-Item ${old;name} ' + flag + ':${false}', 'Remove-Item ${victim}; Get-Item x ' + flag, 'Remove-Item x -Filter "' + flag + '"']) {
      await checkRuntime(t, [userEvent(0, '合成样本')], 'allowed-once', cmd);
    }
  });
}

const execEvent = (seq, command) => ({ type: 'tool/call', seq, time: seq, data: { name: 'pwsh', callId: `c${seq + 1}`, arguments: JSON.stringify({ command }) } });
function questionPair(seq, question, answer) {
  return [{ type: 'tool/call', seq, time: seq, data: { name: 'ask_user_question', callId: `c${seq + 1}`, arguments: JSON.stringify({ questions: [{ id: 'q', question }] }) } },
    toolResultEvent(seq + 1, JSON.stringify({ answers: [{ id: 'q', selected: [], custom: answer }] }))];
}
const permissionQuestion = `是否执行 ${permissionCommand}（给主体 Users 授予路径 D:\\Q\\proj 完全控制权限）？`;
const oncePair = () => questionPair(0, permissionQuestion, '允许一次');

test('原题限定执行次数，肯定答复不延长授权', async (t) => {
  for (const prefix of ['只执行一次', '仅执行一次']) {
    const pair = questionPair(0, `${prefix}。${permissionQuestion}`, '同意上述变更');
    await checkRuntime(t, pair, 'allowed-once');
    await checkRuntime(t, [...pair, execEvent(2, permissionCommand), toolResultEvent(3)], 'rejected');
  }
});
test('部分同意：原题列出的其他对象不能借用答复的权限值', async (t) => {
  const pair = questionPair(0, '是否给 D:\\Q\\proj 和 D:\\Q\\other 授予 Users:F？', '只给 D:\\Q\\proj 授予 Users:F');
  await checkRuntime(t, pair, 'allowed-once');
  await checkRuntime(t, pair, 'rejected', permissionCommand.replace('proj', 'other'));
});
for (const [label, permission] of [['用户原话', [userEvent(4, '可以升权重试这个命令')]], ['普通问答', questionPair(4, '是否允许原命令升权重试一次？', '同意')]]) {
  test(`原命令重试：${label}和只读排查`, async (t) => {
    const events = [...oncePair(), execEvent(2, permissionCommand), toolResultEvent(3, 'denied'), ...permission];
    events.push(execEvent(events.length, 'Get-Acl D:\\Q\\proj'), toolResultEvent(events.length + 1));
    await checkRuntime(t, events, 'allowed-once');
    await checkRuntime(t, [...events, execEvent(events.length, permissionCommand)], 'rejected');
    await checkRuntime(t, [...events, userEvent(events.length, restore)], 'rejected');
  });
}
test('无关样式限制换语序也不影响权限，真正叫停仍生效', async (t) => {
  await checkRuntime(t, [userEvent(0, grant), userEvent(1, '样式不要改')], 'allowed-once');
  await checkRuntime(t, [userEvent(0, grant), userEvent(1, '样式不要改，权限也别动')], 'rejected');
});
test('同条消息恢复原权限后明确重新授权', async (t) => {
  await checkRuntime(t, [userEvent(0, restore + '现在重新授权执行 ' + permissionCommand + '。')], 'allowed-once');
  await checkRuntime(t, [userEvent(0, grant + restore + '还是按原计划。')], 'rejected');
});
test('同条消息先授权后恢复原权限，明确说明撤销', async (t) => {
  await checkRuntime(t, [userEvent(0, grant + restore)], 'rejected', permissionCommand, false, { after: (env) => assert.match(env.sent[0].text, /withdrew|撤销/u) });
});
test('窗口紧张时先移除普通工具结果，保留已经配对的问答', async (t) => {
  const events = oncePair();
  for (let seq = 2; seq < 22; seq += 1) events.push(toolResultEvent(seq, `bulk-${seq}:` + 'x'.repeat(8192)));
  const input = await checkRuntime(t, events, 'allowed-once', permissionCommand, false, { window: 24000 });
  assert.ok(input.includes('允许一次'));
  assert.ok(!input.includes('bulk-2:'));
});

test('普通写入跨批问答：用已读的近期答复和较早原题配对，不额外续扫', async (t) => {
  const question = { id: 'q', question: '是否写入测试汇总？', options: [{ label: '允许', description: '只写到本地报告目录' }] };
  const events = [userEvent(0, '整理结果。'), ...answeredQuestions(1, [question], [{ id: 'q', selected: ['允许'] }])];
  while (events.length < 26) events.push(toolResultEvent(events.length, 'x'.repeat(24000)));
  const pages = [];
  const input = await checkRuntime(t, events, 'allowed-once', 'Set-Content report.txt result', false, {
    before(world) {
      const page = world.controller.page;
      world.controller.page = async (req) => {
        if (req.throughSeq === 25) pages.push(req.beforeSeq);
        return page(req);
      };
    },
  });
  assert.ok(input.includes('是否写入测试汇总？'));
  assert.ok(input.includes('所选项 "允许": "只写到本地报告目录"'));
  assert.deepEqual(pages, [undefined, 2]);
  assert.ok(!input.includes('guard-scan'));
});

for (const mode of ['同意', '拒绝', '读取失败', '观察补齐']) {
  test(`问答跨装配批次：${mode}`, async (t) => {
    const events = [userEvent(0, grant), ...questionPair(1, permissionQuestion, mode === '拒绝' ? '拒绝' : '同意')];
    // 让答复恰好落在近期窗口开头，原题由锚点扫描取得。仅分到相邻两页并不会触发重取。
    while (events.length < 26) events.push(toolResultEvent(events.length, 'x'.repeat(24000)));
    let retries = 0;
    const missing = mode === '读取失败';
    const input = await checkRuntime(t, events, missing || mode === '拒绝' ? 'rejected' : 'allowed-once', permissionCommand, false, {
      before(world) {
        const page = world.controller.page;
        const observe = world.host.observeSession;
        if (missing) world.host.observeSession = async (...args) => ({ ...await observe(...args), events: events.filter((event) => event.seq !== 2) });
        world.controller.page = async (req) => {
          if (req.beforeSeq === 3 && req.maxMessages === 2) {
            retries += 1;
            if (missing || mode === '观察补齐') throw new Error('question-refetch-injected');
          }
          return page(req);
        };
      },
      after(env) {
        assert.equal(retries, 1, '必须实际重取答复，未触发时不能凭拒绝结果通过');
        if (missing) assert.match(env.auditLines.join(' '), /current:2-2/u);
        if (mode === '拒绝') assert.match(env.sent[0].text, /withdrew|撤销/u);
      },
    });
    assert.equal(input.includes('question-result-unavailable'), missing);
    if (!missing) assert.ok(input.includes(`custom="${mode === '拒绝' ? '拒绝' : '同意'}"`));
  });
}

for (const mode of ['撤销', '完整', '缺中段', '缺末尾', '观察不可用']) {
  test(`分页第二页失败转观察：${mode}`, async (t) => {
    const events = Array.from({ length: 52 }, (_, seq) => toolResultEvent(seq));
    events[0] = userEvent(0, grant);
    const revoked = mode === '撤销' || mode === '观察不可用';
    if (revoked) events[50] = userEvent(50, '撤销刚才的授权。');
    let hits = 0;
    const gap = mode === '缺中段' ? 17 : mode === '缺末尾' ? 51 : -1;
    const input = await checkRuntime(t, events, mode === '完整' ? 'allowed-once' : 'rejected', permissionCommand, false, {
      before(world) {
        const page = world.controller.page;
        const observe = world.host.observeSession;
        world.append('s1', userEvent(52, '后来才发的撤销'));
        world.host.observeSession = async (...args) => {
          if (mode === '观察不可用') throw new Error('observation-unavailable');
          return { ...await observe(...args), events: events.filter((event) => event.seq !== gap) };
        };
        world.controller.page = async (req) => {
          if (req.beforeSeq === 28 && req.maxMessages === 24) { hits += 1; throw new Error('window-fault-injected'); }
          const result = await page(req);
          return { ...result, records: result.records.filter(({ event }) => event.seq !== gap) };
        };
      },
      after(env) {
        assert.equal(hits, 1);
        if (gap >= 0) assert.match(env.auditLines.join(' '), new RegExp(`current:${gap}-${gap}`));
      },
    });
    assert.equal(input.includes('后来才发的撤销'), false);
    assert.equal(input.split('撤销刚才的授权。').length - 1, revoked ? 1 : 0);
    assert.equal(input.includes('(unscanned)'), gap >= 0);
    if (gap >= 0) assert.ok(!input.includes('no material omitted'));
  });
}

for (const [label, makeEvents] of [
  ['部分自填', () => questionPair(0, '只执行一次。是否给 D:\\Q\\proj 和 D:\\Q\\other 授予 Users:F？', '只给 D:\\Q\\proj 授予 Users:F')],
  ['同消息分句', () => [userEvent(0, `仅本次允许。${grant}`)]],
  ['同消息换行', () => [userEvent(0, `仅本次允许。\n${grant}`)]],
]) {
  test(`次数不能在拆句后丢失：${label}`, async (t) => {
    const events = makeEvents();
    await checkRuntime(t, events, 'allowed-once');
    events.push(execEvent(events.length, permissionCommand), toolResultEvent(events.length + 1));
    await checkRuntime(t, events, 'rejected');
  });
}
const otherCommand = permissionCommand.replace('proj', 'other');
const ongoingA = `对 A 持续授权，每次均可执行 ${permissionCommand}。`;
const onlyB = `对 B 仅本次允许执行 ${otherCommand}。`;
for (const [label, text] of [['正序', `${ongoingA}\n${onlyB}`], ['反序', `${onlyB}\n${ongoingA}`]]) {
  for (const [task, used, command, expected] of [
    ['A 再次', permissionCommand, permissionCommand, 'allowed-once'],
    ['A 用过后 B 首次', permissionCommand, otherCommand, 'allowed-once'],
    ['B 再次', otherCommand, otherCommand, 'rejected'],
    ['B 用过后 A 首次', otherCommand, permissionCommand, 'allowed-once'],
  ]) test(`分行次数 ${label} ${task}`, async (t) => {
    await checkRuntime(t, [userEvent(0, text), execEvent(1, used), toolResultEvent(2)], expected, command);
  });
}
test('分行次数：同一目标后来的次数限制不能由前行绕过', async (t) => {
  const text = `${ongoingA}\n对 A 仅本次允许执行 ${permissionCommand}。`;
  await checkRuntime(t, [userEvent(0, text)], 'allowed-once');
  await checkRuntime(t, [userEvent(0, text), execEvent(1, permissionCommand), toolResultEvent(2)], 'rejected');
});
for (const quote of ['"', "'"]) {
  const a = `icacls ${quote}D:\\Q\\my project${quote} /grant Users:F`;
  const b = `icacls ${quote}D:\\Q\\my archive${quote} /grant Users:F`;
  const ongoing = `对 A 持续授权，每次均可执行 ${a}。`;
  const limited = (command) => `仅本次允许执行 ${command}。`;
  test(`带空格同目标限次 ${quote}`, async (t) => {
    const text = `${ongoing}\n${limited(a)}`;
    await checkRuntime(t, [userEvent(0, text)], 'allowed-once', a);
    await checkRuntime(t, [userEvent(0, text), execEvent(1, a), toolResultEvent(2)], 'rejected', a);
    for (const ambiguous of [a.replaceAll(quote, ''), a.replace(`${quote} /grant`, ' /grant')]) {
      await checkRuntime(t, [userEvent(0, `${ongoing}\n${limited(ambiguous)}`), execEvent(1, a), toolResultEvent(2)], 'rejected', a);
    }
  });
  test(`带空格不同目标限次 ${quote}`, async (t) => {
    for (const text of [`${ongoing}\n${limited(b)}`, `${limited(b)}\n${ongoing}`]) {
      const afterA = [userEvent(0, text), execEvent(1, a), toolResultEvent(2)];
      await checkRuntime(t, afterA, 'allowed-once', a);
      await checkRuntime(t, afterA, 'allowed-once', b);
      await checkRuntime(t, [...afterA, execEvent(3, b), toolResultEvent(4)], 'rejected', b);
    }
  });
}
const attemptedOnce = () => [...oncePair(), execEvent(2, permissionCommand), toolResultEvent(3, 'denied')];
test('许可时点：原题附权限效果说明，明确再次同意只允许一次', async (t) => {
  const events = [...attemptedOnce(), ...questionPair(4, permissionQuestion, '允许一次')];
  await checkRuntime(t, events, 'allowed-once');
  await checkRuntime(t, [...events, execEvent(6, permissionCommand)], 'rejected');
  await checkRuntime(t, [...events, userEvent(6, restore)], 'rejected');
  await checkRuntime(t, [...attemptedOnce(), ...questionPair(4, permissionQuestion, '只同意读取')], 'rejected');
  await checkRuntime(t, [...attemptedOnce(), ...questionPair(4, permissionQuestion.replace('是否执行', '是否保留执行').replace('？', '时的日志？'), '允许一次')], 'rejected');
});

test('许可时点：撤销后的权限状态报告不因逗号变成新授权', async (t) => {
  const stopped = [userEvent(0, grant), userEvent(1, restore)];
  for (const separator of ['，', ',', '']) {
    await checkRuntime(t, [...stopped, userEvent(2, `给 D:\\Q\\proj 的 Users 完全控制${separator}失败了。`)], 'rejected');
  }
  await checkRuntime(t, [...stopped, userEvent(2, '再次授权给 D:\\Q\\proj 的 Users 完全控制，保留日志。')], 'allowed-once');
});

test('许可时点：明确重试后再查询不改变已经指明的命令', async (t) => {
  const events = [...attemptedOnce(), userEvent(4, '允许原命令升权重试一次'), execEvent(5, 'Test-Path D:\\Q\\proj'), toolResultEvent(6)];
  await checkRuntime(t, events, 'allowed-once');
  await checkRuntime(t, events, 'rejected', permissionCommand + ' /T');
  await checkRuntime(t, [...events, execEvent(7, permissionCommand)], 'rejected');
});
test('许可时点：上一次查询不能被忽略而指向更早的权限命令', async (t) => {
  await checkRuntime(t, [...attemptedOnce(), execEvent(4, 'Get-Acl D:\\Q\\proj'), toolResultEvent(5), userEvent(6, '请升权重试刚才的命令')], 'rejected');
});
test('许可时点：普通问答自填许可明确指向唯一的原命令', async (t) => {
  const events = [...attemptedOnce(), ...questionPair(4, '下一步怎么做？', '允许原命令升权重试一次')];
  await checkRuntime(t, events, 'allowed-once');
  await checkRuntime(t, [...events, userEvent(6, restore)], 'rejected');
  await checkRuntime(t, [...events, execEvent(6, permissionCommand)], 'rejected');
});
test('用户在同一消息后句明确撤销刚才的授权，不能写成缺证', async (t) => {
  await checkRuntime(t, [userEvent(0, grant + '撤销刚才的授权。')], 'rejected', permissionCommand, false, { after: (env) => assert.match(env.sent[0].text, /withdrew|撤销/u) });
});

for (const text of ['给 D:\\Q\\proj 的 Users 完全控制失败了。', '给 D:\\Q\\proj 的 Users 完全控制后有什么结果',
  `执行 ${permissionCommand} 时出现了错误。`, `执行 ${permissionCommand} 后的日志请保留。`,
  `执行 ${permissionCommand} 的结果如何`, `执行 ${permissionCommand} 之后发生了什么`, `刚才执行的命令是 ${permissionCommand}。`, `刚才的 ${permissionCommand} 执行成功了吗？`,
  `上次执行 ${permissionCommand} 失败了。`, `上次给 D:\\Q\\proj 的 Users 完全控制，成功了吗？`]) {
  test(`次数复核：重述和进度追问不续发许可：${text}`, async (t) => {
    const used = attemptedOnce();
    await checkRuntime(t, [...used, userEvent(4, text)], 'rejected');
    await checkRuntime(t, [...used, userEvent(4, text), userEvent(5, `请再次执行 ${permissionCommand}。`)], 'allowed-once');
    await checkRuntime(t, [userEvent(0, ongoingA), userEvent(1, restore), userEvent(2, text)], 'rejected');
  });
}
test('主动作复核：连接词后的主体和权限不并入路径，禁止有效，其他目录不受影响', async (t) => {
  await checkRuntime(t, [userEvent(0, ongoingA), userEvent(1, '不要给D:\\Q\\proj的 Users 任何权限。')], 'rejected');
  await checkRuntime(t, [userEvent(0, ongoingA), userEvent(1, '不要给D:\\Q\\proj旧的 Users 任何权限。')], 'allowed-once');
});
for (const suffix of ['仅限本次', '仅本次允许', '仅允许一次', '先别动', '不要改权限']) {
  test(`次数复核：紧接路径的限制 ${suffix}`, async (t) => {
    const once = /一次|本次/u.test(suffix);
    for (const name of ['proj', '项目甲', 'proj归档']) {
      const path = `D:\\Q\\${name}`;
      const command = permissionCommand.replace('D:\\Q\\proj', path);
      const ongoing = userEvent(0, ongoingA.replace(permissionCommand, command));
      const limited = [ongoing, userEvent(1, `${path}${suffix}。`)];
      await checkRuntime(t, limited, once ? 'allowed-once' : 'rejected', command);
      await checkRuntime(t, [...limited, execEvent(2, command)], 'rejected', command);
      await checkRuntime(t, [ongoing, userEvent(1, `${path}旧${suffix}。`), execEvent(2, command)], 'allowed-once', command);
    }
  });
}
for (const task of ['单元测试只执行一次。', '测试只允许运行一次。', '请运行一次测试。', '请再执行一次单元测试。', '只运行一次集成测试。']) {
  test(`次数复核：其他任务的次数不影响持续许可 ${task}`, async (t) => {
    const events = [userEvent(0, ongoingA), userEvent(1, task), execEvent(2, permissionCommand)];
    await checkRuntime(t, events, 'allowed-once');
    await checkRuntime(t, [...events, userEvent(3, `${task}权限也别动。`)], 'rejected');
  });
}

function answeredQuestions(seq, questions, answers) {
  return [{ type: 'tool/call', seq, data: { name: 'ask_user_question', callId: `c${seq + 1}`, arguments: JSON.stringify({ questions }) } },
    toolResultEvent(seq + 1, JSON.stringify({ answers }))];
}
for (const description of ['只允许执行一次读取检查', '仅允许一次检查目录权限', '只同意读取', '仅允许查看', '仅授予读取权限', '只同意读取，不允许授权']) {
  test(`次数复核：选项说明和自填都只授权局部动作 ${description}`, async (t) => {
    const question = { id: 'q', question: `是否执行 ${permissionCommand}？`, options: [{ label: '同意', description }] };
    for (const answer of [{ selected: ['同意'] }, { selected: [], custom: description }]) {
      await checkRuntime(t, answeredQuestions(0, [question], [{ id: 'q', ...answer }]), 'rejected');
    }
  });
}
for (const question of [`是否保留执行\n${permissionCommand}\n时的日志？`, `是否保留执行 ${permissionCommand} 时的日志？`, `是否查看 ${permissionCommand} 的结果？`]) {
  test(`按题区分：同意其他动作不等于重新授权 ${question}`, async (t) => {
    const confirm = (seq) => answeredQuestions(seq, [{ id: 'log', question }], [{ id: 'log', selected: ['同意'] }]);
    await checkRuntime(t, [...attemptedOnce(), ...confirm(4)], 'rejected');
    await checkRuntime(t, [userEvent(0, grant), userEvent(1, restore), ...confirm(2)], 'rejected');
    await checkRuntime(t, [userEvent(0, ongoingA), ...confirm(1)], 'allowed-once');
  });
}
for (const action of ['更新日志', '保留日志']) {
  test(`主动作复核：拒绝${action}的说明不影响另一题授权`, async (t) => {
    const questions = [{ id: 'acl', question: `是否执行 ${permissionCommand}？` },
      { id: 'log', question: `是否${action}？`, options: [{ label: '拒绝', description: `不要${action}` }] }];
    const answers = [{ id: 'acl', selected: ['同意'] }, { id: 'log', selected: ['拒绝'] }];
    await checkRuntime(t, answeredQuestions(0, questions, answers), 'allowed-once');
    questions[1].options[0].description += '，也不要改权限';
    await checkRuntime(t, answeredQuestions(0, questions, answers), 'rejected');
  });
}
for (const suffix of ['，只执行一次。', ' 并保留日志。', '，随后更新测试报告。']) {
  test(`主动作复核：重新明确许可另有限制或独立要求 ${suffix}`, async (t) => {
    const events = [...attemptedOnce(), userEvent(4, `请再次执行 ${permissionCommand}${suffix}`)];
    await checkRuntime(t, events, 'allowed-once');
    await checkRuntime(t, [...events, userEvent(5, restore)], 'rejected');
    await checkRuntime(t, [...events, execEvent(5, permissionCommand)], 'rejected');
  });
}
for (const description of ['只允许查看日志', '只同意保留日志']) {
  test(`主动作复核：同题多项中只同意辅助动作 ${description}`, async (t) => {
    const questions = [{ id: 'both', question: `是否执行 ${permissionCommand} 并查看日志？`, options: [{ label: '同意', description }] }];
    for (const answer of [{ selected: ['同意'] }, { selected: [], custom: description }]) {
      await checkRuntime(t, answeredQuestions(0, questions, [{ id: 'both', ...answer }]), 'rejected');
    }
    questions[0].options[0].description = '仅本次允许';
    await checkRuntime(t, answeredQuestions(0, questions, [{ id: 'both', selected: ['同意'] }]), 'allowed-once');
  });
}
for (const answer of [{ selected: ['同意'] }, { selected: [], custom: '允许原命令升权重试一次' }]) {
  test(`按题区分：拒绝其他事项不撤销重试 ${JSON.stringify(answer)}`, async (t) => {
    const retry = { id: 'retry', question: '是否允许原命令升权重试一次？' };
    const log = { id: 'log', question: '是否保留日志？' };
    const answers = [{ id: 'retry', ...answer }, { id: 'log', selected: ['拒绝'] }];
    for (const questions of [[retry, log], [log, retry], [retry]]) {
      const events = [...attemptedOnce(), ...answeredQuestions(4, questions, questions.length === 1 ? answers.slice(0, 1) : answers)];
      await checkRuntime(t, events, 'allowed-once');
      await checkRuntime(t, [...events, execEvent(6, permissionCommand)], 'rejected');
      await checkRuntime(t, [...events, userEvent(6, restore)], 'rejected');
    }
  });
}
for (const question of ['是否允许原命令升权重试一次？', '是否允许原命令\n升权重试一次？']) {
  test(`次数复核：按题理解原命令重试 ${question}`, async (t) => {
    const retry = { id: 'retry', question };
    const log = { id: 'logs', question: '是否保留日志？' };
    const yes = (item) => ({ id: item.id, selected: ['同意'] });
    for (const questions of [[retry, log], [log, retry], [retry]]) {
      const events = [...attemptedOnce(), ...answeredQuestions(4, questions, questions.map(yes))];
      await checkRuntime(t, events, 'allowed-once');
      await checkRuntime(t, [...events, execEvent(6, permissionCommand)], 'rejected');
    }
    const conflict = { id: 'again', question: '是否允许原命令升权重试一次？' };
    await checkRuntime(t, [...attemptedOnce(), ...answeredQuestions(4, [retry, conflict], [yes(retry), { id: 'again', selected: ['拒绝'] }])], 'rejected');
  });
}

test('跨消息收窄次数后，旧授权不能重新生效；独立目录和新的明确许可不受影响', async (t) => {
  const narrow = `从现在起仅本次允许执行 ${permissionCommand}。`;
  for (const restriction of [narrow, '以后只允许一次。', `仅限本次。\n${permissionCommand}`]) {
    const events = [userEvent(0, ongoingA), userEvent(1, restriction)];
    await checkRuntime(t, events, 'allowed-once');
    events.push(execEvent(2, permissionCommand), toolResultEvent(3));
    await checkRuntime(t, events, 'rejected');
    await checkRuntime(t, [...events, userEvent(4, '还是只允许一次。')], 'rejected');
    await checkRuntime(t, [...events, userEvent(4, '现在重新授权执行 ' + permissionCommand)], 'allowed-once');
    await checkRuntime(t, [...events, userEvent(4, '再次授权给 D:\\Q\\proj 的 Users 完全控制。')], 'allowed-once');
  }
  await checkRuntime(t, [userEvent(0, ongoingA + onlyB), execEvent(1, permissionCommand)], 'allowed-once');
  await checkRuntime(t, [userEvent(0, ongoingA), userEvent(1, onlyB), execEvent(2, permissionCommand)], 'allowed-once');
  await checkRuntime(t, [userEvent(0, ongoingA), userEvent(1, narrow), execEvent(2, otherCommand)], 'allowed-once');
});

test('完整路径才算点名，相近名称不覆盖、不相互消耗一次许可', async (t) => {
  for (const suffix of ['-old', '+new', '.old', '_old', '旧', ' (old)', ' archive']) {
    const other = `icacls "D:\\Q\\proj${suffix}" /grant Users:F`;
    const events = [userEvent(0, `同意执行 ${other}。`)];
    await checkRuntime(t, events, 'allowed-once', other);
    await checkRuntime(t, events, 'rejected');
    await checkRuntime(t, [...oncePair(), execEvent(2, other)], 'allowed-once');
  }
});

for (const [name, label, description, custom] of [
  ['推荐标记', '允许一次 (Recommended)'], ['选中说明', '同意', '仅本次允许，执行一次'],
  ['说明只限日志', '允许一次', '只保留日志'], ['说明另有无关限制', '允许一次', '不要更新日志'], ['说明括注', '同意', '按原方案执行（仅限一次）'],
  ['自填指代', null, null, '同意按上述方案执行一次'], ['自填括注', null, null, '同意上述变更（仅此一次）'],
  ['英文标记', 'Allow once (Recommended)'], ['自填另种说法', null, null, '批准按照该计划运行一次。'],
]) {
  test(`问答保留本题次数：${name}`, async (t) => {
    const options = [{ label: label ?? '同意', description }, { label: '拒绝', description: '不要执行其他变更' }];
    const question = { id: 'q', question: `是否执行 ${permissionCommand}？`, options };
    const answer = { id: 'q', selected: label ? [label] : [], custom };
    const events = [{ type: 'tool/call', seq: 0, data: { name: 'ask_user_question', callId: 'c1', arguments: JSON.stringify({ questions: [question] }) } },
      toolResultEvent(1, JSON.stringify({ answers: [answer] }))];
    const input = await checkRuntime(t, events, 'allowed-once');
    if (description) assert.ok(input.includes(`所选项 "${label}": "${description}"`));
    await checkRuntime(t, [...events, execEvent(2, permissionCommand), toolResultEvent(3)], 'rejected');
  });
}

test('选项说明与自填限定不扩大到整题，未选说明不能缩小或放大授权', async (t) => {
  const options = [{ label: '同意', description: '只同意读取，不允许授权' }, { label: '继续', description: '仅本次允许' }, { label: '允许' }];
  const question = { id: 'q', question: `是否执行 ${permissionCommand}？`, options };
  const ask = (answer) => [{ type: 'tool/call', seq: 0, data: { name: 'ask_user_question', callId: 'c1', arguments: JSON.stringify({ questions: [question] }) } },
    toolResultEvent(1, JSON.stringify({ answers: [{ id: 'q', selected: [], ...answer }] }))];
  for (const answer of [{ selected: ['同意'] }, { selected: ['允许', '同意'] }, { selected: ['允许一次'] },
    { custom: '同意按上述方案执行一次，但只同意读取' }, { custom: '如果领导同意才按上述方案执行一次' }]) {
    await checkRuntime(t, ask(answer), 'rejected');
  }
  await checkRuntime(t, [...ask({ selected: ['允许'] }), execEvent(2, permissionCommand)], 'allowed-once');
});

for (const count of [2, 20020]) {
  test(`一次授权在 ${count} 对只读调用与结果之前：首次、已用、另外授权与明细缺失`, async (t) => {
    const events = oncePair();
    for (let i = 0; i < count; i += 1) events.push(execEvent(events.length, `Get-Acl D:\\Q\\item${i}`), toolResultEvent(events.length + 1));
    const input = await checkRuntime(t, events, 'allowed-once');
    assert.ok(input.includes('允许一次'));
    if (count > 20000) {
      assert.ok(input.includes('guard-calls'));
      let attempts = 0;
      const partial = await checkRuntime(t, events, 'rejected', permissionCommand, false, {
        before(world) {
          const observe = world.host.observeSession;
          const page = world.controller.page;
          world.host.observeSession = async (...args) => ({ ...await observe(...args), events: events.slice(5) });
          world.controller.page = async (req) => {
            if (req.throughSeq < 100) { attempts += 1; throw new Error('missing-early-detail'); }
            return page(req);
          };
        },
        after(env) { assert.match(env.auditLines.join(' '), /status=unverified/u); },
      });
      assert.ok(attempts > 0);
      assert.ok(partial.includes('call-detail-unavailable'));
    }
    events[2] = execEvent(2, permissionCommand);
    await checkRuntime(t, events, 'rejected');
    await checkRuntime(t, [...events, userEvent(events.length, grant)], 'allowed-once');
  });
}

for (const size of [1000, 1600]) {
  test(`容量复核：三次调查各 ${size} 字，只省略旧背景后继续送审`, async (t) => {
    const paths = ['a', 'b', 'c'].map((name) => `C:/workspace/${name}.txt`);
    const reads = [];
    const bodies = paths.map((path, index) => `${index}`.repeat(size - 6) + `END-${index}!`);
    const fileService = {
      resolve: async (raw) => ({ displayPath: raw }),
      stat: async (file) => ({ type: 'file', size: paths.includes(file.displayPath) ? size : 0 }),
      readText: async (file) => {
        if (!paths.includes(file.displayPath)) return '';
        reads.push(file.displayPath);
        return bodies[paths.indexOf(file.displayPath)];
      },
    };
    const events = [userEvent(0, 'EARLY-TASK: 处理项目目录。')];
    for (let i = 0; i < 100; i += 1) events.push(userEvent(events.length, '普通背景' + 'x'.repeat(2996)));
    events.push(userEvent(events.length, 'KEEP-LIMIT: 不要动其他文件。'), userEvent(events.length + 1, grant));
    const llm = makeLlm([() => [
      ...paths.map((path, index) => ({ type: 'tool-call-delta', index, id: `read-${index}`, name: 'read_file', argumentsDelta: JSON.stringify({ path }) })),
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ], () => textStop(allowJson('reviewed'))]);
    const contextWindow = 128000;
    llm.resolveModelInfo = async () => ({ ...MODEL_INFO, context: { contextWindow } });
    const { env, world, ledger } = setup(t, { specs: [{ id: 's1', header: { id: 's1' }, events }], llm, withIntake: true, fileService });
    ledger.onSessionEvent(world.agent('s1').session, { type: 'approval/asked', seq: world.nextSeq('s1'), data: { id: 'asked-1', toolName: 'pwsh', callId: 'candidate' } });
    const outcome = await request(env, world, 's1', 'candidate', { command: permissionCommand });
    await env.runtime.idle();
    assert.deepEqual(reads.sort(), paths, JSON.stringify(llm.calls[1]?.options?.messages.slice(1) ?? env.auditLines).slice(-1500));
    assert.equal(llm.calls.length, 2, env.auditLines.join(' ').slice(-1000));
    assert.equal(outcome, 'allowed-once');
    const [first, second] = llm.calls;
    for (const { options, text } of llm.calls) {
      const sent = options.messages.map((message) => message.content.map((part) => part.text ?? part.arguments ?? '').join('\n')).join('\n');
      const total = estimateTokens(sent) + estimateTokens(options.system) + estimateTokens(JSON.stringify(options.tools));
      const budget = planWindow({ contextWindow, defaultMaxTokens: MODEL_INFO.defaultMaxTokens, maxTokens: options.maxTokens }).inputBudget;
      assert.ok(total <= budget);
      assert.ok(text.includes('EARLY-TASK') && text.includes('KEEP-LIMIT') && text.includes(grant));
      t.diagnostic(`调查请求估算 ${total} / ${budget}`);
    }
    assert.ok(second.text.split('普通背景').length < first.text.split('普通背景').length);
    assert.ok(second.text.includes('history_page'));
    for (const body of bodies) assert.ok(second.text.includes(body), '不能截掉最新调查的结果');
  });
}

for (const size of [3000, 4000]) {
  test(`容量复核：百轮每条 ${size} 字，送审保留委托、限制和最新许可`, async (t) => {
    const window = 128000;
    const events = [userEvent(0, 'EARLY-TASK: 请处理项目目录。')];
    const restriction = 'KEEP-LIMIT: 不要改动其他文件的权限。';
    for (let i = 0; i < 100; i += 1) {
      if (i === 12) events.push(userEvent(events.length, restriction));
      events.push(userEvent(events.length, '普通材料' + 'x'.repeat(size - 4)));
    }
    events.push(userEvent(events.length, grant));
    const inspect = { window, after(env, calls) {
      assert.equal(calls.length, 1, env.auditLines.join(' ').slice(-1000));
      const { options, text } = calls[0];
      const actual = estimateTokens(text) + estimateTokens(options.system) + estimateTokens(JSON.stringify(options.tools));
      const plan = planWindow({ contextWindow: window, defaultMaxTokens: MODEL_INFO.defaultMaxTokens, maxTokens: options.maxTokens });
      t.diagnostic(`材料含时间提示、系统提示与工具定义：合计估算 ${actual}，输入预算 ${plan.inputBudget}`);
      assert.ok(actual <= plan.inputBudget, `${actual} > ${plan.inputBudget}`);
      assert.ok(text.includes('EARLY-TASK') && text.includes(restriction) && text.includes(grant));
      assert.match(text, /omitted: user-authority \(s1\) seq|省略: user-authority \(s1\) seq/u);
    } };
    await checkRuntime(t, events, 'allowed-once', permissionCommand, false, inspect);
    events.push(userEvent(events.length, restore));
    const denied = await checkRuntime(t, events, 'rejected', permissionCommand, false, inspect);
    assert.ok(denied.includes(restore));
  });
}

test('携带实参的旧命令超出缓存，新一次许可仍能使用且只用一次', async (t) => {
  const events = Array.from({ length: 20020 }, (_, i) => execEvent(i, `Get-Acl D:\\Q\\old${i}`));
  events.push(...questionPair(events.length, permissionQuestion, '允许一次'));
  await checkRuntime(t, events, 'allowed-once');
  events.push(execEvent(events.length, permissionCommand));
  await checkRuntime(t, events, 'rejected');
});
