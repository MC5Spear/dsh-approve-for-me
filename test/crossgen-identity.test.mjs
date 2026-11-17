import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createDomain, domainOf, processRegistry } from '../lib/coordinator.mjs';

/**
 * 跨代重建身份与状态存续的验收测试（真实宿主身份形态）。
 *
 * 真机跨代验证发现四项偏差：普通重建实际走「新建协调域＋真实停止旧域」，而不是设计 §5.1.1 的
 * 「协调器存续、代次门面替换」。统一根因（宿主源码可证）：cordis 服务解析经 getTraceable→
 * createTraceable 按调用上下文新建代理，`ctx.get('approval')` 每次取回都是新对象；旧实现以
 * 取回对象作域键，每次重建键必变，域被误判为服务更换。既有跨代单测以同一对象充当各代取回值，
 * 恰好绕开该形态——本文件按真实形态构造：每次代理包装对象不同、底层服务相同——底层审批服务实例带 cordis `symbols.tracker`，每代新 fiber＋新 ctx，`ctx.get('approval')`
 * 每次取回新建代理包装同一底层实例（代理对 `Symbol.for('cordis.original')` 返回底层实例，
 * 与 cordis createTraceable 的 get 陷阱同形）；宿主根对象跨代共用（`ctx.root`）。
 */

/** cordis 注册符号（lib/index.js symbols 表同键，跨模块取同一符号）。 */
const CORDIS_ORIGINAL = Symbol.for('cordis.original');
const CORDIS_TRACKER = Symbol.for('cordis.tracker');

/**
 * 只吞「宿主包解析不到」这一种加载失败（与 test/index.test.mjs 同口径）：其余失败必须红。
 * @returns {Promise<object | undefined>} 插件模块；宿主包不可解析时 `undefined`。
 */
async function loadHost() {
  try {
    return await import('../lib/index.js');
  } catch (error) {
    const message = String(error?.message ?? error);
    const hostPackageMissing = error?.code === 'ERR_MODULE_NOT_FOUND' && message.includes('@deepseek-ai/');
    if (hostPackageMissing) return undefined;
    throw error;
  }
}

/**
 * 底层审批服务实例假件（cordis Service 基类形态：构造器为实例挂自有 `symbols.tracker`，
 * 元数据 `{associate, property:'ctx'}`）。
 * @returns {object} 服务实例。
 */
function approvalServiceInstance() {
  const service = { name: 'approval' };
  Object.defineProperty(service, CORDIS_TRACKER, {
    value: { associate: 'approval', property: 'ctx' },
  });
  return service;
}

/**
 * cordis traceable 代理假件（getTraceable→createTraceable 形态）：按调用方 ctx 新建 Proxy——
 * 每次取回都是新对象；`cordis.original` 返回底层实例，tracker.property 返回调用方 ctx，
 * 其余属性透传。插件只把它作域键用，行为面无需更细的陷阱。
 * @param {object} underlying - 底层服务实例。
 * @param {object} callerCtx - 调用方上下文。
 * @returns {object} 代理对象（每次调用新对象）。
 */
function traceableView(underlying, callerCtx) {
  return new Proxy(underlying, {
    get(target, prop, receiver) {
      if (prop === CORDIS_ORIGINAL) return target;
      if (prop === 'ctx') return callerCtx;
      return Reflect.get(target, prop, receiver);
    },
    set(target, prop, value, receiver) {
      if (prop === CORDIS_ORIGINAL || prop === 'ctx') return false;
      return Reflect.set(target, prop, value, receiver);
    },
  });
}

/**
 * 构造一代装配环境（cordis 重建形态：每代新 fiber＋新 ctx，宿主根共用）。
 * @param {object} setup - `{ hostRoot, underlying, services, llm }`。
 * @returns {object} `{ ctx, listeners, audits, provided, disposers }`。
 */
function makeGenerationEnv({ hostRoot, underlying, services = {}, llm }) {
  const listeners = [];
  const audits = [];
  const provided = {};
  const disposers = [];
  const ctx = {
    root: hostRoot,
    on: (event, handler, prepend) => {
      listeners.push({ event, handler, prepend });
      return () => {};
    },
    // 真实身份形态：approval 每次取回新建代理包装同一底层实例；其余服务按名透传。
    get: (name) => (name === 'approval' ? traceableView(underlying, ctx) : services[name]),
    reflect: {
      provide: (name, instance) => {
        provided[name] = instance;
      },
    },
    settings: new Proxy({}, {
      get() {
        throw new Error('实现不得访问 ctx.settings（设置读写走宿主行 Config + volatile 引用）');
      },
    }),
    llm,
    logger: { warn: (value) => audits.push(value) },
    fiber: {
      effect: (execute) => {
        const dispose = execute();
        const disposer = typeof dispose === 'function' ? dispose : () => dispose?.dispose?.();
        disposers.push(disposer);
        return disposer;
      },
    },
  };
  return { ctx, listeners, audits, provided, disposers };
}

/** 模拟 fiber 卸载：逆序执行 effect 清理器（与 cordis 逆序卸载同形）。 */
function unloadFiber(env) {
  for (let index = env.disposers.length - 1; index >= 0; index -= 1) {
    env.disposers[index]();
  }
}

/** 可手动放行的模型流替身（与 test/index.test.mjs 同形）。 */
function manualStreamEnv() {
  const calls = [];
  const waiting = [];
  return {
    calls,
    releaseAll(text) {
      for (const release of waiting.splice(0, waiting.length)) release(text);
    },
    stream(streamOptions) {
      calls.push(streamOptions);
      return (async function* generate() {
        const text = await new Promise((resolve) => {
          const signal = streamOptions?.signal;
          if (signal?.aborted === true) {
            resolve(undefined);
            return;
          }
          waiting.push(resolve);
          signal?.addEventListener('abort', () => resolve(undefined), { once: true });
        });
        if (text === undefined) return;
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
}

/** deny 结论文本（流替身收尾用）：deny 不触发允许依据回喂，单流结算。 */
const DENY_TEXT = JSON.stringify({ outcome: 'deny', risk_level: 'high', user_authorization: 'unknown', rationale: 'crossgen' });

/** 一次接管请求（与 test/index.test.mjs 的 makeTakeover 同形：会话事件带配对 tool/call）。 */
const makeTakeover = (sessionId, callId) => ({
  agent: {
    session: {
      id: sessionId,
      header: { cwd: process.cwd() },
      snapshotEvents: () => [
        { type: 'tool/call', data: { callId, arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}' } },
      ],
    },
    inject: () => {},
  },
  toolName: 'pwsh',
  callId,
  reason: 'escalate sandbox to danger-full-access: x',
});

/**
 * 装配跨代验收套件：真实身份形态的多代环境。模型流可切「手动放行」与「立即抛 provider 500」
 * 两态（后者走完整重试后按通道故障结算，fallback=ask 时转人工）。
 * @param {object} config - 第一代 apply 配置。
 * @returns {Promise<object | undefined>} 套件；宿主包不可解析时 `undefined`。
 */
async function crossgenSuite(config) {
  const host = await loadHost();
  if (host === undefined) return undefined;
  const hostRoot = {};
  const underlying = approvalServiceInstance();
  const manual = manualStreamEnv();
  const behavior = { throwText: undefined };
  const llm = {
    listProviders: () => [{ id: 'deepseek-official' }],
    resolveModelInfo: async () => ({}),
    stream: (streamOptions) => {
      if (behavior.throwText !== undefined) {
        const text = behavior.throwText;
        return (async function* errorStream() {
          throw new Error(text);
        })();
      }
      return manual.stream(streamOptions);
    },
  };
  const services = {
    permissionPresets: { current: () => 'auto-approve' },
    sessions: { list: () => [] },
  };
  const gens = [];
  const applyGeneration = (nextConfig) => {
    const env = makeGenerationEnv({ hostRoot, underlying, services, llm });
    host.apply(env.ctx, nextConfig);
    gens.push(env);
    return env;
  };
  applyGeneration(config);
  return {
    host,
    hostRoot,
    underlying,
    manual,
    behavior,
    gens,
    /** 当前（最新）代环境。 */
    current: () => gens[gens.length - 1],
    applyGeneration,
    /** 宿主普通更新次序：partial-dispose(active=true) → fiber 卸载 → 新代 apply。 */
    rebuild(nextConfig) {
      const current = gens[gens.length - 1];
      const partial = current.listeners.find((entry) => entry.event === 'loader/partial-dispose');
      partial.handler({ fiber: current.ctx.fiber }, undefined, true);
      unloadFiber(current);
      return applyGeneration(nextConfig);
    },
    /** 当前代应答器（approval/request 监听，取最后注册的一只）。 */
    answererOf(env = gens[gens.length - 1]) {
      const list = env.listeners.filter((entry) => entry.event === 'approval/request');
      return list[list.length - 1].handler;
    },
    /** 当前代 bridge 状态服务（reflect 替身捕获）。 */
    bridgeOf(env = gens[gens.length - 1]) {
      return env.provided['approveForMe'];
    },
  };
}

/** 限时轮询谓词（真）为通过；超时返回最后一次求值（假）。 */
async function waitFor(predicate, timeoutMs = 3000, stepMs = 20) {
  for (let elapsed = 0; elapsed < timeoutMs; elapsed += stepMs) {
    if (predicate() === true) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return predicate() === true;
}

/** 捕获 process.stderr.write（审计与诊断行都从 stderr 落笔）。 */
function captureStderr() {
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  return {
    written,
    text: () => written.join(''),
    restore: () => {
      process.stderr.write = original;
    },
  };
}

/** 设置隔离 DSH_HOME；返回恢复函数。 */
function isolatedHome(prefix) {
  const previous = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), prefix));
  process.env.DSH_HOME = home;
  return () => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  };
}

// ── 协调器层：域键按底层实例判定（Fix 前红：代理键每代必变、域被误判服务更换） ──

test('跨代身份（协调器层）：每代新代理包装同一底层实例——域按底层实例复用，代理键不再命中', async (t) => {
  const suite = await crossgenSuite({ mode: 'rules', reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 3000 } });
  if (suite === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const { hostRoot, underlying } = suite;
  // 假件保真自检：同一 ctx 两次取回也是不同代理对象（真实宿主每次取回新建 Proxy）。
  assert.notEqual(suite.current().ctx.get('approval'), suite.current().ctx.get('approval'));
  const first = domainOf(hostRoot, underlying);
  assert.notEqual(first, undefined, '第一代 apply 后协调域按底层实例登记');
  suite.rebuild({ mode: 'rules', reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 3000 } });
  const second = domainOf(hostRoot, underlying);
  assert.equal(second, first, '重建后同域识别不脱靶：底层实例相同即同一协调域');
  assert.equal(second.status().state, 'active', '新代交接后域现役');
  assert.equal(second.status().generations, 1, '旧代退役且租约排空后回收，在册仅新代');
  // 注册表按底层实例登记：以代理对象查询不命中（读路径不创建）。
  const proxyProbe = traceableView(underlying, suite.current().ctx);
  assert.equal(domainOf(hostRoot, proxyProbe), undefined, '代理对象不是域键');
  assert.equal(processRegistry().byApprovalService.has(underlying), true, '反向索引键为底层实例');
  assert.equal(processRegistry().byApprovalService.has(proxyProbe), false, '代理对象不进反向索引');
});

test('域级卡片状态与人工通道（协调器层）：各代次同一实例，真实停止经租约清理撤卡释放', async () => {
  const registry = processRegistry();
  const domain = createDomain({ registry, hostRoot: {}, serviceKey: {}, hasApprovalService: false });
  const spec = { readConcurrency: () => ({ max: 1 }), breaker: {} };
  const gen1 = domain.mount(spec);
  gen1.commit();
  assert.equal(typeof gen1.pending?.set, 'function', '代次句柄携带域级审批卡状态表');
  assert.equal(typeof gen1.humanChannel?.wait, 'function', '代次句柄携带域级人工应答通道');
  gen1.retire();
  const gen2 = domain.mount(spec);
  gen2.commit();
  assert.equal(gen2.pending, gen1.pending, '重建各代次取得同一状态表实例（域持有实体）');
  assert.equal(gen2.humanChannel, gen1.humanChannel, '重建各代次取得同一人工通道实例');
  // 真实停止撤卡：等待人工的登记随请求租约清理释放，卡片清空，迟到应答不命中。
  const lease = domain.registerRequest({ requestId: 'r-card', generation: gen2.token });
  gen2.pending.set('s-card', { callId: 'c-card', state: 'waiting-human', approvalId: 'a-card' });
  gen2.humanChannel.wait('s-card', 'a-card');
  lease.addCleanup(() => {
    gen2.pending.clear('s-card', 'c-card');
    gen2.humanChannel.release('s-card', 'a-card');
  });
  const stopping = domain.stop('disabled');
  assert.deepEqual(gen2.pending.list('s-card'), [], '真实停止撤卡：状态表清空');
  assert.equal(gen2.humanChannel.answer('s-card', 'a-card', 'rejected'), false, '通道登记已释放，迟到应答不命中');
  lease.finish();
  await stopping;
});

// ── 验收反例：真机四项偏差的机械复现，先红后绿 ──

test('冷却跨代保留（验收反例）：冷却打开态普通重建后 open 不丢、openedAt 毫秒不变，剩余期内拒绝照旧', async (t) => {
  const suite = await crossgenSuite({
    mode: 'rules',
    reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 3000 },
    concurrency: { max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 8000 },
    breaker: { consecutiveDenials: 2, cooldownMs: 600000 },
  });
  if (suite === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const restoreHome = isolatedHome('afm-crossgen-breaker-');
  const stderr = captureStderr();
  try {
    const holdNext = () => new Promise(() => {});
    const answerer = suite.answererOf();
    const run1 = answerer(makeTakeover('s-breaker', 'c1'), holdNext);
    assert.equal(await waitFor(() => suite.manual.calls.length >= 1), true, '第一次审查已进入模型');
    suite.manual.releaseAll(DENY_TEXT);
    assert.equal(await run1, 'rejected');
    const run2 = answerer(makeTakeover('s-breaker', 'c2'), holdNext);
    assert.equal(await waitFor(() => suite.manual.calls.length >= 2), true, '第二次审查已进入模型');
    suite.manual.releaseAll(DENY_TEXT);
    assert.equal(await run2, 'rejected');
    const bridge1 = suite.bridgeOf();
    const before = bridge1.breakerState();
    assert.equal(before.open, true, '两次否认达阈，冷却已打开');
    assert.ok(before.remainingMs > 590000, '冷却远未到期');
    // 普通重建（宿主普通更新次序），只发布新 cooldownMs。
    suite.rebuild({
      mode: 'rules',
      reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 3000 },
      concurrency: { max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 8000 },
      breaker: { consecutiveDenials: 2, cooldownMs: 600001 },
    });
    const bridge2 = suite.bridgeOf();
    const after = bridge2.breakerState();
    assert.equal(after.open, true, '新代冷却仍打开（不得隐式清零）');
    assert.equal(after.openedAt, before.openedAt, '冷却起点毫秒不变（本次期限按打开时捕获保留）');
    assert.ok(after.remainingMs > 590000, '剩余时间按原期限连续计算');
    // 剩余期内新请求按 breaker-open 拒绝、零模型调用；到期／解除后新阈值生效。
    const callsBefore = suite.manual.calls.length;
    assert.equal(await suite.answererOf()(makeTakeover('s-breaker', 'c3'), holdNext), 'rejected');
    assert.equal(suite.manual.calls.length, callsBefore, '冷却期内不发起审查');
    assert.match(stderr.text(), /breaker-open/u, '拒绝按冷却口径留痕');
    const cleared = bridge2.clearBreaker();
    assert.equal(cleared.ok, true, '手动解除成功');
    const afterClear = bridge2.breakerState();
    assert.equal(afterClear.open, false, '解除后冷却关闭');
    assert.equal(afterClear.cooldownMs, 600001, '解除后冷却时长为新发布值');
  } finally {
    stderr.restore();
    restoreHome();
  }
});

test('跨代存储（验收反例）：在飞混合重建零存储所有者冲突，结算恰一条且新代可读回', async (t) => {
  const config = (cooldown) => ({
    mode: 'rules',
    reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 3000 },
    concurrency: { max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 15000 },
    breaker: { cooldownMs: cooldown },
  });
  const suite = await crossgenSuite(config(600000));
  if (suite === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const restoreHome = isolatedHome('afm-crossgen-storage-');
  const stderr = captureStderr();
  try {
    const holdNext = () => new Promise(() => {});
    // A 在飞（真实模型审查挂起中）——请求入口即取得存储租约。
    const outcomeA = suite.answererOf()(makeTakeover('s-storage', 'c-a'), holdNext);
    assert.equal(await waitFor(() => suite.manual.calls.length >= 1), true, 'A 已进入模型审查');
    // 第一次重建期间经新代到达 C（在飞／空转混合形态的构造面）。
    suite.rebuild(config(600001));
    const outcomeC = suite.answererOf()(makeTakeover('s-storage', 'c-c'), holdNext);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // 第二、三次重建为空转形态（无新到达）。
    suite.rebuild(config(600002));
    suite.rebuild(config(600003));
    suite.manual.releaseAll(DENY_TEXT);
    assert.equal(await outcomeA, 'rejected', 'A 携审查结论结算');
    // C 在新代队列中按既有 FIFO 放行（全局窗随 A 释放）。
    assert.equal(await waitFor(() => suite.manual.calls.length >= 2), true, 'C 已进入模型审查');
    suite.manual.releaseAll(DENY_TEXT);
    assert.equal(await outcomeC, 'rejected');
    assert.equal(
      stderr.text().includes('storage-owner-conflict'),
      false,
      '同域重建全程不得出现存储所有者冲突',
    );
    // 结算恰一条且新代读回：合并行按 approvalId 分组，本会话恰两条审批（A 与 C）。
    const bridge = suite.bridgeOf();
    assert.equal(
      await waitFor(() => bridge.traceRecords('s-storage').records.length >= 2),
      true,
      '新代 RPC 读回两代写的记录',
    );
    const records = bridge.traceRecords('s-storage').records;
    assert.equal(records.length, 2, 'A 与 C 各恰一组记录');
    for (const record of records) {
      assert.equal(record.source, 'llm', '结算来源为模型审查（非中止、非插件停止）');
      assert.equal(record.outcome, 'rejected');
    }
    // 落盘可读：会话 JSONL 含两条结算行。
    const reviewFile = join(process.env.DSH_HOME, 'approve-for-me', 'reviews', 's-storage.jsonl');
    assert.equal(
      await waitFor(() => {
        try {
          return readFileSync(reviewFile, 'utf8').split('\n').filter((line) => line.includes('"kind":"settle"')).length >= 2;
        } catch {
          return false;
        }
      }, 5000),
      true,
      '两条结算行写入磁盘',
    );
  } finally {
    stderr.restore();
    restoreHome();
  }
});

test('在飞与排队跨代存续（验收反例）：重建后 A 携原审查结论完成、B 按序放行且排队计时连续', async (t) => {
  const config = {
    mode: 'rules',
    reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 3000 },
    concurrency: { max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 15000 },
  };
  const suite = await crossgenSuite(config);
  if (suite === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const restoreHome = isolatedHome('afm-crossgen-inflight-');
  const stderr = captureStderr();
  try {
    const holdNext = () => new Promise(() => {});
    const answerer1 = suite.answererOf();
    const outcomeA = answerer1(makeTakeover('s-inflight', 'c-a'), holdNext);
    assert.equal(await waitFor(() => suite.manual.calls.length >= 1), true, 'A 在飞（占全局窗）');
    const outcomeB = answerer1(makeTakeover('s-inflight', 'c-b'), holdNext);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(suite.manual.calls.length, 1, 'B 已排队（窗满，未进入审查）');
    suite.rebuild({ ...config });
    suite.manual.releaseAll(DENY_TEXT);
    assert.equal(await outcomeA, 'rejected', 'A 携原审查结论在原路径完成（未被重建中止）');
    assert.equal(await waitFor(() => suite.manual.calls.length >= 2), true, '重建后 B 按既有 FIFO 放行进入审查');
    suite.manual.releaseAll(DENY_TEXT);
    assert.equal(await outcomeB, 'rejected');
    const text = stderr.text();
    assert.equal(text.includes('plugin-stopped'), false, '不得按插件停止故障拒绝等待项');
    assert.equal(text.includes('插件停止'), false, '不得中止在飞审查');
    const bridge = suite.bridgeOf();
    assert.equal(
      await waitFor(() => bridge.traceRecords('s-inflight').records.length >= 2),
      true,
      '两请求记录可读回',
    );
    const records = bridge.traceRecords('s-inflight').records;
    assert.equal(records.length, 2);
    for (const record of records) {
      assert.equal(record.source, 'llm', '两请求均经模型审查结算（A 不因重建变 aborted）');
    }
    const recordB = records.find((row) => row.callId === 'c-b') ?? records[1];
    assert.ok(Number.isFinite(recordB.queueMs) && recordB.queueMs > 0, `B 的排队计时连续（实测 ${recordB.queueMs}ms）`);
  } finally {
    stderr.restore();
    restoreHome();
  }
});

test('人工应答可寻址旧请求（验收反例）：重建后新代列出并兑现旧代人工卡；真实停止撤卡并按插件停止结算', async (t) => {
  const config = {
    mode: 'rules',
    fallback: 'ask',
    human: { timeoutMs: 8000 },
    reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 3000 },
    concurrency: { max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 8000 },
  };
  const suite = await crossgenSuite(config);
  if (suite === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const restoreHome = isolatedHome('afm-crossgen-human-');
  const stderr = captureStderr();
  try {
    suite.behavior.throwText = 'provider 500 crossgen';
    const holdNext = () => new Promise(() => {});
    const outcomeA = suite.answererOf()(makeTakeover('s-human', 'c-a'), holdNext);
    const bridge1 = suite.bridgeOf();
    let cardA;
    assert.equal(
      await waitFor(() => {
        cardA = bridge1.pendingState('s-human').entries.find((item) => item.state === 'waiting-human');
        return cardA !== undefined;
      }),
      true,
      '审查故障转人工后旧代开出人工卡',
    );
    assert.ok(typeof cardA.approvalId === 'string' && cardA.approvalId.length > 0, '人工卡可按 approvalId 寻址');
    // 普通重建后用新代 RPC 寻址旧代登记。
    suite.rebuild({ ...config });
    const bridge2 = suite.bridgeOf();
    const listed = bridge2.pendingState('s-human').entries.filter((item) => item.state === 'waiting-human');
    assert.equal(listed.length, 1, '新代 pendingState 仍列出旧代人工卡（状态随协调域存续）');
    assert.equal(listed[0].approvalId, cardA.approvalId);
    assert.deepEqual(
      bridge2.answerPending('s-human', cardA.approvalId, 'allowed-once'),
      { status: 'answered' },
      '新代 answerPending 兑现旧代请求',
    );
    assert.equal(await outcomeA, 'allowed-once', 'A 按人工允许结算');
    assert.equal(
      await waitFor(() => bridge2.traceRecords('s-human').records.some((row) => row.source === 'human' && row.outcome === 'allowed-once')),
      true,
      '结算记录可读回（source=human）',
    );
    // 真停止对照：未答卡片随真实停止撤除（经请求租约清理），等待请求由停止中止结算，
    // 域按真实停止收尾（等待人工期的停止形态为信号中止结算，不冒充正常等待）。
    const outcomeC = suite.answererOf()(makeTakeover('s-human', 'c-c'), holdNext);
    assert.equal(
      await waitFor(() => bridge2.pendingState('s-human').entries.some((item) => item.state === 'waiting-human')),
      true,
      '对照请求已转人工等待',
    );
    suite.applyGeneration({ ...config, enabled: false });
    assert.ok(['rejected', 'cancelled'].includes(await outcomeC), '真实停止后等待请求不再悬挂，按停止中止结算');
    assert.deepEqual(bridge2.pendingState('s-human').entries, [], '未答卡片撤除');
    assert.match(stderr.text(), /disabled by configuration/u, '停用代按真实停止收尾（启动行写明停用）');
  } finally {
    stderr.restore();
    restoreHome();
  }
});

// ── 预告诊断行（重建换域判别观测）：到达匹配锁存／到达未匹配各一记 ──

test('预告到达诊断：匹配事件锁存一记、未匹配事件一记（一次性，stderr 可判读）', async (t) => {
  const suite = await crossgenSuite({ mode: 'rules', reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 3000 } });
  if (suite === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const restoreHome = isolatedHome('afm-crossgen-diag-');
  const stderr = captureStderr();
  try {
    const env = suite.current();
    const partial = env.listeners.find((entry) => entry.event === 'loader/partial-dispose');
    // 到达且 fiber 匹配（本代条目的普通更新预告）：锁存一记。
    partial.handler({ fiber: env.ctx.fiber }, undefined, true);
    assert.match(stderr.text(), /announce-observer kind=announce-locked active=true fiberMatch=true/u);
    // 到达但 fiber 不匹配（其他插件条目的事件同样经共享钩表到达）：未匹配一记。
    partial.handler({ fiber: {} }, undefined, true);
    assert.match(stderr.text(), /announce-observer kind=arrival-unmatched active=true fiberMatch=false/u);
    // 一次性：重复事件不再追加。
    partial.handler({ fiber: env.ctx.fiber }, undefined, true);
    partial.handler({ fiber: {} }, undefined, true);
    assert.equal((stderr.text().match(/announce-observer/gu) ?? []).length, 2, '两形态各至多一记');
    // active=false 的移除路径事件不记。
    partial.handler({ fiber: env.ctx.fiber }, undefined, false);
    assert.equal((stderr.text().match(/announce-observer/gu) ?? []).length, 2);
  } finally {
    stderr.restore();
    restoreHome();
  }
});
