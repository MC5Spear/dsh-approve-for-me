import assert from 'node:assert/strict';
import test from 'node:test';
import { createSubagentCoverage } from '../lib/subagents.js';
import { traceRecordResultSchema } from '../typert.host.js';
import { checkEmptyGlobalReasonFacts } from './helpers/mode-copy-facts.mjs';

/**
 * 状态服务的端点单测。
 *
 * `lib/bridge.js` 导入 `@deepseek-ai/dsh-typert-protocol`，只有宿主解析环境能加载它；
 * 离线跑 `node --test test/` 时导入失败，本文件整体跳过（与 `test/index.test.mjs` 同一模式）。
 * 需要实跑时：`node --import ./tools/_host-hooks.mjs --test test/bridge.test.mjs`。
 *
 * **只吞「宿主包解析不到」这一种失败**：语法错误、模块内部抛错、被依赖的相对文件缺失都必须让本文件红着，
 * 否则会变成「跳过＝通过」的假绿（`npm run check` 另行接住 `lib/**` 的语法）。
 * @returns {Promise<object | undefined>} 模块；宿主包不可解析时为 `undefined`。
 */
async function loadBridge() {
  try {
    return await import('../lib/bridge.js');
  } catch (error) {
    const message = String(error?.message ?? error);
    const hostPackageMissing = error?.code === 'ERR_MODULE_NOT_FOUND' && message.includes('@deepseek-ai/');
    if (hostPackageMissing) return undefined;
    throw error;
  }
}

const bridge = await loadBridge();
// model-resolver 与 config 都被 bridge.js 传递依赖：bridge 可加载 ⇒ 它们必然可加载；bridge 缺失时本文件已整体跳过。
const resolverModule = bridge === undefined ? undefined : await import('../lib/model-resolver.js');
const configModule = bridge === undefined ? undefined : await import('../lib/config.js');
/** 离线（宿主包不可解析）时改用 test.skip 注册用例：用例仍被注册、计入跳过（不当通过），但不执行用例体。 */
const testHost = bridge === undefined ? test.skip : test;

/**
 * 组装一个不经 Cordis 容器的服务实例：只借用原型方法，注入最小依赖。
 * 这样单测覆盖的是端点逻辑本身（`getState` / `setSessionModel` / `pendingState` / `presetCatalog`），
 * 不依赖宿主的 Service 基类与网关。
 * `getState` 与审批共用模型选择（design §6.2）：替身注入同一份 llm 目录；`options.resolver`
 * 传入真实 `createResolver` 产物以验证缓存复用，替身缺省同样创建真实 `createResolver`
 * （有缓存，与 lib/index.js 装配同型）；bridge 侧 `deps.resolver` 缺省时才退化为无缓存的
 * `selectReviewerModel` 直接选择。
 * @param {object} [options] - 选项。
 * @returns {object} 服务实例替身。
 */
function service(options = {}) {
  const proto = bridge.ApproveForMeService.prototype;
  const snapshot = { revision: options.revision ?? 1, value: options.config ?? { reviewer: { model: 'zai/glm-5.3', effort: 'low' }, trigger: { presets: ['auto-approve'], unknown: 'skip' } } };
  const writes = [];
  const audits = [];
  const known = options.known ?? ['zai/glm-5.3', 'zai/glm-5.3-flash', 'deepseek-official/deepseek-v4-pro', 'deepseek-official/deepseek-v4-flash'];
  const llm =
    options.llm ??
    {
      listProviders: () => (options.providers ?? [{ id: 'zai' }, { id: 'deepseek-official' }, { id: 'openrouter' }]),
      resolveModelInfo: async (provider, model) => {
        if (!known.includes(`${provider}/${model}`)) throw new Error('unknown model');
        return { reasoning: { efforts: options.efforts ?? [{ id: 'low' }, { id: 'high' }] } };
      },
    };
  // 文件载体替身：`read(id)` 回放已写条目，`write(id, model, effort)` 记录并返回是否成功。
  const rows = new Map(Object.entries(options.stored ?? {}));
  const store = options.store ?? {
    read: (id) => rows.get(id),
    write: (id, model, effort) => {
      if (options.writeFails === true) return false;
      writes.push({ id, model, effort });
      rows.set(id, { model, effort });
      return true;
    },
  };
  // 快照读取口可注入（默认回放静态 value）：真实配置栈用例传经 normalizeConfig 现算的读取器，
  // 与 lib/index.js 的 settingsSnapshot＝() => ({ revision, value: current() }) 同型。
  const settingsSnapshot = options.settingsSnapshot ?? (() => snapshot);
  const resolver =
    options.resolver ??
    resolverModule.createResolver({ llm, settingsSnapshot, sessionModelOf: bridge.createSessionChoiceReader(store), audit: () => {} });
  return {
    ctx: { get: (name) => (name === 'permissionPresets' ? options.service : undefined), llm },
    deps: { settingsSnapshot, sessionStore: store, pending: options.pending, humanChannel: options.humanChannel, coverage: options.coverage, audit: (fields) => audits.push(fields), traceStore: options.traceStore, llm, resolver, scheduler: options.scheduler, domainStatus: options.domainStatus },
    writes,
    audits,
    choiceOf: bridge.createSessionChoiceReader(store),
    config: proto.config,
    permissionPresetsService: proto.permissionPresetsService,
    pendingState: proto.pendingState,
    answerPending: proto.answerPending,
    presetCatalog: proto.presetCatalog,
    traceRecords: proto.traceRecords,
    traceRecord: proto.traceRecord,
    sessionOf: () => options.session,
    getState: proto.getState,
    setSessionModel: proto.setSessionModel,
    breakerState: proto.breakerState,
    clearBreaker: proto.clearBreaker,
  };
}

testHost('子代理覆盖状态投影：委派子会话 getState 经 coverage.decisionOf 按根预设判定——根命中而派生名未命中时 active=true（漏显修正）', async () => {
  // 缺陷形态：触发名单含 custom、根用 custom、子会话由宿主派生为 workspace-write——
  // 旧实现读子会话派生名（不在名单）误判 active=false，隐藏已接管会话的控件与冷却徽标。
  const child = { id: 'child', header: { parentSession: 'root', delegationDepth: 1 } };
  const root = { id: 'root' };
  const coverage = createSubagentCoverage({
    current: () => ({ mode: 'rules', trigger: { presets: ['custom'], subagents: 'review' } }),
    permissionPresets: () => ({
      current: (session) => (session?.id === 'root' ? 'custom' : 'workspace-write'),
      names: ['auto-approve', 'workspace-write'],
      specOf: () => undefined,
      permissionState: () => undefined,
    }),
    sessionsOf: () => ({ list: () => [root, child] }),
    audit: () => {},
  });
  const instance = service({
    session: child,
    coverage,
    service: { current: (session) => (session?.id === 'child' ? 'workspace-write' : 'custom'), defaultPreset: 'workspace-write' },
  });
  const state = await instance.getState('child');
  assert.equal(state.active, true, '按根预设命中判定：已接管会话的模型控件/冷却徽标照常显示');
  assert.equal(state.preset, 'custom', '上报根预设名（与 presetOf 进记录同口径）');
});

testHost('子代理覆盖状态投影：根未命中而派生名恰在名单内时 active=false（多显修正）＋ mode=off 短路最前', async () => {
  const child = { id: 'child', header: { parentSession: 'root', delegationDepth: 1 } };
  const root = { id: 'root' };
  const coverage = createSubagentCoverage({
    current: () => ({ mode: 'rules', trigger: { presets: ['custom'], subagents: 'review' } }),
    permissionPresets: () => ({
      current: (session) => (session?.id === 'root' ? 'workspace-write' : 'custom'),
      names: ['auto-approve', 'workspace-write'],
      specOf: () => undefined,
      permissionState: () => undefined,
    }),
    sessionsOf: () => ({ list: () => [root, child] }),
    audit: () => {},
  });
  const hit = service({
    session: child,
    coverage,
    service: { current: (session) => (session?.id === 'child' ? 'custom' : 'workspace-write'), defaultPreset: 'workspace-write' },
  });
  const hitState = await hit.getState('child');
  assert.equal(hitState.active, false, '根未命中：派生名恰在名单内也不多显未接管控件/徽标');
  assert.equal(hitState.preset, 'workspace-write', 'preset 仍上报根预设名');

  const off = service({
    session: child,
    coverage,
    config: { mode: 'off', reviewer: { model: 'zai/glm-5.3', effort: 'low' }, trigger: { presets: ['custom'], unknown: 'skip' } },
    service: { current: (session) => (session?.id === 'root' ? 'custom' : 'workspace-write'), defaultPreset: 'workspace-write' },
  });
  const offState = await off.getState('child');
  assert.equal(offState.active, false, 'mode=off 短路最前：off 下 active 恒 false');
  assert.equal(offState.preset, 'workspace-write', 'off 下预设名仍上报（表达重新启用后命中的预设；本例根预设为 workspace-write）');
});

testHost('子代理覆盖状态投影：coverage 缺席时按现行 resolveActivation 承接（装配遗漏防退）', async () => {
  const child = { id: 'child', header: { parentSession: 'root', delegationDepth: 1 } };
  const instance = service({
    session: child,
    service: { current: () => 'auto-approve', defaultPreset: 'workspace-write' },
  });
  const state = await instance.getState('child');
  assert.equal(state.active, true, '无 coverage 注入：委派会话回落本会话预设折算（现行路径不退化为假）');
  assert.equal(state.preset, 'auto-approve');
});

testHost('子代理覆盖状态投影：覆盖判定读取抛错时降级现行路径，不向 RPC 抛错（design §2.2/§4.1 口径）', async () => {
  // volatile 可见配置错误（如重复条件）会让 current() 抛错——与 settingsSnapshot／resolver
  // 同款降级纪律：按读不到配置回落现行路径呈现，仅 stderr 留痕。
  const child = { id: 'child', header: { parentSession: 'root', delegationDepth: 1 } };
  const coverage = createSubagentCoverage({
    current: () => {
      throw new Error('config boom');
    },
    permissionPresets: () => ({ current: () => 'workspace-write', names: ['auto-approve', 'workspace-write'], specOf: () => undefined, permissionState: () => undefined }),
    sessionsOf: () => ({ list: () => [{ id: 'root' }, child] }),
    audit: () => {},
  });
  const instance = service({
    session: child,
    coverage,
    service: { current: () => 'auto-approve', defaultPreset: 'workspace-write' },
  });
  const state = await instance.getState('child');
  assert.equal(state.active, true, '覆盖判定抛错：降级本会话折算呈现（auto-approve 在名单内），不向 RPC 抛错');
  assert.equal(state.preset, 'auto-approve');
});

testHost('getState：活会话命中接管名单时 active=true 且带 preset', async () => {
  const instance = service({
    session: { id: 's1' },
    service: { current: () => 'auto-approve', defaultPreset: 'workspace-write' },
  });
  const state = await instance.getState('s1');
  assert.equal(state.found, true);
  assert.equal(state.preset, 'auto-approve');
  assert.equal(state.active, true);
});

testHost('getState：非接管预设下 active=false', async () => {
  const instance = service({
    session: { id: 's1' },
    service: { current: () => 'workspace-write', defaultPreset: 'workspace-write' },
  });
  assert.equal((await instance.getState('s1')).active, false);
  assert.equal((await instance.getState('s1')).preset, 'workspace-write');
});

testHost('getState：非活会话用 defaultPreset 判定，控件在会话开始前也能显隐（design §7.3）', async () => {
  const instance = service({
    session: undefined,
    service: { current: () => 'auto-approve', defaultPreset: 'auto-approve' },
  });
  const state = await instance.getState('s1');
  assert.equal(state.found, false);
  assert.equal(state.preset, 'auto-approve');
  assert.equal(state.active, true);
});

testHost('getState：服务缺失时按 trigger.unknown 折算（skip → 不接管）', async () => {
  const instance = service({ session: { id: 's1' }, service: undefined });
  const state = await instance.getState('s1');
  assert.equal(state.preset, null);
  assert.equal(state.active, false);
});

testHost('getState：trigger.unknown=review 且服务缺失时视为接管', async () => {
  const instance = service({
    session: { id: 's1' },
    service: undefined,
    config: { reviewer: {}, trigger: { presets: ['auto-approve'], unknown: 'review' } },
  });
  assert.equal((await instance.getState('s1')).active, true);
});

testHost('getState：mode=off 时 active=false 且 preset 仍上报（design §2.1 短路先于预设折算）', async () => {
  const instance = service({
    session: { id: 's1' },
    service: { current: () => 'auto-approve', defaultPreset: 'auto-approve' },
    config: { mode: 'off', reviewer: {}, trigger: { presets: ['auto-approve'], unknown: 'skip' } },
  });
  const state = await instance.getState('s1');
  assert.equal(state.preset, 'auto-approve');
  assert.equal(state.active, false);
});

testHost('getState：mode 热切换 off↔rules 随 volatile 快照逐次反映', async () => {
  let mode = 'off';
  const instance = service({
    session: { id: 's1' },
    service: { current: () => 'auto-approve', defaultPreset: 'auto-approve' },
    settingsSnapshot: () => ({ revision: 2, value: { mode, reviewer: {}, trigger: { presets: ['auto-approve'], unknown: 'skip' } } }),
  });
  assert.equal((await instance.getState('s1')).active, false, 'mode=off 时控件判定不接管');
  mode = 'rules';
  assert.equal((await instance.getState('s1')).active, true, '切回 rules 后恢复接管');
});

testHost('pendingState：无登记表或会话无条目时返回空数组，不抛', () => {
  const empty = service({ session: { id: 's1' } });
  assert.deepEqual(empty.pendingState('s1'), { entries: [] });
  const rows = [{ callId: 'c1', state: 'reviewing' }];
  const withRows = service({ session: { id: 's1' }, pending: { list: (id) => (id === 's1' ? rows : []) } });
  assert.deepEqual(withRows.pendingState('s1'), { entries: rows });
  assert.deepEqual(withRows.pendingState('s2'), { entries: [] });
  const throwing = service({ session: { id: 's1' }, pending: { list: () => { throw new Error('boom'); } } });
  assert.deepEqual(throwing.pendingState('s1'), { entries: [] });
});

testHost('answerPending：命中等待中的登记 → answered（design §12.5，位置传参＝网关 direct invoke 形态）', async () => {
  // 通道替身：真实 createHumanChannel 的 answer 语义（命中 true / 未命中 false）。
  const answered = [];
  const instance = service({ humanChannel: { answer: (sessionId, approvalId, outcome) => { answered.push({ sessionId, approvalId, outcome }); return true; } } });
  assert.deepEqual(instance.answerPending('s1', 'a1', 'allowed-once'), { status: 'answered' });
  assert.deepEqual(answered, [{ sessionId: 's1', approvalId: 'a1', outcome: 'allowed-once' }], '参数按原样寻址通道');
});

testHost('answerPending：迟到（已结算）或不存在 → no-pending，不抛', () => {
  const instance = service({ humanChannel: { answer: () => false } });
  assert.deepEqual(instance.answerPending('s1', 'a1', 'rejected'), { status: 'no-pending' });
  const missingChannel = service({});
  assert.deepEqual(missingChannel.answerPending('s1', 'a1', 'rejected'), { status: 'no-pending' }, '通道缺失恒 no-pending');
});

testHost('answerPending：outcome 闭集外的值按 RPC 错误抛出（网关 zod 先行校验，此处二次校验）', () => {
  const instance = service({ humanChannel: { answer: () => true } });
  assert.throws(() => instance.answerPending('s1', 'a1', 'allow'), /outcome must be allowed-once or rejected/u);
  assert.throws(() => instance.answerPending('s1', 'a1'), /outcome must be allowed-once or rejected/u);
});

testHost('answerPending：参数形状非法（空 sessionId/approvalId 或缺参）按 RPC 错误抛出', () => {
  const instance = service({ humanChannel: { answer: () => true } });
  assert.throws(() => instance.answerPending('', 'a1', 'rejected'), /requires sessionId/u);
  assert.throws(() => instance.answerPending('s1', '', 'rejected'), /requires approvalId/u);
  assert.throws(() => instance.answerPending(undefined, 'a1', 'rejected'), /requires sessionId/u);
});

testHost('answerPending 网关契约：按清单 parameters 顺序位置传参可兑现，单对象形态必失败', async () => {
  // typert 网关对 direct invocation 的调用形态（dsh-typert-protocol RemoteInfo.invoke）：
  // 按 descriptor.parameters 声明顺序逐个取 wire 名值、apply 到 service 实例——位置参数。
  // 方法签名必须保持位置参数（sessionId, approvalId, outcome）：单对象参数在单元直调下
  // 可工作，但网关按清单逐个取值 apply，单对象形态无法兑现。
  const { TYPERT } = await import('../typert.host.js');
  const descriptor = TYPERT.invocations.find((entry) => entry.id === 'dsh-approve-for-me#approveForMe/answerPending');
  assert.ok(descriptor, '清单应含 answerPending invocation');
  const order = descriptor.parameters.map((parameter) => parameter.name);
  assert.deepEqual(order, ['sessionId', 'approvalId', 'outcome'], '参数声明顺序为 sessionId, approvalId, outcome');
  // 网关位置展开：真实 invoke 用 named[wire] 逐个取值 apply。
  const named = { sessionId: 's1', approvalId: 'a1', outcome: 'rejected' };
  const values = descriptor.parameters.map((parameter) => named[parameter.wire ?? parameter.name]);
  const instance = service({ humanChannel: { answer: (sessionId, approvalId, outcome) => sessionId === 's1' && approvalId === 'a1' && outcome === 'rejected' } });
  assert.deepEqual(instance.answerPending(...values), { status: 'answered' }, '网关位置传参形态必须命中通道');
  // 单对象形态（旧签名）在网关语义下：args=sessionId 字符串，解构得 undefined——必须被拒绝而非误判 no-pending。
  assert.throws(() => instance.answerPending(named), /requires sessionId|requires approvalId|outcome must be/u, '单对象形态按非法参数拒绝（不静默 no-pending）');
});

testHost('presetCatalog：展示名优先、标出默认预设、回显配置里的未知 id', () => {
  const instance = service({
    service: {
      names: ['auto-approve', 'workspace-write'],
      presets: {
        'auto-approve': { name: '自动审批', description: '由审查模型自动决定' },
        'workspace-write': { name: 'workspace-write', description: '' },
      },
      defaultPreset: 'workspace-write',
    },
    config: { reviewer: {}, trigger: { presets: ['auto-approve', 'ghost'], unknown: 'skip' } },
  });
  const catalog = instance.presetCatalog();
  assert.deepEqual(catalog.presets, [
    { id: 'auto-approve', label: '自动审批', description: '由审查模型自动决定', isDefault: false },
    // 宿主没给展示名时回退到 id，而不是空字符串。
    { id: 'workspace-write', label: 'workspace-write', description: '', isDefault: true },
  ]);
  // 配置里存在但目录里没有的 id 照样回显，设置页据此提示。
  assert.deepEqual(catalog.configured, ['auto-approve', 'ghost']);
});

testHost('presetCatalog：服务缺失或抛错时退化为只有配置回显', () => {
  const missing = service({ service: undefined, config: { reviewer: {}, trigger: { presets: ['auto-approve'] } } });
  assert.deepEqual(missing.presetCatalog(), { presets: [], configured: ['auto-approve'] });
  const broken = service({
    service: { get names() { throw new Error('no table'); } },
    config: { reviewer: {}, trigger: { presets: [] } },
  });
  assert.deepEqual(broken.presetCatalog(), { presets: [], configured: [] });
});

testHost('presetCatalog：配置缺省或非数组时 configured 为空', () => {
  const instance = service({ service: undefined, config: { reviewer: {}, trigger: {} } });
  assert.deepEqual(instance.presetCatalog().configured, []);
  const wrongType = service({ service: undefined, config: { reviewer: {}, trigger: { presets: 'auto-approve' } } });
  assert.deepEqual(wrongType.presetCatalog().configured, []);
});

testHost('createSessionChoiceReader：文件条目的 model:null 按清除处理', () => {
  const store = { read: (id) => ({ id, model: null, effort: '' }) };
  // `clear` = 本会话显式清除（其后按父模型映射→全局默认继续解析）；`undefined` = 本会话根本没写过。
  assert.deepEqual(bridge.createSessionChoiceReader(store)({ id: 's1' }), { kind: 'clear' });
  assert.equal(bridge.createSessionChoiceReader(undefined)({ id: 's1' }), undefined);
  const set = { read: () => ({ model: 'zai/glm-5.3', effort: 'max' }) };
  assert.deepEqual(bridge.createSessionChoiceReader(set)({ id: 's1' }), { kind: 'set', model: 'zai/glm-5.3', effort: 'max' });
});

testHost('setSessionModel（requirements §6.2）：会话在宿主里不存在时仍按传入 id 落盘', () => {
  const instance = service({ session: undefined });
  assert.deepEqual(instance.setSessionModel('s-not-live', 'zai/glm-5.3', 'max'), { ok: true });
  assert.deepEqual(instance.writes, [{ id: 's-not-live', model: 'zai/glm-5.3', effort: 'max' }]);
});

testHost('setSessionModel：活会话用会话对象自己的 id 落盘', () => {
  const instance = service({ session: { id: 's-live' } });
  assert.deepEqual(instance.setSessionModel('s-live', 'zai/glm-5.3', 'high'), { ok: true });
  assert.deepEqual(instance.writes, [{ id: 's-live', model: 'zai/glm-5.3', effort: 'high' }]);
});

testHost('setSessionModel：model=null 写清除条目（含义：清除会话选择，按父模型映射→全局默认继续解析）', () => {
  const instance = service({ session: undefined });
  assert.deepEqual(instance.setSessionModel('s1', null, ''), { ok: true });
  assert.deepEqual(instance.writes, [{ id: 's1', model: null, effort: '' }]);
});

testHost('setSessionModel：空引用被拒且不写文件载体（裸模型名按既有回退语义接受）', () => {
  const instance = service({ session: undefined });
  for (const bad of ['', '   ']) {
    const result = instance.setSessionModel('s1', bad, '');
    assert.equal(result.ok, false, `应拒绝 ${JSON.stringify(bad)}`);
    // 稳定错误码：客户端按界面语言解释（design §7.5），桥接层不返回硬编码中文。
    assert.equal(result.error, 'invalid-model-ref');
  }
  assert.deepEqual(instance.writes, []);
});

testHost('setSessionModel：落盘失败时不报成功，并记一行降级审计', () => {
  const instance = service({ session: undefined, writeFails: true });
  const result = instance.setSessionModel('s1', 'zai/glm-5.3', '');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'session-store-unwritable');
  assert.deepEqual(instance.writes, []);
  const audit = instance.audits.at(-1);
  assert.equal(audit.degraded, 'session:file-store-failed');
  assert.equal(audit.action, 'skip');
});

testHost('getState 携带载体损坏标记（requirements §5.1）：corrupt() 翻转如实投影，旧桩无该方法按未损坏', async () => {
  const broken = service({
    session: undefined,
    store: {
      read: () => ({ model: 'zai/glm-5.3', effort: 'low' }),
      corrupt: () => true,
    },
  });
  assert.equal((await broken.getState('s1')).storeCorrupt, true);
  const healthy = service({
    session: undefined,
    store: {
      read: () => ({ model: 'zai/glm-5.3', effort: 'low' }),
      corrupt: () => false,
    },
  });
  assert.equal((await healthy.getState('s1')).storeCorrupt, false);
  // 旧宿主/桩没有 corrupt 方法：按未损坏呈现，不向 RPC 抛错。
  const legacy = service({ session: undefined, store: { read: () => undefined } });
  assert.equal((await legacy.getState('s1')).storeCorrupt, false);
});

testHost('getState 状态读回一致性（design §5.1.1）：协调域真实暂停时 issuing 如实上报，不冒称普通发放；缺注入／读取抛错按 open 承接', async () => {
  // 真实暂停形态逐一如实投影：重建等待／交接未确认（plugin-unavailable）、存储根切换、插件停止。
  const rebuilding = service({
    session: { id: 's1' },
    service: { current: () => 'auto-approve', defaultPreset: 'auto-approve' },
    domainStatus: () => ({ state: 'rebuilding', issuing: 'plugin-unavailable' }),
  });
  const rebuildingState = await rebuilding.getState('s1');
  assert.equal(rebuildingState.issuing, 'plugin-unavailable', '交接未确认：不冒称普通发放');
  assert.equal(rebuildingState.active, true, 'active 仍是接管意图判定（语义不变，两者分工）');
  const switching = service({ session: undefined, domainStatus: () => ({ issuing: 'storage-root-changed' }) });
  assert.equal((await switching.getState('s1')).issuing, 'storage-root-changed');
  const stopped = service({ session: undefined, domainStatus: () => ({ state: 'stopped', issuing: 'stopped' }) });
  assert.equal((await stopped.getState('s1')).issuing, 'stopped');
  // 正常发放：open。
  const open = service({ session: undefined, domainStatus: () => ({ state: 'active', issuing: 'open' }) });
  assert.equal((await open.getState('s1')).issuing, 'open');
  // 读取器抛错：诊断读取不把错误抛给 RPC，按 open 承接。
  const throwing = service({ session: undefined, domainStatus: () => { throw new Error('domain gone'); } });
  assert.equal((await throwing.getState('s1')).issuing, 'open');
  // 装配未注入（旧桩）：同按 open 承接。
  const bare = service({ session: undefined });
  assert.equal((await bare.getState('s1')).issuing, 'open');
});

testHost('setSessionModel 备份重建成功：结果附 backupFile 并审计恢复去向', () => {
  const instance = service({
    session: undefined,
    store: {
      read: () => undefined,
      write: () => true,
      lastBackupFile: () => 'session-models.corrupt-20250101T000000000-00.json',
    },
  });
  assert.deepEqual(instance.setSessionModel('s1', 'zai/glm-5.3', ''), {
    ok: true,
    backupFile: 'session-models.corrupt-20250101T000000000-00.json',
  });
  const audit = instance.audits.at(-1);
  assert.equal(audit.degraded, 'session:store-recovered');
  assert.match(audit.reason, /session-models\.corrupt-20250101T000000000-00\.json/u, '审计行含备份文件名');
  // 普通成功（未经历备份重建）不携带 backupFile。
  const plain = service({ session: undefined, store: { read: () => undefined, write: () => true } });
  assert.deepEqual(plain.setSessionModel('s1', 'zai/glm-5.3', ''), { ok: true });
  assert.equal(plain.audits.length, 0, '普通成功不写恢复审计');
});

testHost('setSessionModel 损坏备份失败：稳定错误码 session-store-backup-failed，审计含底层原因', () => {
  const instance = service({
    session: undefined,
    store: {
      read: () => undefined,
      write: () => false,
      lastWriteIssue: () => ({ issue: 'backup-failed', error: 'EACCES: permission denied' }),
    },
  });
  const result = instance.setSessionModel('s1', 'zai/glm-5.3', '');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'session-store-backup-failed');
  const audit = instance.audits.at(-1);
  assert.equal(audit.degraded, 'session:backup-failed');
  assert.match(audit.reason, /EACCES: permission denied/u, '底层错误摘要进审计保持可辨');
});

testHost('getState：非活会话也读得到已落盘的选择，层级为 session', async () => {
  const instance = service({
    session: undefined,
    stored: { s1: { model: 'zai/glm-5.3', effort: 'max' } },
    service: { current: () => 'auto-approve', defaultPreset: 'auto-approve' },
  });
  const state = await instance.getState('s1');
  assert.equal(state.found, false);
  assert.equal(state.sessionModel, 'zai/glm-5.3');
  assert.equal(state.sessionEffort, 'max');
  assert.equal(state.effective, 'zai/glm-5.3');
  assert.equal(state.layer, 'session');
});

testHost('getState：清除条目后回落全局层，而不是仍报 session', async () => {
  const instance = service({
    session: undefined,
    stored: { s1: { model: null, effort: '' } },
    service: { current: () => 'auto-approve', defaultPreset: 'auto-approve' },
  });
  const state = await instance.getState('s1');
  assert.equal(state.sessionModel, null);
  assert.equal(state.layer, 'global');
  assert.equal(state.effective, 'zai/glm-5.3');
});

// ── 模型选择共享（design §6.2：状态与审批同一逻辑）与 modelIssues（design §7.2.0） ──

testHost('getState 与审批同一选择：映射层精确规则优先于通用规则', async () => {
  const instance = service({
    session: { id: 's1', snapshotEvents: () => [{ type: 'model/selection', data: { provider: 'openrouter', model: 'claude-3' } }] },
    config: {
      reviewer: {
        parentModelRules: [
          { parent: { provider: 'openrouter', model: 'claude-3' }, choice: { model: 'deepseek-official/deepseek-v4-pro', effort: '' } },
          { parent: { provider: null, model: 'claude-3' }, choice: { model: 'zai/glm-5.3', effort: '' } },
        ],
      },
      trigger: { presets: ['auto-approve'], unknown: 'skip' },
    },
  });
  const state = await instance.getState('s1');
  assert.equal(state.layer, 'parent-map');
  assert.equal(state.effective, 'deepseek-official/deepseek-v4-pro');
  // 状态结果不携带映射字典：映射表经设置页 configForms 读取（design §7.1）。
  assert.equal('byParentModel' in state, false);
});

testHost('getState 通用规则承接：provider 不匹配精确规则时命中通用行', async () => {
  const instance = service({
    session: { id: 's1', snapshotEvents: () => [{ type: 'model/selection', data: { provider: 'zai', model: 'claude-3' } }] },
    config: {
      reviewer: {
        parentModelRules: [
          { parent: { provider: 'openrouter', model: 'claude-3' }, choice: { model: 'deepseek-official/deepseek-v4-pro', effort: '' } },
          { parent: { provider: null, model: 'claude-3' }, choice: { model: 'zai/glm-5.3', effort: '' } },
        ],
      },
      trigger: { presets: ['auto-approve'], unknown: 'skip' },
    },
  });
  const state = await instance.getState('s1');
  assert.equal(state.layer, 'parent-map');
  assert.equal(state.effective, 'zai/glm-5.3');
});

testHost('getState 斜杠 id：父模型 id 含斜杠不切分，按完整纯 id 匹配', async () => {
  const instance = service({
    session: { id: 's1', snapshotEvents: () => [{ type: 'model/selection', data: { provider: 'openrouter', model: 'anthropic/claude-3' } }] },
    config: {
      reviewer: { parentModelRules: [{ parent: { provider: null, model: 'anthropic/claude-3' }, choice: { model: 'zai/glm-5.3', effort: '' } }] },
      trigger: { presets: ['auto-approve'], unknown: 'skip' },
    },
  });
  const state = await instance.getState('s1');
  assert.equal(state.layer, 'parent-map');
  assert.equal(state.effective, 'zai/glm-5.3');
});

testHost('getState 旧配置行为：byParentModel 纯 id 键与全引用键按兼容链读取', async () => {
  const legacy = service({
    session: { id: 's1', snapshotEvents: () => [{ type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } }] },
    config: {
      reviewer: { byParentModel: { 'deepseek-v4-flash': 'zai/glm-5.3' } },
      trigger: { presets: ['auto-approve'], unknown: 'skip' },
    },
  });
  const pure = await legacy.getState('s1');
  assert.equal(pure.layer, 'parent-map');
  assert.equal(pure.effective, 'zai/glm-5.3');

  const refKey = service({
    session: { id: 's1', snapshotEvents: () => [{ type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } }] },
    config: {
      reviewer: { byParentModel: { 'deepseek-official/deepseek-v4-pro': 'zai/glm-5.3' } },
      trigger: { presets: ['auto-approve'], unknown: 'skip' },
    },
  });
  const aliased = await refKey.getState('s1');
  assert.equal(aliased.layer, 'parent-map');
  assert.equal(aliased.effective, 'zai/glm-5.3');
});

testHost('getState 全局默认未设置时按零值语义跟随父模型（layer=follow-parent）', async () => {
  const instance = service({
    session: { id: 's1', snapshotEvents: () => [{ type: 'model/selection', data: { provider: 'zai', model: 'glm-5.3' } }] },
    config: { reviewer: {}, trigger: { presets: ['auto-approve'], unknown: 'skip' } },
  });
  const state = await instance.getState('s1');
  assert.equal(state.layer, 'follow-parent');
  assert.equal(state.effective, 'zai/glm-5.3');
});

testHost('modelIssues：global 作用域——全局默认不可用给出条目，回退为 unavailable', async () => {
  const instance = service({
    session: undefined,
    config: { reviewer: { model: 'ghost/nope' }, trigger: { presets: ['auto-approve'], unknown: 'skip' } },
  });
  const state = await instance.getState('s1');
  assert.equal(state.layer, 'unavailable');
  assert.equal(state.effective, '');
  assert.equal(state.modelIssues.length, 1);
  const issue = state.modelIssues[0];
  assert.equal(issue.scope, 'global');
  assert.equal(issue.ruleProvider, null);
  assert.equal(issue.ruleModel, '');
  assert.equal(issue.configured, 'ghost/nope');
  assert.match(issue.reason, /unknown provider ghost/u);
  assert.equal(issue.effectiveLayer, 'unavailable');
  assert.equal(issue.effectiveModel, '');
});

testHost('modelIssues：rule 作用域——结构化行与旧字典呈现行按当前生效条件与目标计算', async () => {
  const instance = service({
    session: undefined,
    config: {
      reviewer: {
        model: 'zai/glm-5.3',
        parentModelRules: [
          { parent: { provider: 'openrouter', model: 'claude-3' }, choice: { model: 'ghost/nope', effort: '' } },
          { parent: { provider: null, model: 'chat' }, choice: { model: 'zai/glm-5.3', effort: '' } },
        ],
        byParentModel: { 'anthropic/claude-3': 'ghost/legacy' },
      },
      trigger: { presets: ['auto-approve'], unknown: 'skip' },
    },
  });
  const state = await instance.getState('s1');
  const rows = state.modelIssues.filter((issue) => issue.scope === 'rule');
  assert.equal(rows.length, 2, '结构化坏行与旧字典坏行各一条');
  const structured = rows.find((issue) => issue.ruleProvider === 'openrouter');
  assert.equal(structured.ruleModel, 'claude-3');
  assert.equal(structured.configured, 'ghost/nope');
  assert.match(structured.reason, /unknown provider ghost/u);
  assert.equal(structured.effectiveLayer, 'global', '直退终点是可用的全局默认');
  assert.equal(structured.effectiveModel, 'zai/glm-5.3');
  // 旧字典呈现行按兼容读取条件（任意 provider＋去首斜杠后的完整 id）。
  const legacy = rows.find((issue) => issue.ruleProvider === null && issue.ruleModel === 'claude-3');
  assert.equal(legacy.configured, 'ghost/legacy');
  assert.equal(legacy.effectiveLayer, 'global');
  // 目标可用的行不产生条目。
  assert.equal(rows.some((issue) => issue.configured === 'zai/glm-5.3'), false);
});

testHost('modelIssues：rule 作用域诊断取值随归一——ruleProvider 去首尾空白、ruleModel 按原值透出', async () => {
  const instance = service({
    session: undefined,
    config: {
      reviewer: {
        model: 'zai/glm-5.3',
        parentModelRules: [
          { parent: { provider: ' openrouter ', model: ' claude-3 ' }, choice: { model: 'ghost/nope', effort: '' } },
        ],
      },
      trigger: { presets: ['auto-approve'], unknown: 'skip' },
    },
  });
  const state = await instance.getState('s1');
  const rows = state.modelIssues.filter((issue) => issue.scope === 'rule');
  assert.equal(rows.length, 1, '目录外目标的坏行恰一条');
  const structured = rows[0];
  assert.equal(structured.ruleProvider, 'openrouter', '诊断 provider 值随条件键归一（去首尾空白）');
  assert.equal(structured.ruleModel, ' claude-3 ', '诊断 model 值不经归一、按原值透出');
  assert.equal(structured.configured, 'ghost/nope');
  assert.match(structured.reason, /unknown provider ghost/u);
});

testHost('modelIssues：session 作用域仅会话内求值时产生；无会话不产生', async () => {
  const withChoice = service({
    session: undefined,
    stored: { s1: { model: 'ghost/nope', effort: '' } },
    config: { reviewer: { model: 'zai/glm-5.3' }, trigger: { presets: ['auto-approve'], unknown: 'skip' } },
  });
  const state = await withChoice.getState('s1');
  const rows = state.modelIssues.filter((issue) => issue.scope === 'session');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].configured, 'ghost/nope');
  assert.equal(rows[0].effectiveLayer, 'global');
  assert.equal(rows[0].effectiveModel, 'zai/glm-5.3');

  const noChoice = service({
    session: undefined,
    config: { reviewer: { model: 'zai/glm-5.3' }, trigger: { presets: ['auto-approve'], unknown: 'skip' } },
  });
  const empty = await noChoice.getState('s1');
  assert.deepEqual(empty.modelIssues, []);
});

testHost('modelIssues：无会话求值且全局默认为空时，rule 条目与空默认条目同屏，生效引用均为空串', async () => {
  const instance = service({
    session: undefined,
    config: {
      reviewer: { parentModelRules: [{ parent: { provider: null, model: 'chat' }, choice: { model: 'ghost/nope', effort: '' } }] },
      trigger: { presets: ['auto-approve'], unknown: 'skip' },
    },
  });
  const state = await instance.getState('s1');
  // 空全局默认（零值语义生效）与规则行不可用级联：两条并存（design §7.2.0）。
  assert.equal(state.modelIssues.length, 2);
  const rule = state.modelIssues.find((issue) => issue.scope === 'rule');
  assert.equal(rule.effectiveLayer, 'follow-parent');
  assert.equal(rule.effectiveModel, '', '无会话值可填时取空串，以层含义呈现');
  const empty = state.modelIssues.find((issue) => issue.scope === 'global');
  assert.equal(empty.configured, '');
  // 空默认 reason 不整句冻结：引用解析器侧同一事实判据（test/model-resolver.test.mjs 同判据），
  // 携带「全局默认审查模型未设置」全部事实要素，等义改写不红。
  assert.deepEqual(checkEmptyGlobalReasonFacts(empty.reason), [], '空默认 reason 按事实判据通过（与解析器测试同判据）');
  assert.equal(empty.effectiveLayer, 'follow-parent');
  assert.equal(empty.effectiveModel, '', '无会话求值时空默认条目同样取空串');
});

testHost('getState 透传空全局默认条目：真会话填父模型引用，空会话为空串', async () => {
  const live = service({
    session: { id: 's1', snapshotEvents: () => [{ type: 'model/selection', data: { provider: 'zai', model: 'glm-5.3' } }] },
    config: { reviewer: {}, trigger: { presets: ['auto-approve'], unknown: 'skip' } },
  });
  const liveState = await live.getState('s1');
  assert.equal(liveState.layer, 'follow-parent');
  // 除 reason 外整对象等值（结构与其余字段不受文案改写影响）；reason 单独按事实判据（同解析器侧）。
  const [{ reason: liveReason, ...liveRest }] = liveState.modelIssues;
  assert.deepEqual(
    liveRest,
    {
      scope: 'global',
      ruleProvider: null,
      ruleModel: '',
      configured: '',
      effectiveLayer: 'follow-parent',
      effectiveModel: 'zai/glm-5.3',
    },
    'composer 真会话求值：空默认条目带父模型引用（客户端按 configured 空串匹配渲染控件附近提示）',
  );
  assert.deepEqual(checkEmptyGlobalReasonFacts(liveReason), [], '空默认 reason 按事实判据通过（与解析器测试同判据）');

  const bare = service({
    session: undefined,
    config: { reviewer: {}, trigger: { presets: ['auto-approve'], unknown: 'skip' } },
  });
  const bareState = await bare.getState('s1');
  assert.equal(bareState.modelIssues.length, 1);
  assert.equal(bareState.modelIssues[0].effectiveModel, '', '设置页空会话调用：无父模型可填');
});

testHost('modelIssues：级联——规则行不可用且全局默认也不可用时，行条目与顶部条目同时在场', async () => {
  const instance = service({
    session: undefined,
    config: {
      reviewer: {
        model: 'ghost/global',
        parentModelRules: [{ parent: { provider: null, model: 'chat' }, choice: { model: 'ghost/rule', effort: '' } }],
      },
      trigger: { presets: ['auto-approve'], unknown: 'skip' },
    },
  });
  const state = await instance.getState('s1');
  const global = state.modelIssues.find((issue) => issue.scope === 'global');
  const rule = state.modelIssues.find((issue) => issue.scope === 'rule');
  assert.equal(global.configured, 'ghost/global');
  assert.equal(rule.configured, 'ghost/rule');
  assert.equal(rule.effectiveLayer, 'unavailable');
  assert.equal(rule.effectiveModel, '');
});

testHost('getState 经 resolver.selectFor 共享缓存：与审批同一选择逻辑', async () => {
  const shared = service({
    session: { id: 's1', snapshotEvents: () => [{ type: 'model/selection', data: { provider: 'zai', model: 'glm-5.3' } }] },
    config: { reviewer: {}, trigger: { presets: ['auto-approve'], unknown: 'skip' } },
  });
  const state = await shared.getState('s1');
  assert.equal(state.layer, 'follow-parent');
  // 同键第二次查询命中缓存（selectFor 与 configFor 的同一查找表）。
  assert.equal(shared.deps.resolver.cacheSize(), 1);
  const again = await shared.getState('s1');
  assert.equal(again.layer, 'follow-parent');
  assert.equal(shared.deps.resolver.cacheSize(), 1);
});

testHost('getState 遇可见配置错误不抛错：按 unavailable 呈现（审批路径仍按异常结算）', async () => {
  const instance = service({
    session: { id: 's1', snapshotEvents: () => [{ type: 'model/selection', data: { provider: 'zai', model: 'chat' } }] },
    config: {
      reviewer: {
        parentModelRules: [
          { parent: { provider: null, model: 'chat' }, choice: { model: 'zai/glm-5.3', effort: '' } },
          { parent: { provider: '', model: 'chat' }, choice: { model: 'zai/glm-5.3', effort: '' } },
        ],
      },
      trigger: { presets: ['auto-approve'], unknown: 'skip' },
    },
  });
  const state = await instance.getState('s1');
  assert.equal(state.layer, 'unavailable');
  assert.equal(state.effective, '');
});

testHost('getState 快照读取本身抛错不整体抛 RPC：volatile 重复条件经真实 normalizeConfig 呈现不可用', async () => {
  // 真实配置栈：快照值经 normalizeConfig 现算（与 lib/index.js 的 current() 同型）。volatile 层写入
  // 重复条件时读取本身抛错（「重复条件是可见配置错误」）——状态通道按读不到配置呈现，不抛给 RPC。
  const volatile = {
    reviewer: {
      parentModelRules: [
        { parent: { provider: null, model: 'chat' }, choice: { model: 'zai/glm-5.3', effort: '' } },
        { parent: { provider: '', model: 'chat' }, choice: { model: 'zai/glm-5.3', effort: '' } },
      ],
    },
    trigger: { presets: ['auto-approve'], unknown: 'skip' },
  };
  const instance = service({
    session: { id: 's1', snapshotEvents: () => [{ type: 'model/selection', data: { provider: 'zai', model: 'chat' } }] },
    settingsSnapshot: () => ({ revision: 2, value: configModule.normalizeConfig(volatile) }),
  });
  const state = await instance.getState('s1');
  assert.equal(state.layer, 'unavailable', '读不到配置按无可用模型呈现');
  assert.equal(state.effective, '');
  assert.equal(state.modelIssues.length, 1, 'reviewer 降级为空：只发空全局默认条目');
  assert.equal(state.modelIssues[0].configured, '');
});

// ── §8.2/§8.5：traceRecords 合并行与 traceRecord 合并详情 ────────────────────

/** traceStore 替身：预置行 + 降级标记 + 未持久化标记（list 对旧格式行合成 approvalId，与真实存储一致）。 */
function traceStoreOf(rows, degraded = false, writeFailed = false) {
  return {
    list: () => rows.map((row) => (row.kind === undefined && row.approvalId === undefined ? { ...row, approvalId: row.reviewId } : row)),
    approval: (sessionId, approvalId) => {
      const hit = {};
      for (const row of rows) {
        if (row.approvalId === approvalId || (row.kind === undefined && row.reviewId === approvalId)) {
          if (row.kind === 'settle') hit.settle = { ...row };
          else if (row.kind === 'review') hit.review = { ...row };
          else hit.legacy = { ...row, approvalId: row.reviewId };
        }
      }
      return Object.keys(hit).length > 0 ? hit : null;
    },
    degraded: () => degraded,
    writeFailed: () => writeFailed,
  };
}

testHost('traceRecords：同一审批两类记录按 approvalId 合并，旧格式行独立成行，readFailed 透传', () => {
  const instance = service({
    traceStore: traceStoreOf([
      {
        reviewId: 's1:c1:review:ap1',
        kind: 'review',
        approvalId: 'ap1',
        callId: 'c1',
        toolName: 'pwsh',
        origin: 'main',
        escalation: 'danger-full-access',
        startedAt: 1200,
        endedAt: 2500,
        queueMs: 100,
        reviewMs: 1000,
        decision: 'allow',
        model: 'zai/glm-5.3',
        effort: 'low',
        risk: 'low',
        auth: 'high',
        reason: '安全',
        subject: 'npm i',
        truncated: false,
      },
      {
        reviewId: 's1:c1:settle:ap1',
        kind: 'settle',
        approvalId: 'ap1',
        callId: 'c1',
        toolName: 'pwsh',
        origin: 'main',
        startedAt: 1000,
        endedAt: 2900,
        humanWaitMs: 300,
        outcome: 'rejected',
        source: 'human',
        reason: '安全',
        truncated: true,
      },
      { reviewId: 's1:c2:5', callId: 'c2', toolName: 'edit', startedAt: 50, endedAt: 60, decision: 'allowed-once' },
    ]),
  });
  const result = instance.traceRecords('s1');
  assert.equal(result.readFailed, false);
  assert.equal(result.records.length, 2, '两类记录合并成一行，旧格式行独立成行');
  const merged = result.records[0];
  assert.equal(merged.approvalId, 'ap1');
  assert.equal(merged.decision, 'allow', 'decision 在场＝有审查记录');
  assert.equal(merged.outcome, 'rejected', 'outcome 在场＝有结算记录');
  assert.equal(merged.source, 'human');
  assert.equal(merged.startedAt, 1000, '起点取最早在场值（结算记录＝请求进入锚点，design §8.5 装配差值口径）');
  assert.equal(merged.endedAt, 2900, '终点取结算记录');
  assert.equal(merged.humanWaitMs, 300);
  assert.equal(merged.truncated, true, '任一记录置真即真');
  assert.ok(!('reviewId' in merged), '存储内部字段 reviewId 不进产品投影');
  const legacy = result.records[1];
  assert.equal(legacy.approvalId, 's1:c2:5', '旧格式行合成 approvalId');
  assert.equal(legacy.outcome, null, '旧格式行没有 outcome');
});

testHost('traceRecords：readFailed/writeFailed 透传（design §8.3）；traceRecord 按 approvalId 给合并详情', () => {
  const degradedStore = traceStoreOf([], true);
  const degradedInstance = service({ traceStore: degradedStore });
  assert.deepEqual(degradedInstance.traceRecords('s1'), { records: [], readFailed: true, writeFailed: false });

  // 未持久化标记透传（design §8.3 写失败未持久化状态）：存储报告 writeFailed=true 时照实透出。
  const unpersistedStore = traceStoreOf([], false, true);
  const unpersistedInstance = service({ traceStore: unpersistedStore });
  assert.deepEqual(unpersistedInstance.traceRecords('s1'), { records: [], readFailed: false, writeFailed: true });

  const rows = [
    { reviewId: 's1:c1:review:ap1', kind: 'review', approvalId: 'ap1', callId: 'c1', toolName: 'pwsh', origin: 'main', startedAt: 1000, endedAt: 2500, queueMs: 100, reviewMs: 1000, decision: 'error', model: 'zai/glm-5.3', layer: 'session', attempts: 2, evidence: 'EV', probes: 'read_file:ok', configTag: 'a1b2c3d4e5f6', policyTag: 'zh:missing', capture: 'full', reason: '审查未执行：queue-overflow', truncated: false },
    { reviewId: 's1:c1:settle:ap1', kind: 'settle', approvalId: 'ap1', callId: 'c1', toolName: 'pwsh', origin: 'subagent', preset: 'auto-approve', startedAt: 1000, endedAt: 2900, outcome: 'rejected', source: 'llm', stage: 'queue', degraded: 'queue-overflow', truncated: false },
  ];
  const instance = service({ traceStore: traceStoreOf(rows) });
  const { record } = instance.traceRecord('s1', 'ap1');
  assert.equal(record.approvalId, 'ap1');
  assert.equal(record.decision, 'error');
  assert.equal(record.outcome, 'rejected');
  // 补充字段一律审查优先、缺失回落结算记录（design §8.2）；本用例的 stage/preset/degraded 恰只
  // 在结算行在场，经回落补入；审查侧（attempts/layer/取证）保留。
  assert.equal(record.stage, 'queue');
  assert.equal(record.preset, 'auto-approve');
  assert.equal(record.degraded, 'queue-overflow');
  assert.equal(record.attempts, 2);
  assert.equal(record.layer, 'session');
  assert.equal(record.evidence, 'EV');
  assert.equal(record.probes, 'read_file:ok');
  assert.equal(record.configTag, 'a1b2c3d4e5f6');
  assert.equal(record.capture, 'full', '投影白名单透出记录级 capture 生效标记（design §8.2）');
  assert.equal(record.origin, 'main', 'origin 取审查记录（在场优先）');
  assert.equal(record.persisted, true, '两类行都已落盘时详情 persisted=true（design §8.5 单值口径）');
  assert.deepEqual(instance.traceRecord('s1', 'missing'), { record: null });

  // 合并口径（design §8.5）：两类行独立落盘，任一行未持久化即 false——审查行带标记、结算行不带。
  const partial = service({
    traceStore: traceStoreOf([
      { reviewId: 's1:c1:review:ap2', kind: 'review', approvalId: 'ap2', callId: 'c1', toolName: 'pwsh', origin: 'main', startedAt: 1, endedAt: 2, decision: 'allow', persisted: false, truncated: false },
      { reviewId: 's1:c1:settle:ap2', kind: 'settle', approvalId: 'ap2', callId: 'c1', toolName: 'pwsh', origin: 'main', startedAt: 1, endedAt: 2, outcome: 'allowed-once', source: 'llm', truncated: false },
    ]),
  });
  assert.equal(partial.traceRecord('s1', 'ap2').record.persisted, false, '任一行未持久化即 false（部分未持久化语义）');
});

testHost('traceRecord：旧格式行详情只在场才写补充键——不把 null 塞进 optional 字段（RPC 三处同步）', () => {
  // 旧格式行：无 kind/approvalId，detail schema 的补充字段是 optional（不收 null），
  // 全量投影会让旧记录点开详情必挂 zod 校验。
  const instance = service({
    traceStore: traceStoreOf([
      { reviewId: 's1:c2:5', callId: 'c2', toolName: 'edit', startedAt: 50, endedAt: 60, decision: 'allowed-once', reason: 'r', subject: 'edit a.ts' },
    ]),
  });
  const { record } = instance.traceRecord('s1', 's1:c2:5');
  assert.equal(record.approvalId, 's1:c2:5');
  assert.equal(record.decision, 'allowed-once');
  // 在场的字符串照常透出（reason 与 subject 都是列表字段，null 允许）。
  assert.equal(record.subject, 'edit a.ts');
  // 补充字段（详情 optional 键）一个都不该出现为 null：要么在场、要么键不存在。
  for (const field of ['stage', 'layer', 'attempts', 'preset', 'tools', 'fieldsDefaulted', 'degraded', 'capture', 'evidence', 'trusted', 'pending', 'backfill', 'evidenceSources', 'authorizationMode', 'authorizationBasis', 'budgetUsage', 'revalidated', 'revalidateBaseline', 'revalidateFailed', 'probes', 'configTag', 'policyTag', 'tokens', 'prompt', 'input', 'reasoning', 'output']) {
    if (field in record) assert.notEqual(record[field], null, `旧格式详情的 ${field} 在场时不为 null`);
  }
  assert.equal(record.stage, undefined, '旧格式行不带 stage：键必须缺失而非 null');
  assert.equal(record.evidence, undefined, '旧格式行不带 evidence：键必须缺失而非 null');
  assert.equal(record.persisted, true, '旧格式行从磁盘重放恒为已持久化（design §8.5 单值口径）');
  // 新格式详情的对照：结算侧行带 stage，仍按在场写键。
  const rows = [{ reviewId: 's1:c1:settle:ap1', kind: 'settle', approvalId: 'ap1', callId: 'c1', toolName: 'pwsh', origin: 'main', startedAt: 1, endedAt: 2, outcome: 'rejected', source: 'timeout', stage: 'human', truncated: false }];
  const fresh = service({ traceStore: traceStoreOf(rows) });
  const { record: settleOnly } = fresh.traceRecord('s1', 'ap1');
  assert.equal(settleOnly.stage, 'human');
  assert.equal(settleOnly.attempts, undefined, '无审查记录时 attempts 键缺失（非 null）');
});

testHost('traceRecord：可复盘最小集字段随详情透出且通过 RPC schema（design §8.2 默认摘要合同）', () => {
  const rows = [
    {
      reviewId: 's1:c1:review:ap9', kind: 'review', approvalId: 'ap9', callId: 'c1', toolName: 'pwsh', origin: 'main',
      startedAt: 10, endedAt: 20, decision: 'allow', truncated: false,
      evidenceSources: { currentTurn: 2, eligibility: { 'current-turn': 2, 'cross-turn-enabled': 0, 'history-only': 1, unverified: 1 }, historyEnabled: true, historyScopes: 2, historyChain: 1, insufficient: { at: 's2', missing: ['relay edge'] } },
      authorizationMode: { allowCrossTurn: false, name: 'authorization.allowCrossTurn' },
      authorizationBasis: { status: 'ok', basis: 'trusted-original', effect: 'substantive', refs: 2, policyCategories: [], registeredBy: 'model' },
      budgetUsage: { used: { scannedEvents: 120, toolCalls: 3 }, exceeded: ['scannedEvents'], unfinishedReason: 'budget-exhausted:scannedEvents' },
      revalidated: 1,
      revalidateBaseline: 'fallback',
    },
    {
      reviewId: 's1:c1:settle:ap9', kind: 'settle', approvalId: 'ap9', callId: 'c1', toolName: 'pwsh', origin: 'main',
      startedAt: 10, endedAt: 21, outcome: 'allowed-once', source: 'llm', truncated: false,
      revalidateFailed: 'observe',
    },
  ];
  const instance = service({ traceStore: traceStoreOf(rows) });
  const { record } = instance.traceRecord('s1', 'ap9');
  // 对象形态按落盘结构透出（不压成字符串）；结算侧独有字段经回落补入。
  assert.deepEqual(record.evidenceSources, rows[0].evidenceSources);
  assert.deepEqual(record.authorizationMode, rows[0].authorizationMode);
  assert.deepEqual(record.authorizationBasis, rows[0].authorizationBasis);
  assert.deepEqual(record.budgetUsage, rows[0].budgetUsage);
  assert.equal(record.revalidated, 1);
  assert.equal(record.revalidateBaseline, 'fallback');
  assert.equal(record.revalidateFailed, 'observe', '审查侧缺失时回落结算记录');
  // 投影行直接通过 RPC 结果 schema（typert 网关逐字段校验的离线等价面）。
  const parsed = traceRecordResultSchema.parse({ record });
  assert.equal(parsed.record.approvalId, 'ap9');
  assert.equal(parsed.record.evidenceSources.historyScopes, 2);
  // 只带部分最小集字段的行同样合法（其余键缺席）。
  const partial = service({
    traceStore: traceStoreOf([
      { reviewId: 's1:c1:review:ap10', kind: 'review', approvalId: 'ap10', callId: 'c2', toolName: 'pwsh', origin: 'main', startedAt: 1, endedAt: 2, decision: 'deny', truncated: false, evidenceSources: { currentTurn: null, eligibility: {}, historyEnabled: false } },
    ]),
  });
  const parsedPartial = traceRecordResultSchema.parse(partial.traceRecord('s1', 'ap10'));
  assert.equal(parsedPartial.record.evidenceSources.historyEnabled, false);
  assert.equal(parsedPartial.record.authorizationMode, undefined, '未记录的键缺席而非 null');
});

testHost('traceRecord：引用身份绑定与查询覆盖投影随详情透出且通过 RPC schema（design §8.2 §8.2-binding/coverage）', () => {
  const binding = {
    ref: 'hr_t1', session: 'sess-x', origin: 'this-session', evidenceVersion: 'sess-x@3:0', seq: 4,
    kind: 'user/message', turn: 1, eligibility: 'cross-turn-enabled', sourceVerified: true,
    hash: 'a'.repeat(40), delivered: [{ start: 0, end: 100 }], totalBytes: 100,
    segment: 1, originPath: 'AGENTS.md', designated: { parentRef: 'hr_p', localRef: 'lref_a' },
    excerpt: 'deploy the service',
  };
  const seqBinding = { ref: null, session: 'sess-x', origin: 'this-session', evidenceVersion: 'sess-x@3:0', seq: 5, kind: 'user/message', turn: null, eligibility: 'unverified', hashUnavailable: true, deliveredComplete: false };
  const rows = [
    {
      reviewId: 's1:c1:review:ap11', kind: 'review', approvalId: 'ap11', callId: 'c1', toolName: 'pwsh', origin: 'main',
      startedAt: 10, endedAt: 20, decision: 'allow', truncated: false,
      authorizationBasis: { status: 'ok', basis: 'trusted-original', effect: 'substantive', refs: [binding, seqBinding], refsOmitted: 1, policyCategories: [], registeredBy: 'model' },
      evidenceQueries: [
        { tool: 'history_search', status: 'ok', query: 'deploy', cursorOpen: true },
        { tool: 'read_file', status: 'failed', code: 'invalid-arguments' },
        // 跳过计数条目（docs/issues.md 部分查询记录项）：脱敏跳过总数与分族计数随条目
        // 透出并过 RPC schema（网关声明字段，未被剥离）。
        { tool: 'grep', status: 'partial', query: 'deploy', redactionSkipped: 2, skips: { large: 1, redaction: 2 } },
      ],
      evidenceQueriesOmitted: 2,
      coverage: {
        scopes: [{ session: 'sess-x', origin: 'this-session', scanned: [{ start: 1, end: 9 }], unscanned: [{ start: 10, end: null }], reachedStart: true, reachedEnd: false }],
        citations: [{ ref: 'hr_t1', seq: 4, complete: true }],
        citationsComplete: true,
      },
      materialScope: {
        sealedAt: 1234, coverage: 'complete',
        sources: [{ sessionId: 'sess-x', origin: 'this-session', sealOrder: 1, evidenceVersion: 'sess-x@3:0', capturedEvents: 3, coverage: 'complete', retention: 'kept' }],
        chain: 1,
      },
    },
    {
      reviewId: 's1:c1:settle:ap11', kind: 'settle', approvalId: 'ap11', callId: 'c1', toolName: 'pwsh', origin: 'main',
      startedAt: 10, endedAt: 21, outcome: 'allowed-once', source: 'llm', truncated: false,
      settlementChecks: {
        basis: { passed: true }, budget: { passed: false, items: ['modelCalls'] }, cancel: { passed: true },
        identity: { passed: true }, fixedVersion: { passed: true },
        designated: { allPassed: true, perToken: [{ token: 'lref_a', passed: true, reason: 'ok' }] },
      },
    },
  ];
  const instance = service({ traceStore: traceStoreOf(rows) });
  const { record } = instance.traceRecord('s1', 'ap11');
  assert.deepEqual(record.authorizationBasis.refs, [binding, seqBinding], '绑定数组按落盘结构透出（含 hashUnavailable 的 seq 形态）');
  assert.equal(record.authorizationBasis.refsOmitted, 1);
  assert.deepEqual(record.evidenceQueries, rows[0].evidenceQueries);
  assert.equal(record.evidenceQueriesOmitted, 2);
  assert.deepEqual(record.coverage, rows[0].coverage);
  assert.deepEqual(record.materialScope, rows[0].materialScope);
  assert.deepEqual(record.settlementChecks, rows[1].settlementChecks, '结算检查从结算行回落补入');
  // 整条投影记录通过 RPC 结果 schema：refs 联合（数字旧形态／绑定数组新形态）与五字段均合法。
  const parsed = traceRecordResultSchema.parse({ record });
  assert.equal(parsed.record.authorizationBasis.refs.length, 2);
  assert.equal(parsed.record.authorizationBasis.refs[0].hash, 'a'.repeat(40));
  assert.equal(parsed.record.authorizationBasis.refs[1].hashUnavailable, true);
  assert.equal(parsed.record.evidenceQueries.length, 3);
  // 跳过计数条目过网关声明 schema 不被剥离（分族计数与脱敏跳过总数原样读回）。
  assert.equal(parsed.record.evidenceQueries[2].redactionSkipped, 2, 'redactionSkipped 过 schema 保留');
  assert.deepEqual(parsed.record.evidenceQueries[2].skips, { large: 1, redaction: 2 }, 'skips 分族对象过 schema 保留');
  assert.equal(parsed.record.coverage.scopes.length, 1);
  assert.equal(parsed.record.materialScope.coverage, 'complete');
  assert.equal(parsed.record.settlementChecks.budget.items[0], 'modelCalls');
  // 旧计数形态（refs 为数字）与新投影共存于同一 schema：混合部署回读不挂校验。
  const legacy = service({
    traceStore: traceStoreOf([
      { reviewId: 's1:c1:review:ap12', kind: 'review', approvalId: 'ap12', callId: 'c2', toolName: 'pwsh', origin: 'main', startedAt: 1, endedAt: 2, decision: 'allow', truncated: false, authorizationBasis: { status: 'ok', basis: 'trusted-original', effect: 'substantive', refs: 2, policyCategories: [], registeredBy: 'model' } },
    ]),
  });
  const parsedLegacy = traceRecordResultSchema.parse(legacy.traceRecord('s1', 'ap12'));
  assert.equal(parsedLegacy.record.authorizationBasis.refs, 2, '旧记录 refs 计数原样通过联合分支');
});

// ── 冷却徽标与手动解除端点（需求增补 H5／design §12.3） ───────────────────────

testHost('breakerState：透传调度器门面快照；门面缺席按 RPC 错误返回（不伪造未冷却）', () => {
  // 门面在场：快照原样透传（徽标只读这一份，各会话一致）。
  const snapshot = { open: true, openedAt: 1234, cooldownMs: 600000, remainingMs: 240000 };
  const wired = service({ scheduler: { breakerState: () => snapshot, clearBreaker: () => ({ cleared: false }) } });
  assert.deepEqual(wired.breakerState(), snapshot);
  // 门面缺席（旧装配/门面未接）：明确报错，客户端按「读不到不显示」处理。
  const bare = service({});
  assert.throws(() => bare.breakerState(), /breaker-state-unavailable/u);
});

testHost('clearBreaker：实际清除写 screen/breaker-clear/human 审计行；未冷却 ok 无审计', () => {
  const cleared = {
    cleared: true,
    consecutive: 3,
    windowCount: 5,
    elapsedMs: 42_000,
    cooldownMs: 600_000,
  };
  const instance = service({
    scheduler: { breakerState: () => ({ open: false, openedAt: null, cooldownMs: 600_000, remainingMs: 0 }), clearBreaker: () => cleared },
  });
  assert.deepEqual(instance.clearBreaker(), { ok: true });
  // 审计行只在实际清除时写一行：phase/action/source/inject 固定，ms 携带已持续时间，
  // reason 记录解除时的计数与时长快照。
  assert.equal(instance.audits.length, 1, '实际清除恰好一行审计');
  const row = instance.audits[0];
  assert.equal(row.phase, 'screen');
  assert.equal(row.action, 'breaker-clear');
  assert.equal(row.source, 'human');
  assert.equal(row.inject, 'no');
  assert.equal(row.ms, 42_000);
  assert.match(row.reason, /连续 3 次、窗口 5 次、已持续 42000 ms（配置冷却时长 600000 ms）/u);
  // 未冷却时同样 ok:true、无动作、不写审计（自然到期先到即等价于已解除）。
  const idle = service({
    scheduler: { breakerState: () => ({ open: false, openedAt: null, cooldownMs: 600_000, remainingMs: 0 }), clearBreaker: () => ({ cleared: false }) },
  });
  assert.deepEqual(idle.clearBreaker(), { ok: true });
  assert.equal(idle.audits.length, 0, '未冷却清除不写审计');
  // 门面缺席：明确报错，不伪装成功。
  const bare = service({});
  assert.throws(() => bare.clearBreaker(), /breaker-clear-unavailable/u);
});
