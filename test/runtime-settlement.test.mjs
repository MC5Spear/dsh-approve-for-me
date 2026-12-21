// runtime-settlement.test.mjs — 运行时端到端：调度、人工抢答、唯一结算、通知与记录（design §7、§8；需求 §4）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { reviewConclusionDetail } from '../lib/core/decision-texts.js';
import { createReviewer, investigationEntryOf, STREAM_EXIT_WAIT_MS } from '../lib/core/reviewer.js';
import { createReviewTools } from '../lib/core/review-tools.js';
import { createModelLimiter } from '../lib/core/review-model.js';
import { UNCONFIRMED_RESIDUAL_MAX, defaultStopBudgets } from '../lib/core/local-exec.js';
import { createTraceStore } from '../lib/runtime/trace-store.js';
import { REVIEW_STREAM_PENDING_HOLD_MS, resetResidualRegistry } from '../lib/runtime/runtime.js';
import { pendingStateResultSchema } from '../typert.host.js';
import { withBoundedWait } from './helpers/bounded-wait.mjs';
import { copyLine, copyLines } from './helpers/copy-source.mjs';
import { escalationReq, fakeClock, harness } from './helpers/runtime-harness.mjs';
import { attachHostPrepareCall } from './helpers/host-llm.mjs';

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

/**
 * 审查任务挂起替身：中止信号到达后**不**立即返回，模拟端口仍在等待模型流 `return()` 或调查子进程退出
 * （design §6.5 的有界等待）。只有测试显式 resolve／reject 才返回，用于验证结算不等审查任务。
 */
function hangingReview() {
  let resolveReview;
  let rejectReview;
  const started = { count: 0, aborted: 0 };
  let settled = false;
  const promise = new Promise((resolve, reject) => {
    resolveReview = (value) => { settled = true; resolve(value); };
    rejectReview = (error) => { settled = true; reject(error); };
  });
  const review = (binding, ctx) => {
    started.count += 1;
    ctx?.onStage?.('reviewing');
    ctx.onModelCall({ callKey: `hanging:${binding.callId}`, callSeq: 1 });
    const onAbort = () => { started.aborted += 1; };
    if (ctx?.signal?.aborted === true) onAbort();
    else ctx?.signal?.addEventListener?.('abort', onAbort, { once: true });
    return promise;
  };
  return { review, resolve: resolveReview, reject: rejectReview, started, isSettled: () => settled };
}

/** 建立带运行时与清理的装置。 */
function setup(t, options) {
  const clock = options.clock ?? fakeClock();
  // 记录存储是运行时端到端的一部分：本文件统一建立临时记录目录。
  const env = harness({ records: true, clock, ...options });
  t.after(async () => {
    await env.runtime.stop();
    // 进程级残留登记表在真实宿主中随进程存在；这些用例只验证单个运行时实例，测试间显式丢弃以隔离。
    resetResidualRegistry();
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
  // 需求 §6.4.6「自动允许」行：Approved for this call: {action}. You can proceed.
  assert.match(sent[0].text, /Approved for this call: .*You can proceed\./u);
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

test('自动允许通知保留模型给出的限制条件，缺少理由时只通知允许结果', async (t) => {
  for (const [agent, prefix, limit] of [
    ['zh', '审查模型的理由：', '仅限读取当前文件，不可修改。'],
    ['en', 'Reviewer’s reason: ', 'Read this file only; do not modify it.'],
  ]) {
    for (const rationale of [limit, undefined]) {
      const { runtime, sent, request } = setup(t, {
        config: { language: { agent } },
        review: async () => ({ kind: 'model-allow', rationale, reason: 'SUMMARY_ONLY' }),
      });
      assert.equal(await request('s1', 'c-limit'), 'allowed-once');
      await runtime.idle();
      assert.equal(sent.length, 1);
      const text = sent[0].text;
      assert.ok(text.includes(agent === 'zh' ? '本次已允许：' : 'Approved for this call:'));
      assert.doesNotMatch(text, /SUMMARY_ONLY|模型未提供|did not report/u);
      if (rationale) assert.ok(text.split('\n')[1].endsWith(prefix + limit), text);
      else assert.ok(!text.includes(prefix));
    }
  }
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

test('模型拒绝（fallback=reject）：直接 rejected，unsafe 分类通知含完整安全说明，不改判', async (t) => {
  const { runtime, sent, request } = setup(t, {
    review: async () => ({ kind: 'model-deny', risk: 'high', denialKind: 'unsafe', rationale: '越权写入', attempts: 1 }),
  });
  const outcome = await request('s1', 'c-deny');
  assert.equal(outcome, 'rejected');
  await runtime.idle();
  assert.equal(sent.length, 1);
  // 需求 §6.4.6「模型拒绝／模型给出的理由／已知等级／适用策略」行：denied {action} → 理由 → Risk level: {risk}；
  // ISS-656：等级不挤掉理由；§4.3：实际危险拒绝按 denial_kind=unsafe 附适用条件与指定英文约束原文一次。
  // （原稿逐字取自 §6.4.6；文案源读取见 test/helpers/copy-source.mjs。）
  const deniedEn = copyLines('6.4.6', '模型拒绝／模型给出的理由', 'en');
  const conditionEn = copyLine('6.4.6', '安全拒绝的适用条件', 'en', 0);
  const constraintEn = copyLine('6.4.6', '安全拒绝的下一步', 'en', 0);
  const verbatim = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  assert.match(sent[0].text, new RegExp(`^\\[auto-approve\\] ${verbatim(deniedEn[0]).replace(verbatim('{action}'), 'pwsh \\(requested workspace-write\\)')}$`, 'mu'));
  assert.match(sent[0].text, new RegExp(`^\\[auto-approve\\] ${verbatim(deniedEn[2]).replace(verbatim('{risk}'), 'High')}$`, 'mu'), '等级句逐字取自原稿');
  assert.match(sent[0].text, new RegExp(`^\\[auto-approve\\] ${verbatim(deniedEn[1]).replace(verbatim('{reason}'), '越权写入')}$`, 'mu'), '理由随拒绝一起传达');
  assert.doesNotMatch(sent[0].text, /Risk level: 越权写入/u, '理由不进入风险等级槽');
  assert.doesNotMatch(sent[0].text, /Applicable policy: /u, '加载了策略文件不等于确定适用策略');
  assert.ok(sent[0].text.includes(`[auto-approve] ${conditionEn}`), '安全拒绝附适用条件原文');
  assert.ok(sent[0].text.includes(constraintEn), '指定英文安全原句逐字附上（整行或语言快照为中文时的原文行）');
  assert.equal(sent[0].text.split(constraintEn).length - 1, 1, '指定英文安全原句逐字附一次');
  assert.equal(sent[0].text.split(conditionEn).length - 1, 1, '适用条件只出现一次');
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

test('转交消息在人工结算后才到达，两语均以本次最终结果为准', async (t) => {
  for (const language of ['zh', 'en']) {
    for (const outcome of ['allowed-once', 'rejected']) {
      const delivered = [];
      const delivery = Promise.withResolvers();
      let started = 0;
      let reviews = 0;
      const { runtime, request } = setup(t, {
        config: { fallback: 'ask', language: { agent: language } },
        review: async () => { reviews += 1; return { kind: 'failure', failureCategory: 'review-failed' }; },
        deliver: async (_agent, text) => { started += 1; await delivery.promise; delivered.push(text); },
      });
      const result = request('s1', `late-${language}-${outcome}`);
      try {
        await waitFor(() => started === 1, '已转交，消息尚未到达');
        const card = runtime.pendingState('s1').entries[0];
        assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome }).status, 'answered');
        assert.equal(await result, outcome);
        assert.equal(delivered.length, 0);
      } finally {
        delivery.resolve();
      }
      await runtime.idle();
      assert.equal(reviews, 1);
      assert.equal(delivered.length, 1);
      assert.ok(delivered[0].includes(language === 'zh' ? '已转交人工决定。如已收到这次申请的最终结果，请以该结果为准。' : 'was referred for a manual decision. If you have already received the final outcome for this request, use that outcome.'));
      assert.doesNotMatch(delivered[0], /仍可|正在等待|still decide|is waiting/u);
      assert.equal(runtime.pendingState('s1').entries.length, 0);
    }
  }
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
  assert.ok(sent[0].text.includes('was referred for a manual decision. If you have already received the final outcome for this request, use that outcome.'));
  assert.doesNotMatch(sent[0].text, /still decide|is waiting/u);
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once' }).status, 'answered');
  assert.equal(await outcomePromise, 'allowed-once');
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'human');
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.finishReason, 'error', '失败行保留 finishReason');
  assert.equal(detail.record.truncated, true);
  assert.deepEqual(detail.record.investigation.tools, [{ name: 'read_file', status: 'error' }], '工具轮快照随失败行回读');
});

test('ISS-549：调查摘要的截断、跳过类别与范围经结算行落盘，详情 RPC 与重启回读都原样在场', async (t) => {
  const investigation = {
    rounds: 2, calls: 3, failures: 1,
    tools: [
      { name: 'search_files', status: 'ok', truncated: true, skipped: { filesSkippedLarge: 2, filesBinary: 1, depthCuts: 3 }, range: { files: 40, total: 200 } },
      { name: 'read_file', status: 'ok', truncated: true, range: { offset: 0, bytes: 65536, size: 131072, nextOffset: 65536 } },
      { name: 'file_info', status: 'ok' },
      { name: 'history_search', status: 'empty', incomplete: true, range: { scope: 'root', scanned: 512 } },
    ],
  };
  const { runtime, request, recordsDir } = setup(t, {
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '范围内', attempts: 1, provider: 'p', model: 'm', investigation };
    },
  });
  assert.equal(await request('s1', 'c-investigation'), 'allowed-once');
  await runtime.idle();
  const row = (await runtime.traceRecords('s1')).records[0];
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.status, 'ok');
  assert.deepEqual(detail.record.investigation, investigation, '详情 RPC 原样给出截断、跳过与范围，不折叠成 name/status');
  await runtime.stop();
  // 重启回读：新存储实例从 JSONL 重放同一审批，摘要与落盘前一致。
  const restarted = createTraceStore({ dir: recordsDir });
  const reread = await restarted.detail('s1', row.approvalId);
  assert.equal(reread.status, 'ok');
  assert.deepEqual(reread.record.investigation, investigation, '重启后回读的调查摘要不丢截断与范围');
});

test('直接拒绝：模型未给理由时，合并后的记录不把结论说明当成理由', async (t) => {
  const { runtime, request, recordsDir } = setup(t, {
    config: { fallback: 'reject' },
    review: async () => ({
      kind: 'model-deny', risk: 'low', rationaleSource: 'not-provided',
      reason: reviewConclusionDetail('en', { risk_level: 'low' }),
    }),
  });
  assert.equal(await request('s1', 'c-no-rationale'), 'rejected');
  await runtime.idle();
  const [row] = (await runtime.traceRecords('s1')).records;
  const current = await runtime.traceRecord('s1', row.approvalId);
  await runtime.stop();
  const reopened = await createTraceStore({ dir: recordsDir }).detail('s1', row.approvalId);
  for (const { record } of [current, reopened]) {
    assert.equal(record.decisionSource, 'model');
    assert.equal(record.modelOutcome, 'deny');
    assert.equal(record.rationaleSource, 'not-provided');
    assert.equal(record.rationale, undefined);
    assert.equal(record.decisionReason, undefined);
  }
});

test('执行授权：模型拒绝时只传达缺少执行授权的理由，转人工后仍可分别查到模型意见和人工结果', async (t) => {
  for (const [agent, reason] of [
    ['zh', '用户只允许发起申请，尚未授权执行写入。'],
    ['en', 'The user authorized only the request, not the write.'],
  ]) {
    for (const [outcome, note, capture] of [
      [undefined, undefined, 'summary'], ['allowed-once', undefined, 'summary'], ['rejected', 'manual note', 'summary'], ['allowed-once', 'manual note', 'off'],
    ]) {
      let calls = 0;
      const { runtime, request, sent, recordsDir } = setup(t, {
        config: { fallback: outcome ? 'ask' : 'reject', language: { agent }, ui: { trace: { capture } } },
        review: async () => {
          calls += 1;
          return { kind: 'model-deny', risk: 'low', authorization: 'low', rationale: reason, rationaleSource: 'model', reason: reviewConclusionDetail(agent, { risk_level: 'low', user_authorization: 'low', rationale: reason }) };
        },
      });
      const result = request('s1', 'c-reserved', { command: 'Set-Content sample.txt test' });
      if (outcome) {
        await waitFor(() => runtime.pendingState('s1').entries[0]?.state === 'waiting-human', '等待人工决定');
        const { approvalId, conclusion } = runtime.pendingState('s1').entries[0];
        assert.equal(conclusion.rationale, reason);
        assert.equal(runtime.answerPending({ sessionId: 's1', approvalId, outcome, note }).status, 'answered');
      }
      assert.equal(await result, outcome ?? 'rejected');
      await runtime.idle();
      assert.equal(calls, 1);
      assert.equal(sent.length, 1);
      assert.doesNotMatch(sent[0].text, /手动放行|切换审批|危险|approve manually|switch approval|policy circumvention/u);
      if (!outcome) assert.ok(sent[0].text.includes(reason));
      const [row] = (await runtime.traceRecords('s1')).records;
      const current = await runtime.traceRecord('s1', row.approvalId);
      await runtime.stop();
      const reopened = await createTraceStore({ dir: recordsDir }).detail('s1', row.approvalId);
      for (const { record } of [current, reopened]) {
        assert.equal(record.finalOutcome, outcome ?? 'rejected');
        assert.equal(record.decisionSource, outcome ? 'human' : 'model');
        assert.equal(record.modelOutcome, 'deny');
        assert.equal(record.rationaleSource, 'model');
        if (capture === 'off') assert.equal(record.rationale, undefined);
        else assert.equal(record.rationale, reason);
        assert.equal(record.decisionReason, capture === 'off' ? undefined : note);
      }
    }
  }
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
  assert.ok(sent[0].text.includes('was referred for a manual decision. If you have already received the final outcome for this request, use that outcome.'));
  assert.doesNotMatch(sent[0].text, /still decide|is waiting/u);
  assert.doesNotMatch(sent[0].text, /must not attempt/u);
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'human');
  assert.equal(row.finalOutcome, 'rejected');
});

test('委派子代理：即使 fallback=ask 也无人工备用，不显示插件卡片，审查未放行直接拒绝', async (t) => {
  const { runtime, sent, request } = setup(t, {
    sessions: ['root', 's1'],
    headers: new Map([['root', { id: 'root' }], ['s1', { parentSession: 'root', delegationDepth: 1 }]]),
    presets: new Map([['root', 'auto-approve']]),
    config: { fallback: 'ask' },
    review: async () => ({ kind: 'failure', reason: '审查故障', failureCategory: 'review-failed' }),
  });
  // 真实主机在子会话创建时先发 subagent/start：插件覆盖成功后才收到这条升权申请。
  runtime.onSubagentStart({ id: 's1', parentSessionId: 'root' });
  assert.equal(runtime.subagentStatusOf('s1'), 'covered', '初始委派 never 经核实后由插件覆盖');
  const outcome = await request('s1', 'c-subagent');
  assert.equal(outcome, 'rejected');
  assert.equal(runtime.pendingState('s1').entries.length, 0, '子代理不显示插件人工卡片');
  await runtime.idle();
  assert.equal(sent.length, 1, '不通知人工待决，只通知故障');
  assert.doesNotMatch(sent[0].text, /was referred for a manual decision/u);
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
  // 预算为 0 的结论在规则筛查之后立即产生（design §6.6，结论 stage 为 screened）：通知的阶段措辞与记录一致，
  // 不说模型审查。
  // 需求 §6.4.7「专项规则与拒绝规则共有的决定来源；审批服务未知／未接入；排队前已到点」行：
  // The total review time expired before material preparation.
  assert.match(sent[0].text, /The total review time expired before material preparation\./u);
  assert.doesNotMatch(sent[0].text, /during model review/u);
  assert.doesNotMatch(sent[0].text, /must not attempt/u);
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'timeout');
  assert.equal(row.failureCategory, 'review-budget');
  assert.equal((await runtime.traceRecord('s1', row.approvalId)).record.stage, 'screened', '记录的阶段与通知措辞同源');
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
  // 端口已上报 reviewing、到点发生在模型审查：通知的阶段措辞与记录的 stage 一致。
  // 需求 §6.4.6「状态」行：{stage} timed out. This request has ended.
  assert.match(sent[0].text, /Model review timed out\. This request has ended\./u);
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'timeout');
  assert.equal(row.failureCategory, 'review-timeout');
  assert.equal(runtime.pendingState('s1').entries.length, 0, '到点后卡片不再可答');
});

test('上限来源端到端：job.cfgLayers 经 limitFactOf 进入记录与卡片，不靠生效快照另判用户层', async (t) => {
  const clock = fakeClock();
  const { runtime, request } = setup(t, {
    clock,
    config: { reviewer: { timeoutMs: 100 } },
    readConfigLayers: () => ({ ok: true, inherited: {}, override: { reviewer: { timeoutMs: 100 } } }),
    review: (binding, ctx) => {
      ctx.onStage('reviewing');
      return new Promise((resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted by budget')), { once: true });
      });
    },
  });
  const outcomePromise = request('s1', 'c-layers');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.stage === 'reviewing'), '审查开始');
  clock.advance(100);
  assert.equal(await outcomePromise, 'rejected');
  await runtime.idle();
  const row = (await runtime.traceRecords('s1')).records[0];
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.limit?.source, 'user-setting', '记录上限来源取自 job.cfgLayers');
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
  // 规则命中通知（需求 §6.4.6「规则命中」「H1/H2 文本命中」「合规重送」「H 形态」行）：说明命中的专项规则、
  // 实际形态与位置，并给出文本命中边界与合规重送方式；不套安全拒绝。
  assert.match(sent[0].text, /Special rule H1 stopped this action: Recursive deletion in PowerShell\. Location: command key "command"\./u);
  assert.match(sent[0].text, /The command text matched a deletion rule\. This action did not run\./u);
  assert.match(sent[0].text, /Choose a materially safer action\. If only unrelated explanatory text matched, remove that text before submitting a new request\./u);
  assert.doesNotMatch(sent[0].text, /must not attempt|denied directly by a rule/u);
  const listed = await runtime.traceRecords('s1');
  assert.equal(listed.records.length, 1, '规则直拒的 review 与 settle 合并为一条记录');
  assert.equal(listed.records[0].finalOutcome, 'rejected');
  assert.equal(listed.records[0].decisionSource, 'rule');
  // 需求 §6.4.5 第 622 行：H1—H3 是「专项规则」，不能与权限修改核对的「规则判断」混标。
  assert.equal(listed.records[0].decisionRuleKind, 'hard');
  // 需求 §6.4.5 第 617 行：规则句的来源是专项规则，不能记成「模型未提供」；理由仍是该规则句。
  const detail = await runtime.traceRecord('s1', listed.records[0].approvalId);
  assert.equal(detail.record.rationaleSource, 'rule');
  assert.match(detail.record.rationale, /^Hard rule H1 matched: a delete verb with the -Recurse or -r flag \(command key "command"\)\./u);
  // 需求 §6.4.5 第 624 行：规则拒绝没有调用模型时不把请求的模型写成实际调用者。
  assert.equal(listed.records[0].actualModel, null);
});

test('规则直拒：超过获准档位与无法辨认动作分别按需求原句通知，不共用专项规则句', async (t) => {
  const ceilingEnv = setup(t, { config: { allowEscalationTo: 'workspace-write' } });
  const ceilingOutcome = await ceilingEnv.request('s1', 'c-ceiling-notice', { extra: { reason: 'escalate sandbox to danger-full-access: 写入构建产物' } });
  assert.equal(ceilingOutcome, 'rejected', '超过获准档位直接拒绝');
  await ceilingEnv.runtime.idle();
  assert.equal(ceilingEnv.sent.length, 1);
  assert.match(ceilingEnv.sent[0].text, /^\[auto-approve\] The requested permission, danger-full-access, exceeds the approval limit, workspace-write\.$/mu);
  assert.doesNotMatch(ceilingEnv.sent[0].text, /Special rule|must not attempt/u);
  // 超过获准档位的判断来自规则核对，不是 H1—H3 专项规则；理由句来自规则而非模型。
  const ceilingRow = (await ceilingEnv.runtime.traceRecords('s1')).records[0];
  const ceilingDetail = await ceilingEnv.runtime.traceRecord('s1', ceilingRow.approvalId);
  assert.equal(ceilingDetail.record.decisionRuleKind, 'guard', '超过档位不标成专项规则');
  assert.equal(ceilingDetail.record.rationaleSource, 'rule', '规则句来源是规则，不写成模型未提供');

  const unknownEnv = setup(t, { config: { unknownSubject: 'reject' } });
  const unknownOutcome = await unknownEnv.request('s1', 'c-unknown-notice', { extra: { reason: 'escalate sandbox to bogus-mode: 写入构建产物' } });
  assert.equal(unknownOutcome, 'rejected', '无法辨认动作按 unknownSubject=reject 拒绝');
  await unknownEnv.runtime.idle();
  assert.equal(unknownEnv.sent.length, 1);
  assert.match(unknownEnv.sent[0].text, /^\[auto-approve\] This action could not be identified: /u);
  assert.doesNotMatch(unknownEnv.sent[0].text, /Special rule|exceeds the approval limit|must not attempt/u);
  const unknownRow = (await unknownEnv.runtime.traceRecords('s1')).records[0];
  const unknownDetail = await unknownEnv.runtime.traceRecord('s1', unknownRow.approvalId);
  assert.equal(unknownDetail.record.decisionRuleKind, 'guard', '无法辨认动作不标成专项规则');
  assert.equal(unknownDetail.record.rationaleSource, 'rule', '规则句来源是规则，不写成模型未提供');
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

test('真实 reviewer 的插件超时与取消不把 timeout/cancelled 写进 runtime 记录', async (t) => {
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
  assert.equal(timeoutVerdict.finishReason, undefined, '插件超时不冒充模型流停止原因');
  const { runtime, request } = setup(t, { review: async () => timeoutVerdict });
  assert.equal(await request('s1', 'c-joint-timeout'), 'rejected');
  await runtime.idle();
  const row = (await runtime.traceRecords('s1')).records[0];
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.finishReason, undefined, 'runtime→store 不保留插件超时作为停止原因');

  const controller = new AbortController();
  controller.abort();
  const cancelCfg = { ...cfg, reviewer: { ...cfg.reviewer, timeoutMs: 1000 } };
  const cancelVerdict = await actual.review({ approvalId: 'a-cancel', callId: 'c-cancel-real', sessionId: 's1', toolName: 'pwsh', startedAt: Date.now(), cwdKnown: false }, { cfg: cancelCfg, signal: controller.signal, deadlineAt: Date.now() + 10000 });
  assert.equal(cancelVerdict.finishReason, undefined, '插件取消不冒充模型流停止原因');
  const second = setup(t, { review: async () => cancelVerdict });
  assert.equal(await second.request('s1', 'c-joint-cancel'), 'rejected');
  await second.runtime.idle();
  const cancelRow = (await second.runtime.traceRecords('s1')).records[0];
  const cancelDetail = await second.runtime.traceRecord('s1', cancelRow.approvalId);
  assert.equal(cancelDetail.record.finishReason, undefined, 'runtime→store 不保留插件取消作为停止原因');
});

test('0 次调用的装配超时记录不把计划路由写成实际调用的模型', async (t) => {
  // 真实 reviewer 在装配阶段因等模型执行位到点（尚未发起任何模型请求）：端口不得写 meta.provider/model，
  // 运行时的记录也不得把进入时选定的路由列成「实际调用的模型」（需求 §6.4.5 第 624 行）。
  const llm = {
    listProviders: () => [{ id: 'p' }],
    async resolveModelInfo(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 100000 }, defaultMaxTokens: 2048 };
    },
    stream: () => { throw new Error('model must not be called'); },
  };
  attachHostPrepareCall(llm);
  const limiter = createModelLimiter();
  const actual = createReviewer({
    llm,
    services: {},
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd' }) },
    log: { warn: () => {} },
    modelLimiter: limiter,
  });
  const cfg = {
    language: { agent: 'en' },
    reviewer: { model: 'p/reviewer', timeoutMs: 30, maxTokens: 0, parentModelRules: [], byParentModel: {} },
    concurrency: { models: [{ provider: 'p', model: 'reviewer', max: 1 }] },
  };
  const hold = await limiter.acquire({ provider: 'p', model: 'reviewer' });
  let verdict;
  try {
    verdict = await actual.review({ approvalId: 'a-zero', callId: 'c-zero', sessionId: 's1', toolName: 'pwsh', startedAt: Date.now(), cwdKnown: false }, { cfg, signal: new AbortController().signal });
  } finally {
    hold();
  }
  assert.equal(verdict.kind, 'timeout');
  assert.equal(verdict.attempts.length, 0, '本次没有发起模型请求');
  assert.equal(verdict.provider, undefined, '0 次调用不写实际 provider');
  assert.equal(verdict.model, undefined, '0 次调用不写实际 model');
  const { runtime, request } = setup(t, { review: async () => verdict });
  assert.equal(await request('s1', 'c-zero-record'), 'rejected');
  await runtime.idle();
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.actualModel ?? null, null, '记录不把计划路由列成实际调用者');
  assert.equal(row.actualProvider ?? null, null);
  assert.equal(row.modelOutcome ?? null, null, '0 次调用没有模型结论，不写 timeout');
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.attempts, 0, '详情记录 0 次尝试');
  // reviewer.timeoutMs=0 走装配预算耗尽：同样没有模型结论，并明确记 0 次尝试。
  const zero = setup(t, { config: { reviewer: { timeoutMs: 0 } } });
  assert.equal(await zero.request('s1', 'c-zero-timeout'), 'rejected');
  await zero.runtime.idle();
  const zeroRow = (await zero.runtime.traceRecords('s1')).records[0];
  assert.equal(zeroRow.modelOutcome ?? null, null, '装配超时没有模型结论');
  assert.equal(zeroRow.actualModel ?? null, null);
  const zeroDetail = await zero.runtime.traceRecord('s1', zeroRow.approvalId);
  assert.equal(zeroDetail.record.attempts, 0, '装配超时记 0 次尝试');
  assert.equal(zeroDetail.record.decisionSource, 'timeout');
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
  // 端口把中止报成 failure：运行时按到点所处阶段（reviewing）改写为超时，通知也说模型审查。
  // 需求 §6.4.6「状态」行：{stage} timed out. This request has ended.
  assert.match(sent[0].text, /Model review timed out\. This request has ended\./u);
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

test('W5 结论不带 stage：装配期间返回 failure/timeout 按时间线的 assembling 补齐，记录、失败类别与通知都说材料装配；审查期间仍说模型审查', async (t) => {
  // 真实 W5 的 failure()/timeout() 不自带 stage（lib/core/reviewer.js）。装配材料失败时端口已上报 `assembling`
  // （或尚未上报，运行时在取得执行位后留在 assembling）；阶段是运行时的时间线事实，不由 W5 猜测。
  // 运行时据此补齐结论的 stage 与失败类别，gate 的拒绝出口与通知才不会回退成 reviewing（需求 §4.3：失败与超时
  // 说明实际发生于装配、排队、审查还是人工等待）。
  const assembling = setup(t, {
    review: async (binding, ctx) => {
      ctx.onStage('assembling');
      return { kind: 'failure', failureCode: 'context-assembly-failed', reason: 'review context could not be assembled: session read failed' };
    },
  });
  assert.equal(await assembling.request('s1', 'c-asm-return-fail'), 'rejected');
  await assembling.runtime.idle();
  const failedRow = (await assembling.runtime.traceRecords('s1')).records[0];
  assert.equal(failedRow.decisionSource, 'failure');
  assert.equal(failedRow.failureCategory, 'assemble-failed', '装配期间的端口故障按装配失败归类，不记 review-failed');
  const failedDetail = await assembling.runtime.traceRecord('s1', failedRow.approvalId);
  assert.equal(failedDetail.record.stage, 'assembling');
  assert.equal(failedDetail.record.failureStage, 'assembling');
  assert.equal(failedDetail.record.reviewMs, 0, '模型未开始，审查耗时为 0');
  assert.equal(assembling.sent.length, 1);
  // 需求 §6.4.6「状态」行：{stage} could not finish: {reason}. This request has ended.
  assert.match(assembling.sent[0].text, /Preparing material could not finish: .*This request has ended\./u, '通知说故障发生在准备材料');
  assert.doesNotMatch(assembling.sent[0].text, /model review/u, '装配失败不写成模型审查阶段');

  // 端口自己报超时（如 W5 按截止到点返回 timeout）而运行时计时器未到点：同一补齐口径，按装配超时归类并说发生于材料装配。
  const timedOut = setup(t, {
    review: async () => ({ kind: 'timeout', failureCode: 'timeout', reason: 'reviewer timeout', finishReason: 'timeout' }),
  });
  assert.equal(await timedOut.request('s1', 'c-asm-return-timeout'), 'rejected');
  await timedOut.runtime.idle();
  const timeoutRow = (await timedOut.runtime.traceRecords('s1')).records[0];
  assert.equal(timeoutRow.decisionSource, 'timeout');
  assert.equal(timeoutRow.failureCategory, 'assemble-timeout', '未上报 reviewing 的端口超时按装配超时归类');
  const timeoutDetail = await timedOut.runtime.traceRecord('s1', timeoutRow.approvalId);
  assert.equal(timeoutDetail.record.failureStage, 'assembling');
  assert.equal(timeoutDetail.record.finishReason, undefined, '端口自报的 timeout 不是模型流报告的停止原因，不写入记录');
  assert.equal(timedOut.sent.length, 1);
  // 需求 §6.4.6「状态」行：{stage} timed out. This request has ended.
  assert.match(timedOut.sent[0].text, /Preparing material timed out\. This request has ended\./u, '通知说超时发生在准备材料');
  assert.doesNotMatch(timedOut.sent[0].text, /during model review/u);

  // 对照：端口已上报 reviewing 后返回 failure → 阶段、类别与通知仍是模型审查。
  const reviewing = setup(t, {
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return { kind: 'failure', failureCode: 'provider-error', reason: 'provider returned 500' };
    },
  });
  assert.equal(await reviewing.request('s1', 'c-review-return-fail'), 'rejected');
  await reviewing.runtime.idle();
  const reviewRow = (await reviewing.runtime.traceRecords('s1')).records[0];
  assert.equal(reviewRow.failureCategory, 'review-failed');
  const reviewDetail = await reviewing.runtime.traceRecord('s1', reviewRow.approvalId);
  assert.equal(reviewDetail.record.failureStage, 'reviewing');
  assert.equal(reviewing.sent.length, 1);
  // 需求 §6.4.6「状态」行：{stage} could not finish: {reason}. This request has ended.
  assert.match(reviewing.sent[0].text, /Model review could not finish: .*This request has ended\./u);

  // 端口返回 null/undefined（实现缺陷或端口异常）是 invalid-verdict：防御分支同样按时间线补齐阶段，
  // 不能硬编码 reviewing——否则装配期丢结论的通知又会写成模型审查，与记录错位（审查者 C 复核缺口）。
  const nullVerdict = setup(t, {
    review: async (binding, ctx) => {
      ctx.onStage('assembling');
      return undefined;
    },
  });
  assert.equal(await nullVerdict.request('s1', 'c-asm-return-undefined'), 'rejected');
  await nullVerdict.runtime.idle();
  const nullRow = (await nullVerdict.runtime.traceRecords('s1')).records[0];
  assert.equal(nullRow.failureCategory, 'invalid-verdict', '无效结论保留 invalid-verdict 类别');
  const nullDetail = await nullVerdict.runtime.traceRecord('s1', nullRow.approvalId);
  assert.equal(nullDetail.record.stage, 'assembling', '无效结论的 stage 按时间线补齐，不硬编码 reviewing');
  assert.equal(nullDetail.record.failureStage, 'assembling');
  assert.equal(nullVerdict.sent.length, 1);
  // 需求 §6.4.6「状态」行：{stage} could not finish: {reason}. This request has ended.
  assert.match(nullVerdict.sent[0].text, /Preparing material could not finish: .*This request has ended\./u, '无效结论通知说发生于准备材料');
  assert.doesNotMatch(nullVerdict.sent[0].text, /model review/u);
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

test('审查预算 0 转人工后人工无备注拒绝：结算行分列转交前的超时事实，不丢原因，也不把空备注写成模型理由（design §8.4）', async (t) => {
  const { runtime, request } = setup(t, {
    clock: fakeClock(),
    config: { reviewer: { timeoutMs: 0 }, fallback: 'ask', human: { timeoutMs: 60000, timeoutFrom: 'handoff' } },
    review: async () => { throw new Error('reviewer must not start'); },
  });
  const outcomePromise = request('s1', 'c-zero-ask-deny');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '人工卡片');
  const card = runtime.pendingState('s1').entries.find((entry) => entry.callId === 'c-zero-ask-deny');
  await runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected' });
  assert.equal(await outcomePromise, 'rejected');
  await runtime.idle();
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.finalOutcome, 'rejected');
  assert.equal(row.decisionSource, 'human', '最终由人工作答决定');
  assert.equal(row.failureCategory, null, '人工拒绝不是故障');
  assert.equal(row.modelOutcome, null, '没有模型调用，不伪造模型结论');
  const { record } = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(record.decisionReason ?? undefined, undefined, '无备注不填人工备注');
  assert.equal(record.rationale ?? undefined, undefined, '不用转交原因或空备注回填模型理由');
  assert.equal(record.rationaleSource, 'not-provided', '没有模型理由就如实写模型未提供');
  assert.equal(record.limit ?? undefined, undefined, '人工拒绝没有最终故障，不补造定位事实');
  // 转交前的自动阶段事实随结算行保留（design §8.4「转人工前的事实」）：类别、阶段与定位事实都要看得到。
  assert.equal(record.reviewFailure?.failureCategory, 'review-budget');
  assert.equal(record.reviewFailure?.failureStage, 'screened');
  assert.equal(record.reviewFailure?.limit?.field, 'reviewer.timeoutMs');
  assert.equal(record.reviewFailure?.limit?.value, 0);
  assert.equal(record.reviewFailure?.limit?.unit, 'ms');
  assert.equal(record.stage, 'waiting-human');
});

test('审查预算 0 转人工后人工允许（带备注）：最终结果归人工，备注单列，自动阶段超时分列且不标成模型理由', async (t) => {
  const { runtime, request } = setup(t, {
    clock: fakeClock(),
    config: { reviewer: { timeoutMs: 0 }, fallback: 'ask', human: { timeoutMs: 60000, timeoutFrom: 'handoff' } },
    review: async () => { throw new Error('reviewer must not start'); },
  });
  const outcomePromise = request('s1', 'c-zero-ask-allow');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '人工卡片');
  const card = runtime.pendingState('s1').entries.find((entry) => entry.callId === 'c-zero-ask-allow');
  await runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once', note: '这次我自己核对过' });
  assert.equal(await outcomePromise, 'allowed-once');
  await runtime.idle();
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.finalOutcome, 'allowed-once');
  assert.equal(row.decisionSource, 'human');
  assert.equal(row.failureCategory, null);
  const { record } = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(record.decisionReason, '这次我自己核对过', '故障后作答的人工备注单列');
  assert.equal(record.rationale ?? undefined, undefined, '系统超时原因不再写进判断理由');
  assert.equal(record.rationaleSource, 'not-provided', '理由来源与理由一致：模型确实没有提供');
  assert.equal(record.reviewFailure?.failureCategory, 'review-budget', '允许后仍保留自动阶段未完成的事实');
  assert.equal(record.reviewFailure?.limit?.value, 0);
});

test('模型拒绝转人工且人工时限为 0：立即按人工等待超时结算，不沿用模型来源；模型拒绝与理由仍保留，通知说明两处', async (t) => {
  const { runtime, sent, request } = setup(t, {
    clock: fakeClock(),
    config: { fallback: 'ask', language: { agent: 'zh' }, human: { timeoutMs: 0, timeoutFrom: 'handoff' } },
    review: async (binding, ctx) => { ctx.onStage('reviewing'); return { kind: 'model-deny', reason: '拒绝', rationale: '会删除发布目录', rationaleSource: 'model', risk: 'high', riskSource: 'model', denialKind: 'prohibited' }; },
  });
  assert.equal(await request('s1', 'c-deny-zero-human'), 'rejected');
  await runtime.idle();
  assert.equal(runtime.pendingState('s1').entries.length, 0, '人工时限 0 不显示卡片');
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.finalOutcome, 'rejected');
  assert.equal(row.decisionSource, 'timeout', '人工到点按超时结算，不写成审查模型');
  assert.equal(row.failureCategory, 'human-timeout');
  assert.equal(row.modelOutcome, 'deny', '模型拒绝后人工到点仍保留模型拒绝');
  const { record } = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(record.failureStage, 'waiting-human');
  assert.equal(record.stage, 'waiting-human');
  assert.equal(record.limit?.field, 'human.timeoutMs', '定位事实指向人工时限');
  assert.equal(record.limit?.value, 0);
  assert.equal(record.rationale, '会删除发布目录', '模型理由不因人工到期改写');
  assert.equal(record.rationaleSource, 'model');
  assert.equal(record.reviewFailure ?? undefined, undefined, '转交原因是模型拒绝时不伪造自动阶段故障');
  assert.equal(record.decisionReason ?? undefined, undefined);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes('会删除发布目录'), '结算通知仍说明原模型拒绝及理由（design §7.7）');
  assert.match(sent[0].text, /等待人工作答超时，本次申请已结束。/u, '另按人工阶段的真实结果附结束句');
  assert.doesNotMatch(sent[0].text, /人工审批不可用/u, '到点不写成通道不可用');
});

test('转人工后人工等待按实际转交时刻起算：humanWaitMs 与人工截止都不含自动审查耗时（design §7.5）', async (t) => {
  const clock = fakeClock();
  const blocked = blockingReview();
  const { runtime, request } = setup(t, {
    clock,
    config: { fallback: 'ask', reviewer: { timeoutMs: 5000 }, human: { timeoutMs: 5000, timeoutFrom: 'handoff' } },
    review: blocked.review,
  });
  const outcomePromise = request('s1', 'c-handoff-clock');
  await waitFor(() => blocked.started.count === 1, '审查开始');
  clock.advance(1000);
  blocked.reject(new Error('provider dropped'));
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '转人工卡片');
  const waiting = runtime.pendingState('s1').entries.find((entry) => entry.state === 'waiting-human');
  // 截止从实际转交时刻起算：转交后立刻读到的剩余接近完整人工时限，而不是扣掉已用的审查时间。
  assert.ok(waiting.remainingMs > 4000 && waiting.remainingMs <= 5000, `人工剩余自转交起算：${waiting.remainingMs}`);
  clock.advance(300);
  await runtime.answerPending({ sessionId: 's1', approvalId: waiting.approvalId, outcome: 'rejected', note: '人工核对后拒绝' });
  assert.equal(await outcomePromise, 'rejected');
  await runtime.idle();
  const { record } = await runtime.traceRecord('s1', (await runtime.traceRecords('s1')).records[0].approvalId);
  assert.ok(record.humanWaitMs >= 300 && record.humanWaitMs < 1000, `人工等待只计转交后的实际等待：${record.humanWaitMs}`);
  assert.ok(record.reviewMs >= 1000, `审查耗时单列：${record.reviewMs}`);
  assert.equal(record.decisionSource, 'human');
  assert.equal(record.decisionReason, '人工核对后拒绝');
  assert.equal(record.reviewFailure?.failureCategory, 'review-failed');
  assert.equal(record.reviewFailure?.failureStage, 'reviewing');
  assert.equal(record.rationale ?? undefined, undefined, '自动阶段的故障句不冒充模型理由');
});

test('审计 includePrompt/includeRaw 关闭：真实运行时的提示与原始回复不写审计行', async (t) => {
  const { runtime, request, auditLines } = setup(t, {
    config: { audit: { enabled: true, includePrompt: false, includeRaw: false } },
    review: async () => ({ kind: 'model-allow', prompt: 'OFF-PROMPT-CONTENT', output: 'OFF-RAW-CONTENT', attempts: 1 }),
  });
  assert.equal(await request('s1', 'c-audit-off'), 'allowed-once');
  await runtime.stop();
  assert.equal(auditLines.some((line) => line.includes('OFF-PROMPT-CONTENT')), false, '关闭 includePrompt 时不写提示正文');
  assert.equal(auditLines.some((line) => line.includes('OFF-RAW-CONTENT')), false, '关闭 includeRaw 时不写原始回复');
});

test('审计 includePrompt/includeRaw：运行时有真实写入点，开关开启时写入', async (t) => {
  const { runtime, request, auditLines } = setup(t, {
    config: { audit: { includePrompt: true, includeRaw: true } },
    review: async () => ({ kind: 'model-allow', prompt: 'PROMPT-CONTENT', output: 'RAW-CONTENT', attempts: 1 }),
  });
  assert.equal(await request('s1', 'c-audit-capture'), 'allowed-once');
  await runtime.stop();
  assert.ok(auditLines.some((line) => /phase=prompt/u.test(line) && line.includes('PROMPT-CONTENT')), '提示文本有审计写入点');
  assert.ok(auditLines.some((line) => /phase=raw/u.test(line) && line.includes('RAW-CONTENT')), '原始回复有审计写入点');
});

for (const budget of [0, 1000, 5000]) {
  test(`自动审查时限 ${budget} ms：转交时固定故障事实，人工等待到点只报告一次`, async (t) => {
    const blocked = blockingReview();
    const { runtime, request, clock, sent } = setup(t, {
      config: { fallback: 'ask', reviewer: { timeoutMs: budget }, human: { timeoutMs: 9000, timeoutFrom: 'handoff' } },
      review: budget === 5000 ? async (_, ctx) => {
        ctx.onStage('reviewing');
        return { kind: 'failure', failureCode: 'model-call-failed', failureCategory: 'review-failed', stage: 'reviewing' };
      } : blocked.review,
    });
    const outcome = request('s1', 'handoff');
    if (budget === 1000) {
      await waitFor(() => blocked.started.count === 1, '模型审查开始');
      clock.advance(1000);
    }
    await waitFor(() => runtime.pendingState('s1').entries.some(e => e.state === 'waiting-human'), '转人工');
    const card = runtime.pendingState('s1').entries[0];
    clock.advance(9000);
    assert.equal(await outcome, 'rejected');
    await runtime.idle();
    const { record } = await runtime.traceRecord('s1', card.approvalId);
    assert.equal(record.failureCategory, 'human-timeout');
    assert.equal(record.limit.usage, 9000);
    if (budget !== 5000) assert.equal(record.reviewFailure.limit.usage, budget);
    const text = sent.at(-1).text;
    assert.match(text, budget === 5000 ? /model call failed/i : budget ? /Automatic review timed out/ : /total review time expired/i);
    assert.equal(text.match(/Waiting for a manual answer timed out/g)?.length, 1);
    assert.equal(text.match(/This request has ended/g)?.length, 1);
  });
}

for (const budget of [0, 5000]) {
  test(`自动审查时限 ${budget} ms：转人工后按插件入口顺序停用`, async (t) => {
    const { runtime, lifecycle, sent, request } = setup(t, {
      config: { fallback: 'ask', reviewer: { timeoutMs: budget }, human: { timeoutMs: 9000, timeoutFrom: 'handoff' } },
      review: async () => ({ kind: 'model-deny', rationale: 'not approved' }),
    });
    const outcome = request('s1', 'stop-human');
    await waitFor(() => runtime.pendingState('s1').entries.some(e => e.state === 'waiting-human'), '转人工');
    const card = runtime.pendingState('s1').entries[0];
    runtime.reserveInFlightRouteSlotsSync();
    await lifecycle.stop('plugin disposed');
    assert.equal(await outcome, 'rejected');
    await runtime.idle();
    const { record } = await runtime.traceRecord('s1', card.approvalId);
    assert.equal(record.failureCategory, 'plugin-stopped');
    assert.equal(record.failureStage, 'waiting-human');
    assert.equal(record.decisionSource, 'failure');
    if (budget) assert.equal(record.modelOutcome, 'deny');
    else assert.equal(record.reviewFailure.failureCategory, 'review-budget');
    assert.match(sent.at(-1).text, /The plugin stopped/);
  });
}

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
  // 需求 §6.4.6「状态」行：The plugin stopped; no approval was obtained.
  assert.match(sent[0].text, /The plugin stopped; no approval was obtained\./u);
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
  // 排队上限先到：第二个请求的通知说发生于排队，不说模型审查。
  const queued = sent.filter((item) => item.agent?.session?.id === 's2');
  assert.equal(queued.length, 1, '排队超时通知恰好一条');
  // 需求 §6.4.6「状态」行：{stage} timed out. This request has ended.
  assert.match(queued[0].text, /Queued timed out\. This request has ended\./u);
  assert.doesNotMatch(queued[0].text, /during model review/u);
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
  // ISS-513：端口自产原因按请求进入时的 language.agent 取两语键，英文记录的理由是纯英文（需求 §6.4.4「确有排队计入总时限」）。
  assert.match(detail.record.rationale, /^Automatic review timed out \(Material assembly timed out \(it actually ran out while queued\): the review budget was spent during the queue wait\); rejected\.$/u, '结论说装配环节超时且实际发生在排队');
  assert.doesNotMatch(detail.record.rationale, /[\u3400-\u9fff]/u, '英文记录不含中文原因串');
  // 预算在排队期间耗尽：通知说发生于材料装配并附“排队期间耗尽”注记，不说模型审查。
  const queuedNotice = sent.filter((item) => item.agent?.session?.id === 's2');
  assert.equal(queuedNotice.length, 1, '排队耗尽预算的通知恰好一条');
  // 需求 §6.4.4「确有排队计入总时限」行：The review time limit expired while the request was queued.
  assert.match(queuedNotice[0].text, /The review time limit expired while the request was queued\./u);
  assert.doesNotMatch(queuedNotice[0].text, /during model review/u);
  // 第一个请求同样受总时限；本用例只核对排队请求的结算口径。
  await firstOutcome;
});

test('ISS-586：入队前审查预算已耗尽——按装配前预算耗尽结算、不提排队；排队中耗尽仍说明实际发生在排队（审查者 C 场景）', async (t) => {
  // C 的场景：排队计入审查预算，预算在进入调度器前已耗尽（这里让路由解析期间时钟越过预算），没有执行位，排队上限为 0。
  // 旧实现把立即失败也当成“已入队”，结论与通知都说预算实际发生在排队，但它严格早于入队时刻就已耗尽。
  const beforeClock = fakeClock();
  const before = setup(t, {
    clock: beforeClock,
    config: { reviewer: { timeoutMs: 10 }, concurrency: { max: 0, queueTimeoutMs: 0, queueCountsTowardReview: true } },
    resolveRoute: async () => { beforeClock.advance(50); return { provider: 'p', model: 'm' }; },
    review: async () => { throw new Error('reviewer must not start'); },
  });
  assert.equal(await before.request('s1', 'c-budget-before-queue'), 'rejected');
  await before.runtime.idle();
  const row = (await before.runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'timeout');
  assert.equal(row.failureCategory, 'assemble-timeout', '预算先到按装配环节超时归类');
  const detail = await before.runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.stage, 'assembling', '与取得执行位后发现预算已耗尽同一阶段');
  // ISS-513：需求 §6.4.7「排队前已到点」行同语的端口原因。
  assert.match(detail.record.rationale, /^Automatic review timed out \(The review budget was spent before material assembly\); rejected\.$/u, '结论说装配前已耗尽');
  assert.doesNotMatch(detail.record.rationale, /[\u3400-\u9fff]/u, '英文记录不含中文原因串');
  assert.doesNotMatch(detail.record.rationale, /while queued/u, '不说预算实际发生在排队');
  assert.ok(!detail.record.stages.some((entry) => entry.stage === 'queued'), '请求没有进过队列，阶段明细不含 queued');
  assert.equal(before.sent.length, 1);
  // 通知的阶段措辞取自 gate 拒绝出口条目的 stage，该 stage 取审查端口结论自带的 stage：入队前耗尽说发生于材料装配，
  // 不写成模型审查；“发生在排队”注记由 occurredWhileQueued 驱动，入队前到期不得出现。
  // 需求 §6.4.7「排队前已到点」行：The total review time expired before material preparation.
  assert.match(before.sent[0].text, /The total review time expired before material preparation\./u, '通知说发生于材料装配之前');
  assert.doesNotMatch(before.sent[0].text, /during model review/u, '装配前耗尽不写成模型审查超时');
  assert.doesNotMatch(before.sent[0].text, /while queued|queueing|排队/u, '通知不说预算在排队期间耗尽');
  assert.equal(before.runtime.pendingState('s1').entries.length, 0, '没有进过队列，也没有留下排队卡片');
  // 对照：预算在排队中耗尽——结论与通知都说明实际发生在排队。
  const first = blockingReview();
  const duringClock = fakeClock();
  const during = setup(t, {
    clock: duringClock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    config: { reviewer: { timeoutMs: 100 }, concurrency: { max: 1, queueTimeoutMs: 1000, queueCountsTowardReview: true } },
    review: first.review,
  });
  const firstOutcome = during.request('s1', 'c-hold');
  await waitFor(() => first.started.count === 1, '第一个审查占住执行位');
  const secondOutcome = during.request('s2', 'c-budget-during-queue');
  await waitFor(() => during.runtime.pendingState('s2').entries.some((entry) => entry.stage === 'queued'), '第二个请求进入排队');
  duringClock.advance(100);
  assert.equal(await secondOutcome, 'rejected');
  await during.runtime.idle();
  const duringRow = (await during.runtime.traceRecords('s2')).records[0];
  const duringDetail = await during.runtime.traceRecord('s2', duringRow.approvalId);
  // ISS-513：需求 §6.4.4「确有排队计入总时限」行同语的端口原因。
  assert.match(duringDetail.record.rationale, /^Automatic review timed out \(Material assembly timed out \(it actually ran out while queued\): the review budget was spent during the queue wait\); rejected\.$/u);
  assert.doesNotMatch(duringDetail.record.rationale, /[\u3400-\u9fff]/u, '英文记录不含中文原因串');
  assert.ok(duringDetail.record.stages.some((entry) => entry.stage === 'queued'), '排队中到期有 queued 段');
  const notice = during.sent.filter((item) => item.agent?.session?.id === 's2');
  assert.equal(notice.length, 1);
  // 预算在排队中耗尽按装配环节超时结算：通知说发生于材料装配并附“排队期间耗尽”注记，不写成模型审查。
  // 需求 §6.4.4「确有排队计入总时限」行：The review time limit expired while the request was queued.
  assert.match(notice[0].text, /The review time limit expired while the request was queued\./u, '通知说明预算在排队期间耗尽');
  assert.doesNotMatch(notice[0].text, /during model review/u);
  await firstOutcome;
});

test('队列已满：queueMax>0 且名额被占满的请求按排队阶段结算（stage queued、failureCategory queue-full），通知说发生于排队，结算后不留排队卡片', async (t) => {
  // 调度器对没有队列名额的请求也调用 onQueueing（进入排队阶段在容量检查之前）：运行时据此按 queued 呈现，
  // 记录以 failureCategory 区分“队列已满”与排队超时；请求不占队列名额、不进入审查，随即结束。
  const first = blockingReview();
  const { runtime, sent, request } = setup(t, {
    clock: fakeClock(),
    sessions: ['s1', 's2', 's3'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve'], ['s3', 'auto-approve']]),
    config: { concurrency: { max: 1, queueMax: 1, queueTimeoutMs: 10000 } },
    review: first.review,
  });
  const firstOutcome = request('s1', 'c-queue-hold');
  await waitFor(() => first.started.count === 1, '第一个审查占住执行位');
  const secondOutcome = request('s2', 'c-queue-wait');
  await waitFor(() => runtime.pendingState('s2').entries.some((entry) => entry.stage === 'queued'), '第二个请求占住唯一的队列名额');
  assert.equal(await request('s3', 'c-queue-full'), 'rejected');
  await runtime.idle();
  const row = (await runtime.traceRecords('s3')).records[0];
  assert.equal(row.decisionSource, 'timeout');
  assert.equal(row.failureCategory, 'queue-full', '队列存在且名额占满按队列已满归类，不记排队超时');
  const detail = await runtime.traceRecord('s3', row.approvalId);
  assert.equal(detail.record.stage, 'queued', '队列已满按排队阶段呈现');
  // ISS-513：需求 §6.4.4「队列已满」行同语的端口原因。
  assert.match(detail.record.rationale, /^Automatic review timed out \(The queue is full \(queueMax=1\); the request did not reach review\); rejected\.$/u);
  assert.doesNotMatch(detail.record.rationale, /[\u3400-\u9fff]/u, '英文记录不含中文原因串');
  const full = sent.filter((item) => item.agent?.session?.id === 's3');
  assert.equal(full.length, 1, '队列已满的通知恰好一条');
  // 需求 §6.4.4「队列已满」行：The queue is full. This request did not reach model review.
  assert.match(full[0].text, /The queue is full\. This request did not reach model review\./u, '通知说队列已满');
  assert.doesNotMatch(full[0].text, /during model review/u);
  assert.equal(runtime.pendingState('s3').entries.length, 0, '结算后不留排队卡片');
  first.resolve({ kind: 'model-allow', modelOutcome: 'allow' });
  assert.equal(await firstOutcome, 'allowed-once');
  await secondOutcome;
  await runtime.idle();
});

test('queueMax=0 不建立等待队列：无槽位时立即排队超时（failureCategory queue-timeout），不记“队列已满”，通知说发生于排队', async (t) => {
  // design §9.2：queueMax=0 不建立等待队列，无槽位时立即排队超时——与 queueTimeoutMs=0 同属排队超时，
  // 不是“队列已满”；请求仍按排队阶段呈现，不进入审查。
  const { runtime, sent, request } = setup(t, {
    config: { concurrency: { max: 0, queueMax: 0 } },
    review: async () => { throw new Error('reviewer must not start'); },
  });
  assert.equal(await request('s1', 'c-no-queue'), 'rejected');
  await runtime.idle();
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'timeout');
  assert.equal(row.failureCategory, 'queue-timeout', '不建立等待队列按排队超时归类，不记队列已满');
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.stage, 'queued', '立即排队超时仍按排队阶段呈现');
  // ISS-513：queueMax=0 的立即排队超时按请求语言取词（需求 §6.4.7 排队超时句的同语端口原因）。
  assert.match(detail.record.rationale, /^Automatic review timed out \(Queue wait timed out \(no waiting queue, queueMax=0\); the request did not reach review\); rejected\.$/u);
  assert.doesNotMatch(detail.record.rationale, /[\u3400-\u9fff]/u, '英文记录不含中文原因串');
  assert.doesNotMatch(detail.record.rationale, /queue (is|was) full/iu, '不写成队列已满');
  assert.equal(sent.length, 1);
  // 需求 §6.4.4「用户关闭排队」行：The request could not start immediately and queueing is disabled.
  assert.match(sent[0].text, /The request could not start immediately and queueing is disabled\./u, '通知说不允许排队');
  assert.doesNotMatch(sent[0].text, /during model review/u);
  assert.equal(runtime.pendingState('s1').entries.length, 0, '结算后不留排队卡片');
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

/** 带记录目录、真实时钟的装置（端口内部用真实计时器时使用）。 */
function setupReal(t, options) {
  const env = harness({ records: true, ...options });
  t.after(async () => {
    await env.runtime.stop();
    resetResidualRegistry();
    env.cleanup();
  });
  return env;
}

test('ISS-591 运行时：排队前绑定的路由快照传给审查端口并写入记录，requested 与 actual 同源；审计写实际路由', async (t) => {
  const seen = [];
  const bound = { provider: 'q', model: 'bound/model', effort: 'low', effortRequested: 'high', layer: 'session' };
  const { runtime, request, auditLines } = setup(t, {
    resolveRoute: async () => bound,
    review: async (binding, ctx) => {
      seen.push({ ctxRoute: ctx.route, bindingRoute: binding.route });
      ctx.onStage('reviewing');
      return { kind: 'model-allow', modelOutcome: 'allow', provider: 'q', model: 'bound/model', effort: 'high' };
    },
  });
  assert.equal(await request('s1', 'c-bound'), 'allowed-once');
  await runtime.idle();
  assert.deepEqual(seen, [{ ctxRoute: bound, bindingRoute: bound }], '端口收到进入时绑定的同一路由快照');
  const row = (await runtime.traceRecords('s1')).records[0];
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.requestedProvider, 'q');
  assert.equal(detail.record.requestedModel, 'bound/model', 'model 内斜杠原样记录');
  assert.equal(detail.record.actualProvider, 'q');
  assert.equal(detail.record.actualModel, 'bound/model');
  assert.equal(detail.record.routeLayer, 'session');
  assert.equal(detail.record.effort, 'high', '强度取端口实际发送的值');
  assert.ok(auditLines.some((line) => /route=q\/bound\/model/u.test(line) && /model=bound\/model/u.test(line)), '审计行写实际调用的完整路由');

  // 端口报告的 actual 与进入快照不同（例如进入时解析失败、端口自行解析）：记录如实分列，不把 actual 写成快照。
  const second = setup(t, {
    resolveRoute: async () => ({ fallbackReason: 'model-unresolved' }),
    review: async (binding, ctx) => { ctx.onStage('reviewing'); return { kind: 'model-allow', modelOutcome: 'allow', provider: 'p', model: 'self-resolved', route: { layer: 'global' } }; },
  });
  assert.equal(await second.request('s1', 'c-self'), 'allowed-once');
  await second.runtime.idle();
  const selfRow = (await second.runtime.traceRecords('s1')).records[0];
  const selfDetail = await second.runtime.traceRecord('s1', selfRow.approvalId);
  assert.equal(selfDetail.record.requestedProvider ?? null, null, '进入时未解析出路由：requested 为空，不补造');
  assert.equal(selfDetail.record.requestedModel ?? null, null);
  assert.equal(selfDetail.record.fallbackReason, 'model-unresolved');
  assert.equal(selfDetail.record.actualProvider, 'p');
  assert.equal(selfDetail.record.actualModel, 'self-resolved');
  assert.equal(selfDetail.record.routeLayer, 'global');
  assert.equal(selfRow.actualModel, 'self-resolved');
});

test('ISS-599 运行时：端口报告流退出未确认时立即登记残留并归还执行位；停止时如实交出残留报告', async (t) => {
  async function* stuckStream() {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    await new Promise(() => {});
  }
  const calls = [];
  const stream = { closed: false };
  const llm = {
    listProviders: () => [{ id: 'p' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 100000 }, defaultMaxTokens: 2048, reasoning: { efforts: [{ id: 'low' }] } }),
    stream: (options) => { calls.push(`${options.provider}/${options.model}`); return stuckStream(); },
  };
  attachHostPrepareCall(llm);
  const actual = createReviewer({
    llm,
    services: { sessionQuery: { observeSession: async (id) => ({ header: { id }, events: [], cursor: -1 }) }, sessionController: { page: async () => ({ records: [], hasMore: false }) } },
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd' }) },
    log: { warn: () => {} },
    streamExitWaitMs: 80,
  });
  const { runtime, request, auditLines } = setupReal(t, {
    config: { reviewer: { model: 'p/reviewer', timeoutMs: 150 }, concurrency: { max: 1, queueTimeoutMs: 10000 } },
    review: actual.review,
  });
  const startedAt = Date.now();
  assert.equal(await withBoundedWait(() => request('s1', 'c-exit')), 'rejected', '超时按默认 fallback=reject 结束');
  const elapsed = Date.now() - startedAt;
  // 装配本身也计入审查预算；30ms 的预算会被装配耗掉而根本到不了流中止，退出确认的路径就测不到（实测随机失败）。
  // 这里留出装配余量：到点后仍应等满退出窗口，未确认才登记。
  assert.ok(elapsed >= 200, `到点后又等到退出上限（实际 ${elapsed}ms），不是中止即归还执行位`);
  await runtime.idle();
  await waitFor(() => runtime.deliveryState().events.length === 0, '初始更新交付到终态');
  assert.deepEqual(calls, ['p/reviewer'], '本请求没有再启动新的模型调用');
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'timeout');
  assert.equal(row.failureCategory, 'review-timeout');
  const detail = await runtime.traceRecord('s1', row.approvalId);
  // ISS-513：到点改写的原因与端口的残留说明同为英文（需求 §6.4.6「插件自己的原因按以下原文呈现」）。
  assert.match(String(detail.record.rationale), /^Automatic review timed out \(Model review timed out: the total review time ran out; waited \d+ms after abort without confirming the model stream exited; the provider side may still be finishing this call\); rejected\.$/u, `运行时改写超时原因时保留端口的残留说明：${JSON.stringify(detail.record.rationale)}`);
  assert.doesNotMatch(String(detail.record.rationale), /[\u3400-\u9fff]/u, '英文记录不含中文原因串');
  assert.ok(auditLines.some((line) => /without confirming the model stream exited/u.test(line)), '审计行保留残留说明');
  // 未确认退出：记录标 streamExit=unconfirmed + 等待时长；按 design 第七版，模型流残留不占位，位随登记归还。
  assert.equal(detail.record.streamExit.status, 'unconfirmed', JSON.stringify(detail.record.streamExit));
  assert.ok(detail.record.streamExit.waitedMs >= 70, `记录等待时长 ${detail.record.streamExit.waitedMs}`);
  assert.equal(runtime.stats().scheduler.running, 0, '模型流未确认退出登记残留后位已归还');
  assert.equal(runtime.residualStreams().length, 1, '残留登记在案');
  assert.equal(runtime.residualStreams()[0].slotReleased, true, '登记结束归还执行位后内存读数反映当前值');
  assert.equal(stream.closed, false);
  // 插件停止：有界等待仍无结局，随残留报告交出；不把未确认退出写成已清理（stopUnconfirmed 只是快照字段）。
  const stopped = await withBoundedWait(() => runtime.stop(), 5000);
  assert.equal(runtime.stats().scheduler.running, 0, '停止后不再占位');
  assert.equal(stopped.residuals.length, 1);
  assert.equal(stopped.residuals[0].approvalId, row.approvalId);
  assert.equal(stopped.residuals[0].status, 'unconfirmed');
  // `stop-unconfirmed` 不是退出路径（design §7.4）：`exitPath` 是登记路径 `window-elapsed`，停用时仍无结局由 `stopUnconfirmed`
  // 标记，等待结局另记 `waitResult: 'pending'`。
  assert.equal(stopped.residuals[0].exitPath, 'window-elapsed');
  assert.equal(stopped.residuals[0].stopUnconfirmed, true);
  assert.equal(stopped.residuals[0].waitResult, 'pending');
  assert.equal(stopped.residuals[0].slotReleased, true, '停用报告给出执行位实际归还的当前值');
  assert.ok(stopped.residuals[0].waitedMs >= 70);
});

test('第七版：流永不退出时残留不占执行位，同会话后续申请照常进入审查（不再排队等残留退出）', async (t) => {
  // 模型流未确认退出按有限例外登记残留并归还执行位；单条残留不触发熔断，后续申请正常启动。
  async function* stuckStream() {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    await new Promise(() => {});
  }
  const calls = [];
  const llm = {
    listProviders: () => [{ id: 'p' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 100000 }, defaultMaxTokens: 2048, reasoning: { efforts: [{ id: 'low' }] } }),
    stream: (options) => { calls.push(`${options.provider}/${options.model}`); return stuckStream(); },
  };
  attachHostPrepareCall(llm);
  const actual = createReviewer({
    llm,
    services: { sessionQuery: { observeSession: async (id) => ({ header: { id }, events: [], cursor: -1 }) }, sessionController: { page: async () => ({ records: [], hasMore: false }) } },
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd' }) },
    log: { warn: () => {} },
    streamExitWaitMs: 80,
  });
  const { runtime, request } = setupReal(t, {
    config: { reviewer: { model: 'p/reviewer', timeoutMs: 30 }, concurrency: { max: 1, queueTimeoutMs: 80 } },
    review: actual.review,
  });
  assert.equal(await withBoundedWait(() => request('s1', 'c-stuck')), 'rejected', '首请求超时后按默认 fallback=reject 结束');
  await runtime.idle();
  assert.equal(runtime.stats().scheduler.running, 0, '流未退出，但残留按有限例外已归还执行位');
  assert.equal(runtime.residualStreams().length, 1, '首请求登记为残留流');
  assert.equal(runtime.pendingState('s1').entries.length, 0, '首请求结算后卡片不再可答');
  const secondStart = Date.now();
  assert.equal(await withBoundedWait(() => request('s1', 'c-next-after-stuck')), 'rejected', '同会话第二请求照常进入审查并按默认策略拒绝');
  const secondMs = Date.now() - secondStart;
  assert.ok(secondMs >= 70 && secondMs < 1500, `第二请求按自身预算到点结束（实际 ${secondMs}ms）`);
  assert.deepEqual(calls, ['p/reviewer', 'p/reviewer'], '期间启动了第二个模型调用（同一路由计数 2 才熔断）');
  assert.equal(runtime.stats().scheduler.running, 0, '残留流不占执行位');
  assert.equal(runtime.residualStreams().length, 2, '两条残留都在案');
  await withBoundedWait(() => runtime.stop(), 5000);
});

/** 真实审查器的未确认流场景共用替身：卡住的模型流、`p/reviewer` 路由与 20ms 退出窗口。 */
function stuckReviewer(streamOf) {
  const calls = [];
  const llm = {
    listProviders: () => [{ id: 'p' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 100000 }, defaultMaxTokens: 2048, reasoning: { efforts: [{ id: 'low' }] } }),
    stream: (options) => { calls.push(`${options.provider}/${options.model}`); return streamOf(options); },
  };
  attachHostPrepareCall(llm);
  const actual = createReviewer({
    llm,
    services: { sessionQuery: { observeSession: async (id) => ({ header: { id }, events: [], cursor: -1 }) }, sessionController: { page: async () => ({ records: [], hasMore: false }) } },
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd' }) },
    log: { warn: () => {} },
    streamExitWaitMs: 20,
  });
  return { review: actual.review, calls };
}

test('转人工等待期间仅剩模型流未确认退出：端口等过退出窗口即登记残留并归还执行位，同会话下一笔不等人工作答；更新行仍排在结算行之后（design §7.4、§8.4）', async (t) => {
  async function* stuckStream() {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    await new Promise(() => {});
  }
  const { review, calls } = stuckReviewer(() => stuckStream());
  const { runtime, request, recordsDir } = setupReal(t, {
    config: { reviewer: { model: 'p/reviewer', timeoutMs: 150 }, fallback: 'ask', human: { timeoutMs: 5000, timeoutFrom: 'handoff' }, concurrency: { max: 1, perSession: 1, queueTimeoutMs: 120 } },
    review,
  });
  const first = request('s1', 'c-stuck-ask');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '首笔转人工');
  // 人工尚未作答：审查任务已返回、端口已等过退出窗口——残留此刻登记（计数加一），执行位随登记归还。
  await waitFor(() => runtime.streamConcurrency().unconfirmedStreams === 1, '退出窗口后即登记残留，不等人工作答');
  assert.equal(runtime.stats().scheduler.running, 0, '仅剩模型流不占执行位');
  assert.equal(runtime.residualStreams().length, 1, '残留登记在案');
  // 同会话第二笔：没有为一条插件已无工作可推进的流排队到超时，直接进入审查并同样转人工。
  const second = request('s1', 'c-next-during-handoff');
  await waitFor(() => runtime.pendingState('s1').entries.filter((entry) => entry.state === 'waiting-human').length === 2, '第二笔进入审查并转人工（没有排队超时）');
  assert.equal(calls.length, 2, '第二笔启动了新的模型调用');
  // 两卡作答后：唯一结算不受提前登记影响；记录顺序为审查行、结算行与带 streamExit 的初始更新行。
  // 归还执行位不改写早先记录，不追加第三条更新行。
  for (const entry of runtime.pendingState('s1').entries) {
    await runtime.answerPending({ sessionId: 's1', approvalId: entry.approvalId, outcome: 'rejected' });
  }
  assert.equal(await first, 'rejected');
  assert.equal(await second, 'rejected');
  await runtime.idle();
  await waitFor(() => runtime.deliveryState().events.length === 0, '初始更新与审计交付到终态');
  assert.equal(runtime.streamConcurrency().unconfirmedStreams, 2, '两条残留都计数');
  assert.equal(runtime.stats().scheduler.running, 0);
  const rows = readFileSync(join(recordsDir, 's1.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const firstRows = rows.filter((row) => row.callId === 'c-stuck-ask');
  assert.deepEqual(firstRows.map((row) => `${row.kind}${row.streamExit !== undefined ? '(update)' : ''}`), ['review', 'settle', 'settle(update)'], `记录顺序：${JSON.stringify(firstRows.map((row) => row.kind))}`);
  const settleRow = firstRows[1];
  const initialUpdate = firstRows[2];
  assert.equal(settleRow.finalOutcome, 'rejected');
  assert.equal(settleRow.decisionSource, 'human');
  assert.equal(settleRow.streamExit ?? undefined, undefined, '结算行本身不带退出状态');
  assert.equal(initialUpdate.streamExit.status, 'unconfirmed');
  assert.equal(initialUpdate.streamExit.slotReleased, false, '登记时审查任务尚未返回，初始更新行如实记录占用');
  assert.equal(typeof initialUpdate.residualId, 'string');
  // 更新行复制的是真实结算行（提前登记时结算行尚不存在，模板在结算行落盘后才取），不是缺字段的早期模板。
  assert.equal(initialUpdate.finalOutcome, 'rejected');
  assert.equal(initialUpdate.decisionSource, 'human');
  assert.equal(initialUpdate.failureCategory ?? undefined, undefined);
  const residual = runtime.residualStreams().find((entry) => entry.kind === 'stream' && entry.residualId === initialUpdate.residualId);
  assert.ok(residual, '残留仍在登记表内');
  assert.equal(residual.slotReleased, true, '执行位实际归还后内存读数反映当前值');
  const detail = await runtime.traceRecord('s1', settleRow.approvalId);
  assert.equal(detail.record.streamExit.status, 'unconfirmed', '回读以最新更新行为准');
  assert.equal(detail.record.streamExit.slotReleased, false, '记录保留登记时的观察，不因归还改写');
  assert.equal(detail.record.finalOutcome, 'rejected');
  assert.equal(detail.record.decisionSource, 'human');
  assert.equal((await runtime.traceRecords('s1')).records.length, 2, '更新行不新增审批条目');
  const stopped = await withBoundedWait(() => runtime.stop(), 5000);
  const stoppedResidual = stopped.residuals.find((entry) => entry.residualId === initialUpdate.residualId);
  assert.equal(stoppedResidual.slotReleased, true, '停用报告给出同一当前值');
});

test('转人工等待期间模型流迟到确认退出：残留计数在作答前减一，exited-late 更新行仍排在结算行之后并带结算字段（design §7.4、§8.4）', async (t) => {
  const exitState = { closed: false };
  // 先核实等待人工期间的占用，再让流退出，避免依赖两个定时器之间的短暂间隔。
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  async function* lateExitStream() {
    try {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      await release.promise;
      yield { type: 'text-delta', index: 0, text: '{"outcome":"allow"}' };
    } finally {
      exitState.closed = true;
    }
  }
  const { review } = stuckReviewer(() => lateExitStream());
  const { runtime, request, recordsDir } = setupReal(t, {
    config: { reviewer: { model: 'p/reviewer', timeoutMs: 150 }, fallback: 'ask', human: { timeoutMs: 5000, timeoutFrom: 'handoff' }, concurrency: { max: 1, perSession: 1, queueTimeoutMs: 120 } },
    review,
  });
  const pending = request('s1', 'c-late-ask');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '转人工');
  await waitFor(() => runtime.streamConcurrency().unconfirmedStreams === 1, '提前登记');
  assert.equal(runtime.stats().scheduler.running, 0);
  // 人工仍未作答时流实际退出：观察器已挂上，迟到退出发生在结算之前。
  assert.equal(exitState.closed, false);
  release.resolve();
  await waitFor(() => exitState.closed === true, '残留流实际退出');
  await waitFor(() => runtime.streamConcurrency().unconfirmedStreams === 0, '作答前迟到退出即减一');
  assert.equal(runtime.pendingState('s1').entries.length, 1, '此时人工卡片仍在等待');
  const card = runtime.pendingState('s1').entries[0];
  await runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected', note: '人工核对后拒绝' });
  assert.equal(await pending, 'rejected');
  await runtime.idle();
  // 退出行在结算行之后才认领（排在 unconfirmed 更新行之后）：等登记表交付到终态再读磁盘。
  await waitFor(() => runtime.deliveryState().events.length === 0, '更新行交付到终态');
  const rows = readFileSync(join(recordsDir, 's1.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(rows.map((row) => `${row.kind}${row.streamExit !== undefined ? '(update)' : ''}`), ['review', 'settle', 'settle(update)', 'settle(update)'], `unconfirmed 与 exited-late 更新行都在结算行之后，归还执行位不补行：${JSON.stringify(rows.map((row) => ({ kind: row.kind, residualId: row.residualId, streamExit: row.streamExit })))}`);
  assert.equal(rows[2].streamExit.status, 'unconfirmed');
  assert.equal(rows[2].streamExit.slotReleased, false, '初始更新行保留登记时的占用');
  assert.equal(rows[3].streamExit.status, 'exited-late');
  assert.equal(rows[3].streamExit.slotReleased, true, '归还先于迟到退出，退出行按事件时状态记 true');
  assert.equal(typeof rows[2].residualId, 'string');
  assert.equal(rows[2].residualId, rows[3].residualId, '初始与 exited-late 行共用 residualId');
  assert.equal(rows[3].finalOutcome, 'rejected');
  assert.equal(rows[3].decisionSource, 'human');
  assert.equal(rows[3].decisionReason, '人工核对后拒绝', '更新行复制了结算行的人工备注');
  const detail = await runtime.traceRecord('s1', rows[1].approvalId);
  assert.equal(detail.record.streamExit.status, 'exited-late');
  assert.equal(detail.record.streamExit.slotReleased, true);
  assert.equal(detail.record.decisionReason, '人工核对后拒绝');
  assert.equal(runtime.stats().scheduler.running, 0);
});

test('转人工等待期间模型流未确认且有调查子进程仍在运行：流残留照常提前登记，执行位保留给实际运行的调查工作到复核窗口结束（design §7.4）', async (t) => {
  let resolveToolWait;
  const toolWait = new Promise((resolve) => { resolveToolWait = resolve; });
  const { runtime, request, auditLines } = setup(t, {
    clock: fakeClock(),
    config: { fallback: 'ask', human: { timeoutMs: 60000, timeoutFrom: 'handoff' } },
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      // 残留登记对应已确认发起的模型调用（流段约定：端口经 onModelCall 上报调用键）；本用例的流未确认退出，
      // 必须先有调用登记，提前登记才有可观察的调用键。
      ctx.onModelCall({ callKey: 'mixed-ask:1', callSeq: 1 });
      return {
        kind: 'failure', reason: 'cancelled', failureCode: 'cancelled', stage: 'reviewing', provider: 'p', model: 'm',
        streamExit: { status: 'unconfirmed', waitedMs: 20 }, streamExitWait: new Promise(() => {}),
        localResidualWaits: [{ tool: 'process_list', reason: 'timeout', method: 'taskkill-tree', direct: 'unconfirmed', descendants: 'unconfirmed', waitedMs: 20, pids: [999999], wait: toolWait }],
      };
    },
  });
  const outcome = request('s1', 'c-mixed-ask');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '转人工');
  await waitFor(() => runtime.streamConcurrency().unconfirmedStreams === 1, '流残留提前登记、计数加一');
  assert.equal(runtime.stats().scheduler.running, 1, '调查子进程仍在运行：位对应实际运行的工作，不随流残留提前归还');
  const card = runtime.pendingState('s1').entries[0];
  await runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected' });
  assert.equal(await outcome, 'rejected');
  // 结算后进入调查残留的复核窗口：位继续占用，直到窗口内确认退出。
  await waitFor(() => runtime.investigationResiduals().length === 1, '调查残留登记');
  await waitFor(() => runtime.deliveryState().events.length === 0, '调查仍占位时初始更新行与审计已交付');
  const row = (await runtime.traceRecords('s1')).records[0];
  const held = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(held.record.streamExit.slotReleased, false, '调查仍占位时释放事实未被改写');
  assert.ok(auditLines.some((line) => line.includes('action=stream-exit-unconfirmed') && line.includes('slotReleased: false')));
  assert.equal(runtime.stats().scheduler.running, 1, '复核窗口内继续占位');
  resolveToolWait({ status: 'exited-late', waitedMs: 30 });
  await waitFor(() => runtime.investigationResiduals().length === 0, '调查残留确认退出');
  assert.equal(runtime.stats().scheduler.running, 0, '调查工作退出后归还执行位');
  assert.equal(runtime.streamConcurrency().unconfirmedStreams, 1, '流残留仍在案，不因调查退出而改写');
  await waitFor(() => runtime.deliveryState().events.length === 0, '初始更新交付到终态');
  const currentResidual = runtime.residualStreams().find((entry) => entry.kind === 'stream');
  assert.equal(currentResidual.slotReleased, true, '调查最后退出后内存读数反映执行位已归还');
  const released = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(released.record.streamExit.status, 'unconfirmed');
  assert.equal(released.record.streamExit.slotReleased, false, '流记录保留登记时的占用观察，不因归还改写');
  assert.equal(released.record.finalOutcome, 'rejected', '结算结果不受影响');
  assert.ok(!auditLines.some((line) => line.includes('action=review-stream-finished') && !line.includes('residualId=-')), '归还执行位不补模型流残留审计');
  assert.ok(!auditLines.some((line) => line.includes('action=stream-slot-released')), '没有额外释放审计动作');
});

test('ISS-599 运行时：流在记录写定后实际退出，追加 exited-late 更新行并归还路由计数；期间同会话新请求不等待残留', async (t) => {
  const exitState = { at: 0, closed: false };
  /** 中止后要等 180ms 才真正退出的生成器：`return()` 的 promise 在生成器结束后才结算。 */
  async function* lateExitStream() {
    try {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      await new Promise((resolve) => setTimeout(resolve, 180));
      yield { type: 'text-delta', index: 0, text: '{"outcome":"allow"}' };
    } finally {
      exitState.at = Date.now();
      exitState.closed = true;
    }
  }
  const calls = [];
  const llm = {
    listProviders: () => [{ id: 'p' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 100000 }, defaultMaxTokens: 2048, reasoning: { efforts: [{ id: 'low' }] } }),
    stream: (options) => { calls.push(`${options.provider}/${options.model}`); return lateExitStream(); },
  };
  attachHostPrepareCall(llm);
  const actual = createReviewer({
    llm,
    services: { sessionQuery: { observeSession: async (id) => ({ header: { id }, events: [], cursor: -1 }) }, sessionController: { page: async () => ({ records: [], hasMore: false }) } },
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd' }) },
    log: { warn: () => {} },
    streamExitWaitMs: 20,
  });
  const reviewTimes = [];
  const review = async (binding, ctx) => {
    reviewTimes.push(Date.now());
    if (binding.callId === 'c-late') return actual.review(binding, ctx);
    ctx.onStage('reviewing');
    return { kind: 'model-allow', modelOutcome: 'allow', provider: 'p', model: 'reviewer' };
  };
  const { runtime, request, recordsDir } = setupReal(t, {
    config: { reviewer: { model: 'p/reviewer', timeoutMs: 30 }, concurrency: { max: 1, queueTimeoutMs: 10000 } },
    review,
  });
  assert.equal(await request('s1', 'c-late'), 'rejected');
  await runtime.idle();
  await waitFor(() => runtime.deliveryState().events.length === 0, '初始更新交付到终态');
  const row = (await runtime.traceRecords('s1')).records[0];
  const before = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(before.record.streamExit.status, 'unconfirmed');
  assert.equal(before.record.streamExit.slotReleased, false, '初始更新行保留登记时的观察');
  assert.equal(runtime.stats().scheduler.running, 0, '流未退出：残留按有限例外不占执行位');
  const currentResidual = runtime.residualStreams().find((entry) => entry.kind === 'stream');
  assert.equal(currentResidual.slotReleased, true, '执行位实际归还后内存读数反映当前值');
  // 同会话新请求不等待残留流实际退出（design 第七版：残留不占位，单条不熔断）。
  const second = request('s1', 'c-next');
  assert.equal(await second, 'allowed-once');
  assert.equal(reviewTimes.length, 2, '残留期间第二个审查照常启动');
  assert.equal(exitState.closed, false, '第二个审查启动时残留流尚未退出（不等待残留退出）');
  // 流实际退出后：记录以最新 exited-late 行为准，路由计数减一。
  await waitFor(() => exitState.closed === true, '残留流实际退出');
  await waitFor(() => runtime.residualStreams().length === 0, '残留退出后从摘要移除');
  await runtime.idle();
  await waitFor(() => runtime.deliveryState().events.length === 0, '残留更新交付到终态');
  const after = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(after.record.streamExit.status, 'exited-late', JSON.stringify(after.record.streamExit));
  assert.equal(after.record.streamExit.slotReleased, true, '退出事件发生时执行位已归还，退出行记 true');
  assert.ok(after.record.streamExit.waitedMs >= 100, `更新行记录总等待 ${after.record.streamExit.waitedMs}`);
  assert.equal(after.record.finalOutcome, 'rejected', '更新行保留原结算结果');
  assert.equal(after.record.decisionSource, 'timeout');
  assert.equal((await runtime.traceRecords('s1')).records.length, 2, '更新行不新增审批条目');
  assert.equal(runtime.residualStreams().length, 0);
  const streamRows = readFileSync(join(recordsDir, 's1.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((item) => item.streamExit !== undefined);
  assert.deepEqual(streamRows.map((item) => [item.streamExit.status, item.streamExit.slotReleased, typeof item.residualId]), [
    ['unconfirmed', false, 'string'],
    ['exited-late', true, 'string'],
  ], '每残留磁盘只有初始 unconfirmed 与一条 exited-late 更新行');
  assert.equal(streamRows[0].residualId, streamRows[1].residualId);
});

/**
 * 宿主“优雅收尾”的模型流（ISS-600 生产日志形态：`finish=aborted:ABORT`、`output` 长度 0、`reasoning`
 * 中途截断）：供应商流在内部观察到中止信号后不抛错，而是吐一个 `finish:{kind:'aborted'}` 段再正常 done；
 * 宿主的 `return()` 不抢先取消已排队的终止段。`signal` 是审查器传给 `llm.stream` 的信号。
 * `state` 记录终止段是否交付、`return()` 是否被调用，供断言复刻确实走了这条路径。
 */
function gracefulAbortIterable(signal, state) {
  return {
    [Symbol.asyncIterator]() {
      let step = 0;
      return {
        next: () => {
          step += 1;
          if (step === 1) return Promise.resolve({ done: false, value: { type: 'block-start', index: 0, blockType: 'reasoning' } });
          if (step === 2) return Promise.resolve({ done: false, value: { type: 'reasoning-delta', index: 0, text: 'The user wants to run a shell command; I need to check whether' } });
          if (step === 3) {
            return new Promise((resolve) => {
              signal.addEventListener('abort', () => {
                state.deliveredFinish = true;
                resolve({ done: false, value: { type: 'finish', reason: { kind: 'aborted', code: 'ABORT' } } });
              }, { once: true });
            });
          }
          state.done = true;
          return Promise.resolve({ done: true });
        },
        return: () => { state.returned = true; return Promise.resolve({ done: true }); },
      };
    },
  };
}

test('ISS-600 运行时：审查中人工先拒绝，宿主以 finish=aborted 优雅收尾的模型流不落成模型失败', async (t) => {
  const state = { deliveredFinish: false, returned: false, done: false };
  const calls = [];
  const llm = {
    listProviders: () => [{ id: 'p' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 100000 }, defaultMaxTokens: 2048, reasoning: { efforts: [{ id: 'low' }] } }),
    stream: (options) => { calls.push(`${options.provider}/${options.model}`); return gracefulAbortIterable(options.signal, state); },
  };
  attachHostPrepareCall(llm);
  const actual = createReviewer({
    llm,
    services: { sessionQuery: { observeSession: async (id) => ({ header: { id }, events: [], cursor: -1 }) }, sessionController: { page: async () => ({ records: [], hasMore: false }) } },
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd' }) },
    log: { warn: () => {} },
    streamExitWaitMs: 80,
  });
  const { runtime, request, sent } = setupReal(t, {
    config: { reviewer: { model: 'p/reviewer', timeoutMs: 5000 } },
    review: actual.review,
  });
  const outcomePromise = request('s1', 'c-iss600');
  await waitFor(() => runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  const card = runtime.pendingState('s1').entries[0];
  assert.equal(card.state, 'reviewing');
  assert.equal(card.answerable, true, '审查中即可作答');
  // 等模型流进入挂起等待信号的第三步，再让用户点「拒绝」。
  await waitFor(() => calls.length === 1, '模型流已建立');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected', note: '不需要' }).status, 'answered');
  assert.equal(await outcomePromise, 'rejected', '最终审批结果为拒绝');
  await runtime.idle();
  // 宿主确实走了“收到中止 → 吐 aborted 终止段”的收尾路径，而不是抛错。
  assert.equal(state.deliveredFinish, true, '模型流以 aborted 终止段收尾');
  assert.equal(state.returned, true, '审查器在中止时调用了 return()');
  assert.equal(calls.length, 1, '人工先答后不再启动新的模型调用');
  const listed = await runtime.traceRecords('s1');
  assert.equal(listed.records.length, 1, '只结算一次');
  const row = listed.records[0];
  assert.equal(row.finalOutcome, 'rejected');
  assert.equal(row.decisionSource, 'human', '结算来源为人工');
  assert.equal(row.modelOutcome, null, '人工先答时模型结论为空，不从人工结果倒推（design §5.5/§8.4）');
  assert.equal(row.failureCategory, null, '人工拒绝不是失败：失败类别为空，失败与拒绝分开记');
  assert.equal(row.risk, null, '未取得模型风险时不倒推等级');
  // 发起时已知的接收方和尝试次数保留，抢答后才返回的内容和结论不记。
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.finishReason ?? undefined, undefined, '模型流的 finish 标签不进记录');
  assert.equal(detail.record.attempts, 1);
  assert.equal(detail.record.actualProvider, 'p');
  assert.equal(detail.record.actualModel, 'reviewer');
  assert.equal(detail.record.output ?? undefined, undefined, '被截断的模型输出不进记录');
  assert.equal(detail.record.reasoning ?? undefined, undefined, '被截断的模型推理不进记录');
  assert.equal(detail.record.finalOutcome, 'rejected');
  assert.equal(detail.record.decisionSource, 'human');
  assert.equal(detail.record.modelOutcome ?? null, null);
  assert.equal(detail.record.failureCategory ?? null, null);
  assert.equal(detail.record.stage, 'reviewing');
  assert.equal(detail.record.streamExit ?? undefined, undefined, 'return() 正常结束即确认退出，不记残留');
  assert.match(String(detail.record.rationale), /不需要/u, '人工理由进入记录');
  assert.equal(sent.length, 0, '人工直接作答不发送通知（design §7.7）');
});

/** 推进可控时钟直到 `stopping` 落定，返回推进的毫秒总数；超过 `maxMs` 仍未落定即失败（停止有界性的断言）。 */
async function settleClockWithin(clock, stopping, maxMs) {
  let advanced = 0;
  for (;;) {
    let settled = false;
    stopping.then(() => { settled = true; }, () => { settled = true; });
    await clock.tick();
    if (settled) return advanced;
    assert.ok(advanced < maxMs, `stop() 在 ${maxMs}ms 内没有返回`);
    clock.advance(500);
    advanced += 500;
  }
}

test('ISS-616 运行时：路由解析挂起时按入队前预算耗尽结算（两种排队计时），不进队列、不启动模型、不重发；迟到解析丢弃', async (t) => {
  for (const queueCountsTowardReview of [false, true]) {
    const clock = fakeClock();
    let releaseRoute;
    const routePromise = new Promise((resolve) => { releaseRoute = resolve; });
    const routeSignals = [];
    let resolveCalls = 0;
    let reviewCalls = 0;
    const { runtime, request, sent } = setup(t, {
      clock,
      config: { reviewer: { timeoutMs: 100 }, concurrency: { queueCountsTowardReview } },
      resolveRoute: (binding, cfg, ctx) => {
        resolveCalls += 1;
        routeSignals.push(ctx?.signal);
        return routePromise;
      },
      review: async () => { reviewCalls += 1; return { kind: 'model-allow' }; },
    });
    const outcome = request('s1', queueCountsTowardReview ? 'c-route-hang-counts' : 'c-route-hang-excluded');
    await waitFor(() => resolveCalls === 1, '解析端口在入队前调用一次');
    assert.equal(routeSignals.length, 1, '运行时把取消信号交给解析端口');
    assert.equal(routeSignals[0]?.aborted, false, '到点前不中止解析信号');
    // 预算到点前不结算；到点即按入队前预算耗尽结算，不等路由 Promise。
    // 到点后的结算含真实文件写入，用真实事件循环轮询等待（仍有界：解析挂起而运行时未约束时用例失败而非卡住）。
    let settled = false;
    outcome.then(() => { settled = true; }, () => { settled = true; });
    clock.advance(50);
    await clock.tick();
    assert.equal(settled, false, '到点前不结算');
    clock.advance(50);
    assert.equal(routeSignals[0]?.aborted, true, '计时器到点即中止传给解析端口的信号，不等解析返回');
    await waitFor(() => settled, `queueCountsTowardReview=${queueCountsTowardReview}：到点即结算，不等路由 Promise`);
    assert.equal(await outcome, 'rejected', '按超时拒绝');
    await runtime.idle();
    const row = (await runtime.traceRecords('s1')).records[0];
    assert.equal(row.finalOutcome, 'rejected');
    assert.equal(row.decisionSource, 'timeout');
    assert.equal(row.failureCategory, 'assemble-timeout', '路由解析在入队前：按入队前预算耗尽（装配环节超时）归类');
    const detail = await runtime.traceRecord('s1', row.approvalId);
    assert.equal(detail.record.stage, 'assembling', '与调度器的入队前到期同一阶段');
    assert.ok(!detail.record.stages.some((entry) => entry.stage === 'queued'), '请求没有进过队列');
    assert.match(String(detail.record.rationale), /The review budget was spent before material assembly/u, '结论说装配前已耗尽');
    assert.doesNotMatch(String(detail.record.rationale), /while queued/u, '不提排队');
    assert.equal(runtime.pendingState('s1').entries.length, 0, '没有出现过排队卡片');
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /The total review time expired before material preparation\./u, '通知说发生于材料装配之前');
    // 迟到的解析结果丢弃：不启动模型、不重新解析、不回填路由、不改写已结算的结论。
    releaseRoute({ provider: 'p', model: 'late' });
    await clock.tick();
    await clock.tick();
    assert.equal(reviewCalls, 0, '路由挂起的请求没有启动任何模型工作');
    assert.equal(resolveCalls, 1, '同一请求只解析一次，故障持续也不重发');
    const rows = (await runtime.traceRecords('s1')).records;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].finalOutcome, 'rejected');
    assert.equal(rows[0].actualModel, null, '迟到解析没有回填路由');
    assert.equal(runtime.stats().jobs, 0);
    assert.equal(runtime.stats().scheduler.running, 0, '没有申请过执行位');
  }
});

test('ISS-616 运行时：路由解析挂起期间原请求取消——立即按取消结算，不等预算也不等解析；不启动模型', async (t) => {
  const clock = fakeClock();
  const routeSignals = [];
  let reviewCalls = 0;
  const { runtime, request, sent } = setup(t, {
    clock,
    config: { reviewer: { timeoutMs: 100000 } },
    resolveRoute: (binding, cfg, ctx) => { routeSignals.push(ctx?.signal); return new Promise(() => {}); },
    review: async () => { reviewCalls += 1; return { kind: 'model-allow' }; },
  });
  const controller = new AbortController();
  let settled = false;
  const outcome = request('s1', 'c-route-cancel', { extra: { signal: controller.signal } }).then((value) => { settled = true; return value; });
  await waitFor(() => routeSignals.length === 1, '解析端口已调用');
  assert.equal(settled, false, '取消前不结算');
  controller.abort(new Error('user cancelled'));
  assert.equal(routeSignals[0]?.aborted, true, '取消信号立即转发给解析端口，不等解析返回');
  await waitFor(() => settled, '取消后立即结算，不等路由解析、不等预算到点');
  assert.equal(await outcome, 'cancelled');
  assert.equal(routeSignals[0]?.aborted, true, '取消同样中止传给解析端口的信号');
  assert.equal(reviewCalls, 0, '没有启动模型工作');
  await runtime.idle();
  const rows = (await runtime.traceRecords('s1')).records;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].finalOutcome, 'cancelled');
  assert.equal(sent.length, 0, '取消不发送通知');
  assert.equal(runtime.stats().jobs, 0);
  assert.equal(runtime.stats().scheduler.running, 0);
});

test('ISS-616 运行时：路由正常解析仍进入审查并把快照传给端口；解析耗时在两种排队计时下都计入审查预算（两态含义不变）', async (t) => {
  // 预算 1000：解析 50 + 排队 200 后取得执行位。默认模式剩余 = 1000 −（已用 − 排队）= 950；计入模式剩余 = 1000 − 250 = 750。
  for (const [queueCountsTowardReview, expectedLeft] of [[false, 950], [true, 750]]) {
    const clock = fakeClock();
    const first = blockingReview();
    const routeSignalStates = [];
    const reviewSeen = [];
    const sessionOfBinding = (binding) => binding?.sessionId ?? binding?.sessionInfo?.id;
    const { runtime, request } = setup(t, {
      clock,
      sessions: ['s1', 's2'],
      presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
      config: { reviewer: { timeoutMs: 1000 }, concurrency: { max: 1, queueTimeoutMs: 5000, queueCountsTowardReview } },
      resolveRoute: async (binding, cfg, ctx) => {
        if (sessionOfBinding(binding) === 's2') clock.advance(50);
        routeSignalStates.push(ctx?.signal?.aborted);
        return { provider: 'p', model: 'm' };
      },
      review: (binding, ctx) => {
        if (sessionOfBinding(binding) === 's1') return first.review(binding, ctx);
        reviewSeen.push({ route: ctx.route, remainingMs: ctx.remainingMs, aborted: ctx.signal.aborted });
        ctx.onStage('reviewing');
        return Promise.resolve({ kind: 'model-allow', modelOutcome: 'allow', provider: 'p', model: 'm' });
      },
    });
    const firstOutcome = request('s1', 'c-hold');
    await waitFor(() => first.started.count === 1, '第一个审查占住执行位');
    const secondOutcome = request('s2', 'c-after-route');
    await waitFor(() => runtime.pendingState('s2').entries.some((entry) => entry.stage === 'queued'), '第二个请求解析路由后进入排队');
    clock.advance(200);
    first.resolve({ kind: 'model-allow', modelOutcome: 'allow' });
    assert.equal(await firstOutcome, 'allowed-once');
    assert.equal(await secondOutcome, 'allowed-once');
    assert.equal(reviewSeen.length, 1);
    assert.deepEqual(reviewSeen[0].route, { provider: 'p', model: 'm' }, '端口收到入队前绑定的路由快照');
    assert.equal(reviewSeen[0].aborted, false, '正常解析后传给审查的信号未中止');
    assert.equal(reviewSeen[0].remainingMs, expectedLeft, `queueCountsTowardReview=${queueCountsTowardReview} 的剩余预算`);
    assert.deepEqual(routeSignalStates, [false, false], '解析端口在到点前没有收到中止');
    await runtime.idle();
  }
});

test('ISS-621 运行时：记录写入与出口停顿未完成时 stop() 在期限内返回并报告残留；迟到完成的写入不再启动审批', async (t) => {
  const clock = fakeClock();
  let releaseOutlet;
  const outletGate = new Promise((resolve) => { releaseOutlet = resolve; });
  let reviewCalls = 0;
  const { runtime, request, sent, auditLines } = setup(t, {
    clock,
    // 出口处理挂起：记录行在写链里等出口处理后才落盘，审计与通知也等同一出口——写入永不自行完成。
    redact: async (text) => { await outletGate; return text; },
    review: async (binding, ctx) => { reviewCalls += 1; ctx.onStage('reviewing'); return { kind: 'model-allow', modelOutcome: 'allow' }; },
  });
  const outcome = request('s1', 'c-hung-outlet');
  await waitFor(() => runtime.stats().pendingExtras >= 2, '审查行与结算行已登记为在途写入');
  // 结算后的短等待到期：宿主应答不被出口停顿拖住（既有行为），未写完的留给停止收尾。
  clock.advance(1500 + 1);
  assert.equal(await outcome, 'allowed-once');
  // 停止：不再无限等待挂起的写入，在期限内返回并如实报告仍在途与可能丢失的内容。
  const stopping = runtime.stop();
  let report;
  try {
    const advancedMs = await settleClockWithin(clock, stopping, 10000);
    report = await stopping;
    assert.ok(advancedMs > 0 && advancedMs < 10000, `停止在期限内返回（可控时钟推进 ${advancedMs}ms）`);
    assert.equal(report.drained, false, '出口停顿：登记工作没有在期限内排空');
    assert.equal(report.ok, false);
    assert.equal(report.unpersisted, 2, '报告可能丢失的未持久化记录行（审查行与结算行各一）');
    assert.equal(report.sessions, 1);
    assert.ok(report.pendingExtras >= 2, `报告仍在途的登记工作（实际 ${report.pendingExtras}）`);
    // 正在出口处理中的那一行不在队列里，`auditQueued` 只计尚未开始写出的排队行；是否全部写出以 `auditFlushed` 为准。
    assert.equal(report.auditFlushed, false, '审计出口同样有界');
    assert.equal(typeof report.auditQueued, 'number');
    assert.ok(report.auditWriting >= 1, 'ISS-631：队列为空时仍在出口处理中的那一行单独报告，停用告警不遗漏它');
    assert.equal(reviewCalls, 1);
  } finally {
    // 断言不通过时也放行出口并推进时钟：收尾钩子再次 stop() 时登记工作已能落定，可控时钟下不留下永远不到点的等待。
    releaseOutlet();
    clock.advance(20000);
  }
  // 迟到完成：出口放行后写入与通知自然完成，不启动新的审批工作，结论不变。
  await runtime.idle();
  assert.equal(reviewCalls, 1, '迟到完成的写入不再启动审批');
  assert.equal(sent.length, 1, '只有本次结算的一条通知');
  assert.equal(auditLines.filter((line) => / phase=decide /u.test(line)).length, 1, '没有第二次结算');
  const rows = (await runtime.traceRecords('s1')).records;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].finalOutcome, 'allowed-once');
  assert.equal(rows[0].unpersisted, false, '迟到完成的行最终持久化');
  assert.equal(runtime.stats().jobs, 0);
  assert.equal(runtime.stats().scheduler.running, 0);
  // 再次停止：此时一切已落定，报告不标残留。
  const again = await runtime.stop();
  assert.equal(again.drained, true);
  assert.equal(again.pendingExtras, 0);
  assert.equal(again.ok, true);
  assert.equal(again.unpersisted, 0);
  assert.equal(again.auditFlushed, true);
  assert.equal(again.auditQueued, 0);
});

test('ISS-621 运行时：普通停止不依赖期限——登记工作、记录与审计自然排空，已成功的写入不因限期丢弃', async (t) => {
  const clock = fakeClock();
  const { runtime, request } = setup(t, {
    clock,
    review: async (binding, ctx) => { ctx.onStage('reviewing'); return { kind: 'model-allow', modelOutcome: 'allow' }; },
  });
  assert.equal(await request('s1', 'c-normal-stop'), 'allowed-once');
  // 不推进可控时钟：排空靠工作自然完成，而不是等到期限。
  const report = await runtime.stop();
  assert.equal(report.drained, true);
  assert.equal(report.pendingExtras, 0);
  assert.equal(report.ok, true);
  assert.equal(report.unpersisted, 0);
  assert.equal(report.sessions, 0);
  assert.equal(report.auditFlushed, true);
  assert.equal(report.auditQueued, 0);
  assert.deepEqual(report.residuals, []);
  const rows = (await runtime.traceRecords('s1')).records;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].unpersisted, false, '已成功的写入完整保留');
});

test('ISS-629 运行时：调查残留未确认时复核窗口内继续占执行位，窗口内实际退出即归还位并补记 exited-late', async (t) => {
  let resolveWait;
  const wait = new Promise((resolve) => { resolveWait = resolve; });
  const investigation = {
    rounds: 1,
    calls: 1,
    failures: 0,
    tools: [{ name: 'process_list', status: 'cancelled', code: 'CANCELLED', stop: { reason: 'cancelled', method: 'group-kill', direct: 'exited', descendants: 'unconfirmed', waitedMs: 5, pids: [999999] } }],
    stop: {
      occurrences: 1,
      unconfirmed: 1,
      waitedMs: 5,
      details: [{ tool: 'process_list', reason: 'cancelled', method: 'group-kill', direct: 'exited', descendants: 'unconfirmed', waitedMs: 5, pids: [999999] }],
    },
  };
  const { runtime, request } = setup(t, {
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return {
        kind: 'failure',
        reason: 'cancelled',
        failureCode: 'cancelled',
        investigation,
        localResidualWaits: [{ tool: 'process_list', reason: 'cancelled', method: 'group-kill', direct: 'exited', descendants: 'unconfirmed', waitedMs: 5, pids: [999999], wait }],
      };
    },
  });
  assert.equal(await request('s1', 'c-resid'), 'rejected');
  // 复核窗口内：residual／unconfirmed 继续占用原执行位（design §7.4），不再是登记即归还。
  await waitFor(() => runtime.investigationResiduals().length === 1 && runtime.stats().scheduler.running === 1, '窗口内占位');
  assert.equal(runtime.stats().scheduler.running, 1, '调查残留未确认：复核窗口内继续占执行位');
  const row = (await runtime.traceRecords('s1')).records[0];
  const before = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(before.record.investigation.stop.unconfirmed, 1, '未确认进入调查摘要');
  resolveWait({ status: 'exited-late', waitedMs: 42 });
  await waitFor(() => runtime.investigationResiduals().length === 0, '调查残留实际退出');
  assert.equal(runtime.stats().scheduler.running, 0, '窗口内确认退出：归还执行位');
  let after = await runtime.traceRecord('s1', row.approvalId);
  for (let attempt = 0; attempt < 100 && after.record.investigation?.stop?.unconfirmed !== 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    after = await runtime.traceRecord('s1', row.approvalId);
  }
  assert.equal(after.record.investigation.stop.unconfirmed, 0);
  assert.equal(after.record.investigation.stop.details[0].status, 'exited-late');
  assert.equal(after.record.investigation.stop.details[0].waitedMs, 42);
  assert.equal(after.record.investigation.stop.details[0].slotReleased, true, '位已归还进入更新行');
  assert.equal(runtime.stats().unknownResiduals, 0, '窗口内退出不计入未知残留');
});

test('ISS-629 运行时：调查复核窗口耗尽仍保留名额，迟到确认主动唤醒下一笔', async (t) => {
  let resolveWait;
  const wait = new Promise((resolve) => { resolveWait = resolve; });
  let calls = 0;
  const { runtime, request, clock } = setup(t, {
    kill: () => true,
    review: async (binding, ctx) => {
      calls += 1;
      ctx.onStage('reviewing');
      if (calls === 1) {
        return {
          kind: 'failure',
          reason: 'cancelled',
          failureCode: 'cancelled',
          investigation: {
            rounds: 1,
            calls: 1,
            failures: 0,
            tools: [{ name: 'process_list', status: 'cancelled', code: 'CANCELLED', stop: { reason: 'cancelled', method: 'group-kill', direct: 'exited', descendants: 'unconfirmed', waitedMs: 1, pids: [777777] } }],
            stop: { occurrences: 1, unconfirmed: 1, waitedMs: 1, details: [{ tool: 'process_list', reason: 'cancelled', method: 'group-kill', direct: 'exited', descendants: 'unconfirmed', waitedMs: 1, pids: [777777] }] },
          },
          localResidualWaits: [{ tool: 'process_list', reason: 'cancelled', method: 'group-kill', direct: 'exited', descendants: 'unconfirmed', waitedMs: 1, pids: [777777], wait }],
        };
      }
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '第二条请求正常', attempts: 1, provider: 'p', model: 'm' };
    },
  });
  assert.equal(await request('s1', 'c-residual-first'), 'rejected');
  await waitFor(() => runtime.investigationResiduals().length === 1, '残留登记');
  assert.equal(runtime.stats().scheduler.running, 1, '复核窗口内残留继续占执行位');
  // 第二条请求此时在排队：窗口内位仍被残留占用。
  const second = request('s1', 'c-after-residual');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1, '窗口内第二笔不启动审查');
  const next = Promise.withResolvers();
  let checks = 0;
  resolveWait({ status: 'still-running', waitedMs: 1, recheck: () => { checks++; return next.promise; } });
  await clock.tick();
  assert.equal(runtime.investigationResiduals()[0].slotReleased, false);
  clock.advance(250);
  await clock.tick();
  clock.advance(1000);
  await clock.tick();
  assert.equal(checks, 1);
  assert.equal(calls, 1);
  next.resolve({ status: 'exited-late' });
  await waitFor(() => calls === 2, '退出后自动唤醒下一笔');
  assert.equal(await second, 'allowed-once');
  assert.equal(runtime.stats().unknownResiduals, 0);
});

test('ISS-629 运行时：窗口耗尽仍存活记 residual 并转存占用，停用报告列出三态 investigationResiduals', async (t) => {
  let resolveWait;
  const wait = new Promise((resolve) => { resolveWait = resolve; });
  const { runtime, request, clock } = setup(t, {
    kill: () => true,
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return {
        kind: 'failure',
        reason: 'cancelled',
        failureCode: 'cancelled',
        investigation: {
          rounds: 1,
          calls: 1,
          failures: 0,
          tools: [],
          stop: { occurrences: 1, unconfirmed: 1, waitedMs: 3, details: [{ tool: 'process_list', reason: 'timeout', method: 'taskkill-tree', direct: 'unconfirmed', descendants: 'unconfirmed', waitedMs: 3, pids: [888888] }] },
        },
        localResidualWaits: [{ tool: 'process_list', reason: 'timeout', method: 'taskkill-tree', direct: 'unconfirmed', descendants: 'unconfirmed', waitedMs: 3, pids: [888888], wait }],
      };
    },
  });
  assert.equal(await request('s1', 'c-resid-stop'), 'rejected');
  resolveWait({ status: 'residual', waitedMs: 5000 });
  await clock.tick();
  await waitFor(() => runtime.stats().unknownResiduals === 1, '再核后计入未知残留');
  assert.equal(runtime.stats().scheduler.running, 1);
  const residual = runtime.investigationResiduals()[0];
  assert.equal(residual.status, 'residual', '探测仍存在记 residual，不是 unconfirmed');
  assert.equal(residual.exitPath, 'still-running');
  assert.equal(residual.checks, 1, '复核一次');
  assert.equal(residual.slotReleased, false);
  const report = await runtime.stop();
  assert.equal(report.investigationResiduals.length, 1);
  assert.equal(report.investigationResiduals[0].tool, 'process_list');
  assert.equal(report.investigationResiduals[0].status, 'residual');
  assert.equal(report.investigationResiduals[0].exitPath, 'still-running', '有界再核仍存在：明确标为仍在运行');
  assert.equal(report.investigationResiduals[0].kind, 'investigation');
  assert.deepEqual(report.investigationResiduals[0].pids, [888888]);
  assert.equal(report.unknownResiduals, 1);
  assert.deepEqual(report.pendingReviews[0].holdReasons, ['investigation']);
  assert.equal(report.pendingReviews[0].callKey, null);
  assert.equal(runtime.stats().scheduler.running, 0, '停止交出残留后仍不占位');
  assert.equal(runtime.investigationResiduals().length, 1);
});

test('ISS-629 运行时：没有 PID 集合或退出证据时超过五分钟仍保留占用', async (t) => {
  const probed = [];
  const clock = fakeClock();
  const { runtime, request } = setup(t, {
    clock,
    kill: (pid) => { probed.push(pid); return true; },
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return {
        kind: 'failure',
        reason: 'cancelled',
        failureCode: 'cancelled',
        investigation: {
          rounds: 1, calls: 1, failures: 0, tools: [],
          stop: { occurrences: 1, unconfirmed: 1, waitedMs: 2, details: [{ tool: 'process_list', reason: 'timeout', method: 'taskkill-tree', direct: 'unconfirmed', descendants: 'unconfirmed', waitedMs: 2 }] },
        },
        // Windows 快照失败：没有可核的 PID 集合，退出路径立即以 unconfirmed 结束。
        localResidualWaits: [{ tool: 'process_list', reason: 'timeout', method: 'taskkill-tree', direct: 'unconfirmed', descendants: 'unconfirmed', waitedMs: 2, wait: Promise.resolve({ status: 'unconfirmed', waitedMs: 0 }) }],
      };
    },
  });
  assert.equal(await request('s1', 'c-nopid'), 'rejected');
  await waitFor(() => runtime.stats().unknownResiduals === 1, '登记即窗口耗尽，计入未知残留');
  assert.equal(runtime.stats().scheduler.running, 1);
  const residual = runtime.investigationResiduals()[0];
  assert.equal(residual.status, 'unconfirmed');
  assert.equal(residual.exitPath, 'unconfirmed');
  assert.equal(residual.slotReleased, false);
  // 追踪时限内：保持 unconfirmed，不写 exited-late。
  clock.advance(299000);
  await clock.tick();
  assert.equal(runtime.investigationResiduals()[0].status, 'unconfirmed');
  assert.equal(runtime.investigationResiduals()[0].tracking, undefined, '时限未到不标 expired');
  clock.advance(1001);
  await clock.tick();
  assert.equal(runtime.investigationResiduals()[0].tracking, undefined);
  assert.equal(runtime.stats().unknownResiduals, 1);
  assert.equal(runtime.stats().scheduler.running, 1);
  assert.deepEqual(probed, []);
});

test('两项调查共用同一份名额，退出证据逐项确认；只有最后一项退出才归还', async (t) => {
  const waits = [Promise.withResolvers(), Promise.withResolvers()];
  const { runtime, request, clock } = setup(t, {
    review: async (_binding, ctx) => {
      const items = waits.map(({ promise }, i) => ({ tool: 'process_list', pids: [900001 + i], wait: promise }));
      items.forEach(ctx.onInvestigationResidual);
      return { kind: 'failure', localResidualWaits: items };
    },
  });
  assert.equal(await request('s1', 'c-p1'), 'rejected');
  assert.equal(runtime.stats().unknownResiduals, 2);
  waits[1].resolve({ status: 'exited-late' });
  await clock.tick();
  assert.equal(runtime.stats().unknownResiduals, 1);
  assert.equal(runtime.stats().scheduler.running, 1);
  waits[0].resolve({ status: 'exited-late' });
  await clock.tick();
  assert.equal(runtime.stats().scheduler.running, 0);
});

test('ISS-629 运行时：未知残留达到上限后 process_list 返回 PROCESS_RESIDUAL_LIMIT，文件工具与另一会话审批照常', async (t) => {
  const clock = fakeClock();
  const probed = [];
  const calls = [];
  let resid = 0;
  const limit = UNCONFIRMED_RESIDUAL_MAX;
  const { runtime, request } = setup(t, {
    config: { concurrency: { max: limit + 1, perSession: limit } },
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    kill: (pid) => { probed.push(pid); return true; },
    review: async (binding, ctx) => {
      calls.push(binding.callId);
      ctx.onStage('reviewing');
      resid += 1;
      if (resid <= limit) {
        return {
          kind: 'failure', reason: 'cancelled', failureCode: 'cancelled',
          investigation: { rounds: 1, calls: 1, failures: 0, tools: [], stop: { occurrences: 1, unconfirmed: 1, waitedMs: 1, details: [{ tool: 'process_list', reason: 'timeout', method: 'taskkill-tree', direct: 'unconfirmed', descendants: 'unconfirmed', waitedMs: 1, pids: [910000 + resid] }] } },
          localResidualWaits: [{ tool: 'process_list', reason: 'timeout', method: 'taskkill-tree', direct: 'unconfirmed', descendants: 'unconfirmed', waitedMs: 1, pids: [910000 + resid], wait: Promise.resolve({ status: 'unconfirmed', waitedMs: 1 }) }],
        };
      }
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: 'ok', attempts: 1, provider: 'p', model: 'm' };
    },
  });
  for (let i = 0; i < limit; i += 1) assert.equal(await request('s1', `c-lim-${i}`), 'rejected');
  await waitFor(() => runtime.stats().unknownResiduals === limit, '达到未知残留上限');
  assert.equal(runtime.residuals.limitReached(), true);
  // 达到上限只拒调查：审批结论不变、另一会话审批照常。
  assert.equal(await request('s2', 'c-other-session'), 'allowed-once');
  assert.equal(runtime.stats().scheduler.running, limit);
  assert.equal(runtime.residuals.size(), limit);
  // 用运行时的计数驱动调查工具集：process_list 在启动任何子进程之前被拒，文件工具照常。
  let spawned = 0;
  const fsCalls = [];
  const tools = createReviewTools({
    // 宿主 fs 替身：解析走 resolve，元数据走 stat／lstat；两者都计入 fsCalls，用来断言文件工具确实经宿主读取。
    fs: {
      resolve: async (raw) => ({ path: raw, displayPath: raw }),
      stat: async (...args) => { fsCalls.push(args); return { type: 'file', size: 1 }; },
      lstat: async (...args) => { fsCalls.push(args); return { type: 'file', size: 1 }; },
    },
    // 目录项替身：链接识别按目录项（4.3），本装置不模拟链接；父目录可列且 `probe.txt` 是普通项（目录项里找不到的段
    // 不交给宿主，所以要让路径到达宿主，目录项里必须有同名普通项）。
    dirEntries: async () => [{ name: 'probe.txt', isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }],
    binding: { cwdKnown: true, cwd: 'W:/', sessionId: 's2' },
    localPlatform: 'win32',
    localSpawn: () => { spawned += 1; throw new Error('must not spawn'); },
    driveTypes: { lookup: async () => ({ class: 'local' }), state: {} },
    language: 'zh',
    residuals: runtime.residuals,
  });
  const listed = await tools.execute('process_list', { match: 'node' });
  assert.equal(listed.isError, true);
  assert.equal(listed.payload.code, 'PROCESS_RESIDUAL_LIMIT');
  assert.equal(listed.payload.reason, 'residual-limit');
  assert.equal(spawned, 0, '达上限时不启动任何子进程');
  assert.match(listed.text, /仍有未确认退出的后台调查/u);
  const entry = investigationEntryOf('process_list', listed);
  assert.equal(entry.status, 'error');
  assert.equal(entry.code, 'PROCESS_RESIDUAL_LIMIT', '被拒的调用按稳定码进入调查摘要');
  // 文件工具不受影响：仍实际经宿主 fs 读取。
  const info = await tools.execute('file_info', { path: 'W:/probe.txt' });
  assert.notEqual(info.payload?.code, 'PROCESS_RESIDUAL_LIMIT');
  assert.equal(fsCalls.length, 1, '文件工具仍实际读取');
});

// ── ISS-639 运行时段：人工有效答复到达即结算，不等审查任务返回 ─────────────────

test('ISS-639 运行时：人工先答后结算先于审查任务返回；审批位以 review-stream-pending 保留到任务返回，期间新请求排队', async (t) => {
  const clock = fakeClock();
  const blocked = hangingReview();
  const second = blockingReview();
  let calls = 0;
  const { runtime, request, auditLines } = setup(t, {
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    config: { concurrency: { max: 1, perSession: 2, queueTimeoutMs: 60000 } },
    review: (binding, ctx) => (++calls === 1 ? blocked.review(binding, ctx) : second.review(binding, ctx)),
  });
  const first = request('s1', 'c-human-first');
  await waitFor(() => blocked.started.count === 1 && runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  const card = runtime.pendingState('s1').entries[0];
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected', note: '不用了' }).status, 'answered');
  // 结算不等审查任务：审查任务仍挂起时宿主已收到结果。
  let settled;
  first.then((value) => { settled = value; });
  await waitFor(() => settled !== undefined, '人工先答立即结算');
  assert.equal(settled, 'rejected');
  assert.equal(blocked.started.aborted, 1, '审查任务已收到中止');
  assert.equal(blocked.isSettled(), false, '审查任务尚未返回');
  assert.equal(calls, 1);
  const row = (await runtime.traceRecords('s1')).records[0];
  assert.equal(row.finalOutcome, 'rejected');
  assert.equal(row.decisionSource, 'human');
  // 结算已定，但审批位仍按 review-stream-pending 保留：全局位被占，另一会话的新请求排队。
  await waitFor(() => runtime.stats().scheduler.running === 1, '模型流未返回期间执行位仍保留');
  const pendingHold = runtime.residualStreams().find((entry) => entry.reason === 'review-stream-pending');
  assert.ok(pendingHold, '保留原因记 review-stream-pending');
  assert.equal(pendingHold.status, 'unconfirmed');
  assert.equal(pendingHold.slotReleased, false);
  assert.ok(auditLines.some((line) => line.includes('review-stream-pending')), '审计记录保留原因');
  const queued = request('s2', 'c-queued-behind');
  await waitFor(() => runtime.pendingState('s2').entries.length === 1, '排队卡片出现');
  assert.equal(runtime.pendingState('s2').entries[0].stage, 'queued');
  assert.equal(second.started.count, 0, '审查任务未返回前新请求不启动');
  // 审查任务返回：模型流已确认退出（无 streamExit），归还位并记 slotReleased；迟到结论丢弃，不改判。
  blocked.resolve({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low' });
  await waitFor(() => second.started.count === 1, '任务返回后归还位，排队请求随即启动（位先归还再被它取得）');
  assert.equal(runtime.stats().scheduler.queued, 0, '排队请求已启动');
  assert.equal(runtime.residualStreams().some((entry) => entry.reason === 'review-stream-pending'), false, '占位登记已移除');
  assert.ok(auditLines.some((line) => line.includes('slotReleased')), '归还位写 slotReleased');
  const after = (await runtime.traceRecords('s1')).records[0];
  assert.equal(after.finalOutcome, 'rejected', '迟到模型结论不改判');
  assert.equal(after.decisionSource, 'human');
  assert.equal(await first, 'rejected');
  second.resolve({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low' });
  assert.equal(await queued, 'allowed-once');
});

test('ISS-639 运行时：人工先答后审查任务返回时登记未确认流并归还执行位，退出后补记 exited-late', async (t) => {
  const clock = fakeClock();
  let resolveReview;
  let releaseStream;
  const streamWait = new Promise((resolve) => { releaseStream = resolve; });
  const review = (binding, ctx) => {
    ctx.onStage('reviewing');
    ctx.onModelCall({ callKey: 'stream-pending:1', callSeq: 1 });
    return new Promise((resolve) => { resolveReview = resolve; });
  };
  const { runtime, request } = setup(t, { clock, review });
  const first = request('s1', 'c-stream-pending');
  await waitFor(() => runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  const card = runtime.pendingState('s1').entries[0];
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once' }).status, 'answered');
  let settled;
  first.then((value) => { settled = value; });
  await waitFor(() => settled !== undefined, '人工先答立即结算');
  assert.equal(settled, 'allowed-once');
  assert.equal(runtime.stats().scheduler.running, 1, '审查任务未返回：位按 review-stream-pending 保留');
  // 任务返回时把退出观察交给登记表，不再占位。
  resolveReview({ kind: 'failure', reason: 'aborted', streamExit: { status: 'unconfirmed', waitedMs: 10 }, streamExitWait: streamWait });
  await waitFor(() => runtime.residualStreams().some((entry) => entry.kind !== 'investigation' && entry.reason !== 'review-stream-pending'), '移交模型流残留');
  assert.equal(runtime.residualStreams().some((entry) => entry.reason === 'review-stream-pending'), false, '不再以 review-stream-pending 占位');
  assert.equal(runtime.stats().scheduler.running, 0, '模型流登记残留即归还执行位（design 第七版）');
  assert.equal(runtime.residualStreams().length, 1, '残留登记在案并继续观察');
  // 流实际退出：路由计数减一、追加 exited-late 更新行并移除摘要；执行位始终不占。
  releaseStream({ status: 'exited-late', waitedMs: 30 });
  await waitFor(() => runtime.residualStreams().length === 0, '流退出后移除残留摘要');
  assert.equal(runtime.stats().scheduler.running, 0);
  let detail = await runtime.traceRecord('s1', (await runtime.traceRecords('s1')).records[0].approvalId);
  for (let attempt = 0; attempt < 100 && detail.record.streamExit?.status !== 'exited-late'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    detail = await runtime.traceRecord('s1', (await runtime.traceRecords('s1')).records[0].approvalId);
  }
  assert.equal(detail.record.streamExit.status, 'exited-late');
  assert.equal(detail.record.finalOutcome, 'allowed-once', '结算不受残留改写');
});

test('ISS-639 运行时：审查任务在保留上界后仍未返回——位归还、残留如实登记；迟到返回只登记不重新占位', async (t) => {
  const clock = fakeClock();
  let resolveReview;
  const review = (binding, ctx) => {
    ctx.onStage('reviewing');
    ctx.onModelCall({ callKey: 'hold-expired:1', callSeq: 1 });
    return new Promise((resolve) => { resolveReview = resolve; });
  };
  const { runtime, request } = setup(t, { clock, review });
  const first = request('s1', 'c-hold-expired');
  await waitFor(() => runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  const card = runtime.pendingState('s1').entries[0];
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected' }).status, 'answered');
  let settled;
  first.then((value) => { settled = value; });
  await waitFor(() => settled !== undefined, '人工先答立即结算');
  assert.equal(runtime.stats().scheduler.running, 1, '保留上界内位仍保留');
  // 越过保留上界（审查端口的有界等待）：端口仍未返回——保留结束，归还位。
  clock.advance(REVIEW_STREAM_PENDING_HOLD_MS + 1);
  await clock.tick();
  assert.equal(runtime.stats().scheduler.running, 0, '保留上界到点：归还执行位');
  const [held] = runtime.residualStreams();
  assert.equal(held.callKey, 'hold-expired:1');
  assert.equal(held.exitPath, 'unavailable');
  assert.equal(held.slotReleased, true);
  // 迟到返回：只登记残留、不重新占位。
  resolveReview({ kind: 'failure', reason: 'aborted', streamExit: { status: 'unconfirmed', waitedMs: 5 }, streamExitWait: new Promise(() => {}) });
  await waitFor(() => runtime.residualStreams().some((entry) => entry.waitResult === 'pending'), '迟到返回给已登记残留补挂等待对象');
  assert.equal(runtime.stats().scheduler.running, 0, '迟到返回不重新占位');
  const lateRecord = runtime.residualStreams().find((entry) => entry.reason !== 'review-stream-pending');
  assert.equal(lateRecord.status, 'unconfirmed');
  assert.equal(lateRecord.exitPath, 'unavailable', '保留上界到点先登记，迟到移交等待对象不改变登记路径');
  assert.equal(lateRecord.slotReleased, true);
  assert.equal(await first, 'rejected');
});

test('ISS-639 运行时：原始请求取消同样不等审查任务返回，位按 review-stream-pending 保留到任务返回', async (t) => {
  const blocked = hangingReview();
  const { runtime, request } = setup(t, { review: blocked.review });
  const controller = new AbortController();
  const outcomePromise = request('s1', 'c-cancel-first', { extra: { signal: controller.signal } });
  await waitFor(() => blocked.started.count === 1, '审查开始');
  controller.abort();
  let settled;
  outcomePromise.then((value) => { settled = value; });
  await waitFor(() => settled !== undefined, '取消立即结算');
  assert.equal(settled, 'cancelled');
  assert.equal(blocked.isSettled(), false, '审查任务尚未返回');
  await waitFor(() => runtime.stats().scheduler.running === 1, '审查任务未返回：位按 review-stream-pending 保留');
  assert.ok(runtime.residualStreams().some((entry) => entry.reason === 'review-stream-pending'));
  blocked.reject(new Error('review aborted'));
  await waitFor(() => runtime.stats().scheduler.running === 0, '任务返回后归还位');
  assert.equal(runtime.residualStreams().length, 0);
  assert.equal(await outcomePromise, 'cancelled');
});

test('ISS-639 运行时：端口窗口到期立即登记残留——先核实提前登记残留再触发迟到退出', async (t) => {
  const clock = fakeClock();
  const streamWait = Promise.withResolvers();
  const reviewDone = Promise.withResolvers();
  let calls = 0;
  const { runtime, request, recordsDir, auditLines } = setup(t, {
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    config: { concurrency: { max: 1, perSession: 2, queueTimeoutMs: 60000 } },
    review: (binding, ctx) => {
      calls += 1;
      ctx.onStage('reviewing');
      if (calls > 1) return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low' };
      ctx.onModelCall({ callKey: 'early:1', callSeq: 1, provider: 'p', model: 'm', attempt: 1 });
      // 端口已确认真实调用超过退出窗口：即使审查还要继续，也应立即登记残留，不等其他工作结束。
      ctx.onModelCallEnd({ callKey: 'early:1', status: 'unconfirmed', wait: streamWait.promise, waitedMs: 1500, attempt: 1 });
      return reviewDone.promise;
    },
  });
  const first = request('s1', 'c-early-residual');
  await waitFor(() => calls === 1 && runtime.streamConcurrency().unconfirmedStreams === 1, '端口报告未确认后立即登记残留');
  assert.equal(runtime.stats().scheduler.running, 1, '审查任务未返回：执行位仍由其他审查工作占用');
  let residual = runtime.residualStreams().find((entry) => entry.kind === 'stream');
  assert.ok(residual, '未等审查任务返回就已有模型流残留');
  assert.equal(residual.waitResult, 'pending');
  assert.equal(residual.exitPath, 'window-elapsed');
  assert.equal(residual.slotReleased, false, '提前登记时其他审查工作未结束，执行位尚未归还');
  const second = request('s2', 'c-waiting-behind');
  await waitFor(() => runtime.pendingState('s2').entries.length === 1, '另一会话的请求因执行位仍被占用而排队');
  assert.equal(runtime.pendingState('s2').entries[0].stage, 'queued');
  // 先确认残留已在案，再触发迟到退出：计数减一、残留移除，但位仍由未返回的审查工作持有。
  streamWait.resolve({ status: 'returned', waitedMs: 120, lateChunksDropped: 1 });
  await clock.tick();
  await waitFor(() => runtime.streamConcurrency().unconfirmedStreams === 0, '迟到退出计数减一并移除残留');
  assert.equal(runtime.residualStreams().filter((entry) => entry.kind === 'stream').length, 0);
  assert.equal(runtime.stats().scheduler.running, 1, '审查任务仍未返回，执行位继续保留');
  assert.equal(calls, 1, '等待中的请求不因仅模型流退出而启动');
  // 审查任务返回后归还位并唤醒等待队列；迟到退出更新行保留事件发生时 slotReleased:false 的观察，
  // 之后归还执行位不改写旧行、也不补第三条更新行。
  reviewDone.resolve({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low' });
  assert.equal(await first, 'allowed-once');
  await waitFor(() => calls === 2, '审查任务返回后归还位并启动排队请求');
  await waitFor(() => runtime.deliveryState().events.length === 0, '登记与退出更新交付到终态');
  const row = (await runtime.traceRecords('s1')).records[0];
  const detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.streamExit.status, 'exited-late');
  assert.equal(detail.record.streamExit.slotReleased, false, '退出事件发生时审查任务仍占位，记录保留当时的 false 观察');
  const rows = readFileSync(join(recordsDir, 's1.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const streamRows = rows.filter((item) => item.streamExit !== undefined);
  assert.equal(streamRows.length, 2, '磁盘只有初始 unconfirmed 与迟到 exited-late 两行');
  assert.equal(streamRows[0].streamExit.status, 'unconfirmed');
  assert.equal(streamRows[0].streamExit.slotReleased, false);
  assert.equal(streamRows[1].streamExit.status, 'exited-late');
  assert.equal(streamRows[1].streamExit.slotReleased, false, '迟到退出事件发生时的观察未被改写');
  assert.ok(streamRows.every((item) => typeof item.residualId === 'string'), '两条更新行都带 residualId');
  assert.equal(streamRows[0].residualId, streamRows[1].residualId, '同一残留共用 residualId');
  assert.ok(auditLines.some((line) => line.includes('action=stream-exit-unconfirmed') && line.includes('slotReleased: false')));
  assert.ok(auditLines.some((line) => line.includes('action=stream-exited-late') && line.includes('slotReleased: false')));
  assert.ok(!auditLines.some((line) => line.includes('action=review-stream-finished') && !line.includes('residualId=-')), '归还执行位不补模型流残留审计');
  assert.equal(await second, 'allowed-once');
});

test('ISS-639 运行时：端口 unavailable 后立即返回，执行位实际归还；记录保留登记时观察，内存反映当前归还状态且同会话同路由下一笔直接准入', async (t) => {
  const calls = [];
  const { runtime, request, recordsDir, auditLines } = setup(t, {
    sessions: ['s1'],
    presets: new Map([['s1', 'auto-approve']]),
    config: { concurrency: { max: 1, perSession: 1, models: [{ provider: 'p', model: 'm', max: 1 }], queueTimeoutMs: 200 } },
    resolveRoute: async () => ({ provider: 'p', model: 'm' }),
    review: (binding, ctx) => {
      calls.push(binding.callId);
      ctx.onStage('reviewing');
      if (binding.callId === 'c-unavailable-returns') {
        ctx.onModelCall({ callKey: 'unavailable:1', callSeq: 1, provider: 'p', model: 'm', attempt: 1 });
        ctx.onModelCallEnd({ callKey: 'unavailable:1', status: 'unavailable', waitedMs: 1500, attempt: 1 });
        return { kind: 'failure', reason: '模型调用未确认退出', provider: 'p', model: 'm', stage: 'reviewing' };
      }
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', provider: 'p', model: 'm' };
    },
  });
  assert.equal(await request('s1', 'c-unavailable-returns'), 'rejected');
  assert.equal(runtime.stats().scheduler.running, 0);
  assert.equal(runtime.streamConcurrency().unconfirmedStreams, 1);
  assert.equal(calls.length, 1);
  const secondStart = Date.now();
  assert.equal(await request('s1', 'c-after-unavailable'), 'allowed-once');
  assert.equal(calls.length, 2, '同会话同路由下一笔直接进入审查');
  assert.ok(Date.now() - secondStart < 500, '未被占位阻塞到排队超时');
  assert.equal(runtime.streamConcurrency().unconfirmedStreams, 1);
  await waitFor(() => runtime.deliveryState().events.length === 0, '初始更新与审计交付到终态');
  const rows = readFileSync(join(recordsDir, 's1.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const firstRows = rows.filter((row) => row.callId === 'c-unavailable-returns');
  const streamRows = firstRows.filter((row) => row.streamExit !== undefined);
  assert.equal(streamRows.length, 1, '磁盘只有初始 unconfirmed 更新行，归还执行位不再补第二行');
  assert.equal(streamRows[0].streamExit.status, 'unconfirmed');
  assert.equal(streamRows[0].streamExit.slotReleased, false, '初始事件仍保留登记时的观察');
  assert.equal(streamRows[0].streamExit.exitPath, 'unavailable');
  assert.equal(typeof streamRows[0].residualId, 'string');
  const detail = await runtime.traceRecord('s1', streamRows[0].approvalId);
  assert.equal(detail.record.streamExit.status, 'unconfirmed');
  assert.equal(detail.record.streamExit.slotReleased, false, '记录不改写为后续的归还事实');
  assert.equal(detail.record.streamExit.exitPath, 'unavailable');
  const residual = runtime.residualStreams().find((entry) => entry.kind === 'stream');
  assert.equal(residual.slotReleased, true, '执行位实际归还后内存读数反映当前值');
  assert.ok(auditLines.some((line) => line.includes('action=stream-exit-unconfirmed') && line.includes('slotReleased: false')));
  assert.ok(!auditLines.some((line) => line.includes('action=review-stream-finished') && !line.includes('residualId=-')), '归还执行位不补模型流残留审计');
});

test('ISS-639 运行时：审查任务仍未返回时执行位保持占用，释放事实不被误标；任务返回后内存读数反映归还并唤醒排队请求', async (t) => {
  const reviewGate = Promise.withResolvers();
  const calls = [];
  const controller = new AbortController();
  const { runtime, request, auditLines } = setup(t, {
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    config: { concurrency: { max: 1, perSession: 2, queueTimeoutMs: 5000 } },
    resolveRoute: async () => ({ provider: 'p', model: 'm' }),
    review: (binding, ctx) => {
      calls.push(binding.callId);
      ctx.onStage('reviewing');
      if (binding.callId === 'c-held-review') {
        ctx.onModelCall({ callKey: 'held:1', callSeq: 1, provider: 'p', model: 'm', attempt: 1 });
        ctx.onModelCallEnd({ callKey: 'held:1', status: 'unavailable', waitedMs: 1500, attempt: 1 });
        return reviewGate.promise;
      }
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', provider: 'p', model: 'm' };
    },
  });
  const first = request('s1', 'c-held-review', { extra: { signal: controller.signal } });
  await waitFor(() => calls.length === 1 && runtime.streamConcurrency().unconfirmedStreams === 1, '提前登记残留');
  controller.abort();
  assert.equal(await first, 'cancelled');
  await waitFor(() => runtime.stats().scheduler.running === 1 && runtime.residualStreams().some((entry) => entry.reason === 'review-stream-pending'), '审查任务未返回，执行位仍保留');
  await waitFor(() => runtime.deliveryState().events.length === 0, '初始记录与审计交付');
  const row = (await runtime.traceRecords('s1')).records[0];
  let detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.streamExit.status, 'unconfirmed');
  assert.equal(detail.record.streamExit.slotReleased, false, '任务仍占用执行位时不得误标已释放');
  assert.equal(typeof detail.record.residualId, 'string');
  assert.equal(runtime.residualStreams().find((entry) => entry.residualId === detail.record.residualId).slotReleased, false, '内存读数在未归还时为 false');
  assert.ok(auditLines.some((line) => line.includes('action=stream-exit-unconfirmed') && line.includes('slotReleased: false')));
  assert.ok(!auditLines.some((line) => line.includes('action=review-stream-finished') && !line.includes('residualId=-')), '任务未返回前没有释放补记');
  const queued = request('s2', 'c-queued-after-held');
  await waitFor(() => runtime.pendingState('s2').entries.length === 1, '新请求等待释放');
  assert.equal(runtime.pendingState('s2').entries[0].stage, 'queued');
  assert.equal(calls.length, 1);
  reviewGate.resolve({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low', provider: 'p', model: 'm' });
  assert.equal(await queued, 'allowed-once');
  assert.equal(calls.length, 2);
  await waitFor(() => runtime.deliveryState().events.length === 0, '交付到终态');
  detail = await runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.streamExit.slotReleased, false, '旧记录不被后续归还改写，也不补第三条更新行');
  assert.equal(detail.record.finalOutcome, 'cancelled');
  const currentResidual = runtime.residualStreams().find((entry) => entry.residualId === detail.record.residualId);
  assert.equal(currentResidual.slotReleased, true, '任务返回并实际释放后内存读数更新为 true');
  assert.ok(!auditLines.some((line) => line.includes('action=review-stream-finished') && !line.includes('residualId=-')), '任务返回并归还后也不补模型流残留审计');
});

// ── ISS-639 结算时序：有效答复先交宿主，不等记录写入 ─────────────────────────────
// 结算与交给宿主之间不再夹着记录写入的有界等待：审查行与结算行一经登记进写链，结果就交宿主；
// 写入慢或失败只影响记录的持久化状态，不改变已交宿主的结果，记录最终与宿主一致。

/** 出口处理挂起的记录环境：放行前审查行与结算行都停在写链里。 */
function hangingOutlet() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return { redact: async (text) => { await gate; return text; }, release: () => release() };
}

test('ISS-639 运行时：人工先答后结果立即交宿主，不等记录写入；慢写入不改已交宿主的结果，之后的取消与迟到模型结论都不改判', async (t) => {
  const clock = fakeClock();
  const outlet = hangingOutlet();
  const blocked = hangingReview();
  const { runtime, request, auditLines } = setup(t, { clock, redact: outlet.redact, review: blocked.review });
  const controller = new AbortController();
  const first = request('s1', 'c-human-before-write', { extra: { signal: controller.signal } });
  await waitFor(() => runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  const card = runtime.pendingState('s1').entries[0];
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once', note: 'looks fine' }).status, 'answered');
  try {
    let settled;
    first.then((value) => { settled = value; });
    // 不推进可控时钟：结算后等待记录写入的计时器不会到点，写入本身也挂在出口处理上——宿主此刻必须已拿到人工结果。
    await waitFor(() => settled !== undefined, '人工先答立即交宿主，不等记录写入');
    assert.equal(settled, 'allowed-once');
    assert.equal(blocked.isSettled(), false, '审查任务仍在运行，其后的结果丢弃');
    assert.equal(clock.pending() > 0, true, '构造确认：可控时钟没有推进');
    // 结算行已登记进写链：内存行与交给宿主的结果一致，写入未完成前如实标未持久化。
    const rows = (await runtime.traceRecords('s1')).records;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].finalOutcome, 'allowed-once');
    assert.equal(rows[0].decisionSource, 'human');
    assert.equal(rows[0].unpersisted, true, '写入未完成前不宣称已持久化');
    // 结果已交宿主之后原请求才取消：不改判、不重复结算；之后的人工点击无效。
    controller.abort();
    await clock.tick();
    assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected' }).status, 'no-pending');
    // 审查任务迟到返回模型拒绝：只用于判定退出与归还位，不改已交宿主的人工结果。
    blocked.resolve({ kind: 'model-deny', modelOutcome: 'deny', risk: 'high' });
    await waitFor(() => runtime.stats().scheduler.running === 0, '审查任务返回后归还位');
  } finally {
    // 断言不通过时也放行出口并让审查任务返回：收尾钩子的 stop() 不因挂起的写入或任务停住。
    outlet.release();
    blocked.resolve({ kind: 'failure', reason: 'test cleanup' });
  }
  await runtime.idle();
  const after = (await runtime.traceRecords('s1')).records;
  assert.equal(after.length, 1);
  assert.equal(after[0].finalOutcome, 'allowed-once', '取消与迟到模型结论都不改判');
  assert.equal(after[0].decisionSource, 'human');
  assert.equal(after[0].unpersisted, false, '迟到完成的写入最终持久化，记录与宿主一致');
  assert.equal(auditLines.filter((line) => / phase=decide /u.test(line)).length, 1, '只结算一次');
  assert.equal(await first, 'allowed-once');
});

test('ISS-639 运行时：原请求先取消同样立即交宿主 cancelled，不等记录写入；之后的人工答复与迟到的模型允许都不改判', async (t) => {
  const clock = fakeClock();
  const outlet = hangingOutlet();
  const blocked = hangingReview();
  const { runtime, request, auditLines } = setup(t, { clock, redact: outlet.redact, review: blocked.review });
  const controller = new AbortController();
  const run = request('s1', 'c-cancel-before-write', { extra: { signal: controller.signal } });
  await waitFor(() => runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  const card = runtime.pendingState('s1').entries[0];
  try {
    controller.abort();
    let settled;
    run.then((value) => { settled = value; });
    await waitFor(() => settled !== undefined, '取消立即交宿主，不等记录写入');
    assert.equal(settled, 'cancelled');
    assert.equal(blocked.isSettled(), false, '审查任务尚未返回');
    // 取消已交宿主：之后到达的人工答复无效，不改判、不重复结算。
    assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once' }).status, 'no-pending');
    const rows = (await runtime.traceRecords('s1')).records;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].finalOutcome, 'cancelled');
    assert.equal(rows[0].unpersisted, true);
    blocked.resolve({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low' });
    await waitFor(() => runtime.stats().scheduler.running === 0, '审查任务返回后归还位');
  } finally {
    outlet.release();
    blocked.resolve({ kind: 'failure', reason: 'test cleanup' });
  }
  await runtime.idle();
  const after = (await runtime.traceRecords('s1')).records;
  assert.equal(after.length, 1);
  assert.equal(after[0].finalOutcome, 'cancelled', '迟到模型允许与人工答复都不改判');
  assert.equal(after[0].unpersisted, false);
  assert.equal(auditLines.filter((line) => / phase=decide /u.test(line)).length, 1, '只结算一次');
  assert.equal(await run, 'cancelled');
});

test('ISS-639 运行时：转人工后作答同样立即交宿主，不等记录写入；记录最终与宿主一致', async (t) => {
  const clock = fakeClock();
  const outlet = hangingOutlet();
  const { runtime, request } = setup(t, {
    clock,
    redact: outlet.redact,
    config: { fallback: 'ask', human: { timeoutMs: 60000, timeoutFrom: 'handoff' } },
    review: async (binding, ctx) => { ctx.onStage('reviewing'); return { kind: 'model-deny', reason: 'authorization is not established' }; },
  });
  const run = request('s1', 'c-handoff-before-write');
  await waitFor(() => {
    const entries = runtime.pendingState('s1').entries;
    return entries.length === 1 && entries[0].state === 'waiting-human' && entries[0].answerable === true;
  }, '转人工卡片可作答');
  const card = runtime.pendingState('s1').entries[0];
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected', note: '不用了' }).status, 'answered');
  try {
    let settled;
    run.then((value) => { settled = value; });
    await waitFor(() => settled !== undefined, '转人工后作答立即交宿主，不等记录写入');
    assert.equal(settled, 'rejected');
    const rows = (await runtime.traceRecords('s1')).records;
    assert.equal(rows[0].finalOutcome, 'rejected');
    assert.equal(rows[0].decisionSource, 'human');
    assert.equal(rows[0].unpersisted, true);
  } finally {
    outlet.release();
  }
  await runtime.idle();
  const after = (await runtime.traceRecords('s1')).records;
  assert.equal(after[0].finalOutcome, 'rejected');
  assert.equal(after[0].decisionSource, 'human');
  assert.equal(after[0].unpersisted, false, '放行后写入完成，记录与宿主一致');
  assert.equal(await run, 'rejected');
});

test('正常路径：审查退出即归还名额，写入尚未完成也能审查同会话下一笔', async (t) => {
  const clock = fakeClock();
  const outlet = hangingOutlet();
  const { runtime, request, sent } = setup(t, {
    clock,
    redact: outlet.redact,
    review: async (binding, ctx) => { ctx.onStage('reviewing'); return { kind: 'model-allow', modelOutcome: 'allow' }; },
  });
  const run = request('s1', 'c-model-before-write');
  await waitFor(() => runtime.stats().pendingExtras >= 2, '审查行与结算行已登记为在途写入');
  try {
    let settled;
    run.then((value) => { settled = value; });
    // 模型允许同样不等记录写入就交宿主。
    await waitFor(() => settled !== undefined, '模型允许立即交宿主，不等记录写入');
    assert.equal(settled, 'allowed-once');
    assert.equal(runtime.stats().scheduler.running, 0);
    assert.equal(await request('s1', 'c-next-before-write'), 'allowed-once');
    assert.equal((await runtime.traceRecords('s1')).records[0].unpersisted, true);
  } finally {
    outlet.release();
  }
  await runtime.idle();
  const rows = (await runtime.traceRecords('s1')).records;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.finalOutcome === 'allowed-once' && !row.unpersisted));
  assert.equal(sent.length, 2);
  assert.equal(await run, 'allowed-once');
});

test('结算出口同步抛错仍归还执行位：没有残留占位时由 settleSafely 补归还，不把全局与会话位占到停用', async (t) => {
  // ISS-639 把归还挪到 settle 内“写入静止后”，settle 在登记归还之前同步抛出时，
  // settleSafely 只记审计，该申请的执行位就再没有归还路径。这里让审查结论的 model 取值即抛。
  const clock = fakeClock();
  const throwing = Object.defineProperty({ kind: 'model-allow', modelOutcome: 'allow' }, 'model', {
    get() {
      throw new Error('verdict model getter threw');
    },
  });
  const { runtime, request, auditLines } = setup(t, {
    clock,
    records: true,
    config: { concurrency: { max: 1 } },
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return throwing;
    },
  });
  const outcome = await request('s1', 'c-settle-throws');
  assert.equal(outcome, 'allowed-once', 'gate 已认领的终态照常交宿主');
  assert.ok(auditLines.some((line) => line.includes('action=settle-failed') && line.includes('verdict model getter threw')), '结算出口出错只记审计');
  await waitFor(() => runtime.stats().scheduler.running === 0, '没有残留占位：执行位已归还');
});

// 审查端口认领登记（runtime.js claimJob）：优先 callId 精确匹配，否则按会话先进先出。同一会话多笔请求
// 并发时不得错配——端口收到的时间线、发起代理与排队起点必须属于它正在审查的那一笔。
// 说明：宿主给每笔请求的 binding 都带它自己的 callId，正常运行路径上 FIFO 回落（callId 缺失或不在队列）
// 不可达——把 claimJob 改成"总是取队首"本用例仍通过，因为队首恰好就是本笔（上一笔已被认领移出）。本用例
// 锁住的是正常运行不错配；FIFO 回落本身只在宿主不传 callId 时触发，现有装置无法经端口构造该输入。
test('claimJob：同一会话两笔并发请求按 callId 各认领自己的登记，排队中的登记不被提前取走', async (t) => {
  const clock = fakeClock();
  const seen = [];
  const gates = [];
  const { runtime, request } = setup(t, {
    clock,
    sessions: ['s1'],
    config: { concurrency: { max: 1, queueTimeoutMs: 60000 } },
    review: (binding, ctx) => {
      seen.push({ callId: binding?.callId, at: clock.mono() });
      ctx.onStage('reviewing');
      return new Promise((resolve) => { gates.push(resolve); });
    },
  });
  const firstOutcome = request('s1', 'c-first');
  await waitFor(() => seen.length === 1, '第一笔进入审查');
  assert.equal(seen[0].callId, 'c-first', '第一笔端口认领自己的登记');
  const secondOutcome = request('s1', 'c-second');
  await waitFor(() => runtime.pendingState('s1').entries.some((entry) => entry.stage === 'queued'), '第二笔排队');
  assert.equal(seen.length, 1, '并发 1：第二笔尚未进入端口，登记仍在队列');
  const queued = runtime.pendingState('s1').entries.find((entry) => entry.stage === 'queued');
  assert.ok(queued, '排队卡片存在');
  clock.advance(100);
  gates[0]({ kind: 'model-allow', modelOutcome: 'allow' });
  await firstOutcome;
  await waitFor(() => seen.length === 2, '第二笔取得执行位进入审查');
  assert.equal(seen[1].callId, 'c-second', '第二笔端口认领自己的登记，不是第一笔已结算的登记');
  assert.ok(seen[1].at >= seen[0].at + 100, '第二笔的端口进入时间在第一笔之后（排队期间未被提前认领）');
  gates[1]({ kind: 'model-allow', modelOutcome: 'allow' });
  assert.equal(await secondOutcome, 'allowed-once');
  await waitFor(() => runtime.stats().scheduler.running === 0, '执行位已归还');
});


test('正常模型拒绝转人工不占审查名额，人工待决期间同会话下一笔正常审查', async (t) => {
  const { runtime, request } = setup(t, {
    config: { fallback: 'ask', concurrency: { max: 1, perSession: 1 } },
    review: async ({ callId }, ctx) => {
      ctx.onStage('reviewing');
      ctx.onModelCall({ callKey: callId, callSeq: 1 });
      ctx.onModelCallEnd({ callKey: callId, status: 'completed' });
      return callId === 'first' ? { kind: 'model-deny', modelOutcome: 'deny' } : { kind: 'model-allow', modelOutcome: 'allow' };
    },
  });
  const first = request('s1', 'first');
  await waitFor(() => runtime.pendingState('s1').entries[0]?.state === 'waiting-human', '转人工');
  assert.equal(runtime.stats().scheduler.running, 0);
  assert.equal(await request('s1', 'second'), 'allowed-once');
  const [card] = runtime.pendingState('s1').entries;
  runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected' });
  assert.equal(await first, 'rejected');
});

for (const [dimension, max, perSession, routeCap, sid] of [
  ['全局', 1, 2, 2, 's2'], ['会话', 2, 1, 2, 's1'], ['路由', 2, 2, 1, 's2'],
]) test(`已结束的模型调用不计残留；非模型工作在人工先答后仍受${dimension}名额限制`, async (t) => {
  const work = Promise.withResolvers();
  let calls = 0;
  const { runtime, request, clock } = setup(t, {
    sessions: ['s1', 's2'], presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    config: { concurrency: { max, perSession, models: [{ provider: 'p', model: 'm', max: routeCap }] } },
    resolveRoute: async () => ({ provider: 'p', model: 'm' }),
    review: async (_binding, ctx) => {
      if (++calls > 1) return { kind: 'model-allow' };
      ctx.onStage('reviewing');
      ctx.onModelCall({ callKey: 'ended', callSeq: 1 });
      ctx.onModelCallEnd({ callKey: 'ended', status: 'completed' });
      return work.promise;
    },
  });
  const first = request('s1', 'old');
  await waitFor(() => calls === 1, '模型已经退出');
  const [card] = runtime.pendingState('s1').entries;
  runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected' });
  assert.equal(await first, 'rejected');
  clock.advance(5501);
  await clock.tick();
  assert.equal(runtime.streamConcurrency().unconfirmedStreams, 0);
  assert.equal(runtime.stats().scheduler.running, 1);
  const next = request(sid, 'new');
  await waitFor(() => runtime.stats().scheduler.queued === 1, '等待非模型工作退出');
  assert.equal(calls, 1);
  work.resolve({ kind: 'model-allow' });
  assert.equal(await next, 'allowed-once');
  assert.equal(calls, 2);
  assert.equal((await runtime.traceRecord('s1', card.approvalId)).record.finalOutcome, 'rejected');
});

// ── ISS-691：供应商限流等待期间归还槽位，重试前重新取得 ──────────────────────

function iss691AllowChunks() {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '{"outcome":"allow","risk_level":"low"}' },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
}

function iss691Reviewer(llm) {
  return createReviewer({
    llm,
    services: {
      sessionQuery: { observeSession: async (id) => ({ header: { id }, events: [], cursor: -1 }) },
      sessionController: { page: async () => ({ records: [], hasMore: false }) },
    },
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd' }) },
    log: { warn: () => {} },
    streamExitWaitMs: 80,
  });
}

function iss691Llm({ pWaitMs, holdQ = false, holdRetry = false }) {
  const calls = [];
  let active = 0;
  let maxActive = 0;
  let pStarted = false;
  let qStarted = false;
  let pRetryStarted = false;
  let releaseQ;
  let releaseRetry;
  const qGate = new Promise((resolve) => { releaseQ = resolve; });
  const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
  const llm = {
    calls,
    get maxActive() { return maxActive; },
    get pStarted() { return pStarted; },
    get qStarted() { return qStarted; },
    get pRetryStarted() { return pRetryStarted; },
    releaseQ: () => releaseQ(),
    releaseRetry: () => releaseRetry(),
    listProviders: () => [{ id: 'p' }, { id: 'q' }],
    resolveModelInfo: async (provider, model) => ({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 100000 },
      defaultMaxTokens: 2048,
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
    }),
    stream(options) {
      const route = `${options.provider}/${options.model}`;
      calls.push(route);
      active += 1;
      maxActive = Math.max(maxActive, active);
      const pCalls = calls.filter((item) => item === 'p/reviewer').length;
      if (route === 'p/reviewer' && pCalls === 1) {
        pStarted = true;
        return (async function* rateLimited() {
          try {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: pWaitMs } } };
          } finally {
            active -= 1;
          }
        })();
      }
      if (route === 'p/reviewer' && pCalls === 2 && holdRetry === true) {
        pRetryStarted = true;
        return (async function* heldRetry() {
          try {
            yield { type: 'block-start', index: 0, blockType: 'text' };
            await retryGate;
            for (const chunk of iss691AllowChunks().slice(1)) yield chunk;
          } finally {
            active -= 1;
          }
        })();
      }
      if (route === 'q/healthy' && holdQ === true) {
        qStarted = true;
        return (async function* heldHealthy() {
          try {
            yield { type: 'block-start', index: 0, blockType: 'text' };
            await qGate;
            for (const chunk of iss691AllowChunks().slice(1)) yield chunk;
          } finally {
            active -= 1;
          }
        })();
      }
      if (route === 'q/healthy') qStarted = true;
      return (async function* allowStream() {
        try {
          for (const chunk of iss691AllowChunks()) yield chunk;
        } finally {
          active -= 1;
        }
      })();
    },
  };
  return attachHostPrepareCall(llm);
}

function iss691Setup(t, llm, { queueTimeoutMs = 2000, timeoutMs = 4000 } = {}) {
  const actual = iss691Reviewer(llm);
  return setupReal(t, {
    config: {
      reviewer: { model: 'p/reviewer', timeoutMs },
      concurrency: {
        max: 1,
        perSession: 1,
        queueTimeoutMs,
        models: [{ provider: 'p', model: 'reviewer', max: 1 }, { provider: 'q', model: 'healthy', max: 1 }],
      },
    },
    resolveRoute: async (binding) => (binding.callId.startsWith('c-healthy') || binding.callId.startsWith('c-hold')
      ? { provider: 'q', model: 'healthy', layer: 'session' }
      : { provider: 'p', model: 'reviewer', layer: 'global' }),
    review: actual.review,
  });
}

test('ISS-691 运行时：供应商等待期间释放三维槽位，同会话健康模型在等待中完成，重试重新取得槽位并只结算一次', async (t) => {
  const llm = iss691Llm({ pWaitMs: 500 });
  const env = iss691Setup(t, llm);
  let settledA = false;
  const runA = env.request('s1', 'c-wait').then((value) => { settledA = true; return value; });
  await waitFor(() => llm.pStarted && env.runtime.stats().scheduler.running === 0, '限流等待期间槽位已归还');
  assert.equal(settledA, false, '第一笔仍在等待重试');
  assert.equal(env.runtime.stats().scheduler.queued, 0);
  const outcomeB = await env.request('s1', 'c-healthy-during-wait');
  assert.equal(outcomeB, 'allowed-once', '健康模型取得释放出的全局与会话槽位并完成审查');
  assert.equal(settledA, false, '健康模型在等待期间完成，不需等第一笔重试');
  assert.deepEqual(llm.calls, ['p/reviewer', 'q/healthy'], '健康模型先于等待后的重试发起');
  assert.equal(env.runtime.stats().scheduler.running, 0, '健康模型结束后槽位再次归还');
  const outcomeA = await runA;
  assert.equal(outcomeA, 'allowed-once');
  await env.runtime.idle();
  assert.deepEqual(llm.calls, ['p/reviewer', 'q/healthy', 'p/reviewer'], '等待结束后重试仍走原路由');
  assert.ok(llm.maxActive <= 1, `全局并发 1 未被突破（实际峰值 ${llm.maxActive}）`);
  assert.equal(env.runtime.stats().scheduler.running, 0);
  assert.equal(env.runtime.stats().scheduler.queued, 0);
  const records = await env.runtime.traceRecords('s1');
  assert.equal(records.records.length, 2);
  const details = await Promise.all(records.records.map(async (row) => (await env.runtime.traceRecord('s1', row.approvalId)).record));
  assert.deepEqual(details.map((record) => record.callId).sort(), ['c-healthy-during-wait', 'c-wait']);
  const rowA = records.records.find((row, index) => details[index].callId === 'c-wait');
  assert.equal(rowA.finalOutcome, 'allowed-once');
  assert.equal(rowA.decisionSource, 'model');
  const detail = { record: details.find((record) => record.callId === 'c-wait') };
  assert.equal(detail.record.attempts, 2, '限流失败与成功后重试共两次尝试');
  assert.equal(detail.record.effort, 'none', '自动强度未变成 low');
  assert.equal(detail.record.actualProvider, 'p');
  assert.equal(detail.record.actualModel, 'reviewer');
  assert.equal(env.runtime.pendingState('s1').entries.length, 0, '两笔审批均只结算一次且无残留待决');
});

test('ISS-691 运行时：重试前重新取得的槽位仍在队列中等待，队列规则与单次审查预算继续生效', async (t) => {
  const llm = iss691Llm({ pWaitMs: 300, holdQ: true });
  const env = iss691Setup(t, llm);
  let settledA = false;
  const runA = env.request('s1', 'c-wait-queued').then((value) => { settledA = true; return value; });
  await waitFor(() => llm.pStarted && env.runtime.stats().scheduler.running === 0, '第一笔进入限流等待并释放槽位');
  let settledHold = false;
  const runHold = env.request('s1', 'c-hold-slot').then((value) => { settledHold = true; return value; });
  await waitFor(() => llm.qStarted && !settledHold, '健康模型持有唯一槽位');
  await waitFor(() => env.runtime.stats().scheduler.queued === 1, '等待结束的重试重新排队申请槽位');
  assert.ok(env.runtime.pendingState('s1').entries.some((entry) => entry.stage === 'queued'), '重试重新排队时卡片也回到排队阶段');
  assert.equal(settledA, false);
  assert.deepEqual(llm.calls, ['p/reviewer', 'q/healthy'], '槽位仍被占用时不发送重试请求');
  llm.releaseQ();
  assert.equal(await runHold, 'allowed-once');
  assert.equal(await runA, 'allowed-once');
  await env.runtime.idle();
  assert.deepEqual(llm.calls, ['p/reviewer', 'q/healthy', 'p/reviewer'], '槽位归还后重试才发起，路由不变');
  assert.ok(llm.maxActive <= 1, `排队期间并发未超限（实际峰值 ${llm.maxActive}）`);
  assert.equal(env.runtime.stats().scheduler.running, 0);
  assert.equal(env.runtime.stats().scheduler.queued, 0);
});

test('ISS-691 运行时：重试重新取得槽位后卡片回到模型审查并显示审查截止', async (t) => {
  const llm = iss691Llm({ pWaitMs: 300, holdRetry: true });
  const env = iss691Setup(t, llm);
  const run = env.request('s1', 'c-retry-card');
  try {
    await waitFor(() => llm.pRetryStarted, '重试流在途');
    const entry = env.runtime.pendingState('s1').entries.find((item) => item.callId === 'c-retry-card');
    assert.ok(entry !== undefined, '重试期间卡片仍可答');
    assert.equal(entry.stage, 'reviewing', '重取槽位后卡片回到模型审查阶段');
    assert.equal(entry.deadlineKind, 'review', '重试期间显示本次审查的截止');
    assert.equal(env.runtime.stats().scheduler.running, 1);
  } finally {
    llm.releaseRetry();
  }
  assert.equal(await run, 'allowed-once');
  await env.runtime.idle();
});

test('ISS-691 运行时：等待重试期间人工抢答立即结算并中止等待，之后不重试、不改判、不占槽位', async (t) => {
  const llm = iss691Llm({ pWaitMs: 500 });
  const env = iss691Setup(t, llm);
  let settledA = false;
  const runA = env.request('s1', 'c-wait-human').then((value) => { settledA = true; return value; });
  await waitFor(() => llm.pStarted && env.runtime.stats().scheduler.running === 0, '第一笔进入限流等待并释放槽位');
  const card = env.runtime.pendingState('s1').entries[0];
  assert.ok(card, '审查中卡片存在，可人工抢答');
  assert.equal(env.runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once', note: '人工先答' }).status, 'answered');
  assert.equal(await withBoundedWait(() => runA, 1000), 'allowed-once');
  assert.equal(settledA, true, '人工答复立即结算');
  await new Promise((resolve) => setTimeout(resolve, 700));
  await env.runtime.idle();
  assert.equal(llm.calls.length, 1, '等待被中止，之后没有重试调用');
  assert.deepEqual(llm.calls, ['p/reviewer']);
  assert.equal(env.runtime.stats().scheduler.running, 0);
  assert.equal(env.runtime.stats().scheduler.queued, 0);
  const row = (await env.runtime.traceRecords('s1')).records[0];
  const detail = await env.runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.callId, 'c-wait-human');
  assert.equal(row.finalOutcome, 'allowed-once');
  assert.equal(row.decisionSource, 'human');
  assert.equal(env.runtime.pendingState('s1').entries.length, 0);
});

test('ISS-691 运行时：重试重新取得槽位时排队超时按失败结束，不发送重试请求也不占槽位', async (t) => {
  const llm = iss691Llm({ pWaitMs: 200, holdQ: true });
  const env = iss691Setup(t, llm, { queueTimeoutMs: 80 });
  const runA = env.request('s1', 'c-wait-queue-timeout');
  await waitFor(() => llm.pStarted && env.runtime.stats().scheduler.running === 0, '第一笔进入限流等待并释放槽位');
  const runHold = env.request('s1', 'c-hold-timeout');
  await waitFor(() => llm.qStarted, '健康模型持有唯一槽位');
  const outcomeA = await withBoundedWait(() => runA, 2000);
  assert.equal(outcomeA, 'rejected', '重试前槽位排队超时按失败结束');
  assert.deepEqual(llm.calls, ['p/reviewer', 'q/healthy'], '排队超时后没有发送第二次模型请求');
  const records = await env.runtime.traceRecords('s1');
  const rows = records.records;
  const details = await Promise.all(rows.map(async (row) => (await env.runtime.traceRecord('s1', row.approvalId)).record));
  const rowA = rows.find((row, index) => details[index].callId === 'c-wait-queue-timeout');
  const recordA = details.find((record) => record.callId === 'c-wait-queue-timeout');
  assert.equal(rowA.finalOutcome, 'rejected');
  assert.equal(recordA.attempts, 1, '只完成一次实际模型尝试，重试在取得槽位前结束');
  assert.ok(['queue-timeout', 'review-failed'].includes(rowA.failureCategory), `失败类别 ${rowA.failureCategory}`);
  llm.releaseQ();
  assert.equal(await runHold, 'allowed-once');
  await env.runtime.idle();
  assert.equal((await env.runtime.traceRecords('s1')).records.length, 2, '两笔审批各结算一次');
  assert.equal(env.runtime.stats().scheduler.running, 0);
  assert.equal(env.runtime.stats().scheduler.queued, 0);
});
