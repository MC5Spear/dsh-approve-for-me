import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import {
  REGISTRY_KEY,
  REGISTRY_VERSION,
  acquireDomain,
  createDomain,
  domainOf,
  processRegistry,
} from '../lib/coordinator.mjs';

/** 可手动放行的任务。 */
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 等一次宏任务，让调度核心推进队列。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** 等真实毫秒（排队计时到期用）。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 构造一个隔离的域与并发读取器（capacity 可热改）。 */
function makeDomain() {
  const registry = processRegistry();
  const hostRoot = {};
  const service = {};
  const capacity = { max: 1, perSession: 1, queueMax: 8, queueTimeoutMs: 1000 };
  const domain = createDomain({ registry, hostRoot, serviceKey: service, hasApprovalService: true });
  const spec = () => ({ ...capacity });
  return { domain, capacity, spec, hostRoot, service };
}

test('进程注册表：globalThis 上以 Symbol.for 定位，重复 processRegistry 取回不覆盖', () => {
  const first = processRegistry();
  assert.equal(globalThis[REGISTRY_KEY], first);
  assert.equal(processRegistry(), first);
  assert.equal(Symbol.keyFor(REGISTRY_KEY), 'dsh-approve-for-me/coordinator');
  assert.equal(first.version, REGISTRY_VERSION);
});

test('注册表版本不兼容时拒绝并清楚报告，不用另一个键开新窗口', () => {
  const previous = globalThis[REGISTRY_KEY];
  const hostile = { version: REGISTRY_VERSION + 100 };
  globalThis[REGISTRY_KEY] = hostile;
  try {
    assert.throws(() => processRegistry(), /版本不兼容/u);
    assert.equal(globalThis[REGISTRY_KEY], hostile); // 不覆盖、不开新窗口
  } finally {
    globalThis[REGISTRY_KEY] = previous;
  }
});

test('域索引：同 (宿主根, 审批服务) 恒同域；不同宿主根或服务对象各成独立域', () => {
  const hostA = {};
  const hostB = {};
  const serviceA = {};
  const serviceB = {};
  const d1 = acquireDomain(hostA, serviceA);
  const d2 = acquireDomain(hostA, serviceA);
  const d3 = acquireDomain(hostA, serviceB);
  const d4 = acquireDomain(hostB, serviceA);
  assert.equal(d2, d1);
  assert.notEqual(d3, d1);
  assert.notEqual(d4, d1);
  assert.equal(domainOf(hostA, serviceA), d1);
  assert.equal(domainOf(hostA, serviceB), d3);
  assert.equal(domainOf(hostA), undefined); // 只读查询不创建
});

test('生命周期第 1 行｜volatile 容量变化：当前代发布校验后的现值、单一 drain 放行等待者；旧代迟到发布按 token 忽略', async () => {
  const { domain, capacity, spec } = makeDomain();
  const gen1 = domain.mount({ readConcurrency: spec, breaker: {} });
  assert.equal(gen1.ok, true);
  assert.equal(gen1.commit().ok, true);
  const holdA = deferred();
  const started = [];
  const runA = gen1.facade.run({ sessionId: 'a', callId: '1' }, () => {
    started.push('a');
    return holdA.promise;
  });
  const runB = gen1.facade.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  assert.deepEqual(started, ['a']);
  assert.equal(domain.status().requests, 0); // 未登记请求租约的直跑不占请求表
  // 容量放宽经当前代发布：单一 drain 启动等待者（旧占位不动）。
  capacity.max = 2;
  const published = gen1.publish();
  assert.equal(published.ok, true);
  await tick();
  assert.deepEqual(started, ['a', 'b']);
  assert.equal(domain.status().issuing, 'open');
  // 重建到第 2 代后，第 1 代的迟到发布被代次 token 守卫忽略。
  gen1.retire();
  const gen2 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen2.commit();
  capacity.max = 3;
  assert.deepEqual(gen1.publish(), { ok: false, reason: 'stale-token' });
  holdA.resolve('a');
  await runA;
  await runB;
});

test('生命周期第 2 行｜普通配置重建：旧代退役暂停发放；在飞占位保留、冷却记忆保留', async () => {
  const { domain, spec } = makeDomain();
  const gen1 = domain.mount({ readConcurrency: spec, breaker: { consecutiveDenials: 2 } });
  gen1.commit();
  gen1.facade.record('deny'); // 冷却计数 1（阈值 2，未打开）
  const holdA = deferred();
  const started = [];
  const runA = gen1.facade.run({ sessionId: 'a', callId: '1' }, () => {
    started.push('a');
    return holdA.promise;
  });
  await tick();
  assert.deepEqual(started, ['a']);
  assert.equal(domain.status().state, 'active');
  // 普通更新预告 → 旧代退役：暂停发放、关闭旧门面新入口。
  gen1.retire();
  gen1.retire(); // 幂等
  assert.equal(domain.status().state, 'rebuilding');
  assert.equal(domain.status().issuing, 'plugin-unavailable');
  assert.deepEqual(await gen1.facade.run({ sessionId: 'c', callId: '3' }, async () => 'c'), {
    ok: false,
    reason: 'plugin-unavailable',
  });
  // 在飞 A 的占位保留：不因重建释放；任务体自身未结束，run 也不结算。
  assert.equal((await Promise.race([runA, sleep(30).then(() => 'still-running')])) , 'still-running');
  holdA.resolve('a');
  assert.equal((await runA).ok, true);
});

test('生命周期第 2 行（续）｜排队项按自身计时与取消路径结算，不被重建重排或清除', async () => {
  const { domain, capacity, spec } = makeDomain();
  capacity.queueTimeoutMs = 40;
  const gen1 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen1.commit();
  const holdA = deferred();
  const runA = gen1.facade.run({ sessionId: 'a', callId: '1' }, () => holdA.promise);
  const runB = gen1.facade.run({ sessionId: 'b', callId: '2' }, async () => 'b');
  await tick();
  gen1.retire();
  await sleep(60);
  // 重建暂停不清排队计时：B 按入队时武装的等待上限结算（timeoutMs 原值 40）。
  const timedOut = await runB;
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, 'queue-timeout');
  assert.equal(timedOut.timeoutMs, 40); // 入队时武装的绑定值，不随重建改写
  assert.ok(timedOut.queueMs >= 40 && timedOut.queueMs < 500, `queueMs 实测 ${timedOut.queueMs}`);
  holdA.resolve('a');
  assert.equal((await runA).ok, true);
});

test('生命周期第 3 行｜新代成功：原子替换唯一配置所有者、发布现值并单一 drain；冷却记忆保留', async () => {
  const { domain, capacity, spec } = makeDomain();
  const gen1 = domain.mount({ readConcurrency: spec, breaker: { consecutiveDenials: 2, cooldownMs: 500 } });
  gen1.commit();
  gen1.facade.record('deny');
  const holdA = deferred();
  const started = [];
  const runA = gen1.facade.run({ sessionId: 'a', callId: '1' }, () => {
    started.push('a');
    return holdA.promise;
  });
  const runB = gen1.facade.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  assert.deepEqual(started, ['a']);
  // 重建：gen1 退役（暂停）→ gen2 挂载（容量放宽到 2）→ commit 原子交接并单一 drain。
  gen1.retire();
  capacity.max = 2;
  const gen2 = domain.mount({ readConcurrency: spec, breaker: { consecutiveDenials: 2, cooldownMs: 500 } });
  const commit2 = gen2.commit();
  assert.equal(commit2.ok, true);
  assert.equal(domain.status().state, 'active');
  assert.equal(domain.status().owner.token, gen2.token);
  await tick();
  assert.deepEqual(started, ['a', 'b']); // B 启动，A 仍占位
  assert.equal(domain.status().state, 'active');
  // 冷却记忆跨代保留：gen1 的 deny 计数仍在共享核心。
  assert.equal(gen2.facade.state().consecutive, 1);
  holdA.resolve('a');
  await runA;
  await runB;
});

test('生命周期第 4 行｜新代失败：保持暂停、状态明确不可用；等待项按原截止结算', async () => {
  const { domain, capacity, spec } = makeDomain();
  capacity.queueTimeoutMs = 40;
  const gen1 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen1.commit();
  const holdA = deferred();
  const runA = gen1.facade.run({ sessionId: 'a', callId: '1' }, () => holdA.promise);
  const runB = gen1.facade.run({ sessionId: 'b', callId: '2' }, async () => 'b');
  await tick();
  // 重建预告后新代挂载但装配失败（未 commit）→ 旧代退役完成：交接未确认。
  gen1.retire();
  const gen2 = domain.mount({ readConcurrency: spec, breaker: {} });
  assert.equal(gen2.ok, true);
  const statusAfterMount = domain.status();
  assert.equal(statusAfterMount.issuing, 'plugin-unavailable');
  gen2.retire(); // 模拟新代 fiber 卸载且无再重建
  const failed = domain.status();
  assert.equal(failed.state, 'unconfirmed'); // 状态明确不可用
  assert.equal(failed.issuing, 'plugin-unavailable');
  await sleep(60);
  const timedOut = await runB;
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, 'queue-timeout');
  assert.equal(timedOut.timeoutMs, 40);
  holdA.resolve('a');
  await runA;
});

test('宽限仲裁探针 successorCommitted：有异于本代的已 commit 所有者为真；本代自持／无所有者为假；域停止中／已停止无须升级', async () => {
  const { domain, spec } = makeDomain();
  // 无所有者（本代挂载未 commit）：无后继。
  const gen1 = domain.mount({ readConcurrency: spec, breaker: {} });
  assert.equal(domain.successorCommitted(gen1.token), false, '仅有本代挂载：无已 commit 后继');
  // 本代 commit 后自持（含已退役：volatile-only 预告滞留后真实停用的形态）——不算后继。
  gen1.commit();
  assert.equal(domain.successorCommitted(gen1.token), false, '所有者即本代：无后继');
  gen1.retire();
  assert.equal(domain.successorCommitted(gen1.token), false, '本代退役后 owner 仍指本代：无后继');
  // 后继代挂载未 commit：交接未确认，仍无后继（宽限内未 commit 即升级）。
  const gen2 = domain.mount({ readConcurrency: spec, breaker: {} });
  assert.equal(domain.successorCommitted(gen2.token), false, '后继挂载未 commit：不算已 commit 后继');
  assert.equal(domain.successorCommitted(gen1.token), false, '未 commit 的后继对旧代同样不算');
  // 后继 commit：对本代为真（维持退役等待交接），对新代自持为假。
  gen2.commit();
  assert.equal(domain.successorCommitted(gen1.token), true, '异于本代的已 commit 所有者在场');
  assert.equal(domain.successorCommitted(gen2.token), false, '新代自持：对自身无后继');
  // 链式重建：gen2 也退役后，对 gen1 仍是「已发生后继」（后续链条由 gen2 自身的仲裁负责）。
  gen2.retire();
  assert.equal(domain.successorCommitted(gen1.token), true, '链式重建中对旧代仍视为已有后继');
  // 域停止中／已停止：无须升级（stop 幂等，宽限回调直接让路）。
  const stopping = domain.stop('fiber-unload');
  assert.equal(domain.successorCommitted(gen1.token), true, '域停止中：无须升级');
  await stopping;
  assert.equal(domain.successorCommitted(gen1.token), true, '域已停止：无须升级');
});

test('生命周期第 5 行｜多次重建与迟到回调：重复挂载冲突、迟到 commit 忽略、占位重复释放只减一次、清理恰一次', async () => {
  const { domain, spec } = makeDomain();
  const gen1 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen1.commit();
  gen1.retire();
  const gen2 = domain.mount({ readConcurrency: spec, breaker: {} });
  const gen3 = domain.mount({ readConcurrency: spec, breaker: {} });
  // gen2 挂载后未退役、gen3 再挂载：owner 已退役故允许；pendingGen 现为 gen3。
  gen2.retire();
  assert.equal(gen3.commit().ok, true);
  // gen2 的迟到 commit 被忽略（多次重建只认最新代次）。
  assert.deepEqual(gen2.commit(), { ok: false, reason: 'stale-generation' });

  // 重复挂载冲突：现役所有者在场时第二次 mount 显示不可用。
  const conflict = domain.mount({ readConcurrency: spec, breaker: {} });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, 'duplicate-owner');
  assert.equal(conflict.ownerToken, gen3.token);

  // 占位重复释放只减一次：任务持 token，run 结束自动释放后再手动释放被忽略。
  const seenTokens = [];
  const run1 = gen3.facade.run({ sessionId: 'a', callId: '1' }, async (queueMs, token) => {
    // 无争用时等待应近零，但满载套件下许可交接可实测毫秒级——只钉非负有限，不断言恰为 0
    // （同 test/scheduler.test.mjs 占位 token 用例的先例口径）。
    assert.ok(Number.isFinite(queueMs) && queueMs >= 0, `queueMs 应为非负有限数，实得 ${queueMs}`);
    assert.equal(typeof token.release, 'function');
    seenTokens.push(token);
    return 'a';
  });
  assert.equal((await run1).ok, true);
  assert.equal(seenTokens[0].release(), false); // 已由 run 的 finally 释放
  assert.equal(gen3.facade.state().inFlight, 0); // 计数只减一次

  // 请求租约结算守卫：finish 恰一次、清理函数恰执行一次。
  let cleanupRuns = 0;
  const lease = domain.registerRequest({ requestId: 'req-1', generation: gen3.token, snapshot: { model: 'p/m' } });
  lease.addCleanup(() => {
    cleanupRuns += 1;
  });
  assert.equal(lease.requestId, 'req-1');
  assert.equal(lease.snapshot.model, 'p/m');
  assert.equal(lease.finish('done'), true);
  assert.equal(lease.finish('again'), false);
  assert.equal(cleanupRuns, 1);
});

test('请求租约双点收尾（design §5.1.1）：请求终态与任务退出到齐才释放占位、清理并删登记', async () => {
  const { domain, spec } = makeDomain();
  const gen = domain.mount({ readConcurrency: spec, breaker: {} });
  gen.commit();

  // —— 形态一：请求先终态（审批结果先返回）、任务后退出（模型流退净）——
  let cleanupRuns = 0;
  const lease = domain.registerRequest({ requestId: 'req-split', generation: gen.token, snapshot: { model: 'p/m' } });
  lease.addCleanup(() => {
    cleanupRuns += 1;
  });
  const token = { released: false, release() { this.released = true; return true; } };
  lease.takePlaceholder(token);
  let settledDone = false;
  const settledPromise = domain.settled().then(() => {
    settledDone = true;
  });
  assert.equal(lease.settle(), false, '请求终态单独到达不触发收尾');
  assert.equal(token.released, false, '占位保留（任务未退出，三窗计数不越界）');
  assert.equal(cleanupRuns, 0, '清理未执行');
  await tick();
  assert.equal(settledDone, false, 'request 登记保留——域级 settled 等待不被唤醒');
  assert.equal(lease.workExited(), true, '任务退出点与请求终态点汇合，收尾恰一次执行');
  assert.equal(token.released, true, '双点到齐后释放占位');
  assert.equal(cleanupRuns, 1, '登记清理恰执行一次');
  assert.equal(lease.settle(), false, '重复 settle 无效');
  assert.equal(lease.workExited(), false, '重复 workExited 无效');
  assert.equal(lease.finish('again'), false, '双点收尾后 finish 无效');
  await settledPromise;
  assert.equal(settledDone, true, '登记删除后唤醒域级 settled 等待');

  // —— 形态二：任务先退出、请求后终态（人工等待在任务退出后仍在收尾）——
  let cleanupRuns2 = 0;
  const lease2 = domain.registerRequest({ requestId: 'req-split2', generation: gen.token, snapshot: {} });
  lease2.addCleanup(() => {
    cleanupRuns2 += 1;
  });
  const token2 = { released: false, release() { this.released = true; return true; } };
  lease2.takePlaceholder(token2);
  assert.equal(lease2.workExited(), false, '任务退出单独到达不触发收尾');
  assert.equal(token2.released, false, '占位保留（请求未终态——人工通道未收尾，不提早撤卡）');
  assert.equal(cleanupRuns2, 0, '清理未执行（撤卡与人工通道释放随请求结算）');
  assert.equal(lease2.settle(), true, '请求终态点后到，与任务退出点汇合执行收尾');
  assert.equal(token2.released, true, '双点到齐后释放占位');
  assert.equal(cleanupRuns2, 1, '登记清理恰执行一次');

  // —— 直调契约（无请求级收尾通道）：finish 一次承接全部收尾 ——
  let directRuns = 0;
  const direct = domain.registerRequest({ requestId: 'req-direct', generation: gen.token, snapshot: {} });
  direct.addCleanup(() => {
    directRuns += 1;
  });
  const directToken = { released: false, release() { this.released = true; return true; } };
  direct.takePlaceholder(directToken);
  assert.equal(direct.finish('direct'), true);
  assert.equal(directRuns, 1, '直调契约：finish 承接清理');
  assert.equal(directToken.released, true, '直调契约：finish 释放占位');
  assert.equal(direct.finish('again'), false, '直调契约：finish 幂等');
});

test('生命周期第 6 行｜真实停止：等待项按插件停止故障拒绝（原取消已到仍 cancelled）、在飞中止、撤卡、清理完成才删注册表', async () => {
  const { domain, capacity, spec, hostRoot, service } = makeDomain();
  capacity.queueTimeoutMs = 5000;
  const registry = processRegistry();
  const gen1 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen1.commit();
  // 在飞 A（带信号）＋排队 B（带已中止信号＝原取消已先到）＋排队 C（正常信号）。
  const controllerA = new AbortController();
  const controllerC = new AbortController();
  const holdA = deferred();
  const abortedA = new Promise((resolve) =>
    controllerA.signal.addEventListener('abort', () => resolve('aborted'), { once: true }),
  );
  const started = [];
  const leaseA = domain.registerRequest({
    requestId: 'A',
    generation: gen1.token,
    signal: controllerA.signal,
    abortRequest: () => controllerA.abort(new Error('approve-for-me: 插件停止，中止在飞审查')),
  });
  let cardCleared = 0;
  leaseA.addCleanup(() => {
    cardCleared += 1;
  });
  const runA = gen1.facade.run(
    { sessionId: 'a', callId: '1' },
    async () => {
      started.push('a');
      return (await abortedA) === 'aborted' ? 'a-cancelled' : holdA.promise;
    },
    { signal: controllerA.signal, onPermit: (token) => leaseA.takePlaceholder(token) },
  );
  const runB = gen1.facade.run(
    { sessionId: 'b', callId: '2' },
    async () => 'b',
    { signal: AbortSignal.abort(new Error('user cancel')) },
  );
  const runC = gen1.facade.run(
    { sessionId: 'c', callId: '3' },
    async () => 'c',
    { signal: controllerC.signal },
  );
  await tick();
  assert.deepEqual(started, ['a']);
  // 真实停用：stop 收尾。
  const stopping = domain.stop('disabled');
  assert.equal(domain.status().state, 'stopping');
  assert.equal(domain.status().issuing, 'stopped');
  // 排队 B：原取消已先到 → 仍 cancelled（queue-aborted），不被停止改判。
  assert.deepEqual(await runB, { ok: false, reason: 'queue-aborted', aborted: true });
  // 排队 C：按插件停止故障拒绝。
  assert.deepEqual(await runC, { ok: false, reason: 'plugin-stopped', stopped: true });
  // 在飞 A 的信号被中止 → 任务退出 → 租约落定（撤卡执行）。
  assert.equal((await runA).value, 'a-cancelled');
  leaseA.finish(); // 生产接线中由 rt.review 的 finally 收尾；此处手动结算
  assert.equal(cardCleared, 1);
  // 新发放关闭：新 run 与新登记都按停止口径。
  assert.deepEqual(await gen1.facade.run({ sessionId: 'd', callId: '4' }, async () => 'd'), {
    ok: false,
    reason: 'plugin-stopped',
    stopped: true,
  });
  assert.equal(domain.registerRequest({ requestId: 'late' }), null);
  // 重复 stop 幂等返回同一收尾。
  assert.equal(domain.stop('again'), stopping);
  await stopping;
  assert.equal(domain.status().state, 'stopped');
  // 清理完成才删除注册表：宿主根与服务索引清空。
  assert.equal(domainOf(hostRoot, service), undefined);
  assert.equal(processRegistry().byHostRoot.get(hostRoot), undefined);
  // 停止后挂载明确拒绝。
  assert.equal(domain.mount({ readConcurrency: spec }).reason, 'domain-stopped');
});

test('服务对象更换：旧域真实停止；新域在前任占位退出前保持暂停，退净后自动恢复发放', async () => {
  const host = {};
  const serviceOld = {};
  const serviceNew = {};
  const capacityOld = { max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 1000 };
  const oldDomain = acquireDomain(host, serviceOld);
  const genOld = oldDomain.mount({ readConcurrency: () => ({ ...capacityOld }), breaker: {} });
  genOld.commit();
  const hold = deferred();
  const runOld = genOld.facade.run({ sessionId: 'a', callId: '1' }, () => hold.promise);
  await tick();
  // 服务对象更换：新域取得时旧域进入真实停止；旧域在飞占位未退出 → 新域挂起。
  const newDomain = acquireDomain(host, serviceNew);
  assert.notEqual(newDomain, oldDomain);
  const genNew = newDomain.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
  assert.equal(genNew.commit().ok, true);
  assert.equal(newDomain.status().issuing, 'plugin-unavailable'); // 前任未退净：不发放
  assert.deepEqual(await genNew.facade.run({ sessionId: 'x', callId: '9' }, async () => 'x'), {
    ok: false,
    reason: 'plugin-unavailable',
  });
  hold.resolve('a');
  await runOld;
  const stopped = await oldDomain.stopPromise();
  void stopped;
  await tick(); // 前任收尾 → clearPredecessor → 恢复发放
  assert.equal(newDomain.status().issuing, 'open');
  assert.equal((await genNew.facade.run({ sessionId: 'x', callId: '10' }, async () => 'ok')).value, 'ok');
});

test('trace 存储租约（design §8.3）：同域全代次同一实例；跨域同根冲突；租约释放不关闭仍有新代租约的存储', async () => {
  const { domain, spec } = makeDomain();
  const registry = processRegistry();
  const root = `coord-test-${Math.random().toString(36).slice(2)}`;
  let created = 0;
  const factory = () => {
    created += 1;
    const written = [];
    return {
      written,
      record: async (entry) => {
        written.push(entry);
        return true;
      },
      list: () => written,
      approval: () => null,
      degraded: () => false,
      writeFailed: () => false,
      reconfigure: () => {},
      flush: async () => {},
    };
  };
  const gen1 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen1.commit();
  const acquired1 = domain.acquireTraceStore({ root, factory });
  assert.equal(acquired1.ok, true);
  assert.equal(acquired1.created, true);
  assert.equal(created, 1);
  // 第二代次（重建）取得同一实例：不复制窗口／写队列／未持久化状态。
  gen1.retire();
  const gen2 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen2.commit();
  const acquired2 = domain.acquireTraceStore({ root, factory });
  assert.equal(acquired2.ok, true);
  assert.equal(acquired2.created, false);
  assert.equal(acquired2.store, acquired1.store);
  assert.equal(created, 1);
  assert.equal(domain.status().storageLeases, 2);
  // gen2 持有的代次请求落定后释放旧代租约：只释放旧门面，不关闭仍有新代租约的存储。
  gen1.retire();
  const lease = domain.registerRequest({ requestId: 't1', generation: gen1.token });
  gen1.attachTraceLease(acquired1.lease);
  lease.finish();
  assert.equal(domain.status().storageLeases, 1);
  assert.equal(registry.byStorageRoot.has(root), true); // 新代租约仍在，登记不删
  // 跨域同根：第二域不得打开写者或混读旧域记录。
  const otherHost = {};
  const otherDomain = createDomain({ registry, hostRoot: otherHost, serviceKey: {}, hasApprovalService: false });
  const conflicted = otherDomain.acquireTraceStore({ root, factory });
  assert.equal(conflicted.ok, false);
  assert.equal(conflicted.reason, 'storage-owner-conflict');
  assert.equal(conflicted.store.conflict, true);
  assert.equal(created, 1); // 第二域没有创建新写者
  // 同域换根：不静默切换——继续服务原实例并报告。
  const moved = domain.acquireTraceStore({ root: `${root}-moved`, factory });
  assert.equal(moved.ok, false);
  assert.equal(moved.reason, 'storage-root-changed');
  assert.equal(moved.store, acquired1.store);
  // 真实停止：安全 flush 后注销存储根登记。
  await domain.stop('disabled');
  assert.equal(registry.byStorageRoot.has(root), false);
});

test('存储根变更：暂停新审批接管的启动；旧根租约排空并 flush 后清登记，新根其后才可取得租约', async () => {
  const { domain, spec } = makeDomain();
  const registry = processRegistry();
  const rootA = `coord-rootA-${Math.random().toString(36).slice(2)}`;
  const rootB = `coord-rootB-${Math.random().toString(36).slice(2)}`;
  let flushes = 0;
  const factory = () => ({
    record: async () => true,
    list: () => [],
    approval: () => null,
    degraded: () => false,
    writeFailed: () => false,
    reconfigure: () => {},
    flush: async () => {
      flushes += 1;
    },
  });
  const gen1 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen1.commit();
  const leaseA = domain.acquireTraceStore({ root: rootA, factory });
  assert.equal(leaseA.ok, true);
  gen1.attachTraceLease(leaseA.lease);
  // 旧根上有在飞请求（租约未排空）。
  const request = domain.registerRequest({ requestId: 'r-old', generation: gen1.token });
  assert.notEqual(request, null);

  // 换根请求到达：不静默把旧请求写到新根——继续服务原实例，并暂停新发放。
  const moved = domain.acquireTraceStore({ root: rootB, factory });
  assert.equal(moved.ok, false);
  assert.equal(moved.reason, 'storage-root-changed');
  assert.equal(moved.store, leaseA.store);
  assert.equal(domain.status().issuing, 'storage-root-changed', '根切换期间暂停新审批接管的启动');
  // 旧代退役（在飞租约仍在）、新代挂载交接：根切换暂停不被交接的恢复解除。
  gen1.retire();
  const gen2 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen2.commit();
  assert.equal(domain.status().issuing, 'storage-root-changed', '新代交接后根切换暂停仍然生效');
  const held = await gen2.facade.run({ sessionId: 's2', callId: 'c2' }, async () => 'ran');
  assert.equal(held.ok, false, '暂停中新请求不启动');
  assert.equal(held.reason, 'storage-root-changed');

  // 旧根请求由原守卫结算：租约排空 → flush 旧根 → 清登记、恢复发放。
  request.finish();
  await tick();
  await tick();
  assert.equal(flushes, 1, '旧根完全释放前先安全 flush');
  assert.equal(registry.byStorageRoot.has(rootA), false, '旧根登记在排空并 flush 后清除');
  assert.equal(domain.status().storageRoot, undefined, 'traceEntry 已清——不残留旧根身份');
  assert.equal(domain.status().issuing, 'open', '切换收尾后恢复发放');

  // 旧根完全释放后才能取得新根租约。
  const leaseB = domain.acquireTraceStore({ root: rootB, factory });
  assert.equal(leaseB.ok, true, '排空后新根可取得租约');
  assert.equal(leaseB.created, true);
  assert.equal(domain.status().storageRoot, rootB);
  await domain.stop('disabled');
  assert.equal(registry.byStorageRoot.has(rootB), false);
});

test('根切换恢复点不放水（根切换暂停不排空）：暂停积压＋空位稳态下交接只归一化暂停原因，排队项不放行；根切回原根恢复放水', async () => {
  const { domain, spec } = makeDomain();
  const registry = processRegistry();
  const rootA = `coord-race-a-${Math.random().toString(36).slice(2)}`;
  const rootB = `coord-race-b-${Math.random().toString(36).slice(2)}`;
  const { factory } = countingFactory();
  const gen1 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen1.commit();
  const leaseA = domain.acquireTraceStore({ root: rootA, factory });
  assert.equal(leaseA.ok, true);
  gen1.attachTraceLease(leaseA.lease);
  const request = domain.registerRequest({ requestId: 'r-old', generation: gen1.token });
  assert.notEqual(request, null);
  // 占满唯一执行位，第二个请求入队排队。
  const hold = deferred();
  const started = [];
  const runA = gen1.facade.run(
    { sessionId: 'a', callId: '1' },
    () => {
      started.push('a');
      return hold.promise;
    },
  );
  const runB = gen1.facade.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  assert.deepEqual(started, ['a']);
  // 旧代退役留下 'plugin-unavailable' 暂停，随后换根请求到达（重叠案）：原因归一化。
  gen1.retire();
  assert.equal(domain.status().paused, 'plugin-unavailable');
  const moved = domain.acquireTraceStore({ root: rootB, factory });
  assert.equal(moved.ok, false);
  assert.equal(moved.reason, 'storage-root-changed');
  assert.equal(
    domain.status().paused,
    'storage-root-changed',
    '重叠案：根切换原因置换前任退役暂停（若停留 plugin-unavailable，按原因命中的守卫将失手）',
  );
  // 稳态：A 释放触发 drain 但被暂停拦下——空位＋排队＋暂停。
  hold.resolve('a');
  await runA;
  await tick();
  assert.equal(gen1.facade.state().inFlight, 0);
  assert.equal(gen1.facade.state().queued, 1);
  // 交接恢复点：不 resume——排队项不放行（原实现 resume()→pause() 对先 drain 放行 B）。
  const gen2 = domain.mount({ readConcurrency: spec, breaker: {} });
  assert.equal(gen2.commit().ok, true);
  assert.equal(domain.status().issuing, 'storage-root-changed', '交接恢复点不放水');
  await tick();
  await tick();
  assert.deepEqual(started, ['a'], '排队项不被放行');
  assert.equal(
    await Promise.race([runB.then(() => 'settled'), tick().then(() => 'waiting')]),
    'waiting',
    'runB 仍等待',
  );
  // 根切回原根：切换作废、暂停只因根切换而设 → 恢复发放，排队项照常放行。
  const back = domain.acquireTraceStore({ root: rootA, factory });
  assert.equal(back.ok, true);
  assert.equal(domain.status().issuing, 'open', '根切回原根恢复正常放水');
  await tick();
  assert.deepEqual(started, ['a', 'b']);
  assert.equal((await runB).value, 'b');
  request.finish();
  await domain.stop('disabled');
  assert.equal(registry.byStorageRoot.has(rootA), false);
});

test('根切换全周期恰发放一次：同一排队项跨交接与 finalize 两个恢复点不重发（多发许可定向反例）', async () => {
  // 定向反例（design §8.3）：排队项在「交接恢复点」与「旧根排空 finalize 恢复」先后发生时，
  // 只能被发放一次——若任一恢复点先 resume 再归位暂停（或 finalize 二次 resume），
  // 排队项会在暂停落位前被 drain 放行、随后又被再次放行＝多发许可。started 序列即
  // 发放计数器：每个请求恰出现一次。
  const { domain, spec } = makeDomain();
  const registry = processRegistry();
  const rootA = `coord-once-a-${Math.random().toString(36).slice(2)}`;
  const rootB = `coord-once-b-${Math.random().toString(36).slice(2)}`;
  let flushes = 0;
  const factory = () => ({
    record: async () => true,
    list: () => [],
    approval: () => null,
    degraded: () => false,
    writeFailed: () => false,
    reconfigure: () => {},
    flush: async () => {
      flushes += 1;
    },
  });
  const gen1 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen1.commit();
  const leaseA = domain.acquireTraceStore({ root: rootA, factory });
  assert.equal(leaseA.ok, true);
  gen1.attachTraceLease(leaseA.lease);
  const request = domain.registerRequest({ requestId: 'r-old', generation: gen1.token });
  assert.notEqual(request, null);
  // 占满唯一执行位；B 排队（许可待发）。
  const hold = deferred();
  const started = [];
  const runA = gen1.facade.run(
    { sessionId: 'a', callId: '1' },
    () => {
      started.push('a');
      return hold.promise;
    },
  );
  const runB = gen1.facade.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  assert.deepEqual(started, ['a']);
  // 旧代退役（'plugin-unavailable'）之上叠根切换：原因归一化。
  gen1.retire();
  const moved = domain.acquireTraceStore({ root: rootB, factory });
  assert.equal(moved.reason, 'storage-root-changed');
  assert.equal(domain.status().paused, 'storage-root-changed');
  // A 释放触发 drain，被暂停拦下：空位＋排队＋暂停稳态。
  hold.resolve('a');
  await runA;
  await tick();
  assert.equal(gen1.facade.state().inFlight, 0);
  assert.equal(gen1.facade.state().queued, 1);
  // 恢复点一（交接）：只归一化原因，不放水。
  const gen2 = domain.mount({ readConcurrency: spec, breaker: {} });
  assert.equal(gen2.commit().ok, true);
  assert.equal(domain.status().issuing, 'storage-root-changed');
  await tick();
  await tick();
  assert.deepEqual(started, ['a'], '交接恢复点未发放排队项');
  // 恢复点二（旧根排空 → flush → finalize）：恢复发放——排队项在此恰发放一次。
  request.finish();
  await tick();
  await tick();
  assert.equal(flushes, 1, 'finalize 先安全 flush 旧根');
  assert.equal(domain.status().issuing, 'open', 'finalize 恢复发放');
  await tick();
  assert.deepEqual(started, ['a', 'b'], '排队项恰发放一次（无第二次放行）');
  assert.equal((await runB).value, 'b');
  assert.equal(gen1.facade.state().queued, 0, '队列清空（无重复排队）');
  await domain.stop('disabled');
});

test('根切换恢复点不放水（clearPredecessor 路径）：前任退净不解除根切换暂停；finalize 守卫按归一化原因命中并恢复发放', async () => {
  const registry = processRegistry();
  const host = {};
  const oldDomain = acquireDomain(host, {});
  const genOld = oldDomain.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
  genOld.commit();
  // 前任挂一个未落定请求：真实停止收尾保持进行中，新域的 predecessor 存活。
  const oldRequest = oldDomain.registerRequest({ requestId: 'r-pre' });
  assert.notEqual(oldRequest, null);
  const serviceNew = {};
  const newDomain = acquireDomain(host, serviceNew);
  assert.notEqual(newDomain, oldDomain);
  const capacity = { max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 1000 };
  const spec = () => ({ ...capacity });
  const rootA = `coord-race2-a-${Math.random().toString(36).slice(2)}`;
  const rootB = `coord-race2-b-${Math.random().toString(36).slice(2)}`;
  let flushes = 0;
  const factory = () => ({
    record: async () => true,
    list: () => [],
    approval: () => null,
    degraded: () => false,
    writeFailed: () => false,
    reconfigure: () => {},
    flush: async () => {
      flushes += 1;
    },
  });
  const genNew = newDomain.mount({ readConcurrency: spec, breaker: {} });
  assert.equal(genNew.commit().ok, true);
  assert.equal(newDomain.status().state, 'rebuilding', '前任未退净：交接等待');
  // 交接等待期间新域已持根 A 租约并登记在飞请求（旧根租约）。
  const leaseA = newDomain.acquireTraceStore({ root: rootA, factory });
  assert.equal(leaseA.ok, true);
  const request = newDomain.registerRequest({ requestId: 'r-new', generation: genNew.token });
  assert.notEqual(request, null);
  // 换根请求到达：'plugin-unavailable' 之上叠根切换——原因归一化为 'storage-root-changed'。
  const moved = newDomain.acquireTraceStore({ root: rootB, factory });
  assert.equal(moved.reason, 'storage-root-changed');
  assert.equal(newDomain.status().paused, 'storage-root-changed', '重叠案原因归一化');
  // 前任退净 → clearPredecessor 恢复点：不 resume——发放保持暂停。
  oldRequest.finish();
  await oldDomain.stopPromise();
  await tick();
  assert.equal(newDomain.status().issuing, 'storage-root-changed', 'clearPredecessor 恢复点不放水');
  assert.deepEqual(await genNew.facade.run({ sessionId: 'x', callId: '9' }, async () => 'x'), {
    ok: false,
    reason: 'storage-root-changed',
  });
  // 旧根租约排空 → 安全 flush → 清登记；finalize 守卫按归一化原因命中并恢复发放。
  leaseA.lease.release();
  await tick();
  await tick();
  assert.equal(flushes, 1, '旧根完全释放前先安全 flush');
  assert.equal(registry.byStorageRoot.has(rootA), false, '旧根登记在排空并 flush 后清除');
  assert.equal(
    newDomain.status().issuing,
    'open',
    'finalize 守卫命中（原因停留 plugin-unavailable 时将永久暂停）',
  );
  assert.equal((await genNew.facade.run({ sessionId: 'y', callId: '10' }, async () => 'ok')).value, 'ok');
  request.finish();
  await newDomain.stop('disabled');
});

test('负对照（无根切换恢复放水）：无根切换时交接恢复点正常 resume 放水', async () => {
  const { domain, spec } = makeDomain();
  const gen1 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen1.commit();
  const hold = deferred();
  const started = [];
  const runA = gen1.facade.run(
    { sessionId: 'a', callId: '1' },
    () => {
      started.push('a');
      return hold.promise;
    },
  );
  const runB = gen1.facade.run({ sessionId: 'b', callId: '2' }, async () => {
    started.push('b');
    return 'b';
  });
  await tick();
  gen1.retire();
  hold.resolve('a');
  await runA;
  await tick();
  assert.equal(domain.status().paused, 'plugin-unavailable');
  assert.equal(gen1.facade.state().queued, 1, '暂停积压：排队项保持等待');
  const gen2 = domain.mount({ readConcurrency: spec, breaker: {} });
  assert.equal(gen2.commit().ok, true);
  assert.equal(domain.status().issuing, 'open', '无根切换：恢复正常发放');
  await tick();
  assert.deepEqual(started, ['a', 'b'], '恢复点正常放水');
  assert.equal((await runB).value, 'b');
});

// —— design §8.3 实体根登记：根唯一性按实际目录身份判定，同目录别名不开第二写者 ——

/** 构造跨用例共享的替身存储工厂（计数 factory 调用即「开了几个写者」）。 */
function countingFactory() {
  let created = 0;
  const factory = () => {
    created += 1;
    return {
      record: async () => true,
      list: () => [],
      approval: () => null,
      degraded: () => false,
      writeFailed: () => false,
      reconfigure: () => {},
      flush: async () => {},
    };
  };
  return { factory, calls: () => created };
}

test('实体根登记：同实际目录的原路径与末尾点段／大小写别名归并到同一 store——第二域不得开出独立写者', async () => {
  const registry = processRegistry();
  const dir = mkdtempSync(join(tmpdir(), 'coord-entity-'));
  const { factory, calls } = countingFactory();
  const first = createDomain({ registry, hostRoot: {}, serviceKey: {}, hasApprovalService: false });
  const second = createDomain({ registry, hostRoot: {}, serviceKey: {}, hasApprovalService: false });
  try {
    const gen1 = first.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
    gen1.commit();
    const acquired = first.acquireTraceStore({ root: dir, factory });
    assert.equal(acquired.ok, true);
    assert.equal(acquired.created, true);
    assert.equal(calls(), 1);

    // 同域用别名再取：同一实际根不构成换根，归并到既有登记（不建第二实例、不报 root-changed）。
    const aliasDot = join(dir, '.');
    const viaAlias = first.acquireTraceStore({ root: aliasDot, factory });
    assert.equal(viaAlias.ok, true, '末尾点段别名归并到同一实际根');
    assert.equal(viaAlias.created, false);
    assert.equal(viaAlias.store, acquired.store);
    assert.equal(calls(), 1);

    // win32 大小写按平台语义折算：仅大小写不同的拼写同样归并（POSIX 大小写敏感，不适用）。
    const aliasCase = process.platform === 'win32' ? dir.toUpperCase() : dir;
    if (process.platform === 'win32' && aliasCase !== dir) {
      const viaCase = first.acquireTraceStore({ root: aliasCase, factory });
      assert.equal(viaCase.ok, true, '大小写别名归并到同一实际根');
      assert.equal(viaCase.created, false);
      assert.equal(viaCase.store, acquired.store);
      assert.equal(calls(), 1);
    }

    // 第二域用别名指向同一实际目录：可辨拒绝（storage-owner-conflict），不开新写者。
    const gen2 = second.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
    gen2.commit();
    const conflicted = second.acquireTraceStore({ root: aliasDot, factory });
    assert.equal(conflicted.ok, false);
    assert.equal(conflicted.reason, 'storage-owner-conflict');
    assert.equal(conflicted.store.conflict, true);
    assert.equal(calls(), 1, '同实际目录的第二域没有创建新写者');

    await first.stop('disabled');
    await second.stop('disabled');
    assert.equal(registry.byStorageRoot.has(dir), false);
    assert.equal(registry.byStorageRoot.has(aliasDot), false, '别名键随登记一并清理');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('父占用与根替换：不存在根按父身份占用，目录创建后提升为同一 store；登记根消失后停止新写入', async () => {
  const registry = processRegistry();
  const parent = mkdtempSync(join(tmpdir(), 'coord-pending-'));
  const root = join(parent, 'reviews');
  const { factory, calls } = countingFactory();
  const domain = createDomain({ registry, hostRoot: {}, serviceKey: {}, hasApprovalService: false });
  try {
    const gen = domain.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
    gen.commit();
    // 根尚不存在：以已核实父目录身份＋剩余路径登记创建占用。
    const pending = domain.acquireTraceStore({ root, factory });
    assert.equal(pending.ok, true);
    assert.equal(pending.created, true);
    assert.equal(calls(), 1);

    // 目录创建后同域再取：补全实体身份并归并到既有登记，不开第二实例。
    mkdirSync(root);
    const promoted = domain.acquireTraceStore({ root, factory });
    assert.equal(promoted.ok, true, '父占用提升为实体身份后归并');
    assert.equal(promoted.created, false);
    assert.equal(promoted.store, pending.store);
    assert.equal(calls(), 1);

    // 根替换复核：登记为实体身份后目录被移除——同一路径身份已变化，停止该根新写入。
    rmdirSync(root);
    const replaced = domain.acquireTraceStore({ root, factory });
    assert.equal(replaced.ok, false, '登记根消失后不退回字符串键另建存储');
    assert.equal(replaced.reason, 'storage-root-unverified');
    assert.equal(replaced.store.conflict, true);
    assert.equal(calls(), 1, '根已变化时不再调用 factory');

    await domain.stop('disabled');
    assert.equal(registry.byStorageRoot.has(root), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// —— design §8.3 实体化提升与占用归并：根实体化后，别名申请同样提升待定占用，不开第二写者 ——

/** 平台尾点段别名：字符串与原根不同，身份解析（realpath／路径归一）与原根一致。 */
const dotAlias = (root) => `${root}${sep}.`;

test('实体化提升对别名申请生效：首根缺席登记待定占用，目录实体化后第二域别名申请报告冲突，不开第二写者', async () => {
  const registry = processRegistry();
  const parent = mkdtempSync(join(tmpdir(), 'coord-promote-'));
  const root = join(parent, 'reviews');
  const alias = dotAlias(root);
  const { factory, calls } = countingFactory();
  const first = createDomain({ registry, hostRoot: {}, serviceKey: {}, hasApprovalService: false });
  const second = createDomain({ registry, hostRoot: {}, serviceKey: {}, hasApprovalService: false });
  try {
    const gen1 = first.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
    gen1.commit();
    // 根尚不存在：域 1 取得待定占用（已核实父目录身份＋剩余路径）。
    const acquired = first.acquireTraceStore({ root, factory });
    assert.equal(acquired.ok, true);
    assert.equal(acquired.created, true);
    assert.equal(calls(), 1);

    // 根被实体化（真实 store 首写建目录；替身不建目录，由测试代建）后，第二域以未登记的
    // 别名拼写申请：实体键与申请字符串两级查找均未命中 → 占用归并把域 1 的待定占用提升为
    // 实体身份，第二域按占用处置，不开第二写者、不读到分裂窗口。
    mkdirSync(root);
    const gen2 = second.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
    gen2.commit();
    const conflicted = second.acquireTraceStore({ root: alias, factory });
    assert.equal(conflicted.ok, false, '实体化后的别名申请按占用报告冲突');
    assert.equal(conflicted.reason, 'storage-owner-conflict');
    assert.equal(conflicted.store.conflict, true);
    assert.equal(calls(), 1, '归并提升生效：别名申请没有创建第二写者');

    // 原所有者再以原字符串申请：实体键直接命中已提升登记，复用同一 store。
    const reused = first.acquireTraceStore({ root, factory });
    assert.equal(reused.ok, true);
    assert.equal(reused.created, false);
    assert.equal(reused.store, acquired.store);
    assert.equal(calls(), 1);

    await first.stop('disabled');
    await second.stop('disabled');
    assert.equal(registry.byStorageRoot.has(root), false);
    assert.equal(registry.byStorageRoot.has(alias), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('同域实体化归并：首根缺席取得待定占用，实体化后以别名申请归并复用同一 store；登记根消失后停止新写入', async () => {
  const registry = processRegistry();
  const parent = mkdtempSync(join(tmpdir(), 'coord-promote-same-'));
  const root = join(parent, 'reviews');
  const alias = dotAlias(root);
  const { factory, calls } = countingFactory();
  const domain = createDomain({ registry, hostRoot: {}, serviceKey: {}, hasApprovalService: false });
  try {
    const gen = domain.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
    gen.commit();
    const pending = domain.acquireTraceStore({ root, factory });
    assert.equal(pending.ok, true);
    assert.equal(calls(), 1);

    // 目录实体化后同域以别名申请：占用归并提升本域待定登记，取得同一 store 租约。
    mkdirSync(root);
    const viaAlias = domain.acquireTraceStore({ root: alias, factory });
    assert.equal(viaAlias.ok, true, '同域别名申请经占用归并复用');
    assert.equal(viaAlias.created, false);
    assert.equal(viaAlias.store, pending.store);
    assert.equal(calls(), 1);

    // 登记已提升为实体身份后根被删除：同一路径身份已变化，别名再申请停止新写入。
    rmdirSync(root);
    const replaced = domain.acquireTraceStore({ root: alias, factory });
    assert.equal(replaced.ok, false, '实体登记的根消失后不退回字符串键另建存储');
    assert.equal(replaced.reason, 'storage-root-unverified');
    assert.equal(replaced.store.conflict, true);
    assert.equal(calls(), 1, '根已变化时不再调用 factory');

    await domain.stop('disabled');
    assert.equal(registry.byStorageRoot.has(root), false);
    assert.equal(registry.byStorageRoot.has(alias), false, '别名键随登记一并清理');
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('待定键归一（防回归）：首根仍不存在时第二域别名申请同样按占用处置', async () => {
  const registry = processRegistry();
  const parent = mkdtempSync(join(tmpdir(), 'coord-pending-alias-'));
  const root = join(parent, 'reviews');
  const alias = dotAlias(root);
  const { factory, calls } = countingFactory();
  const first = createDomain({ registry, hostRoot: {}, serviceKey: {}, hasApprovalService: false });
  const second = createDomain({ registry, hostRoot: {}, serviceKey: {}, hasApprovalService: false });
  try {
    const gen1 = first.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
    gen1.commit();
    const acquired = first.acquireTraceStore({ root, factory });
    assert.equal(acquired.ok, true);
    assert.equal(calls(), 1);

    // 根始终未创建：两种拼写经路径归一得到同一待定键，第二域按既有查找直接归并处置。
    const gen2 = second.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
    gen2.commit();
    const conflicted = second.acquireTraceStore({ root: alias, factory });
    assert.equal(conflicted.ok, false, '待定占用对别名申请同样生效');
    assert.equal(conflicted.reason, 'storage-owner-conflict');
    assert.equal(conflicted.store.conflict, true);
    assert.equal(calls(), 1);

    await first.stop('disabled');
    await second.stop('disabled');
    assert.equal(registry.byStorageRoot.has(root), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('跨路径收敛归并：两个互异待定占用经 junction 指向同一实体目录，未登记别名申请只提升首个匹配', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('junction 仅 Windows 可用，本环境跳过');
    return;
  }
  const registry = processRegistry();
  const base = mkdtempSync(join(tmpdir(), 'coord-junction-'));
  const p = join(base, 'P');
  mkdirSync(p);
  const rootA = join(p, 'reviews');
  const rootB = join(base, 'Q', 'reviews');
  const aliasC = dotAlias(rootB);
  const { factory, calls } = countingFactory();
  const first = createDomain({ registry, hostRoot: {}, serviceKey: {}, hasApprovalService: false });
  const second = createDomain({ registry, hostRoot: {}, serviceKey: {}, hasApprovalService: false });
  const third = createDomain({ registry, hostRoot: {}, serviceKey: {}, hasApprovalService: false });
  try {
    const gen1 = first.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
    gen1.commit();
    const acquiredA = first.acquireTraceStore({ root: rootA, factory });
    assert.equal(acquiredA.ok, true);
    // Q 尚不存在：rootB 的待定键（基目录身份＋剩余路径 Q\reviews）与 rootA 的互异。
    const gen2 = second.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
    gen2.commit();
    const acquiredB = second.acquireTraceStore({ root: rootB, factory });
    assert.equal(acquiredB.ok, true);
    assert.equal(calls(), 2, '两条互异的待定占用各建一个 store');

    // 把 Q 建为指向 P 的 junction 并实体化 rootA：rootB 的所有拼写此后解析到 rootA 的实体身份。
    symlinkSync(p, join(base, 'Q'), 'junction');
    mkdirSync(rootA);

    // 第三域以未登记过的新别名申请：两级查找均未命中 → 归并循环按插入序提升域 1 的待定
    // 登记后即停，第三域按占用处置；域 2 的待定登记保持原状。
    const gen3 = third.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
    gen3.commit();
    const conflicted = third.acquireTraceStore({ root: aliasC, factory });
    assert.equal(conflicted.ok, false, '跨路径收敛后的新别名申请按占用处置');
    assert.equal(conflicted.reason, 'storage-owner-conflict');
    assert.equal(calls(), 2, '归并提升不新增写者');

    // 域 2 以 rootB 原串再申请：一级身份查找命中已被提升的域 1 登记，仍按占用处置。
    const viaOriginal = second.acquireTraceStore({ root: rootB, factory });
    assert.equal(viaOriginal.ok, false, '原串再申请命中已提升登记，按占用处置');
    assert.equal(viaOriginal.reason, 'storage-owner-conflict');
    assert.equal(calls(), 2);
    const pendingB = registry.byStorageRoot.get(rootB);
    assert.ok(pendingB?.key.startsWith('p:'), '域 2 的待定登记未被改判');

    // 域 1 复用：其登记已被提升为实体身份，原串申请直接命中并取得同一 store。
    const reused = first.acquireTraceStore({ root: rootA, factory });
    assert.equal(reused.ok, true);
    assert.equal(reused.created, false);
    assert.equal(reused.store, acquiredA.store);
    assert.equal(calls(), 2);

    await first.stop('disabled');
    await second.stop('disabled');
    await third.stop('disabled');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('身份不可证：根位置是文件、或最近可核实祖先是文件时，不开新写者', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'coord-unverified-'));
  const plainFile = join(tmp, 'plain-file');
  writeFileSync(plainFile, 'not-a-directory');
  const { factory, calls } = countingFactory();
  const domain = createDomain({
    registry: processRegistry(),
    hostRoot: {},
    serviceKey: {},
    hasApprovalService: false,
  });
  try {
    const gen = domain.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
    gen.commit();
    const atFile = domain.acquireTraceStore({ root: plainFile, factory });
    assert.equal(atFile.ok, false, '根位置是文件：实际目录身份不可证');
    assert.equal(atFile.reason, 'storage-root-unverified');
    assert.equal(atFile.store.conflict, true);
    assert.equal(calls(), 0, '身份不可证时不调用 factory');

    const belowFile = domain.acquireTraceStore({ root: join(plainFile, 'sub'), factory });
    assert.equal(belowFile.ok, false, '最近可核实祖先是文件：同样不可证');
    assert.equal(belowFile.reason, 'storage-root-unverified');
    assert.equal(calls(), 0);

    await domain.stop('disabled');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// —— design §5.1.1 旧代闭包回收：退役且租约排空的代次回收登记 ——

test('退役代次回收：多轮 mount→attachTraceLease→commit→retire 后登记有界，挂载序号单调不减', async () => {
  const { domain, spec } = makeDomain();
  const registry = processRegistry();
  const root = `coord-gen-cycle-${Math.random().toString(36).slice(2)}`;
  const { factory } = countingFactory();
  const seqOf = (token) => Number(/gen-(\d+):/u.exec(token)[1]);
  const seqs = [];
  for (let round = 0; round < 100; round += 1) {
    const gen = domain.mount({ readConcurrency: spec, breaker: {} });
    seqs.push(seqOf(gen.token));
    assert.equal(gen.commit().ok, true);
    if (round === 0) {
      const acquired = domain.acquireTraceStore({ root, factory });
      assert.equal(acquired.ok, true);
      gen.attachTraceLease(acquired.lease); // 只有第一代持有 trace 租约（core 反例形态）
    }
    gen.retire();
  }
  const after = domain.status();
  assert.equal(after.generations, 0, '100 轮退役后无残余代次登记（残余 O(0)，不随累计挂载增长）');
  for (let i = 1; i < seqs.length; i += 1) {
    assert.ok(seqs[i] > seqs[i - 1], `挂载序号应单调不减（第 ${i} 轮 ${seqs[i]} ≤ 前轮 ${seqs[i - 1]}）`);
  }
  // retire 后状态查询与后续 mount 行为仍正确：新代挂载、交接、恢复发放如常。
  const next = domain.mount({ readConcurrency: spec, breaker: {} });
  assert.equal(next.ok, true);
  assert.equal(next.commit().ok, true);
  const status = domain.status();
  assert.equal(status.state, 'active');
  assert.equal(status.owner.token, next.token);
  assert.ok(seqOf(next.token) > seqs[seqs.length - 1], '回收后新代挂载序号仍单调递增');
  assert.equal(status.storageRoot, root, '同域存储根不因代次回收丢失');
  await domain.stop('disabled');
  assert.equal(registry.byStorageRoot.has(root), false);
});

test('退役代次的回收时机：在飞请求未落定不回收；落定后回收且「当前代」判据保留', async () => {
  const { domain, spec } = makeDomain();
  const gen1 = domain.mount({ readConcurrency: spec, breaker: {} });
  gen1.commit();
  const request = domain.registerRequest({ requestId: 'keep-gen', generation: gen1.token });
  assert.notEqual(request, null);
  gen1.retire(); // active=1：在飞请求未落定，登记保留。
  assert.equal(domain.status().generations, 1, '在飞请求未落定时不回收代次登记');
  assert.equal(domain.successorCommitted(gen1.token), false, '所有者即本代：无后继');
  request.finish(); // 请求落定 → 退役代次回收。
  assert.equal(domain.status().generations, 0, '请求落定且退役后回收登记');
  assert.equal(domain.status().owner.token, gen1.token, '「当前代」身份判据由 owner 记录保留');
  assert.equal(domain.status().owner.retired, true);
  assert.equal(domain.successorCommitted(gen1.token), false, 'owner 仍指本代：回收后仍无后继');
  await domain.stop('disabled');
});
