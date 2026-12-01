// runtime-scheduler.test.mjs — 三窗调度与等待队列（design §7.4、§7.5、§9.2；需求 §4.4、H6）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScheduler, routeKeyOf } from '../lib/runtime/scheduler.js';
import { fakeClock } from './helpers/runtime-harness.mjs';

const tick = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

test('三窗：全局、单会话、路由三维度都有槽位才启动；未列出路由没有额外限制', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 3, perSession: 1, models: [{ provider: 'p', model: 'm', max: 1 }] });
  const a = await scheduler.acquire({ sessionId: 's1', route: 'p/m' });
  assert.equal(a.ok, true, '第一个直接启动');
  const b = scheduler.acquire({ sessionId: 's2', route: 'p/m', queueTimeoutMs: 1000 });
  const c = scheduler.acquire({ sessionId: 's1', route: 'q/other', queueTimeoutMs: 1000 });
  const d = await scheduler.acquire({ sessionId: 's3', route: 'q/other' });
  assert.equal(d.ok, true, '未列出的路由没有额外限制，且全局与会话都有槽位');
  assert.equal(scheduler.stats().running, 2);
  assert.equal(scheduler.stats().runningByRoute['p/m'], 1);
  assert.equal(scheduler.stats().queued, 2, 'b 受路由窗限制、c 受单会话窗限制，都需排队');
  clock.advance(1000);
  const rb = await b;
  const rc = await c;
  assert.equal(rb.reason, 'queue-timeout', '路由满载：排队到点结束');
  assert.equal(rc.reason, 'queue-timeout', '单会话满载：排队到点结束');
  assert.equal(rb.waitedMs, 1000);
  a.release();
  d.release();
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0);
});

test('路由键：provider/model，缺一则无键', () => {
  assert.equal(routeKeyOf({ provider: 'p', model: 'a/b' }), 'p/a/b');
  assert.equal(routeKeyOf({ provider: 'p' }), undefined);
  assert.equal(routeKeyOf(undefined), undefined);
});

test('容量 0：max=0 或 perSession=0 或路由 max=0 时都需排队到超时；queueMax=0 不建队列立即排队超时，queueMax>0 名额占满才是 queue-full', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 0, queueMax: 8 });
  const p = scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 500 });
  let queued = 0;
  const q = scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 500, onQueueing: () => { queued += 1; } });
  await tick();
  assert.equal(scheduler.stats().queued, 2);
  clock.advance(500);
  assert.equal((await p).reason, 'queue-timeout');
  assert.equal((await q).reason, 'queue-timeout');
  assert.equal(queued, 1);
  scheduler.update({ max: 2, perSession: 0 });
  const r = await Promise.race([scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 0 }), Promise.resolve('pending')]);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'queue-timeout', 'queueTimeoutMs=0 需要排队时立即超时');
  scheduler.update({ perSession: 1, models: [{ provider: 'p', model: 'm', max: 0 }] });
  const s = await scheduler.acquire({ sessionId: 's1', route: 'p/m', queueTimeoutMs: 0 });
  assert.equal(s.ok, false, '路由 max=0 没有执行位');
  // queueMax=0 不建立等待队列（design §9.2）：无槽位时立即排队超时，不是“队列已满”。
  scheduler.update({ queueMax: 0 });
  scheduler.update({ max: 0 });
  let noQueueQueued = 0;
  const noQueue = await scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 10000, onQueueing: () => { noQueueQueued += 1; } });
  assert.equal(noQueue.reason, 'queue-timeout', 'queueMax=0：不建立等待队列，无槽位时立即排队超时');
  assert.equal(noQueue.noQueue, true, '结果说明没有等待队列，调用方据此写原因');
  assert.equal(noQueue.expiredBeforeQueue, undefined, '不建立等待队列不是入队前到期');
  assert.equal(noQueueQueued, 1, '仍进入排队阶段一次（调用方据此按 queued 呈现）');
  assert.equal(scheduler.stats().queued, 0, '不占队列名额');
  assert.equal(scheduler.stats().rejectedFull, 0, '不按队列已满计数');
  // 对照：queueMax>0 且名额被在队列的请求占满，才是 queue-full。
  scheduler.update({ queueMax: 1 });
  const holder = scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 10000 });
  await tick();
  assert.equal(scheduler.stats().queued, 1, '占位者进入队列');
  let fullQueued = 0;
  const full = await scheduler.acquire({ sessionId: 's2', queueTimeoutMs: 10000, onQueueing: () => { fullQueued += 1; } });
  assert.equal(full.reason, 'queue-full', '队列名额已占满：按队列满结束');
  assert.equal(full.noQueue, undefined, '队列存在且已满，不带 noQueue');
  // 队列已满的请求仍进入排队阶段（调用方据此按 queued 呈现），只是不占队列名额、随即结束；它不是入队前到期。
  assert.equal(fullQueued, 1, '队列已满也触发 onQueueing 一次');
  assert.equal(scheduler.stats().queued, 1, '占位者仍在队列，队列已满的请求不进队列');
  assert.equal(full.expiredBeforeQueue, undefined, '队列已满不带入队前到期标记');
  scheduler.drain();
});

test('队列 FIFO：按进入顺序选择可启动的请求，某路由满载不阻止其他路由启动', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 1, perSession: 4, models: [{ provider: 'p', model: 'm', max: 1 }] });
  const first = await scheduler.acquire({ sessionId: 's1', route: 'p/m' });
  assert.equal(first.ok, true);
  const order = [];
  const w1 = scheduler.acquire({ sessionId: 's1', route: 'p/m', queueTimeoutMs: 5000 }).then((r) => { order.push(`w1:${r.ok}`); return r; });
  const w2 = scheduler.acquire({ sessionId: 's1', route: 'q/n', queueTimeoutMs: 5000 }).then((r) => { order.push(`w2:${r.ok}`); return r; });
  const w3 = scheduler.acquire({ sessionId: 's1', route: 'q/n', queueTimeoutMs: 5000 }).then((r) => { order.push(`w3:${r.ok}`); return r; });
  await tick();
  assert.equal(scheduler.stats().queued, 3);
  first.release();
  await tick();
  // 全局只有 1 个执行位：w1（p/m）在全局层面可启动；释放后 w2 启动，w3 等待。
  const r1 = await w1;
  assert.equal(r1.ok, true, '队首 w1 启动');
  r1.release();
  await tick();
  const r2 = await w2;
  assert.equal(r2.ok, true);
  r2.release();
  const r3 = await w3;
  assert.equal(r3.ok, true);
  r3.release();
  assert.deepEqual(order, ['w1:true', 'w2:true', 'w3:true']);
});

test('某路由满载不阻止其他路由启动：放宽路由容量后唤醒队列', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 4, perSession: 4, models: [{ provider: 'p', model: 'm', max: 1 }] });
  const a = await scheduler.acquire({ sessionId: 's1', route: 'p/m' });
  const blocked = scheduler.acquire({ sessionId: 's2', route: 'p/m', queueTimeoutMs: 5000 });
  const other = scheduler.acquire({ sessionId: 's3', route: 'q/n', queueTimeoutMs: 5000 });
  await tick();
  assert.equal(scheduler.stats().queued, 1, '只有 p/m 的排队，q/n 直接启动');
  const otherResult = await other;
  assert.equal(otherResult.ok, true);
  scheduler.update({ models: [{ provider: 'p', model: 'm', max: 2 }] });
  const blockedResult = await blocked;
  assert.equal(blockedResult.ok, true, '放宽路由容量后主动唤醒队列');
  otherResult.release();
  blockedResult.release();
  a.release();
  assert.equal(scheduler.stats().running, 0);
});

test('收紧容量不抢占在途审查；缩小队列容量不丢弃已排队请求', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 2, perSession: 4, queueMax: 4 });
  const a = await scheduler.acquire({ sessionId: 's1' });
  const b = await scheduler.acquire({ sessionId: 's2' });
  const w = scheduler.acquire({ sessionId: 's3', queueTimeoutMs: 10000 });
  await tick();
  assert.equal(scheduler.stats().running, 2);
  scheduler.update({ max: 1, queueMax: 0 });
  assert.equal(scheduler.stats().running, 2, '收紧后在途审查继续');
  a.release();
  // max=1 时 b 仍占位，w 仍排队（没有因 queueMax=0 被丢弃）。
  await tick();
  assert.equal(scheduler.stats().queued, 1);
  b.release();
  const r = await w;
  assert.equal(r.ok, true, '腾出执行位后已排队请求启动');
  r.release();
});

test('排队上限与审查预算同时有效，先到者结束；预算在排队期间耗尽按 review-budget', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 0 });
  const t0 = clock.mono();
  const q = scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 1000, reviewDeadlineAt: t0 + 300 });
  await tick();
  clock.advance(300);
  const r = await q;
  assert.equal(r.reason, 'review-budget', '审查预算先到');
  const q2 = scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 200, reviewDeadlineAt: clock.mono() + 10000 });
  await tick();
  clock.advance(200);
  assert.equal((await q2).reason, 'queue-timeout', '排队上限先到');
  const q3 = await scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 5000, reviewDeadlineAt: clock.mono() });
  assert.equal(q3.ok, false);
  assert.equal(q3.reason, 'review-budget', '入队时预算已耗尽立即结束');
});

test('排队期间取消：离开队列并按 cancelled 结束；启动后取消信号不再影响执行位', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 0 });
  const controller = new AbortController();
  const q = scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 5000, signal: controller.signal });
  await tick();
  assert.equal(scheduler.stats().queued, 1);
  controller.abort();
  assert.equal((await q).reason, 'cancelled');
  assert.equal(scheduler.stats().queued, 0);
  assert.equal(clock.pending(), 0, '取消后不留计时器');
  scheduler.update({ max: 1 });
  const c2 = new AbortController();
  const got = await scheduler.acquire({ sessionId: 's1', signal: c2.signal });
  assert.equal(got.ok, true);
  c2.abort();
  assert.equal(scheduler.stats().running, 1, '启动后中止信号不改变执行位，仍需 release');
  got.release();
  got.release();
  assert.equal(scheduler.stats().running, 0, 'release 幂等');
  const pre = await scheduler.acquire({ sessionId: 's1', signal: AbortSignal.abort() });
  // 已中止信号但有空位：直接启动（调用方按自己的信号处理），这里只断言不悬挂。
  assert.equal(typeof pre.ok, 'boolean');
  pre.release?.();
});

test('drain：停止时排队请求按给定原因结束，在途请求由调用方 release', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 1 });
  const running = await scheduler.acquire({ sessionId: 's1' });
  const w = scheduler.acquire({ sessionId: 's2', queueTimeoutMs: 10000 });
  await tick();
  scheduler.drain('cancelled');
  assert.equal((await w).reason, 'cancelled');
  assert.equal(scheduler.stats().running, 1);
  running.release();
  assert.equal(scheduler.stats().running, 0);
});

// ── 自旧 lib/scheduler.js 迁入、仍保护用户结果的反例（ISS-526）──────────────────

test('队首被阻断不拦住其后可运行者：会话窗或路由窗满载的队首等待者不阻塞其他等待者接力', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  // 会话窗阻断队首：s1 与 s2 各占自己的会话窗（perSession=1），全局窗 2 恰满。
  scheduler.update({ max: 2, perSession: 1, queueMax: 8 });
  const a = await scheduler.acquire({ sessionId: 's1', route: 'p/m' });
  const b = await scheduler.acquire({ sessionId: 's2', route: 'q/n' });
  // 排队顺序：先 s1 的第二路（队首，自身会话窗已满），后 s3（三窗都有空位，只是全局窗已满）。
  const blockedHead = scheduler.acquire({ sessionId: 's1', route: 'q/n', queueTimeoutMs: 5000 });
  const runnableTail = scheduler.acquire({ sessionId: 's3', route: 'q/n', queueTimeoutMs: 5000 });
  await tick();
  assert.equal(scheduler.stats().queued, 2);
  // 释放 s2 的全局位：唤醒从队首找首个三窗有空位者——s1 第二路被会话窗挡住，s3 跳过它接力。
  b.release();
  await tick();
  const tail = await runnableTail;
  assert.equal(tail.ok, true, '被阻断的队首不拦住后续等待者');
  assert.equal(scheduler.stats().queued, 1, '队首仍在队列（其会话窗未释放），既未启动也未丢弃');
  assert.equal(scheduler.stats().runningBySession.s1, 1, '队首没有被放行');
  a.release();
  const head = await blockedHead;
  assert.equal(head.ok, true, '会话窗释放后队首照常接力');
  tail.release();
  head.release();
  assert.equal(scheduler.stats().running, 0);
  // 路由窗阻断队首：p/m 满载的队首不阻塞 q/n 的等待者。
  scheduler.update({ max: 2, perSession: 4, models: [{ provider: 'p', model: 'm', max: 1 }] });
  const c = await scheduler.acquire({ sessionId: 's4', route: 'p/m' });
  const d = await scheduler.acquire({ sessionId: 's5', route: 'q/n' });
  const routeHead = scheduler.acquire({ sessionId: 's6', route: 'p/m', queueTimeoutMs: 5000 });
  const routeTail = scheduler.acquire({ sessionId: 's7', route: 'q/n', queueTimeoutMs: 5000 });
  await tick();
  assert.equal(scheduler.stats().queued, 2);
  d.release();
  await tick();
  const routeTailResult = await routeTail;
  assert.equal(routeTailResult.ok, true, '路由窗挡住队首时，其他路由的等待者照常接力');
  assert.equal(scheduler.stats().queued, 1);
  c.release();
  const routeHeadResult = await routeHead;
  assert.equal(routeHeadResult.ok, true, '路由窗释放后队首照常接力');
  routeTailResult.release();
  routeHeadResult.release();
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0);
});

test('入队前已中止的请求不占队列名额；队首等待者中止后后续等待者照常接力', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 1, queueMax: 1 });
  const running = await scheduler.acquire({ sessionId: 'a' });
  // 执行位已满、队列只剩一个名额：已中止的请求根本不入队，名额留给后面的未中止请求。
  const preAborted = await scheduler.acquire({ sessionId: 'b', queueTimeoutMs: 1000, signal: AbortSignal.abort() });
  assert.equal(preAborted.reason, 'cancelled');
  assert.equal(preAborted.waitedMs, 0);
  assert.equal(scheduler.stats().queued, 0, '已中止的请求不占名额');
  const controller = new AbortController();
  const head = scheduler.acquire({ sessionId: 'c', queueTimeoutMs: 5000, signal: controller.signal });
  await tick();
  const overflow = await scheduler.acquire({ sessionId: 'd', queueTimeoutMs: 5000 });
  assert.equal(overflow.reason, 'queue-full', '名额由未中止的队首占用');
  // 队首中止：即时移出并清计时器，不占用后续唤醒机会。
  controller.abort('user cancelled');
  assert.equal((await head).reason, 'cancelled');
  assert.equal(scheduler.stats().queued, 0);
  const tail = scheduler.acquire({ sessionId: 'e', queueTimeoutMs: 5000 });
  await tick();
  assert.equal(scheduler.stats().queued, 1);
  running.release();
  const tailResult = await tail;
  assert.equal(tailResult.ok, true, '队首中止后后续等待者照常接力');
  tailResult.release();
  assert.equal(scheduler.stats().cancelled, 2);
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0, '中止与启动都不留计时器');
});

test('会话窗放宽：perSession=2 时同会话两路并发，全局窗仍受限', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 2, perSession: 2 });
  const a = await scheduler.acquire({ sessionId: 's1' });
  const b = await scheduler.acquire({ sessionId: 's1' });
  assert.equal(a.ok && b.ok, true, '同会话两路同时启动');
  const third = scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 1000 });
  const other = scheduler.acquire({ sessionId: 's2', queueTimeoutMs: 1000 });
  await tick();
  assert.equal(scheduler.stats().runningBySession.s1, 2);
  assert.equal(scheduler.stats().queued, 2, '全局窗 2 已满：同会话第三路与他会话都排队');
  clock.advance(1000);
  assert.equal((await third).reason, 'queue-timeout');
  assert.equal((await other).reason, 'queue-timeout');
  a.release();
  b.release();
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0);
});

test('交接处复核排队截止：等待者的排队上限已过而计时器尚未触发时，释放不放行它——按到期结算，空位让给其后等待者', async () => {
  // 只借 fakeClock 的计时器而不推进它：模拟事件循环受阻、计时器晚于到点触发；单调时钟单独推进。
  const clock = fakeClock();
  let mono = 1000;
  const scheduler = createScheduler({ now: () => mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 1, queueMax: 4 });
  const running = await scheduler.acquire({ sessionId: 'a' });
  const stale = scheduler.acquire({ sessionId: 'b', queueTimeoutMs: 5000 });
  await tick();
  mono = 7000; // 越过 b 的排队截止（1000＋5000），计时器尚未触发
  const later = scheduler.acquire({ sessionId: 'c', queueTimeoutMs: 5000 });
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
  // 对照：审查预算先到时，交接处复核按 review-budget 结算。
  const again = await scheduler.acquire({ sessionId: 'a' });
  const budgeted = scheduler.acquire({ sessionId: 'b', queueTimeoutMs: 5000, reviewDeadlineAt: mono + 1000 });
  await tick();
  mono += 1000; // 预算截止已到、排队上限（＋5000）未到
  again.release();
  const budgetedResult = await budgeted;
  assert.equal(budgetedResult.ok, false);
  assert.equal(budgetedResult.reason, 'review-budget', '预算先到按审查预算结算');
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0, '到期结算取消未触发的计时器');
});

// ── ISS-586：两个截止都已过去时按先到者归类 ─────────────────────────────────

test('ISS-586：两个截止都已过去时按先到者归类——排队上限先到记 queue-timeout（交接处复核、计时器晚于到点触发）', async () => {
  // 审查者探针的形态：queuedAt=0、queueTimeoutMs=1000、reviewDeadlineAt=2000，事件循环受阻到 now=3000 才释放执行位。
  // 只借 fakeClock 的计时器而不推进它：单调时钟单独推进，模拟计时器晚于到点触发。
  const clock = fakeClock();
  let mono = 0;
  const scheduler = createScheduler({ now: () => mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 1, queueMax: 4 });
  const running = await scheduler.acquire({ sessionId: 'a' });
  const queued = scheduler.acquire({ sessionId: 'b', queueTimeoutMs: 1000, reviewDeadlineAt: 2000 });
  await tick();
  assert.equal(scheduler.stats().queued, 1);
  mono = 3000; // 排队截止 1000 与预算截止 2000 都已过去，计时器尚未触发
  running.release();
  const result = await queued;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'queue-timeout', '排队上限先到：不能因为预算也已过期就记 review-budget');
  assert.equal(result.waitedMs, 3000);
  assert.equal(scheduler.stats().budgetExhausted, 0);
  assert.equal(scheduler.stats().timedOut, 1);
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0, '到期结算取消未触发的计时器');
  // 计时器晚于到点触发：没有执行位，按先到者 1000ms 武装的计时器在两个截止都过去后才运行，归类相同。
  const blocked = createScheduler({ now: () => mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  blocked.update({ max: 0 });
  const late = blocked.acquire({ sessionId: 'c', queueTimeoutMs: 1000, reviewDeadlineAt: mono + 2000 });
  await tick();
  assert.equal(blocked.stats().queued, 1);
  mono += 4000;
  clock.advance(1000);
  const lateResult = await late;
  assert.equal(lateResult.reason, 'queue-timeout', '计时器晚触发时同样按先到者结算');
  assert.equal(blocked.stats().budgetExhausted, 0);
  assert.equal(blocked.stats().timedOut, 1);
  // 两个截止落在同一时刻：按排队上限（请求自身的时限），不因预算相等而改记审查预算。
  const tied = blocked.acquire({ sessionId: 'c', queueTimeoutMs: 1000, reviewDeadlineAt: mono + 1000 });
  await tick();
  mono += 1000;
  clock.advance(1000);
  assert.equal((await tied).reason, 'queue-timeout', '截止相等时按排队上限');
  assert.equal(blocked.stats().budgetExhausted, 0);
  assert.equal(clock.pending(), 0);
});

test('ISS-586：两个截止都已过去时按先到者归类——审查预算先到记 review-budget（交接处复核、计时器晚于到点触发）', async () => {
  const clock = fakeClock();
  let mono = 0;
  const scheduler = createScheduler({ now: () => mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 1, queueMax: 4 });
  const running = await scheduler.acquire({ sessionId: 'a' });
  const queued = scheduler.acquire({ sessionId: 'b', queueTimeoutMs: 3000, reviewDeadlineAt: 1000 });
  await tick();
  mono = 5000; // 预算截止 1000 与排队截止 3000 都已过去
  running.release();
  const result = await queued;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'review-budget', '预算先到：排队上限也在之后过期，仍记审查预算');
  assert.equal(result.waitedMs, 5000);
  assert.equal(scheduler.stats().budgetExhausted, 1);
  assert.equal(scheduler.stats().timedOut, 0);
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0, '到期结算取消未触发的计时器');
  // 计时器晚于到点触发：按先到者 1000ms 武装的计时器在两个截止都过去后才运行。
  const blocked = createScheduler({ now: () => mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  blocked.update({ max: 0 });
  const late = blocked.acquire({ sessionId: 'c', queueTimeoutMs: 3000, reviewDeadlineAt: mono + 1000 });
  await tick();
  mono += 5000;
  clock.advance(1000);
  const lateResult = await late;
  assert.equal(lateResult.reason, 'review-budget', '计时器晚触发时同样按先到者结算');
  assert.equal(blocked.stats().budgetExhausted, 1);
  assert.equal(blocked.stats().timedOut, 0);
  assert.equal(clock.pending(), 0);
});

// 入队时复核与计时器到点、交接处复核同一口径：排队上限为 0 时，预算截止严格早于入队时刻是审查预算先到。

test('ISS-586：入队时排队上限为 0 而审查预算严格更早耗尽——不进队列，按先到者记 review-budget（审查者 C 探针）', async () => {
  // 探针形态：max=0、queuedAt=100、queueTimeoutMs=0、reviewDeadlineAt=99。旧实现只要 queueTimeoutMs 为 0 就记排队超时。
  const clock = fakeClock();
  let mono = 100;
  const scheduler = createScheduler({ now: () => mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 0 });
  const queuedAt = mono;
  let queued = 0;
  const result = await scheduler.acquire({ sessionId: 's', queueTimeoutMs: 0, reviewDeadlineAt: queuedAt - 1, onQueueing: () => { queued += 1; } });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'review-budget', '预算截止严格早于入队时刻：先到者是审查预算，不记排队超时');
  assert.equal(result.queuedAt, queuedAt);
  assert.equal(result.waitedMs, 0);
  assert.equal(scheduler.stats().budgetExhausted, 1);
  assert.equal(scheduler.stats().timedOut, 0);
  assert.equal(scheduler.stats().queued, 0, '没有进入队列');
  assert.equal(scheduler.stats().running, 0);
  assert.equal(clock.pending(), 0, '没有留下计时器');
  assert.equal(queued, 0, '入队前已到期不进入排队阶段、不触发回调：调用方不会把请求标成已排队');
  assert.equal(result.expiredBeforeQueue, true, '结果标明入队前已到期，调用方据此不说预算“实际发生在排队”');
  // 对照：预算截止晚于入队时刻时，queueTimeoutMs=0 仍立即按排队超时结束（需要排队即超时）。
  const later = await scheduler.acquire({ sessionId: 's', queueTimeoutMs: 0, reviewDeadlineAt: mono + 1000 });
  assert.equal(later.ok, false);
  assert.equal(later.reason, 'queue-timeout');
  assert.equal(scheduler.stats().budgetExhausted, 1);
  assert.equal(scheduler.stats().timedOut, 1);
});

test('ISS-586：入队时排队上限为 0 且预算截止与入队时刻相等——按排队上限记 queue-timeout（相等不算预算先到）', async () => {
  const clock = fakeClock();
  let mono = 100;
  const scheduler = createScheduler({ now: () => mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 0 });
  const tied = await scheduler.acquire({ sessionId: 's', queueTimeoutMs: 0, reviewDeadlineAt: mono });
  assert.equal(tied.ok, false);
  assert.equal(tied.reason, 'queue-timeout', '预算截止与入队时刻相等：按请求自身的时限记排队超时，与计时器到点、交接处复核同一口径');
  assert.equal(tied.waitedMs, 0);
  assert.equal(scheduler.stats().timedOut, 1);
  assert.equal(scheduler.stats().budgetExhausted, 0);
  assert.equal(scheduler.stats().queued, 0);
  assert.equal(clock.pending(), 0);
  // 不带预算截止的 queueTimeoutMs=0 形态不受影响。
  const plain = await scheduler.acquire({ sessionId: 's', queueTimeoutMs: 0 });
  assert.equal(plain.reason, 'queue-timeout');
  assert.equal(scheduler.stats().timedOut, 2);
  assert.equal(scheduler.stats().budgetExhausted, 0);
  // 排队上限大于 0 而预算截止已到：仍是审查预算先到（原有形态）。
  const budgeted = await scheduler.acquire({ sessionId: 's', queueTimeoutMs: 5000, reviewDeadlineAt: mono });
  assert.equal(budgeted.reason, 'review-budget');
  assert.equal(scheduler.stats().budgetExhausted, 1);
  assert.equal(scheduler.stats().timedOut, 2);
});

// 入队前已到期的请求没有进入排队阶段：不触发 onQueueing，失败结果带 expiredBeforeQueue；排队中到期仍触发 onQueueing 一次、不带该标记。

test('ISS-586：入队前已到期的立即失败不触发 onQueueing、结果带 expiredBeforeQueue；进入排队阶段后到期仍触发 onQueueing 一次且不带该标记', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 0, queueMax: 4 });
  let queuedCalls = 0;
  const onQueueing = () => { queuedCalls += 1; };
  // 审查者 C 的场景：预算截止严格早于入队时刻、排队上限为 0——请求没有进入排队阶段。
  const before = await scheduler.acquire({ sessionId: 's', queueTimeoutMs: 0, reviewDeadlineAt: clock.mono() - 1, onQueueing });
  assert.equal(before.ok, false);
  assert.equal(before.reason, 'review-budget');
  assert.equal(before.expiredBeforeQueue, true, '结果标明入队前已到期');
  assert.equal(queuedCalls, 0, '立即失败不调用 onQueueing：调用方不会把请求标成已排队');
  assert.equal(scheduler.stats().queued, 0);
  // 排队上限为 0 的立即超时（没有预算截止）同样没有进入排队阶段：同一标记，同样不触发 onQueueing。
  const queueLimit = await scheduler.acquire({ sessionId: 's', queueTimeoutMs: 0, onQueueing });
  assert.equal(queueLimit.reason, 'queue-timeout');
  assert.equal(queueLimit.expiredBeforeQueue, true);
  assert.equal(queuedCalls, 0);
  // 对照：预算截止晚于入队时刻时请求进入排队阶段并入队列——onQueueing 同步调用一次；预算在排队中耗尽后结果不带该标记。
  const during = scheduler.acquire({ sessionId: 's', queueTimeoutMs: 5000, reviewDeadlineAt: clock.mono() + 300, onQueueing });
  assert.equal(queuedCalls, 1, '进入排队阶段时同步调用一次');
  assert.equal(scheduler.stats().queued, 1);
  await tick();
  clock.advance(300);
  const duringResult = await during;
  assert.equal(duringResult.reason, 'review-budget', '预算在排队中耗尽');
  assert.equal(duringResult.expiredBeforeQueue, undefined, '排队中到期不带入队前标记');
  assert.equal(duringResult.waitedMs, 300);
  assert.equal(queuedCalls, 1, '整个过程 onQueueing 只调用一次');
  // 正常启动的结果没有该标记。
  scheduler.update({ max: 1 });
  const started = await scheduler.acquire({ sessionId: 's' });
  assert.equal(started.ok, true);
  assert.equal(started.expiredBeforeQueue, undefined);
  started.release();
  assert.equal(scheduler.stats().budgetExhausted, 2);
  assert.equal(scheduler.stats().timedOut, 1);
  assert.equal(clock.pending(), 0);
});
