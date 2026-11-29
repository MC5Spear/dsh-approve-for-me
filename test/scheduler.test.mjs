import assert from 'node:assert/strict';
import test from 'node:test';
import { adoptSchedulerFacade, createScheduler, createSchedulerCore, recordDecisionOf } from '../lib/scheduler.js';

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

test('冷却：连续故障达到阈值后打开，冷却期结束后恢复；正常安全拒绝不打开（连续故障冷却）', async () => {
  let clock = 0;
  const scheduler = createScheduler({
    max: 1,
    breaker: { consecutiveDenials: 2, windowSize: 10, windowDenials: 5, cooldownMs: 100 },
    now: () => clock,
  });
  // 正常安全拒绝不是故障（requirements §4.4）：连续 deny 不开冷却、也不计数。
  scheduler.record('deny', 'zai/glm-5.3');
  scheduler.record('deny', 'zai/glm-5.3');
  assert.equal(scheduler.state().breakerOpen, false);
  scheduler.record('error', 'zai/glm-5.3');
  scheduler.record('error', 'zai/glm-5.3');
  assert.equal(scheduler.state().breakerOpen, true);
  const blocked = await scheduler.run({ sessionId: 's', callId: 'c1', modelKey: 'zai/glm-5.3' }, async () => 'x');
  assert.deepEqual(blocked, { ok: false, reason: 'breaker-open' });

  clock = 200;
  assert.equal(scheduler.state().breakerOpen, false);
  const allowed = await scheduler.run({ sessionId: 's', callId: 'c2', modelKey: 'zai/glm-5.3' }, async () => 'x');
  assert.deepEqual(allowed, { ok: true, value: 'x' });
});

test('故障范围隔离：单一路由的连续故障只冷却本路由，健康路由继续（连续故障冷却）', async () => {
  const scheduler = createScheduler({ max: 4, breaker: { consecutiveDenials: 2, windowSize: 10, windowDenials: 5, cooldownMs: 1000 } });
  scheduler.record('error', 'zai/glm-5.3');
  scheduler.record('error', 'zai/glm-5.3');
  assert.equal(scheduler.breakerState().open, true, '故障路由冷却打开');
  const healthy = await scheduler.run({ sessionId: 's', callId: 'c-ok', modelKey: 'deepseek-official/deepseek-flash' }, async () => 'fine');
  assert.deepEqual(healthy, { ok: true, value: 'fine' }, '健康路由不被他路故障暂停');
  const blocked = await scheduler.run({ sessionId: 's', callId: 'c-bad', modelKey: 'zai/glm-5.3' }, async () => 'x');
  assert.deepEqual(blocked, { ok: false, reason: 'breaker-open' }, '故障路由请求仍被本路冷却拦截');
  // 无路由请求只经全局桶——单一路由故障不放逐解析层正常的无路由请求。
  const noRoute = await scheduler.run({ sessionId: 's', callId: 'c-none' }, async () => 'plain');
  assert.deepEqual(noRoute, { ok: true, value: 'plain' });
  // 共同依赖故障（无路由 error）才落全局桶，拦全部路由。
  scheduler.record('error');
  scheduler.record('error');
  const globalBlocked = await scheduler.run({ sessionId: 's', callId: 'c-g', modelKey: 'deepseek-official/deepseek-flash' }, async () => 'x');
  assert.deepEqual(globalBlocked, { ok: false, reason: 'breaker-open' }, '全局桶打开时拦健康路由');
});

test('同一范围正常完成（含安全拒绝）结束连续故障；窗口内以往故障自然移出（requirements §4.4）', () => {
  const scheduler = createScheduler({ breaker: { consecutiveDenials: 2, windowSize: 10, windowDenials: 5 } });
  // 场景一：deny（正常安全拒绝）中断连续故障——error、deny、error 不达阈值 2。
  scheduler.record('error', 'zai/glm-5.3');
  scheduler.record('deny', 'zai/glm-5.3');
  scheduler.record('error', 'zai/glm-5.3');
  assert.equal(scheduler.state().breakerOpen, false, 'deny 中断连续故障——不再达阈值');
  // 场景二（独立路由，不受场景一计数影响）：allow 同样结束连续计数。
  scheduler.record('error', 'deepseek-official/deepseek-flash');
  scheduler.record('allow', 'deepseek-official/deepseek-flash');
  scheduler.record('error', 'deepseek-official/deepseek-flash');
  assert.equal(scheduler.state().breakerOpen, false, 'allow 中断连续故障——不再达阈值');
  // 场景三（同一路由继续）：连续两个 error（无完成态间隔）仍按阈值打开——正常完成
  // 只中断计数，不豁免真实的连续故障。
  scheduler.record('error', 'zai/glm-5.3');
  assert.equal(scheduler.state().breakerOpen, true, '无完成态间隔的连续故障照常打开冷却');
});

test('【风险规则矛盾否决】×连续故障冷却：非通道否决是调度中性结论——不计数、不清空连续故障，第 4 次普通 error 照常冷却', () => {
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 3, windowSize: 10, windowDenials: 100, cooldownMs: 10_000 },
  });
  // 映射口径：只有带稳定非通道分类的 error 映射为中性（neutral）；其余结论原样保留
  //（既有 error/allow/deny 用例不削弱）。
  assert.equal(recordDecisionOf('error', 'risk-policy-contradiction'), 'neutral', '非通道否决映射为调度中性');
  assert.equal(recordDecisionOf('error', undefined), 'error', '无分类的 error 仍是通道故障');
  assert.equal(recordDecisionOf('error', ''), 'error', '空分类不算非通道否决');
  assert.equal(recordDecisionOf('error', 'some-other-string'), 'error', '闭集外的任意字符串不得改写调度语义');
  assert.equal(recordDecisionOf('error', 'Risk-Policy-Contradiction'), 'error', '分类大小写敏感，非闭集值不认');
  assert.equal(recordDecisionOf('allow', 'risk-policy-contradiction'), 'allow', 'allow 不受分类影响');
  assert.equal(recordDecisionOf('deny', 'risk-policy-contradiction'), 'deny', 'deny 原样落账');
  // 【连续故障冷却】缺证分类（闭集扩展）：缺证形态的 error 不是该路由的通道故障——同样中性
  //（design §5.3「不据此推定路由持续失效」）；分类大小写与闭集边界照旧。
  assert.equal(recordDecisionOf('error', 'missing-evidence'), 'neutral', '缺证分类映射为调度中性');
  assert.equal(recordDecisionOf('error', 'Missing-Evidence'), 'error', '缺证分类大小写敏感，非精确闭集值不认');
  // 真实账本序列 error,error,contradiction,error：中性既不被当 error 累计（否则第 3 步就冷却），
  // 也不被当 deny 清零（否则第 4 步只有 1 个连续故障、不冷却）。
  scheduler.record('error');
  scheduler.record('error');
  assert.equal(scheduler.state().consecutive, 2);
  assert.equal(scheduler.state().breakerOpen, false);
  scheduler.record(recordDecisionOf('error', 'risk-policy-contradiction'));
  assert.equal(scheduler.state().consecutive, 2, 'contradiction 前后连续故障保持 2');
  assert.equal(scheduler.state().breakerOpen, false, 'contradiction 不打开冷却');
  scheduler.record('error');
  assert.equal(scheduler.state().consecutive, 3, '第 4 次普通 error 继续累计');
  assert.equal(scheduler.state().breakerOpen, true, '按连续阈值冷却（中性而非 deny 式清零）');
  // 缺证分类（连续故障冷却）与 contradiction 同族中性：真实序列 error,missing-evidence 不累计。
  const gapOnly = createScheduler({ breaker: { consecutiveDenials: 2, windowDenials: 100, cooldownMs: 10_000 } });
  gapOnly.record('error');
  gapOnly.record(recordDecisionOf('error', 'missing-evidence'));
  assert.equal(gapOnly.state().consecutive, 1, '缺证分类不累计连续故障');
  gapOnly.record(recordDecisionOf('error', 'missing-evidence'));
  assert.equal(gapOnly.state().breakerOpen, false, '两次缺证不足以打开冷却（未按通道故障累计）');
  // 中性入口形态：直接传 neutral 同样无计数副作用（record 入参兼容）。
  const neutralOnly = createScheduler({ breaker: { consecutiveDenials: 2, windowDenials: 100 } });
  neutralOnly.record('neutral');
  assert.equal(neutralOnly.state().consecutive, 0);
  assert.equal(neutralOnly.state().breakerOpen, false);
});

test('【风险规则矛盾否决】×连续故障冷却：非通道否决不推进成功窗口——contradiction 不占窗口位置（窗口阈值与 allow/deny 交错）', () => {
  // 场景一（隔离窗口阈值）：窗口 3／窗口故障阈值 3，连续阈值置高。error,error,contradiction,error——
  // 中性时窗口保持 [故障,故障]，第 4 个故障填满 3 项阈值；若 contradiction 被当 deny 推 false，
  // 窗口只余 2 个故障、不打开。
  const windowed = createScheduler({ breaker: { consecutiveDenials: 100, windowSize: 3, windowDenials: 3, cooldownMs: 10_000 } });
  windowed.record('error');
  windowed.record('error');
  windowed.record(recordDecisionOf('error', 'risk-policy-contradiction'));
  assert.equal(windowed.state().consecutive, 2, 'contradiction 不清零连续故障');
  assert.equal(windowed.state().breakerOpen, false);
  windowed.record('error');
  assert.equal(windowed.state().breakerOpen, true, '窗口被第 4 个故障填满——contradiction 未推进窗口');
  // 场景二（allow, contradiction, deny 交错）：allow 结束连续并推完成项，contradiction 中性
  // 不推任何项，deny 推完成项。若 contradiction 推了 false，deny 后窗口就达 3 个故障而提前
  // 冷却；中性时 deny 后仍只有 2 个故障，随后一个普通 error 才打开窗口阈值。
  const interleaved = createScheduler({ breaker: { consecutiveDenials: 100, windowSize: 5, windowDenials: 3, cooldownMs: 10_000 } });
  interleaved.record('error');
  interleaved.record('error');
  interleaved.record('allow');
  assert.equal(interleaved.state().consecutive, 0, 'allow 结束连续故障');
  interleaved.record(recordDecisionOf('error', 'risk-policy-contradiction'));
  assert.equal(interleaved.state().consecutive, 0, 'contradiction 不清零也不累计');
  assert.equal(interleaved.state().breakerOpen, false);
  interleaved.record('deny');
  assert.equal(interleaved.state().breakerOpen, false, 'contradiction 未推完成项——deny 后窗口仍只有 2 个故障');
  interleaved.record('error');
  assert.equal(interleaved.state().breakerOpen, true, '一个普通 error 填满窗口阈值——contradiction 未占窗口位置');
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

test('暂停续体重入排队不武装排队时限（design §5.1.2）：run 的 noQueueDeadline 实际穿入 acquire', async () => {
  // 旧缺陷（盲审 40462295 实查）：run 把每请求 options 传给 acquire 的第四参，但 acquire
  // 签名只收三个参数——`options?.noQueueDeadline` 读到的是调度核心的时钟配置（恒
  // false），续体重入容量争用时被静默按普通 queueTimeoutMs 结算。修复后：等待不受排队
  // 时限约束，旧流释放后照常接力执行。
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 30 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const controller = new AbortController();
  let settled = false;
  const waiting = scheduler.run(
    { sessionId: 'b', callId: '2' },
    async () => 'b',
    { noQueueDeadline: true, signal: controller.signal },
  ).then((verdict) => { settled = true; return verdict; }, (error) => { settled = true; throw error; });
  await tick();
  await new Promise((resolveSleep) => { setTimeout(resolveSleep, 120); });
  assert.equal(settled, false, 'noQueueDeadline 排队等待不受 30ms 排队时限结算');
  hold.resolve('a');
  const verdictB = await waiting;
  assert.equal(verdictB.ok, true, '旧流释放后照常接力执行');
  assert.equal(verdictB.value, 'b');
  await running;
});

// ── 暂停续体进入统一 FIFO（design §5.1.2） ───────────────────────────────────

test('暂停续体不受 queueMax 约束：queueMax=0 时不按 queue-overflow 拒绝，留在统一 FIFO 内等位接力', async () => {
  // 盲审反例（750695f）：acquire 先做普通 queueMax 检查、续体分支在其后——正有请求执行且
  // queueMax=0 时，用户已作答的续体被 queue-overflow 拒绝，只能靠调用方短间隔轮询重试，
  // 不进统一 FIFO。修正后续体先于容量判定入队；普通请求仍受 queueMax=0 约束。
  const scheduler = createScheduler({ max: 1, queueMax: 0, queueTimeoutMs: 5000 });
  const hold = deferred();
  const order = [];
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, async () => {
    order.push('a');
    await hold.promise;
    return 'a';
  });
  const controller = new AbortController();
  let settled = false;
  const resume = scheduler.run(
    { sessionId: 'b', callId: '2' },
    async () => {
      order.push('resume');
      return 'resume';
    },
    { noQueueDeadline: true, signal: controller.signal },
  ).then((verdict) => { settled = true; return verdict; });
  await tick();
  assert.equal(settled, false, '续体不被 queue-overflow 拒绝：留在队列等位');
  assert.equal(scheduler.state().queued, 1, '续体在统一 FIFO 内占位等待');
  assert.deepEqual(
    await scheduler.run({ sessionId: 'c', callId: '3' }, async () => 'never'),
    { ok: false, reason: 'queue-overflow' },
    '普通请求仍受 queueMax=0 约束：争用时同步按 queue-overflow 拒绝',
  );
  hold.resolve('a');
  assert.equal((await running).ok, true);
  assert.deepEqual(await resume, { ok: true, value: 'resume' }, '持位释放后续体经既有唤醒路径接力执行');
  assert.deepEqual(order, ['a', 'resume']);
});

test('队列已满时续体同样入队等位：普通队列满不拒绝已作答续体，先到的普通等待者仍先执行', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 1, queueTimeoutMs: 5000 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const queued = scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'b');
  await tick();
  assert.deepEqual(
    await scheduler.run({ sessionId: 'c', callId: '3' }, async () => 'never'),
    { ok: false, reason: 'queue-overflow' },
    '前置：普通队列已满，后来的普通请求被拒',
  );
  const resume = scheduler.run({ sessionId: 'd', callId: '4' }, async () => 'resume', { noQueueDeadline: true });
  await tick();
  assert.equal(scheduler.state().queued, 2, '续体排在已满的普通队列之后等位（不占普通容量）');
  hold.resolve('a');
  assert.equal((await running).ok, true);
  assert.deepEqual(await queued, { ok: true, value: 'b' }, '先到的普通等待者按 FIFO 先执行');
  assert.deepEqual(await resume, { ok: true, value: 'resume' }, '续体随后接力执行');
});

test('续体按到达次序进入统一 FIFO：其后到达的请求不能插队', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 4, queueTimeoutMs: 5000 });
  const holdA = deferred();
  const holdResume = deferred();
  const order = [];
  const runA = scheduler.run({ sessionId: 'a', callId: '1' }, async () => {
    order.push('a');
    await holdA.promise;
    return 'a';
  });
  const runResume = scheduler.run(
    { sessionId: 'b', callId: '2' },
    async () => {
      order.push('resume');
      await holdResume.promise;
      return 'resume';
    },
    { noQueueDeadline: true },
  );
  const runLater = scheduler.run({ sessionId: 'c', callId: '3' }, async () => {
    order.push('later');
    return 'later';
  });
  await tick();
  assert.deepEqual(order, ['a'], '前置：续体与其后到达的请求都在排队');
  holdA.resolve('a');
  await tick();
  assert.deepEqual(order, ['a', 'resume'], '空位先交给先到的续体，后到请求不得插队');
  holdResume.resolve('resume');
  assert.deepEqual(await runResume, { ok: true, value: 'resume' });
  assert.deepEqual(await runLater, { ok: true, value: 'later' }, '后到请求在续体之后执行');
  assert.equal((await runA).ok, true);
});

test('续体等待持续到原审查截止或取得许可：不设排队时限，也不随等待时长提前终止', async () => {
  // 盲审修正：旧形态靠调用方 200ms 轮询、1500 次封顶（≈300s）承接队满，审查期更长时续体
  // 等待提前终止。统一 FIFO 内的续体没有时间封顶——注入时钟越过 300s 与实例排队时限仍在队，
  // 只由原审查截止（signal 中止）或取得许可收束。
  let clock = 0;
  const scheduler = createScheduler({ max: 1, queueMax: 0, queueTimeoutMs: 1000, now: () => clock });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const started = [];
  let settled = false;
  const resume = scheduler.run(
    { sessionId: 'b', callId: '2' },
    async (queueMs) => {
      started.push(queueMs);
      return 'resume';
    },
    { noQueueDeadline: true },
  ).then((verdict) => { settled = true; return verdict; });
  await tick();
  clock = 400_000;
  await tick();
  assert.equal(settled, false, '等待不随排队时限（1000ms）或任何等待时长封顶提前终止');
  assert.equal(scheduler.state().queued, 1, '续体仍在统一 FIFO 内');
  hold.resolve('a');
  assert.deepEqual(await resume, { ok: true, value: 'resume' }, '空位空出后续体照常取得许可');
  assert.deepEqual(started, [400_000], 'queueMs 为实际等待时长');
  assert.equal((await running).ok, true);

  // 原审查截止先到：signal 中止移出续体，按排队中止结算，任务不执行。
  const controller = new AbortController();
  const hold2 = deferred();
  const running2 = scheduler.run({ sessionId: 'c', callId: '3' }, () => hold2.promise);
  const aborted = scheduler.run(
    { sessionId: 'd', callId: '4' },
    async () => 'never',
    { noQueueDeadline: true, signal: controller.signal },
  );
  await tick();
  assert.equal(scheduler.state().queued, 1, '前置：第二个续体在队');
  controller.abort();
  assert.deepEqual(await aborted, { ok: false, reason: 'queue-aborted', aborted: true }, '原审查截止经 signal 中止收束续体等待');
  assert.equal(scheduler.state().queued, 0, '续体已移出队列');
  hold2.resolve('c');
  assert.equal((await running2).ok, true);
});

test('续体不占第二份等待容量：queueMax 只约束普通等待项，续体在队不挤占普通名额', async () => {
  const scheduler = createScheduler({ max: 1, queueMax: 2, queueTimeoutMs: 5000 });
  const hold = deferred();
  const running = scheduler.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  const first = scheduler.run({ sessionId: 'b', callId: '2' }, async () => 'b');
  const resume = scheduler.run({ sessionId: 'c', callId: '3' }, async () => 'resume', { noQueueDeadline: true });
  await tick();
  const second = scheduler.run({ sessionId: 'd', callId: '4' }, async () => 'd');
  await tick();
  // 队列内为 b、续体、d 三项：普通等待项只有 b、d（恰满 queueMax=2）——d 不因续体在队被拒。
  assert.equal(scheduler.state().queued, 3, '续体与两个普通等待项同在统一 FIFO');
  assert.deepEqual(
    await scheduler.run({ sessionId: 'e', callId: '5' }, async () => 'never'),
    { ok: false, reason: 'queue-overflow' },
    '普通名额满后普通请求照常被拒（正常排队仍受限）',
  );
  hold.resolve('a');
  assert.equal((await running).ok, true);
  assert.deepEqual(await first, { ok: true, value: 'b' }, '普通等待项按 FIFO 先执行');
  assert.deepEqual(await resume, { ok: true, value: 'resume' }, '续体接力执行');
  assert.deepEqual(await second, { ok: true, value: 'd' }, '未被续体挤占名额的普通等待项照常执行');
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
    scheduler.record('error');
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
  // 在 run 返回与续体运行之间的同步窗口内 record('error') 开启冷却（其他会话任务的时序）。
  const pending = scheduler.run({ sessionId: 'a', callId: '1' }, async (queueMs) => {
    started.push(queueMs);
    return 'a';
  });
  scheduler.record('error');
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
    scheduler.record('error');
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

// ── 交接处判定次序：截止先于冷却（design §5.1） ──────────────────────────────

test('交接处先判截止：到期等待者按排队超时结算，不被等待期间开启的冷却改判', async () => {
  // 盲审反例（750695f）：drain 先判冷却、后判截止——计时器延迟时已到期的等待者被等待期间
  // 开启的冷却改判为 breaker-open。修正后截止复核先于冷却复查（中止仍最先）。
  let clock = 1000;
  const scheduler = createScheduler({
    max: 1,
    queueMax: 4,
    queueTimeoutMs: 5000,
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 10000 },
    now: () => clock,
  });
  const hold = deferred();
  const started = [];
  const runA = scheduler.run({ sessionId: 'a', callId: '1' }, async () => {
    started.push('a');
    await hold.promise;
    scheduler.record('error'); // 等待期间冷却开启（生产接线：任务体内先计数、结束再释放）。
    return 'a';
  });
  const runB = scheduler.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  assert.deepEqual(started, ['a'], '前置：B 自 1000 起排队，截止 6000');
  clock = 7000; // 截止已过而计时器（真实 5s）远未触发。
  hold.resolve('a');
  await runA;
  assert.equal(scheduler.breakerState().open, true, '前置：冷却在等待期间开启且仍打开');
  const verdictB = await runB;
  assert.equal(verdictB.ok, false);
  assert.equal(verdictB.reason, 'queue-timeout', '到期项按排队超时结算，不被冷却改判');
  assert.equal(verdictB.timeoutMs, 5000, '失败包络携带入队时武装的等待上限');
  assert.equal(verdictB.queueMs, 6000, '失败包络携带实际排队时长');
  assert.deepEqual(started, ['a'], '任务未启动');
  assert.equal(scheduler.state().inFlight, 0, '执行位不残留');
  // 对照：冷却仍打开——未到期的后来请求在入口照常按冷却被拒（截止先判不豁免冷却）。
  assert.deepEqual(
    await scheduler.run({ sessionId: 'c', callId: '3' }, async () => 'never'),
    { ok: false, reason: 'breaker-open' },
  );
});

test('交接处截止同拍边界：截止恰等于交接时刻即到期（≤），同样先于冷却结算', async () => {
  let clock = 1000;
  const scheduler = createScheduler({
    max: 1,
    queueMax: 4,
    queueTimeoutMs: 5000,
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 10000 },
    now: () => clock,
  });
  const hold = deferred();
  const runA = scheduler.run({ sessionId: 'a', callId: '1' }, async () => {
    await hold.promise;
    scheduler.record('error');
    return 'a';
  });
  const started = [];
  const runB = scheduler.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  clock = 6000; // 恰等于截止（1000＋5000）。
  hold.resolve('a');
  await runA;
  const verdictB = await runB;
  assert.equal(verdictB.reason, 'queue-timeout', '恰等于截止按排队超时结算');
  assert.equal(verdictB.queueMs, 5000);
  assert.deepEqual(started, [], '任务未启动');
});

test('交接处未到期的等待者照常受冷却复查：截止前 1ms 仍按 breaker-open 拒绝并携带实际等待', async () => {
  let clock = 1000;
  const scheduler = createScheduler({
    max: 1,
    queueMax: 4,
    queueTimeoutMs: 5000,
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 10000 },
    now: () => clock,
  });
  const hold = deferred();
  const runA = scheduler.run({ sessionId: 'a', callId: '1' }, async () => {
    await hold.promise;
    scheduler.record('error');
    return 'a';
  });
  const started = [];
  const runB = scheduler.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  clock = 5999; // 截止前 1ms：截止未到，冷却复查照常拦截。
  hold.resolve('a');
  await runA;
  const verdictB = await runB;
  assert.equal(verdictB.reason, 'breaker-open', '未到期项仍受交接处冷却复查');
  assert.equal(verdictB.queueMs, 4999, '交接处拒绝携带实际排队时长（与截止复核同一时刻）');
  assert.deepEqual(started, [], '任务未启动');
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

test('breakerState：open/openedAt/cooldownMs/remainingMs 与核心代次；到期读点惰性关闭并清计数', () => {
  let clock = 1000;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 500 },
    now: () => clock,
  });
  const initial = scheduler.breakerState();
  assert.equal(initial.open, false, '未冷却');
  assert.equal(initial.openedAt, null, '未冷却：openedAt=null');
  assert.equal(initial.cooldownMs, 500);
  assert.equal(initial.remainingMs, 0, '未冷却：remainingMs=0');
  assert.ok(Number.isSafeInteger(initial.coreEpoch) && initial.coreEpoch > 0, '未冷却快照同样携带正整数核心代次');
  scheduler.record('error', 'zai/glm-5.3');
  clock = 1200;
  const openState = scheduler.breakerState();
  assert.equal(openState.open, true);
  assert.equal(openState.openedAt, 1000, 'openedAt 为开冷却时刻');
  assert.equal(openState.remainingMs, 300, 'remainingMs 由本侧按注入时钟计算');
  assert.equal(openState.coreEpoch, initial.coreEpoch, '同一核心内快照核心代次不变');
  // 逐范围明细（design §12.3）：打开时刻、打开代次与本次期限随快照返回，解除据此核对
  // 「仍是同一次冷却」。
  assert.deepEqual(openState.scopes, [{
    scope: 'zai/glm-5.3',
    openedAt: 1000,
    generation: 1,
    cooldownMs: 500,
    remainingMs: 300,
  }], 'scopes 明细含范围键、打开时刻、打开代次、本次期限与剩余');
  // 到期后的第一次读取即关闭并清计数（惰性到期，design §12.3）。
  clock = 1600;
  const expired = scheduler.breakerState();
  assert.equal(expired.open, false);
  assert.equal(expired.openedAt, null);
  assert.equal(expired.remainingMs, 0);
  assert.equal(expired.coreEpoch, initial.coreEpoch, '到期关闭不换核心代次');
  assert.equal(scheduler.state().consecutive, 0, '惰性关闭清空连续计数');
});

test('冷却固定计时（requirements §4.4）：打开后的迟到结论与重复达阈值不延长——原截止已过即关闭', () => {  let clock = 1000;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 2, windowSize: 10, windowDenials: 10, cooldownMs: 500 },
    now: () => clock,
  });
  scheduler.record('error');
  scheduler.record('error');
  assert.equal(scheduler.breakerState().openedAt, 1000, '前置：冷却于 1000 打开');
  // 冷却期间的迟到结论与继续累计（在飞审查迟到、再次达阈值）都不改写起点；正常安全
  // 拒绝不计数（连续故障冷却）。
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

// ── record 读点结算自然到期（design §5.3） ──────────────────────────────────

test('record 先结算到期：到期后到达的结论按清空后的记忆计——新故障从 1 起数、可重新打开为新一代', () => {
  // 盲审反例（750695f）：record 不结算到期——到期后尚未经读点关闭的旧记录仍被当活跃：
  // 迟到 error 累加在旧计数上、不改起点（既不重新打开也不按新故障计），随后任何读点把
  // 新故障连同旧记忆一起清掉。
  let clock = 1000;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 2, windowSize: 10, windowDenials: 10, cooldownMs: 500 },
    now: () => clock,
  });
  scheduler.record('error');
  scheduler.record('error');
  assert.equal(scheduler.breakerState().openedAt, 1000, '前置：冷却于 1000 打开，期限 500');
  // 到期前 1ms：不早删——同一冷却内到达的结论不关闭冷却、不改起点与代次。
  clock = 1499;
  scheduler.record('error');
  const beforeExpiry = scheduler.breakerState();
  assert.equal(beforeExpiry.open, true, '到期前的记录不删：冷却仍打开');
  assert.equal(beforeExpiry.openedAt, 1000, '起点不变');
  assert.equal(beforeExpiry.scopes[0].generation, 1, '仍是同一次冷却');
  // 到期（恰等于期限即到期）后不经任何读点直接 record：先清该范围记忆，新故障从 1 起计。
  clock = 1500;
  scheduler.record('error');
  assert.equal(scheduler.breakerState().open, false, '到期后的第一个 error 不足以重新打开（阈值 2）');
  assert.equal(scheduler.state().consecutive, 1, '旧记忆已清：新故障按 1 起计，不累加在旧计数上');
  scheduler.record('error');
  const reopened = scheduler.breakerState();
  assert.equal(reopened.open, true, '按阈值重新判断后再次打开');
  assert.equal(reopened.openedAt, 1500, '起点是新打开时刻，不是旧记录的起点');
  assert.equal(reopened.scopes[0].generation, 2, '新一代冷却');
});

test('record 先结算到期：到期后的正常完成不继承旧窗口，新故障按新窗口判定', () => {
  let clock = 0;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 100, windowSize: 10, windowDenials: 3, cooldownMs: 100 },
    now: () => clock,
  });
  for (let round = 0; round < 3; round += 1) scheduler.record('error', 'zai/glm-5.3');
  assert.equal(scheduler.breakerState().open, true, '前置：窗口内 3 次故障打开冷却');
  // 到期后未经读点：旧窗口连同故障一起清空，完成项与随后的故障构成新窗口。
  clock = 100;
  scheduler.record('allow', 'zai/glm-5.3');
  scheduler.record('error', 'zai/glm-5.3');
  scheduler.record('error', 'zai/glm-5.3');
  scheduler.record('error', 'zai/glm-5.3');
  const after = scheduler.breakerState();
  assert.equal(after.open, true, '新窗口为 [完成, 故障, 故障, 故障]：3 次故障达阈值重新打开');
  assert.equal(after.openedAt, 100, '起点是到期后的新打开时刻');
  assert.equal(after.scopes[0].generation, 2, '新一代冷却');
});

test('冷却打开代次（generation，design §12.3）：每次由关闭转入打开加一，解除后重新打开是新一代', () => {
  let clock = 1000;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 500 },
    now: () => clock,
  });
  scheduler.record('error', 'zai/glm-5.3');
  assert.equal(scheduler.breakerState().scopes[0].generation, 1, '第一次打开的代次为 1');
  // 自然到期关闭后再次失败：新一代。时钟停在同一毫秒也不影响分辨——代次独立于时刻。
  clock = 1500;
  assert.equal(scheduler.breakerState().open, false, '到期读点先关闭');
  scheduler.record('error', 'zai/glm-5.3');
  assert.equal(scheduler.breakerState().scopes[0].generation, 2, '自然到期后重新打开是新一代（同一毫秒也可分辨）');
  // 手动解除后再次失败：又是新一代。解除不重置代次计数。
  assert.equal(scheduler.clearBreaker(['zai/glm-5.3']).cleared, true, '手动解除关闭当前代');
  scheduler.record('error', 'zai/glm-5.3');
  assert.equal(scheduler.breakerState().scopes[0].generation, 3, '手动解除后重新打开是新一代');
});

test('到期桶不承接新结论（盲审缺陷）：到期后未经状态读就到达的失败先关闭过期桶再计数——不丢失、按阈值重开新一代', () => {
  // 缺陷形态：旧实现只在读点结算到期，record 直接累加——到期后的真实失败落进已过期桶
  //（consecutive 变成陈旧的 4、阈值「早已达到」但 openedAt 仍在故不开新一代），随后第一次
  // 状态读按到期整桶清空，这次失败被抹掉。写入点与状态读必须共用同一到期判定。
  // ① 连续阈值 1：到期后第一次失败未经任何状态读，应直接重开新一代。
  let clock = 1000;
  const one = createScheduler({
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 500 },
    now: () => clock,
  });
  one.record('error', 'zai/glm-5.3');
  assert.equal(one.breakerState().scopes[0].generation, 1, '前置：第一代于 1000 打开');
  clock = 1500; // 到期（1500 − 1000 ≥ 500）；此前没有任何状态读。
  one.record('error', 'zai/glm-5.3');
  const reopened = one.breakerState();
  assert.equal(reopened.open, true, '到期后的真实失败重新打开冷却（旧实现：被过期桶吞掉，open=false）');
  assert.equal(reopened.openedAt, 1500, '起点是这次失败的到达时刻，不是上一次的 1000');
  assert.equal(reopened.scopes[0].generation, 2, '是新一代（旧实现：代次仍为 1）');
  assert.equal(reopened.remainingMs, 500, '剩余按新起点计算');
  // ② 连续阈值 3：到期后 1 次失败从空计数落账 1（不是陈旧的 4），首次状态读不把它清掉；
  //    再 2 次失败恰达阈值重开新一代——不多不少正好 3 次。
  let clock3 = 0;
  const three = createScheduler({
    breaker: { consecutiveDenials: 3, windowSize: 10, windowDenials: 10, cooldownMs: 100 },
    now: () => clock3,
  });
  for (let i = 0; i < 3; i += 1) three.record('error');
  assert.equal(three.breakerState().open, true, '前置：三次失败打开第一代');
  clock3 = 100; // 到期，未读。
  three.record('error');
  assert.equal(three.state().consecutive, 1, '到期后的第一次失败从空计数落账 1（旧实现：陈旧累计 4，读后被清成 0）');
  assert.equal(three.breakerState().open, false, '一次失败未达阈值 3：不重开');
  assert.equal(three.state().consecutive, 1, '首次状态读不抹掉到期后的新失败（旧实现：整桶清空为 0）');
  three.record('error');
  three.record('error');
  const third = three.breakerState();
  assert.equal(third.open, true, '恰好三次新失败重开（旧实现：第一次被过期桶吞掉，两次不达阈值、不重开）');
  assert.equal(third.scopes[0].generation, 2, '重开是新一代');
  assert.equal(third.openedAt, 100, '三代内的时钟未推进：起点仍是到期后那刻');
  // ③ 窗口阈值同样先结算：到期后旧窗口不残留，只按新失败计。
  let clockW = 0;
  const windowed = createScheduler({
    breaker: { consecutiveDenials: 100, windowSize: 10, windowDenials: 2, cooldownMs: 100 },
    now: () => clockW,
  });
  windowed.record('error', 'zai/glm-5.3');
  windowed.record('error', 'zai/glm-5.3');
  assert.equal(windowed.breakerState().open, true, '前置：窗口两次失败打开第一代');
  clockW = 100; // 到期，未读。
  windowed.record('error', 'zai/glm-5.3');
  assert.equal(windowed.breakerState().open, false, '旧窗口随到期清空：一次失败不达窗口阈值 2（旧实现：旧两次仍在窗口、本次即达阈值却被 openedAt 挡住，读后清空）');
  windowed.record('error', 'zai/glm-5.3');
  assert.equal(windowed.breakerState().open, true, '新窗口两次失败重开');
  assert.equal(windowed.breakerState().scopes[0].generation, 2);
});

test('窗口随完成滑动（连续故障冷却）：成功审查进入窗口，零散旧故障随窗口前移移出，不累计误开冷却', () => {
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 100, windowSize: 4, windowDenials: 3, cooldownMs: 10_000 },
  });
  // 零散形态：窗口容量 4、阈值 3——故障之间穿插的完成把旧故障推出窗口，
  // 任意时刻最近 4 次完成中的故障数都不达阈值。
  for (let round = 0; round < 10; round += 1) {
    scheduler.record('error', 'zai/glm-5.3');
    scheduler.record('allow', 'zai/glm-5.3');
    scheduler.record('deny', 'zai/glm-5.3');
    scheduler.record('allow', 'zai/glm-5.3');
    assert.equal(scheduler.breakerState().open, false, `第 ${round + 1} 轮后不应打开冷却（完成率恢复后旧故障按窗口移出）`);
  }
  // 对照：连续 3 次故障挤进窗口（中间无完成推进）仍按窗口阈值打开。
  const tight = createScheduler({
    breaker: { consecutiveDenials: 100, windowSize: 4, windowDenials: 3, cooldownMs: 10_000 },
  });
  tight.record('error', 'zai/glm-5.3');
  tight.record('error', 'zai/glm-5.3');
  tight.record('error', 'zai/glm-5.3');
  assert.equal(tight.breakerState().open, true, '无完成穿插时窗口阈值照常生效');
});

test('clearBreaker(scopeKeys)（连续故障冷却/H5）：只清除选定范围的打开桶，他路冷却与计数不受牵连', () => {
  let clock = 3000;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 10_000 },
    now: () => clock,
  });
  scheduler.record('error', 'zai/glm-5.3');
  scheduler.record('error', 'deepseek-official/deepseek-flash');
  const both = scheduler.breakerState();
  assert.equal(both.open, true, '前置：两路由桶都打开');
  assert.deepEqual(
    both.scopes.map((entry) => entry.scope).sort(),
    ['deepseek-official/deepseek-flash', 'zai/glm-5.3'],
  );
  // 只解除 zai 路由：deepseek 桶保持打开、计数不动。
  clock = 3200;
  const snapshot = scheduler.clearBreaker(['zai/glm-5.3']);
  assert.equal(snapshot.cleared, true);
  assert.deepEqual(snapshot.scopes, ['zai/glm-5.3'], '快照只记被清除的范围');
  const after = scheduler.breakerState();
  assert.equal(after.open, true, '另一路由仍在冷却');
  assert.deepEqual(after.scopes.map((entry) => entry.scope), ['deepseek-official/deepseek-flash']);
  // 目标范围未打开时无动作；未列出的范围不受影响。
  assert.deepEqual(scheduler.clearBreaker(['zai/glm-5.3']), { cleared: false }, '已关闭的范围再清无动作');
  assert.equal(scheduler.breakerState().open, true, 'deepseek 冷却仍在场');
});

test('clearBreaker：范围声明在场但不是数组（字符串／null／对象）＝范围不明不扩大——无动作、全部桶保持打开（连续故障冷却·复核）', () => {
  // 只有参数缺席（undefined）才是「全部打开桶」的旧调用；调用方算了范围却没算成数组时，
  // 不得被当成「不过滤」而清掉全部（design §12.3：无参旧接口不能用作局部失败的回退）。
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 10_000 },
    now: () => 1000,
  });
  scheduler.record('error', 'zai/glm-5.3');
  scheduler.record('error', 'deepseek-official/deepseek-flash');
  for (const malformed of ['zai/glm-5.3', '', null, { scope: 'zai/glm-5.3' }, new Set(['zai/glm-5.3']), true]) {
    assert.deepEqual(scheduler.clearBreaker(malformed), { cleared: false }, `非数组范围 ${String(malformed)} 不清除任何桶`);
    assert.equal(scheduler.breakerState().open, true, '冷却仍在场');
    assert.deepEqual(
      scheduler.breakerState().scopes.map((entry) => entry.scope).sort(),
      ['deepseek-official/deepseek-flash', 'zai/glm-5.3'],
      '两路由桶都未被解除',
    );
  }
  // 对照：空数组＝合法的范围声明（空范围），同样无动作；缺席＝旧接口全量解除。
  assert.deepEqual(scheduler.clearBreaker([]), { cleared: false });
  assert.equal(scheduler.breakerState().open, true);
  assert.equal(scheduler.clearBreaker().cleared, true, '参数缺席仍是全量解除（旧调用契约不变）');
  assert.equal(scheduler.breakerState().open, false);
});

test('clearBreaker：冷却在场时返回清除前快照并清记忆；未冷却时无动作', async () => {
  let clock = 2000;
  const scheduler = createScheduler({
    breaker: { consecutiveDenials: 2, windowSize: 10, windowDenials: 10, cooldownMs: 10_000 },
    now: () => clock,
  });
  // 未冷却：cleared=false，无副作用（不写 openedAt、不动计数）。
  assert.deepEqual(scheduler.clearBreaker(), { cleared: false });
  scheduler.record('error');
  scheduler.record('error');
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
  scheduler.record('error');
  const blocked = await scheduler.run({ sessionId: 's', callId: '1' }, async () => 'never');
  assert.deepEqual(blocked, { ok: false, reason: 'breaker-open' });
  clock = 100;
  assert.equal(scheduler.clearBreaker().cleared, true);
  // 被拒请求不复活、不重新排队——结论已按当时的冷却状态结算（design §12.3）。
  assert.deepEqual(blocked, { ok: false, reason: 'breaker-open' }, '已结算请求不因解除而复活');
  assert.equal(scheduler.state().queued, 0, '不重新排队');
});

test('核心代次（core epoch）：核心创建时生成、单调递增；旧代次解除整次拒绝且不关桶；同核心代次正常（H5 盲审反例）', () => {
  let clock = 1000;
  /** 新建一个已打开路由冷却的核心（阈值 1，固定时钟）。 */
  const coolingCore = () => {
    const core = createSchedulerCore({ now: () => clock });
    core.setThresholds({ consecutiveDenials: 1, windowSize: 10, windowDenials: 10, cooldownMs: 10_000 });
    core.record('error', 'zai/glm-5.3');
    return core;
  };
  const first = coolingCore();
  clock = 1200;
  const second = coolingCore();
  const firstState = first.breakerState();
  const secondState = second.breakerState();
  assert.ok(Number.isSafeInteger(firstState.coreEpoch) && firstState.coreEpoch > 0, '第一个核心有正整数代次');
  assert.ok(secondState.coreEpoch > firstState.coreEpoch, '新建核心代次严格递增（核心创建时生成）');
  assert.equal(secondState.scopes[0].generation, 1, '两个核心的同路由桶各从第 1 代开始（反例前提）');
  // 旧核心代次对第二个核心：整次无动作，不关桶、不改计数。
  assert.deepEqual(
    second.clearBreaker(['zai/glm-5.3'], firstState.coreEpoch),
    { cleared: false, staleCore: true },
    '旧核心代次解除新核心按 staleCore 整次拒绝',
  );
  assert.equal(second.breakerState().open, true, '新核心冷却仍在场');
  assert.equal(second.clearBreaker(['zai/glm-5.3'], secondState.coreEpoch + 1).staleCore, true, '伪造代次同样整次拒绝');
  assert.equal(second.breakerState().open, true);
  // 本核心代次：正常清除，返回实际清除的核心代次供审计。
  const cleared = second.clearBreaker(['zai/glm-5.3'], secondState.coreEpoch);
  assert.equal(cleared.cleared, true, '本核心代次解除正常生效');
  assert.equal(cleared.coreEpoch, secondState.coreEpoch, '清除快照携带实际清除的核心代次');
  assert.equal(second.breakerState().open, false);
  // 同核心内重新打开是新一代桶（generation 语义保留），核心代次不变；旧核心代次仍被拒绝。
  clock = 1400;
  second.record('error', 'zai/glm-5.3');
  const reopened = second.breakerState();
  assert.equal(reopened.open, true);
  assert.equal(reopened.coreEpoch, secondState.coreEpoch, '同核心内重开不换核心代次');
  assert.equal(reopened.scopes[0].generation, 2, '桶打开代次语义保留：重开是第 2 代');
  assert.equal(second.clearBreaker(['zai/glm-5.3'], firstState.coreEpoch).staleCore, true, '旧核心代次不能清同核心的新一代冷却');
  assert.equal(second.breakerState().open, true);
  // 两个核心互不影响：第一个核心仍是自己的代次与打开态。
  assert.equal(first.breakerState().open, true, '旧核心冷却未被新核心的解除或重开影响');
  assert.equal(first.breakerState().coreEpoch, firstState.coreEpoch, '旧核心代次不变');
});

test('冷却身份 epoch（design §12.3）：进程实例令牌＋核心代次——同核心/同门面稳定、门面替换沿用、新核心必变', () => {
  const first = createSchedulerCore();
  const firstEpoch = first.breakerEpoch();
  assert.equal(first.breakerEpoch(), firstEpoch, '同一核心重复读取稳定');
  assert.match(firstEpoch, /^[0-9a-f-]+:\d+$/u, '身份 epoch＝实例令牌＋核心代次');
  assert.ok(firstEpoch.endsWith(`:${first.breakerState().coreEpoch}`), '末段是本核心代次');
  // 普通配置重建只换门面、不换核心：身份 epoch 沿用（旧按钮不会因重建失效）。
  const gen1 = adoptSchedulerFacade(first);
  const gen2 = adoptSchedulerFacade(first);
  assert.equal(gen1.breakerEpoch(), firstEpoch, '旧门面沿用核心身份');
  assert.equal(gen2.breakerEpoch(), firstEpoch, '新门面沿用同一核心身份');
  // 核心重建＝新代次＋可能同毫秒的新核心：身份 epoch 必变（含随机实例令牌维度）。
  const second = createSchedulerCore();
  assert.notEqual(second.breakerEpoch(), firstEpoch, '新核心身份 epoch 不同');
  assert.ok(second.breakerEpoch().endsWith(`:${second.breakerState().coreEpoch}`));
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
  core.record('error');
  core.record('error'); // 冷却打开：期限捕获 100
  clock = 50;
  // 重建只换阈值：新 cooldownMs 不延长本次冷却，也不隐式解除。
  core.setThresholds({ consecutiveDenials: 5, windowDenials: 50, cooldownMs: 1000 });
  assert.equal(core.breakerState().open, true);
  assert.equal(core.breakerState().openedAt, 0);
  assert.equal(core.breakerState().cooldownMs, 100);
  assert.equal(core.breakerState().remainingMs, 50);
  assert.equal(core.state().consecutive, 2); // 计数保留，不因重发布清零
  clock = 99;
  assert.equal(core.breakerState().open, true);
  clock = 100; // 按捕获期限到期（若误用新期限 1000 则仍打开）
  assert.equal(core.breakerState().open, false);
  core.record('error');
  core.record('error');
  assert.equal(core.state().consecutive, 2); // 到期清零后按新阈值（5）重新计数：两次 error 不再打开
  assert.equal(core.breakerState().open, false);
});

// ── 跨调度代次的暂停恢复（design §5.1.2／§4.2b）：恢复票据登记在共享核心，续体经旧门面
//    重入仍委派到当前核心；旧代已消费票据不得在新代复用。 ──────────────────────────

/** 一套与生产接线同形的跨代夹具：核心＋可热改读取器＋按序挂载的门面。 */
function crossGenScheduler(capacity = { max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 1000 }) {
  const core = createSchedulerCore();
  const spec = { ...capacity };
  core.setReader(() => ({ ...spec }));
  let seq = 0;
  const mount = () => {
    seq += 1;
    return adoptSchedulerFacade(core);
  };
  return { core, spec, mount };
}

test('resume-across-generation：旧代暂停请求的续体经旧门面重入，核心由新代恢复后照常执行（非 plugin-unavailable）', async () => {
  const { core, mount } = crossGenScheduler();
  const gen1 = mount();
  // 生产形态（index.js 暂停循环）：首任务体返回暂停指令并释放三窗；请求侧登记恢复票据。
  const pausedRun = await gen1.run({ sessionId: 'a', callId: '1' }, async () => ({ __pausedEvidence: { challengeId: 'ch-1' } }));
  assert.equal(pausedRun.ok, true);
  const resumeIdentity = { approvalId: 'ap-1', challengeId: 'ch-1' };
  const ticket = core.registerResume(resumeIdentity);
  assert.equal(ticket.ok, true, '首张票据登记成功');
  const resumeOpts = { noQueueDeadline: true, resume: { ...resumeIdentity, resumeToken: ticket.resumeToken } };
  // 普通重建（design §5.1.1 第 2 行）：旧代退役关闭新入口、暂停发放；新代随后挂载并 commit 恢复。
  gen1.close();
  core.pause('plugin-unavailable');
  const gen2 = mount();
  // 旧实现的缺陷形态：续体经旧门面重入即被定性 plugin-unavailable——即便核心随后恢复也不可恢复。
  // 修复后：带在册恢复票据的重入委派到核心；核心暂停期间按暂停原因返回（可重试），恢复后放行。
  const firstAttempt = await gen1.run({ sessionId: 'a', callId: '1' }, async () => 'never-while-paused', resumeOpts);
  assert.equal(firstAttempt.ok, false);
  assert.equal(firstAttempt.reason, 'plugin-unavailable', '核心暂停期间按暂停原因返回（续体据此有界重试）');
  core.resume(); // 新代 commit → resumeWithRootSwitch → 核心恢复发放
  const executed = [];
  const resumed = await gen1.run(
    { sessionId: 'a', callId: '1' },
    async () => {
      executed.push('resumed');
      return 'resumed-value';
    },
    resumeOpts,
  );
  assert.equal(resumed.ok, true, `续体经旧门面在核心恢复后取得执行位（实际：${JSON.stringify(resumed)}）`);
  assert.equal(resumed.value, 'resumed-value');
  assert.deepEqual(executed, ['resumed']);
  assert.equal(gen2.state().inFlight, 0, '执行位不残留');
  // 票据由核心在取得许可后恰消费一次（关闭「同一票据两路续体同时排队」窗口）：
  // 任务体侧的显式消费（与暂停登记清票同点）此后为幂等无操作。
  assert.equal(core.resumeStatusOf(resumeIdentity, ticket.resumeToken), 'consumed', '票据已消费');
  assert.equal(core.consumeResume(resumeIdentity, ticket.resumeToken), false, '同一票据二次消费被拒（不双执行）');
  // 已消费票据经任一门面（含开放的新代门面）重入都不得再取得执行位。
  const again = await gen2.run({ sessionId: 'a', callId: '1' }, async () => 'double-exec', resumeOpts);
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'resume-consumed');
});

test('resume-across-generation：重建期间无票据的旧门面新请求仍按 plugin-unavailable 拒绝（门面关闭口径不变）', async () => {
  const { core, mount } = crossGenScheduler();
  const gen1 = mount();
  gen1.close();
  core.pause('plugin-unavailable');
  mount();
  assert.deepEqual(await gen1.run({ sessionId: 'x', callId: '9' }, async () => 'x'), {
    ok: false,
    reason: 'plugin-unavailable',
  });
  // 伪造票据（未登记）不放行。
  assert.deepEqual(await gen1.run({ sessionId: 'x', callId: '9' }, async () => 'x', {
    resume: { approvalId: 'ap-x', challengeId: 'ch-x', resumeToken: 'resume-999' },
  }), { ok: false, reason: 'plugin-unavailable' });
  core.resume();
  // 核心恢复后，旧门面的无票据新请求依旧被拒（新请求应经新代门面）；有在册票据的续体放行。
  assert.deepEqual(await gen1.run({ sessionId: 'x', callId: '9' }, async () => 'x'), {
    ok: false,
    reason: 'plugin-unavailable',
  });
  const ticket = core.registerResume({ approvalId: 'ap-y', challengeId: 'ch-y' });
  const fresh = await gen1.run({ sessionId: 'y', callId: '8' }, async () => 'y', {
    resume: { approvalId: 'ap-y', challengeId: 'ch-y', resumeToken: ticket.resumeToken },
  });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.value, 'y');
});

test('resume-across-generation：旧代已消费票据不得在新代复用；同身份重复登记不重复发放', async () => {
  const { core, mount } = crossGenScheduler();
  const gen1 = mount();
  const gen2 = mount();
  const identity = { approvalId: 'ap-2', challengeId: 'ch-2' };
  const ticket = core.registerResume(identity);
  const duplicate = core.registerResume(identity);
  assert.equal(duplicate.ok, false, '同身份已有在册票据时重复登记被拒（不重复发放）');
  assert.equal(duplicate.code, 'already-registered');
  assert.equal(duplicate.resumeToken, ticket.resumeToken, '重复登记返回既有令牌供调用方核对');
  // 旧代续体经旧门面执行：核心在取得许可后消费票据，任务体执行恰一次。
  const executed = [];
  const first = await gen1.run({ sessionId: 'a', callId: '1' }, async () => {
    executed.push('first');
    return 'first-exec';
  }, { resume: { ...identity, resumeToken: ticket.resumeToken } });
  assert.equal(first.value, 'first-exec');
  // 旧代已消费票据不得在新代复用：经开放的新代门面重入同样被拒（核心入口核验），不双执行。
  const stale = await gen2.run({ sessionId: 'b', callId: '2' }, async () => {
    executed.push('stale');
    return 'stale-exec';
  }, { resume: { ...identity, resumeToken: ticket.resumeToken } });
  assert.equal(stale.ok, false, '已消费票据不得在新代复用');
  assert.equal(stale.reason, 'resume-consumed');
  // 令牌不符（旧释放回调／迟到重入／伪造）同样拒绝。
  const mismatch = await gen2.run({ sessionId: 'b', callId: '2' }, async () => 'mismatch-exec', {
    resume: { ...identity, resumeToken: 'resume-forged' },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'resume-consumed');
  assert.deepEqual(executed, ['first'], '任务体恰执行一次');
  // 消费后登记释放：同身份可再次登记新票（新暂停），新票可用且令牌递增。
  const renewed = core.registerResume(identity);
  assert.equal(renewed.ok, true, '已消费票据不长期占位，同身份可再登记');
  assert.notEqual(renewed.resumeToken, ticket.resumeToken, '新票令牌单调递增');
  const resumed = await gen2.run({ sessionId: 'b', callId: '2' }, async () => 'renewed-exec', {
    resume: { ...identity, resumeToken: renewed.resumeToken },
  });
  assert.equal(resumed.value, 'renewed-exec');
  // 旧令牌的迟到释放不误删新票（按令牌核对）。
  assert.equal(core.releaseResume(identity, ticket.resumeToken), false, '旧令牌释放不命中新票');
  assert.equal(core.releaseResume(identity, renewed.resumeToken), true, '持令牌释放命中');
  assert.equal(core.releaseResume(identity, renewed.resumeToken), false, '释放幂等');
  await gen1.run({ sessionId: 'a', callId: '1' }, async () => 'a');
});

test('resume-across-generation：续体对 plugin-unavailable 有界重试的等待界与容量——不占第二份排队容量、不占执行位', async () => {
  // 续体重入在核心暂停期不排入队列（直接按暂停原因返回），重试期间队列与在飞均不增。
  const { core, mount } = crossGenScheduler({ max: 1, perSession: 1, queueMax: 1, queueTimeoutMs: 1000 });
  const gen1 = mount();
  const hold = deferred();
  const started = [];
  const runA = gen1.run({ sessionId: 'a', callId: '1' }, () => {
    started.push('a');
    return hold.promise;
  });
  await tick();
  gen1.close();
  core.pause('plugin-unavailable');
  const ticket = core.registerResume({ approvalId: 'ap-3', challengeId: 'ch-3' });
  const resumeOpts = { noQueueDeadline: true, resume: { approvalId: 'ap-3', challengeId: 'ch-3', resumeToken: ticket.resumeToken } };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const verdict = await gen1.run({ sessionId: 'b', callId: '2' }, async () => 'b', resumeOpts);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, 'plugin-unavailable');
    assert.equal(core.state().queued, 0, '暂停期重试不入队（不占排队容量）');
    assert.equal(core.state().inFlight, 1, '在飞只有 A（重试不占执行位）');
  }
  core.resume();
  // 容量已满（A 在飞、queueMax 1）：恢复后的续体按 noQueueDeadline 排队（占一份队列），
  // 不取第二份。
  const resumeRun = gen1.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  }, resumeOpts);
  await tick();
  assert.equal(core.state().queued, 1, '恢复后排入恰一份队列');
  hold.resolve('a');
  await runA;
  assert.equal((await resumeRun).value, 'b');
  assert.deepEqual(started, ['a', 'b']);
});

test('resume-across-generation：核心真实停止后续体重入按 plugin-stopped 收束（不重试、不委派）', async () => {
  const { core, mount } = crossGenScheduler();
  const gen1 = mount();
  const ticket = core.registerResume({ approvalId: 'ap-4', challengeId: 'ch-4' });
  gen1.close();
  core.stopAndRejectQueue('plugin-stopped');
  assert.deepEqual(await gen1.run({ sessionId: 'a', callId: '1' }, async () => 'never', {
    resume: { approvalId: 'ap-4', challengeId: 'ch-4', resumeToken: ticket.resumeToken },
  }), { ok: false, reason: 'plugin-stopped', stopped: true });
});

