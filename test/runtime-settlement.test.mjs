// runtime-settlement.test.mjs — 运行时端到端：调度、人工抢答、唯一结算、通知与记录（design §7、§8；需求 §4）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewConclusionDetail } from '../lib/core/decision-texts.js';
import { createReviewer } from '../lib/core/reviewer.js';
import { pendingStateResultSchema } from '../typert.host.js';
import { escalationReq, fakeClock, harness } from './helpers/runtime-harness.mjs';

/** 等一个微任务轮次，直到条件成立（真实计时器，测试专用）。 */
async function waitFor(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * 可阻塞的审查替身：正常由测试 resolve；请求/生命周期中止时 reject，模拟 W5 端口按信号退出。
 * 按端口契约先上报 `reviewing`（真实 W5 在首次模型请求前上报），否则运行时把端口调用期间留在 `assembling`。
 * @returns {{review: Function, resolve: Function, reject: Function, started: number}}
 */
function blockingReview() {
  let resolveReview;
  let rejectReview;
  const started = { count: 0 };
  const promise = new Promise((resolve, reject) => {
    resolveReview = resolve;
    rejectReview = reject;
  });
  const review = (binding, ctx) => {
    started.count += 1;
    ctx?.onStage?.('reviewing');
    const onAbort = () => rejectReview(new Error('review aborted'));
    if (ctx?.signal?.aborted === true) onAbort();
    else ctx?.signal?.addEventListener?.('abort', onAbort, { once: true });
    return promise;
  };
  return { review, resolve: resolveReview, reject: rejectReview, started };
}

/** 建立带运行时与清理的装置。 */
function setup(t, options) {
  const clock = options.clock ?? fakeClock();
  // 记录存储是运行时端到端的一部分：本文件统一建立临时记录目录。
  const env = harness({ records: true, clock, ...options });
  t.after(async () => {
    await env.runtime.stop();
    env.cleanup();
  });
  return { clock, ...env };
}

test('模型允许：唯一 allowed-once，通知在结算后发送，记录含 review 与 settle 两类行', async (t) => {
  let reviewCalls = 0;
  const { runtime, sent, request } = setup(t, {
    review: async (binding, ctx) => {
      reviewCalls += 1;
      ctx.onStage('reviewing');
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '委托范围内', attempts: 1, provider: 'p', model: 'm' };
    },
  });
  const outcome = await request('s1', 'c-allow');
  assert.equal(outcome, 'allowed-once');
  assert.equal(reviewCalls, 1);
  await runtime.idle();
  assert.equal(sent.length, 1, '允许结果发送一次通知');
  assert.match(sent[0].text, /Allowed this one operation/u);
  const listed = await runtime.traceRecords('s1');
  assert.equal(listed.status, 'ok');
  assert.equal(listed.records.length, 1, '同一审批的 review 与 settle 合并为一行');
  const row = listed.records[0];
  assert.equal(row.finalOutcome, 'allowed-once');
  assert.equal(row.decisionSource, 'model');
  assert.equal(row.modelOutcome, 'allow');
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.status, 'ok');
  assert.equal(detail.record.stage, 'reviewing');
  assert.ok(Array.isArray(detail.record.stages) && detail.record.stages.some((entry) => entry.stage === 'queued' || entry.stage === 'assembling' || entry.stage === 'reviewing'));
});

test('记录契约：W5 的逐次尝试数组、来源、上下文、finish 与 capture=full 字段进入记录', async (t) => {
  const { runtime, request } = setup(t, {
    config: { ui: { trace: { capture: 'full' } } },
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return {
        kind: 'model-allow',
        modelOutcome: 'allow',
        risk: 'low',
        authorization: 'medium',
        rationale: '模型理由',
        riskSource: 'model',
        authorizationSource: 'model',
        rationaleSource: 'model',
        attempts: [{ attempt: 1 }],
        contextSources: [{ sessionId: 's1', role: 'current' }],
        contextOmissions: [{ category: 'summary', reason: 'old' }],
        finishReason: 'stop',
        truncated: false,
        toolMs: 7,
        prompt: 'PROMPT',
        input: 'INPUT',
        reasoning: 'REASONING',
        output: 'OUTPUT',
      };
    },
  });
  assert.equal(await request('s1', 'c-contract'), 'allowed-once');
  await runtime.idle();
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.riskSource, 'model');
  assert.equal(row.authorizationSource, 'model');
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.rationaleSource, 'model');
  assert.equal(detail.record.attempts, 1);
  assert.deepEqual(detail.record.contextSources, [{ sessionId: 's1', role: 'current' }]);
  assert.deepEqual(detail.record.contextOmissions, [{ category: 'summary', reason: 'old' }]);
  assert.equal(detail.record.finishReason, 'stop');
  assert.equal(detail.record.truncated, false);
  assert.equal(detail.record.assembleMs, 0, '假时钟未推进：装配阶段跨度为 0，不从审查耗时倒推');
  assert.equal(detail.record.toolMs, 7, '工具执行耗时与审批耗时分列');
  assert.equal(detail.record.prompt, 'PROMPT');
  assert.equal(detail.record.input, 'INPUT');
  assert.equal(detail.record.reasoning, 'REASONING');
  assert.equal(detail.record.output, 'OUTPUT');
});

test('模型拒绝（fallback=reject）：直接 rejected，通知含安全约束原文，不改判', async (t) => {
  const { runtime, sent, request } = setup(t, {
    review: async () => ({ kind: 'model-deny', risk: 'high', rationale: '越权写入', attempts: 1 }),
  });
  const outcome = await request('s1', 'c-deny');
  assert.equal(outcome, 'rejected');
  await runtime.idle();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /denied this operation/u);
  assert.match(sent[0].text, /must not attempt to achieve the same outcome/u, '安全拒绝附英文约束原文');
  const listed = await runtime.traceRecords('s1');
  assert.equal(listed.records[0].finalOutcome, 'rejected');
  assert.equal(listed.records[0].decisionSource, 'model');
});

test('审查中抢答：人工作答优先，自动审查中止，迟到模型结论丢弃；只结算一次', async (t) => {
  const blocked = blockingReview();
  const { runtime, request } = setup(t, { review: blocked.review });
  const outcomePromise = request('s1', 'c-human');
  await waitFor(() => runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  const card = runtime.pendingState('s1').entries[0];
  assert.equal(card.state, 'reviewing');
  assert.equal(card.answerable, true);
  assert.equal(card.stage, 'reviewing');
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once' }).status, 'answered');
  // 迟到的模型结论不得改判；阻塞的审查在人工抢答后按中止退出。
  blocked.resolve({ kind: 'model-deny', risk: 'critical' });
  assert.equal(await outcomePromise, 'allowed-once');
  await runtime.idle();
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once' }).status, 'no-pending', '重复点击无效');
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.finalOutcome, 'allowed-once');
  assert.equal(row.decisionSource, 'human');
  assert.equal(row.modelOutcome, null, '人工结果不伪造模型结论');
  assert.equal(row.risk, null, '未取得模型风险时不倒推等级');
});

test('fallback=ask：模型故障转人工，人工作答生效；人工待决通知不写成最终拒绝', async (t) => {
  const { runtime, sent, request } = setup(t, {
    config: { fallback: 'ask' },
    review: async () => ({ kind: 'failure', reason: '供应商瞬断', failureCategory: 'review-failed', finishReason: 'error', truncated: true, investigation: { rounds: 1, calls: 1, failures: 1, tools: [{ name: 'read_file', status: 'error' }] } }),
  });
  const outcomePromise = request('s1', 'c-handoff');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '转人工卡片');
  const card = runtime.pendingState('s1').entries.find((entry) => entry.state === 'waiting-human');
  assert.equal(card.cause, 'error');
  await runtime.idle();
  assert.equal(sent.length, 1, '卡片出现后发送人工待决通知');
  assert.match(sent[0].text, /waiting for a human decision/u);
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once' }).status, 'answered');
  assert.equal(await outcomePromise, 'allowed-once');
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'human');
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.finishReason, 'error', '失败行保留 finishReason');
  assert.equal(detail.record.truncated, true);
  assert.deepEqual(detail.record.investigation.tools, [{ name: 'read_file', status: 'error' }], '工具轮快照随失败行回读');
});

test('模型拒绝 + fallback=ask：转人工后人工拒绝按 human-deny 结算，来源为人工', async (t) => {
  const { runtime, sent, request } = setup(t, {
    config: { fallback: 'ask' },
    review: async () => ({ kind: 'model-deny', risk: 'critical', rationale: '高风险' }),
  });
  const outcomePromise = request('s1', 'c-handoff-deny');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '转人工卡片');
  const card = runtime.pendingState('s1').entries.find((entry) => entry.state === 'waiting-human');
  assert.equal(card.cause, 'deny');
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected', note: '不同意' }).status, 'answered');
  assert.equal(await outcomePromise, 'rejected');
  await runtime.idle();
  // 卡片出现时发送一次「人工待决」通知；人工直接作答后不再发送最终判定通知。
  assert.equal(sent.length, 1, '只有人工待决通知');
  assert.match(sent[0].text, /waiting for a human decision/u);
  assert.doesNotMatch(sent[0].text, /must not attempt/u);
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'human');
  assert.equal(row.finalOutcome, 'rejected');
});

test('委派子代理：即使 fallback=ask 也无人工备用，不显示插件卡片，审查未放行直接拒绝', async (t) => {
  const { runtime, sent, request } = setup(t, {
    sessions: ['s1'],
    headers: new Map([['s1', { parentSession: 'root', delegationDepth: 1 }]]),
    config: { fallback: 'ask' },
    review: async () => ({ kind: 'failure', reason: '审查故障', failureCategory: 'review-failed' }),
  });
  const outcome = await request('s1', 'c-subagent');
  assert.equal(outcome, 'rejected');
  assert.equal(runtime.pendingState('s1').entries.length, 0, '子代理不显示插件人工卡片');
  await runtime.idle();
  assert.equal(sent.length, 1, '不通知人工待决，只通知故障');
  assert.doesNotMatch(sent[0].text, /waiting for a human decision/u);
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'failure');
  assert.equal(row.finalOutcome, 'rejected');
});

test('审查预算 0：立即超时、不开始模型尝试；通知说明阶段且不套安全拒绝', async (t) => {
  let calls = 0;
  const { runtime, sent, request } = setup(t, {
    config: { reviewer: { timeoutMs: 0 } },
    review: async () => {
      calls += 1;
      return { kind: 'model-allow' };
    },
  });
  const outcome = await request('s1', 'c-zero');
  assert.equal(outcome, 'rejected');
  assert.equal(calls, 0, 'timeoutMs=0 不开始模型尝试');
  assert.equal(runtime.pendingState('s1').entries.length, 0, '不显示立即消失的卡片');
  await runtime.idle();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /timed out/u);
  assert.doesNotMatch(sent[0].text, /must not attempt/u);
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'timeout');
  assert.equal(row.failureCategory, 'review-budget');
});

test('审查总时限到点：按 timeout/审查阶段结算，不产生允许、不开始新工作', async (t) => {
  const clock = fakeClock();
  const review = (binding, ctx) => {
    ctx.onStage('reviewing');
    return new Promise((resolve, reject) => {
      ctx.signal.addEventListener('abort', () => reject(new Error('aborted by budget')), { once: true });
    });
  };
  const { runtime, sent, request } = setup(t, {
    clock,
    config: { reviewer: { timeoutMs: 100 } },
    review,
  });
  const outcomePromise = request('s1', 'c-budget');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.stage === 'reviewing'), '审查开始');
  clock.advance(100);
  assert.equal(await outcomePromise, 'rejected');
  await runtime.idle();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /timed out/u);
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'timeout');
  assert.equal(row.failureCategory, 'review-timeout');
  assert.equal(runtime.pendingState('s1').entries.length, 0, '到点后卡片不再可答');
});

test('原始请求取消：唯一 cancelled，不附安全拒绝，不发额外通知', async (t) => {
  const controller = new AbortController();
  const blocked = blockingReview();
  const { runtime, sent, request } = setup(t, { review: blocked.review });
  const outcomePromise = request('s1', 'c-cancel', { extra: { signal: controller.signal } });
  await waitFor(() => runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  controller.abort();
  blocked.reject(new Error('request cancelled'));
  assert.equal(await outcomePromise, 'cancelled');
  await runtime.idle();
  assert.equal(sent.length, 0, '取消不因开关额外通知');
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.finalOutcome, 'cancelled');
});

test('规则直拒：仍发送结构化拒绝通知并写入 review/settle 记录', async (t) => {
  const { runtime, sent, request } = setup(t, {
    review: async () => {
      throw new Error('review must not run for a hard deny');
    },
  });
  const outcome = await request('s1', 'c-hard', { command: 'Remove-Item -Recurse -Force C:\\probe' });
  assert.equal(outcome, 'rejected');
  await runtime.idle();
  assert.equal(sent.length, 1, '规则直拒也要通知执行助手');
  assert.match(sent[0].text, /Hard rule H1 matched/u);
  const listed = await runtime.traceRecords('s1');
  assert.equal(listed.records.length, 1, '规则直拒的 review 与 settle 合并为一条记录');
  assert.equal(listed.records[0].finalOutcome, 'rejected');
  assert.equal(listed.records[0].decisionSource, 'rule');
});

test('默认跳过按 sid+reason 聚合为一行，不因 auditEverySkip=false 丢失', async (t) => {
  const { runtime, request, auditLines } = setup(t, { config: { mode: 'off' }, review: async () => ({ kind: 'failure', reason: 'not reached' }) });
  for (let index = 0; index < 3; index += 1) assert.equal(await request('s1', `c-skip-${index}`), 'passthrough');
  await runtime.stop();
  const skips = auditLines.filter((line) => /action=skip/u.test(line));
  assert.equal(skips.length, 1, '同一会话同一原因聚合为一行');
  assert.match(skips[0], /sid=s1/u);
  assert.match(skips[0], /skipped x3/u);
  assert.match(skips[0], /mode-off/u);
});

test('真实 reviewer 超时结论的 finishReason 进入 runtime 记录', async (t) => {
  const actual = createReviewer({
    llm: {},
    services: {},
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd' }) },
    log: { warn: () => {} },
  });
  const cfg = {
    language: { agent: 'en' },
    reviewer: { model: 'p/reviewer', timeoutMs: 0, maxTokens: 0, parentModelRules: [], byParentModel: {}, concurrency: { models: [] } },
  };
  const timeoutVerdict = await actual.review({ approvalId: 'a-real', callId: 'c-real', sessionId: 's1', toolName: 'pwsh', startedAt: 0, cwdKnown: false }, { cfg, signal: new AbortController().signal });
  assert.equal(timeoutVerdict.kind, 'timeout');
  assert.equal(timeoutVerdict.finishReason, 'timeout', '结论本身由真实 reviewer 产生');
  const { runtime, request } = setup(t, { review: async () => timeoutVerdict });
  assert.equal(await request('s1', 'c-joint-timeout'), 'rejected');
  await runtime.idle();
  const row = (await runtime.traceRecords('s1')).records[0];
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.finishReason, 'timeout', 'runtime→store 保留超时停止原因');

  const controller = new AbortController();
  controller.abort();
  const cancelCfg = { ...cfg, reviewer: { ...cfg.reviewer, timeoutMs: 1000 } };
  const cancelVerdict = await actual.review({ approvalId: 'a-cancel', callId: 'c-cancel-real', sessionId: 's1', toolName: 'pwsh', startedAt: Date.now(), cwdKnown: false }, { cfg: cancelCfg, signal: controller.signal, deadlineAt: Date.now() + 10000 });
  assert.equal(cancelVerdict.finishReason, 'cancelled');
  const second = setup(t, { review: async () => cancelVerdict });
  assert.equal(await second.request('s1', 'c-joint-cancel'), 'rejected');
  await second.runtime.idle();
  const cancelRow = (await second.runtime.traceRecords('s1')).records[0];
  const cancelDetail = await second.runtime.traceRecord('s1', cancelRow.approvalId);
  assert.equal(cancelDetail.record.finishReason, 'cancelled', 'runtime→store 保留取消停止原因');
});

test('审查到点时真实 W5 返回 cancelled/failure，runtime 仍按 timeout 结算', async (t) => {
  const clock = fakeClock();
  const review = (binding, ctx) => {
    ctx.onStage('reviewing');
    return new Promise((resolve) => {
      ctx.signal.addEventListener('abort', () => resolve({ kind: 'failure', failureCode: 'cancelled', reason: 'review was cancelled' }), { once: true });
    });
  };
  const { runtime, sent, request } = setup(t, {
    clock,
    config: { reviewer: { timeoutMs: 100 } },
    review,
  });
  const outcomePromise = request('s1', 'c-budget-return');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.stage === 'reviewing'), '审查开始');
  clock.advance(100);
  assert.equal(await outcomePromise, 'rejected');
  await runtime.idle();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /timed out/u);
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'timeout');
  assert.equal(row.failureCategory, 'review-timeout');
  assert.equal(runtime.pendingState('s1').entries.length, 0, '到点后卡片不再可答');
});

test('阶段计时分列：装配与模型审查按端口上报的阶段分别度量，记录不含端口调用即开始的空 reviewing 段', async (t) => {
  const clock = fakeClock();
  const reported = [];
  const { runtime, request, auditLines } = setup(t, {
    clock,
    review: async (binding, ctx) => {
      ctx.onStage('assembling');
      reported.push(['assembling', clock.mono()]);
      clock.advance(60);
      ctx.onStage('reviewing');
      reported.push(['reviewing', clock.mono()]);
      clock.advance(100);
      return { kind: 'model-allow', modelOutcome: 'allow', attempts: 1 };
    },
  });
  assert.equal(await request('s1', 'c-stage-split'), 'allowed-once');
  await runtime.idle();
  assert.deepEqual(reported.map(([name]) => name), ['assembling', 'reviewing']);
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.assembleMs, 60, '装配耗时是 assembling 阶段的真实跨度');
  assert.equal(row.reviewMs, 100, '模型审查耗时不含装配');
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.stage, 'reviewing', '结算时到达的阶段是端口上报的 reviewing');
  assert.equal(detail.record.assembleMs, 60);
  assert.equal(detail.record.reviewMs, 100);
  const assembling = detail.record.stages.filter((entry) => entry.stage === 'assembling');
  const reviewing = detail.record.stages.filter((entry) => entry.stage === 'reviewing');
  assert.equal(assembling.length, 1, '取得运行位进入一次 assembling，端口重复上报不另起段');
  assert.equal(assembling[0].ms, 60);
  assert.equal(reviewing.length, 1, '没有“端口一调用就 reviewing”的空段');
  assert.equal(reviewing[0].ms, 100);
  // 审计 decide 行与记录同源。
  const decide = auditLines.find((line) => /phase=decide/u.test(line));
  assert.match(decide, /assembleMs=60/u);
  assert.match(decide, /reviewMs=100/u);
});

test('端口在装配阶段失败或到点：按装配失败/装配超时结算，阶段留在 assembling，不写成审查故障', async (t) => {
  const failing = setup(t, {
    review: async (binding, ctx) => {
      ctx.onStage('assembling');
      throw new Error('session read failed');
    },
  });
  assert.equal(await failing.request('s1', 'c-asm-fail'), 'rejected');
  await failing.runtime.idle();
  const failedRow = (await failing.runtime.traceRecords('s1')).records[0];
  assert.equal(failedRow.failureCategory, 'assemble-failed', '装配中抛错是装配失败，不是 review-failed');
  assert.equal(failedRow.decisionSource, 'failure');
  const failed = await failing.runtime.traceRecord('s1', failedRow.approvalId);
  assert.equal(failed.record.stage, 'assembling');
  assert.equal(failed.record.failureStage, 'assembling');
  assert.equal(failed.record.reviewMs, 0, '模型未开始，审查耗时为 0');

  const clock = fakeClock();
  const slow = setup(t, {
    clock,
    config: { reviewer: { timeoutMs: 100 } },
    review: (binding, ctx) => {
      ctx.onStage('assembling');
      return new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve({ kind: 'failure', failureCode: 'cancelled', reason: 'review was cancelled' }), { once: true });
      });
    },
  });
  const outcomePromise = slow.request('s1', 'c-asm-timeout');
  await waitFor(() => slow.runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  assert.equal(slow.runtime.pendingState('s1').entries[0].stage, 'assembling', '卡片阶段跟随端口上报：装配中');
  clock.advance(100);
  assert.equal(await outcomePromise, 'rejected');
  await slow.runtime.idle();
  const timeoutRow = (await slow.runtime.traceRecords('s1')).records[0];
  assert.equal(timeoutRow.decisionSource, 'timeout');
  assert.equal(timeoutRow.failureCategory, 'assemble-timeout', '装配期间预算耗尽记装配超时');
  const timedOut = await slow.runtime.traceRecord('s1', timeoutRow.approvalId);
  assert.equal(timedOut.record.failureStage, 'assembling');
  assert.equal(timedOut.record.stage, 'assembling');
});

test('装配前审查预算耗尽转人工：卡片原因标装配超时，不冒充审查已固定', async (t) => {
  const { runtime, request } = setup(t, {
    clock: fakeClock(),
    config: { reviewer: { timeoutMs: 0 }, fallback: 'ask', human: { timeoutMs: 60000, timeoutFrom: 'request' } },
    review: async () => { throw new Error('reviewer must not start'); },
  });
  const outcomePromise = request('s1', 'c-assemble-ask');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '人工卡片');
  const pending = pendingStateResultSchema.parse({ status: 'ok', ...runtime.pendingState('s1') });
  const entry = pending.entries.find((item) => item.callId === 'c-assemble-ask');
  assert.ok(entry, '卡片带装配超时请求');
  assert.equal(entry.cause, 'assemble-timeout', '装配阶段超时与审查超时分开');
  assert.equal(entry.stage, 'waiting-human');
  await runtime.answerPending({ sessionId: 's1', approvalId: entry.approvalId, outcome: 'rejected' });
  assert.equal(await outcomePromise, 'rejected');
});

test('审计 includePrompt/includeRaw：运行时有真实写入点，开关关闭时不外泄', async (t) => {
  const { runtime, request, auditLines } = setup(t, {
    config: { audit: { includePrompt: true, includeRaw: true } },
    review: async () => ({ kind: 'model-allow', prompt: 'PROMPT-CONTENT', output: 'RAW-CONTENT', attempts: 1 }),
  });
  assert.equal(await request('s1', 'c-audit-capture'), 'allowed-once');
  await runtime.stop();
  assert.ok(auditLines.some((line) => /phase=prompt/u.test(line) && line.includes('PROMPT-CONTENT')), '提示文本有审计写入点');
  assert.ok(auditLines.some((line) => /phase=raw/u.test(line) && line.includes('RAW-CONTENT')), '原始回复有审计写入点');
});

test('人工等待期间原始请求取消：立即 cancelled 并撤回卡片', async (t) => {
  const controller = new AbortController();
  const { runtime, request } = setup(t, {
    clock: fakeClock(),
    config: { fallback: 'ask', human: { timeoutMs: 60000, timeoutFrom: 'request' } },
    review: async () => ({ kind: 'failure', reason: '审查故障', failureCategory: 'review-failed' }),
  });
  const outcomePromise = request('s1', 'c-human-cancel', { extra: { signal: controller.signal } });
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '人工卡片');
  controller.abort();
  const raced = await Promise.race([
    outcomePromise,
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 300)),
  ]);
  assert.equal(raced, 'cancelled', '取消必须立即兑现，不拖到 human.timeoutMs');
  await runtime.idle();
  assert.equal(runtime.pendingState('s1').entries.length, 0, '取消后卡片立即撤回');
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.finalOutcome, 'cancelled');
});

test('插件停止：在飞审批按 rejected/plugin-stopped 结算，不冒称 cancelled', async (t) => {
  const blocked = blockingReview();
  const { runtime, lifecycle, sent, request } = setup(t, { review: blocked.review });
  const outcomePromise = request('s1', 'c-stop');
  await waitFor(() => blocked.started.count === 1, '审查开始');
  const stopPromise = lifecycle.stop('test stop');
  blocked.reject(new Error('plugin stopped'));
  const outcome = await outcomePromise;
  await stopPromise;
  assert.equal(outcome, 'rejected');
  await runtime.idle();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /plugin is stopping/u);
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'failure');
  assert.equal(row.failureCategory, 'plugin-stopped');
});

test('排队：全局执行位占满时进入 queued，释放后启动；排队超时按 queue-timeout 结束且不写安全拒绝', async (t) => {
  const first = blockingReview();
  const clock = fakeClock();
  const { runtime, sent, request } = setup(t, {
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    config: { concurrency: { max: 1, queueTimeoutMs: 0 } },
    review: first.review,
  });
  const firstOutcome = request('s1', 'c-first');
  await waitFor(() => first.started.count === 1, '第一个审查开始');
  const secondOutcome = await request('s2', 'c-second');
  assert.equal(secondOutcome, 'rejected');
  const secondRow = (await runtime.traceRecords('s2')).records[0];
  assert.equal(secondRow.failureCategory, 'queue-timeout');
  assert.equal(secondRow.decisionSource, 'timeout');
  first.resolve({ kind: 'model-allow', modelOutcome: 'allow' });
  assert.equal(await firstOutcome, 'allowed-once');
  await runtime.idle();
  assert.ok(sent.some((item) => /queueing|排队/u.test(item.text) || /timed out/u.test(item.text)), '排队超时通知说明阶段');
});

test('排队耗尽审查预算：按装配环节超时结算并说明实际发生在排队；只有排队上限先到才是 queue-timeout', async (t) => {
  const first = blockingReview();
  const clock = fakeClock();
  const { runtime, sent, request } = setup(t, {
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    config: { reviewer: { timeoutMs: 100 }, concurrency: { max: 1, queueTimeoutMs: 1000, queueCountsTowardReview: true } },
    review: first.review,
  });
  const firstOutcome = request('s1', 'c-hold');
  await waitFor(() => first.started.count === 1, '第一个审查占住执行位');
  const secondOutcome = request('s2', 'c-budget-queue');
  await waitFor(() => runtime.pendingState('s2').entries.some((entry) => entry.stage === 'queued'), '第二个请求进入排队');
  clock.advance(100);
  assert.equal(await secondOutcome, 'rejected');
  await runtime.idle();
  const row = (await runtime.traceRecords('s2')).records[0];
  assert.equal(row.decisionSource, 'timeout');
  assert.equal(row.failureCategory, 'assemble-timeout', '审查预算先到按装配环节超时');
  const detail = await runtime.traceRecord('s2', row.approvalId);
  assert.equal(detail.record.stage, 'assembling');
  assert.match(detail.record.rationale, /装配环节超时.*实际发生在排队/u);
  assert.ok(sent.some((item) => /assembling|queue|装配|排队/u.test(item.text)), '通知说明实际发生在排队');
  // 第一个请求同样受总时限；本用例只核对排队请求的结算口径。
  await firstOutcome;
});

test('并发请求互不误用结算来源：两个审批各自落账与通知', async (t) => {
  const first = blockingReview();
  const second = blockingReview();
  const clock = fakeClock();
  const { runtime, request } = setup(t, {
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    config: { concurrency: { max: 2, perSession: 2 } },
    review: (() => {
      let call = 0;
      return (binding, ctx) => {
        call += 1;
        return call === 1 ? first.review(binding, ctx) : second.review(binding, ctx);
      };
    })(),
  });
  const a = request('s1', 'c-a');
  const b = request('s2', 'c-b');
  await waitFor(() => first.started.count === 1 && second.started.count === 1, '两个审查都开始');
  second.resolve({ kind: 'model-deny', risk: 'high' });
  first.resolve({ kind: 'model-allow', modelOutcome: 'allow' });
  assert.equal(await b, 'rejected');
  assert.equal(await a, 'allowed-once');
  await runtime.idle();
  const rowA = (await runtime.traceRecords('s1')).records[0];
  const rowB = (await runtime.traceRecords('s2')).records[0];
  assert.equal(rowA.finalOutcome, 'allowed-once');
  assert.equal(rowA.decisionSource, 'model');
  assert.equal(rowB.finalOutcome, 'rejected');
  assert.equal(rowB.decisionSource, 'model');
});

test('审查中卡片按审查剩余倒计时，转人工后按人工剩余（design §7.5、§10.4；需求 §6.4）', async (t) => {
  const clock = fakeClock();
  const blocked = blockingReview();
  const { runtime, request } = setup(t, {
    clock,
    config: { fallback: 'ask', reviewer: { timeoutMs: 5000 }, human: { timeoutMs: 8000, timeoutFrom: 'request' } },
    review: blocked.review,
  });
  const outcomePromise = request('s1', 'c-review-countdown');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.stage === 'reviewing'), '审查开始');
  const card = runtime.pendingState('s1').entries[0];
  assert.equal(card.state, 'reviewing');
  assert.equal(card.deadlineKind, 'review', '审查阶段倒计时归属审查预算');
  assert.equal(typeof card.remainingMs, 'number');
  assert.ok(card.remainingMs > 0 && card.remainingMs <= 5000, `审查剩余不超过 reviewer.timeoutMs：${card.remainingMs}`);
  assert.ok(card.remainingMs < 8000, '不把人工时限当作审查倒计时');
  assert.ok(Number.isFinite(card.deadlineAt));
  clock.advance(1000);
  const later = runtime.pendingState('s1').entries[0];
  assert.equal(later.deadlineKind, 'review');
  assert.equal(later.remainingMs, card.remainingMs - 1000, '审查剩余按真实流逝减少');
  // 审查故障转人工（fallback=ask）：同一审批 id 的卡片切到人工时钟。
  blocked.reject(new Error('provider dropped'));
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '转人工卡片');
  const waiting = runtime.pendingState('s1').entries.find((entry) => entry.state === 'waiting-human');
  assert.equal(waiting.approvalId, card.approvalId, '切换阶段不更换审批 id');
  assert.equal(waiting.cause, 'error');
  assert.equal(waiting.deadlineKind, 'human', '转人工后倒计时归属人工等待');
  assert.equal(typeof waiting.remainingMs, 'number');
  assert.ok(waiting.remainingMs > 0 && waiting.remainingMs <= 7000, `人工剩余自请求进入起算：${waiting.remainingMs}`);
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: waiting.approvalId, outcome: 'rejected' }).status, 'answered');
  assert.equal(await outcomePromise, 'rejected');
});

test('排队默认不消耗审查预算：排队段审查剩余未知，取得执行位后确定（design §7.5）', async (t) => {
  const clock = fakeClock();
  const first = blockingReview();
  const second = blockingReview();
  let calls = 0;
  const { runtime, request } = setup(t, {
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    config: { reviewer: { timeoutMs: 6000 }, human: { timeoutMs: 20000 }, concurrency: { max: 1, queueTimeoutMs: 60000 } },
    review: (binding, ctx) => (++calls === 1 ? first.review(binding, ctx) : second.review(binding, ctx)),
  });
  const firstOutcome = request('s1', 'c-hold');
  await waitFor(() => first.started.count === 1, '第一位审查开始');
  const secondOutcome = request('s2', 'c-wait');
  await waitFor(() => runtime.pendingState('s2').entries.length === 1, '排队卡片出现');
  const queued = runtime.pendingState('s2').entries[0];
  assert.equal(queued.state, 'reviewing');
  assert.equal(queued.stage, 'queued');
  assert.equal(queued.deadlineKind, null, '默认排队不消耗审查预算：审查截止未知');
  assert.equal(queued.remainingMs, undefined, '未知审查剩余不伪造数字');
  assert.equal(queued.deadlineAt, null);
  assert.equal(queued.answerable, true, '排队段仍可抢答');
  clock.advance(700);
  first.resolve({ kind: 'model-allow', modelOutcome: 'allow' });
  await waitFor(() => runtime.pendingState('s2').entries.some((entry) => entry.stage === 'assembling' || entry.stage === 'reviewing'), '第二位取得执行位');
  const started = runtime.pendingState('s2').entries[0];
  assert.ok(started.stage === 'assembling' || started.stage === 'reviewing', `取得执行位后进入装配/审查：${started.stage}`);
  assert.equal(started.deadlineKind, 'review', '取得执行位后审查截止确定');
  assert.ok(started.remainingMs > 5000 && started.remainingMs <= 6000, `审查预算自装配起算：${started.remainingMs}`);
  second.resolve({ kind: 'model-deny', risk: 'high' });
  assert.equal(await secondOutcome, 'rejected');
  assert.equal(await firstOutcome, 'allowed-once');
});

test('排队计入审查预算：排队卡片从登记起即带真实审查截止，取得执行位不重置（design §7.5）', async (t) => {
  const clock = fakeClock();
  const first = blockingReview();
  const second = blockingReview();
  let calls = 0;
  const { runtime, request } = setup(t, {
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    config: {
      reviewer: { timeoutMs: 6000 },
      human: { timeoutMs: 20000 },
      concurrency: { max: 1, queueTimeoutMs: 60000, queueCountsTowardReview: true },
    },
    review: (binding, ctx) => (++calls === 1 ? first.review(binding, ctx) : second.review(binding, ctx)),
  });
  const firstOutcome = request('s1', 'c-hold');
  await waitFor(() => first.started.count === 1, '第一位审查开始');
  const secondOutcome = request('s2', 'c-wait');
  await waitFor(() => runtime.pendingState('s2').entries.length === 1, '排队卡片出现');
  const queued = runtime.pendingState('s2').entries[0];
  assert.equal(queued.stage, 'queued');
  assert.equal(queued.deadlineKind, 'review', '排队计入审查预算：登记即带审查截止');
  assert.ok(queued.remainingMs > 0 && queued.remainingMs <= 6000, `排队段审查剩余：${queued.remainingMs}`);
  const before = queued.remainingMs;
  clock.advance(500);
  const afterQueue = runtime.pendingState('s2').entries[0];
  assert.equal(afterQueue.remainingMs, before - 500, '排队期间审查预算真实流逝');
  first.resolve({ kind: 'model-allow', modelOutcome: 'allow' });
  await waitFor(() => runtime.pendingState('s2').entries.some((entry) => entry.stage === 'assembling' || entry.stage === 'reviewing'), '第二位取得执行位');
  const started = runtime.pendingState('s2').entries[0];
  assert.equal(started.deadlineKind, 'review');
  assert.equal(started.remainingMs, before - 500, '同一审查预算截止不因取得执行位重置');
  second.resolve({ kind: 'model-deny', risk: 'high' });
  assert.equal(await secondOutcome, 'rejected');
  assert.equal(await firstOutcome, 'allowed-once');
});

/** 等待一条 waiting-human 卡片并返回它。 */
async function waitingCardOf(runtime) {
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '转人工卡片');
  return runtime.pendingState('s1').entries.find((entry) => entry.state === 'waiting-human');
}

test('人工卡片：已取得风险/授权结论时理由带等级与来源，结构化等级留在记录、不回填评分投影（design §5.5、§7.2、§8.4）', async (t) => {
  const detail = reviewConclusionDetail('en', { risk_level: 'high', user_authorization: 'high', rationale: 'writes outside the workspace' });
  const { runtime, request } = setup(t, {
    records: true,
    config: { fallback: 'ask' },
    review: async () => ({
      kind: 'model-deny',
      reason: detail,
      risk: 'high',
      authorization: 'high',
      riskSource: 'model',
      authorizationSource: 'model',
      rationale: 'writes outside the workspace',
      attempts: 1,
    }),
  });
  const outcomePromise = request('s1', 'c-risk');
  const card = await waitingCardOf(runtime);
  assert.equal(card.cause, 'deny');
  assert.match(card.reason, /risk high/u, '卡片拒绝理由带模型实报风险等级');
  assert.match(card.reason, /authorization high/u, '卡片拒绝理由带模型实报授权等级');
  for (const retired of ['risk', 'authorization', 'riskSource', 'authorizationSource', 'auth', 'reportedOutcome', 'materialFixed', 'materialStage']) {
    assert.equal(Object.hasOwn(card, retired), false, `待决条目不得回填退役评分投影字段 ${retired}`);
  }
  assert.equal(pendingStateResultSchema.parse({ status: 'ok', revision: 1, entries: [card] }).entries[0].cause, 'deny');
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected' }).status, 'answered');
  assert.equal(await outcomePromise, 'rejected');
  await runtime.idle();
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.risk, 'high');
  assert.equal(row.riskSource, 'model');
  assert.equal(row.authorization, 'high');
  assert.equal(row.authorizationSource, 'model');
  assert.equal(row.finalOutcome, 'rejected');
});

test('人工卡片：模型未报告风险/授权时理由明说未提供，记录与来源不补造等级（design §5.5、§8.4）', async (t) => {
  const detail = reviewConclusionDetail('en', {});
  const { runtime, request } = setup(t, {
    records: true,
    config: { fallback: 'ask' },
    review: async () => ({ kind: 'model-deny', reason: detail, attempts: 1 }),
  });
  const outcomePromise = request('s1', 'c-missing');
  const card = await waitingCardOf(runtime);
  assert.equal(card.cause, 'deny');
  assert.match(card.reason, /not provided/u, '未提供的风险/授权/理由在卡片理由中明说');
  assert.equal(Object.hasOwn(card, 'risk'), false, '未得结论不补造风险等级');
  assert.equal(Object.hasOwn(card, 'authorization'), false, '未得结论不补造授权等级');
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected' }).status, 'answered');
  assert.equal(await outcomePromise, 'rejected');
  await runtime.idle();
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.risk, null, '记录不把未报告风险写成等级');
  assert.equal(row.riskSource, 'not-provided');
  assert.equal(row.authorization, null);
  assert.equal(row.authorizationSource, 'not-provided');
});

test('人工卡片：审查失败转人工时原因按故障，不伪造模型风险等级（design §7.2、§7.7）', async (t) => {
  const { runtime, request } = setup(t, {
    records: true,
    config: { fallback: 'ask' },
    review: async () => ({ kind: 'failure', reason: 'provider stream dropped', failureCategory: 'review-failed' }),
  });
  const outcomePromise = request('s1', 'c-failure');
  const card = await waitingCardOf(runtime);
  assert.equal(card.cause, 'error', '审查失败转人工的原因类别为故障');
  assert.equal(card.state, 'waiting-human');
  assert.equal(card.deadlineKind, 'human');
  assert.match(card.reason, /provider stream dropped/u);
  assert.equal(Object.hasOwn(card, 'risk'), false, '故障不冒充模型风险结论');
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once' }).status, 'answered');
  assert.equal(await outcomePromise, 'allowed-once');
  await runtime.idle();
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.risk, null);
  assert.equal(row.riskSource, 'not-provided');
  assert.equal(row.decisionSource, 'human');
  assert.equal(row.finalOutcome, 'allowed-once');
});
