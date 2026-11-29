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

test('容量 0：max=0 或 perSession=0 或路由 max=0 时都需排队到超时；queueMax=0 不建队列立即结束', async () => {
  const clock = fakeClock();
  const scheduler = createScheduler({ now: clock.mono, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  scheduler.update({ max: 0, queueMax: 8 });
  const p = scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 500 });
  let queued = 0;
  const q = scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 500, onQueued: () => { queued += 1; } });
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
  scheduler.update({ queueMax: 0 });
  scheduler.update({ max: 0 });
  const full = await scheduler.acquire({ sessionId: 's1', queueTimeoutMs: 10000 });
  assert.equal(full.reason, 'queue-full', 'queueMax=0：无槽位时立即按队列满结束');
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
