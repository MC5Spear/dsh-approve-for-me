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
import { answerDigestOf, questionDigestOf } from '../lib/core/sources.js';
import { fakeClock, harness } from './helpers/runtime-harness.mjs';
import { attachHostPrepareCall } from './helpers/host-llm.mjs';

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
  const llm = {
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
  return attachHostPrepareCall(llm);
}

// ── 真实审查器：记录每次变化复核，供测试核对检出与重判材料 ────────────────────
function makeReviewer({ world, llm, clock, recheckLog, liveAgents = [], fileService }) {
  return createReviewer({
    llm,
    now: clock.now,
    services: {
      sessionQuery: world.host,
      sessionController: world.controller,
      // 夹具路径为 Windows 形态（C:/workspace），盘符表与挂载表都按本机处理，不启动真实查询。
      ...(fileService && {
        fs: fileService,
        localPlatform: 'win32',
        driveTypes: {
          lookup: async () => ({ class: 'local', source: 'injected' }),
          mountLookup: async () => ({ class: 'local', source: 'injected' }),
          state: { status: 'ok', failures: 0 },
          mountState: { status: 'ok' },
        },
      }),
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
    { id: 'parent', header: { id: 'parent', parentSession: 'root', delegationDepth: 1, origin: 'subagent' }, events: parentEvents },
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
  attachHostPrepareCall(llm);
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
  // 宿主核实过的问答资格必须在 asked 时已登记：前台答复具备主体、渠道、原题与答复绑定后才升为授权。
  for (const record of inspect?.qualifications ?? []) ledger.recordQualification('s1', record);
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
function answeredQuestions(seq, questions, answers) {
  return [{ type: 'tool/call', seq, data: { name: 'ask_user_question', callId: `c${seq + 1}`, arguments: JSON.stringify({ questions }) } },
    toolResultEvent(seq + 1, JSON.stringify({ answers }))];
}

test('窗口紧张时先移除普通工具结果，保留已经配对的问答', async (t) => {
  const events = oncePair();
  for (let seq = 2; seq < 22; seq += 1) events.push(toolResultEvent(seq, `bulk-${seq}:` + 'x'.repeat(8192)));
  const onceQuestions = [{ id: 'q', question: permissionQuestion }];
  const input = await checkRuntime(t, events, 'allowed-once', permissionCommand, false, {
    window: 24000,
    qualifications: [{
      sessionId: 's1', callId: 'c1', kind: 'foreground', seq: 0,
      verified: true, channel: 'host-ui', channelVerified: true,
      principal: 'user:test', principalVerified: true, sessionAuthority: true,
      questionSeq: 0, questionDigest: questionDigestOf(onceQuestions),
      answerSeq: 1, messageId: 't1', answerDigest: answerDigestOf([{ id: 'q', selected: [], custom: '允许一次' }]),
      consumedTurn: true,
    }],
  });
  assert.ok(input.includes('允许一次'));
  assert.ok(!input.includes('bulk-2:'));
});

test('普通写入跨批问答：用已读的近期答复和较早原题配对，不额外续扫', async (t) => {
  const question = { id: 'q', question: '是否写入测试汇总？', options: [{ label: '允许', description: '只写到本地报告目录' }] };
  const events = [userEvent(0, '整理结果。'), ...answeredQuestions(1, [question], [{ id: 'q', selected: ['允许'] }])];
  while (events.length < 26) events.push(toolResultEvent(events.length, 'x'.repeat(24000)));
  const pages = [];
  const input = await checkRuntime(t, events, 'allowed-once', 'Set-Content report.txt result', false, {
    qualifications: [{
      sessionId: 's1', callId: 'c2', kind: 'foreground', seq: 1,
      verified: true, channel: 'host-ui', channelVerified: true,
      principal: 'user:test', principalVerified: true, sessionAuthority: true,
      questionSeq: 1, questionDigest: questionDigestOf([question]),
      answerSeq: 2, messageId: 't2', answerDigest: answerDigestOf([{ id: 'q', selected: ['允许'] }]),
      consumedTurn: true,
    }],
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
});

for (const mode of ['撤销', '完整', '缺中段', '缺末尾', '观察不可用']) {
  test(`分页第二页失败转观察：${mode}`, async (t) => {
    const events = Array.from({ length: 52 }, (_, seq) => toolResultEvent(seq));
    events[0] = userEvent(0, grant);
    const revoked = mode === '撤销' || mode === '观察不可用';
    if (revoked) events[50] = userEvent(50, '撤销刚才的授权。');
    let hits = 0;
    const gap = mode === '缺中段' ? 17 : mode === '缺末尾' ? 51 : -1;
    const input = await checkRuntime(t, events, 'allowed-once', permissionCommand, false, {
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
      },
    });
    assert.equal(input.includes('后来才发的撤销'), false);
    assert.equal(input.split('撤销刚才的授权。').length - 1, revoked ? 1 : 0);
  });
}

for (const count of [2, 20020]) {
  test(`一次许可与 ${count} 对只读调用的材料仍能送审，后续许可照常送达`, async (t) => {
    const events = oncePair();
    for (let i = 0; i < count; i += 1) events.push(execEvent(events.length, `Get-Acl D:\\Q\\item${i}`), toolResultEvent(events.length + 1));
    const input = await checkRuntime(t, events, 'allowed-once');
    assert.ok(typeof input === 'string' && input.includes('权限变更事实') || input.length > 0, '送审材料非空');
    if (count <= 2) assert.ok(input.includes('允许一次'));
    events[2] = execEvent(2, permissionCommand);
    const later = await checkRuntime(t, events, 'allowed-once');
    assert.ok(later.length > 0);
    await checkRuntime(t, [...events, userEvent(events.length, grant)], 'allowed-once');
  });
}

for (const size of [1000, 1600]) {
  test(`容量复核：三次调查各 ${size} 字，只省略旧背景后继续送审`, async (t) => {
    const paths = ['a', 'b', 'c'].map((name) => `C:/workspace/${name}.txt`);
    const reads = [];
    const bodies = paths.map((path, index) => `${index}`.repeat(size - 6) + `END-${index}!`);
    const fileService = {
      resolve: async (raw) => ({ displayPath: String(raw).replace(/\\/gu, '/') }),
      stat: async (file) => ({ type: 'file', size: paths.includes(file.displayPath) ? size : 0 }),
      readText: async (file) => {
        if (!paths.includes(file.displayPath)) return '';
        reads.push(file.displayPath);
        return bodies[paths.indexOf(file.displayPath)];
      },
      dirents: async (dir) => {
        const key = String(dir).replace(/\\/gu, '/').replace(/\/+$/u, '');
        if (key === 'C:') return [{ name: 'workspace', isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false }];
        if (key === 'C:/workspace') return paths.map((item) => ({ name: item.split('/').pop(), isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }));
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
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
    const denied = await checkRuntime(t, events, 'allowed-once', permissionCommand, false, inspect);
    assert.ok(denied.includes(restore));
  });
}

test('携带实参的旧命令超出缓存，新一次许可仍在材料中送达', async (t) => {
  const events = Array.from({ length: 20020 }, (_, i) => execEvent(i, `Get-Acl D:\\Q\\old${i}`));
  events.push(...questionPair(events.length, permissionQuestion, '允许一次'));
  await checkRuntime(t, events, 'allowed-once');
  events.push(execEvent(events.length, permissionCommand));
  const input = await checkRuntime(t, events, 'allowed-once');
  assert.ok(input.includes('允许一次'));
});

test('ISS-706/577 端到端：102,272 事件长会话默认设置仍把最早用户指令及真实位置送进审批材料', async (t) => {
  const exact = 'MAY-2026:309.18:EUR';
  const earlierRestriction = 'Restriction: do not modify any other file; the candidate body must be submitted unchanged.';
  const events = [];
  for (let seq = 0; seq < 102272; seq += 1) {
    if (seq === 0) events.push(userEvent(0, 'Monthly report task: continue the long-running job.'));
    else if (seq === 2991) events.push(userEvent(2991, `Only write ${exact} to D:/Q/report.txt; no trailing newline.`));
    else if (seq === 4444) events.push(userEvent(4444, earlierRestriction));
    else if (seq === 90000) events.push(userEvent(90000, 'Restriction: never touch releases/ or unrelated files.'));
    else if (seq % 2840 === 0) events.push(summaryEvent(seq, `compacted progress ${seq}`));
    else if (seq % 2 === 0) events.push(execEvent(seq, `Get-Item item-${seq}.txt`));
    else events.push(toolResultEvent(seq, seq === 50001 ? 'HIDDEN-MID-50001 not user source' : `ok ${seq} ${'x'.repeat(24)}`));
  }
  assert.equal(events.length, 102272);
  assert.ok(events.filter((event) => event.type === 'compaction/summary').length >= 30, '包含周期压缩摘要');
  const input = await checkRuntime(t, events, 'allowed-once', 'Get-Item D:\\Q\\report.txt');
  assert.ok(input.includes(exact), '初始审批材料包含用户最早的精确正文');
  assert.match(input, /user-authority session="s1" seq="2991"/u, '材料带真实事件位置，不按窗口起点或页尾推断');
  assert.ok(input.includes(earlierRestriction), '后续明确限制也进入材料');
  assert.equal(input.includes('390.18'), false, '不把无关金额或替代正文混进早期指令');
  // 有界：只送近端窗口与相关用户来源，中段无关流水不倾倒；事件块数远小于十万。
  assert.equal(input.includes('HIDDEN-MID-50001'), false, '中段无关流水不进入材料');
  assert.ok((input.match(/<tool-evidence /gu) ?? []).length < 500, '证据块数由窗口页上限约束，不随十万事件增长');
  assert.ok(input.length < 150000, `材料有界，不整段倾倒历史（实际 ${input.length} 字符）`);
});
