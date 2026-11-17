import assert from 'node:assert/strict';
import test from 'node:test';
import { adoptSchedulerFacade, createScheduler, createSchedulerCore } from '../lib/scheduler.js';

/** 可手动放行的任务。 */
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 等一次宏任务，让调度器推进队列。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('全局并发上限：超出上限的任务排队等待', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 1000 });
  const first = deferred();
  const started = [];
  const runA = scheduler.run({ sessionId: 'a', callId: '1' }, async () => {
    started.push('a');
    return first.promise;
  });
  const runB = scheduler.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  assert.deepEqual(started, ['a']);
  assert.equal(scheduler.state().queued, 1);
  first.resolve('a');
  assert.deepEqual(await runA, { ok: true, value: 'a' });
  assert.deepEqual(await runB, { ok: true, value: 'b' });
  assert.deepEqual(started, ['a', 'b']);
});

test('同一会话串行 1：第二个任务排队', async () => {
  const scheduler = createScheduler({ max: 2, queueMax: 4, queueTimeoutMs: 1000 });
  const first = deferred();
  const started = [];
  const runA = scheduler.run({ sessionId: 's', callId: '1' }, async () => {
    started.push('1');
    return first.promise;
  });
  const runB = scheduler.run({ sessionId: 's', callId: '2' }, async () => {
    started.push('2');
    return '2';
  });
  await tick();
  assert.deepEqual(started, ['1']);
  first.resolve('1');
  await runA;
  await runB;
  assert.deepEqual(started, ['1', '2']);
});

test('排队上限与排队超时都按拒绝处理；排队超时携带 queueMs 观测', async () => {
  const overflow = createScheduler({ max: 1, queueMax: 1, queueTimeoutMs: 1000 });
  const hold = deferred();
  const running = overflow.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const queued = overflow.run({ sessionId: 'b', callId: '2' }, async () => 'b');
  const rejected = await overflow.run({ sessionId: 'c', callId: '3' }, async () => 'c');
  assert.deepEqual(rejected, { ok: false, reason: 'queue-overflow' });
  hold.resolve('a');
  await running;
  await queued;

  const timeout = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 10 });
  const slow = deferred();
  const runningSlow = timeout.run({ sessionId: 'a', callId: '1' }, () => slow.promise);
  const timedOut = await timeout.run({ sessionId: 'b', callId: '2' }, async () => 'b');
  // 失败包络只在 queue-timeout 带 queueMs（入口→放弃的实际等待），其他失败不带。
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, 'queue-timeout');
  assert.ok(Number.isFinite(timedOut.queueMs) && timedOut.queueMs >= 0, '排队超时必须携带 queueMs');
  slow.resolve('a');
  await runningSlow;
});

test('同键并发不共享在飞任务——各自排队、各自执行（design §5.1）', async () => {
  let calls = 0;
  const scheduler = createScheduler({ max: 2 });
  const task = async () => {
    calls += 1;
    return { decision: 'allow' };
  };
  const [a, b] = await Promise.all([
    scheduler.run({ sessionId: 's', callId: 'c1' }, task),
    scheduler.run({ sessionId: 's', callId: 'c1' }, task),
  ]);
  assert.deepEqual(a, { ok: true, value: { decision: 'allow' } });
  assert.deepEqual(b, { ok: true, value: { decision: 'allow' } });
  assert.equal(calls, 2, '两次投递都真实执行审查（在飞不共享，design §5.1）');
});

test('任务回调收到 queueMs（入口→许可），排队者测量真实等待', async () => {
  let clock = 0;
  const scheduler = createScheduler({ max: 1, queueTimeoutMs: 10_000, now: () => clock });
  const hold = deferred();
  const seen = [];
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, async (queueMs) => {
    seen.push(queueMs);
    await hold.promise;
    return 'a';
  });
  const queued = scheduler.run({ sessionId: 'b', callId: '2' }, async (queueMs) => {
    seen.push(queueMs);
    return 'b';
  });
  await new Promise((resolve) => setImmediate(resolve));
  clock = 25;
  hold.resolve('x');
  await running;
  await queued;
  assert.equal(seen[0], 0, '首个任务立即取得许可：queueMs=0');
  assert.ok(seen[1] >= 25, `排队任务的 queueMs≥排队时长：${seen[1]}`);
});

test('冷却：连续拒绝达到阈值后打开，冷却期结束后恢复', async () => {
  let clock = 0;
  const scheduler = createScheduler({
    max: 1,
    breaker: { consecutiveDenials: 2, windowSize: 10, windowDenials: 5, cooldownMs: 100 },
    now: () => clock,
  });
  scheduler.record('deny');
  scheduler.record('deny');
  assert.equal(scheduler.state().breakerOpen, true);
  const blocked = await scheduler.run({ sessionId: 's', callId: 'c1' }, async () => 'x');
  assert.deepEqual(blocked, { ok: false, reason: 'breaker-open' });

  clock = 200;
  assert.equal(scheduler.state().breakerOpen, false);
  const allowed = await scheduler.run({ sessionId: 's', callId: 'c2' }, async () => 'x');
  assert.deepEqual(allowed, { ok: true, value: 'x' });
});

test('allow 清零连续计数；error 与 deny 同权计数（requirements §4.4）', () => {
  const scheduler = createScheduler({ breaker: { consecutiveDenials: 2, windowSize: 10, windowDenials: 5 } });
  scheduler.record('deny');
  scheduler.record('allow');
  // error 计入 consecutive 与 window（requirements §4.4：失败与拒绝同权计数）。
  scheduler.record('error');
  assert.equal(scheduler.state().consecutive, 1);
  assert.equal(scheduler.state().breakerOpen, false);
  // 变异对照：record 对 error 继续早退时 consecutive 停在 0，下一断言红。
  scheduler.record('error');
  assert.equal(scheduler.state().breakerOpen, true, 'error 连发达阈值同样打开冷却');
});

test('任务抛错收敛为失败结果，许可仍被释放', async () => {
  const scheduler = createScheduler({ max: 1 });
  const failed = await scheduler.run({ sessionId: 's', callId: 'c1' }, async () => {
    throw new Error('boom');
  });
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /boom/);
  assert.equal(scheduler.state().inFlight, 0);
});

// ── 任务不共享与失败不缓存（design §5.1） ────────────────────────────────────

test('缺 callId 不共享：同会话两个无 callId 请求各自执行', async () => {
  let calls = 0;
  const scheduler = createScheduler({ max: 4 });
  const task = async () => {
    calls += 1;
    return calls;
  };
  const [a, b] = await Promise.all([
    scheduler.run({ sessionId: 's' }, task),
    scheduler.run({ sessionId: 's' }, task),
  ]);
  // 变异对照：键若塌缩为 `会话:-` 时两请求会共享同一结果（calls=1、值相等）。
  assert.equal(calls, 2, '缺 callId 的并发请求必须各自执行');
  assert.notEqual(a.value, b.value);
});

test('失败结果不复用：queue-timeout 后同 callId 重发重新执行', async () => {
  let calls = 0;
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 10 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const failed = await scheduler.run({ sessionId: 'b', callId: '2' }, async () => {
    calls += 1;
    return 'never';
  });
  assert.equal(failed.ok, false, '占满时应按 queue-timeout 拒绝');
  hold.resolve('a');
  await running;
  // 变异对照：实现若复用任何失败结果，重发不会重新执行（calls 保持 0）——调度器任何结果均不复用
  // （lib/scheduler.js 头注契约），失败也不享受缓存。
  const retried = await scheduler.run({ sessionId: 'b', callId: '2' }, async () => {
    calls += 1;
    return 'ok';
  });
  assert.deepEqual(retried, { ok: true, value: 'ok' });
  assert.equal(calls, 1, '失败结果不得缓存，重发必须重新执行');
});

test('无 callId 的并发请求各自执行；大批量顺序执行后状态干净', async () => {
  let calls = 0;
  const scheduler = createScheduler({ max: 4 });
  const task = async () => {
    calls += 1;
    return calls;
  };
  const [a, b] = await Promise.all([
    scheduler.run({ sessionId: 's' }, task),
    scheduler.run({ sessionId: 's' }, task),
  ]);
  assert.equal(calls, 2, '缺 callId 的并发请求必须各自执行');
  assert.notEqual(a.value, b.value);

  // 大批量顺序执行：全部完成、无遗留（调度器状态不含 dedupe 键）。
  for (let index = 0; index < 500; index += 1) {
    await scheduler.run({ sessionId: 's', callId: `c${index}` }, async () => index);
  }
  assert.equal(scheduler.state().inFlight, 0);
  assert.equal('dedupeSize' in scheduler.state(), false, '调度器状态不含 dedupe 键');
  const again = await scheduler.run({ sessionId: 's', callId: 'c499' }, async () => 'again');
  assert.deepEqual(again, { ok: true, value: 'again' }, '重发同键重新执行，不复用任何缓存');
});

// ── 排队与冷却零值的现行边界（design §5.1） ────────

test('queueMax=0 → 满载时不排队，直接按 queue-overflow 拒绝', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 0, queueTimeoutMs: 1000 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const rejected = await scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'never');
  // 现行边界：全局排队上限 0＝不设等待位，争用时立即拒绝（不是无限排队）。
  assert.deepEqual(rejected, { ok: false, reason: 'queue-overflow' });
  hold.resolve('a');
  await running;
});

test('queueTimeoutMs=0 → 争用请求拿不到立即释放的许可即按排队超时拒绝', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 0 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const timedOut = await scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'never');
  // 现行边界（design §5.1 判定点在入队处）：零等待上限＝需要排队即到点——三窗无空位时同步
  // 按排队超时结算，不创建排队项、不挂零毫秒计时器；失败包络同样携带武装值 timeoutMs=0。
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, 'queue-timeout');
  assert.equal(timedOut.timeoutMs, 0, '同步拒绝携带入队时武装的等待上限 0');
  assert.ok(Number.isFinite(timedOut.queueMs), '零等待超时同样携带 queueMs 观测');
  hold.resolve('a');
  await running;
  // 许可空出后新请求照常执行（零值只影响争用期的等待）。
  const after = await scheduler.run({ sessionId: 'b', callId: '3' }, async () => 'ok');
  assert.deepEqual(after, { ok: true, value: 'ok' });
});

test('queueTimeoutMs=0 同轮释放不再竞争：判定点在入队处，同轮释放照常放行后续新请求', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 0 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  // 零值语义改定：需要排队即到点——入队处同步拒绝（旧语义靠零毫秒计时器在下一宏任务生效，
  // 入队后同轮的释放唤醒会先于计时器触发放行该请求，与「0 立即到点」矛盾）。同轮释放的
  // 正例改为：争用请求被拒后，持位任务同轮结束、空位经既有唤醒路径让后续新请求照常执行。
  const queued = scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'ran');
  hold.resolve('done');
  assert.deepEqual(await queued, { ok: false, reason: 'queue-timeout', timeoutMs: 0, queueMs: 0 }, '入队即按零值同步结算（queueMs 观测为 0），不因同轮释放改判');
  assert.equal((await running).ok, true);
  const next = await scheduler.run({ sessionId: 'b', callId: '3' }, async () => 'ran');
  assert.deepEqual(next, { ok: true, value: 'ran' }, '空位让给后续请求（同轮释放的正例）');
});

test('正等待上限同轮释放正例：非零排队项在等待期内被释放唤醒，先于到点获许可照常执行', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 5000 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  // 非零等待语义不变：排队项在场等待，持位任务释放（微任务链）即唤醒 drain、许可交接，
  // 不等计时器到点——正例保留（与零值同步判定互补，两种语义各自成立）。
  const queued = scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'ran');
  hold.resolve('done');
  assert.equal((await running).ok, true);
  assert.deepEqual(await queued, { ok: true, value: 'ran' });
});

test('queueMax=0 且 queueTimeoutMs=0 → 队列满判定先于零值等待判定，按 queue-overflow 拒绝', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 0, queueTimeoutMs: 0 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const rejected = await scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'never');
  // 溢出与零值等待同时命中时溢出保持先决（不设等待位的判定先于「需要排队即到点」）。
  assert.deepEqual(rejected, { ok: false, reason: 'queue-overflow' });
  hold.resolve('a');
  await running;
});

test('零排队同步判定结构负例：同步拒绝不创建排队项（移除入队处判定即红）', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 0 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const rejected = await scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'never');
  assert.equal(rejected.reason, 'queue-timeout');
  // 同步判定＝不创建排队项：拒绝后队列观测立即为空（旧语义入队后至少等到零毫秒计时器
  // 触发的下一宏任务，此刻仍在队——移除入队处判定时本断言变红）。
  assert.equal(scheduler.state().queued, 0, '同步拒绝不占排队名额');
  hold.resolve('a');
  await running;
});

test('释放唤醒处截止复核：等待者截止已过而计时器未触发 → 按排队超时结算并跳过，空位让给后续等待者', async () => {
  // 时钟注入（now 供 drain 复核，计时器走真实 setTimeout）：等待者入队后推进注入时钟越过
  // 其截止（enteredAt＋queueTimeoutMs），再释放持位任务——唤醒路径复核截止先于许可交接，
  // 越界等待者按排队超时结算、不启动任务；空位交给其后的等待者。
  let clock = 1000;
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 5000, now: () => clock });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const stale = scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'stale-should-not-run');
  await tick();
  clock = 7000; // 越过等待者截止（1000＋5000＝6000），计时器（真实 5s）远未到点。
  const later = scheduler.run({ sessionId: 'c', callId: '3' }, async () => 'later');
  hold.resolve('a');
  const staleResult = await stale;
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.reason, 'queue-timeout', '唤醒处截止复核按排队超时结算（不启动任务）');
  assert.equal(staleResult.timeoutMs, 5000, '失败包络携带入队时武装的等待上限');
  assert.deepEqual(await later, { ok: true, value: 'later' }, '空位让给后续等待者照常执行');
  assert.equal((await running).ok, true);
});

test('排队计时器取消优先：到点回调时中止标志已置 → 按 queue-aborted 结算，先到者不被到界改判', async () => {
  // 非监听信号形态（宿主之外的直调契约允许 signal 仅带 aborted 旗标）：中止监听挂不上、
  // 计时器照常到点——回调读到的中止状态优先于到界（design §4.3/§5.1 取消与到界同拍取消优先）。
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 20 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const signal = { aborted: false };
  const queued = scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'never', { signal });
  await tick();
  signal.aborted = true; // 计时器到点前置中止旗标（同拍窗口内取消先于到界）。
  const result = await queued;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'queue-aborted', '计时器到点读到的中止优先：按排队中止结算');
  hold.resolve('a');
  await running;
});

test('cooldownMs=0 → 冷却打开后下次检查即恢复（零时长冷却）', async () => {
  let clock = 0;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 2, windowSize: 10, windowDenials: 5, cooldownMs: 0 },
    now: () => clock,
  });
  scheduler.record('deny');
  scheduler.record('deny');
  // 现行边界：冷却时长 0＝now()-openedAt>=0 恒真，下次 run 前检查即自动关闭并清零计数。
  const allowed = await scheduler.run({ sessionId: 's', callId: 'c1' }, async () => 'x');
  assert.deepEqual(allowed, { ok: true, value: 'x' }, '零时长冷却不拦截后续请求');
  assert.equal(scheduler.state().consecutive, 0, '自动关闭同时清空连续计数');
});

// ── error 计入冷却窗口（design §5.3） ──────────────────────────────────────

test('调度器层连续 error 达 consecutiveDenials → 冷却打开，冷却期结束后恢复', async () => {
  let clock = 0;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 3, windowSize: 10, windowDenials: 5, cooldownMs: 100 },
    now: () => clock,
  });
  scheduler.record('error');
  scheduler.record('error');
  assert.equal(scheduler.state().breakerOpen, false, '两次 error 未达阈值');
  scheduler.record('error');
  assert.equal(scheduler.state().breakerOpen, true, '第三次 error 打开冷却（与 deny 同权）');
  const blocked = await scheduler.run({ sessionId: 's', callId: 'c1' }, async () => 'x');
  assert.deepEqual(blocked, { ok: false, reason: 'breaker-open' }, '冷却打开后零任务执行');
  clock = 200;
  assert.equal(scheduler.state().breakerOpen, false, '冷却结束自动关闭并清空计数');
});

test('清零语义保持：error、error、allow、error、error → 未打开', () => {
  const scheduler = createScheduler({ breaker: { consecutiveDenials: 3, windowSize: 10, windowDenials: 5 } });
  scheduler.record('error');
  scheduler.record('error');
  scheduler.record('allow');
  scheduler.record('error');
  scheduler.record('error');
  // allow 清零 consecutive：后两次 error 只累计到 2，未达 3；窗口内拒绝计数 4 < 5 也不触发。
  assert.equal(scheduler.state().consecutive, 2);
  assert.equal(scheduler.state().breakerOpen, false, 'allow 清零语义在 error 计数口径下保持');
});

test('queue-overflow 不是审查结论：计数不变', () => {
  const scheduler = createScheduler({ breaker: { consecutiveDenials: 3, windowSize: 10, windowDenials: 5 } });
  // 调度未执行审查（并发饱和、排队超时、冷却中未执行）不计冷却：容量不足不等于已取得审查
  // 结论——按通道故障拒绝并提示稍后重试（requirements §4.3），不得当作审查否定结论计数。
  // 调度失败形态若误入 record 计数，这里立即红。
  scheduler.record('queue-overflow');
  scheduler.record('queue-timeout');
  scheduler.record('breaker-open');
  assert.equal(scheduler.state().consecutive, 0);
  assert.equal(scheduler.state().breakerOpen, false);
});

// ── 取消贯通与失败包络（design §5.1） ──────────────────────────────────────

test('排队中的请求被中止：移出队列、任务不执行、返回 queue-aborted', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 5000 });
  const hold = deferred();
  const started = [];
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const controller = new AbortController();
  const queued = scheduler.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  }, { signal: controller.signal });
  await tick();
  assert.equal(scheduler.state().queued, 1, '中止前在队列中');
  controller.abort('user cancelled');
  const aborted = await queued;
  assert.deepEqual(aborted, { ok: false, reason: 'queue-aborted', aborted: true });
  assert.equal(scheduler.state().queued, 0, '中止即移出队列');
  hold.resolve('a');
  await running;
  assert.deepEqual(started, [], '被中止的排队请求不执行任务');
});

test('入队时信号已中止：不占队列名额，直接 queue-aborted', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 1, queueTimeoutMs: 1000 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  await tick();
  const controller = new AbortController();
  controller.abort('cancelled');
  // 执行位已满、队列仅剩一个名额（queueMax=1）：本请求若入队即占满——已中止的请求根本不占名额。
  const first = await scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'b', { signal: controller.signal });
  assert.deepEqual(first, { ok: false, reason: 'queue-aborted', aborted: true });
  const stillQueued = scheduler.run({ sessionId: 'c', callId: '3' }, async () => 'c');
  await tick();
  assert.equal(scheduler.state().queued, 1, '未中止请求仍可入队（名额未被占用）');
  hold.resolve('a');
  await running;
  assert.deepEqual(await stillQueued, { ok: true, value: 'c' });
});

test('队首等待者中止：即时移出且后续等待者照常接力', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 5000 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const controllerA = new AbortController();
  const started = [];
  const queuedA = scheduler.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('a2');
    return 'a2';
  }, { signal: controllerA.signal });
  const queuedB = scheduler.run({ sessionId: 'c', callId: '3' }, async () => {
    started.push('b2');
    return 'b2';
  });
  await tick();
  // 队首等待者中止：即时移出、清等待计时器，不占用后续唤醒机会。
  controllerA.abort('cancelled');
  assert.deepEqual(await queuedA, { ok: false, reason: 'queue-aborted', aborted: true });
  assert.equal(scheduler.state().queued, 1, '队首移出后只剩后续等待者');
  hold.resolve('a');
  await running;
  assert.deepEqual(await queuedB, { ok: true, value: 'b2' }, '后续等待者照常接力');
  assert.deepEqual(started, ['b2']);
});

test('取得许可后任务启动前复核：已中止不执行任务、执行位即时释放', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 5000 });
  const controller = new AbortController();
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const started = [];
  const queued = scheduler.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  }, { signal: controller.signal });
  await tick();
  // 同一同步段内释放许可并中止：无论中止先于唤醒（排队中止路径）还是落在许可交接后
  // （启动前复核路径），契约一致——任务不启动、不占执行位。
  hold.resolve('a');
  controller.abort('cancelled');
  await running;
  assert.deepEqual(await queued, { ok: false, reason: 'queue-aborted', aborted: true });
  assert.deepEqual(started, []);
  const followUp = await scheduler.run({ sessionId: 'c', callId: '3' }, async () => 'c');
  assert.deepEqual(followUp, { ok: true, value: 'c' }, '执行位已释放');
});

test('排队超时失败包络携带实例实际等待上限 timeoutMs（不在结算时现读配置）', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 25 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const timedOut = await scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'b');
  assert.equal(timedOut.reason, 'queue-timeout');
  assert.equal(timedOut.timeoutMs, 25, '包络携带本实例的排队等待上限');
  assert.ok(Number.isFinite(timedOut.queueMs));
  hold.resolve('a');
  await running;
});

// ── 许可交接处冷却复查（design §5.1） ──────────────────────────────────────

test('冷却许可交接复查：等待期间冷却开启，排队任务不启动（design §5.1）', async () => {
  const scheduler = createScheduler({
    max: 1,
    queueMax: 4,
    queueTimeoutMs: 5000,
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 10000 },
  });
  const hold = deferred();
  const started = [];
  // A 运行中、B 排队（并发上限 1）；A 的任务体内先记录 deny 开启冷却再返回——生产接线
  // （lib/index.js record 在任务体内）同一先计数后释放时序。
  const runA = scheduler.run({ sessionId: 'a', callId: '1' }, async () => {
    started.push('a');
    await hold.promise;
    scheduler.record('deny');
    return 'a';
  });
  const runB = scheduler.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  assert.deepEqual(started, ['a'], 'B 应在排队');
  hold.resolve('a');
  await runA;
  const verdictB = await runB;
  assert.equal(started.length, 1, '冷却开启后尚未开始的排队审查不启动');
  assert.equal(verdictB.ok, false);
  assert.equal(verdictB.reason, 'breaker-open');
  assert.ok(Number.isFinite(verdictB.queueMs) && verdictB.queueMs >= 0, '交接处拒绝携带实际排队时长');
  assert.equal(scheduler.state().inFlight, 0, '执行位不残留');
  // 冷却期内的新请求在入队前被拒：没有等待期、不携带 queueMs（design §5.1 两种形状并存）。
  const fresh = await scheduler.run({ sessionId: 'c', callId: '3' }, async () => 'c');
  assert.deepEqual(fresh, { ok: false, reason: 'breaker-open' });
});

test('冷却第二复查点：取得许可后、任务启动前冷却开启，任务不启动（design §5.1）', async () => {
  let clock = 1000;
  const scheduler = createScheduler({
    max: 1,
    queueMax: 4,
    queueTimeoutMs: 5000,
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 10000 },
    now: () => clock,
  });
  const started = [];
  // 立即取得许可的请求：acquire 同步判定成功后，任务启动前的冷却复查在微任务续体里执行——
  // 在 run 返回与续体运行之间的同步窗口内 record('deny') 开启冷却（其他会话任务的时序）。
  const pending = scheduler.run({ sessionId: 'a', callId: '1' }, async (queueMs) => {
    started.push(queueMs);
    return 'a';
  });
  scheduler.record('deny');
  const verdict = await pending;
  assert.equal(started.length, 0, '任务启动前冷却已开启：不执行任务');
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'breaker-open');
  assert.equal(verdict.queueMs, 0, '立即执行的请求排队时长为 0，交接形状仍携带 queueMs');
  assert.equal(scheduler.state().inFlight, 0, '执行位已释放');
  // 冷却期内的新请求在入队前被拒（对照形状：无等待期、不携带 queueMs）。
  assert.deepEqual(
    await scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'b'),
    { ok: false, reason: 'breaker-open' },
  );
});

test('冷却到期后交接处复查放行：排队等待者照常接力执行', async () => {
  const scheduler = createScheduler({
    max: 1,
    queueMax: 4,
    queueTimeoutMs: 5000,
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 40 },
  });
  const hold = deferred();
  const started = [];
  const runA = scheduler.run({ sessionId: 'a', callId: '1' }, async () => {
    started.push('a');
    // 任务体内先计数开启冷却、再继续占用执行位：等待期间到期由状态读取自判（design §5.1）。
    scheduler.record('deny');
    await hold.promise;
    return 'a';
  });
  const runB = scheduler.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  assert.equal(scheduler.state().breakerOpen, true, '前置：冷却已开启');
  // 等 40ms 冷却到期：不新发请求，冷却状态在下次读取时自清。
  await new Promise((done) => setTimeout(done, 60));
  assert.equal(scheduler.state().breakerOpen, false, '冷却到期已自清');
  hold.resolve('a');
  await runA;
  const verdictB = await runB;
  assert.deepEqual(verdictB, { ok: true, value: 'b' }, '冷却到期后排队任务照常执行');
  assert.deepEqual(started, ['a', 'b']);
});

// ── 三窗调度：会话窗放宽与模型窗（design §12.4，需求增补 H6） ─────────────────

test('会话窗放宽：perSession=2 时同会话两路并发，全局窗仍受限', async () => {
  const scheduler = createScheduler({ max: 2, perSession: 2, queueMax: 4, queueTimeoutMs: 1000 });
  const holdA = deferred();
  const holdB = deferred();
  const started = [];
  const runA = scheduler.run({ sessionId: 's', callId: '1' }, () => {
    started.push('a');
    return holdA.promise;
  });
  const runB = scheduler.run({ sessionId: 's', callId: '2' }, () => {
    started.push('b');
    return holdB.promise;
  });
  await tick();
  // 默认 perSession=1 会把第二路排队；放宽到 2 后同会话两路同时执行（全局窗恰好容纳）。
  assert.deepEqual(started, ['a', 'b'], 'perSession=2：同会话两路并发执行');
  assert.equal(scheduler.state().sessions.s, 2, '会话窗计数＝2');
  // 全局窗第三路（另一会话）仍须排队：三窗取最小，不因会话窗放宽突破全局窗。
  const runC = scheduler.run({ sessionId: 'other', callId: '3' }, async () => 'c');
  await tick();
  assert.equal(scheduler.state().queued, 1, '全局窗满：第三路排队');
  holdA.resolve('a');
  await runA;
  assert.deepEqual(await runC, { ok: true, value: 'c' }, '空位放出后排队者接力');
  holdB.resolve('b');
  await runB;
});

test('模型窗：映射行上限生效，同模型串行、未列出的模型不受限', async () => {
  const scheduler = createScheduler({
    max: 4,
    perSession: 4,
    models: [{ model: 'zai/glm-5.3', max: 1 }],
    queueMax: 8,
    queueTimeoutMs: 5000,
  });
  const holdFirst = deferred();
  const started = [];
  // 同一模型路由的两路：模型窗 1 → 第二路排队，即使全局窗与会话窗都有空位。
  const runA = scheduler.run({ sessionId: 's1', callId: '1', modelKey: 'zai/glm-5.3' }, () => {
    started.push('m1-first');
    return holdFirst.promise;
  });
  const runB = scheduler.run({ sessionId: 's2', callId: '2', modelKey: 'zai/glm-5.3' }, async () => {
    started.push('m1-second');
    return 'b';
  });
  // 未列入映射的另一模型：不受模型级限制，立即执行。
  const runC = scheduler.run({ sessionId: 's3', callId: '3', modelKey: 'other/model-x' }, async () => {
    started.push('m2');
    return 'c';
  });
  await tick();
  assert.deepEqual(started, ['m1-first', 'm2'], '模型窗 1 串行同模型；未列出模型不受限');
  assert.equal(scheduler.state().queued, 1, '同模型第二路在队列');
  holdFirst.resolve('a');
  assert.deepEqual(await runA, { ok: true, value: 'a' });
  assert.deepEqual(await runB, { ok: true, value: 'b' }, '同模型第一路释放后第二路接力');
  assert.deepEqual(await runC, { ok: true, value: 'c' });
  assert.deepEqual(started, ['m1-first', 'm2', 'm1-second']);
});

test('模型窗按实际路由命中：带内斜杠的模型 id 整段匹配，不按首段截断', async () => {
  // 'zai/glm/5.3' 的模型 id 是 'glm/5.3'（内斜杠保留，lib/config.js 解析口径）——
  // 映射行 'zai/glm/5.3' 与请求键 'zai/glm/5.3' 同串才命中；若实现误按首斜杠截断成
  // 'zai/glm'，本测试立即红。
  const scheduler = createScheduler({
    max: 2,
    perSession: 2,
    models: [{ model: 'zai/glm/5.3', max: 1 }],
  });
  const hold = deferred();
  const started = [];
  const runA = scheduler.run({ sessionId: 'a', callId: '1', modelKey: 'zai/glm/5.3' }, () => {
    started.push('a');
    return hold.promise;
  });
  const runB = scheduler.run({ sessionId: 'b', callId: '2', modelKey: 'zai/glm/5.3' }, async () => 'b');
  await tick();
  assert.deepEqual(started, ['a'], '内斜杠路由命中同一模型窗：第二路排队');
  hold.resolve('x');
  await runA;
  assert.deepEqual(await runB, { ok: true, value: 'b' });
});

test('无 modelKey 的请求只经全局与会话窗（解析层无路由不进模型窗）', async () => {
  const scheduler = createScheduler({
    max: 2,
    perSession: 2,
    models: [{ model: 'zai/glm-5.3', max: 1 }],
  });
  const hold = deferred();
  const started = [];
  const runA = scheduler.run({ sessionId: 'a', callId: '1' }, () => {
    started.push('a');
    return hold.promise;
  });
  const runB = scheduler.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  // 即使映射表限制了 zai/glm-5.3，无 modelKey 的请求不受该行约束（两层键互不混用）。
  assert.deepEqual(started, ['a', 'b'], '无模型键不受模型窗约束');
  hold.resolve('x');
  await runA;
  await runB;
});

test('FIFO 跳过被阻断等待者：队首会话窗已满时不拦住其后可运行者', async () => {
  const scheduler = createScheduler({ max: 2, perSession: 1, queueMax: 8, queueTimeoutMs: 5000 });
  const holdS = deferred();
  const holdO = deferred();
  const started = [];
  // 会话 s 与 other 各占自己的会话窗（perSession=1），全局窗 2 恰满。
  const runS = scheduler.run({ sessionId: 's', callId: '1' }, () => {
    started.push('s1');
    return holdS.promise;
  });
  const runO = scheduler.run({ sessionId: 'other', callId: '2' }, () => {
    started.push('o1');
    return holdO.promise;
  });
  await tick();
  assert.deepEqual(started, ['s1', 'o1'], '前置：全局窗满、两会话各一路在飞');
  // 排队顺序：先 s 的第二路（队首，自身会话窗已满），后 other2（可运行）。
  const queuedSameSession = scheduler.run({ sessionId: 's', callId: '3' }, async () => {
    started.push('s2');
    return 's2';
  });
  const queuedOther2 = scheduler.run({ sessionId: 'other2', callId: '4' }, async () => {
    started.push('o2');
    return 'o2';
  });
  await tick();
  assert.equal(scheduler.state().queued, 2);
  // 释放 other 的全局位：唤醒从队首找首个三窗有空位者——s#3 被会话窗挡住，other2#4 跳过它接力。
  holdO.resolve('o1');
  await runO;
  assert.deepEqual(await queuedOther2, { ok: true, value: 'o2' }, '被阻断的队首不拦住后续等待者');
  assert.equal(scheduler.state().queued, 1, '队首仍在队列（其会话窗未释放）');
  holdS.resolve('s1');
  await runS;
  assert.deepEqual(await queuedSameSession, { ok: true, value: 's2' }, '会话窗释放后队首照常接力');
});

// ── 共享窗口热改：读取器现读（design §12.4） ─────────────────────────────────

test('热改收紧不抢占在飞、只拒新到；放宽经既有唤醒路径按新值放行（design §12.4）', async () => {
  let models = [{ model: 'm1/route', max: 1 }];
  const scheduler = createScheduler({
    readConcurrency: () => ({ max: 3, perSession: 3, models, queueMax: 4, queueTimeoutMs: 5000 }),
  });
  const holdM1 = deferred();
  const holdOther = deferred();
  const started = [];
  const runM1 = scheduler.run({ sessionId: 'a', callId: '1', modelKey: 'm1/route' }, () => {
    started.push('m1');
    return holdM1.promise;
  });
  const runOther = scheduler.run({ sessionId: 'b', callId: '2' }, () => {
    started.push('other');
    return holdOther.promise;
  });
  await tick();
  assert.deepEqual(started, ['m1', 'other']);
  // 模型窗 m1:1 已满：同模型第二路排队（全局窗尚有空位，挡它的是模型窗现行值）。
  const queuedM1 = scheduler.run({ sessionId: 'c', callId: '3', modelKey: 'm1/route' }, async () => 'queued');
  await tick();
  assert.equal(scheduler.state().queued, 1);
  // 收紧（模型窗归零）不抢占在飞；此后新到同模型请求：排队容量已满按 queue-overflow 拒绝，
  // 未满则排队等待。本例队列未满、不新发请求，只验证在飞不受影响；随后放宽模型窗到 2。
  models = [{ model: 'm1/route', max: 0 }];
  assert.equal(scheduler.state().inFlight, 2, '收紧不抢占在飞请求');
  models = [{ model: 'm1/route', max: 2 }];
  // 放宽后的放行经既有唤醒路径（design §12.4）：无关任务释放触发 drain，按新值（m1:2）
  // 放行排队者——若实现仍按旧值（m1:1）判定，排队者继续等待直至排队超时。
  holdOther.resolve('other');
  await runOther;
  assert.deepEqual(await queuedM1, { ok: true, value: 'queued' }, '放宽后排队者经唤醒路径按新值放行');
  holdM1.resolve('m1');
  await runM1;
});

test('配置更新的重判定入口 reevaluate（design §12.4）：放宽后无需释放事件即启动等待者；等值调用无动作', async () => {
  let rule = { max: 0, perSession: 1, models: [], queueMax: 8, queueTimeoutMs: 5000 };
  const scheduler = createScheduler({ readConcurrency: () => rule });
  let started = false;
  const run = scheduler.run({ sessionId: 's1', callId: '1' }, async () => {
    started = true;
    return 'done';
  });
  await tick();
  assert.equal(scheduler.state().queued, 1, '全局并发 0：等待者入队');
  scheduler.reevaluate(); // 等值重判定：无空位等待者，无动作
  await tick();
  assert.equal(started, false, '容量未变时重判定不启动等待者');
  rule = { ...rule, max: 1 };
  scheduler.reevaluate(); // 放宽：无需其他任务释放或取消事件
  assert.deepEqual(await run, { ok: true, value: 'done' });
  assert.equal(started, true);
  assert.equal(scheduler.state().queued, 0);
  assert.equal(scheduler.state().inFlight, 0);
  scheduler.reevaluate(); // 队列已空：幂等无动作
  assert.equal(scheduler.state().inFlight, 0);
});

test('读取器抛错或缺项回落默认（2/1/空映射/8/30000），调度不停摆', async () => {
  let broken = false;
  let partial = false;
  const scheduler = createScheduler({
    readConcurrency: () => {
      if (broken) throw new Error('config read failed');
      if (partial) return { max: 4 };
      return { max: 1, perSession: 1, models: [], queueMax: 2, queueTimeoutMs: 1000 };
    },
  });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  await tick();
  // 读取器抛错：缺省 max=2 —— 第二路（另一会话）仍可运行，调度不停摆。
  broken = true;
  const second = await scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'b');
  assert.deepEqual(second, { ok: true, value: 'b' }, '读取器抛错按缺省继续（默认全局窗 2）');
  hold.resolve('x');
  await running;
  // 缺项：只给 max=4，其余回落 perSession=1（同会话第二路排队）。
  partial = true;
  const holdB = deferred();
  const first = scheduler.run({ sessionId: 's', callId: '3' }, () => holdB.promise);
  const queued = scheduler.run({ sessionId: 's', callId: '4' }, async () => 'q');
  await tick();
  assert.equal(scheduler.state().queued, 1, '缺项回落 perSession=1：同会话第二路排队');
  holdB.resolve('y');
  await first;
  assert.deepEqual(await queued, { ok: true, value: 'q' });
});

test('排队等待上限按入队时武装：入队后热改不改在飞排队项的 timeoutMs 包络', async () => {
  let queueTimeoutMs = 20_000;
  const scheduler = createScheduler({ readConcurrency: () => ({ max: 1, perSession: 1, queueMax: 4, queueTimeoutMs }) });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  // 排队项在 20000ms 上限下武装；随后热改到 5ms 不得改写已武装的计时与包络值。
  const queued = scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'b');
  await tick();
  queueTimeoutMs = 5;
  const verdict = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ slow: true }), 300);
    queued.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
  assert.equal(verdict.slow, true, '入队时武装的 20s 上限不被热改 5ms 提前击中');
  hold.resolve('x');
  await running;
  assert.deepEqual(await queued, { ok: true, value: 'b' }, '排队项最终正常执行');
});

// ── 冷却状态快照与手动解除（design §12.3，需求增补 H5） ───────────────────────

test('breakerState：open/openedAt/cooldownMs/remainingMs；到期读点惰性关闭并清计数', () => {
  let clock = 1000;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 500 },
    now: () => clock,
  });
  assert.deepEqual(
    scheduler.breakerState(),
    { open: false, openedAt: null, cooldownMs: 500, remainingMs: 0 },
    '未冷却：openedAt=null、remainingMs=0',
  );
  scheduler.record('deny');
  clock = 1200;
  const openState = scheduler.breakerState();
  assert.equal(openState.open, true);
  assert.equal(openState.openedAt, 1000, 'openedAt 为开冷却时刻');
  assert.equal(openState.remainingMs, 300, 'remainingMs 由本侧按注入时钟计算');
  // 到期后的第一次读取即关闭并清计数（惰性到期，design §12.3）。
  clock = 1600;
  assert.deepEqual(
    scheduler.breakerState(),
    { open: false, openedAt: null, cooldownMs: 500, remainingMs: 0 },
    '到期读点关闭并清计数',
  );
  assert.equal(scheduler.state().consecutive, 0, '惰性关闭清空连续计数');
});

test('冷却固定计时（requirements §4.4）：打开后的迟到结论与重复达阈值不延长——原截止已过即关闭', () => {
  let clock = 1000;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 2, windowSize: 10, windowDenials: 10, cooldownMs: 500 },
    now: () => clock,
  });
  scheduler.record('deny');
  scheduler.record('deny');
  assert.equal(scheduler.breakerState().openedAt, 1000, '前置：冷却于 1000 打开');
  // 冷却期间的迟到结论与继续累计（在飞审查迟到、再次达阈值）都不改写起点。
  clock = 1300;
  scheduler.record('error');
  scheduler.record('error');
  scheduler.record('deny');
  assert.equal(scheduler.breakerState().openedAt, 1000, '起点仍是打开时刻，未被后续结论后移');
  assert.equal(scheduler.breakerState().remainingMs, 200, '剩余时间按原起点计算');
  // 原截止（1500）已过：即使期间持续失败，到点即关闭并清计数，不因失败流量顺延。
  clock = 1500;
  assert.equal(scheduler.breakerState().open, false, '原截止到点关闭（旧实现按最新失败顺延、此处仍冷却）');
  assert.equal(scheduler.state().consecutive, 0, '关闭清空计数，后续失败按阈值重新判断');
});

test('clearBreaker：冷却在场时返回清除前快照并清记忆；未冷却时无动作', async () => {
  let clock = 2000;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 2, windowSize: 10, windowDenials: 10, cooldownMs: 10_000 },
    now: () => clock,
  });
  // 未冷却：cleared=false，无副作用（不写 openedAt、不动计数）。
  assert.deepEqual(scheduler.clearBreaker(), { cleared: false });
  scheduler.record('deny');
  scheduler.record('deny');
  assert.equal(scheduler.breakerState().open, true, '前置：冷却已打开');
  clock = 2500;
  const snapshot = scheduler.clearBreaker();
  assert.equal(snapshot.cleared, true);
  assert.equal(snapshot.consecutive, 2, '快照记录清除前的连续计数');
  assert.equal(snapshot.windowCount, 2, '快照记录清除前的窗口拒绝数');
  assert.equal(snapshot.elapsedMs, 500, '快照记录开冷却以来的时长');
  assert.equal(snapshot.cooldownMs, 10_000);
  assert.equal(scheduler.breakerState().open, false, '清除后冷却关闭');
  assert.equal(scheduler.state().consecutive, 0, '清除后计数清零');
  // 清除后新请求立即执行（不等待原冷却期）。
  assert.deepEqual(
    await scheduler.run({ sessionId: 's', callId: 'c1' }, async () => 'ok'),
    { ok: true, value: 'ok' },
    '手动解除后请求立即按正常调度执行',
  );
  // 再次清除：未冷却无动作。
  assert.deepEqual(scheduler.clearBreaker(), { cleared: false });
});

test('clearBreaker 不复活已结算请求：期间被拒的请求保持 breaker-open 结论', async () => {
  let clock = 0;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 10_000 },
    now: () => clock,
  });
  scheduler.record('deny');
  const blocked = await scheduler.run({ sessionId: 's', callId: '1' }, async () => 'never');
  assert.deepEqual(blocked, { ok: false, reason: 'breaker-open' });
  clock = 100;
  assert.equal(scheduler.clearBreaker().cleared, true);
  // 被拒请求不复活、不重新排队——结论已按当时的冷却状态结算（design §12.3）。
  assert.deepEqual(blocked, { ok: false, reason: 'breaker-open' }, '已结算请求不因解除而复活');
  assert.equal(scheduler.state().queued, 0, '不重新排队');
});

// ── 跨代结构（design §5.1.1）：协调器存续、代次门面替换、不复制第二套调度器 ──

test('跨代门面共用核心：旧代占位释放即放行新代排队者；门面关闭后的定性按核心状态分流', async () => {
  const core = createSchedulerCore();
  core.setReader(() => ({ max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 1000 }));
  const gen1 = adoptSchedulerFacade(core);
  const gen2 = adoptSchedulerFacade(core);
  const first = deferred();
  const started = [];
  const runA = gen1.run({ sessionId: 'a', callId: '1' }, () => {
    started.push('a');
    return first.promise;
  });
  const runB = gen2.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  assert.deepEqual(started, ['a']);
  // 重建形态：旧代门面关闭只挡旧代新入口，占位与排队仍由核心按原语义结算。
  gen1.close();
  assert.deepEqual(await gen1.run({ sessionId: 'x', callId: '9' }, async () => 'x'), {
    ok: false,
    reason: 'plugin-unavailable',
  });
  first.resolve('a');
  assert.equal((await runA).value, 'a');
  assert.equal((await runB).value, 'b'); // 新代排队者照常接力
  assert.deepEqual(started, ['a', 'b']);
  assert.equal(gen2.state().inFlight, 0);
});

test('暂停与真实停止的收尾：暂停拒新不发放；停止按插件停止故障拒绝等待项（原取消已到仍 cancelled）', async () => {
  const core = createSchedulerCore();
  core.setReader(() => ({ max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 1000 }));
  const facade = adoptSchedulerFacade(core);
  const first = deferred();
  const runA = facade.run({ sessionId: 'a', callId: '1' }, () => first.promise);
  const userCancelled = facade.run(
    { sessionId: 'b', callId: '2' },
    async () => 'b',
    { signal: AbortSignal.abort(new Error('user cancel')) },
  );
  const waiting = facade.run({ sessionId: 'c', callId: '3' }, async () => 'c');
  await tick();
  // 重建暂停（design §5.1.1 第 2 行）：新请求拒绝、drain 不发放、等待项不动。
  core.pause('plugin-unavailable');
  assert.deepEqual(await facade.run({ sessionId: 'd', callId: '4' }, async () => 'd'), {
    ok: false,
    reason: 'plugin-unavailable',
  });
  // 真实停止（第 6 行）：等待项按停止故障拒绝；原取消已先到仍 cancelled。
  core.stopAndRejectQueue('plugin-stopped');
  assert.deepEqual(await userCancelled, { ok: false, reason: 'queue-aborted', aborted: true });
  assert.deepEqual(await waiting, { ok: false, reason: 'plugin-stopped', stopped: true });
  assert.deepEqual(await facade.run({ sessionId: 'e', callId: '5' }, async () => 'e'), {
    ok: false,
    reason: 'plugin-stopped',
    stopped: true,
  });
  facade.close();
  // 门面关闭 + 核心已停止 → 按停止定性（不被误报为重建期不可用）。
  assert.deepEqual(await facade.run({ sessionId: 'f', callId: '6' }, async () => 'f'), {
    ok: false,
    reason: 'plugin-stopped',
    stopped: true,
  });
  core.resume(); // 真实停止后不可恢复
  assert.deepEqual(await facade.run({ sessionId: 'g', callId: '7' }, async () => 'g'), {
    ok: false,
    reason: 'plugin-stopped',
    stopped: true,
  });
  first.resolve('a');
  assert.equal((await runA).ok, true);
});

test('setPause：只置／换暂停原因不 drain——排队项保持等待；stopped 后 no-op；非法 reason 归一', async () => {
  // 1) 暂停积压＋空位稳态（根切换场景形态）：setPause 换原因不触发 drain。
  const core = createSchedulerCore();
  core.setReader(() => ({ max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 60000 }));
  const facade = adoptSchedulerFacade(core);
  const first = deferred();
  const started = [];
  const runA = facade.run({ sessionId: 'a', callId: '1' }, () => {
    started.push('a');
    return first.promise;
  });
  const runB = facade.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  core.pause('plugin-unavailable');
  first.resolve('a');
  await runA;
  await tick();
  // 稳态：释放被暂停拦下——空位＋排队＋暂停。
  assert.equal(facade.state().inFlight, 0);
  assert.equal(facade.state().queued, 1);
  assert.equal(core.paused, 'plugin-unavailable');
  core.setPause('storage-root-changed');
  assert.equal(core.paused, 'storage-root-changed', '已暂停时置换原因为传入值');
  await tick();
  await tick();
  assert.deepEqual(started, ['a'], 'setPause 不 drain：排队项保持等待');
  assert.equal(facade.state().queued, 1);
  assert.equal(
    await Promise.race([runB.then(() => 'settled'), tick().then(() => 'waiting')]),
    'waiting',
    'runB 仍等待（原实现 resume→pause 对会在暂停落位前放行排队项）',
  );
  // 对照：恢复发放仍由 resume 承担——排队项照常接力。
  core.resume();
  await tick();
  assert.deepEqual(started, ['a', 'b']);
  await runB;

  // 2) 非法 reason 归一为 'plugin-unavailable'（与 pause 同口径）。
  const core2 = createSchedulerCore();
  core2.setPause('');
  assert.equal(core2.paused, 'plugin-unavailable');
  core2.resume();
  core2.setPause(undefined);
  assert.equal(core2.paused, 'plugin-unavailable');
  core2.resume();
  core2.setPause(42);
  assert.equal(core2.paused, 'plugin-unavailable');
  core2.resume();
  core2.setPause('storage-root-changed');
  assert.equal(core2.paused, 'storage-root-changed', '合法原因原样生效');

  // 3) 真实停止后 no-op：不置暂停、不复活发放。
  core2.resume();
  core2.stopAndRejectQueue('plugin-stopped');
  core2.setPause('storage-root-changed');
  assert.equal(core2.paused, undefined, 'stopped 后 setPause 不置暂停');
  assert.equal(core2.stopped, true);
  assert.deepEqual(await core2.run({ sessionId: 'z' }, async () => 'z'), {
    ok: false,
    reason: 'plugin-stopped',
    stopped: true,
  });
});

test('占位 token：retain 推迟释放（模型流退净前不提早放行三窗）、重复释放忽略（计数恰减一次）', async () => {
  const core = createSchedulerCore();
  core.setReader(() => ({ max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 1000 }));
  const facade = adoptSchedulerFacade(core);
  let captured;
  const runA = facade.run({ sessionId: 'a', callId: '1' }, async (queueMs, token) => {
    // 无争用时等待应近零，但满载套件下许可交接可实测毫秒级——只钉非负有限，不断言恰为 0。
    assert.ok(Number.isFinite(queueMs) && queueMs >= 0);
    captured = token;
    token.retain(); // 审批结果先返回而模型流未退净：占位转由持有人持有
    return 'early';
  });
  const started = [];
  const runB = facade.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  assert.equal((await runA).value, 'early');
  await tick();
  assert.deepEqual(started, []); // 三窗未放行：B 仍等待
  assert.equal(facade.state().inFlight, 1);
  assert.equal(captured.release(), true); // 模型流退净后由持有人释放
  await tick();
  assert.deepEqual(started, ['b']);
  assert.equal(captured.release(), false); // 重复释放被忽略
  assert.equal(facade.state().inFlight, 0); // 计数恰减一次
  await runB;
});

test('setThresholds 重发布（design §5.3）：已打开冷却按打开时捕获的期限计时、consecutive 保留、到期后按新阈值重计', () => {
  let clock = 0;
  const core = createSchedulerCore({ now: () => clock });
  core.setReader(() => ({ max: 2 }));
  core.setThresholds({ consecutiveDenials: 2, cooldownMs: 100 });
  core.record('deny');
  core.record('deny'); // 冷却打开：期限捕获 100
  clock = 50;
  // 重建只换阈值：新 cooldownMs 不延长本次冷却，也不隐式解除。
  core.setThresholds({ consecutiveDenials: 5, windowDenials: 50, cooldownMs: 1000 });
  assert.deepEqual(core.breakerState(), { open: true, openedAt: 0, cooldownMs: 100, remainingMs: 50 });
  assert.equal(core.state().consecutive, 2); // 计数保留，不因重发布清零
  clock = 99;
  assert.equal(core.breakerState().open, true);
  clock = 100; // 按捕获期限到期（若误用新期限 1000 则仍打开）
  assert.equal(core.breakerState().open, false);
  core.record('deny');
  core.record('deny');
  assert.equal(core.state().consecutive, 2); // 到期清零后按新阈值（5）重新计数：两次 deny 不再打开
  assert.equal(core.breakerState().open, false);
});

