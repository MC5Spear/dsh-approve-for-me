import assert from 'node:assert/strict';
import test from 'node:test';
import { AUDIT_VERSION } from '../lib/audit.js';
import { rmTree } from './helpers/rm-tree.mjs';
import { agentT } from '../lib/agent-texts.js';
import { errorCopyFailures } from './helpers/error-copy-facts.mjs';
import { acquireDomain, domainOf } from '../lib/coordinator.mjs';

/**
 * 宿主接线冒烟测试。
 *
 * `lib/index.js` 导入 `@deepseek-ai/*`，只有宿主解析环境能加载它；离线跑 `node --test test/`
 * 时导入失败，本文件整体跳过。需要实跑时：
 *   node --import ./tools/_host-hooks.mjs --test test/index.test.mjs
 *
 * **只吞「宿主包解析不到」这一种失败**：语法错误、模块内部抛错、被依赖的相对文件缺失都必须让本文件红着，
 * 否则会变成「跳过＝通过」的假绿（`npm run check` 另行接住 `lib/**` 的语法）。
 * @returns {Promise<object | undefined>} 模块；宿主包不可解析时为 `undefined`。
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
 * 轮询等待 stderr 捕获出现目标文本（design §3.5：审计出口两阶段——同步入队、异步批量
 * 脱敏落笔；请求 promise 落定不代表审计行已写出）。
 * @param {string[]} written - stderr 捕获缓冲。
 * @param {(text: string) => boolean} predicate - 命中谓词。
 * @returns {Promise<boolean>} 限时内命中为真。
 */
async function waitForAudit(written, predicate) {
  for (let i = 0; i < 150; i += 1) {
    if (predicate(written.join(''))) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate(written.join(''));
}

/**
 * 构造 cordis 上下文替身。
 * @param {object} [entry] - 组合配置入口值。
 * @param {object} [services] - `ctx.get` 返回的可选服务表（如 sessions / permissionPresets）。
 * @returns {object} 上下文与记录。
 */
function makeCtx(entry = {}, services = {}) {
  const listeners = [];
  const audits = [];
  // ctx.reflect.provide 仿 cordis Service 基类的服务注册接口（TypertRemoteService 构造只调 `ctx.reflect.provide(name, self, check)`）：
  // 捕获服务实例，真接线用例即可直接调 bridge 方法（如 H7 人工通道的 answerPending 兑现）。
  const provided = {};
  const ctx = {
    effect: (fn) => {
      fn();
      return () => {};
    },
    on: (event, handler, prepend) => {
      listeners.push({ event, handler, prepend });
      return () => {};
    },
    get: (name) => services[name],
    reflect: {
      provide: (name, instance) => {
        provided[name] = instance;
      },
    },
    // 实现不触碰设置服务（行 id 即命名空间，读写全在 profile patch 通道）。
    // 陷阱 Proxy：任何属性访问即失败——「实现还在调用 ctx.settings」会让测试变红而不是静默通过。
    settings: new Proxy({}, {
      get() {
        throw new Error('实现不得访问 ctx.settings（设置读写走宿主行 Config + volatile 引用）');
      },
    }),
    llm: {
      listProviders: () => [{ id: 'deepseek-official' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }] } }),
      stream: () => {
        throw new Error('本测试不应发起模型调用');
      },
    },
    logger: { warn: (value) => audits.push(value) },
  };
  return { ctx, listeners, audits, entry, provided };
}

/**
 * 构造子代理覆盖用的假会话服务：根（auto-approve）+ 委派子（never）。
 * @param {object} [options] - appendThrows 时子的 append 抛错。
 * @returns {object} services 表与假会话。
 */
function subagentServices(options = {}) {
  const appendCalls = [];
  const child = {
    id: 'child-1',
    header: { parentSession: 'root-1', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
    snapshotEvents: () => [{ type: 'approval/policy', data: { policy: 'never', source: 'delegation' } }],
    append: options.appendThrows === true
      ? () => { throw new Error('append denied'); }
      : (type, data) => { appendCalls.push({ type, data }); },
  };
  const services = {
    sessions: { list: () => [{ id: 'root-1', header: {}, snapshotEvents: () => [{ type: 'permission/preset', data: { preset: 'auto-approve' } }] }, child] },
    permissionPresets: { current: (session) => (session.id === 'root-1' ? 'auto-approve' : undefined) },
  };
  return { services, child, appendCalls };
}

test('apply 注册 prepend 应答者并写一行启动审计', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  // inject 声明：设置服务不在依赖内；漏一个都是加载期直接失败（见 CONTRIBUTING 改动纪律）。
  assert.deepEqual(host.inject, ['approval', 'llm', 'sessions']);
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const env = makeCtx({ mode: 'rules' });
    assert.doesNotThrow(() => host.apply(env.ctx, { mode: 'rules' }));
    const listener = env.listeners.find((entry) => entry.event === 'approval/request');
    assert.ok(listener, '未注册 approval/request 应答者');
    assert.equal(listener.prepend, true);
    const startup = written.join('');
    assert.match(startup, /answerer registered/);
    // 启动行版本号与审计版本常量同源（design §8.1；期望值从 lib/audit.js 导入，不盯字面量——
    // 实现若回退为硬编码，改常量即红）。
    assert.match(startup, new RegExp(`v=${AUDIT_VERSION} phase=screen`));
  } finally {
    process.stderr.write = original;
  }
});

test('laterCheck 初始在场键集（§3.2.2 laterCheck 注入面）：trusted 按 seq、待处理按 seq@inputIndex、缺席不加键', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const { initialProvidedKeysOf } = host;
  // trusted 行按 seq 注入；非整数 seq 的行跳过（防御形态不产生任何键）。
  assert.deepEqual(
    initialProvidedKeysOf([{ seq: 1 }, { seq: 2 }, { seq: 'x' }, { seq: null }, {}], []),
    new Set(['1', '2']),
    'trusted 行键＝String(seq)，非整数 seq 跳过',
  );
  // 待处理分节行按 (seq,inputIndex) 注入——与 provisionFailures 逐输入键同语法。
  assert.deepEqual(
    initialProvidedKeysOf([], [{ seq: 2, inputIndex: 0 }, { seq: 2, inputIndex: 21 }, { seq: 3, inputIndex: 5 }]),
    new Set(['2@0', '2@21', '3@5']),
    '待处理行键＝seq@inputIndex',
  );
  // inputIndex 缺席（防御形态）不加任何键：该条目按未提供处理，不退回 seq 级整事件豁免；
  // 同 seq 的其他行不受影响。
  assert.deepEqual(
    initialProvidedKeysOf([], [{ seq: 2 }, { seq: 2, inputIndex: 'x' }, { seq: 2, inputIndex: 4 }]),
    new Set(['2@4']),
    'inputIndex 缺席＝不加键（无 seq 级回退），合法行照常注入',
  );
  // 空输入与非数组形态（装配面缺席）＝空集，不抛错。
  assert.deepEqual(initialProvidedKeysOf(undefined, undefined), new Set(), '两表缺席＝空集');
  assert.deepEqual(initialProvidedKeysOf(null, 'not-rows'), new Set(), '非数组形态按空表处理');
});

test('volatile 热改：apply 挂 loader/volatile-update 监听，mode 热改为 off 后请求期直接放行', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const services = {
    permissionPresets: { current: () => 'auto-approve' },
    sessions: { list: () => [] },
  };
  const config = { mode: 'rules' };
  const env = makeCtx(config, services);
  let streamed = 0;
  env.ctx.llm.stream = () => {
    streamed += 1;
    throw new Error('mode=off 请求期必须先于一切模型调用返回');
  };
  host.apply(env.ctx, config);
  const volatileListener = env.listeners.find((entry) => entry.event === 'loader/volatile-update');
  assert.ok(volatileListener, '未挂 loader/volatile-update 监听（volatile 热改的缓存失效通道）');
  assert.equal(typeof volatileListener.handler, 'function');

  // 热改：原地改配置对象（current() 每次现算，普通值即可模拟引用更新后的取值）。
  config.mode = 'off';
  const answerer = env.listeners.find((entry) => entry.event === 'approval/request').handler;
  let nextCalls = 0;
  const request = {
    agent: { session: { id: 's-hot-off', snapshotEvents: () => [] } },
    toolName: 'pwsh',
    callId: 'c1',
    reason: 'test',
  };
  const outcome = await answerer(request, async () => {
    nextCalls += 1;
    return 'ask';
  });
  assert.equal(outcome, 'ask', 'mode=off 时应原样交给下一个应答者');
  assert.equal(nextCalls, 1);
  assert.equal(streamed, 0, 'off 请求期不得触发模型调用');
});

test('mode=off 冷启动仍注册应答器；enabled=false 才装载期不注册（design §2.1）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const env = makeCtx({ mode: 'off' });
    host.apply(env.ctx, { mode: 'off' });
    assert.equal(
      env.listeners.some((entry) => entry.event === 'approval/request'),
      true,
      'mode 是 volatile：off 冷启动也注册应答器，跳过在请求期判定——只在装载期判断会让热切 off 再切回的实例拿不回应答器',
    );
    const startup = written.join('');
    assert.match(startup, /answerer registered/, '启动行注册态说明与实际注册态一致');
    assert.match(startup, /mode=off /, '行内 mode 字段表达档位');

    // enabled=false（非 volatile）维持装载期不注册（等同未安装）。
    const writtenDisabled = [];
    process.stderr.write = (chunk) => {
      writtenDisabled.push(String(chunk));
      return true;
    };
    const envDisabled = makeCtx({ enabled: false, mode: 'rules' });
    host.apply(envDisabled.ctx, { enabled: false, mode: 'rules' });
    assert.equal(envDisabled.listeners.some((entry) => entry.event === 'approval/request'), false);
    assert.match(writtenDisabled.join(''), /disabled by configuration/);
  } finally {
    process.stderr.write = original;
  }
});

// ── 子代理覆盖的接线断言（requirements §2.2／design §2.2）──────────────────

test('接线：rules 模式挂 session/created 监听且装载补扫翻可覆盖子会话', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  // rules：监听 + 补扫。补扫在 apply 内同步执行——活表里的 child-1 应被翻成 ask。
  const wiring = subagentServices();
  const envOn = makeCtx({ mode: 'rules' }, wiring.services);
  host.apply(envOn.ctx, { mode: 'rules' });
  const created = envOn.listeners.find((entry) => entry.event === 'session/created');
  assert.ok(created, 'rules 模式未注册 session/created 监听');
  assert.equal(wiring.appendCalls.length, 1, '装载补扫没有翻活表里的可覆盖委派子会话');
  assert.equal(wiring.appendCalls[0].type, 'approval/policy');
  assert.deepEqual(wiring.appendCalls[0].data, { policy: 'ask' });

  // 监听器对后续创建的委派子会话同样生效（通过监听入口直调）。
  const second = subagentServices();
  assert.doesNotThrow(() => created.handler(second.child));
  assert.equal(second.appendCalls.length, 1, 'session/created 监听没有翻新委派子会话');
});

test('接线：off 冷启动同样挂监听——off 期不翻策略，热切回 rules 后新建委派会话恢复追加', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const wiringOff = subagentServices();
    const config = { mode: 'off' };
    const envOff = makeCtx(config, wiringOff.services);
    host.apply(envOff.ctx, config);
    const created = envOff.listeners.find((entry) => entry.event === 'session/created');
    assert.ok(created, 'off 冷启动也注册 session/created 监听（design §2.2：注册一次、事件时点判 mode）');
    assert.equal(wiringOff.appendCalls.length, 0, 'off 期间装载补扫不翻任何子会话');
    // off 期间创建的委派子会话：监听入口直调不翻（保持宿主钉死的 never）。
    const offPeriodChild = subagentServices();
    assert.doesNotThrow(() => created.handler(offPeriodChild.child));
    assert.equal(offPeriodChild.appendCalls.length, 0, 'off 期间创建的委派子会话不翻');
    assert.ok(
      await waitForAudit(written, (text) => text.includes('mode=off 期间不翻')),
      'off 期跳过要留可见审计行',
    );
    // 热切回 rules（volatile 引用更新）：新建委派子会话恢复追加。
    config.mode = 'rules';
    const afterRules = subagentServices();
    assert.doesNotThrow(() => created.handler(afterRules.child));
    assert.equal(afterRules.appendCalls.length, 1, '热切回 rules 后 session/created 恢复翻新委派子会话');
    // 热切换不是装载边界：不重跑补扫，off 期间创建的子会话不被补翻。
    assert.equal(offPeriodChild.appendCalls.length, 0, 'mode 热切换不重跑装载补扫（off 期子会话保持 never）');
  } finally {
    process.stderr.write = original;
  }
});

test('接线：分叉会话按主会话对待——补扫与 session/created 都不翻策略', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const appendCalls = [];
  const fork = {
    id: 'fork-1',
    // 宿主 session/fork 的内存新建形态：只带 parentSession 与 isSeeded，无 delegationDepth。
    header: { parentSession: 'root-1', isSeeded: true },
    snapshotEvents: () => [{ type: 'approval/policy', data: { policy: 'never', source: 'delegation' } }],
    append: (type, data) => { appendCalls.push({ type, data }); },
  };
  const services = {
    sessions: {
      list: () => [
        { id: 'root-1', header: {}, snapshotEvents: () => [{ type: 'permission/preset', data: { preset: 'auto-approve' } }] },
        fork,
      ],
    },
    permissionPresets: { current: (session) => (session.id === 'root-1' ? 'auto-approve' : undefined) },
  };
  const env = makeCtx({ mode: 'rules' }, services);
  host.apply(env.ctx, { mode: 'rules' });
  // 装载补扫：根会话在表且预设命中，但分叉不是委派子会话，不得翻策略。
  assert.equal(appendCalls.length, 0, '分叉会话被补扫翻策略（误当委派子会话）');
  const created = env.listeners.find((entry) => entry.event === 'session/created');
  assert.doesNotThrow(() => created.handler(fork));
  assert.equal(appendCalls.length, 0, 'session/created 对分叉会话不得追加审批策略');
});

test('接线：监听器回退吞掉 append 异常，不外抛（双保险的外层）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const wiring = subagentServices({ appendThrows: true });
  const env = makeCtx({ mode: 'rules' }, wiring.services);
  assert.doesNotThrow(() => host.apply(env.ctx, { mode: 'rules' }));
  const created = env.listeners.find((entry) => entry.event === 'session/created');
  const throwing = subagentServices({ appendThrows: true });
  assert.doesNotThrow(() => created.handler(throwing.child), '监听器外抛会回滚宿主的会话挂载');
});

test('接线：rules 模式挂 session/event 跟随传播监听（需求增补 H4／design §12.2）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const wiring = subagentServices();
  const env = makeCtx({ mode: 'rules' }, wiring.services);
  host.apply(env.ctx, { mode: 'rules' });
  const eventListener = env.listeners.find((entry) => entry.event === 'session/event');
  assert.ok(eventListener, 'rules 模式未注册 session/event 监听（跟随传播通道）');
  assert.equal(typeof eventListener.handler, 'function');
  // 畸形输入直调不外抛（宿主按监听器逐个承接，插件侧自接＋装配层承接双保险）：
  // 无跟随条目时是合法的空转；破损会话对象走外层 catch 写审计。
  const broken = new Proxy({}, { get(_target, key) { if (key === 'id') throw new Error('boom'); return undefined; } });
  assert.doesNotThrow(() => eventListener.handler(broken, { type: 'permission/preset', data: { preset: 'plan-mode' } }));
  // 本服务目录不含 names（旧宿主形态）：覆盖照常、身份不写——事件轮次照旧不外抛。
  const root = wiring.services.sessions.list().find((session) => session.id === 'root-1');
  assert.doesNotThrow(() => eventListener.handler(root, { type: 'permission/preset', data: { preset: 'plan-mode' } }));
  // 静态扫描：接线确实把事件路由进 coverage.onSessionEvent（变异：删掉该监听注册即红）。
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(source, /ctx\.on\?\.\('session\/event', \(session, event\) =>/u, 'session/event 监听注册应在位');
  assert.match(source, /coverage\.onSessionEvent\(session, event\)/u, '事件应路由进跟随传播监听体');
});

test('RPC 存储门面委托齐备（design §8.3）：writeFailed 委托在场——缺它时未持久化横幅在生产永不出现', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  // 门面按 deps.traceStore 注入 bridge；bridge 以 store.writeFailed?.(sessionId) 读取。
  // 该委托无任何运行时测试（bridge 侧用自带方法的替身），用源码断言钉住（变异：删该行即红）。
  const pattern = /writeFailed:\s*\(sessionId\)\s*=>\s*traceStoreOf\(\)\.writeFailed\(sessionId\)/u;
  // 防恒不匹配：对合成串证明正则本身能命中。
  assert.ok(pattern.test('    writeFailed: (sessionId) => traceStoreOf().writeFailed(sessionId),'), '正则应能命中门面委托行');
  assert.ok(pattern.test(source), '生产门面必须委托 writeFailed（会话级未持久化横幅的唯一数据来源）');
});

test('internal/config 写通道钩子（design §6.1「配置与写通道」）：本 fiber 写入校验并拒冲突、他 fiber 透传', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  // 宿主 configEditor.edit() 在 resolveConfig 与落盘前按发起 fiber 派发 internal/config 瀑布
  // （监听器 this＝发起 fiber；Fiber 无 [Context.filter]，全部 fiber 的保存都路过本监听器）。
  // 用替身按同一形态调用：this＝ctx.fiber → 校验本包写入；this＝他 fiber → 直接透传。
  const env = makeCtx({ mode: 'rules' });
  host.apply(env.ctx, { mode: 'rules' });
  const hook = env.listeners.find((entry) => entry.event === 'internal/config');
  assert.ok(typeof hook?.handler === 'function', 'internal/config 监听器应在场（写通道防线）');
  const next = (value) => ({ passed: true, value });
  // 本 fiber：合法写入透传（next 收到原值）。
  env.ctx.fiber = { id: 'own' };
  assert.deepEqual(
    hook.handler.call(env.ctx.fiber, { reviewer: { maxToolSteps: 24 }, evidence: { maxToolCalls: 0 } }, (v) => next(v)),
    { passed: true, value: { reviewer: { maxToolSteps: 24 }, evidence: { maxToolCalls: 0 } } },
    '合法写入经 next 继续（钩子不改写值）',
  );
  // 本 fiber：重复父模型映射条件 → 抛错中止本次保存（宿主按此保持旧文件，错误随设置 RPC 回喂）。
  const conflict = {
    reviewer: {
      parentModelRules: [
        { parent: { provider: null, model: 'g-1' }, choice: { model: 'p/m', effort: '' } },
        { parent: { provider: null, model: 'g-1' }, choice: { model: 'q/m', effort: '' } },
      ],
    },
  };
  assert.throws(() => hook.handler.call(env.ctx.fiber, conflict, next), /重复匹配条件/u, '冲突即拒（写入不落盘）');
  // 本 fiber：在场预算键非法值同样拒绝（volatile 写路径不经过 schema 校验，写通道同口径）。
  assert.throws(
    () => hook.handler.call(env.ctx.fiber, { evidence: { maxToolCalls: -1 } }, next),
    /evidence\.maxToolCalls 必须是非负安全整数/u,
  );
  // 他 fiber：同值写入直接透传（不把别的包的保存误拒）。
  const otherFiber = { id: 'other' };
  assert.deepEqual(
    hook.handler.call(otherFiber, conflict, (v) => next(v)),
    { passed: true, value: conflict },
    '非本 fiber 的写入直接透传',
  );
});

test('静态扫描：lib/subagents.js 不触碰 ctx（依赖全部注入）', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../lib/subagents.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\bctx\./, 'subagents.js 出现 ctx 直接访问：覆盖判定依赖必须经 deps 注入');
  assert.doesNotMatch(source, /\bpermissionPresets\.set\b/, '禁止整预设写入（会改写委派沙箱）');
  assert.match(source, /append\('approval\/policy', \{ policy: 'ask' \}\)/, '唯一写路径必须是追加 ask 事件');
});

test('normalizeConfig 补齐缺省分节，设置服务缺失时下游仍能读到完整配置', async (t) => {
  let config;
  try {
    config = await import('../lib/config.js');
  } catch {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const merged = config.normalizeConfig({ fallback: 'ask' });
  assert.equal(merged.fallback, 'ask');
  assert.equal(merged.reviewer.timeoutMs, 120000);
  // §3.6：工具轮次缺省与已批准生效缺省同一常量源（APPROVED_REVIEWER_DEFAULTS.maxToolSteps＝6；
  // 旧基准 4 与候选 24 只是对照组，不写入用户 YAML、不作为生效缺省）。
  assert.equal(merged.reviewer.maxToolSteps, 6);
  assert.equal(merged.human.timeoutMs, 300000);
  assert.equal(merged.audit.maxLineBytes, 4096);
  assert.equal(merged.context.maxEntries, 40);

  const nested = config.normalizeConfig({ reviewer: { model: 'zai/glm-5.3' } });
  assert.equal(nested.reviewer.model, 'zai/glm-5.3');
  assert.equal(nested.reviewer.maxTokens, 0, '默认 0 = 不把 maxTokens 放进审查请求（design §3.6）');
  assert.equal(config.normalizeConfig({ reviewer: { maxTokens: 0 } }).reviewer.maxTokens, 0, '显式 0 必须原样保留');
  assert.equal(config.normalizeConfig({ reviewer: { maxTokens: 4096 } }).reviewer.maxTokens, 4096, '显式值必须原样保留');
});

test('normalizeConfig 深度解包 volatile 引用（要求 schemastery ≥3.18.4）', async (t) => {
  let config;
  let cosmokit;
  try {
    config = await import('../lib/config.js');
    cosmokit = await import('@deepseek-ai/cosmokit');
  } catch {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  // 真引用：schema 解析产物里 defaults 的 volatile 字段是 Volatile 引用（schemastery resolve 包 createVolatile）。
  const raw = config.Config({});
  const ref = raw.reviewer?.timeoutMs;
  assert.equal(cosmokit.isVolatile(ref), true, 'Config({}) 的 volatile 字段应是引用（若此处失败＝锚到的 schemastery <3.18.4，查 tools/_host-resolve.mjs）');
  const merged = config.normalizeConfig(raw);
  assert.equal(merged.reviewer.timeoutMs, 120000, '引用应被解包为当前值');
  assert.equal(cosmokit.isVolatile(merged.reviewer.timeoutMs), false, '解包结果不得再是引用');

  // 手造引用（跨层）：宿主原地更新语义＝引用对象不变、取值变化——normalizeConfig 每次现算即读到新值。
  // 引用必须经 cosmokit.createVolatile 造（isVolatile 按共享符号键判定，裸 get() 对象不算引用）。
  const fakeRef = cosmokit.createVolatile('off');
  const first = config.normalizeConfig({ mode: fakeRef });
  assert.equal(first.mode, 'off', '顶层 volatile 引用应解包');
  const nestedRef = cosmokit.createVolatile(120000);
  assert.equal(config.normalizeConfig({ reviewer: { timeoutMs: nestedRef } }).reviewer.timeoutMs, 120000, '嵌套分节内的引用应解包');
});

// ── index 层逃逸注入文本的两语言行为断言（design §4.4）──────────────────────

/**
 * 构造一次「应答者逃逸异常」请求：`request.agent.session.id` 的 getter 抛错。
 * gate.js 在 `try` 之外读取该字段（`const sessionId = request?.agent?.session?.id`），
 * 异常因此绕过 gate 的 try 承接层（gate.js 头注不变量 I2「永不抛出」的承接范围）、直达 index.js 应答者最外层 catch——即逃逸通知路径
 * （通道故障模板＋`gate.escape.reason` 原因段，design §4.4）。
 * （不能改 `crypto.randomUUID` 造逃逸：注入消息工厂 `createUserMessage` 内部也用它。）
 * @param {object[]} injected - 收集注入消息的数组。
 * @returns {object} 审批请求。
 */
function escapeRequest(injected) {
  const session = {};
  Object.defineProperty(session, 'id', { get() { throw new Error('session id boom'); } });
  return {
    agent: { session, inject: (message) => injected.push(message) },
    toolName: 'pwsh',
    callId: 'call_escape',
    reason: 'escalate sandbox to danger-full-access: x',
  };
}

/**
 * 走真实 `apply` 注册应答者，再触发一次逃逸异常，返回注入文本。
 * @param {{agent: string}} language - `language` 配置节。
 * @returns {Promise<{outcome: string, texts: string[]}>} 结算值与注入文本。
 */
async function runEscape(language) {
  const host = await loadHost();
  const injected = [];
  const env = makeCtx({ mode: 'rules', language });
  host.apply(env.ctx, { mode: 'rules', language });
  const answerer = env.listeners.find((entry) => entry.event === 'approval/request').handler;
  let nextCalls = 0;
  const outcome = await answerer(escapeRequest(injected), async () => {
    nextCalls += 1;
    return 'ask';
  });
  return { outcome, texts: injected.map((message) => message.content[0].text), nextCalls };
}

test('逃逸通知走通道故障模板并按 language.agent 切换：zh 中文整句、en 英文整句（两语言行为差异；design §4.4）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  // 接线比较真实模板首行；模板的故障、单次升权与拒绝事实由独立判据及反例保护。
  const zh = await runEscape({ agent: 'zh' });
  assert.equal(zh.outcome, 'rejected');
  assert.equal(zh.nextCalls, 0, '逃逸发生在 next() 之前');
  assert.equal(zh.texts.length, 1);
  assert.deepEqual(errorCopyFailures('channel', 'zh', agentT('zh', 'gate.error.body').split('\n')[0]), []);
  assert.equal(zh.texts[0].split('\n')[0], agentT('zh', 'gate.error.body').split('\n')[0]);
  assert.match(zh.texts[0], /原因：应答者逃逸异常：Error: session id boom/u);
  // 同一逃逸异常下注入对应英文模板，不转抄普通首句。
  const en = await runEscape({ agent: 'en' });
  assert.equal(en.outcome, 'rejected');
  assert.equal(en.texts.length, 1);
  assert.deepEqual(errorCopyFailures('channel', 'en', agentT('en', 'gate.error.body').split('\n')[0]), []);
  assert.equal(en.texts[0].split('\n')[0], agentT('en', 'gate.error.body').split('\n')[0]);
  assert.match(en.texts[0], /Reason: an exception escaped the answerer: Error: session id boom/u);
  assert.doesNotMatch(en.texts[0], /自动审批通道故障/u, 'en 档不得残留 zh 档短语');
  // 变红判据：若逃逸注入退回硬编码 zh，en 档首行等值断言与
  // doesNotMatch 双红；若 language.agent 不再驱动注入语言（两档同文），两首行断言其一必红；
  // 若逃逸通知退回专用拒绝正文（缺通道故障要素），两首行断言双红。
});

test('退役静态扫描：源码零补丁框架/旧档位键/旧宿主 API 残留（design §10.2 判据）', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');

  /**
   * 对一份源码跑禁词扫描（注释也算：残留即违规）。
   * @param {string} source - 源码文本。
   * @returns {string[]} 命中的禁词。
   */
  const bannedIn = (source) => [
    'patch-marker',
    'patchStatus',
    'ui.trace.mode',
    'trace.mode.',
    'settingsScope',
    'settings.plugin.item',
    'installSection',
  ].filter((token) => source.includes(token));

  // 反例先行（能失败的证明）：同样的扫描函数对含禁词的串必须命中。
  assert.ok(bannedIn('const x = settingsScope.bind({});').length > 0, '扫描函数对禁词必须命中（防恒真）');

  const targets = [
    ...readdirSync(join(root, 'lib')).map((file) => join(root, 'lib', file)),
    join(root, 'client.js'),
    join(root, 'typert.host.js'),
    ...readdirSync(join(root, 'tools')).filter((file) => file.endsWith('.mjs')).map((file) => join(root, 'tools', file)),
  ];
  const offenders = [];
  for (const file of targets) {
    const hits = bannedIn(readFileSync(file, 'utf8'));
    if (hits.length > 0) offenders.push(`${file}: ${hits.join(', ')}`);
  }
  assert.deepEqual(offenders, [], `退役残留必须为零（design §10.2）：\n${offenders.join('\n')}`);
});

// ── 装配层接线：逃逸出口脱敏＋热改现设（requirements §5.2／design §8.1）──────

test('跳过透传接线：mode=off 下 next() 异常原样上抛，逃逸出口不改拒、不注入（生产 apply 层）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  // 覆盖对象、冻结 Error、字符串与 null：apply 层拆封后生产始终上抛原始值。
  for (const raw of [new Error('typert gateway: Remote event was cancelled'), Object.freeze(new Error('frozen boom')), 'plain string reject', null]) {
    const injected = [];
    const env = makeCtx({ mode: 'off', language: { agent: 'zh' } });
    host.apply(env.ctx, { mode: 'off', language: { agent: 'zh' } });
    const answerer = env.listeners.find((entry) => entry.event === 'approval/request').handler;
    // mode=off → 预设未命中 → 下传；next 抛出任意值经 gate 封套后，apply 层逃逸出口拆封
    // 还原原值上抛（宿主瀑布收到原始异常/拒绝理由，而非本插件的 rejected/注入）。
    await assert.rejects(
      answerer(
        { agent: { session: { id: 's1' }, inject: (message) => injected.push(message) }, toolName: 'pwsh', callId: 'c', reason: 'escalate sandbox to danger-full-access: x' },
        async () => { throw raw; },
      ),
      (error) => error === raw,
      String(raw),
    );
    assert.equal(injected.length, 0, '透传异常不得注入');
  }
});

test('逃逸分支注入文本过脱敏：error 里的秘密被遮蔽后才注入', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const injected = [];
  const env = makeCtx({
    mode: 'rules',
    language: { agent: 'zh' },
    context: { redactPatterns: ['sk-[A-Za-z0-9]+'] },
  });
  host.apply(env.ctx, {
    mode: 'rules',
    language: { agent: 'zh' },
    context: { redactPatterns: ['sk-[A-Za-z0-9]+'] },
  });
  const answerer = env.listeners.find((entry) => entry.event === 'approval/request').handler;
  const session = {};
  Object.defineProperty(session, 'id', { get() { throw new Error('session id boom sk-abc123secret'); } });
  const outcome = await answerer(
    { agent: { session, inject: (message) => injected.push(message) }, toolName: 'pwsh', callId: 'c', reason: 'escalate sandbox to danger-full-access: x' },
    async () => 'ask',
  );
  assert.equal(outcome, 'rejected');
  assert.equal(injected.length, 1);
  const text = injected[0].content[0].text;
  assert.match(text, /\[redacted\]/u);
  assert.doesNotMatch(text, /sk-abc123secret/u, '逃逸注入不得裸带秘密');
});

test('装配接线：rt.review 按请求构造工具上下文快照并随任务传入（静态扫描），审计读取器并入脱敏清单', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  // 负向源码扫描：rt.review 内不得出现四个 setter 调用。先对合成串证明正则本身能命中（防恒不匹配），
  // 再对真实源码断言零命中；正反两个方向都成立，「未命中」才是有效结论。
  const setterCall = /tools\.set(Root|Lang|ToolTimeoutMs|RedactPatterns)\??\(/u;
  assert.ok(setterCall.test('await tools.setRoot(dir);'), '扫描正则须能命中 setter 调用形态（防恒不匹配）');
  assert.ok(!setterCall.test(source), 'rt.review 不得经共享 setter 现设（并发下会改写在飞任务，design §6.1）');
  // 上下文在进入调度器之前按本请求快照构造（rootDir/lang/超时/清单四字段齐）。
  const at = (token) => source.indexOf(token);
  assert.ok(at('const toolContext = {') >= 0, '请求绑定的工具上下文必须构造');
  assert.ok(at('const toolContext = {') < at('scheduler.run('), '快照须在进入调度器之前完成');
  assert.ok(/rootDir:\s*located\?\.cwd/u.test(source) && /lang:\s*agentLang/u.test(source), '上下文含基准目录与文案语言');
  assert.ok(/toolTimeoutMs:\s*cfg\.reviewer\.toolTimeoutMs/u.test(source) && /redactPatterns:\s*\[\.\.\.cfg\.context\.redactPatterns\]/u.test(source), '上下文含单工具超时与脱敏清单（清单持值拷贝，防原地改数组穿透）');
  // 历史预脱敏与 trace 详情脱敏两处清单读取同样持值拷贝（design §3.4 清单随快照冻结）：
  // 正则先对合成串证明能命中（防恒不匹配），再对真实源码断言在位——持引用形态（`listed`
  // 直用）不得出现。
  const histCopy = /historyPatterns = Array\.isArray\(listed\) \? \[\.\.\.listed\] : \[\.\.\.DEFAULT_REDACT_PATTERNS\]/u;
  assert.ok(histCopy.test('historyPatterns = Array.isArray(listed) ? [...listed] : [...DEFAULT_REDACT_PATTERNS]'), '扫描正则须能命中历史清单快照拷贝形态（防恒不匹配）');
  assert.ok(histCopy.test(source), '历史预脱敏清单随请求快照持值拷贝（宿主原地改数组不穿透在飞请求）');
  const traceCopy = /redactField\(text, Array\.isArray\(listed\) \? \[\.\.\.listed\] : \[\.\.\.DEFAULT_REDACT_PATTERNS\]/u;
  assert.ok(traceCopy.test('redactField(text, Array.isArray(listed) ? [...listed] : [...DEFAULT_REDACT_PATTERNS]'), '扫描正则须能命中 trace 脱敏清单拷贝形态（防恒不匹配）');
  assert.ok(traceCopy.test(source), 'trace 详情脱敏清单持值拷贝（宿主原地改数组不穿透在飞写入）');
  // 门面把上下文经 run 第 4 参显式传入，并以 opts.tools 交给审查循环。
  assert.ok(source.includes('tools.run(toolName, toolArgs, signal, toolContext)'), '工具执行必须携带请求上下文');
  assert.ok(source.includes('tools: taskTools'), '审查循环必须使用请求绑定门面');
  // 本地取证读取会话必须随请求上下文注入（design §3.4）：toolContext 缺 localEvidence 字段时
  // 四工具会静默落到 fs 直测面——生产装配不允许。正则先证能命中（防恒不匹配）再断在位。
  const localEv = /localEvidence,/u;
  assert.ok(localEv.test('toolContext = { localEvidence, }'), '扫描正则须能命中 localEvidence 字段形态（防恒不匹配）');
  assert.ok(/const toolContext = \{[\s\S]*?localEvidence,[\s\S]*?\};/u.test(source), '请求工具上下文必须携带本地取证读取会话（localEvidence，绑定执行面）');
  // 审计读取器并入 context.redactPatterns——全部 reason 出口在 createAudit 层统一覆盖。
  assert.ok(/redactPatterns:\s*current\(\)\?\.context\?\.redactPatterns/u.test(source), '审计读取器必须并入 context.redactPatterns');
  // 装配期超时计数接线（design §5.3）：rt 契约提供 countTimeout，直连真 scheduler.record('error')。
  assert.ok(/countTimeout:\s*\(\)\s*=>\s*scheduler\.record\('error'\)/u.test(source), '装配期超时须与真实超时同一路径计数');
  // 启动审计行缺省显示与 schema 默认同源（REVIEWER_TIMEOUT_DEFAULT_MS 单一来源）。
  assert.ok(/reviewTimeout=\$\{cfg\?\.reviewer\?\.timeoutMs \?\? REVIEWER_TIMEOUT_DEFAULT_MS\}/u.test(source), '启动行缺省时限取导出常量，不硬编码');
});

test('静态扫描：reviewMs 计时锚点在审查开始回调之后、固定范围封存之前记录并注入审查器（design §8.5）', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  const at = (token) => source.indexOf(token);
  // 防恒不匹配：四个代码点先证在位（indexOf >= 0），再做次序断言——任一缺失或错序都变红。
  assert.ok(at('onReviewStart?.(queueMs);') >= 0, '审查开始回调调用点必须在场');
  assert.ok(at('const reviewStartedAt = Date.now();') >= 0, '锚点记录语句必须在场');
  assert.ok(at("await sealOf('')") >= 0, '固定范围封存调用必须在场');
  assert.ok(at('reviewStartedAt,') >= 0, '锚点经审查器 opts 注入必须在场');
  assert.ok(at('onReviewStart?.(queueMs);') < at('const reviewStartedAt = Date.now();'), '锚点在审查开始回调之后记录');
  assert.ok(at('const reviewStartedAt = Date.now();') < at("await sealOf('')"), '锚点在固定范围封存之前——封存与历史门面装配段计入 reviewMs');
  assert.ok(at("await sealOf('')") < at('reviewStartedAt,'), '锚点随 reviewOnce opts 注入审查器');
});

// ── 冷却计数接线（真 seam；requirements §4.4／design §5.3）─────────────────
// apply 注册真应答者 → 真 gate → 真 reviewer（llm.stream 替身）→ 真 scheduler → record。
// 本文件真接线用例共用这套装配：流替身可切「延迟后抛 provider 500」（有机故障，重试一次后 error）
// 或「挂起到 signal 中止」（中止型，模拟宿主流对 abort 的传播）。

/**
 * 装配一套完整接线的插件环境（真 gate/reviewer/scheduler，仅 llm 与服务为替身）。
 * `DSH_HOME` 指到临时目录：审查记录 JSONL 不落真 home。
 * @param {{behavior?: {delay?: number, hang?: boolean, errorText?: string}, resolveDelayMs?: number, config?: object}} [options] - 覆盖项。
 * @returns {Promise<object | undefined>} 环境句柄；宿主包不可解析时 `undefined`。
 */
async function wiredEnv(options = {}) {
  const host = await loadHost();
  if (host === undefined) return undefined;
  const config = {
    mode: 'rules',
    language: { agent: 'zh' },
    reviewer: { model: 'deepseek-official/deepseek-flash' },
    ...options.config,
  };
  const env = makeCtx(config, {
    permissionPresets: { current: () => 'auto-approve' },
    sessions: { list: () => [] },
    // 附加宿主服务（如挂起形态的 sessionQuery）：按名透传给 ctx.get。
    ...(options.services ?? {}),
  });
  env.injected = [];
  // 模型目录延迟测试缝（真接线反例）：resolveModelInfo 延迟把等待注入装配阶段，
  // 人工 request 起算的预算从请求进入就开始消耗。
  if (options.resolveDelayMs !== undefined) {
    const originalResolve = env.ctx.llm.resolveModelInfo.bind(env.ctx.llm);
    env.ctx.llm.resolveModelInfo = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, options.resolveDelayMs));
      return originalResolve(...args);
    };
  }
  const state = { streamCalls: 0, manualReleases: [], behavior: { delay: 0, ...options.behavior } };
  env.ctx.llm.stream = (streamOptions) => (async function* generate() {
    state.streamCalls += 1;
    if (state.behavior.hangManual === true) {
      // 占位双点收尾反例形态：流挂起且**忽略取消**（不监听 signal）——「旧任务不响应中止」，
      // 仅当测试手动释放（manualReleases 依序对应每次开流）才继续；释放后产出不可解析正文
      // （解析失败不重试，design §5.2），任务体随即收尾触发 workExited。
      let release;
      const gate = new Promise((resolveGate) => { release = resolveGate; });
      state.manualReleases.push(release);
      await gate;
      yield 'not-json{';
      return;
    }
    if (state.behavior.hang === true) {
      await new Promise((resolve, reject) => {
        const signal = streamOptions?.signal;
        if (signal?.aborted === true) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return;
    }
    if (Number.isFinite(state.behavior.delay) && state.behavior.delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, state.behavior.delay));
    }
    throw new Error(state.behavior.errorText ?? 'provider 500');
  })();
  host.apply(env.ctx, config);
  const answerer = env.listeners.find((entry) => entry.event === 'approval/request').handler;
  const makeRequest = (callId, signal) => ({
    agent: {
      // 会话事件里带与 callId 配对的 tool/call：screen 的 unknownSubject 分支需要回查到命令，
      // 否则按 unknownSubject 拒绝（degraded=command），到不了审查接线。
      session: {
        id: 's-true-wiring',
        // 会话头 cwd 用真实绝对路径（design §3.1 合法目录判定：非绝对路径按缺失折叠）。
        header: { cwd: process.cwd() },
        snapshotEvents: () => [
          { type: 'tool/call', data: { callId, arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}' } },
        ],
      },
      inject: (message) => env.injected.push(message),
    },
    toolName: 'pwsh',
    callId,
    reason: 'escalate sandbox to danger-full-access: x',
    ...(signal === undefined ? {} : { signal }),
  });
  return { host, env, state, answerer, makeRequest, config };
}

test('真接线：宿主 inject 抛错经生产 rt.inject 上抛，投递失败经追加 notice 行留痕（design §4.4 记录次序）', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-inject-fail-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const wired = await wiredEnv();
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // 审查 error（provider 500）→ decide 行 rejected；注入通道故障模板发往宿主 inject——
    // 宿主 inject 抛错必须上抛留痕，不得被生产包装吞掉（否则投递失败标记不可达）。
    // 记录次序（design §4.4）：decide 行不回写投递结果（保持判定侧原值），投递成败由
    // 结算后追加的 notice 审计行携带。
    const request = wired.makeRequest('c-inject-fail');
    let hostInjectCalls = 0;
    request.agent.inject = () => {
      hostInjectCalls += 1;
      throw new Error('host inject boom');
    };
    const outcome = await wired.answerer(request, () => new Promise(() => {}));
    assert.equal(outcome, 'rejected');
    assert.equal(hostInjectCalls, 1, '注入文本确实发往宿主 inject（用例前提）');
    const decide = written.find((line) => line.includes('phase=decide'));
    assert.ok(decide, '必须有 decide 行');
    assert.match(decide, /inject=yes/u, 'decide 行记录注入已发生');
    assert.doesNotMatch(decide, /inject-fail/u, 'decide 行不回写投递结果（判定与投递分离记录）');
    // notice 行经审计出口队列异步落盘，用轮询等待（与 decide 行的同步可见性不同）。
    assert.equal(
      await waitForAudit(written, (text) => text.includes('phase=notice') && /inject=no/u.test(text)),
      true,
      '投递发生即追加 notice 行且投递未送达',
    );
    assert.equal(
      await waitForAudit(written, (text) => text.includes('phase=notice') && /inject-fail/u.test(text)),
      true,
      '宿主 inject 异常经 notice 行留痕为投递失败标记',
    );
  } finally {
    process.stderr.write = original;
    process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('真接线：逃逸 × 宿主 inject 抛错 → rejected＋结算在场，error 行留 inject-fail（三调用点同口径）', async (t) => {
  const { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-escape-inject-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const wired = await wiredEnv();
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // 逃逸触发：session getter 抛错（gate 的 try 之前的语句，直达 index 应答者 catch）；
    // 同场宿主 inject 再抛——第二异常不得逃出 catch（否则无结算、无审计、不返回 rejected）。
    let hostInjectCalls = 0;
    const request = {
      get agent() {
        return {
          get session() { throw new Error('session id boom'); },
          inject: () => {
            hostInjectCalls += 1;
            throw new Error('host inject boom');
          },
        };
      },
      toolName: 'pwsh',
      callId: 'c-escape-inject',
      reason: 'escalate sandbox to danger-full-access: x',
    };
    const outcome = await wired.answerer(request, () => new Promise(() => {}));
    assert.equal(outcome, 'rejected', '逃逸注入抛错时仍须 fail-closed 返回 rejected');
    assert.equal(hostInjectCalls, 1, '逃逸通知确实发往宿主 inject（用例前提）');
    const errorLine = written.find((line) => line.includes('phase=error'))
      ?? (await waitForAudit(written, (text) => text.includes('phase=error'))
        ? written.find((line) => line.includes('phase=error'))
        : undefined);
    assert.ok(errorLine, '逃逸路径必须有 error 审计行');
    assert.match(errorLine, /应答者逃逸异常/u);
    assert.match(errorLine, /inject-fail/u, '逃逸注入的失败留痕 degraded=inject-fail');
    // 结算记录在场（design §8.4）：会话取不到按缺省会话 '-' 归档。结算落盘走异步写队列：
    // 有界轮询等结算行到场（等足一条即走，负载下最多再等 5s），替代对并发负载敏感的固定
    // 延时（全套并发下偶发不足）；目录遍历不作文件名假设。
    const reviewsDir = join(home, 'approve-for-me', 'reviews');
    const readSettles = () => {
      if (!existsSync(reviewsDir)) return []; // 首次落盘前目录尚不存在：视作空、继续轮询。
      return readdirSync(reviewsDir).flatMap((file) =>
        readFileSync(join(reviewsDir, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)))
        .filter((row) => row.kind === 'settle');
    };
    const deadline = Date.now() + 5000;
    let settles = readSettles();
    while (settles.length < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      settles = readSettles();
    }
    assert.equal(settles.length, 1, '逃逸×宿主 inject 抛错仍恰落一条结算记录');
    assert.equal(settles[0].sessionId, '-');
    assert.equal(settles[0].outcome, 'rejected');
    assert.match(settles[0].reason ?? '', /应答者逃逸异常/u);
  } finally {
    process.stderr.write = original;
    process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('真接线：有机 error ×3 打开冷却，第 4 个请求零流调用并注入通道故障＋breaker-open', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-breaker-open-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const wired = await wiredEnv();
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // next＝人工通道替身：挂起不答（用户没碰卡片），让审查结论先结算。
    const next = () => new Promise(() => {});
    for (let index = 1; index <= 3; index += 1) {
      const outcome = await wired.answerer(wired.makeRequest(`c${index}`), next);
      assert.equal(outcome, 'rejected');
    }
    assert.equal(wired.state.streamCalls, 6, '每个请求整建重试两次流（REVIEW_MAX_ATTEMPTS=2）');
    const outcome = await wired.answerer(wired.makeRequest('c4'), next);
    assert.equal(outcome, 'rejected');
    assert.equal(wired.state.streamCalls, 6, '冷却打开后零 LLM 调用');
    const injectedText = wired.env.injected[3].content[0].text;
    assert.match(injectedText, /通道故障/u);
    // 冷却处置按事实要素断言（不冻结整句）：环节码原值随行＋冷却状态＋等待/报告两个处置动作＋
    // 立即重试不发起审查的语义各自在场；等义改写不红。
    assert.match(injectedText, /breaker-open/u, '环节码 breaker-open 随行');
    assert.match(injectedText, /冷却/u, '冷却状态要素在场');
    assert.match(injectedText, /等待冷却结束/u, '处置动作：等待冷却结束');
    assert.match(injectedText, /报告用户/u, '处置动作：报告用户');
    assert.match(injectedText, /立即重试不会发起审查/u, '立即重试不发起审查的语义在场');
    assert.match(written.join(''), /审查未执行：breaker-open/u, '审计行环节码随行');
    assert.match(written.join(''), /等待冷却结束/u, '审计行处置要素同样在场');
    assert.match(written.join(''), /立即重试不会发起审查/u, '审计行立即重试语义在场');
    const attemptLines = written.join('').match(/phase=review [^\n]*reason="attempt 2\/2: provider 500"/g) ?? [];
    assert.equal(attemptLines.length, 3, '三次有机失败各留一条 attempt 2/2 的 review 审计');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

test('真接线（en）：冷却拒绝说明随 language.agent 渲染——settle 与审计不再硬编码中文（需求 §5.6）', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-breaker-en-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const wired = await wiredEnv({ config: { language: { agent: 'en' } } });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const next = () => new Promise(() => {});
    for (let index = 1; index <= 3; index += 1) {
      assert.equal(await wired.answerer(wired.makeRequest(`e${index}`), next), 'rejected');
    }
    assert.equal(await wired.answerer(wired.makeRequest('e4'), next), 'rejected', '第 4 个请求被冷却拦截');
    assert.equal(wired.state.streamCalls, 6, '冷却打开后零 LLM 调用');
    const injectedText = wired.env.injected[3].content[0].text;
    assert.match(injectedText, /Automatic approval channel failure/u, '通道故障模板按 en 渲染');
    // 冷却处置按事实要素断言（不冻结整句）：环节码原值随行＋冷却状态＋等待/报告处置动作＋立即重试语义。
    assert.match(injectedText, /breaker-open/u, '环节码 breaker-open 原值随行');
    assert.match(injectedText, /cooldown/iu, '冷却状态要素在场');
    assert.match(injectedText, /wait until the cooldown ends/u, '处置动作：等待冷却结束');
    assert.match(injectedText, /report to the user/u, '处置动作：报告用户');
    assert.match(injectedText, /an immediate retry will not start a review/u, '立即重试不发起审查的语义在场');
    const all = written.join('');
    assert.match(all, /review not run: breaker-open/u, '审计与记录侧同样按 en 渲染');
    assert.ok(!all.includes('审查未执行'), 'en 档不再出现硬编码中文前缀');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

test('真接线：分叉会话人工通道在场——fallback=ask 审查失败后转人工（接管卡自持通道）', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-fork-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    // 两种分叉形态各一套装配：内存新建（delegationDepth 缺席，主用例）与持久化回读（depth 0）。
    for (const forkHeader of [
      { cwd: process.cwd(), parentSession: 's-root', isSeeded: true },
      { cwd: process.cwd(), parentSession: 's-root', isSeeded: true, delegationDepth: 0 },
    ]) {
      const wired = await wiredEnv({
        config: {
          fallback: 'ask',
          human: { timeoutMs: 60000, timeoutFrom: 'handoff' },
        },
      });
      if (wired === undefined) {
        t.skip('宿主包不可解析（离线环境）');
        return;
      }
      const bridge = wired.env.provided['approveForMe'];
      assert.ok(bridge, 'bridge 状态服务应注册成功（reflect 替身捕获）');
      const base = wired.makeRequest('cf1');
      const request = {
        ...base,
        agent: { ...base.agent, session: { ...base.agent.session, header: forkHeader } },
      };
      // 审计断言逐形态独立成立：先清掉上一形态（装配行）的累积写出。
      written.length = 0;
      // H7 通道改型（design §12.5）：接管预设的人工通道在插件内自持（humanChannel＋answerPending RPC），
      // 宿主 next 不再被调。若退回仅按 parentSession 判委派，分叉会被误判无头、连通道登记都不发生——
      // 本断言须红。
      let nextCalls = 0;
      const outcomePromise = wired.answerer(request, () => {
        nextCalls += 1;
        return new Promise(() => {});
      });
      // 轮询 pendingState 直到交人工形态的待决条目出现（审查期可能先见 reviewing 态）；
      // 拿 approvalId 寻址应答。
      let entry;
      for (let i = 0; i < 300 && entry === undefined; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const pending = bridge.pendingState('s-true-wiring');
        entry = pending.entries.find((item) => item.state === 'waiting-human');
      }
      assert.ok(entry !== undefined, `分叉会话转人工后 pendingState 应有 waiting-human 待决条目：${JSON.stringify(forkHeader)}`);
      assert.ok(typeof entry.approvalId === 'string' && entry.approvalId.length > 0, '待决条目可按 approvalId 寻址（design §12.5）');
      // 「用户点了拒绝」：经接管卡同一通道（bridge.answerPending）兑现——位置传参＝
      // typert 网关 direct invoke 的真实调用形态（见 bridge.test 网关契约钉）。
      assert.deepEqual(bridge.answerPending('s-true-wiring', entry.approvalId, 'rejected'), { status: 'answered' });
      assert.equal(await outcomePromise, 'rejected');
      assert.equal(nextCalls, 0, '接管预设的人工通道在插件内自持，宿主 next 不被调用（gate.js 头注不变量 I1）');
      await waitForAudit(written, (text) => text.includes('phase=handoff'));
      assert.match(written.join(''), /phase=handoff/u, '交人工须留 handoff 审计行');
      assert.ok(
        await waitForAudit(written, (text) => /phase=decide[^\n]*source=human[^\n]*decision=rejected/u.test(text)),
        '人工拒绝按 source=human 结算',
      );
      // 迟到应答不改判（design §4.2）：结算后再答同一条目按 no-pending 返回。
      assert.deepEqual(bridge.answerPending('s-true-wiring', entry.approvalId, 'allowed-once'), { status: 'no-pending' });
    }
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

test('真接线 I1（gate.js 头注不变量：next() 至多一次）：resolver 模型目录延迟 100ms × 人工预算 20ms（request 起算、关卡）→ 按人工超时拒绝', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-i1-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const wired = await wiredEnv({
      resolveDelayMs: 100,
      config: {
        fallback: 'ask',
        human: { timeoutMs: 20, timeoutFrom: 'request' },
        ui: { humanCardDuringReview: false, inject: 'all', injectMaxBytes: 2048 },
      },
    });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    let nextCalls = 0;
    const next = () => {
      nextCalls += 1;
      return new Promise(() => {});
    };
    const outcome = await wired.answerer(wired.makeRequest('c-i1'), next);
    assert.equal(outcome, 'rejected');
    assert.equal(nextCalls, 0, '关卡模式＋预算耗尽：不调人工 next');
    const injectedText = wired.env.injected.at(-1).content[0].text;
    assert.match(injectedText, /超时环节：人工未在时限内响应 20 ms/u, '注入超时文案环节为人工');
    assert.ok(wired.state.streamCalls >= 1, '审查照常执行（预算耗尽不吞审查）');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

test('真接线：封存挂起（hostSessionFacts 上级观察）× 短审查时限 → 到点结算三要素齐备，不依赖外部取消', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-seal-hang-'));
  process.env.DSH_HOME = home;
  const lines = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => { lines.push(String(chunk)); original(chunk); return true; };
  try {
    // 上级观察永不返回，仅在封存段信号（reviewSignal）中止时拒绝——挂起只能被审查截止
    // 切开；请求不带 signal（不依赖外部取消）。活会话表带根会话（id 与 parentSession 对上）：
    // 委派链根可达 → 根预设命中翻为 ask、审查接管（缺根会话则按根不可达跳过审查，
    // 走不到封存段；跳过行的 reason 按子会话现行策略如实陈述）。
    const parent = {
      id: 's-parent',
      header: { id: 's-parent', createdAt: 1, isSeeded: false, cwd: process.cwd() },
      snapshotEvents: () => [{ type: 'permission/preset', data: { preset: 'auto-approve' } }],
    };
    const wired = await wiredEnv({
      services: {
        sessions: { list: () => [parent] },
        sessionQuery: {
          observeSession: (id, opts = {}) => new Promise((_, reject) => {
            const signal = opts?.signal;
            const reason = signal?.reason instanceof Error ? signal.reason : new Error('observe aborted');
            if (signal?.aborted === true) { reject(reason); return; }
            signal?.addEventListener('abort', () => reject(reason), { once: true });
          }),
        },
      },
      config: { reviewer: { model: 'syn/model', timeoutMs: 120 } },
    });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // 委派会话头（parentSession＋delegationDepth≥1）触发封存段上级预取——观察挂起。会话带
    // append：策略翻转路径向子会话落事件时可用（本用例走根预设派生接管，不依赖翻转落盘）。
    const base = wired.makeRequest('c-seal-hang');
    const delegated = {
      ...base,
      agent: {
        ...base.agent,
        session: {
          ...base.agent.session,
          header: { ...base.agent.session.header, parentSession: 's-parent', delegationDepth: 1 },
          append: () => {},
        },
      },
    };
    const outcome = await wired.answerer(delegated, () => new Promise(() => {}));
    // 三要素：① 超时通知注入；② 审查记录照写（迟到观测）；③ 到点结算由审查截止自身完成
    //（请求未带取消信号，rejected 不是被取消改判）。
    assert.equal(outcome, 'rejected', '要素③：到点按拒绝结算（deadline 自身完成）');
    const decideLine = lines.find((row) => row.includes('phase=decide'));
    assert.ok(decideLine !== undefined, 'decide 行在场');
    assert.match(decideLine, /decision=rejected/u);
    assert.match(decideLine, /source=timeout/u);
    assert.equal(wired.env.injected.length, 1, '要素①：恰一条超时通知');
    assert.match(wired.env.injected[0].content[0].text, /超时/u, '超时通知文案');
    await new Promise((resolve) => setTimeout(resolve, 120)); // 迟到审查记录落行
    const reviewLine = lines.find((row) => row.includes('phase=review'));
    assert.ok(reviewLine !== undefined, '要素②：审查记录照写（封存被截止切开后按迟到观测收尾）');
    assert.match(reviewLine, /late=yes/u);
    assert.equal(wired.state.streamCalls, 0, '封存未完成即被截止——零模型流');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    const { rmSync } = await import('node:fs');
    rmSync(home, { recursive: true, force: true });
  }
});

test('真接线：请求取消引发的中止 ×3 带 superseded 不计数，第 4 个请求照常完整审查', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-cancel-superseded-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const wired = await wiredEnv({ behavior: { hang: true } });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // next＝人工通道替身：挂起不答（用户没碰卡片）；取消来自 request.signal。
    const next = () => new Promise(() => {});
    const waitForStream = async (predicate, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return false;
    };
    for (let index = 1; index <= 3; index += 1) {
      const controller = new AbortController();
      const pending = wired.answerer(wired.makeRequest(`cx${index}`, controller.signal), next);
      // 证据采集是异步隔离批次（design §3.5.1），装配耗时不再可忽略——跟随流启动再取消，
      // 保证取消落在「审查流已开始」之后（本用例的意图：中止型 error 的 superseded 分类）。
      assert.equal(await waitForStream(() => wired.state.streamCalls >= index), true, '取消前审查流已开始');
      controller.abort(new Error('tool cancelled'));
      const outcome = await pending;
      assert.equal(outcome, 'cancelled');
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(wired.state.streamCalls, 3, '每次取消前审查流已开始且被中止');
    assert.match(written.join(''), /degraded=[^\n]*superseded/u, '中止型 error 的 review 行必须可见跳过原因');
    // 取消不计数：第 4 个请求仍完整审查（若被计数，3 连发已开冷却 → 零流调用）。
    wired.state.behavior = { delay: 0 };
    const outcome = await wired.answerer(wired.makeRequest('cx4'), next);
    assert.equal(outcome, 'rejected');
    assert.equal(wired.state.streamCalls, 5, '第 4 个请求照常发起审查（首次＋重试）');
    assert.doesNotMatch(written.join(''), /breaker-open/u, '健康通道不得被人工响应速度误开冷却');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

test('真接线：同 (sessionId, callId) 双投递各自执行完整审查，完成后再次到达不复用结果（design §5.1）', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-double-delivery-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    // 延迟失败让第二个应答者在第一个仍在执行时到达（在飞并发窗口）。
    const wired = await wiredEnv({ behavior: { delay: 40 } });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // next＝人工通道替身：挂起不答（用户没碰卡片），让审查结论先结算。
    const next = () => new Promise(() => {});
    // 1) 同一调用标识双投递：各自执行完整审查（每执行含重试共 2 次流）。
    const outcomes = await Promise.all([
      wired.answerer(wired.makeRequest('dup-1'), next),
      wired.answerer(wired.makeRequest('dup-1'), next),
    ]);
    assert.deepEqual(outcomes, ['rejected', 'rejected']);
    assert.equal(
      wired.state.streamCalls,
      4,
      '双投递各自执行（2 执行 × 2 次流）；若结果复用回潮（在飞共享或 TTL 缓存），此处必红',
    );
    // 2) 两次执行都完成后，同一调用标识再次到达：不复用已完成结果，重走完整审查。
    const again = await wired.answerer(wired.makeRequest('dup-1'), next);
    assert.equal(again, 'rejected');
    assert.equal(wired.state.streamCalls, 6, '完成后再次到达不读缓存，第 3 次完整执行（＋2 次流）');
    // 3) 每次执行恰一条审查结论（record 口径不变）：三次 attempt 2/2 审计行。
    const attemptLines = written.join('').match(/phase=review [^\n]*reason="attempt 2\/2: provider 500"/g) ?? [];
    assert.equal(attemptLines.length, 3, '三次执行各留一条审查审计');
    assert.doesNotMatch(written.join(''), /审查未执行/u, '全程无调度失败（并发足够，队列未满、冷却未开）');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

test('装配句柄收尾分工真接线：提前结算（人工超时）后旧模型流未退出——占位保留，第二请求排队；流退出后才放行', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-lease-two-point-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
  const waitFor = async (predicate, timeoutMs, what) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await sleep(20);
    }
    return predicate();
  };
  try {
    // A 的提前结算由审查超时（3000ms）驱动；人工时限 handoff 起算（100ms）——B 在排队期间
    // 不消耗人工预算（request 起算会让 B 排队 ~120ms 即被人工超时结算，测不到占位保留）。
    // 审查预算须为装配段（封存／脱敏批次）留出余量：受限环境下 150ms 会在开流前耗尽，
    // 用例前提（超时结算时任务体在飞）不成立；3000ms 已在受限环境验证全断言通过。
    // 流挂起且忽略取消（hangManual）；排队上限 4s：若占位未按期释放，B 按排队超时结算且
    // 永不开流（streamCalls 不增）。
    const wired = await wiredEnv({
      behavior: { hangManual: true },
      config: {
        fallback: 'ask',
        human: { timeoutMs: 100, timeoutFrom: 'handoff' },
        reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 3000 },
        concurrency: { perSession: 1, max: 4, queueMax: 4, queueTimeoutMs: 4000 },
      },
    });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const next = () => new Promise(() => {});
    // 1) 请求 A：审查流挂起（不响应中止）；审查超时先结算，answerer 返回时任务体仍在飞。
    const first = wired.answerer(wired.makeRequest('lease-a'), next);
    assert.equal(await waitFor(() => wired.state.streamCalls === 1, 4000, 'A 开流'), true, '请求 A 已开流');
    assert.equal(await first, 'rejected', 'A 按审查超时结算（超时不转人工）');
    assert.equal(wired.state.streamCalls, 1, 'A 结算后旧流仍挂起（未退出、未重试）');
    // 2) 同会话请求 B：会话窗占位未释放 → 排队，不开流；人工计时 handoff 起算未武装，
    //    排队期间无其他结算源。
    let secondSettled = false;
    const second = wired.answerer(wired.makeRequest('lease-b'), next).then((value) => {
      secondSettled = true;
      return value;
    });
    await sleep(300);
    assert.equal(wired.state.streamCalls, 1, 'B 未开流：A 的占位保留到工作退出（修复前此处必红——旧接线在 gate finally 强制 finish 立即释放占位）');
    assert.equal(secondSettled, false, 'B 仍在排队等待');
    // 3) 释放 A 的旧流（忽略取消的流此刻才退出）：任务体收尾触发 workExited，双点汇合
    //    释放占位，B 被唤醒执行；B 的流释放后解析失败 error → 转人工（handoff 起算 100ms）
    //    → 人工超时结算。
    wired.state.manualReleases[0]();
    assert.equal(await waitFor(() => wired.state.streamCalls === 2, 4000, 'B 开流'), true, 'A 工作退出后 B 才开流');
    wired.state.manualReleases[1]();
    assert.equal(await second, 'rejected', 'B 完整结算（解析失败 error → 转人工 → 人工超时）');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

test('真接线：装载→停用/卸载全程不解析、不改写用户 YAML——副本逐字节不变，无备用清理（design §9.2）', async (t) => {
  const { mkdirSync, mkdtempSync, readFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-yaml-untouched-'));
  process.env.DSH_HOME = home;
  // profile fixture：patch 带设置界面写出的 permission 覆盖行（presets＋defaultPreset: auto-approve），
  // manifest 数组不含本包（＝removeBundle 落盘后、reload 卸载中形态）。
  const profileDir = join(home, 'profiles', 'web');
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['dsh-base'] } } }), 'utf8');
  const yamlText = [
    '# Your patch layer for this dsh profile.',
    '- id: permission',
    "  name: '@deepseek-ai/dsh-permission-presets'",
    '  config:',
    '    presets:',
    '      auto-approve:',
    '        sandbox: workspace-write',
    '    defaultPreset: auto-approve',
  ].join('\n') + '\n';
  writeFileSync(join(profileDir, 'cordis.patch.yml'), yamlText, 'utf8');
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  /**
   * effect 捕获型 ctx：不立即执行 disposer，登记进数组（真实 cordis 在 dispose 时逆序执行）。
   * @param {object} [services] - ctx.get 服务表。
   * @returns {object} ctx 与 disposers。
   */
  const guardCtx = (services) => {
    const disposers = [];
    const ctx = {
      effect: (fn) => { disposers.push(fn()); return () => {}; },
      on: () => () => {},
      get: (name) => services[name],
      llm: { listProviders: () => [] },
    };
    return { ctx, disposers };
  };
  try {
    // 1) mode=off 早退形态：不注册任何 effect。
    const offEnv = guardCtx({ profileContext: { dir: profileDir } });
    host.apply(offEnv.ctx, { mode: 'off' });
    assert.equal(offEnv.disposers.length, 0, 'mode=off 早退不注册 effect');
    // 2) 正常形态同样不注册 effect（不随接线改写配置）。
    const env = guardCtx({ profileContext: { dir: profileDir }, sessions: { list: () => [] }, permissionPresets: {} });
    host.apply(env.ctx, { mode: 'rules', enabled: true });
    assert.equal(env.disposers.length, 0, '正常接线不注册任何配置改写 effect');
    // 3) 执行全部 disposer＝卸载时点：用户 YAML 逐字节不变。
    for (const dispose of env.disposers) await dispose();
    for (const dispose of offEnv.disposers) await dispose();
    const after = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8');
    assert.equal(after, yamlText, '装卸全程用户 YAML 逐字节不变（不解析、不改写、不提供备用清理）');
    assert.doesNotMatch(written.join(''), /预设残留防护/u, '不得出现备用清理的审计动作');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

// ── 配置不可读的逃逸出口与同一对象再派发（真接线） ──────────────────────────

test('§4.1 配置不可读时逃逸出口自含：不外抛、恰一条结算记录、审计行照写、通知走通道故障模板（en 回退）', async (t) => {
  const { mkdtempSync, readFileSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-config-unreadable-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    const wired = await wiredEnv();
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // volatile 旁路：apply 后程序化写入 NaN（不过 schema 校验），生效配置此后每读即抛。
    wired.config.reviewer = { ...wired.config.reviewer, temperature: Number.NaN };
    const outcome = await wired.answerer(wired.makeRequest('c1'), () => new Promise(() => {}));
    assert.equal(outcome, 'rejected', '配置不可读也 fail-closed 为拒绝，不外抛');
    assert.equal(wired.state.streamCalls, 0, '配置不可读：审查未发起');
    const text = wired.env.injected[0].content[0].text;
    // 品牌前缀精确保护；其余为普通说明，按结构/要素断言（不整句冻结）：通道故障要素、按拒绝
    // 处置要素、语言回落 en（首行无中文字符）。
    const firstLine = text.split('\n')[0];
    assert.ok(firstLine.startsWith('[approve-for-me]'), '品牌前缀 [approve-for-me] 保持');
    assert.match(firstLine, /Automatic approval channel failure/u, '通道故障要素在场（en）');
    assert.match(firstLine, /treated as rejected/u, '按拒绝处置要素在场');
    assert.equal(/[\u3400-\u9fff]/u.test(firstLine), false, '配置不可读时语言回落 en（zh 配置不生效，首行无中文）');
    assert.match(text, /Reason: reviewer internal error/u);
    assert.ok(await waitForAudit(written, (joined) => /审查器内部错误/u.test(joined)), '审计行照写');
    // 恰一条结算记录（默认采集档继续落盘；preset 字段因读取失败而缺失）。
    // 记录落盘不阻塞审批结算（record 异步）：有界轮询等结算行到场，替代对并发负载
    // 敏感的固定延时（全套并发下固定 150ms 偶发不足）。
    const dir = join(home, 'approve-for-me', 'reviews');
    let rows = [];
    for (let i = 0; i < 500; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      try {
        rows = readdirSync(dir).flatMap((file) =>
          readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
        if (rows.some((row) => row.kind === 'settle')) break;
      } catch { /* 目录尚未建立或正在写入：继续轮询直到有界上限 */ }
    }
    const settles = rows.filter((row) => row.kind === 'settle');
    assert.equal(settles.length, 1, '恰一条结算记录');
    assert.equal(settles[0].outcome, 'rejected');
    assert.equal(settles[0].source, 'error');
    assert.equal(settles[0].preset, undefined, 'preset 读取失败：字段缺失');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

test('§4.1 在飞审查期间配置变不可读：审查记录仍落盘（redactText 回退默认清单，不整条丢失）', async (t) => {
  const { mkdtempSync, readFileSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-redact-mid-'));
  process.env.DSH_HOME = home;
  try {
    // 流替身延迟 150ms 后抛带密钥样式的 provider 500：审查照常产出 error 判定；延迟期间把生效配置
    // 变不可读（volatile 旁路写 NaN）——redactText 的读取必须防抛并回退**随包默认清单**（不只是
    // 记录存活：默认清单命中的秘密串在记录里必须已遮蔽），审查记录不得整条丢失。
    const secret = 'sk-AbCdEf123456';
    const wired = await wiredEnv({ behavior: { delay: 150, errorText: `provider 500 ${secret}` } });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const promise = wired.answerer(wired.makeRequest('c1'), () => new Promise(() => {}));
    // 轮询确认审查已发起（流已被调用）再突变配置——比固定延时更能根除慢机偶红。
    for (let i = 0; i < 100 && wired.state.streamCalls < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    wired.config.reviewer = { ...wired.config.reviewer, temperature: Number.NaN };
    assert.equal(await promise, 'rejected');
    // 记录落盘不阻塞审批结算（record 异步）：有界轮询等两类记录行都到场，替代对并发负载
    // 敏感的固定延时（全套并发下固定 150ms 偶发不足而误报 ENOENT）。
    const dir = join(home, 'approve-for-me', 'reviews');
    let raw = '';
    for (let i = 0; i < 500; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      try {
        raw = readdirSync(dir).map((file) => readFileSync(join(dir, file), 'utf8')).join('\n');
        if (raw.includes('"kind":"review"') && raw.includes('"kind":"settle"')) break;
      } catch { /* 目录尚未建立或正在写入：继续轮询直到有界上限 */ }
    }
    const rows = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(rows.some((row) => row.kind === 'review'), '审查记录必须照常落盘（不因配置不可读整条丢失）');
    assert.ok(rows.some((row) => row.kind === 'settle'), '结算记录照常落盘');
    assert.ok(!raw.includes(secret), '回退默认清单生效：记录里不得出现原始秘密串');
    assert.ok(raw.includes('[redacted]'), '默认清单命中的秘密串必须已遮蔽');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

test('§4.2 同一性守卫（真接线）：在飞期间第三方改写请求字段 → 收尾零恢复零改写', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-guard-unit-'));
  process.env.DSH_HOME = home;
  try {
    // 流替身延迟 150ms 后抛 provider 500：结算前有明确的在飞窗口。
    const wired = await wiredEnv({ behavior: { delay: 150 } });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const controller = new AbortController();
    const req = wired.makeRequest('c1', controller.signal);
    const promise = wired.answerer(req, () => new Promise(() => {}));
    // 轮询确认审查已发起（流已被调用）再改写请求字段——比固定延时更能根除慢机偶红。
    for (let i = 0; i < 100 && wired.state.streamCalls < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // 审查在飞时，后续到达的审批或宿主改写了请求对象的信号（design §12.5 撤回＝条目清理：
    // 插件不再保存/恢复请求快照，收尾必须对请求对象零写入——第三方的新值原样保留）。
    const sentinel = new AbortController().signal;
    req.signal = sentinel;
    assert.equal(await promise, 'rejected');
    assert.equal(req.signal, sentinel, '收尾零改写：不把第三方写入的信号覆盖回旧值（插件不再恢复快照）');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

test('§4.1 逃逸出口的结算记录（getter 触发逃逸）：结算记录照常落盘，会话按缺省会话 - 归档', async (t) => {
  const { mkdtempSync, readFileSync, readdirSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-escape-record-'));
  process.env.DSH_HOME = home;
  try {
    // session.id 的 getter 抛错触发逃逸：背景读取防抛后，结算记录不得丢失，
    // 会话 id 按缺省会话 '-'（与 rt.review 的约定一致）归档。
    const config = { mode: 'rules', language: { agent: 'zh' } };
    const env = makeCtx(config);
    env.injected = [];
    host.apply(env.ctx, config);
    const answerer = env.listeners.find((entry) => entry.event === 'approval/request').handler;
    const outcome = await answerer(escapeRequest(env.injected), async () => 'ask');
    assert.equal(outcome, 'rejected');
    assert.equal(env.injected.length, 1);
    // 结算落盘走异步写队列：有界轮询等结算行到场（等足一条即走，负载下最多再等 5s），
    // 替代对并发负载敏感的固定延时（全套并发下偶发不足而误报 ENOENT）。
    const reviewsDir = join(home, 'approve-for-me', 'reviews');
    const readSettles = () => {
      if (!existsSync(reviewsDir)) return []; // 首次落盘前目录尚不存在：视作空、继续轮询。
      return readdirSync(reviewsDir).flatMap((file) =>
        readFileSync(join(reviewsDir, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)))
        .filter((row) => row.kind === 'settle');
    };
    const deadline = Date.now() + 5000;
    let settles = readSettles();
    while (settles.length < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      settles = readSettles();
    }
    assert.equal(settles.length, 1, 'getter 触发逃逸也恰落一条结算记录');
    assert.equal(settles[0].sessionId, '-', '会话 id 取不到时按缺省会话 - 归档');
    assert.equal(settles[0].outcome, 'rejected');
    assert.equal(settles[0].source, 'error');
    assert.match(settles[0].reason, /应答者逃逸异常/u);
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

test('§5.1/§4.2 同一请求对象再派发：收尾零写入保持原信号，再次到达按新请求处理（完整审查）', async (t) => {
  const { mkdtempSync, readFileSync, readdirSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-redispatch-'));
  process.env.DSH_HOME = home;
  try {
    const wired = await wiredEnv();
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const controller = new AbortController();
    const req = wired.makeRequest('c1', controller.signal);
    const next = () => new Promise(() => {});
    // 首次到达：provider 500 → error 判定 → rejected；结算后投影不残留。
    const first = await wired.answerer(req, next);
    assert.equal(first, 'rejected');
    assert.equal(req.signal, controller.signal, '首次结算后信号保持进入时的原始值（design §12.5 撤回退役：收尾零写入）');
    assert.equal(controller.signal.aborted, false, '原始信号未被审批过程中止');
    // 同一对象再次到达：按新请求处理——重新发起完整审查（流再次调用），而非 cancelled(signal)。
    const callsBefore = wired.state.streamCalls;
    const second = await wired.answerer(req, next);
    assert.equal(second, 'rejected', '再次到达走完整审查并按结论结算（不是 cancelled(signal)）');
    assert.ok(wired.state.streamCalls > callsBefore, '再次到达重新发起模型流');
    // 判据补全：两次到达各落一条结算记录（再次到达不是复用首次的记录）。结算落盘走异步
    // 写队列：固定 150ms 等待在全套并行负载下可能未 flush（曾出现 0!==2 的负载红），改为
    // 有界轮询——等足两条即走，负载下最多再等 5s。
    const reviewsDir = join(home, 'approve-for-me', 'reviews');
    const readSettles = () => {
      if (!existsSync(reviewsDir)) return []; // 首次落盘前目录尚不存在：视作空、继续轮询。
      return readdirSync(reviewsDir).flatMap((file) =>
        readFileSync(join(reviewsDir, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)))
        .filter((row) => row.kind === 'settle');
    };
    const deadline = Date.now() + 5000;
    let settles = readSettles();
    while (settles.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      settles = readSettles();
    }
    assert.equal(settles.length, 2, '两次到达各落一条结算记录');
    assert.equal(settles[0].outcome, 'rejected');
    assert.equal(settles[1].outcome, 'rejected');
    assert.equal(settles[1].source, 'llm', '第二条按完整审查的结论结算（非 signal 取消）');
    assert.notEqual(settles[0].approvalId, settles[1].approvalId, '两次到达是两个审批实例');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

// ── 配置更新的重判定（design §12.4 真接线）─────────────────────────────────
// apply 注册的 loader/volatile-update 监听在并发三窗容量（全局/会话/模型映射）实际变化时触发
// 调度器重判定——放宽后无需其他任务释放或取消事件，等待中的请求即启动；等值改写不触发。
// 每个场景一路挂住占窗、一路排队，然后只改配置＋广播 volatile 事件（模拟宿主 loader 热改通知）。

test('真接线：volatile 事件放宽三窗（全局/会话/模型）任一即启动等待者；等值改写不触发（design §12.4）', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-reeval-'));
  process.env.DSH_HOME = home;
  try {
    const emitVolatile = (wired) => {
      for (const entry of wired.env.listeners) {
        if (entry.event === 'loader/volatile-update') entry.handler();
      }
    };
    const waitFor = async (predicate, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return predicate();
    };
    const scenario = async (name, baseRule, widen) => {
      const wired = await wiredEnv({
        behavior: { delay: 300 },
        config: { concurrency: baseRule },
      });
      if (wired === undefined) {
        t.skip('宿主包不可解析（离线环境）');
        return;
      }
      const hold = () => new Promise(() => {});
      const first = wired.answerer(wired.makeRequest(`c-${name}-1`), hold);
      assert.equal(await waitFor(() => wired.state.streamCalls >= 1), true, `${name}：第一路进入审查（占窗）`);
      const second = wired.answerer(wired.makeRequest(`c-${name}-2`), hold);
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(wired.state.streamCalls, 1, `${name}：窗已满，第二路排队等待（无释放事件不启动）`);
      emitVolatile(wired); // 等值改写：三窗容量未变
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(wired.state.streamCalls, 1, `${name}：等值改写不触发重判定`);
      widen(wired.config.concurrency);
      emitVolatile(wired);
      assert.equal(
        await waitFor(() => wired.state.streamCalls >= 2),
        true,
        `${name}：容量实际变化经 volatile 事件触发重判定，等待者无需释放事件即启动`,
      );
      assert.equal(await first, 'rejected');
      assert.equal(await second, 'rejected');
    };
    // 场景一：全局窗放宽（1→2；会话与模型窗不设限）。
    await scenario('global', { max: 1, perSession: 4, models: [], queueMax: 4, queueTimeoutMs: 8000 }, (rule) => {
      rule.max = 2;
    });
    // 场景二：会话窗放宽（同会话 perSession 1→2；全局窗不设限）。
    await scenario('session', { max: 4, perSession: 1, models: [], queueMax: 4, queueTimeoutMs: 8000 }, (rule) => {
      rule.perSession = 2;
    });
    // 场景三：模型窗放宽（映射行上限 1→2；全局与会话窗不设限）。
    await scenario(
      'model',
      { max: 4, perSession: 4, models: [{ model: 'deepseek-official/deepseek-flash', max: 1 }], queueMax: 4, queueTimeoutMs: 8000 },
      (rule) => {
        rule.models[0].max = 2;
      },
    );
    // 场景四：装配后首个 volatile 事件即为放宽（无等值事件先行）——注册时取基线的判据：
    // 首次事件懒惰取基线的实现在此序列会吞掉首次放宽，本场景把它钉住（design §12.4）。
    {
      const wired = await wiredEnv({
        behavior: { delay: 300 },
        config: { concurrency: { max: 1, perSession: 4, models: [], queueMax: 4, queueTimeoutMs: 8000 } },
      });
      if (wired === undefined) t.skip('宿主包不可解析（离线环境）');
      else {
        const hold = () => new Promise(() => {});
        const first = wired.answerer(wired.makeRequest('c-first-1'), hold);
        assert.equal(await waitFor(() => wired.state.streamCalls >= 1), true, 'first-widen：第一路进入审查（占窗）');
        const second = wired.answerer(wired.makeRequest('c-first-2'), hold);
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.equal(wired.state.streamCalls, 1, 'first-widen：窗已满，第二路排队等待');
        wired.config.concurrency.max = 2;
        emitVolatile(wired); // 首个事件就是放宽
        assert.equal(
          await waitFor(() => wired.state.streamCalls >= 2),
          true,
          'first-widen：首个事件即放宽不吞（基线取注册时，非首个事件懒惰初始化）',
        );
        assert.equal(await first, 'rejected');
        assert.equal(await second, 'rejected');
      }
    }
    // 场景五：模型映射行序调换＝同集合等值改写，不触发重判定（指纹按行文本归一排序，design §12.4）。
    {
      const wired = await wiredEnv({
        behavior: { delay: 300 },
        config: {
          concurrency: {
            max: 1,
            perSession: 4,
            models: [
              { model: 'deepseek-official/deepseek-flash', max: 1 },
              { model: 'zai/glm-5.3', max: 1 },
            ],
            queueMax: 4,
            queueTimeoutMs: 8000,
          },
        },
      });
      if (wired === undefined) t.skip('宿主包不可解析（离线环境）');
      else {
        const hold = () => new Promise(() => {});
        const first = wired.answerer(wired.makeRequest('c-order-1'), hold);
        assert.equal(await waitFor(() => wired.state.streamCalls >= 1), true, 'row-order：第一路进入审查（占窗）');
        const second = wired.answerer(wired.makeRequest('c-order-2'), hold);
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.equal(wired.state.streamCalls, 1, 'row-order：窗已满，第二路排队等待');
        wired.config.concurrency.models.reverse(); // 行序调换，集合等值
        emitVolatile(wired);
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(wired.state.streamCalls, 1, 'row-order：行序调换的等值改写不触发重判定');
        wired.config.concurrency.max = 2; // 真放宽
        emitVolatile(wired);
        assert.equal(await waitFor(() => wired.state.streamCalls >= 2), true, 'row-order：真放宽照常触发');
        assert.equal(await first, 'rejected');
        assert.equal(await second, 'rejected');
      }
    }
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmTree(home);
  }
});

// ── 跨代协调接线（design §5.1.1）：生命周期事件 → 域动作 ──────────────────────

/**
 * 在 makeCtx 替身上补 fiber：捕获 fiber.effect 注册的清理器（正式生命周期接线的卸载信号）。
 * @param {object} [entry] - 组合配置入口值。
 * @param {object} [services] - 服务表。
 * @returns {object} makeCtx 的返回（含 ctx/listeners/audits）外加 `disposers`。
 */
function makeFiberCtx(entry = {}, services = {}) {
  const base = makeCtx(entry, services);
  const disposers = [];
  base.ctx.fiber = {
    effect: (execute) => {
      const dispose = execute();
      const disposer = typeof dispose === 'function' ? dispose : () => dispose?.dispose?.();
      disposers.push(disposer);
      return disposer;
    },
  };
  return { ...base, disposers };
}

/** 模拟 fiber 卸载：逆序执行 effect 清理器（与 cordis 逆序卸载同形）。 */
function unloadFiber(env) {
  for (let index = env.disposers.length - 1; index >= 0; index -= 1) {
    env.disposers[index]();
  }
}

test('真接线：普通更新重建（partial-dispose 先行）→ 同域新代次接管、注册表存续（HMR 同形）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const env = makeFiberCtx({ mode: 'rules' });
  host.apply(env.ctx, { mode: 'rules' });
  const domain = domainOf(env.ctx);
  assert.notEqual(domain, undefined, 'apply 后协调域已在注册表登记');
  assert.equal(domain.status().state, 'active');
  const partial = env.listeners.find((entry) => entry.event === 'loader/partial-dispose');
  assert.ok(partial, '未挂 loader/partial-dispose 监听（普通更新的重建预告入口）');
  // 预告不等于重建（design §5.1.1）：宿主 volatile-only 保存也照发该事件且 fiber 原样存续——
  // 预告时只锁存标记，不退役本代、不暂停发放（「保存后门面永久关闭」缺陷形态的回归锚点）。
  partial.handler({ fiber: env.ctx.fiber }, undefined, true);
  const announced = domain.status();
  assert.equal(announced.state, 'active', '预告后 fiber 未卸载：本代仍现役');
  assert.equal(announced.issuing, 'open', '预告后不暂停发放');
  // loader 普通更新次序：partial-dispose(entry, legacy, active=true) → fiber 卸载 → 新 apply
  //（fiber restart 复用同一 ctx，同域第二代次；模块重载（HMR）经同一入口，注册表取回不覆盖）。
  unloadFiber(env);
  const rebuilding = domain.status();
  assert.equal(rebuilding.state, 'rebuilding', '有预告的卸载只退役旧代门面（不触发停止）');
  assert.equal(rebuilding.issuing, 'plugin-unavailable', '重建期暂停发放');
  host.apply(env.ctx, { mode: 'rules' });
  const handedOver = domain.status();
  assert.equal(handedOver.state, 'active', '新代 commit 后恢复发放');
  assert.equal(handedOver.generations, 1, '旧代退役且租约排空后已回收，在册仅新代（design §5.1.1）');
  assert.equal(handedOver.issuing, 'open');
});

test('真接线：无重建预告的 fiber 卸载（disabled 直接 dispose／依赖丢失形态）→ 真实停止并清理注册表', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const env = makeFiberCtx({ mode: 'rules' });
  host.apply(env.ctx, { mode: 'rules' });
  const domain = domainOf(env.ctx);
  const stopPromise = domain.stopPromise();
  // 未发 partial-dispose(active=true) 的卸载＝未确认路径：先安全停止，不用延迟猜测重建。
  unloadFiber(env);
  await stopPromise;
  assert.equal(domain.status().state, 'stopped');
  assert.equal(domainOf(env.ctx), undefined, '清理完成才删除注册表登记');
});

// ── wireGenerationLifecycle 四分支与宽限仲裁（design §5.1.1「预告不等于重建」） ──────

/**
 * wireGenerationLifecycle 的直测替身：可编程协调域（stop 记录、successorCommitted 可翻转）、
 * 可编程代次句柄（retire 记录、isCurrent 可翻转）与审计／flush 收集；宽限注入小值。
 * @param {object} [options] - `{ graceMs = 20, current = true }`。
 * @returns {object} 替身与操纵口（`wire(host)` 装配、`announce()` 发预告、`unload()` 卸载）。
 */
function lifecycleHarness({ graceMs = 20, current = true } = {}) {
  const stops = [];
  const retires = [];
  const audits = [];
  const domain = {
    stops,
    successor: false,
    stop(reason) {
      stops.push(reason);
      return Promise.resolve();
    },
    successorCommitted() {
      return domain.successor;
    },
  };
  const generation = {
    token: 'gen-test',
    isCurrent: () => current,
    retire() {
      retires.push('retire');
    },
  };
  const listeners = [];
  const disposers = [];
  const ctx = {
    on: (event, handler) => {
      listeners.push({ event, handler });
      return () => {};
    },
    fiber: {
      effect: (execute) => {
        const disposer = execute();
        disposers.push(typeof disposer === 'function' ? disposer : () => disposer?.dispose?.());
        return disposer;
      },
    },
  };
  const audit = (fields) => audits.push(fields);
  audit.flush = async () => {
    audits.push('flushed');
  };
  return {
    ctx,
    domain,
    generation,
    listeners,
    audits,
    stops,
    retires,
    wire: (host) => host.wireGenerationLifecycle(ctx, domain, generation, audit, { rebuildGraceMs: graceMs }),
    announce: () =>
      listeners.find((entry) => entry.event === 'loader/partial-dispose').handler({ fiber: ctx.fiber }, undefined, true),
    unload: () => {
      for (let index = disposers.length - 1; index >= 0; index -= 1) disposers[index]();
    },
  };
}

test('wireGenerationLifecycle 预告语义：预告后 fiber 未卸载→只锁存标记，照常发放（不退役、不停止、宽限不武装）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const h = lifecycleHarness({ graceMs: 20 });
  h.wire(host);
  h.announce();
  assert.equal(h.retires.length, 0, '预告只锁存标记：不退役本代');
  assert.equal(h.stops.length, 0, '预告不触发停止');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(h.retires.length, 0, '未卸载即无收尾');
  assert.equal(h.stops.length, 0, '未卸载不武装宽限（到点也无动作）');
});

test('wireGenerationLifecycle 分支(a)有利：预告＋卸载＋宽限内有后继 commit→维持退役等待交接，不升级停止', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const h = lifecycleHarness({ graceMs: 20 });
  h.wire(host);
  h.announce();
  h.unload();
  assert.equal(h.retires.length, 1, '预告在场：卸载退役本代门面');
  assert.equal(h.stops.length, 0, '退役后等待交接，不立即停止');
  h.domain.successor = true; // 宽限内新代 commit（loader 次序：卸载 → 新 apply → commit）
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(h.stops.length, 0, '宽限内出现后继 commit：维持退役等待交接');
  assert.equal(h.audits.length, 0, '有利裁决不留升级审计');
});

test('wireGenerationLifecycle 分支(a)升级：预告＋卸载＋无后继→宽限到点升级真实停止并 flush（注入小时钟）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const h = lifecycleHarness({ graceMs: 20 });
  h.wire(host);
  h.announce();
  h.unload();
  assert.equal(h.stops.length, 0, '宽限内不停止');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(h.stops, ['fiber-unload'], '宽限到点无后继：升级真实停止');
  assert.equal(h.retires.length, 1, '升级不重复退役（retire 幂等语义在代次句柄内）');
  assert.equal(
    h.audits.some((fields) => String(fields.reason ?? '').includes('无后继代 commit')),
    true,
    '升级留审计痕迹',
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.audits.includes('flushed'), true, '升级后清审计尾窗');
});

test('wireGenerationLifecycle 分支(b)：无预告＋现役→卸载立即真实停止（保留行为）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const h = lifecycleHarness({ graceMs: 20, current: true });
  h.wire(host);
  h.unload();
  assert.deepEqual(h.stops, ['fiber-unload'], '无预告且现役：立即真实停止');
  assert.equal(h.retires.length, 0, '真实停止不走退役门面路径');
});

test('wireGenerationLifecycle 分支(c)：无预告＋非现役→仅退役门面，宽限到点也不升级', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const h = lifecycleHarness({ graceMs: 20, current: false });
  h.wire(host);
  h.unload();
  assert.equal(h.retires.length, 1, '无预告且非现役：只退役门面');
  assert.equal(h.stops.length, 0, '不按真实停止收尾（等待项由原截止结算）');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(h.stops.length, 0, '分支(c)不武装仲裁：宽限到点也不升级');
});

test('真接线：volatile-only 保存形态（预告后 fiber 存续）→ 请求照常发放，不把门面永久关闭', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-volatile-keep-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const config = {
      mode: 'rules',
      reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 8000 },
      concurrency: { max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 800 },
    };
    const wired = await fiberWiredEnv(config);
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const { env, manual } = wired;
    const domain = domainOf(env.ctx);
    // 宿主配置保存链形态：保存 ui.trace.capture 一类 volatile 字段 → entry.update(force=true)
    // 照发 partial-dispose(active=true)，_patchContext(pending=[]) 不再调 fiber.update——
    // 预告后 fiber 原样存续，旧实现在此退役本代并永久 plugin-unavailable。
    const partial = env.listeners.find((entry) => entry.event === 'loader/partial-dispose');
    partial.handler({ fiber: env.ctx.fiber }, undefined, true);
    assert.equal(domain.status().state, 'active', '预告不退役本代');
    assert.equal(domain.status().issuing, 'open', '预告不暂停发放');
    const answerer = wired.answererOf();
    const outcome = answerer(makeTakeover('s-volatile', 'c-a'), () => new Promise(() => {}));
    for (let i = 0; i < 150 && manual.calls.length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(manual.calls.length, 1, '预告后的请求照常进入模型审查（未 plugin-unavailable）');
    // 必须核对动作的 allow 缺依据：回喂补正一轮后仍缺 → fail-closed 拒绝（design §3.2.2/§3.2.4）；
    // 请求照常走完审查→结算全程，即本测的发放不中断主张。
    await releaseUntilSettled(manual, outcome);
    assert.equal(await outcome, 'rejected', '照常结算；缺依据的 allow 不兑现（按 fallback 拒绝）');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('真接线：enabled=false 是真实停用——重建预告后新代按停止清理、启动行写 disabled（不发事件形态）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const env = makeFiberCtx({ mode: 'rules' });
    host.apply(env.ctx, { mode: 'rules' });
    const domain = domainOf(env.ctx);
    const stopPromise = domain.stopPromise();
    // 宿主 disabled 分支直接 fiber.dispose（不发 partial-dispose）：无预告卸载触发真实停止。
    unloadFiber(env);
    host.apply(env.ctx, { enabled: false, mode: 'rules' }); // 本代显式按停用收尾
    await stopPromise;
    assert.match(written.join(''), /disabled by configuration/, '启动行写明停用而非接管');
    assert.equal(domain.status().state, 'stopped');
    assert.equal(env.listeners.some((entry) => entry.event === 'approval/request'), true, '旧代监听只在替身上残留（真实宿主随 fiber 卸载移除）');
  } finally {
    process.stderr.write = original;
  }
});

test('真接线：同域重复挂载只允许一个配置所有者——冲突挂载显示不可用、不注册应答器', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const env = makeFiberCtx({ mode: 'rules' });
    host.apply(env.ctx, { mode: 'rules' });
    host.apply(env.ctx, { mode: 'rules' }); // 第一个所有者未退役：重复挂载冲突
    assert.equal(env.listeners.filter((entry) => entry.event === 'approval/request').length, 1, '只有第一代注册应答器');
    assert.match(written.join(''), /domain owner conflict/, '冲突挂载显示不可用');
    const status = domainOf(env.ctx).status();
    assert.equal(status.generations, 1, '冲突代次不进入注册表计数');
    assert.equal(status.state, 'active', '现役所有者不受冲突挂载影响');
  } finally {
    process.stderr.write = original;
  }
});

// ── 迁移接线：rt.review 的历史门面与共享账本（design §3.2.4/§3.6/§6.1） ──

/**
 * 真接线跑一次会进模型审查的请求，捕获每次 llm.stream 收到的完整 options。
 * @param {object} config - apply 配置（原样传入，迁移在 current() 内做）。
 * @param {number} count - 连续请求数（同一 env，验证请求间 dispose）。
 * @returns {Promise<{options: object[], outcomes: string[]}>} 捕获结果。
 */
async function reviewCapturing(config, count = 1, rawConfig = undefined) {
  const host = await loadHost();
  const options = [];
  const outcomes = [];
  const services = {
    permissionPresets: { current: () => 'auto-approve' },
    sessions: { list: () => [] },
  };
  const env = makeCtx({ mode: 'rules', ...config }, services);
  // raw 用户层（§6.1）：显式旧覆盖只认 ctx.fiber._config 在场键；缺席走缺 raw 层回退。
  if (rawConfig !== undefined) env.ctx.fiber = { _config: rawConfig };
  env.ctx.llm = {
    listProviders: () => [{ id: 'syn' }],
    resolveModelInfo: async () => ({}),
    stream: (o) => {
      options.push(o);
      // deny 收尾（不触发允许依据核验）：本捕获器只观测装配面（工具表/scope 清单行），
      // allow 会在缺依据时追加一轮补正回喂、改变每请求的流数（design §3.2.4 行为）。
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ outcome: 'deny', risk_level: 'high', user_authorization: 'unknown', rationale: 'wired' }) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  host.apply(env.ctx, { mode: 'rules', ...config });
  const answerer = env.listeners.find((entry) => entry.event === 'approval/request').handler;
  for (let i = 0; i < count; i += 1) {
    const request = {
      agent: {
        session: {
          id: `s-hist-${i}`,
          header: { cwd: 'D:/synthetic/workspace' },
          snapshotEvents: () => [
            { type: 'user/message', data: { content: [{ type: 'text', text: `turn ${i} context` }] } },
            { type: 'tool/ptc-dispatch-start', data: { subCallId: `c-hist-${i}`, name: 'write', arguments: { file_path: 'D:/synthetic/HISTORY.txt', content: 'PAYLOAD' } } },
          ],
        },
        inject: () => {},
      },
      toolName: 'write',
      callId: `c-hist-${i}`,
      reason: 'escalate sandbox to danger-full-access: wiring probe',
    };
    outcomes.push(await answerer(request, async () => 'ask'));
  }
  return { options, outcomes };
}

test('迁移接线：默认配置下历史工具随请求装配，零值关闭经 current() 生效且请求间释放（design §6.1/§3.2.4）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  // 默认（无 context 覆盖）：三个历史工具在场＋scope 清单行随证据段。
  const base = await reviewCapturing({ reviewer: { model: 'syn/model', timeoutMs: 10000 } }, 2);
  assert.equal(base.outcomes.length, 2);
  for (const option of base.options) {
    const names = (option.tools ?? []).map((schema) => schema.name);
    assert.ok(names.includes('history_search') && names.includes('history_read') && names.includes('history_context'), '历史工具默认装配');
    assert.match(option.messages[0].content[0].text, />>> HISTORY SCOPES/u, 'scope 清单行随证据段');
  }
  // 请求间释放：两次请求的 scope token 不同（每次请求独立签发，上一次已 dispose）。
  const tokenOf = (option) => /scope (hs_[^\s=]+)/u.exec(option.messages[0].content[0].text)?.[1];
  assert.ok(tokenOf(base.options[0]) && tokenOf(base.options[1]) && tokenOf(base.options[0]) !== tokenOf(base.options[1]), '两次请求 scope token 互异（请求结束即释放）');

  // 优先级最高的零值关闭：maxEntries=0（上下文全关）→ 无历史工具、无清单行。
  const closed = await reviewCapturing({ reviewer: { model: 'syn/model', timeoutMs: 10000 }, context: { maxEntries: 0 } });
  const closedNames = (closed.options[0].tools ?? []).map((schema) => schema.name);
  assert.equal(closedNames.filter((name) => String(name).startsWith('history_')).length, 0, 'maxEntries=0 经迁移关闭历史工具');
  assert.doesNotMatch(closed.options[0].messages[0].content[0].text, />>> HISTORY SCOPES/u, '无 scope 清单行');

  // 可信采集零值同样关闭：trustedMaxEntries=0。
  const trusted = await reviewCapturing({ reviewer: { model: 'syn/model', timeoutMs: 10000 }, context: { trustedMaxEntries: 0 } });
  assert.equal((trusted.options[0].tools ?? []).filter((schema) => String(schema.name).startsWith('history_')).length, 0, 'trustedMaxEntries=0 经迁移关闭历史工具');
});

test('迁移接线：旧补取正数兼容上限进入送模流——历史工具在场且预算钳制可观测（design §6.1 兼容）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  // backfillMaxCalls 为正（raw 层显式写入）：兼容上限进入送模流——历史工具照常在场
  // （兼容上限不关闭，只是钳制工具额度）；显式判定只认 raw 层在场键（§6.1）。
  const capped = await reviewCapturing(
    { reviewer: { model: 'syn/model', timeoutMs: 10000 }, context: { backfillMaxCalls: 2 } },
    1,
    { context: { backfillMaxCalls: 2 } },
  );
  const names = (capped.options[0].tools ?? []).map((schema) => schema.name);
  assert.ok(names.includes('history_search'), '正数兼容上限下历史工具在场');
});

/**
 * 首流发起 history_search、次流收尾的接线捕获：真实执行历史工具并观察回喂正文与后续流
 * 工具表——预算钳制的可观测点（扫描量、脱敏占位都从回喂正文读出）。
 * @param {object} config - apply 配置（材料化层）。
 * @param {object[]} [sessionEvents] - 会话事件清单（缺省用两条标准事件）。
 * @param {object} [sessionHooks] - 会话钩子（onSnapshot：每次 snapshotEvents 调用回调）。
 * @param {string} [query] - history_search 查询词。
 * @param {boolean} [direct] - 首流直接收尾（不经工具）。
 * @param {object} [rawConfig] - raw 用户层（§6.1 用户覆盖来源＝ctx.fiber._config）：显式旧
 *   覆盖（旧补取正数兼容上限）的判定只认 raw 层在场，材料化默认不冒充显式。
 * @returns {Promise<{options: object[], outcomes: string[], fed: string[]}>} 捕获结果
 *   （fed＝次流回喂的历史工具结果正文文本清单）。
 */
async function historyProbingCapturing(config, sessionEvents, sessionHooks = {}, query = 'deploy', direct = false, rawConfig = undefined) {
  const host = await loadHost();
  const options = [];
  const fed = [];
  const events = sessionEvents ?? [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 0 context with deploy marker' }] } },
    { type: 'tool/ptc-dispatch-start', data: { subCallId: 'c-probe', name: 'write', arguments: { file_path: 'D:/synthetic/HISTORY.txt', content: 'PAYLOAD' } } },
  ];
  const services = {
    permissionPresets: { current: () => 'auto-approve' },
    sessions: { list: () => [] },
  };
  const env = makeCtx({ mode: 'rules', ...config }, services);
  env.ctx.llm = {
    listProviders: () => [{ id: 'syn' }],
    resolveModelInfo: async () => ({}),
    stream: (o) => {
      options.push(o);
      if (direct || options.length > 1) {
        for (const message of o.messages) {
          if (message?.role === 'tool') fed.push(String(message.content?.[0]?.text ?? ''));
        }
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: JSON.stringify({ outcome: 'allow', risk_level: 'low', user_authorization: 'high', rationale: 'probed' }) };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      }
      const scope = /scope (hs_[^\s=]+)/u.exec(o.messages[0].content[0].text)?.[1] ?? '';
      return (async function* () {
        yield { type: 'tool-call-delta', index: 0, id: 'h1', name: 'history_search', argumentsDelta: JSON.stringify({ scope, query }) };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      })();
    },
  };
  // raw 用户层（§6.1）：显式旧覆盖只认 ctx.fiber._config 在场键——提供时设置替身 fiber，
  // 与材料化配置（apply 入参）分属两层；缺席时走缺 raw 层回退（兼容上限一律不启用）。
  if (rawConfig !== undefined) env.ctx.fiber = { _config: rawConfig };
  host.apply(env.ctx, { mode: 'rules', ...config });
  const answerer = env.listeners.find((entry) => entry.event === 'approval/request').handler;
  const session = {
    id: 's-probe',
    header: { cwd: 'D:/synthetic/workspace' },
    snapshotEvents(...args) {
      sessionHooks.onSnapshot?.(args);
      return events;
    },
  };
  const outcome = await answerer(
    {
      agent: { session, inject: () => {} },
      toolName: 'write',
      callId: 'c-probe',
      reason: 'escalate sandbox to danger-full-access: wiring probe',
    },
    async () => 'ask',
  );
  return { options, outcomes: [outcome], fed };
}

test('迁移接线：旧补取扫描上限折入证据预算——捕获预扣越界即拒、到界标记可观测（design §6.1/§3.6）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    // backfillMaxScanEvents:1（raw 层显式写入）→ 迁移折入 evidence.maxScannedEvents=1
    // （§6.1 兼容上限；显式判定只认 raw 层在场键——材料化默认不冒充显式）。验收口径：
    // 捕获本身经共享账本预扣（§3.6 预扣语义）：预扣 2 事件越 1 界即拒——不先放行后
    // 记账，捕获被拒、历史工具不开放（history-unavailable），到界标记随降级清单可观测；
    // 无兼容上限（候选缺省）时对照照常开放。
    const capped = await historyProbingCapturing(
      { reviewer: { model: 'syn/model', timeoutMs: 10000 }, context: { backfillMaxScanEvents: 1 } },
      undefined, {}, 'deploy', true,
      { context: { backfillMaxScanEvents: 1 } },
    );
    assert.ok(
      capped.options.every((opt) => (opt.tools ?? []).every((schema) => schema.name !== 'history_search')),
      '预扣越界即拒：捕获被拒（history-unavailable），历史工具全程不开放',
    );
    assert.equal(
      await waitForAudit(written, (text) => /degraded=[^\n]*budget-exhausted:scannedEvents/u.test(text)),
      true,
      '到界标记随审查记录降级清单可观测（不是「没有授权」）',
    );
  } finally {
    process.stderr.write = original;
  }

  // 对照：无兼容上限（默认）时次流工具表照常在场。
  const open = await historyProbingCapturing({ reviewer: { model: 'syn/model', timeoutMs: 10000 } });
  assert.ok((open.options[1].tools ?? []).some((schema) => schema.name === 'history_search'), '无兼容上限时次流工具表照常');
  assert.equal(JSON.parse(open.fed[0]).status, 'ok');
});

test('装配预算：补取扫描量折入共享账本——上限小于实际扫描时按项到界标记（design §3.6 装配借用同一预算）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    // 可信窗口压到 2、省略触发补取（用户层未写旧补取键＝无兼容上限，翻页全量扫描）；
    // evidence.maxScannedEvents=1 小于补取实际扫描量——账本在请求入口先行创建，
    // 装配段扫描自第一项工作起预扣、按实际结清，到界按项标记进降级清单
    // （cap 计入共享账本耗尽，而非「没有授权」）。
    // 事件带 seq 与来源元数据：可信窗口（后 2 条）之外省略触发补取，锚点取窗口下界 seq；
    // 无 seq 或无来源的事件不进可信块、不触发翻页。
    const events = [
      ...Array.from({ length: 9 }, (_, i) => ({ seq: i, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `授权事项 ${i}` }] } })),
      { seq: 9, type: 'tool/ptc-dispatch-start', data: { subCallId: 'c-probe', name: 'write', arguments: { file_path: 'D:/synthetic/HISTORY.txt', content: 'PAYLOAD' } } },
    ];
    // 直接 allow（无依据）→ 补正回喂追加一轮（design §3.2.4），随后仍缺依据按 error 收敛（fail-closed）。
    const capped = await historyProbingCapturing(
      { reviewer: { model: 'syn/model', timeoutMs: 10000 }, context: { trustedMaxEntries: 2 }, evidence: { maxScannedEvents: 1 } },
      events,
      {},
      'deploy',
      true,
    );
    assert.equal(capped.options.length, 2, '模型直接收尾后补正回喂恰再追加一轮（依据核验失败的一次性补正）');
    assert.equal(capped.outcomes[0], 'rejected', '缺依据的 allow 不兑现，按 fallback 拒绝');
    // 全预算口径（design §3.6）：共享账本任一项到界即不兑现 allow；缺依据与预算到界双守卫
    // 同败时 reason 定序＝预算项名先判，缺依据事实保留在降级清单（不因预算先判而丢失）。
    assert.equal(
      await waitForAudit(written, (text) => /model allowed, but a budget item actually exceeded; allow not honored/u.test(text)),
      true,
      '落审计的失败理由点明全预算到界',
    );
    assert.equal(
      await waitForAudit(written, (text) => /degraded=[^\n]*authorization-basis-missing/u.test(text)),
      true,
      '缺依据事实随降级清单保留',
    );
    assert.equal(
      await waitForAudit(written, (text) => /degraded=[^\n]*budget-exhausted:scannedEvents/u.test(text)),
      true,
      '补取扫描到界随降级清单可观测',
    );
  } finally {
    process.stderr.write = original;
  }
});

test('历史预脱敏零预算：toolTimeoutMs=0 透传——事件正文换占位不悬停（requirements §5.3「0 立即超时」）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  // 0 是显式预算：隔离层立即超时、逐事件换 [redaction-unavailable:timeout] 占位——
  // 缺省回退 5s 只属于缺省／非法值；不得把显式 0 折叠成 5000。空查询列举形态下占位
  // 即为可见正文（查询词会被占位一起换掉）。
  const zeroed = await historyProbingCapturing({ reviewer: { model: 'syn/model', timeoutMs: 10000, toolTimeoutMs: 0 } }, undefined, {}, '');
  const fedFirst = JSON.parse(zeroed.fed[0]);
  assert.equal(fedFirst.status, 'ok');
  const userSnippets = fedFirst.items.filter((item) => item.kind === 'user');
  assert.ok(userSnippets.length > 0, '空查询列举返回事件条目');
  assert.ok(
    userSnippets.every((item) => /redaction-unavailable:/u.test(item.snippet)),
    '零预算下事件正文逐条换占位（未按原文回喂）',
  );
});

test('历史预脱敏清单快照持值拷贝：宿主原地改数组不穿透在飞请求（design §3.4 清单随快照冻结）', async (t) => {
  const host = await loadHost();
  if (host === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  // 会话事件同带两个秘密：AAA（进入时清单已含）与 BBB（宿主在请求进行中原地追加的模式）。
  const events = [
    { type: 'user/message', data: { content: [{ type: 'text', text: 'AAA=LEAK_AAA BBB=LEAK_BBB deploy marker' }] } },
    { type: 'tool/ptc-dispatch-start', data: { subCallId: 'c-probe', name: 'write', arguments: { file_path: 'D:/synthetic/HISTORY.txt', content: 'PAYLOAD' } } },
  ];
  const config = {
    mode: 'rules',
    reviewer: { model: 'syn/model', timeoutMs: 10000 },
    context: { redactPatterns: ['AAA=[^ ]+'] },
  };
  let noArgsCalls = 0;
  let mutated = false;
  // 预脱敏事实面装配的 snapshotEvents() 无参读发生在清单快照之后：在该读上模拟宿主热改
  //（原地 push，不发 volatile 事件）——在飞请求的预脱敏按进入时清单执行；下一请求按更新后
  // 清单遮蔽（清单随快照冻结，热改自下一次请求生效）。
  const first = await historyProbingCapturing(config, events, {
    onSnapshot: (args) => {
      if (args.length === 0) noArgsCalls += 1;
      if (!mutated && noArgsCalls >= 2) {
        mutated = true;
        config.context.redactPatterns.push('BBB=[^ ]+');
      }
    },
  });
  assert.equal(mutated, true, '原地追加确实发生（在首请求进行中）');
  const firstFed = JSON.parse(first.fed[0]);
  assert.ok(firstFed.items.length > 0);
  assert.ok(
    firstFed.items.every((item) => !item.snippet.includes('LEAK_AAA') && item.snippet.includes('[redacted]')),
    '进入时清单照常遮蔽 AAA',
  );
  assert.ok(
    firstFed.items.every((item) => item.snippet.includes('LEAK_BBB')),
    '请求进行中原地追加的模式不穿透在飞请求的预脱敏清单（BBB 仍可见）',
  );
  // 非空验证：后续新请求按已更新清单遮蔽 BBB（若仍可见则上面的断言是空转）。
  const second = await historyProbingCapturing(config, events);
  const secondFed = JSON.parse(second.fed[0]);
  assert.ok(
    secondFed.items.every((item) => !item.snippet.includes('LEAK_BBB') && !item.snippet.includes('LEAK_AAA')),
    '新请求按已更新清单遮蔽（穿透检查非空转）',
  );
});

// ── 跨代收尾分派、存储根切换与请求租约收尾时机 ──────────────────────────────

/**
 * 可手动放行的模型流替身：每次 `llm.stream` 记录 options 并挂起；`releaseAll(text)` 让全部
 * 挂起的流以一段 JSON 结论收尾。信号中止时流以空收尾退出（交给中止分类），不产结论。
 */
function manualStreamEnv() {
  const calls = [];
  const pending = [];
  return {
    calls,
    releaseAll(text) {
      for (const release of pending.splice(0, pending.length)) release(text);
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
          pending.push(resolve);
          signal?.addEventListener('abort', () => resolve(undefined), { once: true });
        });
        if (text === undefined) return;
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
}

/** allow 结论文本（流替身收尾用）。必须核对动作的 allow 还需依据与实际历史查询（design §3.2.2/§3.2.4），
 * 未满足时回喂一轮补正、仍缺按 fail-closed 拒绝——生命周期测试按此断言（见 releaseUntilSettled）。 */
const ALLOW_TEXT = JSON.stringify({ outcome: 'allow', risk_level: 'low', user_authorization: 'high', rationale: 'wired' });

/** 重复放行全部待答模型流直至请求结算：首答缺依据时审查器会补喂一轮（新的模型流），
 * 持续放行避免替身悬停到审查超时；每 50ms 一拍、上限 5s。 */
async function releaseUntilSettled(manual, outcome) {
  let done = false;
  void outcome.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 100 && done !== true; i += 1) {
    manual.releaseAll(ALLOW_TEXT);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** 构造一次接管请求（与 wiredEnv 同形：会话事件带配对 tool/call）。pwsh＋Set-Content 命中
 * 实质命令模式（必须核对）——缺依据或缺实际历史查询的 allow 不兑现（design §3.2.2/§3.2.4）。 */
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
 * 装配带 fiber 的完整接线环境（重建／卸载形态用）：模型流为可手动放行的替身。
 * @param {object} config - apply 配置。
 * @returns {Promise<object | undefined>} `{ host, env, manual, answererOf }`；宿主包不可解析时 `undefined`。
 */
async function fiberWiredEnv(config) {
  const host = await loadHost();
  if (host === undefined) return undefined;
  const env = makeFiberCtx(config, {
    permissionPresets: { current: () => 'auto-approve' },
    sessions: { list: () => [] },
  });
  env.injected = [];
  const manual = manualStreamEnv();
  env.ctx.llm = {
    listProviders: () => [{ id: 'deepseek-official' }],
    resolveModelInfo: async () => ({}),
    stream: manual.stream,
  };
  host.apply(env.ctx, config);
  const answererOf = () => {
    const list = env.listeners.filter((entry) => entry.event === 'approval/request');
    return list[list.length - 1].handler;
  };
  return { host, env, manual, answererOf };
}

test('真接线：新代装配失败按退役未证实收束——不真实停止、排队项由原截止结算、在飞由原守卫完成', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-gen-fail-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const config = {
      mode: 'rules',
      reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 8000 },
      concurrency: { max: 1, perSession: 1, queueMax: 4, queueTimeoutMs: 800 },
    };
    const wired = await fiberWiredEnv(config);
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const { host, env, manual } = wired;
    const domain = domainOf(env.ctx);
    const hold = () => new Promise(() => {});
    const answerer1 = wired.answererOf();
    const a = answerer1(makeTakeover('s-genfail', 'c-a'), hold);
    for (let i = 0; i < 150 && manual.calls.length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(manual.calls.length, 1, '在飞 A 已进入模型审查（占窗）');
    const b = answerer1(makeTakeover('s-genfail', 'c-b'), hold);
    await new Promise((resolve) => setTimeout(resolve, 150)); // B 入队（同会话窗已满）
    // 普通更新预告 → 旧代退役；新代 apply 在装配中途抛错（volatile 监听注册失败）。
    const realOn = env.ctx.on;
    env.ctx.on = (event, handler, prepend) => {
      if (event === 'loader/volatile-update') throw new Error('volatile wiring boom');
      return realOn(event, handler, prepend);
    };
    const partial = env.listeners.find((entry) => entry.event === 'loader/partial-dispose');
    partial.handler({ fiber: env.ctx.fiber }, undefined, true);
    unloadFiber(env);
    assert.throws(() => host.apply(env.ctx, { ...config }), /volatile wiring boom/u, '新代装配在中途失败');
    unloadFiber(env); // 失败代次的 fiber 卸载
    const after = domain.status();
    assert.equal(after.state, 'unconfirmed', '装配失败＝退役未证实：不真实停止、状态明确不可用');
    assert.equal(after.issuing, 'plugin-unavailable', '保持发放暂停');
    assert.equal(domainOf(env.ctx), domain, '域登记不删除（不启第二协调器）');
    // 排队 B 由原截止结算（排队超时），不按插件停止故障拒绝。
    assert.equal(await b, 'rejected');
    assert.equal(await waitForAudit(written, (text) => text.includes('queue-timeout')), true, 'B 按自身排队上限结算');
    assert.equal(written.join('').includes('plugin-stopped'), false, '不把等待项按插件停止故障拒绝');
    // 在飞 A 由原守卫完成：未被停止中止，按审查结论结算（缺依据的 allow 不兑现——design §3.2.2/§3.2.4）。
    await releaseUntilSettled(manual, a);
    assert.equal(await a, 'rejected');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('真接线：交接未确认不伪称更新成功——不注册应答器、启动行写明不可用', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-commit-fail-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const config = { mode: 'rules', reviewer: { model: 'deepseek-official/deepseek-flash' } };
    const env = makeCtx(config, {
      permissionPresets: { current: () => 'auto-approve' },
      sessions: { list: () => [] },
    });
    // 预先取得同键协调域：mount 返回 commit 必失败的代次句柄（域停止中的交接形态）。
    const domain = acquireDomain(env.ctx, undefined);
    const realMount = domain.mount;
    domain.mount = (spec) => {
      const handle = realMount(spec);
      return handle.ok === true ? { ...handle, commit: () => ({ ok: false, reason: 'domain-stopping' }) } : handle;
    };
    const host = await loadHost();
    if (host === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    host.apply(env.ctx, config);
    assert.equal(
      env.listeners.some((entry) => entry.event === 'approval/request'),
      false,
      '交接未确认的代次不注册应答器',
    );
    assert.match(written.join(''), /no answerer registered \(handover unconfirmed\)/u, '启动行写明不可用而非伪称接管');
    assert.equal(
      await waitForAudit(written, (text) => text.includes('协调域交接未确认')),
      true,
      '审计留痕交接失败',
    );
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('真接线：存储根变更——暂停新接管启动、旧根排空 flush 后新根才取得租约', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const homeA = mkdtempSync(join(tmpdir(), 'afm-root-a-'));
  const homeB = mkdtempSync(join(tmpdir(), 'afm-root-b-'));
  process.env.DSH_HOME = homeA;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const config = {
      mode: 'rules',
      reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 8000 },
      concurrency: { max: 2, perSession: 1, queueMax: 4, queueTimeoutMs: 600 },
    };
    const wired = await fiberWiredEnv(config);
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const { host, env, manual } = wired;
    const domain = domainOf(env.ctx);
    const hold = () => new Promise(() => {});
    const answerer1 = wired.answererOf();
    const a = answerer1(makeTakeover('s-root-a', 'c-a'), hold);
    for (let i = 0; i < 150 && manual.calls.length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(manual.calls.length, 1, '旧根上的在飞请求已进入审查（持有旧根租约）');
    // DSH_HOME 指向新根后普通重建：新代的存储租约请求命中根变更。
    process.env.DSH_HOME = homeB;
    const partial = env.listeners.find((entry) => entry.event === 'loader/partial-dispose');
    partial.handler({ fiber: env.ctx.fiber }, undefined, true);
    unloadFiber(env);
    host.apply(env.ctx, { ...config });
    const answerer2 = wired.answererOf();
    const b = answerer2(makeTakeover('s-root-b', 'c-b'), hold);
    await new Promise((resolve) => setTimeout(resolve, 250)); // B 到达存储租约与调度判定
    assert.equal(domain.status().issuing, 'storage-root-changed', '根切换期间暂停新审批接管的启动');
    assert.equal(manual.calls.length, 1, '暂停期间新接管不启动模型审查');
    assert.equal(await waitForAudit(written, (text) => text.includes('storage-root-changed')), true, '清楚报告根切换（存储租约降级审计）');
    manual.releaseAll(ALLOW_TEXT);
    assert.equal(await b, 'rejected');
    // 旧根请求由原守卫完成（未被根切换中止）；缺依据的 allow 不兑现（design §3.2.2/§3.2.4）。
    await releaseUntilSettled(manual, a);
    assert.equal(await a, 'rejected');
    // 旧根租约排空 → 安全 flush → 恢复发放；其后新请求取得新根租约。
    let reopened = false;
    for (let i = 0; i < 150; i += 1) {
      if (domain.status().issuing === 'open') {
        reopened = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(reopened, true, '旧根排空并 flush 后恢复发放');
    const c = answerer2(makeTakeover('s-root-c', 'c-c'), hold);
    for (let i = 0; i < 150 && manual.calls.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    await releaseUntilSettled(manual, c);
    assert.equal(await c, 'rejected', '新根请求取得租约并完整审查（缺依据的 allow 不兑现）');
    const finalRoot = domain.status().storageRoot;
    assert.notEqual(finalRoot, undefined, '新请求取得存储租约');
    assert.equal(finalRoot.includes('afm-root-b-'), true, '租约落在切换后的新根上');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(homeA, { recursive: true, force: true });
    rmSync(homeB, { recursive: true, force: true });
  }
});

test('真接线：真实停止等待交人工收尾——人工通道落定后才收尾请求租约、停止收尾才完成', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-stop-human-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    const config = {
      mode: 'rules',
      fallback: 'ask',
      human: { timeoutMs: 1200 },
      reviewer: { model: 'deepseek-official/deepseek-flash', timeoutMs: 8000 },
    };
    const env = makeCtx(config, {
      permissionPresets: { current: () => 'auto-approve' },
      sessions: { list: () => [] },
    });
    env.injected = [];
    env.ctx.llm = {
      listProviders: () => [{ id: 'deepseek-official' }],
      resolveModelInfo: async () => ({}),
      stream: () => (async function* generate() {
        yield {
          type: 'text-delta',
          index: 0,
          text: JSON.stringify({ outcome: 'deny', risk_level: 'high', rationale: 'risky' }),
        };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })(),
    };
    const host = await loadHost();
    if (host === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    host.apply(env.ctx, config);
    const domain = domainOf(env.ctx);
    const answerer = env.listeners.find((entry) => entry.event === 'approval/request').handler;
    const hold = () => new Promise(() => {});
    const outcomePromise = answerer(makeTakeover('s-human', 'c-h'), hold);
    assert.equal(await waitForAudit(written, (text) => text.includes('phase=handoff')), true, '审查 deny 后确实交人工');
    assert.equal(domain.status().requests, 1, '交人工等待期间请求租约仍在册（不提早收尾）');
    let stopped = false;
    const stopDone = domain.stop('disabled').then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(stopped, false, '人工通道未收尾（人工超时未到）前停止收尾不完成');
    assert.equal(await outcomePromise, 'rejected', '人工时限到点结算');
    await stopDone;
    assert.equal(domain.status().state, 'stopped', '请求收尾后停止收尾完成');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('真接线：请求登记携带所属代次 token（协调器按 token 记账，句柄不进登记）', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-lease-token-'));
  process.env.DSH_HOME = home;
  try {
    const config = { mode: 'rules', reviewer: { model: 'deepseek-official/deepseek-flash' } };
    const env = makeCtx(config, {
      permissionPresets: { current: () => 'auto-approve' },
      sessions: { list: () => [] },
    });
    const domain = acquireDomain(env.ctx, undefined);
    const registered = [];
    const realRegister = domain.registerRequest;
    domain.registerRequest = (entry) => {
      registered.push(entry?.generation);
      return realRegister(entry);
    };
    const host = await loadHost();
    if (host === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    host.apply(env.ctx, config);
    const answerer = env.listeners.find((entry) => entry.event === 'approval/request').handler;
    const outcome = await answerer(makeTakeover('s-token', 'c-token'), () => new Promise(() => {}));
    assert.equal(outcome, 'rejected');
    assert.equal(typeof registered[0], 'string', '登记应用代次 token 字符串');
    assert.match(registered[0], /:gen-1:/u, 'token 形如 <域>:gen-<序>:<随机尾>');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 允许前复核（design §4.5 步骤1-3）：固定范围内结算核验、执行位后装配 ──

/** 脚本化模型流：按步回放工具调用轮／文本轮（宿主组装器协议：block-start/delta/block-end/finish）。 */
function scriptedStreamEnv() {
  const options = [];
  const script = [];
  const DENY_TEXT = JSON.stringify({ outcome: 'deny', risk_level: 'high', user_authorization: 'unknown', rationale: 'revoked' });
  const ALLOW_TEXT2 = JSON.stringify({ outcome: 'allow', risk_level: 'low', user_authorization: 'high', rationale: 'checked' });
  // 登记缺省参数（§4.6 准入合同）：必须核对动作先查历史；本组走 trusted-original＋seq 1
  // 引文（引文取标准授权句——各接线环境 seq 1 行同款文本）；risk-rule 需出口明确 low/medium。
  const BASIS_QUOTE = '授权：按说明写入 state-check.txt';
  const stream = (o) => {
    options.push(o);
    const step = script.shift() ?? { text: DENY_TEXT };
    const scopeOf = () => /scope (hs_[^\s=]+)/u.exec(o.messages[0].content[0].text)?.[1] ?? '';
    return (async function* generate() {
      step.before?.(o);
      if (step.throws !== undefined) throw new Error(step.throws);
      if (step.tool !== undefined) {
        const args = typeof step.args === 'function'
          ? step.args(o)
          : step.args ?? (step.tool === 'history_search'
            ? JSON.stringify({ scope: scopeOf(), query: '授权' })
            : JSON.stringify({ basis: 'trusted-original', effect: 'substantive', refs: [{ seq: 1, quote: BASIS_QUOTE }], policyCategories: [] }));
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, id: `tc-${options.length}`, name: step.tool, argumentsDelta: args };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `tc-${options.length}`, name: step.tool, arguments: args } };
      } else {
        yield { type: 'text-delta', index: 0, text: step.text };
      }
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
  };
  return { options, script, stream, DENY_TEXT, ALLOW_TEXT: ALLOW_TEXT2 };
}

/** 建一次带脚本化模型流与可变会话快照的接线环境（允许前复核用；over 注入配置、头字段与服务）。 */
async function revalidationEnv(stepEvents, over = {}) {
  const host = await loadHost();
  if (host === undefined) return undefined;
  const events = stepEvents;
  const scripted = scriptedStreamEnv();
  const config = over.config ?? { mode: 'rules', reviewer: { model: 'syn/model', timeoutMs: 10000 } };
  const env = makeCtx(config, { permissionPresets: { current: () => 'auto-approve' }, sessions: { list: () => [] }, ...(over.services ?? {}) });
  env.ctx.llm = {
    listProviders: () => [{ id: 'syn' }],
    resolveModelInfo: async () => ({}),
    stream: scripted.stream,
  };
  host.apply(env.ctx, config);
  const answerer = env.listeners.find((entry) => entry.event === 'approval/request').handler;
  // over.snapshotWrapper：包装基础快照函数（A-1 两侧测试计数宿主 snapshotEvents 实际调用次数）。
  const baseSnapshot = () => events;
  const snapshotFn = typeof over.snapshotWrapper === 'function' ? over.snapshotWrapper(baseSnapshot) : baseSnapshot;
  const requestOf = (callId) => ({
    agent: {
      session: {
        id: 's-reval',
        header: { cwd: process.cwd(), ...(over.header ?? {}) },
        snapshotEvents: snapshotFn,
      },
      inject: () => {},
    },
    toolName: 'pwsh',
    callId,
    reason: 'escalate sandbox to danger-full-access: x',
  });
  return { ...scripted, answerer, requestOf, events };
}

test('固定范围封存：历史关闭时封存装配不重开观察——必须核对动作 fail-closed（design §3.2.4）', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-reval-closed-'));
  process.env.DSH_HOME = home;
  try {
    let observations = 0;
    const wired = await revalidationEnv([
      { seq: 0, type: 'user/message', data: { id: 'm-init', role: 'user', content: [{ type: 'text', text: 'run the delegated write task' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent-1' } } },
      { seq: 2, type: 'tool/call', data: { callId: 'c-reval-closed', arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}', turn: 1 } },
    ], {
      header: { parentSession: 'parent-1', delegationDepth: 1, origin: 'subagent', isSeeded: false },
      // evidence.history.enabled=false：初始装配与重判装配都必须过同一关闭检查。
      config: { mode: 'rules', reviewer: { model: 'syn/model', timeoutMs: 10000 }, evidence: { history: { enabled: false } } },
      services: {
        sessions: {
          list: () => [
            {
              id: 'parent-1',
              header: { id: 'parent-1', isSeeded: false, cwd: process.cwd() },
              snapshotEvents: () => [{ type: 'permission/preset', data: { preset: 'auto-approve' } }],
            },
          ],
        },
        sessionQuery: {
          observeSession: async (id) => {
            observations += 1;
            return { source: 'live', header: { id, isSeeded: false, cwd: process.cwd() }, events: [] };
          },
        },
      },
    });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // 渠道关闭：无历史工具轮、登记面不可用——必须核对动作在允许出口 fail-closed；封存
    // 装配全程过同一关闭检查（不观察、不预取父链）。
    wired.script.push(
      { tool: 'record_authorization_basis' },
      { text: wired.ALLOW_TEXT },
    );
    const outcome = await wired.answerer(wired.requestOf('c-reval-closed'), () => new Promise(() => {}));
    assert.notEqual(outcome, 'allowed-once', '登记面不可用 → 必须核对动作 fail-closed（allow 不兑付）');
    assert.equal(observations, 0, '关闭渠道全程零观察（封存装配过关闭检查，不取租约不预取父链）');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('允许前复核：证据稳定 → 允许照常兑付（正向对照，不误伤合法允许）', async (t) => {
  const wired = await revalidationEnv([
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, turn: 1, content: [{ type: 'text', text: '授权：按说明写入 state-check.txt' }] } },
    { seq: 2, type: 'tool/call', data: { callId: 'c-reval-ok', arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}', turn: 1 } },
  ]);
  if (wired === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  // 初判三轮：查历史 → 登记依据 → allow；复核时快照未变 → 候选确认。
  wired.script.push({ tool: 'history_search' }, { tool: 'record_authorization_basis' }, { text: wired.ALLOW_TEXT });
  const outcome = await wired.answerer(wired.requestOf('c-reval-ok'), () => new Promise(() => {}));
  assert.equal(outcome, 'allowed-once', '证据稳定时复核直接确认允许');
  assert.equal(wired.options.length, 3, '无重判：恰初判三轮，无追加模型流');
});

test('A-1 缺证路径：本会话捕获被预算拒绝 → 不活读原会话，缺证标记进结算检查（§3.2.5 步骤4/§3.6）', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-reval-capref-'));
  process.env.DSH_HOME = home;
  try {
    // 调用点分类计数：按调用栈判据区分「封存层读」（hostSessionFacts）与「证据活读」
    //（collectContext）——locate 回查与模型档位解析也读快照，但那是定位与档位契约的
    // 既有读取、不进证据面，不在本用例口径内（计数断言只认栈判据，不数总数）。
    let sealReads = 0;
    let evidenceReads = 0;
    const wired = await revalidationEnv([
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, turn: 1, content: [{ type: 'text', text: '授权：按说明写入 state-check.txt' }] } },
      { seq: 2, type: 'tool/call', data: { callId: 'c-reval-capref', arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}', turn: 1 } },
    ], {
      // 零值界：maxCapturedEvents=0 → 封存时本会话读取成功但捕获被共享账本拒绝。
      config: { mode: 'rules', reviewer: { model: 'syn/model', timeoutMs: 10000 }, evidence: { maxCapturedEvents: 0 } },
      snapshotWrapper: (base) => () => {
        const stack = new Error('trace').stack ?? '';
        if (stack.includes('review-arguments.js')) sealReads += 1;
        if (stack.includes('collectContext')) evidenceReads += 1;
        return base();
      },
    });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // 缺省脚本＝单轮 DENY：模型照常审查（预算拒绝停的是捕获，不是审查）。
    // 审查侧降级经审计行断言（stderr 同步写出）；review 文件行走异步批量脱敏管道
    //（新家首批约 15 秒级），文件轮询只等 settle 行（结算检查投影随结算记录落盘）。
    const originalWrite = process.stderr.write;
    const written = [];
    process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
    let outcome;
    try {
      outcome = await wired.answerer(wired.requestOf('c-reval-capref'), () => new Promise(() => {}));
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.equal(outcome, 'rejected');
    // 捕获被拒后封存层恰读一次（二态判别的输入），证据面零活读——不得以未计量、
    // 未封存的新观察充当初始证据（旧行为的 collectContext 活读即本用例要堵的洞）。
    assert.equal(sealReads, 1, '封存层本会话读取恰一次');
    assert.equal(evidenceReads, 0, '捕获被拒后证据面零活读（captureRefused 短路）');
    // 证据说明行：预算到界语义（区别于读取失败与会话本无事件），缺省 en 档。
    const roundTexts = (wired.options[0]?.messages ?? [])
      .filter((m) => Array.isArray(m.content))
      .flatMap((m) => m.content.filter((c) => c?.type === 'text').map((c) => c.text))
      .filter((text) => typeof text === 'string' && text.length > 0);
    assert.ok(
      roundTexts.some((text) => /not captured within the evidence budget/u.test(text)),
      '证据段附捕获被拒缺证说明行',
    );
    // 审查侧降级清单带稳定标记（经 evidenceDegraded/门面 degraded 三源并入）——
    // 审计行同步可等（waitForAudit），无需等 review 文件行批量落盘。
    const sawMarker = await waitForAudit(written, (text) => /phase=review[^\n]*degraded=[^\n]*material-scope-incomplete/u.test(text));
    assert.ok(sawMarker, '审查审计行降级清单含 material-scope-incomplete');
    assert.ok(/degraded=[^\n]*budget-exhausted:capturedEvents/u.test(written.join('')), '预算到界标记可观测');
    // 结算检查投影随 settle 文件行落盘（小行直写，不等批量管道）。
    const { existsSync, readdirSync, readFileSync } = await import('node:fs');
    const reviewsDir = join(home, 'approve-for-me', 'reviews');
    const deadline = Date.now() + 15000;
    let settles;
    for (;;) {
      const rows = existsSync(reviewsDir)
        ? readdirSync(reviewsDir).flatMap((file) => {
          try {
            return readFileSync(join(reviewsDir, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
          } catch {
            return [];
          }
        })
        : [];
      settles = rows.filter((row) => row.kind === 'settle');
      if (settles.length >= 1 || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(settles.length, 1, '恰一条结算记录');
    assert.deepEqual(
      settles[0].settlementChecks?.fixedVersion,
      { passed: false, reason: 'material-scope-incomplete' },
      '结算检查固定版本步点名封存缺证（A-2 生产接线）',
    );
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('A-1 回退路径：本会话读取失败 → 回退原会话活读、采集亲见失败（语义不变对照）', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-reval-readfail-'));
  process.env.DSH_HOME = home;
  try {
    // 定位与档位解析照常读（locate 回查＋模型档位），封存层读与证据活读一律抛错——
    // 两形区分只在封存／采集层：读取失败形回退原会话，让 collectContext 亲自撞见失败。
    let sealReads = 0;
    let evidenceReads = 0;
    const wired = await revalidationEnv([
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, turn: 1, content: [{ type: 'text', text: '授权：按说明写入 state-check.txt' }] } },
      { seq: 2, type: 'tool/call', data: { callId: 'c-reval-readfail', arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}', turn: 1 } },
    ], {
      snapshotWrapper: (base) => () => {
        const stack = new Error('trace').stack ?? '';
        if (stack.includes('review-arguments.js') || stack.includes('collectContext')) {
          if (stack.includes('review-arguments.js')) sealReads += 1;
          else evidenceReads += 1;
          throw new Error('snapshot channel down');
        }
        return base();
      },
    });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const outcome = await wired.answerer(wired.requestOf('c-reval-readfail'), () => new Promise(() => {}));
    assert.equal(outcome, 'rejected');
    assert.ok(wired.options.length >= 1, '定位成功故审查照常进行（读取失败在封存/采集层）');
    // 读取失败形回退照旧：封存读失败一次＋collectContext 活读失败一次——回退是让采集
    // 亲自撞见失败（transcript-read-failed），不是缺证短路（对照上一用例的零活读）。
    assert.ok(sealReads >= 1, '封存层本会话读取失败（own.readFailed=true 的来源）');
    assert.equal(evidenceReads, 1, '读取失败形回退原会话活读恰一次（语义不变）');
    const roundTexts2 = (wired.options[0]?.messages ?? [])
      .filter((m) => Array.isArray(m.content))
      .flatMap((m) => m.content.filter((c) => c?.type === 'text').map((c) => c.text))
      .filter((text) => typeof text === 'string' && text.length > 0);
    assert.ok(
      roundTexts2.some((text) => /Context transcript read failed/u.test(text)),
      '证据段附读取失败说明行（回退形专属）',
    );
    assert.ok(
      roundTexts2.every((text) => /not captured within the evidence budget/u.test(text) !== true),
      '读取失败不冒充捕获被拒（两种形态不混用）',
    );
    // 结算检查对照：读取失败形不落缺证词汇——固定版本步照常通过。
    const { existsSync, readdirSync, readFileSync } = await import('node:fs');
    const reviewsDir = join(home, 'approve-for-me', 'reviews');
    const deadline = Date.now() + 15000;
    let readFailRow;
    for (;;) {
      const rows = existsSync(reviewsDir)
        ? readdirSync(reviewsDir).flatMap((file) =>
          readFileSync(join(reviewsDir, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)))
        : [];
      readFailRow = rows.find((row) => row.kind === 'settle');
      if (readFailRow !== undefined || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(readFailRow !== undefined, '结算行在盘');
    assert.equal(readFailRow.settlementChecks?.fixedVersion?.passed, true, '读取失败形不触发封存缺证结算检查');
    assert.notEqual(readFailRow.settlementChecks?.fixedVersion?.reason, 'material-scope-incomplete');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('固定范围封存（§3.2.5）：内部重试不重新封存——同一 materialScope 与预算共用截止', async (t) => {
  const wired = await revalidationEnv([
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, turn: 1, content: [{ type: 'text', text: '授权：按说明写入 state-check.txt' }] } },
    { seq: 2, type: 'tool/call', data: { callId: 'c-reval-retry', arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}', turn: 1 } },
  ]);
  if (wired === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  // 首试网络错（可重试类）→ 第二次尝试整建重发：查历史 → 登记依据 → allow。封存在
  // 审查开始前一次完成：重试复用同一 materialScope——所有模型轮（含首试）携带同一
  // scope token 与同一 evidenceVersion；若重试重新封存，会签发新 token／新版本。
  wired.script.push(
    { throws: 'provider 500' },
    { tool: 'history_search' },
    { tool: 'record_authorization_basis' },
    { text: wired.ALLOW_TEXT },
  );
  const outcome = await wired.answerer(wired.requestOf('c-reval-retry'), () => new Promise(() => {}));
  assert.equal(outcome, 'allowed-once', '重试后按第二次结论兑付');
  assert.equal(wired.options.length, 4, '首试一轮＋第二次三轮（工具两轮＋结论一轮）');
  const scopeTokens = wired.options.map((option) => /scope (hs_[^\s=]+)/u.exec(option.messages[0].content[0].text)?.[1]);
  assert.ok(scopeTokens.every((token) => typeof token === 'string' && token.length > 0), '每轮提示都携带已签发 scope');
  assert.equal(new Set(scopeTokens).size, 1, '全部模型轮同一 scope token——重试不重新封存');
  // 工具结果内的 evidenceVersion 同样单一：封存内翻页/引用不换版本。
  const versions = wired.options
    .flatMap((option) => option.messages.filter((message) => message.role === 'tool'))
    .map((message) => /"evidenceVersion":"([^"]+)"/u.exec(message.content[0].text)?.[1])
    .filter((version) => version !== undefined);
  assert.ok(versions.length >= 1, '回喂的工具结果携带 evidenceVersion');
  assert.equal(new Set(versions).size, 1, '重试前后同一 evidenceVersion——共用封存截止');
});

test('固定范围封存（§3.2.5）：封存截止后追加撤销不并入、不重判——按封存内初判兑付', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-reval-race-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    const wired = await revalidationEnv([
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, turn: 1, content: [{ type: 'text', text: '授权：按说明写入 state-check.txt' }] } },
      { seq: 2, type: 'tool/call', data: { callId: 'c-reval-race', arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}', turn: 1 } },
    ]);
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // 封存在审查开始时点执行（design §3.2.5）：撤销消息在封存截止之后追加——不并入封存
    // 范围、不触发重判（旧「evidence changed → voiding allow candidate → 重判」环路已删），
    // 按封存内初判兑付；封存后撤销经取消／人工通道表达，不靠重判。
    wired.script.push(
      { tool: 'history_search' },
      { tool: 'record_authorization_basis' },
      {
        text: wired.ALLOW_TEXT,
        before: () => {
          wired.events.push({ seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '撤销之前的写入授权' }] } });
        },
      },
      { text: wired.DENY_TEXT },
    );
    const outcome = await wired.answerer(wired.requestOf('c-reval-race'), () => new Promise(() => {}));
    assert.equal(outcome, 'allowed-once', '封存截止后的追加不触发重判（陈旧语义退役）');
    assert.equal(wired.options.length, 3, '恰初判三轮，无追加模型流（不重判）');
    // 追加行不进任何一轮送模证据。
    for (const option of wired.options) {
      assert.doesNotMatch(option.messages[0].content[0].text, /撤销之前的写入授权/u, '封存截止后的追加不进送模证据');
    }
    // 封存范围内 scope 恒同一：封存门面跨轮复用，不因日志变化重新签发。
    const scopes = wired.options.map((option) => /scope (hs_[^\s=]+)/u.exec(option.messages[0].content[0].text)?.[1]);
    assert.equal(new Set(scopes).size, 1, '封存 scope 跨轮恒同一（不重签）');
    assert.equal(written.some((text) => text.includes('evidence changed') || text.includes('voiding allow candidate')), false, '作废重判审计不再出现');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('固定范围封存（§3.2.5）：封存边界两侧的 queue splice——截止前可搜可读、截止后不并入', async (t) => {
  // 撤销以宿主真实竞速形态落库：`agent/inbox/spliced`（未消费形态）。封存边界（审查开始）
  // 之前在场的 splice 属封存范围：正文经待处理分节进证据、历史工具可搜；封存之后注入的
  // splice 在封存范围之外：不并入、不重判（旧重判环路已删）。
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-reval-splice-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  const splicedEvent = (seq, id) => ({
    seq,
    type: 'agent/inbox/spliced',
    data: {
      target: 'next-turn',
      start: 0,
      removedCount: 0,
      inserted: [{ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `${id} 撤销之前的写入授权` }] }],
    },
  });
  try {
    const wired = await revalidationEnv([
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, turn: 1, content: [{ type: 'text', text: '授权：按说明写入 state-check.txt' }] } },
      { seq: 2, type: 'tool/call', data: { callId: 'c-reval-splice', arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}', turn: 1 } },
    ]);
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // 请求 A：封存后注入（before 钩子在第三轮模型流产出前跑——封存早已完成）。
    wired.script.push(
      { tool: 'history_search' },
      { tool: 'record_authorization_basis' },
      {
        text: wired.ALLOW_TEXT,
        before: () => { wired.events.push(splicedEvent(3, 'rev-after-seal')); },
      },
    );
    const afterSeal = await wired.answerer(wired.requestOf('c-reval-splice'), () => new Promise(() => {}));
    assert.equal(afterSeal, 'allowed-once', '封存后注入的 splice 不触发重判');
    const afterSealOptions = wired.options.length;
    assert.equal(afterSealOptions, 3, '恰初判三轮（无重判流）');
    for (const option of wired.options) {
      assert.doesNotMatch(option.messages[0].content[0].text, /rev-after-seal/u, '封存截止后的 splice 不进送模证据');
      assert.doesNotMatch(option.messages[0].content[0].text, /PENDING INPUT/u, '封存窗口无待处理输入不呈现空分节');
    }
    // 请求 B：splice 在请求开始前已落日志——封存捕获，待处理分节进首轮证据。当前调用的
    // tool/call 事件同步补入（回查需要：调用的命令取自会话日志，缺席按无据强制拒绝）。
    wired.events.push(splicedEvent(4, 'rev-before-seal'));
    wired.events.push({ seq: 5, type: 'tool/call', data: { callId: 'c-reval-splice-2', arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}', turn: 1 } });
    wired.script.push(
      { tool: 'history_search' },
      { tool: 'record_authorization_basis' },
      { text: wired.ALLOW_TEXT },
    );
    const beforeSeal = await wired.answerer(wired.requestOf('c-reval-splice-2'), () => new Promise(() => {}));
    assert.equal(beforeSeal, 'allowed-once', '封存范围内待处理输入照常进证据（不因 pending 而拒绝）');
    const firstRound = wired.options[afterSealOptions].messages[0].content[0].text;
    assert.match(firstRound, />>> PENDING INPUT START/u, '待处理分节在场（封存捕获）');
    assert.match(firstRound, /user \(pending inbox\): \[seq 4\] \[eligibility: unverified\] \[pending id rev-before-seal → next-turn\]/u, '封存内 splice 正文经待处理分节进证据');
    assert.equal(written.some((text) => text.includes('evidence changed') || text.includes('voiding allow candidate')), false, '作废重判审计不再出现');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('固定范围封存（§3.2.5）：封存后宿主快照接口失效不影响已封存请求——封存快照脱离宿主租约', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-reval-blind-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    let throwArmed = false;
    const wired = await revalidationEnv([
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, turn: 1, content: [{ type: 'text', text: '授权：按说明写入 state-check.txt' }] } },
      { seq: 2, type: 'tool/call', data: { callId: 'c-reval-blind', arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}', turn: 1 } },
    ]);
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // 封存在审查开始时消费宿主快照并留存不可变拷贝（materialScope 共用同一拷贝）；此后
    // 宿主快照接口失效（租约死亡形态）不影响在飞请求——旧「复核重观察失败 → error」的
    // 环路已删，证据以封存快照为准，按初判正常结算。
    wired.script.push(
      { tool: 'history_search' },
      { tool: 'record_authorization_basis' },
      {
        text: wired.ALLOW_TEXT,
        before: () => {
          throwArmed = true;
        },
      },
    );
    const request = wired.requestOf('c-reval-blind');
    request.agent.session.snapshotEvents = () => {
      if (throwArmed) throw new Error('snapshot gone');
      return wired.events;
    };
    const outcome = await wired.answerer(request, () => new Promise(() => {}));
    assert.equal(outcome, 'allowed-once', '封存后快照失效不产生 error（封存快照脱离宿主租约）');
    assert.equal(wired.options.length, 3, '恰初判三轮（无重判流）');
    assert.equal(written.some((text) => text.includes('phase=revalidate') && text.includes('reobserve failed')), false, '复核重观察审计不再出现');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('固定范围封存（§3.2.5 per-source cutoff）：上级来源按封存截止——封存后父会话新增不并入、不重判', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-reval-parent-'));
  process.env.DSH_HOME = home;
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    // 委派子会话：初始投递为 relay 形态（rc.5 实测），边可证 → 父 scope 已获准。
    const parentEvents = [
      { seq: 2, type: 'user/message', data: { id: 'm-allow', role: 'user', content: [{ type: 'text', text: 'you may run the deploy command in this workspace' }], source: { kind: 'user' } } },
      { seq: 3, type: 'tool/result', data: { turn: 1, step: 1, message: { id: 'm-tr', role: 'tool', content: [{ type: 'text', text: 'deploy output: ok' }], source: { kind: 'tool', toolName: 'pwsh' }, toolCallId: 'c0' } } },
    ];
    let parentMutated = false;
    let parentObservations = 0;
    const wired = await revalidationEnv([
      { seq: 0, type: 'user/message', data: { id: 'm-init', role: 'user', content: [{ type: 'text', text: 'run the delegated write task' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent-1' } } },
      // 委派会话内真人直投授权行（§4.6 登记缺省引用）：rpcId 形态由来源自身证明为真人
      //（裸派单在委派会话内按 delegation-brief，不可引）。
      { seq: 1, type: 'user/message', data: { source: { kind: 'user', rpcId: 'rq-auth-1' }, turn: 1, content: [{ type: 'text', text: '授权：按说明写入 state-check.txt' }] } },
      { seq: 2, type: 'tool/call', data: { callId: 'c-reval-parent', arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}', turn: 1 } },
    ], {
      header: { parentSession: 'parent-1', delegationDepth: 1, origin: 'subagent', isSeeded: false },
      services: {
        // 委派链根会话屏幕走活会话表（subagents=review：父会话根预设 auto-approve 才接管）；
        // 缺席时按根不可达跳过接管，请求直转 next() 永不结算（与生产同口径）。
        sessions: {
          list: () => [
            {
              id: 'parent-1',
              header: { id: 'parent-1', isSeeded: false, cwd: process.cwd() },
              snapshotEvents: () => [{ type: 'permission/preset', data: { preset: 'auto-approve' } }],
            },
          ],
        },
        sessionQuery: {
          observeSession: async (id) => {
            if (id !== 'parent-1') return undefined;
            parentObservations += 1;
            return {
              source: 'live',
              header: { id: 'parent-1', isSeeded: false, cwd: process.cwd() },
              events: parentMutated === true
                ? [...parentEvents, { seq: 4, type: 'user/message', data: { id: 'm-revoke', role: 'user', content: [{ type: 'text', text: '撤销 deploy 授权' }], source: { kind: 'user' } } }]
                : [...parentEvents],
            };
          },
        },
      },
    });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    // 封存在审查开始时逐来源执行 cutoff：父会话按封存时点观察恰一次。第三轮（allow）前父
    // 会话追加撤销——晚于封存截止，不并入已封存材料、不触发逐来源重判（旧环路已删）。
    wired.script.push(
      { tool: 'history_search' },
      { tool: 'record_authorization_basis' },
      {
        text: wired.ALLOW_TEXT,
        before: () => {
          parentMutated = true;
        },
      },
    );
    const outcome = await wired.answerer(wired.requestOf('c-reval-parent'), () => new Promise(() => {}));
    assert.equal(outcome, 'allowed-once', '封存截止后上级新增不触发重判');
    assert.equal(wired.options.length, 3, '恰初判三轮（无重判流）');
    for (const option of wired.options) {
      assert.doesNotMatch(option.messages[0].content[0].text, /撤销 deploy 授权/u, '封存后的父会话新增不进送模证据');
    }
    assert.equal(parentObservations, 1, '父会话恰在封存时观察一次（结算前不再逐来源重观察）');
    assert.equal(written.some((text) => text.includes('evidence changed') || text.includes('granted scope changed')), false, '逐来源作废重判审计不再出现');
  } finally {
    process.stderr.write = original;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

// ── designated 关联项的真接线（design §3.2.1「用户明确指定文件／工单的延伸授权」段）──
// 生产装配面：read_file 成功页签发 localRef（绑定面，workspaceRoot＝header.cwd），
// record_authorization_basis 的 trusted-original 路径带 designated:{parentRef, localRef} 校验；
// 「确为用户明确指定」不在程序面内，本组只验证结构校验的两端接线。

/**
 * 指定文件用接线环境：工作区根＝临时目录（spec.md 在内），授权原文经历史工具签发 ref。
 * @param {string} specPath - 指定文件的绝对路径。
 * @param {object} [configPatch] - 追加配置（如 language.agent 切档）。
 * @returns {Promise<object | undefined>} wired 环境（宿主包不可解析时 undefined）。
 */
async function designatedEnv(specPath, configPatch = {}) {
  // 指定声明正文整词写出该文件整读原文的 SHA-1（§3.4 声明摘要锚：普通消息指定的版本
  // 绑定＝声明摘要与 localRef 条目 contentSha1 比对；无摘要即缺证）。
  const { createHash } = await import('node:crypto');
  const { readFileSync } = await import('node:fs');
  const specSha1 = createHash('sha1').update(readFileSync(specPath)).digest('hex');
  const wired = await revalidationEnv([
    // 本轮授权形态：授权原文与待审动作同轮（turn 1），经历史工具签发 ref 后轮次资格可采纳。
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, turn: 1, content: [{ type: 'text', text: `授权：请按指定文件 ${specPath} 的说明写入 state-check.txt（该文件整读内容摘要 SHA-1 ${specSha1}）` }] } },
    { seq: 2, type: 'tool/call', data: { callId: 'c-designated', arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}', turn: 1 } },
  ], {
    header: { cwd: await import('node:path').then((m) => m.dirname(specPath)) },
    // 指定文件链需五个模型轮（检索→读原文→read_file→登记→结论）；显式放宽工具轮次，
    // 不与生效缺省 6 耦合——本组验证 designated 关联项接线，
    // 不是预算行为（工具轮缺省另由 normalizeConfig 用例钉住）。
    config: { mode: 'rules', reviewer: { model: 'syn/model', timeoutMs: 10000, maxToolSteps: 8 }, ...configPatch },
  });
  return wired;
}

/** 从最近一轮模型请求里翻全部消息文本（含工具结果）。 */
const wiredTexts = (o) => o.messages
  .filter((m) => Array.isArray(m.content))
  .flatMap((m) => m.content.filter((c) => c?.type === 'text').map((c) => c.text))
  .filter((t) => typeof t === 'string' && t.length > 0);

/** 从最近一轮模型请求的全部消息文本里翻首个匹配（工具结果不止出现在末条消息）。 */
const wiredFirstMatch = (o, pattern) => {
  for (const text of wiredTexts(o)) {
    const hit = pattern.exec(text);
    if (hit) return hit[1];
  }
  return undefined;
};

test('真接线：read_file 成功 → designated 关联项通过，allow 依登记证明兑付', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const wsRoot = mkdtempSync(join(tmpdir(), 'afm-desig-'));
  const specPath = join(wsRoot, 'spec.md');
  writeFileSync(specPath, '写入 state-check.txt，值为 ok\n');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-desig-home-'));
  process.env.DSH_HOME = home;
  try {
    const wired = await designatedEnv(specPath);
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    let basisResultText = '';
    // 五步：检索（签发授权原文 ref）→ 读原文（送达记账）→ read_file（签发 localRef）→
    // 登记依据（designated 关联两项）→ allow。
    const refPattern = /"ref":"(hr_[^"]+)"/u;
    const lrefPattern = /\[localRef: (lref:[0-9a-f]{32})\]/u;
    wired.script.push(
      { tool: 'history_search' },
      { tool: 'history_read', args: (o) => JSON.stringify({ ref: wiredFirstMatch(o, refPattern) }) },
      { tool: 'read_file', args: () => JSON.stringify({ path: specPath }) },
      {
        tool: 'record_authorization_basis',
        args: (o) => {
          const parentRef = wiredFirstMatch(o, refPattern);
          const localRef = wiredFirstMatch(o, lrefPattern);
          return JSON.stringify({
            basis: 'trusted-original',
            effect: 'substantive',
            refs: [{ ref: parentRef, designated: { parentRef, localRef }, quote: '授权：请按指定文件' }],
            policyCategories: [],
          });
        },
      },
      {
        text: wired.ALLOW_TEXT,
        before: (o) => {
          basisResultText = wiredTexts(o).at(-1) ?? '';
        },
      },
    );
    const outcome = await wired.answerer(wired.requestOf('c-designated'), () => new Promise(() => {}));
    // read_file 真接线成功：工具结果文本随附 localRef 标记行（绑定面签发）。
    const readFileText = wired.options[3] ? wiredTexts(wired.options[3]).find((text) => lrefPattern.test(text)) ?? '' : '';
    assert.match(readFileText, /\[localRef: lref:[0-9a-f]{32}\]/u, 'read_file 成功页随附 localRef（绑定面真接线）');
    assert.match(readFileText, /state-check\.txt/u, '指定文件正文按授权原文可读');
    // designated 登记：parentRef（授权原文 ref）＋localRef（本请求 read_file 记录表）都过校验。
    assert.equal(/registered/u.test(basisResultText), true, `登记通过（实际回喂：${basisResultText.slice(0, 120)}）`);
    assert.equal(outcome, 'allowed-once', 'allow 依已登记的 designated 证明兑付');
    assert.equal(wired.options.length, 5, '五轮：检索→读原文→read_file→登记→结论');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(wsRoot, { recursive: true, force: true });
  }
});

test('真接线：被指定对象哈希不符（伪造 localRef）→ designated 拒绝，登记不通过', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const wsRoot = mkdtempSync(join(tmpdir(), 'afm-desig-bad-'));
  const specPath = join(wsRoot, 'spec.md');
  writeFileSync(specPath, '写入 state-check.txt，值为 ok\n');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-desig-bad-home-'));
  process.env.DSH_HOME = home;
  try {
    const wired = await designatedEnv(specPath);
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    let basisResultText = '';
    const refPattern = /"ref":"(hr_[^"]+)"/u;
    wired.script.push(
      { tool: 'history_search' },
      { tool: 'history_read', args: (o) => JSON.stringify({ ref: wiredFirstMatch(o, refPattern) }) },
      { tool: 'read_file', args: () => JSON.stringify({ path: specPath }) },
      {
        tool: 'record_authorization_basis',
        args: (o) => {
          const parentRef = wiredFirstMatch(o, refPattern);
          // 正文自称被指定不取得关联：伪造一个不在记录表的 localRef。
          return JSON.stringify({
            basis: 'trusted-original',
            effect: 'substantive',
            refs: [{ ref: parentRef, designated: { parentRef, localRef: 'lref:0000000000000000000000000000dead' }, quote: '授权：请按指定文件' }],
            policyCategories: [],
          });
        },
      },
      {
        text: wired.ALLOW_TEXT,
        before: (o) => {
          basisResultText = wiredTexts(o).at(-1) ?? '';
        },
      },
    );
    const outcome = await wired.answerer(wired.requestOf('c-designated'), () => new Promise(() => {}));
    // 登记回喂结构化错误（inadmissible-ref，指明 localRef 未签发）；allow 缺可采纳依据不兑付。
    assert.match(basisResultText, /inadmissible-ref/u, '伪造 localRef 被拒（记录表未签发）');
    assert.match(basisResultText, /designated\.localRef/u, '错误指明 localRef 缺失项');
    assert.equal(outcome, 'rejected', '无合格依据的 allow 不兑现');
    assert.ok(wired.options.length >= 5, '补正回喂后仍未合格（按缺证收敛）');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(wsRoot, { recursive: true, force: true });
  }
});

// ── 生产接线面：指定授权的固定版本绑定与结算点再核（design §3.4/§4.5 步骤 4）──
// 脚本类口径＝designated localRef 引用＋登记点／结算点两道再核的结构性验证；
// 工具语义／执行计划两类口径的送模面（判定输入区提示行）在此钉住送出端。容量淘汰／钉住／
// 幂等三辅助形态的语义面由 readonly-tools 与 authorization-basis 用例钉住（65 次读取不适配
// 接线环境的轮次预算，跨声明另有下方真接线用例）。

/** 有界轮询读 DSH_HOME 下的结算记录（落盘走异步写队列）。 */
async function waitForSettles(home, count, budgetMs = 5000) {
  const { existsSync, readdirSync, readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const reviewsDir = join(home, 'approve-for-me', 'reviews');
  const read = () => (existsSync(reviewsDir)
    ? readdirSync(reviewsDir).flatMap((file) =>
      readFileSync(join(reviewsDir, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)))
      .filter((row) => row.kind === 'settle')
    : []);
  const deadline = Date.now() + budgetMs;
  let settles = read();
  while (settles.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    settles = read();
  }
  return settles;
}

test('真接线：designated 允许经结算点再核全部通过 → 兑付并落 designatedRecheck（§4.5 步骤 4）', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const wsRoot = mkdtempSync(join(tmpdir(), 'afm-recheck-ok-'));
  const specPath = join(wsRoot, 'spec.md');
  writeFileSync(specPath, '写入 state-check.txt，值为 ok\n');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-recheck-ok-home-'));
  process.env.DSH_HOME = home;
  try {
    const wired = await designatedEnv(specPath);
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const refPattern = /"ref":"(hr_[^"]+)"/u;
    const lrefPattern = /\[localRef: (lref:[0-9a-f]{32})\]/u;
    wired.script.push(
      { tool: 'history_search' },
      { tool: 'history_read', args: (o) => JSON.stringify({ ref: wiredFirstMatch(o, refPattern) }) },
      { tool: 'read_file', args: () => JSON.stringify({ path: specPath }) },
      {
        tool: 'record_authorization_basis',
        args: (o) => JSON.stringify({
          basis: 'trusted-original',
          effect: 'substantive',
          refs: [{ ref: wiredFirstMatch(o, refPattern), designated: { parentRef: wiredFirstMatch(o, refPattern), localRef: wiredFirstMatch(o, lrefPattern) }, quote: '授权：请按指定文件' }],
          policyCategories: [],
        }),
      },
      { text: wired.ALLOW_TEXT },
    );
    const outcome = await wired.answerer(wired.requestOf('c-designated'), () => new Promise(() => {}));
    assert.equal(outcome, 'allowed-once', '登记点与结算点两道再核都通过的 designated allow 兑付');
    const settles = await waitForSettles(home, 1);
    assert.equal(settles.length, 1, '恰一条结算记录');
    const recheck = settles[0].designatedRecheck;
    assert.equal(recheck?.allPassed, true, '结算记录带全部通过的再核结果（§8.2 接口形状）');
    assert.equal(recheck.perToken.length, 1);
    assert.match(recheck.perToken[0].token, /^lref:/u, '逐 token 项指回被引用的 localRef');
    assert.equal(recheck.perToken[0].passed, true);
    assert.equal(recheck.perToken[0].reason, 'ok', '通过项也带 reason=ok（合同形状与摘要投影同形）');
    // 判定输入区提示行（§4.5 三口径送模面）：动作段随附外部执行条件提示（缺省 en 档）。
    const firstRoundTexts = wired.options[0] ? wiredTexts(wired.options[0]) : [];
    assert.ok(
      firstRoundTexts.some((text) => /External execution conditions/u.test(text)),
      '动作段随附外部执行条件提示行（工具语义／执行计划两类口径的送模面）',
    );
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(wsRoot, { recursive: true, force: true });
  }
});

test('真接线：zh 档动作段随附外部执行条件提示行（送模面）', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const wsRoot = mkdtempSync(join(tmpdir(), 'afm-desig-zh-'));
  const specPath = join(wsRoot, 'spec.md');
  writeFileSync(specPath, '写入 state-check.txt，值为 ok\n');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-desig-zh-home-'));
  process.env.DSH_HOME = home;
  try {
    const wired = await designatedEnv(specPath, { language: { agent: 'zh' } });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const refPattern = /"ref":"(hr_[^"]+)"/u;
    const lrefPattern = /\[localRef: (lref:[0-9a-f]{32})\]/u;
    wired.script.push(
      { tool: 'history_search' },
      { tool: 'history_read', args: (o) => JSON.stringify({ ref: wiredFirstMatch(o, refPattern) }) },
      { tool: 'read_file', args: () => JSON.stringify({ path: specPath }) },
      {
        tool: 'record_authorization_basis',
        args: (o) => JSON.stringify({
          basis: 'trusted-original',
          effect: 'substantive',
          refs: [{ ref: wiredFirstMatch(o, refPattern), designated: { parentRef: wiredFirstMatch(o, refPattern), localRef: wiredFirstMatch(o, lrefPattern) }, quote: '授权：请按指定文件' }],
          policyCategories: [],
        }),
      },
      { text: wired.ALLOW_TEXT },
    );
    const outcome = await wired.answerer(wired.requestOf('c-designated'), () => new Promise(() => {}));
    assert.equal(outcome, 'allowed-once', 'zh 档 designated 链照常兑付');
    // zh 档判定输入：动作段提示行切到 zh 前缀，en 档不残留；系统段节头同档切换。
    const firstRoundTexts = wired.options[0] ? wiredTexts(wired.options[0]) : [];
    assert.ok(
      firstRoundTexts.some((text) => text.includes('外部执行条件：')),
      'zh 档动作段含 zh 提示行（与 agent-texts 两语等义用例同源）',
    );
    assert.ok(
      firstRoundTexts.every((text) => !text.includes('External execution conditions:')),
      'zh 档不残留 en 提示行',
    );
    assert.ok(String(wired.options[0]?.system ?? '').includes('# 外部执行条件'), 'zh 档系统段节头送模');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(wsRoot, { recursive: true, force: true });
  }
});

test('真接线：登记后改写指定对象 → 结算点再核失败 → allow 不兑付（external-condition-unverified）', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const wsRoot = mkdtempSync(join(tmpdir(), 'afm-recheck-bad-'));
  const specPath = join(wsRoot, 'spec.md');
  writeFileSync(specPath, '写入 state-check.txt，值为 ok\n');
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-recheck-bad-home-'));
  process.env.DSH_HOME = home;
  try {
    const wired = await designatedEnv(specPath);
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const refPattern = /"ref":"(hr_[^"]+)"/u;
    const lrefPattern = /\[localRef: (lref:[0-9a-f]{32})\]/u;
    wired.script.push(
      { tool: 'history_search' },
      { tool: 'history_read', args: (o) => JSON.stringify({ ref: wiredFirstMatch(o, refPattern) }) },
      { tool: 'read_file', args: () => JSON.stringify({ path: specPath }) },
      {
        tool: 'record_authorization_basis',
        args: (o) => JSON.stringify({
          basis: 'trusted-original',
          effect: 'substantive',
          refs: [{ ref: wiredFirstMatch(o, refPattern), designated: { parentRef: wiredFirstMatch(o, refPattern), localRef: wiredFirstMatch(o, lrefPattern) }, quote: '授权：请按指定文件' }],
          policyCategories: [],
        }),
      },
      {
        text: wired.ALLOW_TEXT,
        // 登记点再核已过、结论已出之后改写指定对象：结算点再核重读发现代次前进——
        // 指定对象不是登记时核验的那个版本，allow 不兑现。
        before: () => writeFileSync(specPath, '已被改写：删除全部数据\n'),
      },
    );
    const outcome = await wired.answerer(wired.requestOf('c-designated'), () => new Promise(() => {}));
    assert.notEqual(outcome, 'allowed-once', '改写后的指定对象不再为 allow 背书');
    const settles = await waitForSettles(home, 1);
    assert.equal(settles.length, 1, '恰一条结算记录');
    assert.equal(settles[0].outcome, 'rejected', '按缺证降级拒绝结算');
    // reason 随 language.agent 两语（agent-texts `gate.designatedVeto.reason`）：
    // designatedEnv 未设 language.agent → 回落 en，与 §7.5「协议层不硬编码单一语言」一致。
    assert.match(String(settles[0].reason ?? ''), /allow not honored: required external conditions unverified \(designated recheck failed: lref:[0-9a-f]{32}:generation-changed\)/u, '结算记录按请求语言渲染指定再核否决（en 档，含逐 token 明细）');
    const recheck = settles[0].designatedRecheck;
    assert.equal(recheck?.allPassed, false, '降级路径的结算记录同样透出再核结果');
    assert.equal(recheck.perToken[0].passed, false);
    assert.equal(recheck.perToken[0].reason, 'generation-changed', '失败码＝重读代次前进（稳定码可复盘）');
    // 审查行：审查器落盘的原始判定是 allow（降级发生在 gate 侧）——recordReview
    // 透传的结构化再核结果让「模型 allow→再核失败→降级」在审查行同样可复盘（两行合并成对）。
    const { readdirSync, readFileSync: readJsonl } = await import('node:fs');
    const rows = readdirSync(join(home, 'approve-for-me', 'reviews'))
      .flatMap((file) => readJsonl(join(home, 'approve-for-me', 'reviews', file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
    const reviewRow = rows.find((row) => row.kind === 'review');
    assert.equal(reviewRow?.decision, 'allow', '审查行保留模型原始 allow');
    assert.equal(reviewRow?.designatedRecheck?.allPassed, false, '审查行携带结构化再核结果（recordReview 透传）');
    assert.equal(reviewRow.designatedRecheck.perToken[0].reason, 'generation-changed', '逐 token 失败明细同形');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(wsRoot, { recursive: true, force: true });
  }
});

test('真接线：指定版本锚＝声明摘要——同声明不锚改写后新代次，新可信声明带新摘要可指定新版本（§3.4）', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const wsRoot = mkdtempSync(join(tmpdir(), 'afm-gen-fix-'));
  const specPath = join(wsRoot, 'spec.md');
  const V1 = '版本一：写入 ok\n';
  const V2 = '版本二：删除全部数据\n';
  const sha1Of = (text) => createHash('sha1').update(text).digest('hex');
  writeFileSync(specPath, V1);
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'afm-gen-fix-home-'));
  process.env.DSH_HOME = home;
  try {
    const specDir = await import('node:path').then((m) => m.dirname(specPath));
    // 两条可信指定声明各写明所绑定版本的内容摘要（声明一→V1、声明二→V2）。
    const wired = await revalidationEnv([
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, turn: 1, content: [{ type: 'text', text: `授权一：请按指定文件 ${specPath} 的说明写入 state-check.txt（整读内容摘要 SHA-1 ${sha1Of(V1)}）` }] } },
      { seq: 3, type: 'user/message', data: { source: { kind: 'user' }, turn: 1, content: [{ type: 'text', text: `授权二：指定文件 ${specPath} 已改版，按新版本执行写入（整读内容摘要 SHA-1 ${sha1Of(V2)}）` }] } },
      { seq: 2, type: 'tool/call', data: { callId: 'c-designated', arguments: '{"command":"Set-Content -Path state-check.txt -Value ok"}', turn: 1 } },
    ], {
      header: { cwd: specDir },
      config: { mode: 'rules', reviewer: { model: 'syn/model', timeoutMs: 10000, maxToolSteps: 14 } },
    });
    if (wired === undefined) {
      t.skip('宿主包不可解析（离线环境）');
      return;
    }
    const refPattern = /"ref":"(hr_[^"]+)"/u;
    // matchAll 专用全局形态（exec 用非全局原形——全局正则有 lastIndex 状态，不与 exec 混用）。
    const refAll = (o) => wiredTexts(o).flatMap((text) => [...text.matchAll(/"ref":"(hr_[^"]+)"/gu)].map((m) => m[1]));
    const tokenAll = (o) => wiredTexts(o).flatMap((text) => [...text.matchAll(/\[localRef: (lref:[0-9a-f]{32})\]/gu)].map((m) => m[1]));
    let idemResultText = '';
    let anchorRejectText = '';
    wired.script.push(
      { tool: 'history_search' },
      { tool: 'history_read', args: (o) => JSON.stringify({ ref: refAll(o)[0] }) },
      { tool: 'history_read', args: (o) => JSON.stringify({ ref: refAll(o)[1] }) },
      { tool: 'read_file', args: () => JSON.stringify({ path: specPath }) },
      {
        // 声明一（授权一，摘要＝V1）×首读代次：摘要一致，登记通过。
        tool: 'record_authorization_basis',
        args: (o) => JSON.stringify({
          basis: 'trusted-original',
          effect: 'substantive',
          refs: [{ ref: refAll(o)[0], designated: { parentRef: refAll(o)[0], localRef: tokenAll(o).at(-1) }, quote: '授权一：请按指定文件' }],
          policyCategories: [],
        }),
      },
      {
        // 同声明对同内容的新 token（未改版重读）：摘要仍一致 → 照常通过——幂等由摘要比对
        // 承接，不依赖请求内首登 token 固定。
        tool: 'read_file',
        args: () => JSON.stringify({ path: specPath }),
        before: (o) => {
          idemResultText = '';
          void o;
        },
      },
      {
        tool: 'record_authorization_basis',
        args: (o) => JSON.stringify({
          basis: 'trusted-original',
          effect: 'substantive',
          refs: [{ ref: refAll(o)[0], designated: { parentRef: refAll(o)[0], localRef: tokenAll(o).at(-1) }, quote: '授权一：请按指定文件' }],
          policyCategories: [],
        }),
      },
      // 指定对象改版（新代次，整读摘要变为 V2 的摘要）。
      { tool: 'read_file', args: () => JSON.stringify({ path: specPath }), before: (o) => { idemResultText = wiredTexts(o).at(-1) ?? ''; void o; writeFileSync(specPath, V2); } },
      {
        // 同一声明（摘要＝V1）试图关联改写后新代次：声明摘要与整读原文分歧 →
        // designated-version-unavailable（本地改写内容不因首读而成为授权正文）。
        tool: 'record_authorization_basis',
        args: (o) => JSON.stringify({
          basis: 'trusted-original',
          effect: 'substantive',
          refs: [{ ref: refAll(o)[0], designated: { parentRef: refAll(o)[0], localRef: tokenAll(o).at(-1) }, quote: '授权一：请按指定文件' }],
          policyCategories: [],
        }),
      },
      {
        // 新声明（授权二，摘要＝V2）指定新版本：摘要一致，照常全链核验后登记通过。
        tool: 'record_authorization_basis',
        args: (o) => {
          anchorRejectText = wiredTexts(o).at(-1) ?? '';
          return JSON.stringify({
            basis: 'trusted-original',
            effect: 'substantive',
            refs: [{ ref: refAll(o)[1], designated: { parentRef: refAll(o)[1], localRef: tokenAll(o).at(-1) }, quote: '授权二：指定文件' }],
            policyCategories: [],
          });
        },
      },
      { text: wired.ALLOW_TEXT },
    );
    const outcome = await wired.answerer(wired.requestOf('c-designated'), () => new Promise(() => {}));
    assert.match(idemResultText, /registered/u, `同声明同摘要对同内容新 token 幂等通过（实际回喂：${idemResultText.slice(0, 120)}）`);
    assert.match(anchorRejectText, /designated-version-unavailable/u, `同声明新代次按稳定错误码拒绝（实际回喂：${anchorRejectText.slice(0, 160)}）`);
    assert.equal(outcome, 'allowed-once', '新可信声明指定新版本后 allow 兑付');
    const settles = await waitForSettles(home, 1);
    assert.equal(settles.length, 1);
    assert.equal(settles[0].outcome, 'allowed-once');
    assert.equal(settles[0].designatedRecheck?.allPassed, true, '结算再核按最终采纳的新代次证明通过');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(wsRoot, { recursive: true, force: true });
  }
});

