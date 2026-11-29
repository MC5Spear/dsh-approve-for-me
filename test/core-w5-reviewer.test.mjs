import assert from 'node:assert/strict';
import test from 'node:test';
import { createReviewer } from '../lib/core/reviewer.js';
import { createModelLimiter } from '../lib/core/review-model.js';
import { withBoundedWait } from './helpers/bounded-wait.mjs';

const baseReviewer = {
  model: 'p/reviewer',
  parentModelRules: [],
  byParentModel: {},
  timeoutMs: 10000,
  maxTokens: 0,
  temperature: undefined,
  interpreterHints: false,
};

function config(overrides = {}) {
  return {
    language: { agent: 'en', ...(overrides.language ?? {}) },
    reviewer: { ...baseReviewer, ...(overrides.reviewer ?? {}) },
    concurrency: { models: [], ...(overrides.concurrency ?? {}) },
    ...(overrides.ui === undefined ? {} : { ui: overrides.ui }),
    ...(overrides.audit === undefined ? {} : { audit: overrides.audit }),
  };
}

function binding(overrides = {}) {
  return {
    sessionId: 's1',
    callId: 'c1',
    toolName: 'pwsh',
    arguments: { command: 'Get-Date' },
    cwdKnown: true,
    cwd: 'C:/workspace',
    approvalId: 'a1',
    startedAt: Date.now(),
    requester: {},
    ...overrides,
  };
}

function chunked(chunks) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

const info = (provider = 'p', model = 'reviewer') => ({
  provider,
  id: model,
  name: model,
  context: { contextWindow: 100000 },
  defaultMaxTokens: 2048,
  reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
});

function fakeLlm({ streams = [], modelInfo = info(), providers = [{ id: 'p' }], onStream } = {}) {
  const calls = [];
  let index = 0;
  return {
    calls,
    listProviders: () => providers,
    async resolveModelInfo(provider, model) {
      return { ...modelInfo, provider, id: model };
    },
    stream(options) {
      calls.push(options);
      onStream?.(options);
      const next = streams[index];
      index += 1;
      if (next === undefined) throw new Error('test ran out of streams');
      return typeof next === 'function' ? next(options) : chunked(next);
    },
  };
}

function services() {
  const events = [];
  return {
    sessionQuery: {
      observeSession: async (id) => ({ header: { id }, events: [], cursor: -1 }),
    },
    sessionController: {
      page: async () => ({ records: events, hasMore: false }),
    },
  };
}

const textStop = (text) => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text },
  { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
  { type: 'finish', reason: { kind: 'stop' } },
];

function makeReviewer({ llm, cfg = config(), records = [], deps = {} } = {}) {
  const reviewer = createReviewer({
    llm,
    services: services(),
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'BUNDLED POLICY TEXT', digest: 'digest1' }) },
    sessionChoiceOf: async () => undefined,
    log: { warn: () => {} },
    record: (summary) => records.push(summary),
    ...deps,
  });
  return { reviewer, records, cfg };
}

test('审查器：最小允许结论、独立调用参数与记录回调', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const { reviewer, records, cfg } = makeReviewer({ llm });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.match(verdict.reason, /risk, authorization, and rationale not provided/u);
  assert.equal(verdict.risk, undefined);
  assert.equal(llm.calls.length, 1);
  const options = llm.calls[0];
  assert.equal(options.provider, 'p');
  assert.equal(options.model, 'reviewer');
  assert.equal(options.sessionId, undefined, '审查调用不写执行会话');
  assert.equal(options.reasoningEffort, 'low', '未指定时支持 low 就用 low');
  assert.equal('temperature' in options, false, '未指定温度不传');
  assert.equal('maxTokens' in options, false, 'maxTokens=0 不传');
  assert.equal(options.tools.length, 7);
  assert.ok(options.system.includes('# Output contract'));
  assert.ok(options.system.includes('BUNDLED POLICY TEXT'));
  assert.ok(options.messages[0].content[0].text.includes('<action'));
  assert.ok(options.messages[0].content[0].text.includes('Get-Date'));
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, 'model-allow');
  assert.equal(records[0].route.layer, 'global');
  assert.deepEqual(verdict.usage, { inputTokens: 10, outputTokens: 2, totalTokens: 12 });
  assert.equal(verdict.attempts.length, 1);
});

test('审查器经 ctx.onStage 上报真实阶段：材料装配→模型审查（装配耗时不并入审查）', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const { reviewer, cfg } = makeReviewer({ llm });
  const stages = [];
  const verdict = await reviewer.review(binding(), {
    cfg,
    signal: new AbortController().signal,
    onStage: (stage) => stages.push(stage),
  });
  assert.equal(verdict.kind, 'model-allow');
  assert.deepEqual(stages.slice(0, 2), ['assembling', 'reviewing'], '装配在取得运行位后上报，首次模型请求前才进入 reviewing');
  assert.ok(stages.every((stage) => ['assembling', 'reviewing', 'rechecking'].includes(stage)), '变化复核阶段是闭集内的真实阶段');
});

test('审查器：结论来源、上下文摘要、finish 与 capture=full 四段随结果返回', async () => {
  const stream = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'safe read-only command' },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: '{"outcome":"allow","risk_level":"low","user_authorization":"medium","rationale":"read only"}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
  const llm = fakeLlm({ streams: [stream] });
  const cfg = config({ ui: { trace: { capture: 'full' } }, audit: { includePrompt: true, includeRaw: true } });
  const { reviewer } = makeReviewer({ llm, cfg });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(verdict.riskSource, 'model');
  assert.equal(verdict.authorizationSource, 'model');
  assert.equal(verdict.rationaleSource, 'model');
  assert.equal(verdict.rationale, 'read only');
  assert.equal(verdict.risk, 'low');
  assert.equal(verdict.authorization, 'medium');
  assert.equal(verdict.attempts.length, 1, '逐次尝试明细仍保留');
  assert.equal(verdict.finishReason, 'stop');
  assert.equal(verdict.truncated, false);
  assert.ok(Array.isArray(verdict.contextSources), '上下文来源随结果返回');
  assert.ok(Array.isArray(verdict.contextOmissions), '上下文省略随结果返回');
  assert.equal(typeof verdict.pendingInputs, 'object');
  assert.equal(typeof verdict.investigation, 'object');
  assert.match(verdict.prompt, /# Output contract/u);
  assert.match(verdict.input, /Get-Date/u);
  assert.equal(verdict.reasoning, 'safe read-only command');
  assert.match(verdict.output, /"outcome":"allow"/u);
});

test('审查器：允许前变化复核进入 rechecking 并在剩余尝试内重建材料重判', async () => {
  const visible = [{ seq: 1, type: 'user/message', time: 1, surfaceOp: 'append', data: { message: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'initial request' }], source: { kind: 'user', rpcId: 'r1' } } } }];
  const page = async () => ({
    records: visible.map((event) => ({ type: 'event', event })),
    hasMore: false,
  });
  const changeServices = {
    sessionQuery: {
      observeSession: async () => ({ header: { id: 's1' }, events: visible, cursor: visible.at(-1).seq }),
      readTitleSnapshot: async () => ({ session: { id: 's1' } }),
    },
    sessionController: { page },
  };
  const stages = [];
  let streams = 0;
  const llm = fakeLlm({
    streams: [
      () => {
        visible.push({ seq: 2, type: 'user/message', time: 2, surfaceOp: 'append', data: { message: { id: 'm2', role: 'user', content: [{ type: 'text', text: 'revoke the action' }], source: { kind: 'user', rpcId: 'r2' } } } });
        return chunked(textStop('{"outcome":"allow","rationale":"first pass"}'));
      },
      () => chunked(textStop('{"outcome":"allow","rationale":"after recheck"}')),
    ],
    onStream: () => { streams += 1; },
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: changeServices } });
  const verdict = await reviewer.review(binding(), {
    cfg,
    signal: new AbortController().signal,
    onStage: (stage) => stages.push(stage),
  });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(streams, 2, '变化后必须在剩余尝试内重新判断');
  assert.ok(stages.includes('rechecking'), '进入 rechecking 阶段');
  assert.equal(verdict.attempts.length, 2);
});

test('审查器：复核页游标在审查期间推进时重新读取当前切点并允许，不把竞争判成失败', async () => {
  const events = [{ seq: 1, type: 'user/message', time: 1, surfaceOp: 'append', data: { message: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'initial request' }], source: { kind: 'user', rpcId: 'r1' } } } }];
  let latest = 1;
  const page = async ({ throughSeq }) => {
    if (throughSeq !== Number.MAX_SAFE_INTEGER && throughSeq < latest) {
      throw new Error(`session page through seq ${throughSeq} is past cursor ${latest}`);
    }
    const selected = events.filter((event) => event.seq <= Math.min(throughSeq, latest));
    return { records: selected.map((event) => ({ type: 'event', event })), hasMore: false };
  };
  const changingServices = {
    sessionQuery: {
      observeSession: async () => ({ header: { id: 's1' }, events, cursor: latest }),
      readTitleSnapshot: async () => ({ session: { id: 's1' } }),
    },
    sessionController: { page },
  };
  const llm = fakeLlm({
    streams: [
      () => {
        latest = 2;
        events.push({ seq: 2, type: 'assistant/message', time: 2, surfaceOp: 'append', data: { message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'late output' }], source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [], usage: { inputTokens: 1, outputTokens: 1 } } });
        return chunked(textStop('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"read-only"}'));
      },
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: changingServices } });
  const stages = [];
  const verdict = await reviewer.review(binding({ requester: { session: { id: 's1', seq: 2, header: { id: 's1' } } } }), {
    cfg,
    signal: new AbortController().signal,
    onStage: (stage) => stages.push(stage),
  });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(llm.calls.length, 1, '游标竞争不增加模型尝试');
  assert.ok(stages.includes('rechecking'));
  assert.equal(verdict.recheck.incomplete, false);
  assert.equal(verdict.recheck.changed, false, '迟到的助手输出不是相关变化');
});

test('审查器：外层文字包裹的拒绝结论与两语理由', async () => {
  const llm = fakeLlm({
    streams: [textStop('Here is my decision:\n```json\n{"outcome":"deny","risk_level":"high","user_authorization":"low","rationale":"irreversible"}\n```')],
  });
  const { reviewer } = makeReviewer({ llm, cfg: config({ language: { agent: 'zh' } }) });
  const verdict = await reviewer.review(binding(), { cfg: config({ language: { agent: 'zh' } }), signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-deny');
  assert.equal(verdict.risk, 'high');
  assert.equal(verdict.authorization, 'low');
  assert.match(verdict.reason, /风险 high；授权 low；理由：irreversible/u);
  assert.ok(llm.calls[0].system.includes('角色与目标'));
});

test('审查器：解析失败与一致性无效不擅自增加尝试，按 parse-invalid 结束', async () => {
  const llm = fakeLlm({ streams: [textStop('not json'), textStop('{"outcome":"allow"}')] });
  const { reviewer, cfg } = makeReviewer({ llm });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'failure');
  assert.equal(verdict.failureCode, 'parse-invalid');
  assert.equal(llm.calls.length, 1, '解析失败不消耗第二次尝试');
  assert.equal(verdict.attempts.length, 1);

  const inconsistent = fakeLlm({ streams: [textStop('{"outcome":"allow","risk_level":"critical","user_authorization":"low","rationale":"bad"}')] });
  const second = makeReviewer({ llm: inconsistent });
  const failure = await second.reviewer.review(binding(), { cfg: second.cfg, signal: new AbortController().signal });
  assert.equal(failure.kind, 'failure');
  assert.equal(failure.failureCode, 'parse-invalid');
  assert.equal(inconsistent.calls.length, 1, '结论一致性无效不消耗第二次尝试');
});

test('审查器：瞬断重试使用同一路由；认证失败与截断不重试', async () => {
  const transient = fakeLlm({
    streams: [
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'NETWORK_ERROR', message: 'reset' } } }],
      textStop('{"outcome":"allow"}'),
    ],
  });
  const retried = makeReviewer({ llm: transient });
  const verdict = await retried.reviewer.review(binding(), { cfg: retried.cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(transient.calls.length, 2);
  assert.equal(transient.calls[0].provider, transient.calls[1].provider);
  assert.equal(transient.calls[0].model, transient.calls[1].model);

  const auth = fakeLlm({ streams: [[{ type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', status: 401 } } }]] });
  const authReview = makeReviewer({ llm: auth });
  const authFailure = await authReview.reviewer.review(binding(), { cfg: authReview.cfg, signal: new AbortController().signal });
  assert.equal(authFailure.kind, 'failure');
  assert.equal(authFailure.failureCode, 'login-missing');
  assert.equal(auth.calls.length, 1, '认证失败不原样重送');

  const truncated = fakeLlm({ streams: [[{ type: 'finish', reason: { kind: 'max-tokens' } }]] });
  const truncReview = makeReviewer({ llm: truncated });
  const truncFailure = await truncReview.reviewer.review(binding(), { cfg: truncReview.cfg, signal: new AbortController().signal });
  assert.equal(truncFailure.failureCode, 'truncated');
  assert.equal(truncated.calls.length, 1);
});

test('审查器：空回复一次重试；缺终止段按流失败重试', async () => {
  const empty = fakeLlm({ streams: [[{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'finish', reason: { kind: 'stop' } }], textStop('{"outcome":"allow"}')] });
  const emptyReview = makeReviewer({ llm: empty });
  const emptyVerdict = await emptyReview.reviewer.review(binding(), { cfg: emptyReview.cfg, signal: new AbortController().signal });
  assert.equal(emptyVerdict.kind, 'model-allow');
  assert.equal(empty.calls.length, 2);

  const missing = fakeLlm({ streams: [[{ type: 'text-delta', index: 0, text: '{}' }], textStop('{"outcome":"allow"}')] });
  const missingReview = makeReviewer({ llm: missing });
  const missingVerdict = await missingReview.reviewer.review(binding(), { cfg: missingReview.cfg, signal: new AbortController().signal });
  assert.equal(missingVerdict.kind, 'model-allow');
  assert.equal(missing.calls.length, 2);
});

test('审查器：timeoutMs=0 立即超时且不发起模型尝试', async () => {
  const llm = fakeLlm({ streams: [] });
  const { reviewer } = makeReviewer({ llm, cfg: config({ reviewer: { timeoutMs: 0 } }) });
  const verdict = await reviewer.review(binding(), { cfg: config({ reviewer: { timeoutMs: 0 } }), signal: new AbortController().signal });
  assert.equal(verdict.kind, 'timeout');
  assert.equal(verdict.failureCode, 'timeout');
  assert.equal(verdict.finishReason, 'timeout', '真实 reviewer 超时也带记录停止原因');
  assert.equal(llm.calls.length, 0);
});

test('审查器：外部取消不变成拒绝', async () => {
  const llm = fakeLlm({ streams: [] });
  const { reviewer, cfg } = makeReviewer({ llm });
  const controller = new AbortController();
  controller.abort();
  const verdict = await reviewer.review(binding(), { cfg, signal: controller.signal });
  assert.equal(verdict.kind, 'failure');
  assert.equal(verdict.cancelled, true);
  assert.equal(verdict.failureCode, 'cancelled');
  assert.equal(verdict.finishReason, 'cancelled', '真实 reviewer 取消也带记录停止原因');
});

test('审查器：超时中止在途流并返回 timeout', async () => {
  const llm = fakeLlm({
    streams: [async function* (options) {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
    }],
  });
  const slowCfg = config({ reviewer: { timeoutMs: 40 } });
  const { reviewer } = makeReviewer({ llm, cfg: slowCfg });
  // 产品审查时限计时器是 unref；测试体持有有界 ref 计时器等待它，结算后立即释放。
  const verdict = await withBoundedWait(
    () => reviewer.review(binding(), { cfg: slowCfg, signal: new AbortController().signal }),
  );
  assert.equal(verdict.kind, 'timeout');
  assert.equal(verdict.timedOut, true);
  assert.equal(verdict.finishReason, 'timeout');
  assert.equal(llm.calls.length, 1);
});

test('审查器：工具轮回喂结果、能力标记 supported，工具失败按状态交模型', async () => {
  const llm = fakeLlm({
    streams: [
      [
        { type: 'tool-call-delta', index: 0, id: 't1', name: 'read_file', argumentsDelta: '{"path":"C:/workspace/a.txt"}' },
        { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ],
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const { reviewer, cfg, records } = makeReviewer({ llm, deps: { now: () => 1000 } });
  const verdict = await reviewer.review(binding({ startedAt: 1000 }), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.equal(llm.calls.length, 2);
  const secondMessages = llm.calls[1].messages;
  assert.equal(secondMessages.at(-1).role, 'tool');
  assert.equal(secondMessages.at(-1).toolCallId, 't1');
  assert.equal(secondMessages.at(-1).isError, true);
  assert.match(secondMessages.at(-1).content[0].text, /Local file reading is unavailable/u);
  assert.equal(secondMessages.at(-2).role, 'assistant');
  assert.equal(verdict.tools.calls, 1, '工具调用计数进入记录');
  assert.deepEqual(verdict.investigation.tools, [{ name: 'read_file', status: 'error' }], '调查工具名、状态进入记录');
  assert.equal(verdict.investigation.calls, 1);
  assert.equal(verdict.investigation.failures, 1);
  assert.equal(verdict.toolMs, 0, '固定时钟下无实际调查耗时为 0 是合法情形');
  assert.equal(records[0].toolSupport, 'supported');
  assert.equal(reviewer.toolSupport.get('p', 'reviewer'), 'supported');
});

test('审查器：调查工具耗时按实际调用累计，注入延迟时为非零', async () => {
  const llm = fakeLlm({
    streams: [
      [
        { type: 'tool-call-delta', index: 0, id: 't-delayed', name: 'read_file', argumentsDelta: '{"path":"C:/workspace/slow.txt"}' },
        { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ],
      textStop('{"outcome":"allow","risk_level":"low"}'),
    ],
  });
  const delayedFs = {
    resolve: async (raw) => ({ displayPath: raw }),
    stat: async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw Object.assign(new Error('slow disk'), { code: 'EIO' });
    },
  };
  const { reviewer, cfg } = makeReviewer({ llm, deps: { services: { ...services(), fs: delayedFs } } });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.ok(verdict.toolMs >= 20, `实际工具耗时应有下限，得到 ${verdict.toolMs}`);
  assert.ok(verdict.toolMs < 1000, `实际工具耗时应有合理上界，得到 ${verdict.toolMs}`);
  assert.equal(verdict.investigation.calls, 1);
  assert.equal(verdict.investigation.tools[0].name, 'read_file');
});

test('审查器：路由明确拒绝工具后标记 unsupported，后续请求不再调用该路由', async () => {
  const llm = fakeLlm({
    streams: [
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_TOOLS', message: 'tools are not supported' } } }],
      textStop('{"outcome":"allow"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm });
  const first = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(first.failureCode, 'tools-unsupported', JSON.stringify(first));
  assert.equal(llm.calls.length, 1);
  assert.equal(reviewer.toolSupport.get('p', 'reviewer'), 'unsupported');
  const second = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(second.failureCode, 'tools-unsupported');
  assert.equal(llm.calls.length, 1, '后续绑定阶段跳过该路由，不重复同一失败');
});

test('审查器：显式温度 0、maxTokens 原值与推理强度按路由发送', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const cfg = config({ reviewer: { temperature: 0, maxTokens: 4567 } });
  const { reviewer } = makeReviewer({ llm, cfg });
  const verdict = await reviewer.review(binding(), {
    cfg,
    signal: new AbortController().signal,
  });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(llm.calls[0].temperature, 0, '显式 0 必须按原值发送');
  assert.equal(llm.calls[0].maxTokens, 4567);
  assert.equal(llm.calls[0].reasoningEffort, 'low');
  assert.equal(llm.calls[0].provider, 'p');
  assert.equal(llm.calls[0].model, 'reviewer');
});

test('审查器：限流等待在剩余时限内重试且不换路由', async () => {
  const llm = fakeLlm({
    streams: [
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 5 } } }],
      textStop('{"outcome":"allow"}'),
    ],
  });
  const { reviewer, cfg } = makeReviewer({ llm });
  const started = Date.now();
  // 限流重试等待由产品的 unref 计时器兑现；测试持有有界 ref 计时器等待它。
  const verdict = await withBoundedWait(
    () => reviewer.review(binding(), { cfg, signal: new AbortController().signal }),
  );
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(llm.calls.length, 2);
  assert.equal(llm.calls[0].provider, llm.calls[1].provider);
  assert.ok(Date.now() - started >= 4);
});

test('审查器：窗口预留钳制记录，显式 maxTokens 仍按原值发送', async () => {
  const small = { ...info(), context: { contextWindow: 10000 }, defaultMaxTokens: 8000 };
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')], modelInfo: small });
  const cfg = config({ reviewer: { maxTokens: 9000 } });
  const { reviewer } = makeReviewer({ llm, cfg });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(llm.calls[0].maxTokens, 9000);
  assert.equal(verdict.materials.reserveClamped, true);
  assert.equal(verdict.materials.outputReserve < 9000, true);
});

test('审查器：策略缺失时明确降级为仅基础风险分级，仍继续审查', async () => {
  const llm = fakeLlm({ streams: [textStop('{"outcome":"allow"}')] });
  const { reviewer, cfg } = makeReviewer({
    llm,
    deps: { policyStore: { load: () => ({ status: 'missing' }) } },
  });
  const verdict = await reviewer.review(binding(), { cfg, signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow');
  assert.match(llm.calls[0].system, /Only the base risk grading applies/u);
  assert.equal(verdict.policy.status, 'missing');
});

test('审查器：模型路由并发上限生效（concurrency.models）', async () => {
  const concurrent = { now: 0 };
  const streams = Array.from({ length: 2 }, () => async function* () {
    concurrent.now += 1;
    concurrent.max = Math.max(concurrent.max ?? 0, concurrent.now);
    await new Promise((resolve) => setTimeout(resolve, 15));
    concurrent.now -= 1;
    yield* textStop('{"outcome":"allow"}');
  });
  const llm = fakeLlm({ streams });
  const cfg = config({ concurrency: { models: [{ provider: 'p', model: 'reviewer', max: 1 }] } });
  const { reviewer } = makeReviewer({ llm, cfg, deps: { modelLimiter: createModelLimiter() } });
  const [a, b] = await Promise.all([
    reviewer.review(binding({ callId: 'c1' }), { cfg, signal: new AbortController().signal }),
    reviewer.review(binding({ callId: 'c2' }), { cfg, signal: new AbortController().signal }),
  ]);
  assert.equal(a.kind, 'model-allow');
  assert.equal(b.kind, 'model-allow');
  assert.equal(concurrent.max, 1, '同一路由同时最多一个模型调用');
});

test('审查器：无效审查配置在调用前失败', async () => {
  const llm = fakeLlm({ streams: [] });
  const { reviewer } = makeReviewer({ llm });
  for (const reviewerConfig of [{ maxTokens: -1 }, { temperature: 3 }, { timeoutMs: 2.5 }]) {
    const verdict = await reviewer.review(binding(), { cfg: config({ reviewer: reviewerConfig }), signal: new AbortController().signal });
    assert.equal(verdict.kind, 'failure');
    assert.equal(verdict.failureCode, 'reviewer-config-invalid');
  }
  assert.equal(llm.calls.length, 0);
});
