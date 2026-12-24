/**
 * dsh-approve-for-me — host 侧 RPC 服务（设置页、会话模型控件、审批卡片与记录视图）。
 *
 * 保留端点（design §10、§8.6、§11.3；共 15 个）：
 * `getState`、`setSessionModel`、`modelEfforts`、`modelCatalog`、`pendingState`、`pendingCommand`、
 * `answerPending`、`pendingSessions`、`presetCatalog`、`presetRepairState`、`presetRepairPreview`、
 * `presetRepairConfirm`、`presetRepairCancel`、`traceRecords`、`traceRecord`。
 * 版本间迁移的 `migrationState`/`acceptDataSending` 随迁移功能退役（design §12.2），不再暴露。
 *
 * 已退役且不再暴露（design §12）：`reviewProtectionState`、`answerReviewEvidence`、
 * `reviewEvidenceState`、`reviewEvidenceWatch`、`subscribeReviewEvidence`、`breakerState`、`clearBreaker`、
 * `migrationState`、`acceptDataSending`。
 *
 * 会话级选择存在文件载体（`lib/session-store.js`，design §6.2）：读取按会话 id；写入只写文件载体，
 * 不写会话日志事件。状态、记录与人工应答来自运行时（`createRuntime` 的返回），
 * 未接入运行时按「不可用」如实返回，不伪造空列表或成功。
 *
 * `getState` 的实际接收方与审批同源：经 `lib/core/review-model.js` 的 `resolveStateRoute` 调用
 * 审批路由的同一函数 `resolveReviewerRoute`（五种来源，含进程内工具能力表）——路由明确拒绝调查工具后
 * 审批会跳过该路由并回退，状态必须显示同一接收方并把回退原因作为 `modelIssues` 条目交给客户端。
 *
 * 服务由装配方以 `new ApproveForMeService(ctx, deps)` 建立并 `ctx.provide('approveForMe', …)`；
 * `deps` 至少给 `runtime`（审批卡片/记录/人工）与 `config`（配置读取门），
 * 可选 `sessionStore`、`resolver`、`sessionModel`、`audit`、`fs`、`core`、`toolSupport`。
 * 直接经 `coreOf(ctx)` 读 W0 发布的运行状态作为后备。
 * @module dsh-approve-for-me/bridge
 */
import { TypertRemoteService, principalOf } from '@deepseek-ai/dsh-typert-protocol';
import { coreOf, readConfigLayers, CONFIG_SOURCE_PATHS } from './index.js';
import { sourceOfKeyedPath, sourceOfPath } from './config.js';
import { collectModelIssues, fallbackNoteOf, normalizeModelChoice, parseModelRef, resolveStateRoute, routeIssueReason } from './core/review-model.js';
import { parentModelOf as executionModelOf } from './core/review-model.js';
import { isOfficialAuto } from './core/takeover.js';
import { resolveActivation } from './mode.js';
import { classifySession, resolveRootSession, sameSessionInstance } from './core/session-kind.js';
import { createOfflineHeaderReader, OFFLINE_HEADER_WAIT_MS } from './core/session-headers.js';
import { createInstallState } from './runtime/install-state.js';
import { fileWritersSnapshot, recordBufferSnapshot } from './runtime/trace-store.js';

/** 装饰器标记所在的原型属性名（清单是主路径，SRC 回退靠它认领端点）。 */
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods';

/**
 * 保留的远程方法（顺序即清单顺序）。
 */
export const RPC_METHODS = Object.freeze([
  'getState',
  'setSessionModel',
  'setUiLanguage',
  'modelEfforts',
  'modelCatalog',
  'pendingState',
  'pendingCommand',
  'answerPending',
  'pendingSessions',
  'presetCatalog',
  'presetRepairState',
  'presetRepairPreview',
  'presetRepairConfirm',
  'presetRepairCancel',
  'traceRecords',
  'traceRecord',
]);

/** 已退役、不得再暴露的 RPC（design §12；测试据此核对清单）。 */
export const RETIRED_RPC_METHODS = Object.freeze([
  'reviewProtectionState',
  'answerReviewEvidence',
  'reviewEvidenceState',
  'reviewEvidenceWatch',
  'subscribeReviewEvidence',
  'breakerState',
  'clearBreaker',
  'migrationState',
  'acceptDataSending',
]);

/** 安全调用：读取器抛错按缺失处理（RPC 不因可选服务故障变成异常）。 */
const safe = (fn, fallback = undefined) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/** 执行模型形状校验：provider 与 model 都是非空字符串才算一条可选模型。 */
const modelPairOf = (value) => (typeof value?.provider === 'string' && value.provider.length > 0
  && typeof value?.model === 'string' && value.model.length > 0
  ? { provider: value.provider, model: value.model }
  : undefined);

/**
 * 读取宿主 `modelSelection` 投影状态（design §9.1）：0.3.0 RC 的 `session.data.getState(key)` 返回
 * `{value, meta}`（见 `@deepseek-ai/dsh-session-data`），`value` 才是 `{lastUsed, pending}`；测试替身或
 * 其他宿主可能直接给出状态对象或单条 `{provider, model}`。三种形态都接受，形状不符视为无。
 */
function modelSelectionStateOf(read) {
  if (read === null || typeof read !== 'object') return undefined;
  if (Object.hasOwn(read, 'value') && read.value !== null && typeof read.value === 'object') return read.value;
  if (Object.hasOwn(read, 'pending') || Object.hasOwn(read, 'lastUsed')) return read;
  if (typeof read.provider === 'string' || typeof read.model === 'string') return read;
  return undefined;
}

/**
 * 会话当前生效的执行模型（需求 §6.2、design §9.1）：按四级顺序回退，任一层读不到或形状不符都安全降级到下一层。
 * 1. 活动 Agent 的请求头／选项（首条消息前 Agent 尚未创建，此层为空）；
 * 2. 宿主 0.3.0 的会话级模型选择投影 `session.data.getState('modelSelection')`：`pending ?? lastUsed`（用户在输入框选模时即存在）；
 * 3. 宿主默认执行模型服务 `agentDefaultModel.currentSelection()`；
 * 4. 都没有 → `null`。
 * @param {{agent?: any, session?: any, ctx?: any}} input
 * @returns {{provider: string, model: string, source: 'request-header' | 'agent-options' | 'session-selection' | 'host-default'} | null}
 */
export function executionModelFor({ agent, session, ctx } = {}) {
  const fromAgent = safe(() => executionModelOf(agent), undefined);
  if (fromAgent !== undefined) return { provider: fromAgent.provider, model: fromAgent.model, source: fromAgent.source };
  const rawSelection = safe(() => session?.data?.getState?.('modelSelection'), undefined);
  const selection = modelSelectionStateOf(rawSelection);
  const picked = modelPairOf(selection?.pending) ?? modelPairOf(selection?.lastUsed) ?? modelPairOf(selection);
  if (picked !== undefined) return { ...picked, source: 'session-selection' };
  let hostDefault;
  try {
    hostDefault = typeof ctx?.get === 'function' ? ctx.get('agentDefaultModel', false) : ctx?.agentDefaultModel;
  } catch {
    hostDefault = undefined;
  }
  const current = safe(() => hostDefault?.currentSelection?.(), undefined);
  const fromHost = modelPairOf(current);
  if (fromHost !== undefined) return { ...fromHost, source: 'host-default' };
  return null;
}

/**
 * 运行时端口是否提供某方法。未接入（`undefined`）与装配早期的空值（`null`，`core.runtime`
 * 在运行时建立前的初值）都按「不可用」处理且不读取其属性——否则 `null` 会让 RPC 抛
 * `TypeError`，而不是按设计返回 `runtime-unavailable`。
 * @param {object | undefined | null} runtime
 * @param {string} name
 * @returns {boolean}
 */
const runtimeProvides = (runtime, name) => runtime !== undefined && runtime !== null && typeof runtime[name] === 'function';

/**
 * 宿主预设目录的一行（design §10.2“名单中的官方 `auto`”）：展示名、说明、是否默认，以及该项是否为
 * 官方 `auto`。`auto` 只在宿主的官方自动审查集成在场时出现在 `names` 里；目录里没有它时已保存名单中的
 * `auto` 仍是现行配置冲突，由调用方按 id 判定，不靠这一行。
 * 沙箱与审批策略取宿主 `resolve()` 的实际束；解析失败（未知名字）不写这两项，不猜。
 * @param {{presets?: object, defaultPreset?: string, resolve?: (name: string) => object}} service - 宿主预设服务。
 * @param {Record<string, object>} table - `service.presets`。
 * @param {string} id - 预设 id。
 * @returns {{id: string, label: string, description: string, isDefault: boolean, isAuto: boolean, sandbox?: string, approval?: string}}
 */
function presetRowOf(service, table, id) {
  const resolved = safe(() => service.resolve?.(id), undefined);
  // 官方 `auto` 只在 registerAuto 存活时出现，不在配置表里；与 repair 检查同源，
  // 用 resolve 的实时声明取名称/说明，不把配置表缺席当成匿名的 "auto"。
  const spec = (table !== null && typeof table === 'object' ? table[id] : undefined) ?? resolved ?? {};
  const row = {
    id,
    label: typeof spec.name === 'string' && spec.name.length > 0 ? spec.name : id,
    description: typeof spec.description === 'string' ? spec.description : '',
    isDefault: service?.defaultPreset === id,
    isAuto: id === 'auto',
  };
  if (resolved !== undefined && resolved !== null) {
    if (typeof resolved.sandbox === 'string') row.sandbox = resolved.sandbox;
    if (typeof resolved.approval === 'string') row.approval = resolved.approval;
  }
  return row;
}

/**
 * 把服务方法名写成网关认领用的标记。
 * @param {readonly string[]} methods
 * @returns {object}
 */
function descriptors(methods) {
  return Object.freeze({
    version: 1,
    methods: Object.freeze(methods.map((method) => Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) }))),
  });
}

/**
 * 把存储读取结果归一为四态（design §6.2）：新载体直接返回 `{state, entry?, damagedKeys?}`；
 * 旧替身返回条目对象时兼容为 `none`/`set`。读取器自身抛错按不可读处理，不冒充从未选择。
 * @param {object | undefined | null} store - 会话选择文件载体。
 * @param {string} sessionId - 会话 id。
 * @returns {{state: 'none'|'set'|'unreadable'|'corrupt'|'damaged', entry?: object, damagedKeys?: string[]}}
 */
export function readSelectionState(store, sessionId) {
  if (store === undefined || store === null || typeof store.read !== 'function') return { state: 'none' };
  let raw;
  try {
    raw = store.read(sessionId);
  } catch {
    return { state: 'unreadable' };
  }
  const states = ['none', 'set', 'unreadable', 'corrupt', 'damaged'];
  if (raw !== null && typeof raw === 'object' && states.includes(raw.state)) {
    if (raw.state === 'set') {
      const entry = raw.entry;
      if (entry === null || typeof entry !== 'object' || typeof entry.model !== 'string' || entry.model.trim().length === 0) {
        return { state: 'damaged' };
      }
      return { state: 'set', entry: { model: entry.model, effort: typeof entry.effort === 'string' ? entry.effort : '' } };
    }
    return raw;
  }
  // 旧替身载体：条目对象。
  if (raw !== null && typeof raw === 'object' && typeof raw.model === 'string' && raw.model.trim().length > 0) {
    return { state: 'set', entry: { model: raw.model, effort: typeof raw.effort === 'string' ? raw.effort : '' } };
  }
  if (raw !== null && typeof raw === 'object' && raw.model === null) return { state: 'none' };
  return { state: 'none' };
}

/**
 * 四态中会影响选择层的故障原因（design §6.2）：不可读与损坏都按“选择不可读”直接回退全局默认，
 * 但记录里的 `fallbackReason` 区分两类。
 * @param {string} state - 存储读取状态。
 * @returns {'session-choice-unreadable'|'session-choice-damaged'|undefined}
 */
export function selectionFaultReason(state) {
  if (state === 'unreadable') return 'session-choice-unreadable';
  if (state === 'corrupt' || state === 'damaged') return 'session-choice-damaged';
  return undefined;
}

/**
 * 组装会话级选择读取器：按会话 id 读文件载体（design §6.2）。文件载体没有条目时退回调用方注入的
 * `fallback`（测试替身）；生产没有旧事件折叠，`fallback` 为 `undefined`。
 * 载体四态：`set` 返回显式选择；`none` 走下一来源；`unreadable`／`corrupt`／`damaged` 返回不可解析的
 * 选择对象，让审批与状态解析按“选择不可读”直接落到全局默认（design §6.2），故障行由
 * `readSelectionState` 的四态另行下发。
 * @param {object | undefined} store - `session-store` 或旧替身。
 * @param {((session: object | undefined) => object | undefined)} [fallback] - 文件载体无条目时的回退读取器。
 * @returns {(session: object | undefined) => object | undefined}
 */
export function createSessionChoiceReader(store, fallback) {
  return (session) => {
    const id = typeof session?.id === 'string' && session.id.length > 0 ? session.id : undefined;
    if (id === undefined) return undefined;
    if (store !== undefined && store !== null) {
      const state = readSelectionState(store, id);
      if (state.state === 'set') return { kind: 'set', model: state.entry.model, effort: state.entry.effort };
      if (state.state === 'unreadable' || state.state === 'corrupt' || state.state === 'damaged') {
        return { kind: 'unreadable', state: state.state };
      }
    }
    return typeof fallback === 'function' ? fallback(session) : undefined;
  };
}

/**
 * 把目录诊断条目与本次实际路由对齐：`getState.effective` 来自审批路由的同一解析，
 * `modelIssues` 里的回退条目必须与它一致——回退前目标、原因与实际接收方三者和审批实际做的一致，
 * 页面不会同时说「将调用 A」又显示「实际使用 B」。
 *
 * - 实际路由有回退（`fallbackReason`）：按回退前目标所属层发一条条目（会话选择 → `session`，
 *   规则 → `rule`，`ruleProvider/ruleModel` 取命中规则的条件；根选择、全局默认与跟随执行模型 → `global`），
 *   原因是路由给出的实际原因；目录诊断里同一目标的条目替换为这一条，别的行级条目照常保留。
 * - 实际路由无回退：目录诊断原样保留。
 * - 实际路由 `unavailable`：目录诊断若没有覆盖到实际失败层，补一条带实际原因的条目。
 * @param {object[]} catalogIssues - `collectModelIssues` 的条目。
 * @param {object} resolution - `resolveStateRoute` 的结果。
 * @param {{effective: string, layer: string, sessionChoice: object | undefined, parent?: {provider: string, model: string}}} context - 本次状态。
 * @returns {object[]} 对齐后的条目。
 */
export function reconcileModelIssues(catalogIssues, resolution, context) {
  const issues = Array.isArray(catalogIssues) ? catalogIssues.filter((issue) => issue !== null && typeof issue === 'object') : [];
  if (resolution === undefined || resolution === null) return issues;
  const choice = context.sessionChoice;
  const requestedRef = resolution.requestedProvider !== undefined && resolution.requestedModel !== undefined
    ? `${resolution.requestedProvider}/${resolution.requestedModel}`
    : '';
  /** 作用域按回退前目标所属层：会话选择 → session，规则 → rule，其余（根选择／全局默认／跟随执行模型）→ global。 */
  const scopeOfLayer = (layer) => (layer === 'session' ? 'session' : layer === 'parent-map' ? 'rule' : 'global');
  /**
   * 映射行条件：取路由命中规则的条件（精确规则带 provider，通用规则与旧字典为 null），与设置页行条件
   * 键（`conditionKeyOf`）同口径，说明才能配到对应行；非 rule 作用域为 null／空串。
   * @param {string} scope - 条目作用域。
   * @returns {{ruleProvider: string | null, ruleModel: string}} 行条件字段。
   */
  const ruleRowOf = (scope) => (scope === 'rule' && resolution.match !== undefined
    ? { ruleProvider: resolution.match.provider, ruleModel: resolution.match.model }
    : { ruleProvider: null, ruleModel: '' });
  if (resolution.ok === true) {
    const note = fallbackNoteOf(resolution);
    if (note === undefined) return issues;
    const scope = scopeOfLayer(note.layer);
    // 回退前目标原文：会话层取会话选择；映射层取目录诊断里**同一目标**的 configured（保留规则目标原文
    // 写法），没有同目标条目时用解析出的完整引用。
    const sameTarget = requestedRef === '' ? undefined : issues.find((issue) => issue.scope === 'rule' && issue.configured === requestedRef);
    const configured = scope === 'session'
      ? String(choice?.model ?? resolution.requestedModel ?? '')
      : String(sameTarget?.configured ?? requestedRef);
    const entry = {
      scope,
      ...ruleRowOf(scope),
      configured,
      reason: resolution.reason ?? routeIssueReason(note.code),
      effectiveLayer: context.layer,
      effectiveModel: context.effective,
    };
    // 只替换**同一目标**的目录条目（它说的就是这次回退，原因以路由为准）；别的行级条目照常保留，
    // 设置页按行条件配对时每行仍有自己的说明（design §7.2）。
    return [...issues.filter((issue) => issue.scope !== scope || (scope === 'rule' && issue.configured !== configured)), entry];
  }
  // 实际路由不可用：目录诊断没覆盖到实际失败层时补一条，原因取**回退前目标被跳过**的原因（首条说明），
  // 不取最终失败码——条目说的是 configured 这个目标为何没被用，不是终点为何也不可用。
  const note = fallbackNoteOf(resolution);
  if (note === undefined || requestedRef === '') return issues;
  const scope = scopeOfLayer(note.layer);
  const covered = issues.some((issue) => issue.scope === scope && issue.effectiveLayer === 'unavailable');
  if (covered) return issues;
  return [
    ...issues,
    {
      scope,
      ...ruleRowOf(scope),
      configured: scope === 'session' ? String(choice?.model ?? requestedRef) : requestedRef,
      reason: routeIssueReason(note.code),
      effectiveLayer: 'unavailable',
      effectiveModel: '',
    },
  ];
}

/**
 * 安装状态（design §10.2）：核心状态转成四态 `complete|incomplete|failed|unknown`；失败时带原因码与
 * 核心给出的详细原因（`detail`）。
 * @param {object} core - `coreOf(ctx)` 的返回值。
 * @returns {{status: string, reason?: string, detail?: string}}
 */
export function installStatusOf(core) {
  const state = core?.state;
  const detail = () => {
    const text = typeof core?.detail === 'string' ? core.detail : (typeof core?.reason === 'string' ? core.reason : '');
    return text.length > 0 ? text : undefined;
  };
  if (state === 'unavailable') {
    const reason = typeof core?.reasonCode === 'string' && core.reasonCode.length > 0
      ? core.reasonCode
      : String(core?.reason ?? 'unavailable');
    const text = detail();
    return { status: 'failed', reason, ...(text === undefined ? {} : { detail: text }) };
  }
  if (state === 'constructing') return { status: 'incomplete' };
  // 宿主启动时没有这份 bundle、运行中才启用：本次进程的安装注册可能只完成了一部分，
  // 不能把“管理器显示已启用”当成服务已恢复；如实要求保存工作后重启再核对。
  if (state === 'accepting' && core?.startedAtBoot === false) {
    return { status: 'restart-required', reason: 'enabled-after-host-start' };
  }
  if (state === 'accepting') return { status: 'complete' };
  if (state === 'disabled') return { status: 'incomplete', reason: 'plugin-disabled' };
  if (state === 'stopping' || state === 'stopped') return { status: 'complete', reason: 'plugin-stopped' };
  return { status: 'unknown' };
}

/** 未确认流熔断阈值的缺省值（design §7.4：默认 2，单条不触发；运行时未接入时安全缺省）。 */
const STREAM_SUSPEND_THRESHOLD_DEFAULT = 2;

/** 并发配置的缺省值（与 config 表一致，运行时未接入或配置快照缺失时安全缺省）；`max: null`＝不限。 */
const CONCURRENCY_LIMITS_DEFAULT = Object.freeze({
  max: 4,
  perTask: 1,
  models: [],
});

/** 上限类数值：正整数原样取整；显式空串（不限）为 `null`；其余回落缺省。 */
const concurrencyNumber = (value, fallback) => (value === '' ? null : Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback);

/** 模型级限速行：`max` 必为 `>= 1` 的整数；非法行不列出（配置校验已另报 `configError`）。 */
function normalizeConcurrencyModels(value) {
  if (!Array.isArray(value)) return [];
  const rows = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') continue;
    const provider = typeof entry.provider === 'string' ? entry.provider.trim() : '';
    const model = typeof entry.model === 'string' ? entry.model.trim() : '';
    if (provider.length === 0 || model.length === 0) continue;
    const max = Number.isSafeInteger(entry.max) && entry.max >= 1 ? entry.max : 0;
    if (max === 0) continue;
    rows.push({ provider, model, max });
  }
  return rows;
}

function concurrencyLimitsOf(source) {
  if (source === null || typeof source !== 'object') return undefined;
  const raw = source.limits !== null && typeof source.limits === 'object'
    ? source.limits
    : (source.config?.concurrency !== null && typeof source.config?.concurrency === 'object'
      ? source.config.concurrency
      : (source.concurrency !== null && typeof source.concurrency === 'object' ? source.concurrency : source));
  const hasAny = raw.max === '' || raw.max === null || Number.isFinite(raw.max) || Number.isFinite(raw.perTask) || Array.isArray(raw.models);
  if (!hasAny) return undefined;
  return {
    max: raw.max === null ? null : concurrencyNumber(raw.max, CONCURRENCY_LIMITS_DEFAULT.max),
    perTask: concurrencyNumber(raw.perTask, CONCURRENCY_LIMITS_DEFAULT.perTask),
    models: Array.isArray(raw.models) ? normalizeConcurrencyModels(raw.models) : [],
  };
}

/**
 * 归一一条被熔断路由：只保留可显示且已声明的三字段。
 * @param {unknown} entry - 运行时/登记表给出的路由项。
 * @returns {{provider: string, model: string, unconfirmedOutstanding: number} | undefined}
 */
function suspendedRouteOf(entry) {
  if (entry === null || typeof entry !== 'object') return undefined;
  const provider = typeof entry.provider === 'string' ? entry.provider.trim() : '';
  const model = typeof entry.model === 'string' ? entry.model.trim() : '';
  if (provider.length === 0 || model.length === 0) return undefined;
  const rawCount = entry.unconfirmedOutstanding ?? entry.count ?? entry.outstanding ?? entry.unconfirmed;
  const count = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
  return { provider, model, unconfirmedOutstanding: count };
}

/** 进程级残留登记表/文件写队列在 globalThis 上的固定键（design §7.4、§8.5）。 */
const RESIDUAL_REGISTRY_KEYS = Object.freeze([
  Symbol.for('approve-for-me.stream-residual-registry'),
  'approve-for-me.stream-residual-registry',
]);

/** 同一宿主进程里运行时实例可能各自持有登记表；`getState` 兼容旧实例与进程级登记表的读数。 */
function globalResidualRegistry() {
  for (const key of RESIDUAL_REGISTRY_KEYS) {
    try {
      const value = globalThis[key];
      if (value !== null && typeof value === 'object') return value;
    } catch {
      // 忽略读不到的全局键。
    }
  }
  return undefined;
}

/**
 * 收集运行时、核心状态与登记表可能提供的快照对象；同一对象只收集一次。
 * 读取器抛错不影响其他来源，缺字段按安全默认值给出。
 */
function runtimeSnapshotsOf(runtime, core) {
  const candidates = [];
  const seen = new Set();
  const push = (value) => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    candidates.push(value);
  };
  const read = (owner) => {
    if (owner === null || typeof owner !== 'object') return;
    for (const name of ['snapshot', 'concurrencySnapshot', 'concurrencyState', 'streamConcurrency', 'deliverySnapshot', 'deliveryState']) {
      if (typeof owner[name] !== 'function') continue;
      try {
        push(owner[name]());
      } catch {
        // 单个读取器抛错不阻断其余来源。
      }
    }
  };
  // 进程级登记表是残留计数、熔断与预留位的唯一来源，优先于运行时实例可能尚未同步的本地读数。
  const owners = [globalResidualRegistry(), runtime, core, runtime?.residualRegistry, core?.residualRegistry];
  for (const owner of owners) {
    read(owner);
    push(owner);
  }
  try {
    if (typeof runtime?.stats === 'function') {
      const stats = runtime.stats();
      push(stats);
      push(stats?.concurrency);
      push(stats?.residuals);
      push(stats?.delivery);
    }
  } catch {
    // stats 不可用按缺失处理。
  }
  for (const candidate of [...candidates]) {
    push(candidate.concurrency);
    push(candidate.delivery);
    push(candidate.residuals);
  }
  return candidates;
}

const routeKeyOf = (provider, model) => `${provider}\u0000${model}`;

/** 正整数上限归一（`admittedCap`／`CapMax_R` 取得执行位时的有效上限）；非法或为 0 时视为未知。 */
const capOf = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined);
const maxCap = (left, right) => {
  const a = capOf(left);
  const b = capOf(right);
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
};

/** 从路由键 `provider/model` 或路由对象归一出一组 provider/model。 */
function routePairOf(entry, key) {
  const provider = typeof entry?.provider === 'string' ? entry.provider.trim() : '';
  const model = typeof entry?.model === 'string' ? entry.model.trim() : '';
  if (provider.length > 0 && model.length > 0) return { provider, model };
  const text = typeof key === 'string' ? key : '';
  const slash = text.indexOf('/');
  if (slash > 0 && slash < text.length - 1) return { provider: text.slice(0, slash).trim(), model: text.slice(slash + 1).trim() };
  return undefined;
}

/**
 * 从 `reservedSlots` 的数组/映射形态累计每条路由的占位数量、持位原因计数与准入上限（同一来源内累加，不同来源取较大值避免重复计数）。
 * 条目可以是逐笔保留位（带 `reservationId`/`callKey`/`sessionId`/`admittedCap`/`holdReasons`）、带 `reservations[]` 的路由汇总，
 * 或只有 `count`/`reasonCounts` 的路由汇总。一个作业可有多个持位原因，分类数分别计数、不相加当作名额；
 * `admittedCap` 取该路由各保留位取得执行位时有效上限的最大值（design §7.4「在途上界」）。
 * @param {unknown} value
 * @param {Map<string, {count: number, reasonCounts?: Record<string, number>, admittedCap?: number}>} target
 */
function reservedSlotsFrom(value, target) {
  if (value === null || value === undefined) return;
  const HOLD_REASONS = ['model-wait', 'investigation', 'host-read', 'other-work'];
  const reasonCountsOf = (entry) => {
    const explicit = entry?.reasonCounts !== null && typeof entry?.reasonCounts === 'object' && !Array.isArray(entry.reasonCounts)
      ? entry.reasonCounts
      : undefined;
    const out = {};
    for (const reason of HOLD_REASONS) {
      const value = explicit?.[reason];
      if (Number.isFinite(value) && value >= 0) out[reason] = Math.floor(value);
    }
    if (Array.isArray(entry?.reservations) || Array.isArray(entry?.holdReasons)) {
      const items = Array.isArray(entry.reservations) ? entry.reservations : [entry];
      for (const reason of HOLD_REASONS) {
        if (out[reason] !== undefined) continue;
        const derived = items.filter((item) => Array.isArray(item?.holdReasons) && item.holdReasons.includes(reason)).length;
        if (derived > 0) out[reason] = derived;
      }
    }
    return Object.keys(out).length === 0 ? undefined : out;
  };
  const source = new Map();
  const add = (entry, key) => {
    let route;
    let count = 0;
    let cap;
    let reasons;
    if (entry !== null && typeof entry === 'object') {
      route = routePairOf(entry, key);
      if (route === undefined) return;
      const raw = entry.count ?? entry.reserved ?? entry.slots;
      if (Number.isFinite(raw) && raw > 0) count = Math.floor(raw);
      else if (Array.isArray(entry.reservations)) count = entry.reservations.length;
      else if (entry.reservationId !== undefined || entry.callKey !== undefined) count = 1;
      else return;
      cap = capOf(entry.admittedCap ?? entry.capMax ?? entry.cap);
      reasons = reasonCountsOf(entry);
      if (Array.isArray(entry.reservations)) {
        for (const item of entry.reservations) cap = maxCap(cap, item?.admittedCap);
      }
    } else {
      route = routePairOf(undefined, key);
      count = Number.isFinite(entry) && entry > 0 ? Math.floor(entry) : 0;
    }
    if (route === undefined || count <= 0) return;
    const dedupKey = routeKeyOf(route.provider, route.model);
    const prior = source.get(dedupKey);
    const mergedReasons = { ...(prior?.reasonCounts ?? {}) };
    for (const [reason, value] of Object.entries(reasons ?? {})) mergedReasons[reason] = (mergedReasons[reason] ?? 0) + value;
    source.set(dedupKey, {
      count: (prior?.count ?? 0) + count,
      ...(Object.keys(mergedReasons).length === 0 ? {} : { reasonCounts: mergedReasons }),
      admittedCap: maxCap(prior?.admittedCap, cap),
    });
  };
  if (value instanceof Map) {
    for (const [key, entry] of value.entries()) {
      if (Array.isArray(entry)) for (const item of entry) add(item, key);
      else add(entry, key);
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) add(entry, undefined);
  } else if (typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (Array.isArray(entry)) for (const item of entry) add(item, key);
      else add(entry, key);
    }
  }
  for (const [key, slot] of source) {
    const prior = target.get(key) ?? { count: 0, admittedCap: undefined };
    let reasonCounts;
    if (slot.reasonCounts !== undefined || prior.reasonCounts !== undefined) {
      reasonCounts = {};
      const reasons = new Set([...Object.keys(prior.reasonCounts ?? {}), ...Object.keys(slot.reasonCounts ?? {})]);
      for (const reason of reasons) {
        reasonCounts[reason] = Math.max(prior.reasonCounts?.[reason] ?? 0, slot.reasonCounts?.[reason] ?? 0);
      }
    }
    target.set(key, {
      count: Math.max(prior.count, slot.count),
      ...(reasonCounts === undefined ? {} : { reasonCounts }),
      admittedCap: maxCap(prior.admittedCap, slot.admittedCap),
    });
  }
}

/**
 * 归一登记表给出的 `CapMax_R` 表（design §7.4「在途上界」：相关条目所带 `admittedCap` 的最大值，相关条目清空后为 0）：
 * 只列相关条目非空的路由；没有可识别的条目时返回 `undefined`，由调用方按保留位与残留条目推导。
 * @param {unknown} value - 数组、Map 或对象映射。
 * @returns {Array<{provider: string, model: string, capMax: number}> | undefined}
 */
function capMaxRowsOf(value) {
  if (value === null || value === undefined) return undefined;
  const rows = new Map();
  const add = (entry, key) => {
    if (entry === null || entry === undefined) return;
    let route;
    let cap;
    if (typeof entry === 'object') {
      route = routePairOf(entry, key);
      cap = capOf(entry.capMax ?? entry.max ?? entry.value);
    } else {
      route = routePairOf(undefined, key);
      cap = capOf(entry);
    }
    if (route === undefined || cap === undefined) return;
    rows.set(routeKeyOf(route.provider, route.model), { provider: route.provider, model: route.model, capMax: cap });
  };
  if (Array.isArray(value)) {
    for (const entry of value) add(entry, undefined);
  } else if (value instanceof Map) {
    for (const [key, entry] of value.entries()) add(entry, key);
  } else if (typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) add(entry, key);
  } else {
    return undefined;
  }
  if (rows.size === 0) return undefined;
  return [...rows.values()].sort((a, b) => b.capMax - a.capMax || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
}

/**
 * 从运行时可能给出的多种形态里提取 `getState.concurrency`（design §7.4、§10.1）：进程级残留登记表
 * 与预留位由运行时实例接管，`getState` 只读它的当前读数。兼容 `concurrencyState()`／`concurrencySnapshot()`／
 * `streamConcurrency()`／`stats()`／登记表快照，以及 `routeSuspended` 的数组或对象映射；任何字段缺失都按安全默认值给出。
 * @param {object | undefined} runtime - 运行时实例。
 * @param {object | undefined} core - 运行状态。
 * @param {object | undefined} [config] - 生效配置快照（并发上限来自生效层；缺省时取运行时快照或默认值）。
 * @returns {{max: number|null, perTask: number, models: Array<{provider: string, model: string, max: number}>, running: number, queued: number, unconfirmedStreams: number, unconfirmedStreamsOverflowed: number, routeSuspended: Array<{provider: string, model: string, unconfirmedOutstanding: number}>, reservedSlots: Array<{provider: string, model: string, count: number, admittedCap?: number}>, globalReserved: number, capMax: Array<{provider: string, model: string, capMax: number}>, capMaxSource?: 'registry' | 'derived', streamSuspendThreshold: number}}
 *   `max` 为 `null` 表示全局不限（配置 `""`）；`capMax` 只列有上界的路由，不限的路由不列出。
 */
export function concurrencySnapshotOf(runtime, core, config) {
  const candidates = runtimeSnapshotsOf(runtime, core);
  let threshold;
  let unconfirmed;
  let overflowed;
  let suspended;
  let limits = concurrencyLimitsOf(config);
  let running;
  let schedulerRunning;
  let queued;
  let globalReserved;
  let registryCapMax;
  const reserved = new Map();
  const residualCaps = new Map();
  for (const candidate of candidates) {
    if (threshold === undefined && Number.isFinite(candidate.streamSuspendThreshold ?? candidate.suspendThreshold)) {
      threshold = candidate.streamSuspendThreshold ?? candidate.suspendThreshold;
    }
    if (unconfirmed === undefined && Number.isFinite(candidate.unconfirmedStreams)) unconfirmed = candidate.unconfirmedStreams;
    if (overflowed === undefined && Number.isFinite(candidate.unconfirmedStreamsOverflowed)) overflowed = candidate.unconfirmedStreamsOverflowed;
    if (suspended === undefined && candidate.routeSuspended !== undefined) suspended = candidate.routeSuspended;
    if (suspended === undefined && candidate.suspendedRoutes !== undefined) suspended = candidate.suspendedRoutes;
    if (suspended === undefined && candidate.suspended !== undefined) suspended = candidate.suspended;
    if (candidate.reservedSlots !== undefined) reservedSlotsFrom(candidate.reservedSlots, reserved);
    if (globalReserved === undefined && Number.isFinite(candidate.globalReserved) && candidate.globalReserved >= 0) {
      globalReserved = Math.floor(candidate.globalReserved);
    }
    if (registryCapMax === undefined) registryCapMax = capMaxRowsOf(candidate.capMax);
    // 残留条目所带 `admittedCap`（该笔取得路由执行位时的有效上限）参与推导 `CapMax_R`；没有路由或上限的条目跳过。
    if (Array.isArray(candidate.residuals)) {
      for (const item of candidate.residuals) {
        if (item === null || typeof item !== 'object') continue;
        const route = routePairOf({ provider: item.route?.provider ?? item.provider, model: item.route?.model ?? item.model }, item.route);
        const cap = capOf(item.admittedCap);
        if (route === undefined || cap === undefined) continue;
        const key = routeKeyOf(route.provider, route.model);
        residualCaps.set(key, maxCap(residualCaps.get(key), cap));
      }
    }
    if (limits === undefined) limits = concurrencyLimitsOf(candidate);
    if (running === undefined) {
      const value = candidate.running ?? candidate.currentRunning ?? candidate.current?.running;
      if (Number.isFinite(value) && value >= 0) running = Math.floor(value);
    }
    if (schedulerRunning === undefined) {
      const value = candidate.scheduler?.running ?? candidate.schedulerRunning;
      if (Number.isFinite(value) && value >= 0) schedulerRunning = Math.floor(value);
    }
    if (queued === undefined) {
      const value = candidate.queued ?? candidate.currentQueued ?? candidate.current?.queued ?? candidate.scheduler?.queued;
      if (Number.isFinite(value) && value >= 0) queued = Math.floor(value);
    }
  }
  const effectiveLimits = limits ?? CONCURRENCY_LIMITS_DEFAULT;
  const rows = [];
  if (Array.isArray(suspended)) {
    for (const entry of suspended) {
      const row = suspendedRouteOf(entry);
      if (row !== undefined) rows.push(row);
    }
  } else if (suspended !== null && typeof suspended === 'object') {
    const entries = suspended instanceof Map
      ? [...suspended.entries()].map(([key, value]) => (value !== null && typeof value === 'object'
        ? { key, ...value }
        : { key, unconfirmedOutstanding: value }))
      : Object.entries(suspended).map(([key, value]) => (value !== null && typeof value === 'object'
        ? { key, ...value }
        : { key, unconfirmedOutstanding: value }));
    for (const entry of entries) {
      let row = suspendedRouteOf(entry);
      if (row === undefined && typeof entry.key === 'string') {
        const route = routePairOf(undefined, entry.key);
        if (route !== undefined) row = suspendedRouteOf({ ...entry, ...route });
      }
      if (row !== undefined) rows.push(row);
    }
  }
  const dedup = new Map();
  for (const row of rows) {
    const key = routeKeyOf(row.provider, row.model);
    const prior = dedup.get(key);
    if (prior === undefined || row.unconfirmedOutstanding > prior.unconfirmedOutstanding) dedup.set(key, row);
  }
  const routeSuspended = [...dedup.values()].sort((a, b) => b.unconfirmedOutstanding - a.unconfirmedOutstanding
    || a.provider.localeCompare(b.provider)
    || a.model.localeCompare(b.model));
  const reservedSlots = [...reserved.entries()].map(([key, slot]) => {
    const [provider, model] = key.split('\u0000');
    const admittedCap = capOf(slot.admittedCap);
    return {
      provider,
      model,
      count: slot.count,
      ...(slot.reasonCounts === undefined ? {} : { reasonCounts: { ...slot.reasonCounts } }),
      ...(admittedCap === undefined ? {} : { admittedCap }),
    };
  }).sort((a, b) => b.count - a.count || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
  const totalReserved = reservedSlots.reduce((sum, slot) => sum + slot.count, 0);
  // `CapMax_R`（design §7.4「在途上界」）：登记表给出时直接采用（它含在途审查、保留位与残留条目）；读不到时按保留位与
  // 残留条目所带 `admittedCap` 推导——推导值是下界，没有带 `admittedCap` 相关条目的路由不列出——并用 `capMaxSource`
  // 注明来源，客户端不把推导值当成登记表的读数。
  let capMax;
  let capMaxSource;
  if (registryCapMax !== undefined) {
    capMax = registryCapMax;
    capMaxSource = 'registry';
  } else {
    const derived = new Map();
    for (const [key, slot] of reserved) derived.set(key, maxCap(derived.get(key), slot.admittedCap));
    for (const [key, cap] of residualCaps) derived.set(key, maxCap(derived.get(key), cap));
    capMax = [...derived.entries()]
      .filter(([, cap]) => capOf(cap) !== undefined)
      .map(([key, cap]) => {
        const [provider, model] = key.split('\u0000');
        return { provider, model, capMax: cap };
      })
      .sort((a, b) => b.capMax - a.capMax || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
    capMaxSource = capMax.length > 0 ? 'derived' : undefined;
  }
  const count = Number.isFinite(threshold) && threshold > 0 ? Math.floor(threshold) : STREAM_SUSPEND_THRESHOLD_DEFAULT;
  let total = Number.isFinite(unconfirmed) && unconfirmed >= 0 ? Math.floor(unconfirmed) : undefined;
  if (total === undefined) {
    for (const candidate of candidates) {
      const table = candidate.routeUnconfirmed ?? candidate.unconfirmedOutstanding;
      if (table === null || typeof table !== 'object' || Array.isArray(table)) continue;
      let computed = 0;
      let saw = false;
      const entries = table instanceof Map ? table.values() : Object.values(table);
      for (const value of entries) {
        if (Number.isFinite(value) && value > 0) {
          computed += Math.floor(value);
          saw = true;
        }
      }
      if (saw) {
        total = computed;
        break;
      }
    }
    if (total === undefined) total = 0;
  }
  return {
    max: effectiveLimits.max,
    perTask: effectiveLimits.perTask,
    models: effectiveLimits.models,
    // 当前运行数把登记表转存的路由保留位计入；运行时报文明确给出当前运行数时按它的口径（已含保留位），
    // 只有从调度器统计推导时补入保留位，避免新实例把旧实例占用的路由位显示成空闲。
    running: running ?? ((schedulerRunning ?? 0) + totalReserved),
    queued: queued ?? 0,
    unconfirmedStreams: total,
    unconfirmedStreamsOverflowed: Number.isFinite(overflowed) && overflowed >= 0 ? Math.floor(overflowed) : 0,
    routeSuspended,
    reservedSlots,
    // 全局准入按 `globalMax − globalReserved − 本实例在途` 扣除；登记表没有给出总数时按各路由保留位之和。
    globalReserved: globalReserved ?? totalReserved,
    capMax,
    ...(capMaxSource === undefined ? {} : { capMaxSource }),
    streamSuspendThreshold: count,
  };
}

/** 残留交付事件的两个出口；失败条目另有运行时正常审计触发的 `audit-file`（轮转/删除失败，design §8.2）。 */
const EVENT_OUTLETS = Object.freeze(['record', 'audit']);
const OUTLETS = Object.freeze([...EVENT_OUTLETS, 'audit-file']);
const FILE_OPERATIONS = Object.freeze(['append', 'rotate', 'delete']);
const HEAD_OPERATIONS = Object.freeze(['append', 'rotate', 'delete']);
const TERMINAL_OUTLET_STATES = new Set(['done', 'failed', 'uncertain']);

/** 把队列操作字符串归一为 `append`/`rotate`/`delete`（`audit-append`、`record-append` 都是追加）；不认识的按追加。 */
function headOperationOf(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (HEAD_OPERATIONS.includes(text)) return text;
  const suffix = FILE_OPERATIONS.find((operation) => text.endsWith(`-${operation}`));
  return suffix ?? 'append';
}

function outletStateOf(entry, outlet) {
  const direct = entry?.[`${outlet}State`] ?? entry?.outlets?.[outlet]?.state ?? (typeof entry?.outlets?.[outlet] === 'string' ? entry.outlets[outlet] : undefined);
  if (typeof direct === 'string') return direct;
  const done = entry?.[`${outlet}Done`] ?? entry?.outlets?.[outlet]?.done;
  if (done === true) return 'done';
  if (done === false) return 'pending';
  return undefined;
}

/** 归一一条仍在途的残留交付事件；两个出口都终结的事件由失败摘要承载，不留在活动列表里。 */
function deliveryEventOf(entry) {
  if (entry === null || typeof entry !== 'object') return undefined;
  const eventId = typeof entry.eventId === 'string' ? entry.eventId : '';
  const residualId = typeof entry.residualId === 'string' ? entry.residualId : '';
  if (eventId.length === 0 || residualId.length === 0) return undefined;
  const eventKind = typeof entry.eventKind === 'string' && entry.eventKind.length > 0
    ? entry.eventKind
    : (typeof entry.streamExit?.status === 'string' ? entry.streamExit.status : 'unconfirmed');
  const recordState = outletStateOf(entry, 'record');
  const auditState = outletStateOf(entry, 'audit');
  const recordDone = typeof entry.recordDone === 'boolean' ? entry.recordDone : recordState === 'done';
  const auditDone = typeof entry.auditDone === 'boolean' ? entry.auditDone : auditState === 'done';
  const terminalBoth = (recordState !== undefined && TERMINAL_OUTLET_STATES.has(recordState))
    && (auditState !== undefined && TERMINAL_OUTLET_STATES.has(auditState));
  if ((recordDone && auditDone) || terminalBoth) return undefined;
  if (entry.state === 'done' || entry.state === 'failed' || entry.state === 'uncertain') return undefined;
  const writing = [];
  if (Array.isArray(entry.writingOutlets)) {
    for (const outlet of entry.writingOutlets) {
      if (EVENT_OUTLETS.includes(outlet) && !writing.includes(outlet)) writing.push(outlet);
    }
  }
  for (const outlet of EVENT_OUTLETS) {
    if ((outlet === 'record' ? recordState : auditState) === 'writing' && !writing.includes(outlet)) writing.push(outlet);
  }
  return { eventId, residualId, eventKind, recordDone, auditDone, writingOutlets: writing };
}

/**
 * 归一一条失败/不确定出口摘要。残留事件按 `eventId`/`residualId`/出口标识；运行时正常审计触发的轮转/删除失败没有
 * `eventId`/`residualId`（两者为空串），`outlet` 记 `audit-file` 并带 `path` 与 `operation`（design §8.2、§8.5）。
 */
function deliveryFailureOf(entry) {
  if (entry === null || typeof entry !== 'object') return undefined;
  const outlet = entry.outlet === 'row' ? 'record' : OUTLETS.includes(entry.outlet) ? entry.outlet : undefined;
  const state = entry.state === 'failed' || entry.state === 'uncertain' ? entry.state : undefined;
  if (outlet === undefined || state === undefined) return undefined;
  const eventId = typeof entry.eventId === 'string' ? entry.eventId : '';
  const residualId = typeof entry.residualId === 'string' ? entry.residualId : '';
  const rawAttempts = Number.isFinite(entry.attempts) && entry.attempts >= 0 ? Math.floor(entry.attempts) : 0;
  const lastError = typeof entry.lastError === 'string'
    ? entry.lastError
    : (typeof entry.error === 'string' ? entry.error : '');
  const row = { eventId, residualId, outlet, state, attempts: rawAttempts, lastError };
  if (outlet === 'audit-file') {
    const path = typeof entry.path === 'string' && entry.path.length > 0 ? entry.path : '';
    const operation = FILE_OPERATIONS.includes(entry.operation) ? entry.operation : undefined;
    if (path.length > 0) row.path = path;
    if (operation !== undefined) row.operation = operation;
  }
  return row;
}

/** 归一一条文件写队列占用：路径、队首操作类型（`append`/`rotate`/`delete`）与排队数。 */
function fileWriterOf(entry, key) {
  if (entry === null || typeof entry !== 'object') return undefined;
  const path = typeof entry.path === 'string' ? entry.path.trim() : (typeof key === 'string' ? key.trim() : '');
  if (path.length === 0) return undefined;
  const operation = headOperationOf([entry.headOperation, entry.operation, entry.head, entry.op, entry.type]
    .find((value) => typeof value === 'string' && value.length > 0));
  const rawQueued = entry.queued ?? entry.pending ?? entry.waiting ?? entry.count ?? 0;
  const queued = Number.isFinite(rawQueued) && rawQueued >= 0 ? Math.floor(rawQueued) : 0;
  return { path, headOperation: operation, queued };
}

function fileWritersFrom(value, target) {
  if (value === null || value === undefined) return false;
  const add = (entry, key) => {
    const row = fileWriterOf(entry, key);
    if (row === undefined) return;
    const prior = target.get(row.path);
    if (prior === undefined || row.queued > prior.queued) target.set(row.path, row);
  };
  if (Array.isArray(value)) {
    for (const entry of value) add(entry, undefined);
    return true;
  }
  if (value instanceof Map) {
    for (const [key, entry] of value.entries()) add(entry, key);
    return true;
  }
  if (typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) add(entry, key);
    return true;
  }
  return false;
}

/**
 * 从运行时、核心状态与登记表提取 `getState.delivery` 与停用报告共用的交付视图（design §8.4、§8.5、§10.1）。
 * 失败摘要保持有界并以 `failureOverflowed` 报告截断数；文件写队列未空闲项合并进程级真实队列，
 * 运行时报文缺失时也不会把本进程正在排队的文件写作报成空闲。
 * @param {object | undefined} runtime
 * @param {object | undefined} core
 * @returns {{events: Array<object>, failures: Array<object>, failureOverflowed: number, fileWriters: Array<{path: string, headOperation: 'append' | 'rotate' | 'delete', queued: number}>, records?: object}}
 *   `records` 是普通记录的暂存读数（行数、字节、未决写者、各类丢失计数、结果不确定数与最近受影响项）。
 */
export function deliverySnapshotOf(runtime, core) {
  const candidates = runtimeSnapshotsOf(runtime, core);
  const events = [];
  const failures = [];
  const fileWriters = new Map();
  const eventKeys = new Set();
  const failureKeys = new Set();
  let failureOverflowed;
  let auditFileOverflowed;
  // 失败摘要按 `(eventId, residualId, outlet, path, operation)` 去重后合并：登记表与运行时可能带回同一份，审计文件的
  // 轮转/删除失败（`outlet: 'audit-file'`）另成一源，不因登记表先到而被挡掉。
  const addFailures = (rawFailures) => {
    if (!Array.isArray(rawFailures)) return;
    for (const entry of rawFailures) {
      const row = deliveryFailureOf(entry);
      if (row === undefined) continue;
      const key = `${row.eventId}\u0000${row.residualId}\u0000${row.outlet}\u0000${row.path ?? ''}\u0000${row.operation ?? ''}`;
      if (failureKeys.has(key)) continue;
      failureKeys.add(key);
      failures.push(row);
    }
  };
  for (const candidate of candidates) {
    const rawEvents = candidate.events ?? candidate.residualEvents;
    if (Array.isArray(rawEvents) && events.length === 0) {
      for (const entry of rawEvents) {
        const row = deliveryEventOf(entry);
        if (row === undefined) continue;
        const key = `${row.eventId}\u0000${row.residualId}`;
        if (eventKeys.has(key)) continue;
        eventKeys.add(key);
        events.push(row);
      }
    }
    addFailures(candidate.failures ?? candidate.deliveryFailures);
    if (failureOverflowed === undefined && Number.isFinite(candidate.failureOverflowed)) {
      failureOverflowed = Math.max(0, Math.floor(candidate.failureOverflowed));
    }
    if (failureOverflowed === undefined && Number.isFinite(candidate.deliveryFailureOverflowed)) {
      failureOverflowed = Math.max(0, Math.floor(candidate.deliveryFailureOverflowed));
    }
    if (candidate.fileWriters !== undefined) fileWritersFrom(candidate.fileWriters, fileWriters);
  }
  // 审计文件的轮转/删除失败由运行时正常审计触发、不经过登记表（design §8.2）：从核心状态或运行时持有的审计文件句柄读交付快照。
  const auditFile = core?.auditFile ?? runtime?.auditFile;
  if (auditFile !== null && typeof auditFile === 'object' && typeof auditFile.deliverySnapshot === 'function') {
    try {
      const snapshot = auditFile.deliverySnapshot();
      addFailures(snapshot?.failures);
      if (auditFileOverflowed === undefined && Number.isFinite(snapshot?.failureOverflowed)) {
        auditFileOverflowed = Math.max(0, Math.floor(snapshot.failureOverflowed));
      }
    } catch {
      // 审计文件快照不可读按缺失处理，不影响登记表读数。
    }
  }
  const shared = globalResidualRegistry()?.auditFailures;
  addFailures(shared?.failures);
  auditFileOverflowed ??= shared?.failureOverflowed;
  // 本进程 trace-store 队列是文件写的真实在途状态；运行时报文尚未带上时补入，已带上的按路径取较大排队数。
  let localWriters;
  try {
    localWriters = fileWritersSnapshot();
  } catch {
    localWriters = [];
  }
  fileWritersFrom(localWriters, fileWriters);
  // 普通记录的有界暂存读数（design §8.5 第 5 条）：进程级登记表是唯一来源，不随运行时报文缺失而报零。
  let records;
  for (const candidate of candidates) {
    const value = candidate.records ?? candidate.recordBuffer;
    if (value !== null && typeof value === 'object') { records = value; break; }
  }
  try {
    // 登记表读数优先于运行时报文：报文是某一实例的快照，登记表是进程合计。
    records = recordBufferSnapshot();
  } catch {
    // 登记表不可读时沿用运行时报文；都没有按缺失处理。
  }
  return {
    events,
    failures,
    failureOverflowed: (failureOverflowed ?? 0) + (auditFileOverflowed ?? 0),
    fileWriters: [...fileWriters.values()].sort((a, b) => a.path.localeCompare(b.path)),
    ...(records === undefined ? {} : { records }),
  };
}

/**
 * 待审队列/预留登记表里的待审条目（停用报告与健康行数据共用；运行时报文优先）。
 * @param {object | undefined} runtime
 * @param {object | undefined} core
 * @returns {object[]}
 */
export function pendingReviewsSnapshotOf(runtime, core) {
  for (const candidate of runtimeSnapshotsOf(runtime, core)) {
    const value = candidate.pendingReviews;
    if (Array.isArray(value)) return value;
    if (value instanceof Map) return [...value.values()];
    if (value !== null && typeof value === 'object' && candidate !== runtime && candidate !== core) {
      const values = Object.values(value);
      if (values.length > 0 && values.every((entry) => entry !== null && typeof entry === 'object')) return values;
    }
  }
  return [];
}

/**
 * 宿主会话读取（与服务的 sessionOf 同口径）：id 前缀两种形态逐级回退，不猜别的会话。
 * @param {object} ctx - 宿主上下文。
 * @param {string} sessionId - 会话 id。
 * @returns {object | undefined}
 */
function sessionOfCtx(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
  const store = ctx?.sessions;
  if (store === undefined || store === null) return undefined;
  const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId;
  return safe(() => store.get?.(sessionId) ?? store.get?.(bare)
    ?? (store.list?.() ?? []).find((entry) => entry?.id === sessionId || entry?.id === bare), undefined);
}

/** 宿主预设服务（只读）。 */
function permissionPresetsOfCtx(ctx) {
  return safe(() => ctx?.get?.('permissionPresets'), undefined) ?? safe(() => ctx?.permissionPresets, undefined);
}

/** 可选宿主服务读取：先按可缺省查询，再退回 ctx 属性；缺失不抛错、不阻断启动。 */
function optionalServiceOfCtx(ctx, name) {
  let viaGet;
  if (typeof ctx?.get === 'function') {
    try {
      viaGet = ctx.get(name, false);
    } catch {
      viaGet = undefined;
    }
  }
  if (viaGet !== undefined && viaGet !== null) return viaGet;
  try {
    return ctx?.[name];
  } catch {
    return undefined;
  }
}

function abortSignalOf(candidate) {
  return candidate !== undefined && candidate !== null
    && typeof candidate.aborted === 'boolean' && typeof candidate.addEventListener === 'function'
    ? candidate : undefined;
}

/** 读取器可用的生命周期/调用方取消信号；桥接 RPC 方法没有每请求信号，缺省仍按等待上限有界。 */
function offlineSignalOfCtx(ctx, deps) {
  return abortSignalOf(deps?.lifecycleSignal)
    ?? abortSignalOf(deps?.signal)
    ?? abortSignalOf(ctx?.lifecycle?.signal)
    ?? abortSignalOf(ctx?.signal);
}

/** 按 ctx 共享阅读器实例：只读 RPC、主桥与 gate（同一宿主服务对象）共享版本/位置缓存和在途读取。 */
const offlineReadersByCtx = new WeakMap();

/** 离线头读取：gate/bridge 共用同一实现与规则；桥按 ctx/注入复用同一阅读器，不再每次调用新建。 */
function offlineHeaderReaderForCtx(ctx, log, deps = {}) {
  if (deps?.offlineHeaders !== undefined && deps.offlineHeaders !== null) return deps.offlineHeaders;
  const key = ctx !== null && (typeof ctx === 'object' || typeof ctx === 'function') ? ctx : undefined;
  if (key !== undefined) {
    const cached = offlineReadersByCtx.get(key);
    if (cached !== undefined) return cached;
  }
  const warning = log?.warn !== undefined
    ? log
    : { warn: (line) => { try { if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(line); } catch { /* 日志不可用时降级 */ } } };
  const reader = createOfflineHeaderReader({
    services: {
      sessionPersistence: () => optionalServiceOfCtx(ctx, 'sessionPersistence'),
      sessionQuery: () => optionalServiceOfCtx(ctx, 'sessionQuery'),
    },
    signal: offlineSignalOfCtx(ctx, deps),
    ...(Number.isFinite(deps.offlineWaitMs) && deps.offlineWaitMs >= 0 ? { waitMs: deps.offlineWaitMs } : {}),
    log: warning,
  });
  if (key !== undefined) offlineReadersByCtx.set(key, reader);
  return reader;
}

/** 仅用当前会话实体与已有登记核实资格。没有运行时，不能假定可以补写子代理预设。 */
async function invalidSessionBlock(ctx, session, presets, current, facts, deps, options = {}) {
  if (facts.mode === 'off') return 'mode-off';
  if (current === 'auto') return 'official-auto';
  const header = session?.header;
  const kind = classifySession(header).kind;
  const delegated = kind === 'subagent';
  const list = facts.presets;
  let root;
  if (delegated) {
    const signal = abortSignalOf(options?.signal) ?? offlineSignalOfCtx(ctx, deps);
    const wait = Number.isFinite(options?.waitMs) && options.waitMs >= 0 ? options.waitMs : OFFLINE_HEADER_WAIT_MS;
    const deadline = Number.isFinite(options?.deadline) ? options.deadline : Date.now() + wait;
    const stopped = () => signal?.aborted === true || Date.now() >= deadline;
    const offline = offlineHeaderReaderForCtx(ctx, deps.log, deps);
    const knownHeaderOf = (id) => {
      const live = sessionOfCtx(ctx, id)?.header;
      if (live !== null && live !== undefined && typeof live === 'object') return live;
      return undefined;
    };
    if (stopped()) {
      root = { reason: 'root-read-stopped' };
    } else {
      root = await resolveRootSession({
        header,
        headerOf: async (id) => {
          if (stopped()) return undefined;
          const live = sessionOfCtx(ctx, id)?.header;
          if (live !== null && live !== undefined && typeof live === 'object') return live;
          const persisted = await offline.read(id, { signal, deadline });
          if (stopped()) return undefined;
          const parent = persisted?.header;
          return parent !== null && parent !== undefined && typeof parent === 'object' && parent.id === id ? parent : undefined;
        },
        knownHeaderOf,
        presetOf: ({ id }) => {
          const entity = sessionOfCtx(ctx, id);
          return entity && safe(() => presets.current(entity), undefined);
        },
      });
      if (stopped()) root = { reason: 'root-read-stopped' };
    }
    if (root.rootPreset === 'auto' || root.rootPreset === 'official-auto') return 'official-auto';
  }
  if (!session || typeof current !== 'string' || !current) return 'preset-unknown';
  if (!list) return null;
  if (!delegated && !list.includes(current)) return 'preset-not-listed';
  if (delegated) {
    const registered = safe(() => deps.identityOf(header.id), undefined);
    const matching = registered?.rootSessionId === root.rootSessionId && registered?.identity === current;
    if (!matching && !list.includes(current) && current !== 'custom') return 'preset-not-listed';
    if (typeof root.rootPreset !== 'string' || !root.rootPreset) return 'subagents-unknown';
    if (!list.includes(root.rootPreset)) return 'root-not-takeover';
    if (facts.subagents === 'skip') return 'subagents-skip';
    if (facts.subagents !== 'review') return 'subagents-unknown';
    if (current === 'custom') {
      const equivalent = safe(() => {
        if (registered?.rootSessionId !== root.rootSessionId || !registered.identity || registered.identity === 'auto') return false;
        const spec = presets.resolve(registered.identity);
        const policy = presets.permissionState(session);
        return typeof spec.sandbox === 'string' && spec.sandbox === policy.sandbox && spec.approval === 'ask' && policy.approval === 'ask';
      }, false);
      if (!equivalent) return 'subagents-unknown';
    }
  }
  if (!header?.id || kind === 'ambiguous' || (kind === 'main' && (header.delegationDepth > 0 || header.origin === 'subagent'))) return null;
  return deps.hostReady && facts.enabled === true && facts.mode === 'rules' ? 'config-blocked' : null;
}

/**
 * 配置无效时的只读 RPC 服务（design §6.6）：只注册 `getState`，不暴露任何写端点与依赖运行时的端点；
 * 网关对未注册端点返回它自己的通用错误，不注册桩端点。读到的状态不含生效路由/名单字段。
 */
export class ReadOnlyApproveForMeService extends TypertRemoteService {
  /**
   * @param {object} ctx - 宿主上下文。
   * @param {{detail?: string, facts?: Function, identityOf?: Function, hostReady?: boolean, fileService?: string | (() => string)}} deps - 校验原因与文件服务状态。
   */
  constructor(ctx, deps = {}) {
    super(ctx, 'approveForMe');
    this.ctx = ctx;
    this.deps = { ...deps, offlineHeaders: offlineHeaderReaderForCtx(ctx, deps.log, deps) };
    this.fileService = deps.fileService;
  }

  /**
   * 只读状态：全局配置无效，另按会话判断其余条件是否满足。
   * `triggerPresets` 为 null，不下发配置值。并发占用与交付状态仍从进程级登记表读取。
   * @param {string} sessionId
   * @returns {Promise<object>}
   */
  async getState(sessionId, options = {}) {
    const session = safe(() => sessionOfCtx(this.ctx, sessionId), undefined);
    const presets = permissionPresetsOfCtx(this.ctx);
    const current = session && safe(() => presets.current(session), undefined);
    const facts = safe(() => this.deps.facts(), {});
    const blockedBy = await invalidSessionBlock(this.ctx, session, presets, current, facts, this.deps, options).catch(() => null);
    const detail = this.deps.detail ? { detail: this.deps.detail } : {};
    let fsStatus = 'unknown';
    try {
      const raw = typeof this.fileService === 'function' ? this.fileService() : this.fileService;
      fsStatus = raw === 'available' || raw === 'unavailable' ? raw : 'unknown';
    } catch {
      fsStatus = 'unknown';
    }
    const shared = concurrencySnapshotOf();
    return {
      found: session !== undefined,
      storeCorrupt: false,
      sessionModel: null,
      sessionEffort: '',
      rootChoiceModel: null,
      rootChoiceEffort: '',
      globalDefault: '',
      globalEffort: '',
      modelIssues: [],
      effective: '',
      effectiveEffort: '',
      layer: 'unavailable',
      preset: null,
      active: false,
      blockedBy,
      takeover: { active: false, blocked: true, reason: 'config-blocked' },
      platform: process.platform,
      triggerPresets: null,
      savedAutoListed: facts.savedAutoListed === true,
      currentOfficialAuto: current === 'auto',
      configHealth: { takeover: 'blocked', reason: 'config-invalid', ...detail },
      install: {
        status: 'failed',
        reason: 'config-invalid',
        ...detail,
        fileService: { status: fsStatus, ...(fsStatus === 'unavailable' ? { code: 'FS_UNAVAILABLE' } : {}) },
      },
      trace: { capture: 'summary', ownView: true, turnSummary: true },
      concurrency: {
        max: shared.max,
        perTask: shared.perTask,
        models: shared.models,
        queued: shared.queued,
        unconfirmedStreams: shared.unconfirmedStreams,
        unconfirmedStreamsOverflowed: shared.unconfirmedStreamsOverflowed,
        routeSuspended: shared.routeSuspended,
        reservedSlots: shared.reservedSlots,
        globalReserved: shared.globalReserved,
        running: shared.running,
        capMax: shared.capMax,
        capMaxSource: shared.capMaxSource,
        streamSuspendThreshold: shared.streamSuspendThreshold,
      },
      delivery: deliverySnapshotOf(),
    };
  }
}

Object.defineProperty(ReadOnlyApproveForMeService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  value: descriptors(Object.freeze(['getState'])),
});

/**
 * 会话级审查模型 RPC 服务（`approveForMe/*` 端点）。
 */
export class ApproveForMeService extends TypertRemoteService {
  /**
   * @param {object} ctx - 所属 cordis 上下文（需 `sessions`、`llm`、可选 `permissionPresets`）。
   * @param {object} [deps]
   * @param {object} [deps.runtime] - `createRuntime` 返回的运行时（卡片、人工应答、记录）。
   * @param {object} [deps.core] - W0 运行状态；缺省经 `coreOf(ctx)` 读取。
   * @param {{read: Function}} [deps.config] - 配置读取门；缺省取 `core.config`。
   * @param {() => {value?: object, revision?: number}} [deps.settingsSnapshot] - 兼容旧装配的配置快照读取器。
   * @param {object} [deps.sessionStore] - 会话级选择的文件载体。
   * @param {object} [deps.resolver] - 审批用模型解析器（仅测试注入）；缺省直接调用审批路由的同一函数。
   * @param {object} [deps.installState] - `createInstallState` 结果；缺省由 `createInstallState()` 按 `core` 的状态文件路径与运行状态建立。
   * @param {object} [deps.fs] - 同步文件系统子集（读写插件状态文件 `install-state.json`）。
   * @param {(fields: object) => void} [deps.audit] - 审计入口（缺省不写）。
   * @param {{get: Function}} [deps.toolSupport] - 与审查端口同一实例的进程内工具能力表；`getState` 据此
   *   与审批一样跳过明确拒绝调查工具的路由。缺省缺失时只按目录解析（不会出现工具能力回退）。
   */
  constructor(ctx, deps = {}) {
    super(ctx, 'approveForMe');
    this.ctx = ctx;
    this.deps = deps;
    this.repair = deps.repair;
    this.core = deps.core ?? safe(() => coreOf(ctx));
    this.runtime = deps.runtime ?? this.core?.runtime;
    this.config = deps.config ?? this.core?.config;
    this.choiceOf = createSessionChoiceReader(deps.sessionStore, deps.sessionModel);
    this.install = deps.installState ?? this.createInstallState();
    this.observedHeaders = new Map();
    this.offlineHeaders = offlineHeaderReaderForCtx(ctx, deps.log, deps);
    this.deps = { ...deps, offlineHeaders: this.offlineHeaders };
  }

  /** 生效配置快照；读取失败返回空对象并保留错误（`getState` 下发为 `configError`，按降级呈现）。 */
  configSnapshot() {
    if (typeof this.deps.settingsSnapshot === 'function') {
      const snapshot = safe(() => this.deps.settingsSnapshot(), undefined);
      if (snapshot !== null && typeof snapshot === 'object') return { value: snapshot.value ?? {}, revision: snapshot.revision, error: undefined };
      return { value: {}, error: 'settings-unavailable' };
    }
    const read = safe(() => this.config?.read?.(), undefined);
    if (read === undefined || read?.ok !== true) return { value: {}, error: String(read?.reason ?? 'config-unavailable') };
    return { value: read.cfg ?? {}, error: read.degraded === true ? String(read.reason ?? 'degraded') : undefined };
  }

  /** 配置值（兼容旧 `config()` 读取器命名）。 */
  config() {
    return this.configSnapshot().value;
  }

  /**
   * 当前 Remote 调用主体能否读取或操作目标会话（requirements §10.1）：owner／进程内调用允许；
   * 非 owner 主体必须由宿主的会话资源授权放行。页面可见不等于授权，服务端每次调用都重核。
   * @param {string} sessionId - 目标会话 id。
   * @returns {boolean}
   */
  sessionAllowed(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
    const invocation = this.ctx?.invocation;
    if (invocation === undefined) return true;
    const principal = safe(() => principalOf(invocation), undefined);
    if (principal === undefined) return true;
    const access = this.ctx?.remoteAccess;
    if (access === undefined || access === null || typeof access.allows !== 'function') return false;
    const candidates = [sessionId];
    const session = this.sessionOf(sessionId);
    if (typeof session?.id === 'string' && session.id.length > 0 && session.id !== sessionId) candidates.push(session.id);
    for (const id of candidates) {
      try {
        if (access.allows({ kind: 'session', id }) === true) return true;
      } catch {
        // 授权服务异常按未授权处理。
      }
    }
    return false;
  }

  /** 记录游标绑定的读者标识：同一远程主体跨页一致，换主体或 owner 使用都失效。 */
  readerKeyForCall() {
    const invocation = this.ctx?.invocation;
    if (invocation === undefined) return 'owner';
    const principal = safe(() => principalOf(invocation), undefined);
    if (principal === undefined) return 'owner';
    try {
      return `remote:${JSON.stringify(principal, Object.keys(principal).sort())}`;
    } catch {
      return 'remote';
    }
  }

  /** 记录视图当前是否允许读取：显示开关显式关闭时不读历史；配置缺省按默认打开。 */
  traceViewState() {
    const snapshot = this.configSnapshot();
    if (snapshot.value?.ui?.trace?.ownView === false) return { ok: false, reason: 'view-disabled' };
    return { ok: true };
  }

  /** 列表行是否属于当前调用者有权读取的会话（包括根指针指向的目标会话）。 */
  rowAllowed(row, targetSessionId) {
    for (const candidate of [row?.recordSessionId, row?.sessionId]) {
      if (typeof candidate !== 'string' || candidate.length === 0 || candidate === targetSessionId) continue;
      if (!this.sessionAllowed(candidate)) return false;
    }
    return true;
  }

  /** 按 id 取实活会话；客户端与宿主 id 前缀可能不同，逐级回退（不猜别的会话）。 */
  sessionOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
    const store = this.ctx?.sessions;
    if (store === undefined || store === null) return undefined;
    const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId;
    return safe(() => store.get?.(sessionId) ?? store.get?.(bare)
      ?? (store.list?.() ?? []).find((entry) => entry?.id === sessionId || entry?.id === bare), undefined);
  }

  /** 预设服务读取；服务缺失返回 undefined。 */
  permissionPresetsService() {
    return safe(() => this.ctx?.get?.('permissionPresets'), undefined)
      ?? safe(() => this.ctx?.permissionPresets, undefined);
  }

  /** 读模型选择（文件载体优先）与读取四态（design §6.2）。 */
  choiceFor(sessionId) {
    const session = this.sessionOf(sessionId);
    const targetId = session?.id ?? sessionId;
    const synthetic = session ?? (typeof sessionId === 'string' && sessionId.length > 0 ? { id: sessionId } : undefined);
    const read = synthetic === undefined ? { state: 'none' } : readSelectionState(this.deps.sessionStore, synthetic.id);
    const fallback = session === undefined && synthetic !== undefined ? this.choiceOf(synthetic) : undefined;
    return { session, choice: this.choiceOf(session) ?? fallback, storeState: read };
  }

  /**
   * 会话控件不接管的原因（design §10.3）：会话自身的接管资格先于全局原因，按固定顺序取第一个
   * 命中的——`mode-off` → `official-auto` → `preset-unknown`／`preset-not-listed` → `subagents-skip`／
   * `root-not-takeover`，与 design §10.3 的 `blockedBy` 顺序一致。请求期 `decideTakeover` 的判定顺序
   * 不同（官方 `auto` 后先判 `subagents-skip` 再判预设名单），对同一会话“是否接管”的结论相同，不要
   * 据此注释推断那边的顺序。资格成立时返回 null，由调用方再按全局原因（生效配置整体无效）折算。
   * - `official-auto`：本会话或委派根正在用官方自动审查，无论名单是否含 `auto`。名单含 `auto` 时客户端
   *   据此显示“本插件不生效”提醒，所以必须先于预设名单判定。
   * - `preset-unknown`：已开始的会话读不到预设（`preset=null`，`active` 只是 `trigger.unknown` 的折算，
   *   不冒充实际预设）；未开始的会话既读不到默认预设、也不按 `trigger.unknown=review` 折算为接管时同此。
   * - `preset-not-listed`：预设已给出但不在接管名单内。
   * - `subagents-skip`：委派子代理且 `trigger.subagents` 不是 `review`。`root-not-takeover`：委派链完整
   *   走到根，而根会话的接管资格不成立。
   * 委派链只解析一次且先于预设判定：链可读时根为官方 `auto` 即按 `official-auto` 折算；链不可读（会话头
   * 无 id、父会话头取不到、环、错号或类别不明）时不据根下结论——本会话自身的原因照常返回，走到需要根的判定时
   * 返回 null，由客户端按它掌握的委派事实继续推导，两侧不会同时判为接管。
   * @param {object | undefined} session - 目标会话；非活会话为 undefined。
   * @param {object} settings - 生效配置快照。
   * @param {{preset: string | null, active: boolean}} activation - `resolveActivation` 结果。
   * @returns {Promise<string | null>} 不接管的原因；资格成立或无法判定时为 null。
   */
  /**
   * 与审批/父侧说明共用同一份可核实创建关系（design §2.8、§6.1）：存活会话直接取其头，离线父/根
   * 只用 sessionPersistence.stat（或一次 projectionMode none 的 observeSession）取头，不读事件正文、
   * 不唤醒会话；根当前预设仍只读存活根的当前值。生产装配优先复用 gate 的读取缓存。
   * @param {object | undefined} session
   * @returns {Promise<object | undefined>}
   */
  async resolveRootOfSession(session, options = {}) {
    const header = session?.header;
    if (header === null || header === undefined || typeof header !== 'object') return undefined;
    const gateResolver = this.runtime?.gate?.resolveRootFor;
    const signal = abortSignalOf(options?.signal) ?? offlineSignalOfCtx(this.ctx, this.deps);
    const wait = Number.isFinite(options?.waitMs) && options.waitMs >= 0 ? options.waitMs : OFFLINE_HEADER_WAIT_MS;
    const deadline = Number.isFinite(options?.deadline) ? options.deadline : Date.now() + wait;
    const stopped = () => signal?.aborted === true || Date.now() >= deadline;
    if (typeof gateResolver === 'function') {
      try {
        const gateOptions = Number.isFinite(options?.deadline)
          ? { signal, deadline }
          : { signal, ...(Number.isFinite(options?.waitMs) ? { waitMs: options.waitMs } : {}) };
        const root = await gateResolver.call(this.runtime.gate, session, gateOptions);
        if (stopped()) return { reason: 'root-read-stopped' };
        if (root !== null && root !== undefined && typeof root === 'object') return root;
      } catch {
        // gate 读取失败时退回桥自己的同规则读取，不阻断状态读取。
      }
    }
    if (stopped()) return { reason: 'root-read-stopped' };
    const knownHeaderOf = (id) => this.sessionOf(id)?.header ?? this.observedHeaders.get(id);
    const headerOf = async (id) => {
      if (stopped()) return undefined;
      const live = this.sessionOf(id)?.header;
      if (live !== null && live !== undefined && typeof live === 'object') {
        const observed = this.observedHeaders.get(id);
        if (observed !== undefined && !sameSessionInstance(observed, live)) this.observedHeaders.delete(id);
        this.observedHeaders.set(id, live);
        return live;
      }
      const observed = this.observedHeaders.get(id);
      if (observed !== null && observed !== undefined && typeof observed === 'object') return observed;
      const offline = await this.offlineHeaders.read(id, { signal, deadline });
      if (stopped()) return undefined;
      const persisted = offline?.header;
      if (persisted !== null && persisted !== undefined && typeof persisted === 'object') {
        if (typeof persisted.id === 'string' && persisted.id === id) {
          const previous = this.observedHeaders.get(id);
          if (previous !== undefined && !sameSessionInstance(previous, persisted)) this.observedHeaders.delete(id);
          this.observedHeaders.set(id, persisted);
          return persisted;
        }
      }
      return undefined;
    };
    const presetOf = ({ id }) => {
      const entity = this.sessionOf(id);
      if (entity === undefined) return undefined;
      return safe(() => this.permissionPresetsService()?.current?.(entity), undefined);
    };
    try {
      const root = await resolveRootSession({ header, headerOf, presetOf, knownHeaderOf });
      if (stopped()) return { reason: 'root-read-stopped' };
      return root;
    } catch (error) {
      return { reason: `root-read-failed: ${String(error?.message ?? error)}` };
    }
  }

  async sessionBlockOf(session, settings, activation, resolvedRoot) {
    if (settings.mode === 'off') return 'mode-off';
    // 官方 `auto` 先于一切排除（design §2.2、§10.3）：本会话正在用官方自动审查时不提供可操作控件，
    // 无论名单是否含 `auto`；子代理的根为官方 `auto` 时同样按 `official-auto` 折算。
    const presetsOf = () => this.permissionPresetsService();
    const header = session?.header;
    if (isOfficialAuto(presetsOf, session)) return 'official-auto';
    const subagent = classifySession(header).kind === 'subagent';
    const root = subagent
      ? (resolvedRoot?.provided === true ? resolvedRoot.root : await this.resolveRootOfSession(session))
      : undefined;
    // 只有完整走到根（`reason` 为空，或仅根预设未读）才是可判定的根；其余 reason 都表示链不可读。
    const rootReadable = root !== undefined && (root.reason === undefined || root.reason === 'root-preset-unknown');
    if (rootReadable && isOfficialAuto(presetsOf, this.sessionOf(root.rootSessionId))) return 'official-auto';
    if (activation.preset === null) {
      if (session !== undefined || activation.active !== true) return 'preset-unknown';
    } else if (activation.active !== true) {
      return 'preset-not-listed';
    }
    if (!subagent) return null;
    if ((settings.trigger?.subagents ?? 'review') !== 'review') return 'subagents-skip';
    // 链不可读时不下结论，返回 null——由客户端按它掌握的委派事实继续推导，两侧不会同时判为接管。
    if (!rootReadable) return null;
    const rootSession = this.sessionOf(root.rootSessionId);
    // 根当前预设只以存活根的当前值为准；根离线或读取失败时旧登记/默认名单都不能冒充根当前值，按根未命中阻断。
    if (rootSession === undefined || typeof root.rootPreset !== 'string' || root.rootPreset.length === 0) return 'root-not-takeover';
    const rootActivation = resolveActivation(
      { permissionPresets: presetsOf, trigger: settings.trigger ?? {}, mode: settings.mode },
      rootSession,
    );
    return rootActivation.active === true ? null : 'root-not-takeover';
  }

  /**
   * 实际委派根的显式选择（design §6.1 第 2 项）：只对 `origin === 'subagent'` 的会话；根按 header 链上溯到
   * 最近的非委派会话（普通分叉即根）。只继承根的显式选择及推理强度；根没有单独选择、链不可读或根不是
   * 委派关系时返回 `undefined`，不猜根，也不继承中间层代理的选择。
   * @param {object | undefined} session
   * @returns {Promise<unknown>} 根会话的显式选择（会话选择读取器形态）或 `undefined`。
   */
  async rootChoiceOf(session, options = {}) {
    const header = session?.header;
    if (classifySession(header).kind !== 'subagent' || typeof header?.id !== 'string' || header.id.length === 0) return undefined;
    const root = await this.resolveRootOfSession(session, options);
    return this.rootChoiceFromRoot(root);
  }

  /** 由已核实的根结果读取根的显式选择；根离线时仍按根 id 读取持久化选择。 */
  rootChoiceFromRoot(root) {
    if (root?.rootSessionId === undefined) return undefined;
    return this.choiceOf(this.sessionOf(root.rootSessionId) ?? { id: root.rootSessionId });
  }

  /**
   * 会话选择与委派根损坏/恢复状态同步（ISS-672）。非委派按本会话读取态；委派子代理自身没有独立
   * 选择时，以已核实根的读取态为准——根 damaged/corrupt/unreadable 时子代理同样 fail-closed，
   * 根健康或已显式重选/清除时子代理正常继承根的显式选择（或走后续回退），不因自身只是被整文件
   * 重建的 `lostAll` 推断成 damaged 而误判；自身健康显式选择优先于根状态，自身真实损坏（本会话
   * 条目损坏或 `lost` 登记）保留故障。
   * @param {{session?: object, choice?: unknown, storeState?: object}} choiceInfo - `choiceFor` 结果。
   * @param {object|undefined} root - `resolveRootOfSession` 结果；非委派或链不可读时为 undefined。
   * @returns {{session: object|undefined, choice: unknown, storeState: object, root: object|undefined,
   *   rootChoice: unknown, faultState?: string, faultReason?: string}}
   */
  selectionWithRoot(choiceInfo, root) {
    const states = ['none', 'set', 'unreadable', 'corrupt', 'damaged'];
    const stateNameOf = (read) => (states.includes(read?.state) ? read.state : 'none');
    const selfState = stateNameOf(choiceInfo?.storeState);
    const ownChoice = choiceInfo?.choice;
    const rootId = root?.rootSessionId;
    const rootRead = rootId !== undefined ? readSelectionState(this.deps.sessionStore, rootId) : undefined;
    const rootState = rootRead === undefined ? undefined : stateNameOf(rootRead);
    const rootChoice = rootId !== undefined ? this.rootChoiceFromRoot(root) : undefined;
    const base = {
      session: choiceInfo?.session,
      choice: ownChoice,
      storeState: choiceInfo?.storeState ?? { state: 'none' },
      root,
      rootChoice,
    };
    const withFault = (faultState, patch = {}) => ({
      ...base,
      ...patch,
      faultState,
      faultReason: selectionFaultReason(faultState),
    });
    if (rootId === undefined) {
      return selectionFaultReason(selfState) === undefined ? base : withFault(selfState);
    }
    // 自身健康显式选择（含旧事件回退得到的 set）优先于根状态。
    if (selfState === 'set' || (selfState === 'none' && ownChoice?.kind === 'set')) return base;
    // 自身真实损坏优先于根恢复；`lostAll` 推断不是本会话的损坏条目。
    const lostAllInferred = selfState === 'damaged' && choiceInfo?.storeState?.lostAll === true;
    if (selfState === 'corrupt' || selfState === 'unreadable' || (selfState === 'damaged' && !lostAllInferred)) {
      return withFault(selfState);
    }
    // 自身无独立选择（或仅整文件损坏后的 lostAll 推断）：以根会话读取态为准。
    if (rootState !== undefined && selectionFaultReason(rootState) !== undefined) {
      return withFault(rootState, { choice: undefined, storeState: { state: rootState } });
    }
    if (lostAllInferred) {
      return { ...base, choice: undefined, storeState: { state: 'none' } };
    }
    return base;
  }

  /**
   * 审批路由解析用的会话选择事实（ISS-672）：解析委派根，并按 `selectionWithRoot` 同步根的
   * 显式选择与损坏/恢复状态。与 `getState` 共用同一口径。
   * @param {object|undefined} session - 请求会话（`binding.requester.session`）。
   * @param {string} sessionId - 本会话 id。
   * @param {{signal?: AbortSignal, waitMs?: number, deadline?: number}} [options] - 根链读取选项。
   * @returns {Promise<ReturnType<ApproveForMeService['selectionWithRoot']>>}
   */
  async routeSelectionOf(session, sessionId, options = {}) {
    const choiceInfo = this.choiceFor(sessionId);
    const root = classifySession(session?.header).kind === 'subagent'
      ? await this.resolveRootOfSession(session, options)
      : undefined;
    return this.selectionWithRoot(choiceInfo, root);
  }

  /**
   * 读会话审查模型状态（design §10.3）：会话选择、全局默认、生效层、不可用诊断、接管判定与记录开关。
   *
   * 实际接收方与审批同源：经 `resolveStateRoute` 调用审批路由的同一函数（含工具能力表），
   * `effective`／`layer` 取它的实际路由；选择层目标被回退时，把回退原因与实际接收方作为一条
   * `modelIssues` 条目（`scope` 按回退前目标所属层取 `session`／`rule`）交给客户端渲染。目录诊断
   * （`collectModelIssues`）继续提供设置页用的行级条目，但与本次实际路由冲突的条目按实际路由改写，
   * 页面不会同时说「将调用 A」和「实际用 B」。
   *
   * @param {string} sessionId
   * @returns {Promise<object>}
   */
  async getState(sessionId, options = {}) {
    const snapshot = this.configSnapshot();
    const settings = snapshot.value;
    let storeCorrupt = false;
    try {
      storeCorrupt = this.deps.sessionStore?.corrupt?.() === true;
    } catch {
      storeCorrupt = false;
    }
    // 损坏检查先于选择读取：外部刚损坏时不能让 1 秒读缓存继续提供旧选择。
    const choiceInfo = this.choiceFor(sessionId);
    const session = choiceInfo.session;
    // 委派子代理的选择故障与根同步（ISS-672）：根链核实一次，供路由解析与接管/状态共用。
    const root = classifySession(session?.header).kind === 'subagent' ? await this.resolveRootOfSession(session, options) : undefined;
    const selection = this.selectionWithRoot(choiceInfo, root);
    const choice = selection.choice;
    const storeState = selection.storeState;
    const storeStateName = ['none', 'set', 'unreadable', 'corrupt', 'damaged'].includes(storeState?.state)
      ? storeState.state
      : 'none';
    const choiceFault = selection.faultReason ?? selectionFaultReason(storeStateName);
    if (storeStateName === 'corrupt') storeCorrupt = true;
    const reviewer = settings.reviewer ?? {};
    const global = normalizeModelChoice(reviewer.model);
    const globalDefault = global?.model ?? '';
    const globalEffort = global?.effort ?? '';
    // 执行模型与实际委派根的显式选择（design §6.1 第 2、3 项）：根选择只对委派子会话解析。
    // 审批时 `binding.requester` 是 Agent（`agent.session.requestHeader()` 与 `agent.options` 才有执行模型）；
    // Session 对象本身没有这两项。这里取同一个活动 Agent，让预告、记录与实际请求依据一致（ISS-624）；
    // Agent 尚未创建（首条消息前）时按会话选择投影、宿主默认模型回退（需求 §6.2）。
    const agent = safe(() => this.ctx?.agents?.get?.(session?.id ?? sessionId), undefined);
    const executionModel = executionModelFor({ agent, session, ctx: this.ctx });
    const parent = executionModel === null ? undefined : { provider: executionModel.provider, model: executionModel.model };
    const rootChoice = selection.rootChoice;
    const llm = this.deps.llm ?? this.ctx?.llm;
    let resolution;
    if (typeof this.deps.resolver?.selectFor === 'function') {
      // 测试注入的解析器：保留旧入口，形状按 resolveStateRoute 对齐（layer/provider/model/effort）。
      try {
        resolution = await this.deps.resolver.selectFor({ sessionChoice: choice, parent });
      } catch (error) {
        process.stderr?.write?.(`approve-for-me: getState 模型选择失败：${error instanceof Error ? error.message : String(error)}\n`);
        resolution = { ok: false, layer: 'unavailable', effort: 'none' };
      }
    } else {
      resolution = await resolveStateRoute({ llm, reviewer, sessionChoice: choice, rootChoice, parent, toolSupport: this.deps.toolSupport });
    }
    // 旧形状兼容（测试注入的 selectFor 没有 ok 字段）：以 layer 是否 unavailable 判定是否有路由。
    const resolved = resolution.ok === true || (resolution.ok === undefined && resolution.layer !== 'unavailable');
    let catalogIssues = [];
    try {
      catalogIssues = await collectModelIssues({ llm, reviewer, sessionChoice: choice, parent });
    } catch {
      catalogIssues = [];
    }
    const effective = resolved ? `${resolution.provider}/${resolution.model}` : '';
    const layer = resolution.layer ?? 'unavailable';
    // 读取失败/损坏时选择层按“选择不可读”处理（design §6.2）：选择对象本身不可解析，解析器已按既有路径
    // 直接落到全局默认；这里把回退原因换成会话选择故障码，并用控件可读的故障行替换会话作用域条目。
    const reconcileResolution = choiceFault === undefined
      ? (resolved ? resolution : { ...resolution, ok: false, reasonCode: 'unavailable' })
      : { ...resolution, fallbackReason: 'session:unparsable-model-reference' };
    let modelIssues = reconcileModelIssues(catalogIssues, reconcileResolution, { effective, layer, sessionChoice: choice, parent });
    if (choiceFault !== undefined) {
      const faultText = storeStateName === 'unreadable'
        ? '未能读取会话的审查模型选择。请检查本地存储。'
        : storeStateName === 'corrupt'
          ? '会话模型选择文件已损坏。下次保存会先备份该文件；原有选择需要重新设置。'
          : '部分会话的审查模型选择已损坏。下次保存前，插件会先备份原文件。';
      modelIssues = [
        {
          scope: 'session',
          ruleProvider: null,
          ruleModel: '',
          configured: '',
          reason: faultText,
          effectiveLayer: layer,
          effectiveModel: effective,
        },
        ...modelIssues.filter((issue) => issue.scope !== 'session'),
      ];
    }
    const activation = resolveActivation(
      { permissionPresets: () => this.permissionPresetsService(), trigger: settings.trigger ?? {}, mode: settings.mode },
      session,
    );
    // 会话控件只在实际接管时声称下一次会独立调用模型。会话自身的接管资格先于全局原因：资格不成立的
    // 会话得到它自己的原因，不被套上与它无关的提醒；资格成立时才按生效配置整体无效（config-blocked）
    // 折算——此时 gate 会原样交宿主，不能只按 mode/preset 显示为已接管。新线没有 `migration-pending`。
    const configHealth = this.configHealth();
    const healthTakeover = configHealth?.takeover;
    const sessionBlock = await this.sessionBlockOf(session, settings, activation, { provided: true, root });
    const blockedBy = sessionBlock !== null
      ? sessionBlock
      : healthTakeover === 'blocked'
        ? 'config-blocked'
        : null;
    // 证据不足的委派会话（创建链未核实且无更具体阻断）：blockedBy 保持 null，但不声称已接管。
    const subagentVerified = classifySession(session?.header).kind !== 'subagent'
      || (root !== undefined && (root.reason === undefined || root.reason === 'root-preset-unknown'));
    const active = activation.active === true && blockedBy === null && subagentVerified;
    const trace = settings.ui?.trace ?? {};
    // 设置页逐字段来源行（design §9.2、§10.2）：每次 getState 请求读取一次配置层，逐字段判定来源；
    // 读不到时整个 `configSources` 为 `null`（服务端不拿生效快照另判用户层）。`concurrency.models` 与
    // `reviewer.parentModelRules` 两张表按数组键判定。
    const layers = readConfigLayers(this.ctx);
    // `concurrency.models` 与 `reviewer.parentModelRules` 两张表按数组键判定（design §10.2）：只看该层有没有这个键；
    // 与逐字段来源同一守卫——继承层不可得（`inherited === undefined`）时未覆盖的表按 `unknown`，不猜插件默认。
    const configSources = layers.ok !== true ? null : {
      'concurrency.models': sourceOfKeyedPath(layers, 'concurrency', 'models'),
      'reviewer.parentModelRules': sourceOfKeyedPath(layers, 'reviewer', 'parentModelRules'),
    };
    if (configSources !== null) {
      for (const path of CONFIG_SOURCE_PATHS) configSources[path] = sourceOfPath(layers, path);
    }
    // 清除本会话选择后的实际默认去向（ISS-624、ISS-707）：用同一路由解析器不带会话选择再算一次，
    // 让“恢复默认”在点击前就说明将落到根会话选择、匹配规则、全局默认还是执行模型。
    let restoreDefault = resolved ? { layer, model: effective } : null;
    if (choice !== undefined) {
      if (typeof this.deps.resolver?.selectFor === 'function') {
        restoreDefault = globalDefault.length > 0 ? { layer: 'global', model: globalDefault } : null;
      } else {
        try {
          const withoutSession = await resolveStateRoute({
            llm, reviewer, sessionChoice: undefined, rootChoice, parent, toolSupport: this.deps.toolSupport,
          });
          restoreDefault = withoutSession.ok === true
            ? { layer: withoutSession.layer, model: `${withoutSession.provider}/${withoutSession.model}` }
            : null;
        } catch {
          restoreDefault = null;
        }
      }
    }
    return {
      found: session !== undefined,
      storeCorrupt,
      /** 本会话的会话选择读取态（design §6.2）：none/set/unreadable/corrupt/damaged。 */
      sessionStoreState: storeStateName,
      /** 清除本会话选择后将实际使用的模型（无可用默认时为 null）。 */
      restoreDefault,
      sessionModel: choice?.kind === 'set' ? choice.model : null,
      sessionEffort: choice?.kind === 'set' ? choice.effort ?? '' : '',
      /** 实际委派根的显式选择（design §10.3）：只在根有显式选择、本会话未单独选择时非空，供控件标“根会话选择”。 */
      rootChoiceModel: choice === undefined && rootChoice?.kind === 'set' ? rootChoice.model : null,
      rootChoiceEffort: choice === undefined && rootChoice?.kind === 'set' ? rootChoice.effort ?? '' : '',
      globalDefault,
      globalEffort,
      modelIssues,
      effective,
      effectiveEffort: resolution.effort === 'none' ? '' : (resolution.effort ?? ''),
      ...(choiceFault === undefined ? {} : { fallbackReason: choiceFault }),
      layer,
      preset: activation.preset,
      currentOfficialAuto: session != null && isOfficialAuto(() => this.permissionPresetsService(), session),
      savedAutoListed: settings.trigger?.presets?.includes('auto') === true,
      active,
      blockedBy,
      // 全局接管状态（design §10 RPC 边界）：看配置健康与模式，不看默认预设是否在接管名单。
      // 会话级 active/blockedBy 仍按当前会话折算；设置页摘要用这一项核对接管是否生效。
      takeover: {
        active: healthTakeover === 'active',
        blocked: healthTakeover === 'blocked',
        reason: healthTakeover === 'blocked' ? 'config-blocked' : null,
      },
      /** 配置健康（design §10.2、§6.6）：设置页风险块按 takeover=active|blocked 显示。 */
      configHealth,
      /** 会话当前生效的执行模型与其来源层（需求 §6.2、design §9.1）：首条消息前按会话选择投影／宿主默认模型回退；都读不到为 `null`。 */
      executionModel: executionModel === null ? null : { provider: executionModel.provider, model: executionModel.model },
      executionModelSource: executionModel?.source ?? null,
      // 插件所在宿主平台（requirements 第 442 行）：只在已知不能识别已挂载网络目录的平台显示共享盘限制。
      platform: process.platform,
      // 生效层接管名单与宿主预设目录快照（design §10.2“名单中的官方 `auto`”）：设置页只按生效层判定
      // 名单是否含 `auto`，不看草稿；目录不可读时 `readable=false`、`catalog=null`，客户端按“未知名单”说明。
      triggerPresets: this.triggerPresets(),
      // 安装视图（design §10.3、§4.7）：文件服务三态随状态一起下发；文件服务缺失不把安装判为失败。
      install: (() => {
        const view = this.installStateOf();
        return {
          status: typeof view?.status === 'string' ? view.status : 'unknown',
          ...(view?.fileService !== undefined ? { fileService: view.fileService } : {}),
          ...(view?.stateFile !== undefined ? { stateFile: view.stateFile } : {}),
          ...(view?.probeFailed === true ? { probeFailed: true } : {}),
          ...(typeof view?.reason === 'string' ? { reason: view.reason } : {}),
          ...(typeof view?.detail === 'string' ? { detail: view.detail } : {}),
        };
      })(),
      /** 未确认模型流、预留位与路由熔断读数（design §7.4、§10.1）：从进程级登记表读取，本服务不清零。 */
      concurrency: concurrencySnapshotOf(this.runtime, this.core, settings),
      /** 登记表交付状态（design §7.4、§8.4、§8.5、§10.1）：活动事件、失败摘要与文件写队列占用。 */
      delivery: deliverySnapshotOf(this.runtime, this.core),
      trace: {
        capture: typeof trace.capture === 'string' ? trace.capture : 'summary',
        ownView: trace.ownView !== false,
        turnSummary: trace.turnSummary !== false,
      },
      ...(snapshot.error === undefined ? {} : { configError: snapshot.error }),
      // 设置页逐字段来源行（design §9.2、§10.2）：判定只用这一份；`null` 表示配置层读不到。
      configSources,
      // 生效配置的实时快照（design §10.1、§10.2「重新读取」）：每次调用现算，供保存无响应后的
      // 「重新读取」核对不含 unset 的批次；读取降级（configError 有值）时不下发，客户端不用于核对。
      ...(snapshot.error === undefined ? { configEffective: settings } : {}),
    };
  }

  /**
   * 记录客户端上报的界面语言（需求 §5.4、design §10.3、§11.1）：`language.ui='auto'` 时插件自产文案按此取词。
   * 幂等；只接受 `zh`／`en`，其他值原样拒绝。无其他副作用。
   * @param {unknown} language
   * @returns {{status: 'ok'} | {status: 'invalid'}}
   */
  setUiLanguage(language) {
    if (language !== 'zh' && language !== 'en') return { status: 'invalid' };
    this.deps.uiLanguage?.report(language);
    return { status: 'ok' };
  }

  /**
   * 写会话级选择；`model=null` 清除本会话选择并删除条目（design §6.2，不写 `{model:null}` 空条目）。
   * 只写文件载体，不写会话日志事件。损坏/部分损坏文件在保存前先备份原文件，成功返回备份文件名与
   * 备份类型（`corrupt` 整文件损坏重建，`damaged` 部分条目损坏保留合法条目）。
   * @param {string} sessionId
   * @param {string|null} model
   * @param {string} [effort]
   * @returns {{ok: boolean, error?: string, backupFile?: string, backupKind?: 'corrupt'|'damaged'}}
   */
  setSessionModel(sessionId, model, effort) {
    if (!this.sessionAllowed(sessionId)) return { ok: false, error: 'not-authorized' };
    const session = this.sessionOf(sessionId);
    const target = model ?? null;
    if (target !== null && parseModelRef(target, undefined) === undefined) return { ok: false, error: 'invalid-model-ref' };
    const key = typeof session?.id === 'string' && session.id.length > 0 ? session.id : sessionId;
    let written = false;
    try {
      if (target === null) {
        if (typeof this.deps.sessionStore?.clear === 'function') {
          written = this.deps.sessionStore.clear(key) === true;
        } else {
          // 旧的测试替身只有 write：仍然写清除标记（真实载体已由 clear 负责删条目）。
          written = this.deps.sessionStore?.write?.(key, null, effort ?? '') === true;
        }
      } else {
        written = this.deps.sessionStore?.write?.(key, target, effort ?? '') === true;
      }
    } catch {
      written = false;
    }
    if (written) {
      // 保存后仍需重选的会话（ISS-672）：备份重建不会丢掉其他受影响会话的提示；返回给客户端与状态页同一份键。
      const lostSessions = safe(() => this.deps.sessionStore?.lostSessions?.(), []);
      const lost = Array.isArray(lostSessions) && lostSessions.length > 0 ? { lostSessions: [...lostSessions] } : {};
      const backupFile = safe(() => this.deps.sessionStore?.lastBackupFile?.(), undefined);
      if (typeof backupFile === 'string' && backupFile.length > 0) {
        const backupKind = safe(() => this.deps.sessionStore?.lastBackupKind?.(), undefined) === 'damaged' ? 'damaged' : 'corrupt';
        this.audit({
          phase: 'screen',
          action: 'skip',
          source: 'config',
          degraded: 'session:store-recovered',
          reason: backupKind === 'damaged'
            ? `部分损坏的会话选择文件已备份为 ${backupFile}，保留合法条目并保存本次选择`
            : `损坏的会话选择文件已备份为 ${backupFile} 并按空表重建`,
        });
        return { ok: true, backupFile, backupKind, ...lost };
      }
      return { ok: true, ...lost };
    }
    const issue = safe(() => this.deps.sessionStore?.lastWriteIssue?.(), undefined);
    if (issue?.issue === 'capacity-full') {
      this.audit({ phase: 'screen', action: 'skip', source: 'config', degraded: 'session:capacity-full', reason: '会话级选择条目已达上限，拒存新条目、既有选择保持原值' });
      return { ok: false, error: 'session-store-capacity-full' };
    }
    if (issue?.issue === 'backup-failed') {
      this.audit({ phase: 'screen', action: 'skip', source: 'config', degraded: 'session:backup-failed', reason: `损坏的会话选择文件备份失败，拒写保留原文件（${issue.error ?? ''}）` });
      return { ok: false, error: 'session-store-backup-failed' };
    }
    this.audit({ phase: 'screen', action: 'skip', source: 'config', degraded: 'session:file-store-failed', reason: '会话级选择写入失败，未落盘' });
    return { ok: false, error: 'session-store-unwritable' };
  }

  /** 某模型支持的推理档位（design §10.3）。 */
  async modelEfforts(provider, model) {
    try {
      const info = await this.ctx?.llm?.resolveModelInfo(provider, model);
      const efforts = (info?.reasoning?.efforts ?? [])
        .filter((entry) => typeof entry?.id === 'string' && entry.id.length > 0)
        .map((entry) => ({ id: entry.id }));
      return { efforts, defaultEffort: typeof info?.reasoning?.defaultEffort === 'string' ? info.reasoning.defaultEffort : '' };
    } catch {
      return { efforts: [], defaultEffort: '' };
    }
  }

  /** 可选模型目录，按 provider 分组（design §10.3）。 */
  async modelCatalog() {
    try {
      const providers = this.ctx?.llm?.listProviders?.() ?? [];
      const rows = await Promise.all(providers
        .filter((entry) => typeof entry?.id === 'string' && entry.id.length > 0)
        .map(async (entry) => {
          const models = safe(() => this.ctx?.llm?.listModels?.(entry.id), Promise.resolve([]));
          const list = models !== null && typeof models?.then === 'function' ? await models.catch(() => []) : models ?? [];
          return { id: entry.id, models: (Array.isArray(list) ? list : []).filter((model) => typeof model?.id === 'string' && model.id.length > 0).map((model) => ({ id: model.id })) };
        }));
      return { providers: rows };
    } catch {
      return { providers: [] };
    }
  }

  /** 权限预设目录与配置回显（design §10.2）。 */
  presetCatalog() {
    const configuredPresets = this.configSnapshot().value?.trigger?.presets;
    const configured = Array.isArray(configuredPresets) ? configuredPresets : [];
    const rows = [];
    const service = this.permissionPresetsService();
    try {
      const table = service?.presets ?? {};
      for (const id of service?.names ?? []) {
        if (typeof id !== 'string' || id.length === 0) continue;
        rows.push(presetRowOf(service, table, id));
      }
    } catch {
      // 部分目录仍可用：已成功读取的行照常返回。
    }
    return { presets: rows, configured: configured.filter((id) => typeof id === 'string' && id.length > 0) };
  }

  /**
   * 生效层的接管名单与目录快照（design §10.2“名单中的官方 `auto`”）：设置页只按生效层判定名单是否含
   * `auto`，不看草稿；目录不可读时按“未知名单”说明，不猜。
   * @returns {{list: string[], readable: boolean, catalog: {names: string[], presets: object[]} | null}}
   *   `list` 是生效层 `trigger.presets` 的字符串项；`catalog` 在宿主预设目录可读时给出 `names` 与逐项快照，
   *   不可读时为 null。
   */
  triggerPresets() {
    const raw = this.configSnapshot().value?.trigger?.presets;
    const list = (Array.isArray(raw) ? raw : []).filter((id) => typeof id === 'string' && id.length > 0);
    let catalog = null;
    try {
      const service = this.permissionPresetsService();
      if (service !== undefined && service !== null) {
        const table = service?.presets ?? {};
        const names = (service?.names ?? []).filter((id) => typeof id === 'string' && id.length > 0);
        catalog = { names, presets: names.map((id) => presetRowOf(service, table, id)) };
      }
    } catch {
      catalog = null;
    }
    return { list, readable: catalog !== null, catalog };
  }

  /** 审批卡片状态（design §7.2）；运行时未接入时为 `failed`，不伪造空成功。 */
  pendingState(sessionId) {
    if (!this.sessionAllowed(sessionId)) {
      return { status: 'failed', entries: [], revision: 0, reason: 'not-authorized' };
    }
    if (!runtimeProvides(this.runtime, 'pendingState')) {
      return { status: 'failed', entries: [], revision: 0, reason: 'runtime-unavailable' };
    }
    const value = this.runtime.pendingState(sessionId);
    return { status: 'ok', entries: Array.isArray(value?.entries) ? value.entries : [], revision: Number.isSafeInteger(value?.revision) ? value.revision : 0 };
  }

  /**
   * 一条待决审批的完整动作文本（design §10.1、§10.4）：审批不存在、参数无可展示文本或
   * 结算已超过 30 秒宽限期时返回 `not-found`，不以预览冒充全文；只服务同一会话。
   * @param {string} sessionId
   * @param {string} approvalId
   * @returns {{status: 'ok'|'not-found'|'failed', approvalId: string, command: string|null, commandDigest: string|null, commandBytes: number|null, reason?: string}}
   */
  pendingCommand(sessionId, approvalId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('approve-for-me: pendingCommand requires sessionId');
    if (typeof approvalId !== 'string' || approvalId.length === 0) throw new Error('approve-for-me: pendingCommand requires approvalId');
    if (!this.sessionAllowed(sessionId)) {
      return { status: 'failed', approvalId, command: null, commandDigest: null, commandBytes: null, reason: 'not-authorized' };
    }
    if (!runtimeProvides(this.runtime, 'pendingCommand')) {
      return { status: 'failed', approvalId, command: null, commandDigest: null, commandBytes: null, reason: 'runtime-unavailable' };
    }
    const value = this.runtime.pendingCommand({ sessionId, approvalId });
    if (value === null || typeof value !== 'object') {
      return { status: 'failed', approvalId, command: null, commandDigest: null, commandBytes: null, reason: 'invalid-runtime-result' };
    }
    // 结果按 Typert strict schema 统一形状：只透出已声明字段，缺字段补 null，非法状态按 failed。
    const status = value.status === 'ok' ? 'ok' : value.status === 'not-found' ? 'not-found' : 'failed';
    const result = {
      status,
      approvalId,
      command: typeof value.command === 'string' ? value.command : null,
      commandDigest: typeof value.commandDigest === 'string' ? value.commandDigest : null,
      commandBytes: Number.isSafeInteger(value.commandBytes) && value.commandBytes >= 0 ? value.commandBytes : null,
    };
    if (typeof value.reason === 'string' && value.reason.length > 0) result.reason = value.reason;
    return result;
  }

  /**
   * 人工应答。接收时刻由运行时在入口用单调时钟记录（design §7.2「及时但稍后处理」）。
   * @param {string} sessionId
   * @param {string} approvalId
   * @param {'allowed-once'|'rejected'} outcome
   * @returns {{status: string, late?: boolean, reason?: string}}
   */
  answerPending(sessionId, approvalId, outcome) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('approve-for-me: answerPending requires sessionId');
    if (typeof approvalId !== 'string' || approvalId.length === 0) throw new Error('approve-for-me: answerPending requires approvalId');
    if (outcome !== 'allowed-once' && outcome !== 'rejected') throw new Error('approve-for-me: answerPending outcome must be allowed-once or rejected');
    if (!this.sessionAllowed(sessionId)) return { status: 'failed', reason: 'not-authorized' };
    if (!runtimeProvides(this.runtime, 'answerPending')) {
      return { status: 'failed', reason: 'runtime-unavailable' };
    }
    return this.runtime.answerPending({ sessionId, approvalId, outcome });
  }

  /** 侧栏待决标记（design §10.6）；只标记仍可作答的会话。 */
  pendingSessions(sessionIds) {
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) throw new Error('approve-for-me: pendingSessions requires 1..64 session ids');
    if (sessionIds.length > 64) throw new Error('approve-for-me: pendingSessions requires 1..64 session ids');
    if (!runtimeProvides(this.runtime, 'pendingSessions')) {
      return { status: 'failed', entries: [], revision: 0, reason: 'runtime-unavailable' };
    }
    const allowedIds = sessionIds.filter((id) => this.sessionAllowed(id));
    if (allowedIds.length === 0) return { status: 'ok', entries: [], revision: 0 };
    const value = this.runtime.pendingSessions(allowedIds);
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value.entries) && allowedIds.length !== sessionIds.length) {
      const allowed = new Set(allowedIds);
      return { ...value, entries: value.entries.filter((entry) => allowed.has(entry?.sessionId)) };
    }
    return value;
  }

  /**
   * 记录列表（design §8.4、§8.6）：服务端先核目标会话读取权限与显示开关，再按页读取；
   * 只把客户端游标交给运行时，页大小由服务端控制，不能用参数一次取回整段历史。
   * @param {string} sessionId
   * @param {string|{cursor?: string}} [cursorOrOptions]
   */
  traceRecords(sessionId, cursorOrOptions) {
    if (!runtimeProvides(this.runtime, 'traceRecords')) {
      return { status: 'failed', records: [], hasUnpersisted: false, reason: 'runtime-unavailable' };
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { status: 'failed', records: [], hasUnpersisted: false, reason: 'invalid-session-id' };
    }
    if (!this.sessionAllowed(sessionId)) {
      return { status: 'failed', records: [], hasUnpersisted: false, reason: 'not-authorized' };
    }
    const view = this.traceViewState();
    if (view.ok !== true) {
      return { status: 'failed', records: [], hasUnpersisted: false, hasMore: false, cursor: null, reason: view.reason };
    }
    const cursor = typeof cursorOrOptions === 'string'
      ? cursorOrOptions
      : typeof cursorOrOptions?.cursor === 'string' && cursorOrOptions.cursor.length > 0 ? cursorOrOptions.cursor : undefined;
    const runtimeOptions = {
      readerKey: this.readerKeyForCall(),
      canReadSession: (id) => this.sessionAllowed(id),
      ...(cursor === undefined ? {} : { cursor }),
    };
    const value = this.runtime.traceRecords(sessionId, runtimeOptions);
    const finish = (result) => {
      if (result === null || typeof result !== 'object') {
        return { status: 'failed', records: [], hasUnpersisted: false, reason: 'invalid-runtime-result' };
      }
      if (!Array.isArray(result.records)) return result;
      const records = result.records.filter((row) => this.rowAllowed(row, sessionId));
      if (records.length === result.records.length) return result;
      return { ...result, records };
    };
    return value !== null && typeof value === 'object' && typeof value.then === 'function' ? value.then(finish) : finish(value);
  }

  /**
   * 记录详情（design §8.4、§8.6）：长字段默认只返回预览与续读描述符；续读请求带字段、起始字符位置与字段版本。
   * 每次调用都先核目标会话权限与显示开关；根指针目标会话也在运行时与返回处复核。
   * @param {string} sessionId
   * @param {string} approvalId
   * @param {string|{field?: string, offset?: number, version?: string}} [fieldOrRequest]
   * @param {number} [offsetArg]
   * @param {string} [versionArg]
   */
  traceRecord(sessionId, approvalId, fieldOrRequest, offsetArg, versionArg) {
    if (!runtimeProvides(this.runtime, 'traceRecord')) {
      return { status: 'failed', record: null, reason: 'runtime-unavailable' };
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof approvalId !== 'string' || approvalId.length === 0) {
      return { status: 'failed', record: null, reason: 'invalid-arguments' };
    }
    if (!this.sessionAllowed(sessionId)) {
      return { status: 'failed', record: null, reason: 'not-authorized', permissionDenied: true };
    }
    const view = this.traceViewState();
    if (view.ok !== true) return { status: 'failed', readState: 'unreadable', record: null, reason: view.reason };
    let field;
    let offset;
    let version;
    if (fieldOrRequest !== null && typeof fieldOrRequest === 'object') {
      field = fieldOrRequest.field;
      offset = fieldOrRequest.offset;
      version = fieldOrRequest.version;
    } else {
      field = fieldOrRequest;
      offset = offsetArg;
      version = versionArg;
    }
    const runtimeOptions = {
      canReadSession: (id) => this.sessionAllowed(id),
      ...(typeof field === 'string' && field.length > 0 ? { field } : {}),
      ...(Number.isSafeInteger(offset) ? { offset } : {}),
      ...(typeof version === 'string' ? { version } : {}),
    };
    const value = this.runtime.traceRecord(sessionId, approvalId, runtimeOptions);
    const finish = (result) => {
      if (result === null || typeof result !== 'object') return { status: 'failed', record: null, reason: 'invalid-runtime-result' };
      if (typeof result.recordSessionId === 'string' && result.recordSessionId.length > 0 && !this.sessionAllowed(result.recordSessionId)) {
        return {
          status: 'failed',
          readState: 'unreadable',
          record: null,
          segment: null,
          recordSessionId: result.recordSessionId,
          permissionDenied: true,
          fieldState: 'no-permission',
          reason: 'not-authorized',
        };
      }
      return result;
    };
    return value !== null && typeof value === 'object' && typeof value.then === 'function' ? value.then(finish) : finish(value);
  }

  /**
   * 补入缺失预设的只读状态。补入流程在独立模块里维护一次性操作，桥只转交当前调用上下文。
   * @returns {Promise<object>}
   */
  presetRepairState() {
    return this.repairCall('state');
  }

  /**
   * 用户主动要求添加后的一次核对与预览；只返回页面需要的状态和一次性标识。
   * @param {string} pageId - 发起页生成的随机关联值。
   * @returns {Promise<object>}
   */
  presetRepairPreview(pageId) {
    return this.repairCall('preview', pageId);
  }

  /**
   * 明确确认一次预览；参数只有页面关联值和一次性操作标识，不接受写入内容。
   * @param {string} pageId
   * @param {string} operationId
   * @returns {Promise<object>}
   */
  presetRepairConfirm(pageId, operationId) {
    return this.repairCall('confirm', pageId, operationId);
  }

  /** 取消页面暂存；不写配置。 */
  presetRepairCancel(pageId, operationId) {
    return this.repairCall('cancel', pageId, operationId);
  }

  /** 转交当前服务上下文；模块缺失时如实返回服务未就绪。 */
  async repairCall(method, ...args) {
    if (this.repair === undefined || this.repair === null || typeof this.repair[method] !== 'function') {
      return { status: 'not-ready', reason: 'preset-repair-unavailable' };
    }
    try {
      return await this.repair[method]({ ctx: this.ctx }, ...args);
    } catch {
      return { status: 'not-ready', reason: 'preset-repair-failed' };
    }
  }

  /** 当前配置健康：生效配置整体无效时设置页显示 blocked 说明；正常读取为 active。 */
  configHealth() {
    const gate = this.config;
    const read = safe(() => gate?.read?.(), undefined);
    if (read?.ok === true) {
      if (read.cfg?.configHealth !== undefined) return read.cfg.configHealth;
      const value = typeof gate?.configHealth === 'function' ? safe(() => gate.configHealth(), null) : gate?.configHealth;
      if (value !== null && value !== undefined) return value;
      return { status: 'ok', takeover: 'active' };
    }
    return read?.cfg?.configHealth ?? (typeof gate?.configHealth === 'function' ? safe(() => gate.configHealth(), null) : null);
  }

  /** 安装状态（design §9.5、§11.5）；未接状态文件时如实报告不可用。0.3.0 线没有迁移接受状态。 */
  installStateOf() {
    const configHealth = this.configHealth();
    if (this.install === undefined || typeof this.install.view !== 'function') {
      return { status: 'unknown', reason: 'install-state-unavailable', configHealth, install: { status: 'unknown' } };
    }
    return { ...safe(() => this.install.view(), { status: 'unknown', reason: 'install-state-read-failed' }), configHealth };
  }

  /** 建立缺省安装状态服务（`core` 提供运行状态与状态文件路径）。 */
  createInstallState() {
    const core = this.core;
    const statePath = core?.statePath ?? core?.installStatePath;
    if (typeof statePath !== 'string' || statePath.length === 0) return undefined;
    return createInstallState({
      fs: this.deps.fs,
      statePath,
      probe: () => ({ install: installStatusOf(core) }),
    });
  }

  /** 审计入口（缺省不写；出口失败不影响 RPC）。 */
  audit(fields) {
    try {
      this.deps.audit?.(fields);
    } catch {
      // 审计失败不影响状态服务。
    }
  }
}

Object.defineProperty(ApproveForMeService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: descriptors(RPC_METHODS),
});

export default ApproveForMeService;
