// runtime-v7-stream-registry.test.mjs — 进程级残留登记表、路由保留位、停用与重启用（design 第七/八版 §7.4、§8.5）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REVIEW_STREAM_PENDING_HOLD_MS, resetResidualRegistry } from '../lib/runtime/runtime.js';
import { fakeClock, harness } from './helpers/runtime-harness.mjs';

async function waitFor(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const ROUTE = { provider: 'p', model: 'm' };

function hangingModelReview(callKey = 'call-1') {
  let resolveReview;
  const promise = new Promise((resolve) => { resolveReview = resolve; });
  const state = { started: 0 };
  const review = (binding, ctx) => {
    state.started += 1;
    ctx?.onStage?.('reviewing');
    ctx?.onModelCall?.({ callKey, provider: ROUTE.provider, model: ROUTE.model, attempt: 1 });
    return promise;
  };
  return { review, resolve: resolveReview, state };
}

test('停用转存的路由保留位扣除同路由新实例的准入容量；确认退出只释放保留位、不写残留', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  const firstReview = hangingModelReview('call-route-1');
  const first = harness({
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    records: false,
    config: { concurrency: { max: 2, perSession: 2, models: [{ provider: 'p', model: 'm', max: 1 }], queueTimeoutMs: 60000 } },
    resolveRoute: async () => ROUTE,
    review: firstReview.review,
  });
  t.after(async () => {
    await second.runtime.stop();
    resetResidualRegistry();
    second.cleanup();
  });
  const pending = first.request('s1', 'c-old');
  await waitFor(() => firstReview.state.started === 1, '旧实例开始审查');
  const stopping = first.runtime.stop();
  // 转存必须在 stop() 的第一个 await 之前同步完成：不 await 停用返回即可看到保留位。
  assert.deepEqual(first.runtime.streamConcurrency().reservedSlots, [{ provider: 'p', model: 'm', count: 1 }], '停用开始时已同步转存保留位');
  assert.equal(first.runtime.streamConcurrency().reservedByRoute['p/m'], 1);
  const stopped = await stopping;
  assert.deepEqual(stopped.reservedSlots, [{ provider: 'p', model: 'm', count: 1 }], '停用报告单列路由保留位');
  assert.equal(stopped.pendingReviews.length, 1, '停用报告单列待决审查');
  assert.equal(stopped.pendingReviews[0].callKey, 'call-route-1');
  assert.equal(stopped.unconfirmedStreams, 0, '保留位不计入未确认数');
  assert.equal(stopped.residuals.length, 0, '保留位不写成残留');
  assert.equal(first.runtime.streamConcurrency().reservedByRoute['p/m'], 1);

  let secondCalls = 0;
  const second = harness({
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    records: false,
    config: { concurrency: { max: 2, perSession: 2, models: [{ provider: 'p', model: 'm', max: 1 }], queueTimeoutMs: 60000 } },
    resolveRoute: async () => ROUTE,
    review: async (binding, ctx) => {
      secondCalls += 1;
      ctx?.onStage?.('reviewing');
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: 'ok', provider: 'p', model: 'm' };
    },
  });
  const secondPending = second.request('s2', 'c-new');
  await waitFor(() => second.runtime.pendingState('s2').entries.length === 1, '新请求进入既有等待队列');
  assert.equal(second.runtime.pendingState('s2').entries[0].stage, 'queued', '保留位占满同路由容量，新请求排队');
  assert.equal(secondCalls, 0, '保留位期间不发起同路由新审查');
  assert.deepEqual(second.runtime.streamConcurrency().reservedSlots, [{ provider: 'p', model: 'm', count: 1 }]);

  // 旧任务确认退出（没有 streamExit）：只释放保留位，不登记残留、不写 streamExit。
  firstReview.resolve({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: 'old', provider: 'p', model: 'm' });
  await waitFor(() => secondCalls === 1, '保留位释放后唤醒新实例等待队列');
  assert.equal(await secondPending, 'allowed-once');
  assert.equal(second.runtime.streamConcurrency().unconfirmedStreams, 0, '确认退出不产生残留');
  assert.deepEqual(second.runtime.streamConcurrency().reservedSlots, []);
  await pending;
  first.cleanup();
});

test('停用后旧任务返回未确认退出：同一同步步骤登记残留并释放保留位，迟到退出只记一次', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  let resolveExitWait;
  const exitWait = new Promise((resolve) => { resolveExitWait = resolve; });
  const firstReview = hangingModelReview('call-route-2');
  const first = harness({
    clock,
    sessions: ['s1'],
    records: false,
    config: { concurrency: { max: 2, perSession: 2, models: [{ provider: 'p', model: 'm', max: 2 }], queueTimeoutMs: 60000 } },
    resolveRoute: async () => ROUTE,
    review: firstReview.review,
  });
  const pending = first.request('s1', 'c-old-2');
  await waitFor(() => firstReview.state.started === 1, '旧实例开始审查');
  const stopped = await first.runtime.stop();
  assert.equal(stopped.reservedSlots[0].count, 1);

  const second = harness({
    clock,
    sessions: ['s1'],
    records: false,
    config: { concurrency: { max: 2, perSession: 2, models: [{ provider: 'p', model: 'm', max: 2 }], queueTimeoutMs: 60000 } },
    resolveRoute: async () => ROUTE,
    review: async () => ({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: 'ok', provider: 'p', model: 'm' }),
  });
  t.after(async () => {
    await second.runtime.stop();
    resetResidualRegistry();
    second.cleanup();
  });
  // 旧任务返回：模型流未确认退出，带可等待的退出路径；先登记加一、判熔断，再释放保留位。
  firstReview.resolve({
    kind: 'timeout',
    reason: 'review timeout',
    streamExit: { status: 'unconfirmed', waitedMs: 1500 },
    streamExitWait: exitWait,
    streamCallId: 'call-route-2',
    provider: 'p',
    model: 'm',
    stage: 'reviewing',
  });
  await waitFor(() => second.runtime.streamConcurrency().unconfirmedStreams === 1, '残留计数加一');
  const concurrency = second.runtime.streamConcurrency();
  assert.deepEqual(concurrency.reservedSlots, [], '成为残留后同一同步步骤释放保留位');
  assert.equal(concurrency.unconfirmedStreams, 1);
  assert.equal(concurrency.unconfirmedStreamsOverflowed, 0);
  const residual = second.runtime.residualStreams().find((entry) => entry.residualId !== undefined);
  assert.ok(residual, '残留登记项在案');
  assert.equal(residual.callKey, 'call-route-2');
  assert.equal(residual.exitPath, 'window-elapsed');
  assert.equal(residual.waitResult, 'pending');
  assert.equal(second.runtime.residualStreams().filter((entry) => entry.kind === 'stream').length, 1, '同一实际调用只登记一次');

  resolveExitWait({ status: 'returned', waitedMs: 2400, lateChunksDropped: 1 });
  await waitFor(() => second.runtime.streamConcurrency().unconfirmedStreams === 0, '迟到退出后计数减一');
  assert.deepEqual(second.runtime.streamConcurrency().reservedSlots, []);
  await pending;
  first.cleanup();
});

test('残留出口独立交付：审计确认未追加重试成功，连续三次失败记 failed attempts=3，记录行照常写入', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  let resolveExitWait;
  const exitWait = new Promise((resolve) => { resolveExitWait = resolve; });
  const firstReview = hangingModelReview('call-route-audit');
  const first = harness({
    clock,
    sessions: ['s1'],
    records: false,
    config: { concurrency: { max: 2, perSession: 2, models: [{ provider: 'p', model: 'm', max: 2 }], queueTimeoutMs: 60000 } },
    resolveRoute: async () => ROUTE,
    review: firstReview.review,
  });
  const pending = first.request('s1', 'c-old-audit');
  await waitFor(() => firstReview.state.started === 1, '旧实例开始审查');
  await first.runtime.stop();

  const delivered = [];
  const attempts = { unconfirmed: 0, exitedLate: 0 };
  const writeAudit = (line) => {
    if (line.includes('action=stream-exit-unconfirmed')) {
      attempts.unconfirmed += 1;
      return { bytesWritten: 0 };
    }
    if (line.includes('action=stream-exited-late')) {
      attempts.exitedLate += 1;
      if (attempts.exitedLate === 1) return { bytesWritten: 0 };
      delivered.push(line);
      return { bytesWritten: Buffer.byteLength(`${line}\n`, 'utf8') };
    }
    delivered.push(line);
    return { bytesWritten: Buffer.byteLength(`${line}\n`, 'utf8') };
  };
  const second = harness({
    clock,
    sessions: ['s1'],
    records: true,
    config: { concurrency: { max: 2, perSession: 2, models: [{ provider: 'p', model: 'm', max: 2 }], queueTimeoutMs: 60000 } },
    resolveRoute: async () => ROUTE,
    review: async () => ({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: 'ok', provider: 'p', model: 'm' }),
    writeAudit,
  });
  t.after(async () => {
    await second.runtime.stop();
    resetResidualRegistry();
    second.cleanup();
    first.cleanup();
  });
  firstReview.resolve({
    kind: 'timeout',
    reason: 'review timeout',
    streamExit: { status: 'unconfirmed', waitedMs: 1500 },
    streamExitWait: exitWait,
    streamCallId: 'call-route-audit',
    provider: 'p',
    model: 'm',
    stage: 'reviewing',
  });
  await waitFor(() => second.runtime.streamConcurrency().unconfirmedStreams === 1, '残留登记');
  await waitFor(() => second.runtime.deliveryState().failures.some((failure) => failure.outlet === 'audit'
    && failure.eventKind === 'stream-exit-unconfirmed'), '初始审计三次失败进入失败摘要');
  const failed = second.runtime.deliveryState().failures.find((failure) => failure.outlet === 'audit' && failure.eventKind === 'stream-exit-unconfirmed');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.attempts, 3);
  assert.equal(attempts.unconfirmed, 3, '确认未追加共尝试三次');
  assert.equal(delivered.filter((line) => line.includes('action=stream-exit-unconfirmed')).length, 0, '三次失败不写出审计行');

  resolveExitWait({ status: 'returned', waitedMs: 2400, lateChunksDropped: 1 });
  await waitFor(() => second.runtime.streamConcurrency().unconfirmedStreams === 0, '迟到退出');
  await waitFor(() => second.runtime.deliveryState().events.length === 0, '出口交付到终态');
  assert.equal(attempts.exitedLate, 2, '退出审计首次确认未追加、第二次成功');
  assert.equal(delivered.filter((line) => line.includes('action=stream-exited-late')).length, 1, '只写出一条完整退出审计');
  assert.equal(second.runtime.deliveryState().fileWriters.length, 0, '文件写队列空闲');
});

test('停用报告列出未交付事件与出口状态，不把保留位写成残留', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  let resolveReview;
  const promise = new Promise((resolve) => { resolveReview = resolve; });
  const first = harness({
    clock,
    sessions: ['s1'],
    records: false,
    config: { concurrency: { max: 2, perSession: 2, queueTimeoutMs: 60000 } },
    review: (binding, ctx) => {
      ctx?.onStage?.('reviewing');
      ctx?.onModelCall?.({ callKey: 'call-pending', provider: 'p', model: 'm', attempt: 1 });
      return promise;
    },
  });
  const pending = first.request('s1', 'c-pending');
  await waitFor(() => first.runtime.pendingState('s1').entries.length === 1, '审查中');
  await first.runtime.stop();
  const report = await first.runtime.stop();
  assert.equal(report.reservedSlots.length, 1);
  assert.equal(report.pendingReviews.length, 1);
  assert.equal(report.residuals.length, 0);
  assert.ok(Array.isArray(report.residualEvents));
  assert.ok(Array.isArray(report.deliveryFailures));
  assert.ok(Array.isArray(report.fileWriters));
  resolveReview({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: 'late' });
  await pending;
  first.cleanup();
  resetResidualRegistry();
});
