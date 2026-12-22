// runtime-v7-stream-registry.test.mjs — 进程级残留登记表、路由保留位、停用与重启用（design §7.1、§7.4、§8.5、§13.3）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { redactText } from '../lib/runtime/redact.js';
import { REVIEW_STREAM_PENDING_HOLD_MS } from '../lib/runtime/runtime.js';
import { fakeClock, harness as baseHarness } from './helpers/runtime-harness.mjs';

const REGISTRY_KEY = Symbol.for('approve-for-me.stream-residual-registry');
/** 本文件验证跨实例共享的进程级登记表：同一用例内先后建立的装置共用这一作用域，收尾由 harness 清理。 */
const SHARED_SCOPE = {};
const harness = (options = {}) => baseHarness({ ...options, registryScope: SHARED_SCOPE });
/** 清空本文件共享作用域里的登记表（等价生产进程重启）；不切换测试装置的作用域。 */
const resetResidualRegistry = () => {
  delete SHARED_SCOPE[REGISTRY_KEY];
};

async function waitFor(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const ROUTE = { provider: 'p', model: 'm' };

test('520 次退出与跨实例重复回调：只保留未确认调用和未交付事件的键', async (t) => {
  resetResidualRegistry();
  const long = Promise.withResolvers();
  const paused = Promise.withResolvers();
  const actions = [];
  let seq = 0;
  let firstEnd;
  const create = () => harness({
    sessions: ['s1'], resolveRoute: async () => ROUTE,
    config: configOf(2, 1, [{ ...ROUTE, max: 2 }]),
    writeAudit: async (line) => {
      const action = /action=(stream-exit-unconfirmed|stream-exited-late|route-suspended|route-resumed) /u.exec(line)?.[1];
      if (!action) return;
      actions.push(action);
      if (actions.length === 1) await paused.promise;
    },
    review: (_, ctx) => {
      const n = seq++;
      const callKey = `loop:${n}`;
      ctx.onModelCall({ ...ROUTE, callKey, callSeq: 1 });
      if (n === 1) firstEnd = () => ctx.onModelCallEnd({ callKey, status: 'returned' });
      return { ...ROUTE, kind: 'failure', streamCallId: callKey, streamExit: { status: 'unconfirmed', waitedMs: 1 },
        streamExitWait: n === 0 ? long.promise : Promise.resolve({ status: 'returned', waitedMs: 2 }) };
    },
  });
  let h = create();
  t.after(async () => { paused.resolve(); long.resolve({ status: 'returned' }); await h.runtime.stop(); h.cleanup(); resetResidualRegistry(); });
  await h.request('s1', 'long');
  await waitFor(() => SHARED_SCOPE[REGISTRY_KEY] !== undefined, '登记表建立');
  const registry = SHARED_SCOPE[REGISTRY_KEY];
  for (let n = 1; n <= 520; n += 1) {
    await h.request('s1', `short-${n}`);
    await waitFor(() => registry.pending.size === 1 && registry.deliveries.length === (n === 1 ? 5 : 0), '短调用退出');
    if (n === 1) {
      assert.equal(registry.eventKeys.size, 5);
      paused.resolve();
      await waitFor(() => registry.deliveries.length === 0, '首个出口恢复');
    }
    if (n === 260) {
      await h.runtime.stop();
      h = create();
    }
    assert.equal(registry.callKeys.size, 1);
    assert.equal(registry.eventKeys.size, 0);
    assert.equal(h.runtime.streamConcurrency().unconfirmedStreams, 1);
  }
  firstEnd();
  firstEnd();
  assert.equal(h.runtime.streamConcurrency().unconfirmedStreams, 1);
  long.resolve({ status: 'returned', waitedMs: 3000 });
  await waitFor(() => registry.pending.size === 0 && registry.deliveries.length === 0, '最后一笔确认退出');
  assert.equal(registry.callKeys.size, 0);
  assert.equal(registry.eventKeys.size, 0);
  assert.equal(registry.seen?.size ?? 0, 0);
  assert.deepEqual(actions, ['stream-exit-unconfirmed', ...Array.from({ length: 520 }, () => [
    'stream-exit-unconfirmed', 'route-suspended', 'stream-exited-late', 'route-resumed',
  ]).flat(), 'stream-exited-late']);
});

const readSessionRows = async (h, id) => (await fs.readFile(join(h.recordsDir, `${id}.jsonl`), 'utf8')).trim().split('\n').map(JSON.parse);

test('取消同步触发审查返回：结算后按顺序写出登记与迟到退出，保留取消结果', async (t) => {
  resetResidualRegistry();
  const started = Promise.withResolvers();
  const controller = new AbortController();
  const h = harness({
    records: true, sessions: ['s1'], resolveRoute: async () => ROUTE,
    review: (_, ctx) => {
      ctx.onStage('reviewing');
      ctx.onModelCall({ ...ROUTE, callKey: 'call1', callSeq: 1 });
      started.resolve();
      return new Promise((resolve) => ctx.signal.addEventListener('abort', () => resolve({
        kind: 'failure', ...ROUTE, streamCallId: 'call1', streamExit: { status: 'unconfirmed', waitedMs: 0 },
        streamExitWait: Promise.resolve({ status: 'returned', waitedMs: 1 }),
      }), { once: true }));
    },
  });
  t.after(async () => { await h.runtime.stop(); h.cleanup(); resetResidualRegistry(); });
  const request = h.request('s1', 'cancel', { extra: { signal: controller.signal } });
  await started.promise;
  controller.abort();
  const outcome = await request;
  await waitFor(() => h.auditLines.some((line) => line.includes('action=stream-exited-late')), '收到退出确认');
  await waitFor(() => h.runtime.deliveryState().events.length === 0, '两个出口交付完成');
  await h.runtime.idle();
  const rows = await readSessionRows(h, 's1');
  assert.deepEqual(rows.map((row) => row.streamExit?.status ?? row.kind), ['review', 'settle', 'unconfirmed', 'exited-late']);
  assert.ok(rows[2].residualId && rows[2].residualId === rows[3].residualId);
  assert.ok(rows.slice(1).every((row) => row.finalOutcome === outcome));
});

for (const held of ['audit', 'record']) {
  test(`残留交付：暂停 ${held} 出口不阻塞另一出口，异步脱敏不改变顺序`, async (t) => {
    resetResidualRegistry();
    const gate = Promise.withResolvers();
    const exits = [Promise.withResolvers(), Promise.withResolvers()];
    const actions = [];
    const records = [];
    let index = 0;
    const h = harness({
      sessions: ['s1', 's2'], records: true, resolveRoute: async () => ROUTE,
      presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
      config: { ...configOf(2, 1, [{ ...ROUTE, max: 2 }]), context: { redactPatterns: ['SYNTHETIC'] } },
      redact: redactText,
      fs: { ...fs, async appendFile(path, data) {
        const row = JSON.parse(String(data));
        if (row.streamExit) {
          records.push(`${row.sessionId}:${row.streamExit.status}`);
          if (held === 'record' && records.length === 1) await gate.promise;
        }
        return fs.appendFile(path, data);
      } },
      writeAudit: async (line) => {
        const action = /action=(stream-exit-unconfirmed|stream-exited-late|route-suspended|route-resumed)/u.exec(line)?.[1];
        if (!action) return;
        actions.push(action);
        if (held === 'audit' && actions.length === 1) await gate.promise;
      },
      review: (_, ctx) => {
        const callKey = `call-${index}`;
        ctx.onStage('reviewing');
        ctx.onModelCall({ ...ROUTE, callKey, callSeq: 1 });
        return { kind: 'failure', ...ROUTE, streamCallId: callKey, streamExit: { status: 'unconfirmed', waitedMs: 1 }, streamExitWait: exits[index++].promise };
      },
    });
    t.after(async () => { gate.resolve(); await h.runtime.stop(); h.cleanup(); resetResidualRegistry(); });
    await h.request('s1', 'a');
    await h.request('s2', 'b');
    assert.equal(index, 2);
    assert.equal(h.runtime.streamConcurrency().unconfirmedStreams, 2);
    for (const exit of exits) exit.resolve({ status: 'returned', waitedMs: 2 });
    await waitFor(() => held === 'audit' ? records.length === 4 : actions.length === 6, '另一出口先交付');
    await waitFor(() => held === 'audit' ? actions.length > 0 : records.length > 0, '首个写者已进入暂停点');
    const waiting = h.runtime.deliveryState().events;
    const key = held === 'audit' ? 'auditState' : 'recordState';
    assert.equal(waiting.filter((event) => event[key] === 'writing').length, 1);
    assert.ok(waiting.some((event) => event[key] === 'pending'));
    gate.resolve();
    await waitFor(() => h.runtime.deliveryState().events.length === 0, '交付完成');
    assert.deepEqual(actions, ['stream-exit-unconfirmed', 'stream-exit-unconfirmed', 'route-suspended', 'stream-exited-late', 'route-resumed', 'stream-exited-late']);
    assert.deepEqual(records, ['s1:unconfirmed', 's2:unconfirmed', 's1:exited-late', 's2:exited-late']);
    assert.deepEqual(h.runtime.deliveryState().failures, []);
  });
}

/**
 * 挂起的审查替身：越过模型发起点（上报调用键与调用号）后不返回，由测试决定何时、以什么结论返回。
 * `onStage('reviewing')` 让时间线停在模型阶段，与真实端口在发起模型调用时的阶段一致。
 */
function hangingModelReview(callKey = 'call-1', callSeq = 1) {
  const resolvers = [];
  const state = { started: 0 };
  const review = (binding, ctx) => {
    state.started += 1;
    ctx?.onStage?.('reviewing');
    ctx?.onModelCall?.({ callKey: `${callKey}:${state.started}`, callSeq, provider: ROUTE.provider, model: ROUTE.model, attempt: 1 });
    return new Promise((resolve) => { resolvers.push(resolve); });
  };
  return { review, resolvers, state };
}

/**
 * 模拟插件顶层 disposer 的停用顺序：先同步转存在途路由位，再 `await lifecycle.stop(...)`；
 * 用一个挂起的停用钩子让旧实例停在 `lifecycle.stop` 里（宿主此时已允许重新启用新实例）。
 */
function parkInLifecycleStop(instance) {
  let releaseHook;
  instance.lifecycle.onStop(() => new Promise((resolve) => { releaseHook = resolve; }));
  const transferred = instance.runtime.reserveInFlightRouteSlotsSync();
  const parked = instance.lifecycle.stop('plugin disposed');
  return { transferred, parked, release: () => releaseHook() };
}

const configOf = (max, perTask, models) => ({ concurrency: { max, perTask, models } });
const quickReview = async () => ({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: 'ok', provider: ROUTE.provider, model: ROUTE.model });

test('停用转存的路由保留位扣除同路由新实例的准入容量；确认退出只释放保留位、不写残留', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  const firstReview = hangingModelReview('call-route');
  const first = harness({
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    records: false,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 1 }]),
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
  const transferred = first.runtime.streamConcurrency();
  assert.equal(transferred.reservedSlots.length, 1, '停用开始时已同步转存保留位');
  assert.equal(transferred.reservedSlots[0].provider, 'p');
  assert.equal(transferred.reservedSlots[0].model, 'm');
  assert.equal(transferred.reservedSlots[0].count, 1);
  assert.equal(transferred.reservedSlots[0].admittedCap, 1, '保留位带取得路由位时该路由的有效上限');
  assert.equal(transferred.reservedSlots[0].reservations[0].sessionId, 's1');
  assert.equal(transferred.globalReserved, 1, '全局层扣除 1');
  assert.deepEqual(transferred.taskReserved, { s1: 1 }, '任务层按任务键扣除（任务键＝根会话或自身会话）');
  assert.deepEqual(transferred.capMax, [{ provider: 'p', model: 'm', capMax: 1 }], 'CapMax_R 取相关条目所带上限');
  assert.equal(transferred.unconfirmedStreams, 0, '保留位不计入未确认数');
  assert.equal(first.runtime.streamConcurrency().reservedByRoute['p/m'], 1);
  const stopped = await stopping;
  assert.equal(stopped.reservedSlots.length, 1, '停用报告单列路由保留位');
  assert.equal(stopped.globalReserved, 1);
  assert.equal(stopped.pendingReviews.length, 1, '停用报告单列待决审查');
  assert.equal(stopped.pendingReviews[0].callKey, 'call-route:1');
  assert.equal(stopped.pendingReviews[0].callSeq, 1);
  assert.equal(stopped.pendingReviews[0].admittedCap, 1);
  assert.equal(stopped.pendingReviews[0].status, 'reserved');
  assert.equal(typeof stopped.pendingReviews[0].reservationId, 'string');
  assert.equal(stopped.unconfirmedStreams, 0, '保留位不计入未确认数');
  assert.equal(stopped.residuals.length, 0, '保留位不写成残留');
  assert.equal(first.runtime.streamConcurrency().reservedByRoute['p/m'], 1);

  let secondCalls = 0;
  const second = harness({
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    records: false,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 1 }]),
    resolveRoute: async () => ROUTE,
    review: async (binding, ctx) => {
      secondCalls += 1;
      ctx?.onStage?.('reviewing');
      return quickReview();
    },
  });
  const secondPending = second.request('s2', 'c-new');
  await waitFor(() => second.runtime.pendingState('s2').entries.length === 1, '新请求进入既有等待队列');
  assert.equal(second.runtime.pendingState('s2').entries[0].stage, 'queued', '保留位占满同路由容量，新请求排队');
  assert.equal(secondCalls, 0, '保留位期间不发起同路由新审查');
  assert.equal(second.runtime.streamConcurrency().reservedSlots[0].count, 1);
  // 登记表快照不经运行时实例也能读到（装配层与清扫程序直接读）。
  const snapshot = SHARED_SCOPE[REGISTRY_KEY].snapshot();
  assert.equal(snapshot.globalReserved, 1);
  assert.deepEqual(snapshot.capMax, [{ provider: 'p', model: 'm', capMax: 1 }]);
  assert.equal(snapshot.pendingReviews.length, 1);

  // 旧任务确认退出（没有 streamExit）：只释放保留位，不登记残留、不写 streamExit。
  firstReview.resolvers[0]({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: 'old', provider: 'p', model: 'm' });
  await waitFor(() => secondCalls === 1, '保留位释放后唤醒新实例等待队列');
  assert.equal(await secondPending, 'allowed-once');
  assert.equal(second.runtime.streamConcurrency().unconfirmedStreams, 0, '确认退出不产生残留');
  assert.deepEqual(second.runtime.streamConcurrency().reservedSlots, []);
  assert.deepEqual(second.runtime.streamConcurrency().capMax, [], '相关条目清空后不再列出 CapMax_R');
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
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 2 }]),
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
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 2 }]),
    resolveRoute: async () => ROUTE,
    review: quickReview,
  });
  t.after(async () => {
    await second.runtime.stop();
    resetResidualRegistry();
    second.cleanup();
  });
  // 旧任务返回：模型流未确认退出，带可等待的退出路径；先登记加一、判熔断，再释放保留位。
  firstReview.resolvers[0]({
    kind: 'timeout',
    reason: 'review timeout',
    streamExit: { status: 'unconfirmed', waitedMs: 1500 },
    streamExitWait: exitWait,
    streamCallId: 'call-route-2:1',
    provider: 'p',
    model: 'm',
    stage: 'reviewing',
  });
  await waitFor(() => second.runtime.streamConcurrency().unconfirmedStreams === 1, '残留计数加一');
  const concurrency = second.runtime.streamConcurrency();
  assert.deepEqual(concurrency.reservedSlots, [], '成为残留后同一同步步骤释放保留位');
  assert.equal(concurrency.globalReserved, 0);
  assert.equal(concurrency.unconfirmedStreams, 1);
  assert.equal(concurrency.unconfirmedStreamsOverflowed, 0);
  // 残留条目沿用保留位的 admittedCap：CapMax_R 在保留位换成残留后不变。
  assert.deepEqual(concurrency.capMax, [{ provider: 'p', model: 'm', capMax: 2 }]);
  const residual = second.runtime.residualStreams().find((entry) => entry.residualId !== undefined);
  assert.ok(residual, '残留登记项在案');
  assert.equal(residual.callKey, 'call-route-2:1');
  assert.equal(residual.callSeq, 1);
  assert.equal(residual.admittedCap, 2);
  assert.equal(residual.exitPath, 'window-elapsed');
  assert.equal(residual.waitResult, 'pending');
  assert.deepEqual(residual.stream.wait, { status: 'pending', waitedMs: 1500, waitPath: 'waitable', lateChunksDropped: 0 }, '停用摘要带嵌套 stream.wait 形状');
  assert.equal(second.runtime.residualStreams().filter((entry) => entry.kind === 'stream').length, 1, '同一实际调用只登记一次');

  resolveExitWait({ status: 'returned', waitedMs: 2400, lateChunksDropped: 1 });
  await waitFor(() => second.runtime.streamConcurrency().unconfirmedStreams === 0, '迟到退出后计数减一');
  assert.deepEqual(second.runtime.streamConcurrency().reservedSlots, []);
  assert.deepEqual(second.runtime.streamConcurrency().capMax, [], '条目退出后 CapMax_R 归零');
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
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 2 }]),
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
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 2 }]),
    resolveRoute: async () => ROUTE,
    review: quickReview,
    writeAudit,
  });
  t.after(async () => {
    await second.runtime.stop();
    resetResidualRegistry();
    second.cleanup();
    first.cleanup();
  });
  firstReview.resolvers[0]({
    kind: 'timeout',
    reason: 'review timeout',
    streamExit: { status: 'unconfirmed', waitedMs: 1500 },
    streamExitWait: exitWait,
    streamCallId: 'call-route-audit:1',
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
  await waitFor(() => second.runtime.deliveryState().fileWriters.length === 0, '文件写队列空闲');
  await pending;
});

test('停用报告列出未交付事件与出口状态，不把保留位写成残留', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  const firstReview = hangingModelReview('call-pending');
  const first = harness({
    clock,
    sessions: ['s1'],
    records: false,
    config: configOf(2, 2, []),
    review: firstReview.review,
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
  firstReview.resolvers[0]({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: 'late' });
  await pending;
  first.cleanup();
  resetResidualRegistry();
});

test('顶层 disposer 同步入口：旧实例停在 lifecycle.stop 时新实例首次准入已扣除保留位；重复调用幂等，确认退出只释放不加一', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  const firstReview = hangingModelReview('call-park');
  const first = harness({
    clock,
    sessions: ['s1'],
    records: false,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 1 }]),
    resolveRoute: async () => ROUTE,
    review: firstReview.review,
  });
  t.after(async () => {
    firstReview.resolvers[0]?.(await quickReview());
    await second.runtime.stop();
    parked.release();
    await parkedTask;
    resetResidualRegistry();
    second.cleanup();
    first.cleanup();
  });
  const pending = first.request('s1', 'c-park');
  await waitFor(() => firstReview.state.started === 1, '旧实例开始审查');
  const parked = parkInLifecycleStop(first);
  const parkedTask = parked.parked;
  assert.equal(parked.transferred, 1, '同步入口返回转存后的保留位总数');
  // lifecycle.stop 已中止信号：停用触发的 cancelled 结算创建占位并回填起点；旧实例停在钩子里，runtime.stop() 尚未运行。
  await clock.tick();
  let concurrency = first.runtime.streamConcurrency();
  assert.equal(concurrency.reservedSlots[0]?.count, 1, '保留位仍在');
  assert.equal(concurrency.pendingReviews[0].callKey, 'call-park:1', '条目带当前在等的调用');
  assert.equal(concurrency.pendingReviews[0].sessionId, 's1');
  assert.equal(concurrency.unconfirmedStreams, 0);
  // 再补写转存一次（runtime.stop 稍后也会调用）：按 reservationId 幂等，不重复占用。
  assert.equal(first.runtime.reserveInFlightRouteSlotsSync(), 1);
  assert.equal(first.runtime.streamConcurrency().reservedSlots[0].count, 1);

  let secondCalls = 0;
  const second = harness({
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    records: false,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 1 }]),
    resolveRoute: async () => ROUTE,
    review: async (binding, ctx) => {
      secondCalls += 1;
      ctx?.onStage?.('reviewing');
      return quickReview();
    },
  });
  const secondPending = second.request('s2', 'c-after-park');
  await waitFor(() => second.runtime.pendingState('s2').entries.length === 1, '新实例首次准入');
  assert.equal(second.runtime.pendingState('s2').entries[0].stage, 'queued', '新实例第一次准入核对已扣掉旧实例的保留位');
  assert.equal(secondCalls, 0);
  assert.equal(second.runtime.stats().scheduler.running, 0);
  concurrency = second.runtime.streamConcurrency();
  assert.equal(concurrency.reservedSlots[0].count, 1);
  assert.equal(concurrency.globalReserved, 1);

  // 旧任务确认退出：只释放保留位，不登记残留（加一从未发生）。
  firstReview.resolvers[0]({ kind: 'cancelled', reason: 'stopped' });
  await waitFor(() => secondCalls === 1, '释放后唤醒新实例队列');
  assert.equal(await secondPending, 'allowed-once');
  concurrency = second.runtime.streamConcurrency();
  assert.deepEqual(concurrency.reservedSlots, []);
  assert.deepEqual(concurrency.pendingReviews, []);
  assert.equal(concurrency.globalReserved, 0);
  assert.equal(concurrency.unconfirmedStreams, 0, '确认退出不加一');
  await pending;
});

test('配置收紧：收紧前取得位的在途审查转存后不被抢占，CapMax_R 取条目所带上限；释放前新实例只能排队', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  const firstReview = hangingModelReview('call-tighten');
  const first = harness({
    clock,
    sessions: ['s1', 's2', 's3', 's4'],
    presets: new Map(['s1', 's2', 's3', 's4'].map((id) => [id, 'auto-approve'])),
    records: false,
    config: configOf(4, 4, [{ provider: 'p', model: 'm', max: 4 }]),
    resolveRoute: async () => ROUTE,
    review: firstReview.review,
  });
  t.after(async () => {
    for (const resolve of firstReview.resolvers) resolve({ kind: 'cancelled', reason: 'stopped' });
    await second.runtime.stop();
    parked.release();
    await parkedTask;
    resetResidualRegistry();
    second.cleanup();
    first.cleanup();
  });
  const pendings = ['c1', 'c2', 'c3', 'c4'].map((callId, index) => first.request(`s${index + 1}`, callId));
  await waitFor(() => firstReview.state.started === 4, '四笔在途');
  assert.equal(first.runtime.stats().scheduler.running, 4);
  const parked = parkInLifecycleStop(first);
  const parkedTask = parked.parked;
  assert.equal(parked.transferred, 4);
  let concurrency = first.runtime.streamConcurrency();
  assert.equal(concurrency.reservedSlots[0].count, 4);
  assert.ok(concurrency.pendingReviews.every((entry) => entry.admittedCap === 4 && entry.status === 'reserved'), '四笔各带取得位时的有效上限 4');
  assert.deepEqual(concurrency.capMax, [{ provider: 'p', model: 'm', capMax: 4 }]);
  assert.equal(first.runtime.stats().scheduler.running, 0, '旧实例的执行位随转存归还，三层占用改由保留位持有');

  // 收紧后再启用：路由 2、全局 4；四笔保留位占满全局（4＋在途 0 不低于 4），保留位不被抢占，仍在等旧任务返回。
  let secondCalls = 0;
  const second = harness({
    clock,
    sessions: ['s1', 's2', 's3', 's4'],
    presets: new Map(['s1', 's2', 's3', 's4'].map((id) => [id, 'auto-approve'])),
    records: false,
    config: configOf(4, 4, [{ provider: 'p', model: 'm', max: 2 }]),
    resolveRoute: async () => ROUTE,
    review: async (binding, ctx) => {
      secondCalls += 1;
      ctx?.onStage?.('reviewing');
      return quickReview();
    },
  });
  const queued = second.request('s1', 'c-tight');
  await waitFor(() => second.runtime.pendingState('s1').entries.length === 1, '新请求进入队列');
  assert.equal(second.runtime.pendingState('s1').entries[0].stage, 'queued', '四笔保留位占满全局容量：即使路由有余也不准入');
  concurrency = second.runtime.streamConcurrency();
  assert.equal(concurrency.reservedSlots[0].count, 4, '保留位未被抢占');
  assert.equal(concurrency.globalReserved, 4);
  assert.deepEqual(concurrency.capMax, [{ provider: 'p', model: 'm', capMax: 4 }], 'CapMax_R 仍是收紧前取得位时的上限');
  // 两笔旧任务确认退出：保留位减到 2；路由层 2 已满、全局仍为 0，继续排队。
  firstReview.resolvers[0]({ kind: 'cancelled' });
  firstReview.resolvers[1]({ kind: 'cancelled' });
  await waitFor(() => second.runtime.streamConcurrency().globalReserved === 2, '两笔释放');
  await clock.tick();
  assert.equal(secondCalls, 0);
  assert.equal(second.runtime.streamConcurrency().reservedSlots[0].count, 2);
  // 路由层：保留位 2 占满收紧后的路由上限 2，新请求仍排队；再释放一笔后才进入。
  second.runtime.onConcurrencyChanged();
  await clock.tick();
  assert.equal(secondCalls, 0, '路由 2 被两笔保留位占满');
  firstReview.resolvers[2]({ kind: 'cancelled' });
  await waitFor(() => secondCalls === 1, '保留位降到路由上限以下后进入');
  assert.equal(await queued, 'allowed-once');
  concurrency = second.runtime.streamConcurrency();
  assert.equal(concurrency.reservedSlots[0].count, 1);
  assert.equal(concurrency.unconfirmedStreams, 0);
  await Promise.all(pendings);
});

test('跨路由与全局容量：路由 S 两笔在途转存后，路由 T 的新申请按全局层排队，S 自身容量不被 T 占用', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  const ROUTE_T = { provider: 'q', model: 'n' };
  const firstReview = hangingModelReview('call-s');
  const first = harness({
    clock,
    sessions: ['s1', 's2', 's3'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve'], ['s3', 'auto-approve']]),
    records: false,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 2 }, { provider: 'q', model: 'n', max: 2 }]),
    resolveRoute: async () => ROUTE,
    review: firstReview.review,
  });
  t.after(async () => {
    for (const resolve of firstReview.resolvers) resolve({ kind: 'cancelled', reason: 'stopped' });
    await second.runtime.stop();
    parked.release();
    await parkedTask;
    resetResidualRegistry();
    second.cleanup();
    first.cleanup();
  });
  const pendings = [first.request('s1', 'c-s1'), first.request('s2', 'c-s2')];
  await waitFor(() => firstReview.state.started === 2, 'S 两笔在途');
  const parked = parkInLifecycleStop(first);
  const parkedTask = parked.parked;
  assert.equal(parked.transferred, 2);
  let secondCalls = 0;
  const second = harness({
    clock,
    sessions: ['s1', 's2', 's3'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve'], ['s3', 'auto-approve']]),
    records: false,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 2 }, { provider: 'q', model: 'n', max: 2 }]),
    resolveRoute: async () => ROUTE_T,
    review: async (binding, ctx) => {
      secondCalls += 1;
      ctx?.onStage?.('reviewing');
      return { ...await quickReview(), provider: ROUTE_T.provider, model: ROUTE_T.model };
    },
  });
  const queued = second.request('s3', 'c-t1');
  await waitFor(() => second.runtime.pendingState('s3').entries.length === 1, 'T 的申请进入队列');
  assert.equal(second.runtime.pendingState('s3').entries[0].stage, 'queued', 'T 自身容量有余，但全局 2 被 S 的保留位占满');
  assert.equal(secondCalls, 0);
  let concurrency = second.runtime.streamConcurrency();
  assert.equal(concurrency.reservedByRoute['p/m'], 2);
  assert.equal(concurrency.reservedByRoute['q/n'], undefined, 'T 的路由层没有被 S 的保留位占用');
  assert.equal(concurrency.globalReserved, 2);
  // S 的一笔释放：全局余 1，T 进入；S 的另一笔保留位继续占着 S 的路由层 1。
  firstReview.resolvers[0]({ kind: 'cancelled' });
  await waitFor(() => secondCalls === 1, '全局层腾出名额后 T 进入');
  assert.equal(await queued, 'allowed-once');
  concurrency = second.runtime.streamConcurrency();
  assert.equal(concurrency.reservedByRoute['p/m'], 1);
  assert.equal(concurrency.globalReserved, 1);
  await Promise.all(pendings);
});

test('装配未结束时停用：转存实际名额但不登记模型残留，退出后唤醒新实例', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  let resolveReview;
  let launchedAfterStop = false;
  const first = harness({
    clock,
    sessions: ['s1'],
    records: false,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 1 }]),
    resolveRoute: async () => ROUTE,
    review: (binding, ctx) => new Promise((resolve) => {
      resolveReview = () => {
        // 与真实审查器的发起点同一规则：发起前核对停止信号，已停用就不再发起模型调用。
        if (ctx.signal.aborted) {
          resolve({ kind: 'cancelled', reason: 'stopped' });
          return;
        }
        launchedAfterStop = true;
        ctx.onModelCall({ callKey: 'late:1', callSeq: 1, provider: 'p', model: 'm', attempt: 1 });
        resolve({ kind: 'failure', reason: 'aborted', streamExit: { status: 'unconfirmed', waitedMs: 1500 }, streamExitWait: new Promise(() => {}) });
      };
    }),
  });
  t.after(async () => {
    await second.runtime.stop();
    parked.release();
    await parkedTask;
    resetResidualRegistry();
    second.cleanup();
    first.cleanup();
  });
  const pending = first.request('s1', 'c-no-launch');
  await waitFor(() => resolveReview !== undefined && first.runtime.stats().scheduler.running === 1, '取得执行位、停在发起点之前');
  const parked = parkInLifecycleStop(first);
  const parkedTask = parked.parked;
  assert.equal(parked.transferred, 1);
  let concurrency = first.runtime.streamConcurrency();
  assert.deepEqual(concurrency.pendingReviews[0].holdReasons, ['host-read']);
  assert.equal(concurrency.pendingReviews[0].callKey, null);
  assert.equal(concurrency.globalReserved, 1);
  assert.equal(concurrency.unconfirmedStreams, 0);
  assert.equal(first.runtime.stats().scheduler.running, 0, '执行位随停用归还');
  const second = harness({
    clock,
    sessions: ['s1'],
    records: false,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 1 }]),
    resolveRoute: async () => ROUTE,
    review: async (binding, ctx) => {
      ctx?.onStage?.('reviewing');
      return quickReview();
    },
  });
  const secondPending = second.request('s1', 'c-new');
  let secondSettled;
  secondPending.then((value) => { secondSettled = value; });
  await waitFor(() => second.runtime.stats().scheduler.queued === 1, '等待装配退出');
  assert.equal(secondSettled, undefined);
  // 迟到返回：端口在发起点前看到停止信号，不再发起调用，也不产生残留。
  resolveReview();
  assert.equal(await secondPending, 'allowed-once');
  await pending;
  await clock.tick();
  assert.equal(launchedAfterStop, false, '停用后没有新的模型调用');
  concurrency = second.runtime.streamConcurrency();
  assert.deepEqual(concurrency.reservedSlots, []);
  assert.equal(concurrency.unconfirmedStreams, 0);
  assert.deepEqual(second.runtime.residualStreams(), []);
});

test('保留位计时上界：转存后原计时器到点，同一同步步骤登记 unavailable 并释放三层保留位；迟到确认退出转 exited-late', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  const firstReview = hangingModelReview('call-hold');
  const first = harness({
    clock,
    sessions: ['s1'],
    records: true,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 1 }]),
    resolveRoute: async () => ROUTE,
    review: firstReview.review,
  });
  t.after(async () => {
    firstReview.resolvers[0]?.({ kind: 'cancelled' });
    await second.runtime.stop();
    await first.runtime.stop();
    resetResidualRegistry();
    second.cleanup();
    first.cleanup();
  });
  const pending = first.request('s1', 'c-hold');
  await waitFor(() => first.runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  const card = first.runtime.pendingState('s1').entries[0];
  assert.equal(first.runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once' }).status, 'answered');
  await waitFor(() => first.runtime.stats().scheduler.running === 1 && first.runtime.residualStreams().some((entry) => entry.reason === 'review-stream-pending'), '人工先答：占位保留执行位');
  const placeholderAt = clock.now();
  // 顶层 disposer 顺序：同步转存（占位已存在，计时起点与实例内占位同一条时间线），再停在 lifecycle.stop。
  const parked = parkInLifecycleStop(first);
  await clock.tick();
  assert.equal(parked.transferred, 1);
  assert.equal(first.runtime.stats().scheduler.running, 0, '执行位随转存归还');
  let concurrency = first.runtime.streamConcurrency();
  assert.equal(concurrency.pendingReviews[0].callKey, 'call-hold:1');
  assert.equal(concurrency.unconfirmedStreams, 0);

  const second = harness({
    clock,
    sessions: ['s1'],
    records: true,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 1 }]),
    resolveRoute: async () => ROUTE,
    review: quickReview,
  });
  // 上界前：占位与保留位都还在（从占位创建时刻起算，停用转存不重置起点）。
  clock.advance(REVIEW_STREAM_PENDING_HOLD_MS - 1);
  await clock.tick();
  assert.equal(clock.now() - placeholderAt, REVIEW_STREAM_PENDING_HOLD_MS - 1, '计时起点是占位创建时刻');
  assert.equal(first.runtime.streamConcurrency().pendingReviews.length, 1, '上界前保留位仍在');
  assert.equal(first.runtime.streamConcurrency().unconfirmedStreams, 0);
  // 到点：同一个同步步骤里先登记加一，再释放三层保留位；不等任何微任务两项都已成立。
  clock.advance(2);
  concurrency = second.runtime.streamConcurrency();
  assert.equal(concurrency.unconfirmedStreams, 1, '到点同一同步步骤登记 unavailable 残留并加一');
  assert.equal(concurrency.routeSuspended.length, 0);
  assert.deepEqual(concurrency.reservedSlots, [], '保留位在同一同步步骤释放');
  assert.deepEqual(concurrency.pendingReviews, [], 'pendingReviews 不再列出');
  assert.equal(concurrency.globalReserved, 0);
  await clock.tick();
  const residual = second.runtime.residualStreams().find((entry) => entry.kind === 'stream' && entry.residualId !== undefined);
  assert.ok(residual, '残留登记在案');
  assert.equal(residual.callKey, 'call-hold:1');
  assert.equal(residual.exitPath, 'unavailable');
  assert.equal(residual.waitResult, 'unavailable');
  assert.equal(residual.status, 'unconfirmed');
  assert.equal(residual.stream.wait.waitPath, 'unavailable', '到点登记不挂观察器');
  assert.equal(residual.admittedCap, 1);
  // 到点后新申请按同路由上限准入：保留位已释放，残留只计数不占位。
  const nextPending = second.request('s1', 'c-next');
  assert.equal(await nextPending, 'allowed-once');
  // 迟到返回且模型流确认退出：同一 residualId 转 exited-late，计数减一。
  firstReview.resolvers[0]({ kind: 'failure', reason: 'aborted', streamExit: { status: 'returned', waitedMs: 120 }, streamCallId: 'call-hold:1', provider: 'p', model: 'm', stage: 'reviewing' });
  await waitFor(() => second.runtime.streamConcurrency().unconfirmedStreams === 0, '迟到确认退出：exited-late 并减一');
  assert.equal(second.runtime.residualStreams().filter((entry) => entry.kind === 'stream').length, 0);
  await waitFor(() => first.auditLines.concat(second.auditLines).some((line) => line.includes('action=stream-exited-late')), '写 exited-late 审计');
  assert.equal(second.runtime.streamConcurrency().unconfirmedStreams, 0);
  await pending;
});

test('到点后迟到返回 unconfirmed：stream.wait 挂到同一残留继续观察，exitPath 保持 unavailable；以 unconfirmed 结算只记 waitResult', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  const firstReview = hangingModelReview('call-late');
  const { runtime, request } = harness({
    clock,
    sessions: ['s1'],
    records: false,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 1 }]),
    resolveRoute: async () => ROUTE,
    review: firstReview.review,
  });
  t.after(async () => {
    await runtime.stop();
    resetResidualRegistry();
  });
  const pending = request('s1', 'c-late');
  await waitFor(() => runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  const card = runtime.pendingState('s1').entries[0];
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once' }).status, 'answered');
  await waitFor(() => runtime.stats().scheduler.running === 1 && runtime.residualStreams().some((entry) => entry.reason === 'review-stream-pending'), '占位保留');
  // 不停用：实例内占位计时器到点，同样登记 unavailable（第二来源）。
  clock.advance(REVIEW_STREAM_PENDING_HOLD_MS + 1);
  await clock.tick();
  assert.equal(runtime.streamConcurrency().unconfirmedStreams, 1, '实例内上界到点登记 unavailable');
  assert.equal(runtime.stats().scheduler.running, 0, '归还执行位');
  const before = runtime.residualStreams().find((entry) => entry.kind === 'stream' && entry.residualId !== undefined);
  assert.ok(before);
  assert.equal(before.exitPath, 'unavailable');
  assert.equal(before.waitResult, 'unavailable');
  // 迟到返回：模型流未确认退出，带可等待的退出路径——挂到同一 residualId 上继续观察，不重复计数、不改 exitPath。
  let resolveExitWait;
  const exitWait = new Promise((resolve) => { resolveExitWait = resolve; });
  firstReview.resolvers[0]({ kind: 'failure', reason: 'aborted', streamExit: { status: 'unconfirmed', waitedMs: 1500 }, streamExitWait: exitWait, streamCallId: 'call-late:1', provider: 'p', model: 'm', stage: 'reviewing' });
  await clock.tick();
  let concurrency = runtime.streamConcurrency();
  assert.equal(concurrency.unconfirmedStreams, 1, '同一实际调用不重复计数');
  assert.equal(runtime.residualStreams().filter((entry) => entry.kind === 'stream').length, 1);
  let residual = runtime.residualStreams().find((entry) => entry.kind === 'stream');
  assert.equal(residual.residualId, before.residualId, '沿用到点时登记的 residualId');
  assert.equal(residual.exitPath, 'unavailable', 'exitPath 保持登记路径');
  assert.equal(residual.waitResult, 'pending', '挂上观察器后等待结局');
  assert.equal(residual.stream.wait.waitPath, 'waitable', '端口移交 stream.wait 后可等待');
  assert.equal(runtime.stats().scheduler.running, 0, '不重新占位');
  // stream.wait 以 unconfirmed 结算：按 window-elapsed 同一规则——保留计数、waitResult 记 unconfirmed、不再观察。
  resolveExitWait({ status: 'unconfirmed' });
  await clock.tick();
  concurrency = runtime.streamConcurrency();
  assert.equal(concurrency.unconfirmedStreams, 1, '未确认结局不减计数');
  residual = runtime.residualStreams().find((entry) => entry.kind === 'stream');
  assert.equal(residual.exitPath, 'unavailable');
  assert.equal(residual.waitResult, 'unconfirmed');
  assert.equal(runtime.residualStreams().filter((entry) => entry.kind === 'stream').length, 1);
  assert.equal(await pending, 'allowed-once', '人工结果不被迟到返回改写');
});

test('实例内占位到点登记 unavailable 后迟到确认退出：同一 residualId 转 exited-late 并减一，更新行只补一条', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  const firstReview = hangingModelReview('call-inplace');
  const { runtime, request, auditLines } = harness({
    clock,
    sessions: ['s1'],
    records: true,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 1 }]),
    resolveRoute: async () => ROUTE,
    review: firstReview.review,
  });
  t.after(async () => {
    firstReview.resolvers[0]?.({ kind: 'cancelled' });
    await runtime.stop();
    resetResidualRegistry();
  });
  const pending = request('s1', 'c-inplace');
  await waitFor(() => runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  const card = runtime.pendingState('s1').entries[0];
  assert.equal(runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected' }).status, 'answered');
  await waitFor(() => runtime.stats().scheduler.running === 1 && runtime.residualStreams().some((entry) => entry.reason === 'review-stream-pending'), '占位保留执行位');
  clock.advance(REVIEW_STREAM_PENDING_HOLD_MS + 1);
  await clock.tick();
  assert.equal(runtime.streamConcurrency().unconfirmedStreams, 1);
  assert.equal(runtime.stats().scheduler.running, 0);
  const registered = runtime.residualStreams().find((entry) => entry.kind === 'stream' && entry.residualId !== undefined);
  assert.ok(registered);
  assert.equal(registered.exitPath, 'unavailable');
  // 迟到确认退出：exited-late、减一；记录里初始 unconfirmed 更新行与 exited-late 更新行各一条。
  firstReview.resolvers[0]({ kind: 'failure', reason: 'aborted', streamExit: { status: 'returned', waitedMs: 2000 }, streamCallId: 'call-inplace:1', provider: 'p', model: 'm', stage: 'reviewing' });
  await waitFor(() => runtime.streamConcurrency().unconfirmedStreams === 0, 'exited-late 并减一');
  assert.equal(runtime.residualStreams().filter((entry) => entry.kind === 'stream').length, 0);
  await waitFor(() => auditLines.some((line) => line.includes('action=stream-exited-late')), '退出审计');
  assert.equal(auditLines.filter((line) => line.includes('action=stream-exit-unconfirmed')).length, 1, '初始审计只写一次');
  assert.equal(await pending, 'rejected', '人工结果不被迟到返回改写');
  // exited-late 更新行排在结算行与初始 unconfirmed 更新行之后，要经二十次左右串行磁盘写入才进入记录；
  // 审计出口不等结算行落盘，所以审计已到时记录未必。按事件循环轮次计数等它，磁盘慢时会在写完前耗尽，
  // 这里等登记表两条事件的两个出口都到终态（waitFor 以墙钟为界）再读。
  await waitFor(() => runtime.deliveryState().events.length === 0, '残留事件两个出口都到终态');
  assert.deepEqual(runtime.deliveryState().failures, [], '更新行按确认追加交付，没有失败或不确定');
  const list = await runtime.traceRecords('s1');
  const detail = list.records.length > 0 ? await runtime.traceRecord('s1', list.records[0].approvalId) : undefined;
  assert.equal(detail.record.streamExit.status, 'exited-late', JSON.stringify(detail.record.streamExit));
  assert.equal(detail.record.finalOutcome, 'rejected');
});

test('记录出口确认未追加时按出口认领重试：第二次追加成功，残留更新行在文件里只有一条', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  let resolveExitWait;
  const exitWait = new Promise((resolve) => { resolveExitWait = resolve; });
  // 记录存储的 fs 子集（两个实例共用同一记录目录）：残留更新行（带 streamExit.unconfirmed）第一次追加确认未追加（0 字节），其余照常成功。
  const recordsDir = 'X:/afm-record-retry-test';
  const files = new Map();
  const dirs = new Set();
  const calls = { residualAppends: 0 };
  const fail = (code) => Object.assign(new Error(code), { code });
  const parent = (path) => path.slice(0, path.lastIndexOf('/'));
  const base = (path) => path.slice(path.lastIndexOf('/') + 1);
  const fs = {
    async mkdir(dir) { dirs.add(dir); },
    async writeFile(path, data) { files.set(path, { content: String(data) }); dirs.add(parent(path)); },
    async appendFile(path, data) {
      const text = String(data);
      if (text.includes('"status":"unconfirmed"')) {
        calls.residualAppends += 1;
        if (calls.residualAppends === 1) return { bytesWritten: 0 };
      }
      files.set(path, { content: `${files.get(path)?.content ?? ''}${text}` });
      dirs.add(parent(path));
      return { bytesWritten: Buffer.byteLength(text, 'utf8') };
    },
    async readFile(path) {
      const file = files.get(path);
      if (file === undefined) throw fail('ENOENT');
      return file.content;
    },
    async readdir(dir) {
      if (!dirs.has(dir)) throw fail('ENOENT');
      const names = new Set();
      for (const path of files.keys()) if (parent(path) === dir) names.add(base(path));
      return [...names];
    },
    async stat(path) {
      const file = files.get(path);
      if (file !== undefined) return { size: Buffer.byteLength(file.content, 'utf8'), mtimeMs: 1 };
      if (dirs.has(path)) return { size: 0, mtimeMs: 0 };
      throw fail('ENOENT');
    },
    async unlink(path) {
      if (!files.has(path)) throw fail('ENOENT');
      files.delete(path);
    },
  };
  const firstReview = hangingModelReview('call-row');
  const first = harness({
    clock,
    sessions: ['s1'],
    records: true,
    recordsDir,
    fs,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 2 }]),
    resolveRoute: async () => ROUTE,
    review: firstReview.review,
  });
  const pending = first.request('s1', 'c-row');
  await waitFor(() => firstReview.state.started === 1, '旧实例开始审查');
  await first.runtime.stop();
  const second = harness({
    clock,
    sessions: ['s1'],
    records: true,
    recordsDir,
    fs,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 2 }]),
    resolveRoute: async () => ROUTE,
    review: quickReview,
  });
  t.after(async () => {
    resolveExitWait?.({ status: 'returned', waitedMs: 1 });
    await second.runtime.stop();
    resetResidualRegistry();
    second.cleanup();
    first.cleanup();
  });
  firstReview.resolvers[0]({
    kind: 'timeout',
    reason: 'review timeout',
    streamExit: { status: 'unconfirmed', waitedMs: 1500 },
    streamExitWait: exitWait,
    streamCallId: 'call-row:1',
    provider: 'p',
    model: 'm',
    stage: 'reviewing',
  });
  await waitFor(() => second.runtime.streamConcurrency().unconfirmedStreams === 1, '残留登记');
  await waitFor(() => second.runtime.deliveryState().events.length === 0, '记录与审计出口都到终态');
  assert.equal(calls.residualAppends, 2, '记录出口确认未追加后在同一出口重试一次');
  assert.deepEqual(second.runtime.deliveryState().failures, []);
  const rows = [...files.values()].filter((file) => file.content.includes('"approvalId"')).flatMap((file) => file.content.split('\n').filter(Boolean).map((line) => JSON.parse(line)));
  const settleRows = rows.filter((row) => row.endedAt !== undefined);
  assert.equal(settleRows.filter((row) => row.streamExit?.status === 'unconfirmed').length, 1, '文件里只有一条 unconfirmed 更新行');
  const plainSettleIndex = rows.findIndex((row) => row.endedAt !== undefined && row.streamExit === undefined);
  const updateIndex = rows.findIndex((row) => row.streamExit?.status === 'unconfirmed');
  assert.ok(plainSettleIndex >= 0 && updateIndex > plainSettleIndex, '更新行排在结算行之后：旧实例的结算行先落盘，读取以最新行为准', rows.map((row) => row.streamExit?.status ?? 'settle').join(','));
});

test('残留审计追加排在审计文件的进程级按文件写队列上：排队期间 fileWriters 以 headOperation 报告队首轮转、追加在后', async (t) => {
  resetResidualRegistry();
  const clock = fakeClock();
  let resolveExitWait;
  const exitWait = new Promise((resolve) => { resolveExitWait = resolve; });
  const firstReview = hangingModelReview('call-queue');
  const first = harness({
    clock,
    sessions: ['s1'],
    records: false,
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 2 }]),
    resolveRoute: async () => ROUTE,
    review: firstReview.review,
  });
  const pending = first.request('s1', 'c-queue');
  await waitFor(() => firstReview.state.started === 1, '旧实例开始审查');
  await first.runtime.stop();
  // 审计文件上先排一个不结束的轮转（队列形状与 trace-store 的 runWithFileWriteQueue 相同）：残留审计追加只能排在它后面。
  const auditPath = 'X:/afm-queue-test/audit.log';
  const queueKey = Symbol.for('approve-for-me.file-write-queues');
  const queues = SHARED_SCOPE[queueKey] instanceof Map ? SHARED_SCOPE[queueKey] : new Map();
  SHARED_SCOPE[queueKey] = queues;
  let resolveRotate;
  const rotateTask = new Promise((resolve) => { resolveRotate = resolve; });
  const seeded = { tail: rotateTask.then(() => undefined, () => undefined), entries: [{ operation: 'rotate' }], head: 'rotate' };
  queues.set(auditPath, seeded);
  /** 轮转操作结束：它自己的队列条目随之出队（与 runWithFileWriteQueue 的 finally 同一簿记）。 */
  const finishRotation = () => {
    if (seeded.entries[0]?.operation === 'rotate') seeded.entries.splice(0, 1);
    seeded.head = seeded.entries[0]?.operation ?? null;
    resolveRotate();
  };
  const appended = [];
  const second = harness({
    clock,
    sessions: ['s1'],
    records: false,
    auditPath,
    fs: {
      mkdir: async () => {},
      appendFile: async (path, data) => {
        appended.push(String(data));
        return { bytesWritten: Buffer.byteLength(String(data), 'utf8') };
      },
    },
    config: configOf(2, 2, [{ provider: 'p', model: 'm', max: 2 }]),
    resolveRoute: async () => ROUTE,
    review: quickReview,
  });
  t.after(async () => {
    finishRotation();
    resolveExitWait?.({ status: 'returned', waitedMs: 1 });
    await second.runtime.stop();
    queues.delete(auditPath);
    resetResidualRegistry();
    second.cleanup();
    first.cleanup();
  });
  firstReview.resolvers[0]({
    kind: 'timeout',
    reason: 'review timeout',
    streamExit: { status: 'unconfirmed', waitedMs: 1500 },
    streamExitWait: exitWait,
    streamCallId: 'call-queue:1',
    provider: 'p',
    model: 'm',
    stage: 'reviewing',
  });
  await waitFor(() => second.runtime.streamConcurrency().unconfirmedStreams === 1, '残留登记');
  await waitFor(() => queues.get(auditPath)?.entries.some((item) => item.operation === 'append'), '残留审计追加以 append 操作排入审计文件的队列');
  const writer = second.runtime.deliveryState().fileWriters.find((item) => item.path === auditPath);
  assert.ok(writer, 'fileWriters 列出审计文件');
  assert.equal(writer.headOperation, 'rotate', '队首仍是不结束的轮转，追加排在后面');
  assert.ok(writer.queued >= 1, '追加在排队');
  assert.equal(appended.length, 0, '轮转未结束前不写');
  finishRotation();
  await waitFor(() => second.runtime.deliveryState().events.length === 0, '轮转结束后追加写出、事件到终态');
  assert.deepEqual(second.runtime.deliveryState().failures, []);
  assert.equal(appended.filter((line) => line.includes('action=stream-exit-unconfirmed')).length, 1, '残留审计行在轮转之后写出一次');
  assert.equal(second.runtime.deliveryState().fileWriters.length, 0, '队列空闲后不再列出');
  await pending;
});
