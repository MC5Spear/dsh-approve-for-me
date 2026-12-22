// runtime-scheduler.test.mjs — 三窗调度与无上限等待队列（design §4、§11.2、§13.3；需求 §4.2、§4.4.5、H6）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScheduler, routeKeyOf, QUEUE_WAIT_LIMIT_MS, ACQUIRE_FAILURES } from '../lib/runtime/scheduler.js';
import { fakeClock } from './helpers/runtime-harness.mjs';

const tick = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

/** 建一个只用假时钟与假计时器的调度器，测试结束由调用方 drain。 */
function makeScheduler(options = {}) {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, ...options });
  return { clock, scheduler };
}

test('排队等待上限固定 180 秒且不可配置；超时以 queue-timeout 结束并带真实等待时长', async () => {
  assert.equal(QUEUE_WAIT_LIMIT_MS, 180_000);
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: 1 });
  const running = await scheduler.acquire({ approvalId: 'a', taskKey: 't1' });
  assert.equal(running.ok, true);
  let queuedCalls = 0;
  let settled;
  const queued = scheduler.acquire({ approvalId: 'b', taskKey: 't2', onQueueing: () => { queuedCalls += 1; } });
  queued.then((value) => { settled = value; });
  await tick();
  assert.equal(queuedCalls, 1, '进入排队阶段同步触发一次 onQueueing');
  assert.equal(scheduler.stats().queued, 1, '队列不设长度上限');
  clock.advance(179_999);
  await tick();
  assert.equal(settled, undefined, '未到 180 秒仍在排队');
  clock.advance(1);
  const result = await queued;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'queue-timeout');
  assert.equal(result.waitedMs, 180_000);
  assert.equal(result.noQueue, undefined, '没有 queueMax=0／queue-full 的旧结果标记');
  assert.equal(scheduler.stats().timedOut, 1);
  assert.equal(scheduler.stats().queued, 0);
  assert.equal(clock.pending(), 0, '到期结算清理计时器');
  running.release();
});

test('失败闭集只含 queue-timeout／review-budget／cancelled（外加 resume 的 route-suspended）', () => {
  assert.deepEqual([...ACQUIRE_FAILURES], ['queue-timeout', 'review-budget', 'cancelled']);
});

test('三窗：全局、任务树（perTask）、路由三维度都有槽位才启动；未列出路由没有额外限制', async () => {
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: 3, perTask: 1, models: [{ provider: 'p', model: 'm', max: 1 }] });
  const a = await scheduler.acquire({ approvalId: 'a', taskKey: 's1', routeKey: 'p/m' });
  assert.equal(a.ok, true, '第一个直接启动');
  assert.equal(a.admittedCap, 1, '列入 models 的路由句柄带该行上界');
  const b = scheduler.acquire({ approvalId: 'b', taskKey: 's2', routeKey: 'p/m' });
  const c = scheduler.acquire({ approvalId: 'c', taskKey: 's1', routeKey: 'q/other' });
  const d = await scheduler.acquire({ approvalId: 'd', taskKey: 's3', routeKey: 'q/other' });
  assert.equal(d.ok, true, '未列出的路由没有额外限制，且全局与任务位都有空位');
  assert.equal(d.admittedCap, undefined, '未列入 models 的路由没有上界');
  assert.equal(scheduler.stats().running, 2);
  assert.equal(scheduler.stats().runningByRoute['p/m'], 1);
  assert.equal(scheduler.stats().runningByTask.s1, 1);
  assert.equal(scheduler.stats().queued, 2, 'b 受路由窗限制、c 受任务窗限制，都进入队列');
  // 队列顺序：b 先入队（路由被 p/m 满载挡住），c 后入队（任务 s1 已被 a 占住）。
  // 释放 a：b 的路由仍被占（需要等 a 释放？a 持有 p/m，释放后路由空出），任务 s1 空出 → c 先可准入。
  clock.advance(1000);
  a.release();
  await tick();
  await tick();
  const rc = await c;
  assert.equal(rc.ok, true, '队首 b 被占满的路由挡住时，c 照常接力');
  // 释放 d 与 c 后 b 才能启动（全局 max=3）。
  d.release();
  rc.release();
  await tick();
  const rb = await b;
  assert.equal(rb.ok, true);
  rb.release();
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0);
});

test('路由键：provider/model，缺一则无键', () => {
  assert.equal(routeKeyOf({ provider: 'p', model: 'a/b' }), 'p/a/b');
  assert.equal(routeKeyOf({ provider: 'p' }), undefined);
  assert.equal(routeKeyOf(undefined), undefined);
});

test('max=null 与 perTask 不限：连续 20 条全部准入，句柄不带 admittedCap，快照 capMax 为空', async () => {
  const { scheduler } = makeScheduler();
  scheduler.update({ max: null, perTask: 1, models: [] });
  const slots = [];
  for (let i = 0; i < 20; i += 1) {
    const slot = await scheduler.acquire({ approvalId: `a-${i}`, taskKey: `t-${i}`, routeKey: 'p/m' });
    assert.equal(slot.ok, true, `第 ${i + 1} 条在全局不限时直接准入`);
    assert.equal(slot.admittedCap, undefined, '没有路由行时不带 admittedCap');
    slots.push(slot);
  }
  const stats = scheduler.stats();
  assert.equal(stats.running, 20);
  assert.equal(stats.limits.max, null, '快照如实记录全局不限');
  assert.equal(stats.queued, 0);
  // 没有列出的路由行：capMax 无条目，不推导全局上界。
  assert.deepEqual(stats.reservedByRoute, {});
  for (const slot of slots) slot.release();
  assert.equal(scheduler.stats().running, 0);
});

test('max="" 等价不限由运行时归一为 null；调度器只认 null，不把 0 当不限', async () => {
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: null });
  const s = await scheduler.acquire({ approvalId: 'x', taskKey: 't' });
  assert.equal(s.ok, true);
  s.release();
  // update 只接受 null 或正整数：0/负数不改变现有容量。
  scheduler.update({ max: 1 });
  const hold = await scheduler.acquire({ approvalId: 'h', taskKey: 't1' });
  scheduler.update({ max: 0 });
  assert.equal(scheduler.stats().limits.max, 1, '0 不被接受为容量');
  const waiting = scheduler.acquire({ approvalId: 'w', taskKey: 't2', queueLimitMs: 50 });
  await tick();
  assert.equal(scheduler.stats().queued, 1, '容量仍是 1，第二条排队');
  clock.advance(50);
  assert.equal((await waiting).reason, 'queue-timeout');
  hold.release();
  assert.equal(clock.pending(), 0);
});

test('perTask 默认 1（同任务串行）：同一 taskKey 第二条排队，不同 taskKey 不受影响', async () => {
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: 4 });
  const a = await scheduler.acquire({ approvalId: 'a', taskKey: 'root-1' });
  const b = scheduler.acquire({ approvalId: 'b', taskKey: 'root-1', queueLimitMs: 100 });
  const c = await scheduler.acquire({ approvalId: 'c', taskKey: 'root-2' });
  assert.equal(a.ok && c.ok, true);
  await tick();
  assert.equal(scheduler.stats().queued, 1, '同一任务树第二条排队');
  assert.equal(scheduler.stats().runningByTask['root-1'], 1);
  // 放宽 perTask=2 立即唤醒旧排队项。
  scheduler.update({ perTask: 2 });
  const rb = await b;
  assert.equal(rb.ok, true, '放宽任务窗后旧排队项立即启动');
  rb.release();
  a.release();
  c.release();
  assert.equal(clock.pending(), 0);
});

test('无长度上限 FIFO：队列不受名额限制，放开容量立即唤醒；队首被阻断不拦住其后可运行者', async () => {
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: 1, perTask: 4 });
  const first = await scheduler.acquire({ approvalId: 'first', taskKey: 's1' });
  const order = [];
  const waiters = [];
  for (let i = 0; i < 6; i += 1) {
    waiters.push(scheduler.acquire({ approvalId: `w${i}`, taskKey: `s${i + 2}`, queueLimitMs: 5000 })
      .then((r) => { order.push(i); return r; }));
  }
  await tick();
  assert.equal(scheduler.stats().queued, 6, '6 条全部进入队列（不设容量上限）');
  first.release();
  const r0 = await waiters[0];
  assert.equal(r0.ok, true);
  assert.equal(r0.waitedMs, 0);
  r0.release();
  // 依次释放执行位，队列保持 FIFO。
  for (let i = 1; i < 6; i += 1) {
    const r = await waiters[i];
    assert.equal(r.ok, true);
    r.release();
  }
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5]);
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0);

  // 队首被任务窗阻断：任务 s1 的第二个请求排在最前，s2 的等待者在其后；释放 s1 之外的空位不存在的场景略过，
  // 直接用两任务：a 占 s1，b 占 s2，队首是 s1 的第二条（任务窗满），其后是 s3（可从全局位启动）。
  scheduler.update({ max: 2, perTask: 1 });
  const a = await scheduler.acquire({ approvalId: 'a', taskKey: 's1' });
  const b = await scheduler.acquire({ approvalId: 'b', taskKey: 's2' });
  const blockedHead = scheduler.acquire({ approvalId: 'head', taskKey: 's1', queueLimitMs: 5000 });
  const runnableTail = scheduler.acquire({ approvalId: 'tail', taskKey: 's3', queueLimitMs: 5000 });
  await tick();
  assert.equal(scheduler.stats().queued, 2);
  b.release();
  await tick();
  const tail = await runnableTail;
  assert.equal(tail.ok, true, '被任务窗阻断的队首不阻拦其后的等待者');
  assert.equal(scheduler.stats().queued, 1, '队首仍在队列');
  a.release();
  await tick();
  const head = await blockedHead;
  assert.equal(head.ok, true, '任务窗释放后队首照常接力');
  head.release();
  tail.release();
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0);
});

test('路由窗阻断队首：某路由满载的队首不阻止其他路由启动；放宽路由容量立即唤醒', async () => {
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: 4, perTask: 4, models: [{ provider: 'p', model: 'm', max: 1 }] });
  const a = await scheduler.acquire({ approvalId: 'a', taskKey: 's1', routeKey: 'p/m' });
  const blockedHead = scheduler.acquire({ approvalId: 'head', taskKey: 's2', routeKey: 'p/m', queueLimitMs: 5000 });
  const tail = scheduler.acquire({ approvalId: 'tail', taskKey: 's3', routeKey: 'q/n', queueLimitMs: 5000 });
  await tick();
  assert.equal(scheduler.stats().queued, 1, 'q/n 的路由没有额外限制，直接启动');
  const tailResult = await tail;
  assert.equal(tailResult.ok, true);
  scheduler.update({ models: [{ provider: 'p', model: 'm', max: 2 }] });
  const headResult = await blockedHead;
  assert.equal(headResult.ok, true, '放宽路由容量后主动唤醒队列');
  assert.equal(headResult.admittedCap, 2, '句柄带放宽后的上界');
  headResult.release();
  tailResult.release();
  a.release();
  assert.equal(clock.pending(), 0);
});

test('缩小容量不抢占在途审查，也不丢弃已排队请求', async () => {
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: 2, perTask: 4 });
  const a = await scheduler.acquire({ approvalId: 'a', taskKey: 's1' });
  const b = await scheduler.acquire({ approvalId: 'b', taskKey: 's2' });
  const w = scheduler.acquire({ approvalId: 'w', taskKey: 's3', queueLimitMs: 10_000 });
  await tick();
  assert.equal(scheduler.stats().running, 2);
  scheduler.update({ max: 1 });
  assert.equal(scheduler.stats().running, 2, '收紧后在途审查继续');
  assert.equal(scheduler.stats().queued, 1, '已排队请求不被丢弃');
  a.release();
  await tick();
  assert.equal(scheduler.stats().running, 1, '收窄后一次只准入一条');
  assert.equal(scheduler.stats().queued, 1);
  b.release();
  const r = await w;
  assert.equal(r.ok, true, '腾出执行位后已排队请求启动');
  r.release();
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0);
});

test('排队上限与审查预算先到者结束；入队前预算已耗尽立即 review-budget 且不触发 onQueueing', async () => {
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: 1, perTask: 4 });
  const holder = await scheduler.acquire({ approvalId: 'holder', taskKey: 's0' });
  const t0 = clock.mono();
  const budgetFirst = scheduler.acquire({ approvalId: 'q1', taskKey: 's1', queueLimitMs: 1000, reviewDeadlineAt: t0 + 300 });
  await tick();
  clock.advance(300);
  assert.equal((await budgetFirst).reason, 'review-budget', '审查预算先到');
  const limitFirst = scheduler.acquire({ approvalId: 'q2', taskKey: 's1', queueLimitMs: 200, reviewDeadlineAt: clock.mono() + 10_000 });
  await tick();
  clock.advance(200);
  assert.equal((await limitFirst).reason, 'queue-timeout', '排队上限先到');

  let queuedCalls = 0;
  const before = await scheduler.acquire({ approvalId: 'q3', taskKey: 's1', queueLimitMs: 5000, reviewDeadlineAt: clock.mono() - 1, onQueueing: () => { queuedCalls += 1; } });
  assert.equal(before.ok, false);
  assert.equal(before.reason, 'review-budget');
  assert.equal(before.waitedMs, 0);
  assert.equal(queuedCalls, 0, '入队前已到期不进入排队阶段');
  assert.equal(scheduler.stats().queued, 0);
  assert.equal(clock.pending(), 0);
  // 相等时按排队上限（归 queue-timeout）。
  const tied = scheduler.acquire({ approvalId: 'q4', taskKey: 's1', queueLimitMs: 1000, reviewDeadlineAt: clock.mono() + 1000 });
  await tick();
  clock.advance(1000);
  assert.equal((await tied).reason, 'queue-timeout', '两个截止相等按排队上限');
  assert.equal(scheduler.stats().budgetExhausted, 2, '两次入队前预算已耗尽（q1 与 q3）');
  assert.equal(scheduler.stats().timedOut, 2);
  holder.release();
  assert.equal(clock.pending(), 0);
});

test('交接处复核到期：预算截止已过、计时器未触发时释放不放行，空位让给其后未到期者', async () => {
  const clock = fakeClock();
  let mono = 1000;
  const scheduler = createScheduler({ now: () => mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 1 });
  const running = await scheduler.acquire({ approvalId: 'a', taskKey: 'a' });
  const stale = scheduler.acquire({ approvalId: 'b', taskKey: 'b', queueLimitMs: 5000 });
  await tick();
  mono = 7000; // 越过 b 的排队截止（1000 + 5000），计时器尚未触发
  const later = scheduler.acquire({ approvalId: 'c', taskKey: 'c', queueLimitMs: 5000 });
  await tick();
  running.release();
  const staleResult = await stale;
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.reason, 'queue-timeout', '唤醒处复核按排队超时结算，不启动审查');
  assert.equal(staleResult.waitedMs, 6000);
  const laterResult = await later;
  assert.equal(laterResult.ok, true, '空位让给其后未到期的等待者');
  assert.equal(scheduler.stats().running, 1, '超期等待者没有占执行位');
  laterResult.release();
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0);
});

test('排队期间取消：离开队列并按 cancelled 结束；启动后取消信号不影响执行位，release 幂等', async () => {
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: 1 });
  const holder = await scheduler.acquire({ approvalId: 'holder', taskKey: 's0' });
  const controller = new AbortController();
  const q = scheduler.acquire({ approvalId: 'q', taskKey: 's1', queueLimitMs: 5000, signal: controller.signal });
  await tick();
  assert.equal(scheduler.stats().queued, 1);
  controller.abort();
  assert.equal((await q).reason, 'cancelled');
  assert.equal(scheduler.stats().queued, 0);
  assert.equal(scheduler.stats().cancelled, 1);
  assert.equal(clock.pending(), 0, '取消后不留计时器');
  // 已中止信号且无空位：不进入队列，立即 cancelled。
  const preAborted = await scheduler.acquire({ approvalId: 'p', taskKey: 's1', queueLimitMs: 5000, signal: AbortSignal.abort() });
  assert.equal(preAborted.reason, 'cancelled');
  assert.equal(scheduler.stats().queued, 0);
  // 启动后中止信号不改变执行位。
  holder.release();
  const c2 = new AbortController();
  const got = await scheduler.acquire({ approvalId: 'g', taskKey: 's1', signal: c2.signal });
  assert.equal(got.ok, true);
  c2.abort();
  assert.equal(scheduler.stats().running, 1, '启动后中止信号不改变执行位，仍需 release');
  got.release();
  got.release();
  assert.equal(scheduler.stats().running, 0, 'release 幂等');
  // 队首中止：即时移出并清计时器，后续等待者照常接力。
  scheduler.update({ max: 1 });
  const running = await scheduler.acquire({ approvalId: 'r', taskKey: 'a' });
  const c3 = new AbortController();
  const head = scheduler.acquire({ approvalId: 'h', taskKey: 'b', queueLimitMs: 5000, signal: c3.signal });
  const tail = scheduler.acquire({ approvalId: 't', taskKey: 'c', queueLimitMs: 5000 });
  await tick();
  assert.equal(scheduler.stats().queued, 2, '队列无上限，两条都在排队');
  c3.abort();
  assert.equal((await head).reason, 'cancelled');
  await tick();
  assert.equal(scheduler.stats().queued, 1);
  running.release();
  const tailResult = await tail;
  assert.equal(tailResult.ok, true, '队首中止后后续等待者照常接力');
  tailResult.release();
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0);
});

test('保留位：任务／路由／全局三层都在每次准入时现读扣除', async () => {
  const clock = fakeClock();
  const reserved = {
    route: () => 0,
    global: () => 0,
    task: () => 0,
  };
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, reserved });
  scheduler.update({ max: 2, perTask: 1, models: [{ provider: 'p', model: 'm', max: 2 }] });
  reserved.task = () => 1;
  const a = scheduler.acquire({ approvalId: 'a', taskKey: 's1', routeKey: 'p/m', queueLimitMs: 100 });
  await tick();
  assert.equal(scheduler.stats().queued, 1, '任务保留位占满 perTask=1：同一任务不能启动');
  reserved.task = () => 0;
  scheduler.wake();
  const started = await a;
  assert.equal(started.ok, true, '保留位释放后现读并唤醒');
  // 全局保留位 1 + 在途 1 → max=2 满。
  reserved.global = () => 1;
  const b = scheduler.acquire({ approvalId: 'b', taskKey: 's2', routeKey: 'q/n', queueLimitMs: 100 });
  await tick();
  assert.equal(scheduler.stats().queued, 1, '全局保留位使 max=2 只剩 0 个新位');
  reserved.global = () => 0;
  scheduler.wake();
  const rb = await b;
  assert.equal(rb.ok, true);
  rb.release();
  started.release();
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0);
  // 路由保留位。
  reserved.route = () => 2;
  scheduler.update({ max: 4, perTask: 4, models: [{ provider: 'p', model: 'm', max: 2 }] });
  const c = scheduler.acquire({ approvalId: 'c', taskKey: 't', routeKey: 'p/m', queueLimitMs: 100 });
  await tick();
  assert.equal(scheduler.stats().queued, 1, '路由保留位占满该路由的 max=2');
  assert.equal(scheduler.stats().reservedByRoute['p/m'], 2);
  reserved.route = () => 0;
  scheduler.wake();
  const rc = await c;
  assert.equal(rc.ok, true);
  rc.release();
  assert.equal(clock.pending(), 0);
});

test('429 部分释放：yieldGlobalAndRoute 保留任务位、让出全局与路由位；resume 立即成功或重新入队', async () => {
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: 1, perTask: 1 });
  const a = await scheduler.acquire({ approvalId: 'a', taskKey: 't1', routeKey: 'p/m' });
  assert.equal(a.ok, true);
  assert.equal(scheduler.stats().running, 1);
  assert.equal(scheduler.stats().runningByTask.t1, 1);
  assert.equal(a.yieldGlobalAndRoute(), true);
  assert.equal(scheduler.stats().running, 0, '全局位让出');
  assert.equal(scheduler.stats().runningByTask.t1, 1, '任务位保留');
  assert.equal(a.yieldGlobalAndRoute(), false, '重复让位无副作用');
  // 无竞争时 resume 立即成功。
  const immediate = await a.resume();
  assert.equal(immediate.ok, true);
  assert.equal(immediate.waitedMs, 0);
  assert.equal(scheduler.stats().running, 1);
  assert.equal(scheduler.stats().runningByTask.t1, 1, '任务位不重复计数');
  a.release();
  assert.equal(scheduler.stats().running, 0);
  assert.equal(scheduler.stats().runningByTask.t1, undefined);

  // 让位后其他任务先用掉空位，同任务请求仍被任务位挡住；resume 需重新排队，空位释放后按顺序取回。
  scheduler.update({ max: 1, perTask: 1, models: [{ provider: 'p', model: 'm', max: 1 }] });
  const holder = await scheduler.acquire({ approvalId: 'holder', taskKey: 't1', routeKey: 'p/m' });
  const sameTask = scheduler.acquire({ approvalId: 'same', taskKey: 't1', routeKey: 'p/m', queueLimitMs: 5000 });
  await tick();
  holder.yieldGlobalAndRoute();
  const other = await scheduler.acquire({ approvalId: 'other', taskKey: 't2', routeKey: 'p/m' });
  assert.equal(other.ok, true, '其他任务可用让出的全局与路由位');
  const resuming = holder.resume();
  await tick();
  assert.equal(scheduler.stats().queued, 2, 'resume 需排队，同任务请求仍排在前面但被任务位挡住');
  assert.equal(scheduler.stats().runningByTask.t1, 1, '退避期间任务位仍保留');
  other.release();
  const resumed = await resuming;
  assert.equal(resumed.ok, true, '空位释放后 resume 重新取得位');
  assert.equal(resumed.waitedMs, 0);
  assert.equal(scheduler.stats().running, 1);
  assert.equal(scheduler.stats().queued, 1, '同任务请求仍因任务位排队');
  holder.release();
  const sameResult = await sameTask;
  assert.equal(sameResult.ok, true, '退避者结束后同任务请求才启动');
  sameResult.release();
  assert.equal(clock.pending(), 0);
});

test('resume：受取消、剩余审查时限、固定排队上限与路由熔断约束，失败时归还任务位', async () => {
  const { clock, scheduler } = makeScheduler({ routeSuspended: (key) => key === 'x/suspended' });
  scheduler.update({ max: 1, perTask: 1 });
  // 取消：已中止 signal 时 resume 返回 cancelled 并归还任务位。
  const a = await scheduler.acquire({ approvalId: 'a', taskKey: 't1', routeKey: 'p/m' });
  a.yieldGlobalAndRoute();
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await a.resume({ signal: aborted.signal });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.reason, 'cancelled');
  assert.equal(scheduler.stats().runningByTask.t1, undefined, '失败归还任务位');
  assert.equal(scheduler.stats().running, 0);

  // 审查预算先到：reviewDeadlineAt 从取得位时带入。
  let mono = 10_000;
  const clock2 = fakeClock();
  const sched2 = createScheduler({ now: () => mono, setTimeout: clock2.setTimeout, clearTimeout: clock2.clearTimeout });
  sched2.update({ max: 1 });
  const b = await sched2.acquire({ approvalId: 'b', taskKey: 't2', reviewDeadlineAt: mono + 500 });
  assert.equal(b.ok, true);
  b.yieldGlobalAndRoute();
  const other = await sched2.acquire({ approvalId: 'o', taskKey: 't3' });
  const resumeBudget = b.resume();
  await tick();
  mono += 500;
  clock2.advance(500);
  const budgetResult = await resumeBudget;
  assert.equal(budgetResult.ok, false);
  assert.equal(budgetResult.reason, 'review-budget');
  assert.equal(sched2.stats().runningByTask.t2, undefined);
  other.release();
  assert.equal(clock2.pending(), 0);

  // 排队上限：默认 180 秒。
  const c = await scheduler.acquire({ approvalId: 'c', taskKey: 't3', routeKey: 'p/m' });
  c.yieldGlobalAndRoute();
  const blocker = await scheduler.acquire({ approvalId: 'blk', taskKey: 't4', routeKey: 'p/m' });
  const resumeQueue = c.resume();
  await tick();
  assert.equal(scheduler.stats().queued, 1);
  clock.advance(QUEUE_WAIT_LIMIT_MS);
  const timeoutResult = await resumeQueue;
  assert.equal(timeoutResult.ok, false);
  assert.equal(timeoutResult.reason, 'queue-timeout');
  assert.equal(timeoutResult.waitedMs, QUEUE_WAIT_LIMIT_MS);
  assert.equal(scheduler.stats().runningByTask.t3, undefined, '排队到期归还任务位');
  blocker.release();
  assert.equal(clock.pending(), 0);

  // 路由熔断：立即失败，不占位；排队中熔断后 wake 也按 route-suspended 结束。
  const d = await scheduler.acquire({ approvalId: 'd', taskKey: 't5', routeKey: 'x/suspended' });
  d.yieldGlobalAndRoute();
  const suspended = await d.resume();
  assert.equal(suspended.ok, false);
  assert.equal(suspended.reason, 'route-suspended');
  assert.equal(scheduler.stats().runningByTask.t5, undefined);
  // 排队中熔断。
  let suspendTail = false;
  const clock3 = fakeClock();
  const sched3 = createScheduler({ now: clock3.mono, setTimeout: clock3.setTimeout, clearTimeout: clock3.clearTimeout, routeSuspended: (key) => suspendTail === true && key === 'p/m' });
  sched3.update({ max: 1 });
  const e = await sched3.acquire({ approvalId: 'e', taskKey: 't6', routeKey: 'p/m' });
  e.yieldGlobalAndRoute();
  const blocker2 = await sched3.acquire({ approvalId: 'blk2', taskKey: 't7', routeKey: 'p/m' });
  const queuedResume = e.resume();
  await tick();
  suspendTail = true;
  blocker2.release();
  sched3.wake();
  const suspendedResult = await queuedResume;
  assert.equal(suspendedResult.ok, false);
  assert.equal(suspendedResult.reason, 'route-suspended');
  assert.equal(sched3.stats().runningByTask.t6, undefined);
  assert.equal(clock3.pending(), 0);
});

test('queueAhead 口径＝FIFO 中排在前面的等待条数＋同一任务树在审条数；不在队列为 null', async () => {
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: 1, perTask: 2, models: [{ provider: 'p', model: 'm', max: 1 }] });
  const a = await scheduler.acquire({ approvalId: 'a', taskKey: 'T', routeKey: 'p/m' });
  assert.equal(scheduler.queueAheadOf('a', 'T'), null, '已启动的请求不在队列');
  const b = scheduler.acquire({ approvalId: 'b', taskKey: 'T', routeKey: 'p/m', queueLimitMs: 5000 });
  const c = scheduler.acquire({ approvalId: 'c', taskKey: 'U', routeKey: 'p/m', queueLimitMs: 5000 });
  const d = scheduler.acquire({ approvalId: 'd', taskKey: 'T', routeKey: 'q/n', queueLimitMs: 5000 });
  await tick();
  // 队列顺序 b(0), c(1), d(2)；任务 T 在审 1 条（a）。
  assert.equal(scheduler.stats().queued, 3);
  assert.equal(scheduler.queueAheadOf('b', 'T'), 0 + 1, 'FIFO 前面 0 条 + 同任务树在审 1 条');
  assert.equal(scheduler.queueAheadOf('c', 'U'), 1 + 0, 'FIFO 前面 1 条 + 本任务树在审 0 条');
  assert.equal(scheduler.queueAheadOf('d', 'T'), 2 + 1, 'FIFO 前面 2 条 + 同任务树在审 1 条');
  assert.equal(scheduler.queueAheadOf('missing', 'T'), null);
  // queueDeadlineOf：入队时刻 + 排队上限；出队后为 null。
  const deadline = scheduler.queueDeadlineOf('b');
  assert.equal(deadline, clock.mono() + 5000);
  assert.equal(scheduler.queueDeadlineOf('a'), null);
  scheduler.drain();
  assert.equal(scheduler.stats().queued, 0);
  assert.equal(clock.pending(), 0);
  a.release();
});

test('drain：停止时排队请求按给定原因结束，在途请求仍由调用方 release', async () => {
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: 1 });
  const running = await scheduler.acquire({ approvalId: 'r', taskKey: 's1' });
  const w1 = scheduler.acquire({ approvalId: 'w1', taskKey: 's2', queueLimitMs: 10_000 });
  const w2 = scheduler.acquire({ approvalId: 'w2', taskKey: 's3', queueLimitMs: 10_000 });
  await tick();
  scheduler.drain('cancelled');
  assert.equal((await w1).reason, 'cancelled');
  assert.equal((await w2).reason, 'cancelled');
  assert.equal(scheduler.stats().queued, 0);
  assert.equal(scheduler.stats().running, 1, '在途请求不被 drain 释放');
  assert.equal(clock.pending(), 0);
  running.release();
  assert.equal(scheduler.stats().running, 0);
});

test('入队期间不装配、不持有请求材料：轻量队列项只在取得执行位时交回槽位句柄', async () => {
  const { clock, scheduler } = makeScheduler();
  scheduler.update({ max: 1 });
  const hold = await scheduler.acquire({ approvalId: 'hold', taskKey: 's1' });
  let assembled = 0;
  let settled;
  const queued = scheduler.acquire({ approvalId: 'q', taskKey: 's2', queueLimitMs: 5000, onQueueing: () => {} });
  queued.then((value) => { settled = value; assembled += value.ok === true ? 1 : 0; });
  await tick();
  assert.equal(scheduler.stats().queued, 1);
  assert.equal(assembled, 0, '排队期间不产生装配/结果');
  assert.equal(settled, undefined);
  clock.advance(100);
  assert.equal(settled, undefined, '排队期间只等待槽位');
  hold.release();
  const slot = await queued;
  assert.equal(slot.ok, true);
  assert.equal(assembled, 1, '取得执行位后才交回句柄供调用方装配');
  slot.release();
  assert.equal(clock.pending(), 0);
});
