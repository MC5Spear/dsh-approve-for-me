/**
 * 审批入口（design §2.2、§2.7、§7.1）：`approval/request` 的唯一决定入口。
 *
 * `createGate` 组装新审批核心的监听器，由 `lib/index.js` 在 lifecycle effect 内登记：
 * - `tools/pre-execute`（`{prepend:true}`）：只把本次调用的完整标识（含工具定义证据、宿主目标、父执行与根会话）写入旁路缓存，随即 `next()`；
 * - `tools/result` / `agent/disposed`：清理缓存；
 * - `agent/created`：登记主会话/分叉的根身份；委派子会话的覆盖在 `subagent/start` 同步完成（design §2.4、§2.8），
 *   失败不影响会话创建；`mode=off`、官方 `auto` 的根、`danger-full-access` 子会话、沙箱不等值时都不覆盖；
 * - `session/event`：根会话 `permission/preset` 切换后跟随更新已覆盖的子会话（design §2.4）；
 * - `approval/request`（`{prepend:true}`）：执行位置判定（非本机/未知交回宿主）→ 官方 `auto` 排除 → 接管判定 → 动作绑定 → 目标上限 → H1—H3 →
 *   审查（可注入 reviewer，W5/W6 接入）→ 结算。
 *
 * 处理函数整体不向宿主抛异常（design §2.10）：接管后的任何未预期异常结算为 `rejected` 并记录；
 * 不接管的请求原样 `next()`，`next()` 自身的失败归后续应答者，不在此改写。每次审批持有一枚结算令牌，
 * 取消、重载、迟到结论与重复结算经同一入口，只产生一个最终结果（INV-4）。
 *
 * 占位：通知、审计与人工转交是可注入端口，W6/W7 接入；没有注入时按「不可用」如实结算。
 * @module dsh-approve-for-me/gate
 */
import { matchHardDeny } from './core/hard-deny.js';
import { decisionText } from './core/decision-texts.js';
import { bindAction } from './core/binding.js';
import { identifyEscalation, escalationTargetOf } from './core/escalation.js';
import { classifyHost, readExecutionHostEvidence } from './core/host-selection.js';
import { classifySession, humanFallbackAllowed, isDelegatedSessionHeader, resolveRootSession, resolveRootKnown, sameSessionInstance } from './core/session-kind.js';
import { createOfflineHeaderReader, OFFLINE_HEADER_WAIT_MS } from './core/session-headers.js';
import { createChildPolicyMemory, controlEventsOf, verifyDelegationControls, BASIS_MISSING_REASON, CONTROL_EVENT_TYPES } from './core/child-policy.js';
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval';
import { messageOf } from './core/sources.js';
import { permissionUsageLedger } from './core/permission-usage.js';
import { decideTakeover, OFFICIAL_AUTO_PRESET } from './core/takeover.js';
import { createSettlement } from './core/settlement.js';
import { createActionCache } from './core/action-cache.js';
import { targetWithinCeiling } from './core/constants.js';

let idCounter = 0;
const nextId = () => `afm-${Date.now().toString(36)}-${(idCounter += 1).toString(36)}`;
/** `decide` 交回 onApprovalRequest 的哨兵：生效配置整体无效时已完成 H1—H3，剩余申请原样交宿主。 */
const HOST_PASSTHROUGH = 'approve-for-me:host-passthrough';
/** 提交段许可冲突后至少留出这么多毫秒才值得再问一次模型，避免在截止边缘发起必然超时的调用。 */
const CONFLICT_RESUME_MIN_MS = 1000;

/** 防抛调用：端口或服务替身抛错时只返回 `undefined`。 */
function safeCall(fn, ...args) {
  try {
    return fn(...args);
  } catch {
    return undefined;
  }
}

/**
 * 首次审查与许可冲突续查两轮的实际用量合计（需求 §6.6.3、ISS-723）：只加实际报告的非负数值，
 * 空对象或缺失按没有报告处理，不补造；返回新对象，不改动任一轮自己持有的用量。
 * @param {object|undefined} first
 * @param {object|undefined} second
 * @returns {object|undefined}
 */
function sumUsage(first, second) {
  const numeric = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  if (first === null || typeof first !== 'object') return second;
  if (second === null || typeof second !== 'object') return first;
  const total = { ...second };
  for (const [key, value] of Object.entries(first)) {
    if (!numeric(value)) continue;
    total[key] = numeric(total[key]) ? total[key] + value : value;
  }
  return total;
}

/** 组合请求信号与生命周期信号：任一中止即中止。没有 `AbortSignal.any` 时用控制器手工转发，不丢请求信号。 */
function combinedSignal(requestSignal, lifecycleSignal) {
  const list = [requestSignal, lifecycleSignal].filter((item) => item !== undefined && item !== null);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal !== 'function') return requestSignal ?? lifecycleSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const controller = new AbortController();
  const forward = (signal) => {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  };
  for (const signal of list) forward(signal);
  return controller.signal;
}

/**
 * 建立审批入口。
 * @param {object} deps
 * @param {object} deps.lifecycle - 生命周期句柄（`accepting()`、`enter()`、`signal`）。
 * @param {{read: Function}} deps.config - 配置读取门。
 * @param {Record<string, () => unknown>} [deps.services] - 可选宿主服务读取器：sessionQuery、workingDirectory、permissionPresets、approval、sessions。
 * @param {(binding: object, ctx: {cfg: object, signal: AbortSignal}) => Promise<{kind: string, reason?: string}>} [deps.review] - 审查端口；
 *   返回 `model-allow` | `model-deny` | `timeout` | `failure`。缺省返回 `failure`（审查未接入，不产生允许）。
 * @param {(binding: object, ctx: {cfg: object, signal: AbortSignal}) => Promise<{kind: string, reason?: string} | undefined>} [deps.humanHandoff] - 人工转交端口（W6）；
 *   返回 `human-allow` | `human-deny` | `timeout` | `failure`，或 `undefined` 表示无可用通道。
 * @param {(agent: object, info: {rootPreset: string}) => unknown} [deps.registerIdentity] - H4 身份登记端口；
 *   只能用不改变委派沙箱与审批策略的机制；未提供即按降级处理。
 * @param {{audit?: Function, notify?: Function}} [deps.outlets] - 审计与通知出口（W7）；抛错只记录。
 *   `notify(payload, binding)` 的 `payload` 是 `{kind, source, rule, stage, reason, risk, language, binding}`。
 * @param {{warn: Function}} [deps.log]
 * @param {() => number} [deps.now]
 * @param {() => string} [deps.nextId]
 * @returns {object} 监听器与诊断句柄。
 */
export function createGate(deps) {
  const lifecycle = deps.lifecycle;
  const config = deps.config;
  const services = deps.services ?? {};
  const review = typeof deps.review === 'function' ? deps.review : async () => ({ kind: 'failure', reason: 'reviewer-not-wired' });
  const humanHandoff = typeof deps.humanHandoff === 'function' ? deps.humanHandoff : undefined;
  const outlets = deps.outlets ?? {};
  const log = deps.log ?? { warn: () => {} };
  const now = deps.now ?? Date.now;
  const newId = deps.nextId ?? nextId;
  const cache = createActionCache({ now });
  /** 覆盖时登记的 H4 身份（首键）与根/分叉会话自身的根映射；状态文件持久化后供重载恢复显示与跟随。 */
  const registeredRootPreset = new Map();
  /** 子会话完成覆盖时记录的根会话 id；用于根预设事件时只跟随仍保持登记身份的会话。 */
  const registeredRootOf = new Map();
  /** 覆盖时记录的根预设名；请求复核、恢复回退和根切换比较都用它，不能与会话 id 混用。 */
  const registeredRootPresetOf = new Map();
  /** 子会话状态句（design §2.4）：`covered` 为「由独立审查作答」，`uncovered` 为不再声称覆盖；同一步内幂等替换。 */
  const statusSentences = new Map();
  /** 子会话的模型可见状态（design §2.8 第 2 条）：covered / uncovered / ask-written；只由本插件登记。 */
  const promptStates = new Map();
  /** 已核实的活跃运行：子会话 id → runId → 本次运行事实（只用于父侧说明与实际续派）。 */
  const activeRunsByChild = new Map();
  /** 已由宿主接收、来自核实上级的续派消息：目标子会话 id → 发送方会话 id 集合。只在本次关系与活动期有效。 */
  const continuationSendersByTarget = new Map();
  /** 本次实例见过的会话头；用于离线创建链与根关系核对，不保存会话正文或凭据。 */
  const observedHeaders = new Map();
  /** 自有控制事件的内存线索（只作同步入口的线索，异步入口仍按日志核实）。 */
  const childPolicyMemory = createChildPolicyMemory();
  /** 异步入口核实完子会话来源后暂存的凭据；键为 id，值含实例头与核实结果。 */
  const verifiedBasis = new Map();
  /** 本进程内“第 3 步已确认插件写入 ask 但身份未登记”的线索（不前移到跨启动状态文件）。 */
  const policyOnlyProof = new Map();
  /** 本插件正在写入的 Session：抑制由此产生的同一写入递归跟随。 */
  const writingSessions = new WeakSet();
  /** 跟随或首次覆盖停止的子会话：状态句已改口，请求也必须交宿主，不能只改状态却继续审查。 */
  const followStopped = new Map();
  const pendingPresets = new WeakMap();
  const statusSentenceOf = (sessionId, state) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (effectivePermissionsOf(liveSessionOf(sessionId))?.approval === 'never') {
      promptStates.set(sessionId, { managed: false, status: 'never' });
      statusSentences.delete(sessionId);
      return;
    }
    promptStates.set(sessionId, { managed: true, status: state });
    statusSentences.set(sessionId, state);
    return state;
  };
  // 重载恢复：状态文件的 H4 身份只用于显示与覆盖判定，不作为授权或沙箱凭证。
  try {
    const persisted = deps.loadIdentities?.() ?? {};
    for (const [sessionId, record] of Object.entries(persisted)) {
      if (typeof sessionId !== 'string' || sessionId.length === 0 || record === null || typeof record !== 'object') continue;
      if (typeof record.identity === 'string' && record.identity.length > 0) registeredRootPreset.set(sessionId, record.identity);
      // `registeredRootOf` 的值是根会话 id（不是根预设名）；旧状态文件没有 `rootSessionId` 时宁缺勿猜。
      if (typeof record.rootSessionId === 'string' && record.rootSessionId.length > 0) registeredRootOf.set(sessionId, record.rootSessionId);
      if (typeof record.rootPreset === 'string' && record.rootPreset.length > 0) registeredRootPresetOf.set(sessionId, record.rootPreset);
    }
  } catch {
    // 身份状态读取失败只影响重载恢复，不阻断审批。
  }
  /** 保存子会话身份到状态文件；失败只审计，不影响建会话或审批。 */
  const rememberIdentity = (info) => {
    if (typeof deps.registerIdentity !== 'function') {
      audit({ phase: 'screen', sid: info.sessionId, action: 'skip', reason: 'h4-identity-registration-unavailable: no host entry' });
      return undefined;
    }
    try {
      const result = deps.registerIdentity?.({ session: { id: info.sessionId } }, info);
      if (result !== null && result !== undefined && result.ok === false) {
        audit({ phase: 'screen', sid: info.sessionId, action: 'skip', reason: `h4-identity-registration-failed: ${String(result.error ?? 'unknown')}` });
      }
      return result;
    } catch (error) {
      audit({ phase: 'screen', sid: info.sessionId, action: 'skip', reason: `h4-identity-registration-failed: ${String(error?.message ?? error)}` });
      return undefined;
    }
  };
  /** 根/分叉会话的根映射单独保存，不经过子会话 H4 身份登记端口。 */
  const rememberRoot = (info) => {
    try {
      deps.rememberRoot?.(info);
    } catch {
      // 根映射保存失败只影响重载恢复，不阻断建会话。
    }
  };
  const stats = { requests: 0, taken: 0, passthrough: 0, settled: 0, coverageAttempts: 0, coverageFailures: 0, lastDecision: undefined };

  const service = (name) => safeCall(() => services[name]?.());
  const offlineHeaders = deps.offlineHeaders ?? createOfflineHeaderReader({ services, signal: lifecycle?.signal, now, log });
  /** 关系核实的单次总预算（与单次离线头等待同级）：请求预判、装配与枚举各自从入口起算，所有读取共享。 */
  const relationContextOf = (options = {}) => {
    const signal = combinedSignal(options?.signal, lifecycle?.signal);
    const wait = Number.isFinite(options?.waitMs) && options.waitMs >= 0 ? options.waitMs : OFFLINE_HEADER_WAIT_MS;
    const deadline = Number.isFinite(options?.deadline) ? options.deadline : now() + wait;
    return { signal, deadline };
  };
  const relationDeadlineExpired = (ctx) => Number.isFinite(ctx?.deadline) && now() >= ctx.deadline;
  const relationStopped = (ctx) => ctx?.signal?.aborted === true || relationDeadlineExpired(ctx);
  /** 审计出口：结构化条目归一为一行文本（`phase action approvalId reason`），条目原样作为第二参数供 W7 落盘。 */
  const audit = (entry) => {
    try {
      const line = typeof entry === 'string' ? entry : [entry?.phase, entry?.action, entry?.approvalId, entry?.reason].filter((part) => part !== undefined && part !== null && part !== '').join(' ');
      outlets.audit?.(line, typeof entry === 'string' ? { reason: entry } : entry);
    } catch {
      // 审计失败不阻止审批。
    }
  };
  const notify = (payload, binding) => {
    try {
      const result = outlets.notify?.(payload, binding);
      if (result !== null && result !== undefined && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      // 通知失败不改变审批结果。
    }
  };
  /**
   * 结构化通知（design §7.7；W7 按 `language.ui` 渲染、受 `ui.inject` 控制）：
   * `{kind, source, rule, stage, reason, risk, missingScope, unverifiedFact, language, binding}`。四种终态都经此通知，
   * `reason` 是 `language.agent` 的结论文案；模型给出的范围与事实原样带入通知，通知端口未注入时只记录不发送。
   */
  const notifyDecision = (cfg, binding, { kind, source, rule, stage, reason, risk, missingScope, unverifiedFact, humanExpired, humanUnavailable, permissionConflict }) => {
    const payload = { kind, source, rule, stage, reason, risk, language: cfg?.language?.agent ?? 'en', binding,
      ...(missingScope === undefined ? {} : { missingScope }),
      ...(unverifiedFact === undefined ? {} : { unverifiedFact }),
      ...(permissionConflict === undefined ? {} : { permissionConflict }),
      ...(humanExpired === true ? { humanExpired: true } : {}),
      ...(humanUnavailable === true ? { humanUnavailable: true } : {}) };
    notify(payload, binding);
    return payload;
  };

  /** 仍存活会话的预设：`permissionPresets.current(session)`；会话不存活或服务缺失返回 `undefined`。 */
  const livePresetOf = (session) => {
    const presets = service('permissionPresets');
    if (presets === null || presets === undefined || typeof presets.current !== 'function' || session === null || session === undefined) return undefined;
    try {
      const name = presets.current(session);
      return typeof name === 'string' && name.length > 0 ? name : undefined;
    } catch {
      return undefined;
    }
  };

  /** 当前配置名单内、非 custom/官方 auto 且目录能 resolve 的预设名（design §2.8 第 6 步）。 */
  const listedResolvablePreset = (cfg, name) => {
    if (typeof name !== 'string' || name.length === 0 || name === 'custom' || name === OFFICIAL_AUTO_PRESET) return false;
    const list = Array.isArray(cfg?.trigger?.presets) ? cfg.trigger.presets : [];
    if (!list.includes(name)) return false;
    const presets = service('permissionPresets');
    if (typeof presets?.resolve !== 'function') return true;
    try {
      const spec = presets.resolve(name);
      return spec !== null && spec !== undefined;
    } catch {
      return false;
    }
  };

  /** 按目录解析且沙箱等值、审批为 ask 的非 custom/官方 auto 预设名（design §2.8 第 6 步）。 */
  const resolvableEquivalentAskPreset = (name, sandbox) => {
    if (typeof name !== 'string' || name.length === 0 || name === 'custom' || name === OFFICIAL_AUTO_PRESET) return false;
    const presets = service('permissionPresets');
    if (presets === null || presets === undefined || typeof presets.resolve !== 'function') return false;
    try {
      const spec = presets.resolve(name);
      return spec !== null && spec !== undefined && spec.sandbox === sandbox && spec.approval === 'ask';
    } catch {
      return false;
    }
  };

  /** 核实本进程内插件已写入并读回 ask、身份未登记且尚无独立控制事件的凭据；实例或现状不符即丢弃。 */
  const policyOnlyProofOf = (session) => {
    if (session === null || typeof session !== 'object' || typeof session.id !== 'string') return undefined;
    const proof = policyOnlyProof.get(session.id);
    if (proof === undefined) return undefined;
    if (!sameSessionInstance(proof.header, session.header) || officialAutoOf(session)) {
      policyOnlyProof.delete(session.id);
      return undefined;
    }
    const effective = effectivePermissionsOf(session);
    if (effective?.approval !== 'ask' || effective?.sandbox !== proof.sandbox) {
      policyOnlyProof.delete(session.id);
      return undefined;
    }
    const current = livePresetOf(session);
    // 身份未登记时 current 可以是 custom、本次候选，或宿主按目录推导出的另一等值名称（design §2.8 第 6 步）。
    if (current !== 'custom' && current !== proof.candidate && !resolvableEquivalentAskPreset(current, proof.sandbox)) {
      policyOnlyProof.delete(session.id);
      return undefined;
    }
    return proof;
  };

  /** 按会话 id 找仍存活的会话对象：`ctx.sessions.get` 优先，其次 `ctx.sessions.list()`。 */
  const liveSessionOf = (sessionId) => {
    const sessions = service('sessions');
    if (sessions === null || sessions === undefined || typeof sessionId !== 'string') return undefined;
    try {
      if (typeof sessions.get === 'function') {
        const one = sessions.get(sessionId);
        if (one !== null && one !== undefined) return one;
      }
      if (typeof sessions.list !== 'function') return undefined;
      return sessions.list().find((session) => session?.id === sessionId);
    } catch {
      return undefined;
    }
  };

  /** 本次实例对某个 id 已知的头：活会话头优先于缓存；用于拒绝同 id 的旧实例混链。 */
  const knownHeaderOf = (sessionId) => {
    const live = liveSessionOf(sessionId);
    if (live?.header !== null && live?.header !== undefined && typeof live.header === 'object') {
      const observed = observedHeaders.get(sessionId);
      if (observed !== undefined && !sameSessionInstance(observed, live.header)) {
        childPolicyMemory.invalidateInstance(sessionId, live.header);
        verifiedBasis.delete(sessionId);
        policyOnlyProof.delete(sessionId);
      }
      observedHeaders.set(sessionId, live.header);
      return live.header;
    }
    return observedHeaders.get(sessionId);
  };
  /**
   * 取父/根会话头：优先活会话对象自带的 `session.header`... 返回的离线结果含 `{header, revision, position?}`，
   * 此处只取 header 并核对 id；同 id 新实例覆盖旧缓存。
   * @param {string} sessionId
   * @returns {Promise<object | undefined>}
   */
  const headerOf = async (sessionId, ctx) => {
    if (relationStopped(ctx)) return undefined;
    const live = liveSessionOf(sessionId);
    if (live?.header !== null && live?.header !== undefined && typeof live.header === 'object') {
      const observed = observedHeaders.get(sessionId);
      if (observed !== undefined && !sameSessionInstance(observed, live.header)) {
        childPolicyMemory.invalidateInstance(sessionId, live.header);
        verifiedBasis.delete(sessionId);
        policyOnlyProof.delete(sessionId);
      }
      observedHeaders.set(sessionId, live.header);
      return live.header;
    }
    const observed = observedHeaders.get(sessionId);
    if (observed !== null && observed !== undefined && typeof observed === 'object') return observed;
    const offline = await offlineHeaders.read(sessionId, { signal: ctx?.signal, deadline: ctx?.deadline });
    if (relationStopped(ctx)) return undefined;
    const header = offline?.header;
    if (header !== null && header !== undefined && typeof header === 'object') {
      if (typeof header.id === 'string' && header.id === sessionId) {
        const previous = observedHeaders.get(sessionId);
        if (previous !== undefined && !sameSessionInstance(previous, header)) {
          childPolicyMemory.invalidateInstance(sessionId, header);
          verifiedBasis.delete(sessionId);
          policyOnlyProof.delete(sessionId);
        }
        observedHeaders.set(sessionId, header);
        return header;
      }
    }
    return undefined;
  };
  /** 按当前关系预算绑定父头读取，供 `resolveRootSession` 单参数回调使用。 */
  const headerOfFor = (ctx) => (sessionId) => headerOf(sessionId, ctx);

  /** 根会话当前预设：只读仍存活根的 `permissionPresets.current`；不可读时不用旧登记值代替（design §2.8）。 */
  const presetOfRoot = ({ id }) => livePresetOf(liveSessionOf(id));

  /** 已登记身份：本子会话覆盖时写入的身份（W6 改为状态文件持久化；重载后据此恢复显示与覆盖判定）。 */
  const registeredIdentityOf = (sessionId) => {
    const value = registeredRootPreset.get(sessionId);
    return typeof value === 'string' && value !== 'unknown' ? value : undefined;
  };

  /**
   * 登记身份是否仍可作为请求时覆盖的身份（design §2.8 第 5 步 `custom` 分支）：可解析、与子会话当前
   * sandbox 等值，且写入它不改变审批策略方向（与子会话当前 approval 相同）。只用于显示身份的登记重试，
   * 不改变沙箱、不扩大审批。不可用时带原因返回。
   * @param {object | undefined} session
   * @param {string | undefined} name
   * @returns {{ok: true, spec: object} | {ok: false, reason: string}}
   */
  const identityEquivalenceOf = (session, name) => {
    if (typeof name !== 'string' || name.length === 0) return { ok: false, reason: 'identity-unavailable' };
    const presets = service('permissionPresets');
    if (presets === null || presets === undefined || typeof presets.resolve !== 'function') return { ok: false, reason: 'identity-unresolvable' };
    let spec;
    try {
      spec = presets.resolve(name);
    } catch {
      return { ok: false, reason: 'identity-unresolvable' };
    }
    if (spec === null || typeof spec !== 'object' || typeof spec.sandbox !== 'string' || typeof spec.approval !== 'string') {
      return { ok: false, reason: 'identity-unresolvable' };
    }
    let effective;
    try {
      effective = effectivePermissionsOf(session);
    } catch {
      effective = undefined;
    }
    if (effective === null || effective === undefined || typeof effective.sandbox !== 'string') {
      return { ok: false, reason: 'session-policy-unreadable' };
    }
    if (spec.sandbox !== effective.sandbox) return { ok: false, reason: `sandbox-mismatch:${spec.sandbox}!=${effective.sandbox}` };
    const approval = typeof effective.approval === 'string' ? effective.approval : 'ask';
    if (spec.approval !== approval) return { ok: false, reason: `approval-direction-changed:${spec.approval}!=${approval}` };
    return { ok: true, spec };
  };

  /**
   * 解析接管判定用的预设（design §2.2 第 3 步、§2.8 第 5 步）。
   * 主会话与分叉取本会话预设。委派子代理一律先判根会话**当前**预设：只读仍存活根的当前值，不可核实即根不可判定；
   * 状态文件中的旧根预设只作显示与跟随线索，不作当前预设或授权依据。根不可判定、为 `custom`、无法解析或不在名单
   * （含空名单）时不覆盖。根命中后才看子会话自身身份：`custom` 需要有与沙箱等值、审批方向不变的登记身份；
   * 可按目录推导等值名称的凭据（第 3 步）继续接管；名单外身份视为用户单独更改；可解析的名单内身份与仍保持登记
   * 身份的会话按根覆盖并跟随根名变化；当前预设读不到或未登记身份的名单内预设不可解析时不接管。
   * @param {object} sessionInfo
   * @param {object} header
   * @returns {Promise<{name?: string, source: 'own' | 'root' | 'subagent-identity', via?: string, reason?: string,
   *   registeredMatch?: boolean, rootPreset?: string, rootSessionId?: string, hostPolicy?: {sandbox?: string, approval?: string},
   *   follow?: {rootPreset: string, candidate?: string}, registerIdentity?: string}>}
   *   `follow` 表示根预设变化、接管后按候选预设重写登记；`registerIdentity` 表示接管后重试登记该身份。
   */
  const resolvePreset = async (sessionInfo, header, options = {}) => {
    if (sessionInfo.kind === 'subagent') {
      const ctx = relationContextOf(options);
      const presetStopped = () => relationStopped(ctx);
      const stoppedPreset = () => ({ source: 'root', reason: options?.signal?.aborted === true ? 'request-cancelled' : 'root-preset-unknown' });
      if (presetStopped()) return stoppedPreset();
      const read = config.read();
      const presetsList = read.ok ? read.cfg.trigger?.presets ?? [] : [];
      const listed = (name) => name !== 'custom' && presetsList.includes(name);
      const session = liveSessionOf(header?.id);
      const current = livePresetOf(session);
      const registered = registeredIdentityOf(header?.id);
      // 第 1 步：先判根当前预设。读取失败只影响根判定，不抛给审批；根不可判定时不覆盖。
      let root;
      try {
        root = await resolveRootSession({ header, headerOf: headerOfFor(ctx), presetOf: presetOfRoot, knownHeaderOf });
      } catch (error) {
        root = { reason: `root-read-failed: ${String(error?.message ?? error)}` };
      }
      // 等待后先复核取消与总截止，再按根当前预设决定是否改状态句或写身份。
      if (presetStopped()) return stoppedPreset();
      const rootPreset = root.rootPreset;
      if (rootPreset === undefined) {
        // 根当前预设不可核实：不接管、不跟随、不重写身份；旧登记保留供根恢复后重新判定。
        return { source: 'root', reason: root.reason ?? 'root-preset-unknown' };
      }
      // 请求时复核（design §2.8 第 6 步）：根已切到官方 `auto` → 本子会话不再接管，子会话状态句同步改为不再覆盖。
      if (rootPreset === OFFICIAL_AUTO_PRESET) {
        if (promptStates.has(header?.id) || registered !== undefined) statusSentenceOf(header?.id, 'uncovered');
        return { source: 'root', reason: 'official-auto', rootPreset, hostPolicy: hostPolicyOf(session) };
      }
      if (rootPreset === 'custom' || !listed(rootPreset)) {
        // 根已切出名单：按根退出。不写子会话身份或沙箱；已写入的审批策略不回翻，原因里报告宿主当前实际策略。
        // 一旦停止接管，模型可见状态句必须同步改为交宿主应答者，不能继续声称由独立审查作答（design §2.8 第 0 条）。
        if (promptStates.has(header?.id) || registered !== undefined) statusSentenceOf(header?.id, 'uncovered');
        return { source: 'root', reason: `root-preset-not-listed:${rootPreset}`, rootPreset, hostPolicy: hostPolicyOf(session) };
      }
      const rootSessionId = root.rootPreset !== undefined ? root.rootSessionId : undefined;
      // 第 2 步：根命中后再看子会话自身身份。
      if (current === 'custom') {
        if (registered === undefined) {
          const approval = safeCall(() => effectivePermissionsOf(session))?.approval;
          if (approval === 'never') {
            return { source: 'subagent-identity', reason: 'coverage-basis-missing: never-unregistered', rootPreset, rootSessionId };
          }
          if (approval === 'ask') {
            // 第 3 步已由本次插件写入 ask 且身份未登记、此后无独立改动：继续接管，但不据此登记身份（design §2.8 第 6 步）。
            const proof = policyOnlyProofOf(session);
            if (proof !== undefined) {
              return {
                name: typeof proof.candidate === 'string' && proof.candidate.length > 0 ? proof.candidate : rootPreset,
                source: 'root',
                via: 'policy-only',
                registeredMatch: true,
                rootPreset,
                rootSessionId,
              };
            }
          }
          return { source: 'subagent-identity', reason: 'custom-without-registered-identity', rootPreset, rootSessionId };
        }
        const equivalent = identityEquivalenceOf(session, registered);
        if (equivalent.ok !== true) {
          return { source: 'subagent-identity', reason: `registered-identity-not-equivalent:${registered}:${equivalent.reason}`, rootPreset };
        }
        // 等值登记身份：覆盖并重试登记该身份（只登记身份，不改变沙箱与审批方向）。
        return { name: registered, source: 'subagent-identity', via: 'registered-identity', registeredMatch: true, rootPreset, rootSessionId, registerIdentity: registered };
      }
      if (current !== undefined && !listed(current) && current !== registered) {
        // 第 3 步已由插件写入 ask 且身份未登记、此后无独立改动时，宿主按目录推导出的另一等值名称
        // 仍继续接管（design §2.8 第 6 步）；否则可解析的名单外身份视为用户单独更改。
        const proofApproval = safeCall(() => effectivePermissionsOf(session))?.approval;
        if (proofApproval === 'ask' && current !== OFFICIAL_AUTO_PRESET) {
          const proof = policyOnlyProofOf(session);
          if (proof !== undefined) {
            return { name: current, source: 'subagent-identity', via: 'policy-only', registeredMatch: true, rootPreset, rootSessionId };
          }
        }
        return { source: 'subagent-identity', reason: `identity-not-listed:${current}`, rootPreset };
      }
      const approvalNow = safeCall(() => effectivePermissionsOf(session))?.approval;
      if (registered !== undefined && current !== undefined && current !== registered && listed(current)) {
        if (approvalNow === 'ask' && listedResolvablePreset(read.cfg, current)) {
          // 可解析的名单内其他预设：仍覆盖本次请求，但不改写/登记身份，也不据此跟随根（design §2.8 第 6 步）。
          return { name: current, source: 'subagent-identity', via: 'listed-preset', rootPreset, rootSessionId };
        }
        if (approvalNow !== 'ask') {
          return { source: 'subagent-identity', reason: approvalNow === 'never' ? 'approval-never' : 'approval-unreadable', rootPreset, rootSessionId };
        }
        return { source: 'subagent-identity', reason: `identity-changed:${current}`, rootPreset, rootSessionId };
      }
      if (approvalNow !== 'ask') {
        if (registered === undefined && approvalNow === 'never') {
          // 未登记身份的委派初始 never 不在请求时补做首次覆盖（design §2.8 第 6 步）。
          return { source: 'subagent-identity', reason: 'coverage-basis-missing: never-unregistered', rootPreset, rootSessionId };
        }
        return { source: 'subagent-identity', reason: approvalNow === 'never' ? 'approval-never' : 'approval-unreadable', rootPreset, rootSessionId };
      }
      const priorRoot = registeredRootPresetOf.get(header?.id);
      const effective = safeCall(() => effectivePermissionsOf(session));
      const holdsRegistered = current === registered && effective?.approval === 'ask';
      if (holdsRegistered && priorRoot !== undefined && priorRoot !== rootPreset) {
        // 根预设变化只跟随仍保持插件上次登记身份的会话：候选须与子会话 sandbox 等值且审批为 ask，
        // 不直接写根名；没有候选时保持宿主显示并记录，身份登记不更新。
        const candidate = candidatePresetFor(rootPreset, safeCall(() => effectivePermissionsOf(session)));
        return {
          name: candidate ?? registered ?? rootPreset,
          source: 'root',
          via: 'root-preset-followed',
          rootPreset,
          rootSessionId,
          registeredMatch: true,
          follow: { rootPreset, ...(candidate === undefined ? {} : { candidate }) },
        };
      }
      if (current !== undefined && listed(current)) {
        if (registered === undefined) {
          // 第 3 步已确认插件使 ask 生效且身份未登记：凭据优先，当前预设等于本次候选时无需目录解析
          // （design §2.8 第 6 步）。无凭据才靠可解析的名单内预设覆盖。
          if (policyOnlyProofOf(session) !== undefined) {
            return { name: current, source: 'subagent-identity', via: 'policy-only', registeredMatch: true, rootPreset, rootSessionId };
          }
          if (!listedResolvablePreset(read.cfg, current)) {
            return { source: 'subagent-identity', reason: `preset-unresolvable:${current}`, rootPreset, rootSessionId };
          }
        }
        return { name: current, source: 'subagent-identity', via: 'listed-preset', rootPreset, rootSessionId };
      }
      if (current !== undefined && current === registered) {
        return { name: current, source: 'subagent-identity', via: 'registered-identity', registeredMatch: true, rootPreset, rootSessionId };
      }
      if (current === undefined) {
        // 当前预设无法核实：丢弃与现状不符的凭据，不写入、不声称已接管，也不按根候选回退登记身份（design §2.8 第 6 步）。
        policyOnlyProofOf(session);
        return { source: 'subagent-identity', reason: 'preset-unreadable', rootPreset, rootSessionId };
      }
      // 其余已在上方分类：未登记身份的非名单预设、已登记身份的其他预设均已返回。
      return { source: 'subagent-identity', reason: `identity-unresolved:${String(current)}`, rootPreset, rootSessionId };
    }
    const live = livePresetOf(liveSessionOf(header?.id));
    if (live !== undefined && live !== 'custom') return { name: live, source: 'own' };
    return { source: 'own', reason: live === 'custom' ? 'preset-custom' : 'preset-unknown' };
  };

  /**
   * 写 H4 身份（只用于显示与跟随，design §2.8 第 2—4 步）：写入前再确认候选可解析、与子会话 sandbox
   * 等值且不改变审批策略方向；不满足就不写。写失败只记录，不影响会话与本次审批。
   * @param {{sessionId: string, session: object|undefined, identity: string, rootPreset?: string,
   *   rootSessionId?: string, reason: string}} input
   */
  const writeIdentity = ({ sessionId, session, identity, rootPreset, rootSessionId, reason }) => {
    if (officialAutoOf(session)) {
      audit({ phase: 'screen', sid: sessionId, action: 'skip', reason: `subagent-identity-write-skipped:${identity}:official-auto` });
      return;
    }
    const equivalent = identityEquivalenceOf(session, identity);
    if (equivalent.ok !== true) {
      audit({ phase: 'screen', sid: sessionId, action: 'skip', reason: `subagent-identity-write-skipped:${identity}:${equivalent.reason}` });
      return;
    }
    const presets = service('permissionPresets');
    if (presets === null || presets === undefined || typeof presets.set !== 'function') {
      audit({ phase: 'screen', sid: sessionId, action: 'degraded', reason: `subagent-identity-write-unavailable: no permissionPresets.set (${identity})` });
      return;
    }
    try {
      presets.set(session, identity);
    } catch (error) {
      audit({ phase: 'screen', sid: sessionId, action: 'skip', reason: `subagent-identity-write-failed:${identity}: ${String(error?.message ?? error)}` });
      return;
    }
    registeredRootPreset.set(sessionId, identity);
    followStopped.delete(sessionId);
    // 子会话身份、根会话 id、根预设名分三个映射保存，不能互相顶替。
    if (typeof rootPreset === 'string' && rootPreset.length > 0) registeredRootPresetOf.set(sessionId, rootPreset);
    if (typeof rootSessionId === 'string' && rootSessionId.length > 0) registeredRootOf.set(sessionId, rootSessionId);
    rememberIdentity({
      sessionId,
      identity,
      ...(typeof rootSessionId === 'string' && rootSessionId.length > 0 ? { rootSessionId } : {}),
      ...(typeof rootPreset === 'string' && rootPreset.length > 0 ? { rootPreset } : {}),
    });
    audit({ phase: 'screen', sid: sessionId, action: 'cover', reason: `${reason}: displayed identity ${identity}, root preset ${String(rootPreset)}` });
  };

  /**
   * 请求时覆盖后的身份登记（design §2.8 第 4、5 步）：只在本次确实接管后执行。跟随根预设变化时写
   * 等值候选预设而不是根名（根名可能与子会话沙箱不等值）；`custom` 与自身身份不可读时重试登记。
   * @param {object | undefined} preset - {@link resolvePreset} 结果
   * @param {object | undefined} session - 宿主 session
   */
  const applyPresetIdentity = (preset, session) => {
    const sessionId = typeof session?.id === 'string' ? session.id : undefined;
    if (sessionId === undefined) return;
    if (preset?.follow !== undefined) {
      const { rootPreset, candidate } = preset.follow;
      if (typeof candidate !== 'string' || candidate.length === 0) {
        audit({ phase: 'screen', sid: sessionId, action: 'skip', reason: `root-preset-follow-no-candidate:${String(rootPreset)}` });
        return;
      }
      writeIdentity({ sessionId, session, identity: candidate, rootPreset, rootSessionId: preset.rootSessionId, reason: 'root-preset-followed' });
      return;
    }
    if (typeof preset?.registerIdentity === 'string' && preset.registerIdentity.length > 0) {
      writeIdentity({ sessionId, session, identity: preset.registerIdentity, rootPreset: preset.rootPreset, rootSessionId: preset.rootSessionId, reason: 'registered-identity-retry' });
    }
  };

  /**
   * 子会话当前有效权限（design §2.8 第 2 步）：`permissionPresets.current` 可解析时取其 spec；
   * 否则读宿主投影的权限单元 `getProjections(session, ['permissions']).values.permissions`
   * （`{preset, sandbox, approval}`，rc.1/rc.2 实际形状；旧的 `stateOf` 已弃用）。沙箱/审批为 `null` 时按
   * 宿主回落取 `shell.sandboxMode` 与 `approval.config.policy ?? 'ask'`。
   * @param {object} session
   * @returns {{sandbox?: string, approval?: string} | undefined}
   */
  const effectivePermissionsOf = (session) => {
    const presets = service('permissionPresets');
    const current = livePresetOf(session);
    // rc.2 的投影 view 只发布 `{ currentValue }`，不含 sandbox/approval；但预设服务自带
    // `permissionState(session)` 给出折叠后的旋钮状态，优先用它读子会话当前沙箱与审批方向。
    if (typeof presets?.permissionState === 'function') {
      try {
        const state = presets.permissionState(session);
        if (typeof state?.sandbox === 'string' && typeof state?.approval === 'string') {
          return { sandbox: state.sandbox, approval: state.approval };
        }
      } catch {
        // 读不到时继续用预设解析与投影。
      }
    }
    if (current !== undefined && current !== 'custom' && typeof presets?.resolve === 'function') {
      try {
        const spec = presets.resolve(current);
        if (typeof spec?.sandbox === 'string' && typeof spec?.approval === 'string') return { sandbox: spec.sandbox, approval: spec.approval };
      } catch {
        // 解析失败按 custom 路径处理。
      }
    }
    const projections = service('sessionProjections');
    let knobs;
    try {
      // 当前读取面是 `getProjections(session, keys)`；`stateOf` 在 rc.1/rc.2 已弃用，只在旧宿主上作回退。
      knobs = typeof projections?.getProjections === 'function'
        ? projections.getProjections(session, ['permissions'])?.values?.permissions
        : typeof projections?.stateOf === 'function' ? projections.stateOf(session, 'permissions') : undefined;
    } catch {
      return undefined;
    }
    // 投影缺失/不可读时不能拿全局 shell/approval 冒充子会话当前权限（design §2.8、依赖表：sessionProjections
    // 可选，缺失时只用 permissionPresets.current/resolve，仍不可得则不写身份）。只有投影对象在场、字段为
    // null 时才按宿主回落取 shell/approval。
    if (knobs === null || typeof knobs !== 'object') return undefined;
    const shell = service('shell');
    const approval = service('approval');
    const fallbackSandbox = typeof shell?.sandboxMode === 'string' ? shell.sandboxMode : undefined;
    const fallbackApproval = typeof approval?.config?.policy === 'string' ? approval.config.policy : 'ask';
    // 只有投影字段显式为 null 才按宿主回落；undefined/数字/空对象等不可读形态不能拿全局值顶替。
    let sandbox;
    if (typeof knobs.sandbox === 'string') sandbox = knobs.sandbox;
    else if (knobs.sandbox === null) sandbox = fallbackSandbox;
    else return undefined;
    let approvalValue;
    if (typeof knobs.approval === 'string') approvalValue = knobs.approval;
    else if (knobs.approval === null) approvalValue = fallbackApproval;
    else return undefined;
    if (typeof sandbox !== 'string') return undefined;
    return { sandbox, approval: approvalValue };
  };

  /**
   * 当前有效审批策略（design §2.8、§5.1 状态句）：宿主 `approval.effectivePolicy` 优先，其次
   * `overrideOf` 与配置默认；读取不到时回落到有效权限投影。无法读取返回 `undefined`，不补造 `ask`。
   * 该读取只做求值，不写权限、不启动异步工作。
   * @param {object | undefined} session
   * @returns {'ask'|'never'|undefined}
   */
  const approvalPolicyOf = (session) => {
    if (session === null || session === undefined) return undefined;
    const approval = service('approval');
    if (approval !== null && typeof approval === 'object') {
      if (typeof approval.effectivePolicy === 'function') {
        try {
          const value = approval.effectivePolicy(session);
          if (value === 'ask' || value === 'never') return value;
        } catch {
          // 继续用 override/config 与权限投影尝试读取。
        }
      }
      const hasOverride = typeof approval.overrideOf === 'function';
      if (hasOverride || typeof approval.config?.policy === 'string') {
        let override;
        if (hasOverride) {
          try {
            override = approval.overrideOf(session);
          } catch {
            override = undefined;
          }
        }
        if (override === 'ask' || override === 'never') return override;
        const configured = approval.config?.policy;
        if (configured === 'ask' || configured === 'never') return configured;
        if (hasOverride) return 'ask';
      }
    }
    const effective = safeCall(() => effectivePermissionsOf(session));
    if (effective?.approval === 'ask' || effective?.approval === 'never') return effective.approval;
    return undefined;
  };

  /** 记下本次实例见到的会话头；只保存关系所需的头字段，不保存会话正文。同 id 新实例替换旧缓存并使旧线索失效。 */
  const recordObservedHeader = (session) => {
    try {
      if (typeof session?.id === 'string' && session.id.length > 0 && session.header !== null && typeof session.header === 'object') {
        const previous = observedHeaders.get(session.id);
        if (previous !== undefined && !sameSessionInstance(previous, session.header)) {
          childPolicyMemory.invalidateInstance(session.id, session.header);
          verifiedBasis.delete(session.id);
          policyOnlyProof.delete(session.id);
        }
        observedHeaders.set(session.id, session.header);
      }
    } catch {
      // 头读取失败只影响父侧/根关系核对。
    }
  };

  /** 本次实例已知的会话题柄：活会话优先，其次本次实例缓存的离线头；不读取事件正文。 */
  const knownSessionOf = (sessionId) => {
    const live = liveSessionOf(sessionId);
    if (live !== undefined) return live;
    const header = observedHeaders.get(sessionId);
    return header !== null && typeof header === 'object' && typeof sessionId === 'string'
      ? { id: sessionId, header }
      : undefined;
  };

  /** 已核实的直接创建者：活会话或本次实例记录的子会话头；不凭旧 H4 根映射猜关系。 */
  const parentSessionOf = (childId) => {
    if (typeof childId !== 'string' || childId.length === 0) return undefined;
    const live = liveSessionOf(childId);
    const header = live?.header ?? observedHeaders.get(childId);
    if (typeof header?.id !== 'string' || header.id !== childId) return undefined;
    if (!isDelegatedSessionHeader(header)) return undefined;
    const parent = header?.parentSession;
    return typeof parent === 'string' && parent.length > 0 ? parent : undefined;
  };

  /** 沿已核实的 parentSession 创建链判断发送方是否为目标会话的上级（含独立核实根）。 */
  const isVerifiedAncestor = (ancestorId, childId) => {
    if (typeof ancestorId !== 'string' || typeof childId !== 'string' || ancestorId === childId) return false;
    const seen = new Set([childId]);
    let current = childId;
    for (;;) {
      const parent = parentSessionOf(current);
      if (parent === undefined || seen.has(parent)) return false;
      if (parent === ancestorId) return true;
      seen.add(parent);
      current = parent;
    }
  };

  /** 记录本次活跃运行（design §2.8 `subagent/start`）；只保存运行事实，不写权限。 */
  const recordActiveRun = (session, runKey, info) => {
    if (!isDelegatedSessionHeader(session?.header) || typeof session?.id !== 'string') return;
    const key = typeof runKey === 'string' && runKey.length > 0 ? runKey : 'default';
    let runs = activeRunsByChild.get(session.id);
    if (runs === undefined) {
      runs = new Map();
      activeRunsByChild.set(session.id, runs);
    }
    if (info?.recovered !== true) {
      for (const [existingKey, existing] of runs) {
        if (existing?.recovered === true) runs.delete(existingKey);
      }
    }
    runs.set(key, {
      parentSessionId: typeof info?.parentSessionId === 'string' && info.parentSessionId.length > 0
        ? info.parentSessionId
        : session.header?.parentSession,
      local: info?.local !== false,
      ...(info?.recovered === true ? { recovered: true } : {}),
    });
  };

  /** 首次装配/续派时若漏听 `start`，以本次实际装配的实例补记活跃关系（design §2.8 第 3 条）。 */
  const markActiveAtAssembly = (session) => {
    if (!isDelegatedSessionHeader(session?.header) || typeof session?.id !== 'string') return;
    if (activeRunsByChild.get(session.id)?.size > 0) return;
    recordActiveRun(session, '__assembly__', { parentSessionId: session.header?.parentSession, local: true, recovered: true });
  };

  /** 核实并缓存一个会话头：只接受 id 与请求一致的返回，错号留作调用方拒绝而不写入缓存；停止后不缓存迟到头。 */
  const relationHeaderOf = async (sessionId, ctx) => {
    if (relationStopped(ctx)) return undefined;
    const header = await headerOf(sessionId, ctx);
    if (relationStopped(ctx)) return undefined;
    if (header === null || header === undefined || typeof header !== 'object') return undefined;
    if (typeof header.id !== 'string' || header.id !== sessionId) return undefined;
    const previous = observedHeaders.get(sessionId);
    if (previous !== undefined && !sameSessionInstance(previous, header)) {
      childPolicyMemory.invalidateInstance(sessionId, header);
      verifiedBasis.delete(sessionId);
      policyOnlyProof.delete(sessionId);
    }
    observedHeaders.set(sessionId, header);
    return header;
  };

  /** 活跃运行记录中是否有本次重载/装配恢复出的条目。 */
  const hasRecoveredRun = (childId) => {
    const runs = activeRunsByChild.get(childId);
    if (runs === undefined || runs.size === 0) return false;
    for (const run of runs.values()) if (run?.recovered === true) return true;
    return false;
  };

  /**
   * 可等待的装配前关系补齐（design §2.8）：沿当前子会话的创建链向上，并按需补齐活跃 recovered 后代
   * 到当前会话之间缺失的离线父级 header，供父侧说明与根/祖先核实使用。只沿这些创建链读取指定 id 的
   * 头，不扫描旁支、不读取事件正文、不唤醒会话、不写权限；整个装配步骤共享一份总预算，
   * 受调用方取消与生命周期信号约束，失败只让相关事实保持不可核实，不抛给宿主。
   * @param {object} session - 本次装配的会话。
   * @param {{signal?: AbortSignal, deadline?: number, waitMs?: number}} [options] - 调用方取消信号与总时限。
   * @returns {Promise<boolean>} 是否因取消、停止或预算耗尽而提前结束（调用方据此跳过同一步的身份写入）。
   */
  const prepareAssemblyRelations = async (session, options = {}) => {
    const ctx = relationContextOf(options);
    if (relationStopped(ctx)) return true;
    try {
      if (session === null || session === undefined || typeof session.id !== 'string') return false;
      recordObservedHeader(session);
      const targetId = session.id;
      const accepting = () => lifecycle?.accepting?.() !== false && !relationStopped(ctx);
      if (isDelegatedSessionHeader(session.header)) {
        markActiveAtAssembly(session);
        const seen = new Set();
        let currentId = session.id;
        let header = session.header;
        for (;;) {
          if (!accepting()) return true;
          if (header === null || typeof header !== 'object') break;
          if (typeof header.id !== 'string' || header.id !== currentId) break;
          if (!isDelegatedSessionHeader(header)) break;
          if (seen.has(currentId)) break;
          seen.add(currentId);
          const parentId = typeof header?.parentSession === 'string' && header.parentSession.length > 0 ? header.parentSession : undefined;
          if (parentId === undefined || seen.has(parentId)) break;
          const parentHeader = await relationHeaderOf(parentId, ctx);
          if (!accepting()) return true;
          if (parentHeader === undefined || parentHeader.id !== parentId) break;
          currentId = parentId;
          header = parentHeader;
        }
      }
      // 恢复后从枚举或当前装配已知的活跃 recovered 后代：先按创建关系补齐其链上缺失头，下一次父侧说明才能核实。
      const candidates = [];
      for (const [childId, runs] of activeRunsByChild) {
        if (childId === targetId || !(runs?.size > 0)) continue;
        if (!hasRecoveredRun(childId)) continue;
        if (liveSessionOf(childId) === undefined) continue;
        candidates.push(childId);
      }
      // 多个独立后代链并行核实，共享同一份总预算；某一项慢或失败不阻塞其他已知来源。
      const resolveCandidate = async (childId) => {
        if (!accepting() || !hasRecoveredRun(childId) || liveSessionOf(childId) === undefined) return;
        const seen = new Set();
        let currentId = childId;
        let header = await relationHeaderOf(currentId, ctx);
        for (;;) {
          if (!accepting()) return;
          if (header === null || header === undefined || typeof header !== 'object') break;
          if (typeof header.id !== 'string' || header.id !== currentId) break;
          if (currentId === targetId) break;
          if (seen.has(currentId)) break;
          seen.add(currentId);
          const info = classifySession(header);
          if (info.kind === 'ambiguous' || info.kind !== 'subagent') break;
          const parentId = info.parentSession;
          if (typeof parentId !== 'string' || parentId.length === 0 || seen.has(parentId)) break;
          const parentHeader = await relationHeaderOf(parentId, ctx);
          if (!accepting()) return;
          if (parentHeader === undefined || parentHeader.id !== parentId) break;
          currentId = parentId;
          header = parentHeader;
        }
      };
      await Promise.all(candidates.map((childId) => resolveCandidate(childId)));
      return relationStopped(ctx);
    } catch {
      // 关系补齐失败只让相关事实保持不可核实。
      return relationStopped(ctx);
    }
  };

  /** 任务结束或失效：撤销该子任务的运行状态与指向它的续派关系；创建链保留给其仍活跃的后代。 */
  const clearActiveChild = (childId, runId) => {
    if (typeof childId !== 'string' || childId.length === 0) return;
    const runs = activeRunsByChild.get(childId);
    if (runs !== undefined) {
      if (typeof runId === 'string' && runId.length > 0 && runs.has(runId)) runs.delete(runId);
      else runs.clear();
      for (const [key, run] of runs) if (run?.recovered === true) runs.delete(key);
      if (runs.size === 0) activeRunsByChild.delete(childId);
    }
    continuationSendersByTarget.delete(childId);
  };

  /**
   * 观察子会话自有的 `user/message`：只有宿主已接收、来自 `agent-message` 的
   * `source.senderSessionId` 才可能构成续派关系；验证发送方是核实上级留到生成父侧说明时按当前
   * 创建链判定。不读消息正文、不凭工具参数或发起意图推断。
   */
  const observeAgentMessage = (session, event) => {
    try {
      if (typeof session?.id !== 'string' || event?.type !== 'user/message') return;
      if (isDelegatedSessionHeader(session.header) !== true) return;
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return;
      if (typeof session.isOwnSeq === 'function' && !session.isOwnSeq(event.seq)) return;
      const message = messageOf(event);
      const source = message?.source;
      if (source?.kind !== 'agent-message') return;
      const sender = typeof source.senderSessionId === 'string' && source.senderSessionId.length > 0 ? source.senderSessionId : undefined;
      if (sender === undefined || sender === session.id) return;
      let senders = continuationSendersByTarget.get(session.id);
      if (senders === undefined) {
        senders = new Set();
        continuationSendersByTarget.set(session.id, senders);
      }
      senders.add(sender);
    } catch {
      // 消息来源读取失败不影响事件继续处理。
    }
  };

  /**
   * 本次实例的核实根：沿 `origin === 'subagent'` 的 parentSession 逐级上溯，遇独立会话/分叉停止；
   * 逐级核对同 id 会话实例（createdAt/创建关系）、父不得晚于子；离线父级只用本次实例已核实并缓存的头
   * （装配前按设计核实补齐），不把旧 H4 根映射当证明。
   */
  const promptRootOf = (session) => {
    if (typeof session?.id !== 'string' && typeof session?.header?.id !== 'string') return undefined;
    const header = session.header;
    if (header === null || typeof header !== 'object') return undefined;
    const root = resolveRootKnown({
      header,
      headerOf: (parentId) => knownHeaderOf(parentId),
      presetOf: presetOfRoot,
      knownHeaderOf: (sessionId) => knownHeaderOf(sessionId),
    });
    if (root.rootSessionId === undefined || root.rootHeader === undefined || root.reason !== undefined) return undefined;
    return { rootSessionId: root.rootSessionId, rootHeader: root.rootHeader, verified: true };
  };

  /**
   * 当前有效“已接管”判定（只读，与请求入口的覆盖判定共用根、有效权限和身份条件）。
   * 返回 false 不表示禁用；调用方按当前事实说明为交宿主，不沿用旧登记结论。
   */
  const promptCovered = (session, cfg) => {
    if (typeof session?.id !== 'string' || !isDelegatedSessionHeader(session.header)) return false;
    if ((cfg?.mode ?? 'rules') === 'off') return false;
    if ((cfg?.trigger?.subagents ?? 'review') !== 'review') return false;
    if (officialAutoOf(session)) return false;
    const presetsList = cfg?.trigger?.presets ?? [];
    const root = promptRootOf(session);
    if (root === undefined || root.verified !== true) return false;
    const rootLive = liveSessionOf(root.rootSessionId);
    if (rootLive === undefined) return false;
    const rootPreset = livePresetOf(rootLive);
    if (typeof rootPreset !== 'string' || rootPreset === 'custom' || rootPreset === OFFICIAL_AUTO_PRESET || !presetsList.includes(rootPreset)) return false;
    const current = livePresetOf(session);
    if (typeof current !== 'string') return false;
    // 请求入口只在有效审批 ask 时接管；说明不得在 never 或读不到审批时展示覆盖。
    const effective = safeCall(() => effectivePermissionsOf(session));
    if (effective?.approval !== 'ask') return false;
    const registered = registeredIdentityOf(session.id);
    if (registered === undefined) {
      // 名单内当前预设优先看第 3 步仅写 ask 凭据，无凭据才看目录是否可解析；custom 与名单外名称同样
      // 按凭据判断，无凭据的 custom 不覆盖；当前预设不可读已在上方返回 false。
      if (current === 'custom') return policyOnlyProofOf(session) !== undefined;
      if (presetsList.includes(current)) return policyOnlyProofOf(session) !== undefined || listedResolvablePreset(cfg, current);
      return policyOnlyProofOf(session) !== undefined;
    }
    if (current === 'custom') return identityEquivalenceOf(session, registered)?.ok === true;
    return current === registered || listedResolvablePreset(cfg, current);
  };

  /**
   * 问答来源登记所适用的插件负责范围：生命周期接收、配置可用且未关闭、非官方 auto、配置健康要求完整接管，
   * 并按当前会话类别核对接管所需的预设/子代理条件。身份、权限或装配读不到时一律返回 false。
   */
  const questionScopeOf = (session) => {
    try {
      if (session === null || session === undefined || typeof session.id !== 'string') return false;
      if (lifecycle?.accepting?.() !== true) return false;
      const read = config.read();
      if (read?.ok !== true) return false;
      const cfg = read.cfg;
      if ((cfg?.mode ?? 'rules') === 'off') return false;
      if (cfg.configHealth !== undefined && cfg.configHealth.takeover !== 'active') return false;
      if (officialAutoOf(session)) return false;
      const info = classifySession(session.header);
      if (info.kind === 'ambiguous') return false;
      if (info.kind === 'subagent') {
        if ((cfg?.trigger?.subagents ?? 'review') !== 'review') return false;
        return promptCovered(session, cfg) === true;
      }
      const current = livePresetOf(session);
      const presets = Array.isArray(cfg?.trigger?.presets) ? cfg.trigger.presets : [];
      if (typeof current === 'string' && current.length > 0) {
        if (current === 'custom' || current === OFFICIAL_AUTO_PRESET) return false;
        return presets.includes(current);
      }
      return (cfg?.trigger?.unknown ?? 'skip') === 'review';
    } catch {
      return false;
    }
  };

  /** 父侧说明的逐项状态：只列本次实例已核实的活跃任务，当前有效审批或会话读不到时不填。 */
  const guidanceItemsFor = (sessionId, cfg) => {
    const items = [];
    const seen = new Set();
    const add = (childId) => {
      if (typeof childId !== 'string' || childId.length === 0 || seen.has(childId)) return;
      seen.add(childId);
      const childSession = liveSessionOf(childId);
      if (childSession === undefined || !isDelegatedSessionHeader(childSession.header)) return;
      const approval = approvalPolicyOf(childSession);
      if (approval !== 'ask' && approval !== 'never') return;
      const covered = approval === 'ask' && !officialAutoOf(childSession) ? promptCovered(childSession, cfg) : false;
      items.push({ id: childId, policy: approval, covered });
    };
    // 实际委派方：活跃的直接子任务（含插件的中间级父代理）。
    for (const [childId, runs] of activeRunsByChild) {
      if (runs?.size > 0 && parentSessionOf(childId) === sessionId) add(childId);
    }
    // 已核实的续派上级：只列它正在续派且经创建链核实为后代的活跃任务。
    for (const [targetId, senders] of continuationSendersByTarget) {
      if (senders.has(sessionId) && isVerifiedAncestor(sessionId, targetId)) add(targetId);
    }
    // 插件实例重载后恢复的活动关系：只看经创建关系核实为上级的活跃后代；不扫描旁支、不读正文。
    for (const [childId, runs] of activeRunsByChild) {
      if (!(runs?.size > 0)) continue;
      let recovered = false;
      for (const run of runs.values()) if (run?.recovered === true) { recovered = true; break; }
      if (recovered && isVerifiedAncestor(sessionId, childId)) add(childId);
    }
    return items;
  };

  /** 生成模型可见说明所需的本次事实；由装配、提供者与同一步 refresh 共用。 */
  const promptFactsOf = (session, options = {}) => {
    const active = lifecycle?.accepting?.() !== false;
    if (session === null || session === undefined || typeof session.id !== 'string') {
      return { active: false, officialAuto: false, child: false, approval: undefined, covered: false, guidance: false, guidanceItems: [] };
    }
    const read = config.read();
    const cfg = read.ok === true ? read.cfg : { mode: 'rules', trigger: { presets: [], subagents: 'review' } };
    const officialAuto = options.currentPreset === 'auto' || officialAutoOf(session);
    const child = isDelegatedSessionHeader(session.header);
    const approval = approvalPolicyOf(session);
    const covered = child && !officialAuto && approval === 'ask' ? promptCovered(session, cfg) : false;
    return {
      active,
      officialAuto,
      child,
      approval,
      covered,
      guidance: active,
      guidanceItems: guidanceItemsFor(session.id, cfg),
    };
  };

  /**
   * 子会话当前实际生效的沙箱与审批策略（随「按根退出」原因报告）：读取失败时返回 `undefined`，不补造，
   * 也不写成已回到 `never`。
   * @param {object} session
   * @returns {{sandbox?: string, approval?: string} | undefined}
   */
  const hostPolicyOf = (session) => {
    try {
      const effective = effectivePermissionsOf(session);
      return effective === null || typeof effective !== 'object' ? undefined : { sandbox: effective.sandbox, approval: effective.approval };
    } catch {
      return undefined;
    }
  };

  /**
   * 选候选预设（design §2.8 第 2 步）：必须与有效沙箱等值且审批为 `ask`；优先根预设名，否则宿主目录中同一沙箱的 ask 预设。
   * `custom` 不是切换目标。
   * @param {string} rootPreset
   * @param {{sandbox?: string}} effective
   * @returns {string | undefined}
   */
  const candidatePresetFor = (rootPreset, effective) => {
    const presets = service('permissionPresets');
    if (presets === null || presets === undefined || typeof presets.resolve !== 'function' || typeof effective?.sandbox !== 'string') return undefined;
    const isAskWithSandbox = (name) => {
      if (name === 'custom') return false;
      try {
        const spec = presets.resolve(name);
        return spec?.sandbox === effective.sandbox && spec?.approval === 'ask';
      } catch {
        return false;
      }
    };
    if (typeof rootPreset === 'string' && isAskWithSandbox(rootPreset)) return rootPreset;
    let catalog;
    try {
      catalog = typeof presets.catalog === 'function' ? presets.catalog() : presets.names ?? [];
    } catch {
      catalog = [];
    }
    const names = Array.isArray(catalog) ? catalog : Object.values(catalog ?? {}).flatMap((group) => (Array.isArray(group) ? group.map((option) => option?.value ?? option?.name ?? option) : []));
    return names.find((name) => typeof name === 'string' && name !== 'auto' && isAskWithSandbox(name));
  };

  /**
   * `tools/pre-execute`：写入旁路缓存后放行。永不返回 ask/deny/cancel，永不抛错。
   *
   * 缓存的动作标识（design §2.2 第 1–2 条、§2.3）除名称、参数、根调用号外，还固定本次调用的**工具定义证据**、
   * **宿主目标**、**父执行**与**执行令牌**：`exec.definition` 的声明模式与名称、`exec.host`（本机为 `undefined`）、
   * `exec.parent`（`{token, host}`，由宿主给出父调用的令牌与其宿主目标）、以及本次调用的根会话 id——
   * `ctx.subagents.rootOf(exec.agent)` 的会话（根作用域读取在监听器里会抛 `UNAUTHORIZED`，只有这里拿到的是
   * 精确存活调用者）；读不到时按调用所在会话 id 回退（主会话/分叉的根即自身），不退回旧登记的根映射。
   * 审批入口只有凭这些证据确认本机执行时才进入本机接管流程；没有定义证据、`explicit`/`independent` 工具、
   * 缓存未命中或工具名不符都交回宿主，不把未知动作绑到别的调用上。
   * @param {object} exec - 宿主 ToolExecution。
   * @param {() => Promise<unknown>} next
   * @returns {Promise<unknown>} `next()` 的结果。
   */
  async function onPreExecute(exec, next) {
    try {
      if (lifecycle.accepting() !== true) return await next();
      const session = exec?.agent?.session;
      const sessionId = typeof session?.id === 'string' ? session.id : undefined;
      const callId = typeof exec?.callId === 'string' ? exec.callId : undefined;
      if (sessionId !== undefined && callId !== undefined) {
        const rootSessionId = rootSessionIdOf(exec.agent, sessionId);
        service('intake')?.recordRoot?.(session, rootSessionId);
        // 执行位置证据（design §2.2 第 1–2 条、§2.3）：从实际执行对象与工具定义摘取，本机 `host` 为 `undefined`。
        // 只有带这些字段的记录才可能证明本机；定义缺失或 explicit/independent 工具交回宿主判定。
        const hostEvidence = readExecutionHostEvidence(exec);
        cache.put(sessionId, callId, {
          name: exec.name,
          arguments: exec.arguments,
          schema: exec.schema,
          rootCallId: exec.rootCallId,
          parentCallId: typeof exec.parentCallId === 'string' ? exec.parentCallId : undefined,
          parentToken: hostEvidence.parentToken,
          // 执行主机：本次调用目标与外层执行目标原样记录（本机均为 `undefined`），
          // 不对它们做任何访问；审批入口只据此判断是否本机执行，不把目标转成路径或查询对象。
          host: hostEvidence.host,
          parentHost: hostEvidence.parentHost,
          hostCaptured: hostEvidence.hostCaptured,
          definitionName: hostEvidence.definitionName,
          definitionHost: hostEvidence.definitionHost,
          executionToken: hostEvidence.executionToken,
          parentPresent: hostEvidence.parentPresent,
          rootSessionId,
          header: session.header,
          toolCallSeq: service('intake')?.callSeq?.(sessionId, callId),
          at: now(),
        });
        // 执行位置证据必须先于异步的接件准备写入：准备失败、超时或取消都不能让本机调用失去位置依据，
        // 否则审批入口只能按未知位置交回宿主，正常的本机审批会被打断。
        if (session.header?.origin === 'subagent') await service('intake')?.prepare?.(session, exec.signal);
      }
    } catch {
      // 缓存写入失败只影响本次调用是否有执行位置证据；审批入口按未知位置交回宿主，不从日志补猜。
    }
    return next();
  }

  /**
   * 本次调用的根会话 id：优先取 `subagents.rootOf(exec.agent).session.id`（唯一能拿到精确存活调用者的位置），
   * 不退回旧 `registeredRootOf` 映射证明根关系；拿不到时返回本次调用的 `sessionId`（主会话/分叉即自身）。
   */
  const rootSessionIdOf = (agent, sessionId) => {
    const subagents = service('subagents');
    if (subagents !== null && subagents !== undefined && typeof subagents.rootOf === 'function' && agent !== null && agent !== undefined) {
      try {
        const root = subagents.rootOf(agent);
        const id = root?.session?.id;
        if (typeof id === 'string' && id.length > 0) return id;
      } catch {
        // 根作用域外或代理非存活时不作证明。
      }
    }
    return sessionId;
  };

  /**
   * 取本次请求在旁路缓存里的动作记录（design §2.2 第 1–2 条、§2.3）：同时供执行位置判定与动作绑定使用，
   * 两者必须依据同一份记录，不能在这里判位置、等待后再从可能已变化/新写入的缓存取参数。成功判定后把这份
   * 查询结果直接交给 `bindAction`，不再重查。查询失败按「来源无结论」处理（返回未命中，随后只看 reason 的
   * 远程描述，不抛给审批）。
   */
  const lookupActionCache = (req, actionCache) => {
    try {
      const sessionId = typeof req?.agent?.session?.id === 'string' ? req.agent.session.id : undefined;
      const callId = typeof req?.callId === 'string' && req.callId.length > 0 ? req.callId : undefined;
      const toolName = typeof req?.toolName === 'string' ? req.toolName : undefined;
      if (sessionId === undefined || callId === undefined || toolName === undefined || typeof actionCache?.take !== 'function') return { status: 'miss' };
      return actionCache.take(sessionId, callId, toolName);
    } catch {
      return { status: 'miss' };
    }
  };

  /** `tools/result`：清理对应缓存条目；宿主工具结果同时用于许可使用记录（不改变审批结果本身）。 */
  function onToolResult(exec, result) {
    try {
      const sessionId = exec?.agent?.session?.id;
      if (typeof sessionId === 'string' && typeof exec?.callId === 'string') cache.delete(sessionId, exec.callId);
    } catch {
      // 清理失败不影响审批。
    }
    try {
      permissionUsageLedger().observeToolResult(exec, result);
    } catch {
      // 结果观察失败不改变宿主已收到的审批结论。
    }
  }

  /** 释放运行中的会话缓存。保留 H4 登记，冷续派时仍须辨认用户单独修改的身份；清掉已释放实例的旧线索。 */
  function onAgentDisposed(payload) {
    try {
      const sessionId = payload?.agent?.session?.id;
      if (typeof sessionId === 'string') {
        cache.clearSession(sessionId);
        // 旧根映射只作线索；根释放或同 id 替换后不得继续作为候选证明。
        for (const [childId, rootId] of [...registeredRootOf.entries()]) {
          if (childId === sessionId || rootId === sessionId) registeredRootOf.delete(childId);
        }
        if (!registeredRootOf.has(sessionId)) {
          // 原本服务根自身的显示登记随实例释放；子会话 H4 身份保留供冷续派辨认。
          if (registeredRootOf.get(sessionId) === sessionId) registeredRootPreset.delete(sessionId);
        }
        observedHeaders.delete(sessionId);
        childPolicyMemory.clear(sessionId);
        verifiedBasis.delete(sessionId);
        policyOnlyProof.delete(sessionId);
        promptStates.delete(sessionId);
        statusSentences.delete(sessionId);
        // 中间代理退出只撤销它自己的运行状态；创建链仍保留给后代，指向它的续派关系随本任务失效。
        clearActiveChild(sessionId);
      }
    } catch {
      // 清理失败不影响审批。
    }
  }

  /**
   * 官方 `auto` 排除（design §2.2、§10.3）：本会话当前预设为 `auto` 时不接管、不覆盖、不改写预设。
   * 预设服务缺失或读取抛错按不是官方 `auto`。
   */
  const officialAutoOf = (session) => livePresetOf(session) === OFFICIAL_AUTO_PRESET;

  /**
   * `agent/created`：只登记主会话/分叉的根身份（design §2.8 第 1 步）。
   * 委派子会话的覆盖写在 `subagent/start`（见 {@link onSubagentStart}）：`agent/created` 发出时子会话尚不可写，
   * 且此处的根作用域监听器里 `ctx.subagents.rootOf` 会抛 `UNAUTHORIZED`，所以这里对子会话什么都不做。
   * 主会话/分叉登记本会话预设（写插件自身状态文件，不受接管门与关闭模式限制），供日后子会话沿链回退。
   * @param {{agent: object}} payload
   * @returns {Promise<void>}
   */
  async function onAgentCreated(payload) {
    try {
      const agent = payload?.agent;
      const session = agent?.session;
      const header = session?.header;
      const info = classifySession(header);
      if (typeof session?.id !== 'string') return;
      recordObservedHeader(session);
      if (info.kind === 'main' || info.kind === 'fork') {
        const identity = livePresetOf(session);
        // 只登记本次读到的真实预设，不把未知值写成旧根预设；该记录仅作显示/跟随线索，不作当前预设。
        if (identity !== undefined) {
          registeredRootPreset.set(session.id, identity);
          registeredRootPresetOf.set(session.id, identity);
        }
        // 根映射是会话身份（根就是自己），不是预设名。
        registeredRootOf.set(session.id, session.id);
        rememberRoot({
          sessionId: session.id,
          rootSessionId: session.id,
          ...(identity === undefined ? {} : { identity, rootPreset: identity }),
        });
      }
    } catch (error) {
      audit({ phase: 'screen', sid: payload?.agent?.session?.id, action: 'skip', reason: `root-identity-register-failed: ${String(error?.message ?? error)}` });
    }
  }

  /**
   * 子会话覆盖的一次判定（design §2.8 第 1—5 步、§2.4；请求时复核与 `subagent/start` 共用）。
   *
   * 顺序：
   * 1. `mode=off` → 不覆盖（design §2.2 第 1 步）；`trigger.subagents !== 'review'` → 不覆盖。
   * 2. 根会话当前预设为官方 `auto` → 不覆盖（官方自动审查覆盖的子会话不需要插件覆盖，也不从「官方自动审查是否
   *    覆盖子代理」推断）。根不可判定、`custom` 或不在名单 → 不覆盖。
   * 3. 子会话有效沙箱为 `danger-full-access` → `coverage-not-needed: sandbox-danger-full-access`，不写、不降沙箱。
   *    `read-only`/自定义沙箱 → 没有与沙箱等值且审批 `ask` 的预设，不写。
   * 4. 根预设与子会话沙箱不等值 → 不写（`permissionPresets.set` 会把沙箱改成候选的沙箱，不能用它改沙箱）。
   * 5. 候选：根预设本身（沙箱等值、审批 `ask`），否则宿主目录里同一沙箱的 `ask` 预设；都没有 → 不写。
   * 宿主没有 `permissionPresets.set` 时**不退化**到 `approval.setPolicy`（design §2.4：只改审批策略会留下没有预设身份
   * 的半覆盖），记 `subagent-coverage-unavailable`。
   * @param {object} p
   * @param {object} p.cfg - 生效配置。
   * @param {{agent: object, session: object, header: object, id: string}} p.child - 子会话。
   * @param {{id?: string, session?: object, preset?: string}} p.root - 根会话（`subagent/start` 给出的存活根 Agent，或按链解析）。
   * @param {string} p.phase - `'start'` | `'request'` | `'follow'`，只用于审计文案。
   * @returns {Promise<{ok: true, candidate: string, rootPreset: string, rootSessionId?: string, written: boolean} |
   *   {ok: false, why: string, rootPreset?: string}>}
   */
  /**
   * 覆盖判定的同步主体：root 预设与子会话沙箱已给出时，只做读服务与同步 `set` 前的选择。
   * `subagent/start` 必须在同一同步调用里写策略（design §2.8），不能经过 Promise 微任务。
   */
  /**
   * 覆盖判定的同步主体：只做读服务与同步写入前的选择，不写任何权限。
   * `requireNever`（默认 true）用于首次接入：当前有效审批必须仍是 `never`、当前子预设可读且非官方 auto，
   * 并提供已核实的来源依据（热路径线索或异步预核实结果）。`requireNever:false` 只用于已有登记身份、
   * 当前审批与预设仍匹配登记（`ask`）的跟随，避免把已有 ask 再次当初始委派状态处理。
   */
  const coverageDecision = ({ cfg, child, rootPreset, rootSessionId, phase, basis, requireNever = true }) => {
    // 子会话官方 auto 先于一切排除，先于任何 set/状态/身份登记（design §2.2、§2.8、§10.3）。
    if (officialAutoOf(child.session)) return { ok: false, why: 'official-auto', rootPreset };
    if ((cfg.mode ?? 'rules') === 'off') return { ok: false, why: 'mode-off' };
    if ((cfg.trigger?.subagents ?? 'review') !== 'review') return { ok: false, why: 'subagents-skip' };
    if (rootPreset === OFFICIAL_AUTO_PRESET) return { ok: false, why: 'official-auto', rootPreset };
    if (rootPreset === undefined) return { ok: false, why: 'root-preset-unknown' };
    const presetsList = cfg.trigger?.presets ?? [];
    if (rootPreset === 'custom' || !presetsList.includes(rootPreset)) return { ok: false, why: `root-preset-not-listed:${rootPreset}`, rootPreset };

    const effective = effectivePermissionsOf(child.session);
    const sandbox = effective?.sandbox;
    if (sandbox === 'danger-full-access') {
      // 沙箱已全开：没有更宽的目标可审，插件不覆盖、不收窄沙箱（design §2.4）。
      return { ok: false, why: 'coverage-not-needed: sandbox-danger-full-access', rootPreset };
    }
    if (typeof sandbox !== 'string') return { ok: false, why: `coverage-unavailable: sandbox-unreadable`, rootPreset };
    if (typeof effective?.approval !== 'string') return { ok: false, why: 'coverage-unavailable: approval-unreadable', rootPreset };
    if (requireNever) {
      if (effective.approval !== 'never') {
        return { ok: false, why: effective.approval === 'ask' ? 'coverage-basis-missing: approval-ask-without-identity' : `coverage-unavailable: approval-${String(effective.approval)}`, rootPreset };
      }
      if (basis?.verified !== true) return { ok: false, why: basis?.reason ?? BASIS_MISSING_REASON, rootPreset };
      const childCurrent = livePresetOf(child.session);
      if (typeof childCurrent !== 'string') return { ok: false, why: 'coverage-basis-missing: child-preset-unknown', rootPreset };
    } else {
      if (effective.approval !== 'ask') return { ok: false, why: 'coverage-unavailable: approval-not-ask', rootPreset };
    }
    const presets = service('permissionPresets');
    if (presets === null || presets === undefined || typeof presets.resolve !== 'function') return { ok: false, why: 'coverage-unavailable: no permissionPresets.resolve', rootPreset };
    if (typeof presets.set !== 'function') return { ok: false, why: 'coverage-unavailable: no permissionPresets.set', rootPreset };
    const specOf = (name) => {
      if (name === 'custom' || name === OFFICIAL_AUTO_PRESET) return undefined;
      try {
        const spec = presets.resolve(name);
        return typeof spec?.sandbox === 'string' && typeof spec?.approval === 'string' ? spec : undefined;
      } catch {
        return undefined;
      }
    };
    const rootSpec = specOf(rootPreset);
    if (phase === 'resume' && rootSpec === undefined) return { ok: false, why: 'root-preset-unknown', rootPreset };
    if (rootSpec !== undefined && rootSpec.sandbox !== sandbox) {
      // 根与子会话沙箱不同：写根预设会改沙箱，不写（design §2.8 第 2 步）。
      return { ok: false, why: `sandbox-differs: root=${rootSpec.sandbox} child=${sandbox}`, rootPreset };
    }
    let candidate;
    if (rootSpec?.approval === 'ask' && rootSpec.sandbox === sandbox) candidate = rootPreset;
    if (candidate === undefined) {
      let catalog;
      try {
        catalog = typeof presets.catalog === 'function' ? presets.catalog() : presets.names ?? [];
      } catch {
        catalog = [];
      }
      // rc.2 的 `catalog()` 返回 `{options:[{value,name,description}], defaultOptions, defaultPreset}`；
      // `name` 是显示名，预设身份在 `value`。旧数组/字符串目录仍按原值处理。
      const names = Array.isArray(catalog) ? catalog : Object.values(catalog ?? {}).flatMap((group) => (Array.isArray(group) ? group.map((option) => (typeof option === 'string' ? option : option?.value ?? option?.name)) : []));
      candidate = names.find((name) => {
        const spec = specOf(name);
        return spec !== undefined && spec.sandbox === sandbox && spec.approval === 'ask';
      });
    }
    if (candidate === undefined) {
      // `read-only`/自定义沙箱没有等值的 ask 预设：不写、不改沙箱（design §2.4、§2.8 第 2 步）。
      return { ok: false, why: `coverage-unavailable: no ask preset for sandbox ${sandbox}`, rootPreset };
    }
    return { ok: true, candidate, rootPreset, rootSessionId, effective, presets, phase, initial: requireNever, basis };
  };

  /** 两阶段写入：先确认来源与当前有效审批仍为委派 never，再用公开 setApprovalPolicy 改成 ask，读回确认后
   * 才用 permissionPresets.set 登记身份；任一步异常或读回不符都停在这一步，不继续写身份、不宣称覆盖。 */
  const writeCoverage = ({ cfg, child, verdict, phase, expectedHeader }) => {
    const session = child.session;
    const fail = (reason, extra = {}) => ({ ok: false, reason, ...extra });
    if (session === null || session === undefined || typeof session.id !== 'string') return fail('coverage-unavailable: child-session-missing');
    const live = liveSessionOf(session.id);
    if (live !== undefined && live !== session) return fail('instance-mismatch: child-session-replaced');
    if (officialAutoOf(session)) return fail('official-auto');
    if ((cfg.mode ?? 'rules') === 'off') return fail('mode-off');
    if ((cfg.trigger?.subagents ?? 'review') !== 'review') return fail('subagents-skip');
    const header = expectedHeader ?? child.header ?? session.header;
    if (!sameSessionInstance(header, session.header)) return fail('instance-mismatch: child-header-changed');
    const rootLive = liveSessionOf(verdict.rootSessionId);
    if (rootLive === undefined) return fail('root-preset-unknown');
    const rootPresetNow = livePresetOf(rootLive);
    const presetsList = cfg.trigger?.presets ?? [];
    if (rootPresetNow !== verdict.rootPreset || rootPresetNow === OFFICIAL_AUTO_PRESET || rootPresetNow === 'custom' || !presetsList.includes(rootPresetNow)) {
      return fail(rootPresetNow === OFFICIAL_AUTO_PRESET ? 'official-auto' : `root-preset-not-listed:${String(rootPresetNow)}`);
    }
    const presets = service('permissionPresets');
    if (presets === null || presets === undefined || typeof presets.set !== 'function') return fail('coverage-unavailable: no permissionPresets.set');
    const before = effectivePermissionsOf(session);
    if (before === null || before === undefined || typeof before.sandbox !== 'string' || typeof before.approval !== 'string') {
      return fail('coverage-unavailable: permissions-unreadable');
    }
    if (before.sandbox !== verdict.effective?.sandbox) return fail('current-permissions-changed: sandbox');
    if (verdict.initial === true) {
      if (before.approval !== 'never') return fail('coverage-basis-missing: approval-not-never');
      if (verdict.basis?.verified !== true) return fail(verdict.basis?.reason ?? BASIS_MISSING_REASON);
      const childCurrent = livePresetOf(session);
      if (typeof childCurrent !== 'string') return fail('coverage-basis-missing: child-preset-unknown');
    } else if (before.approval !== 'ask') {
      return fail('current-permissions-changed: approval');
    }
    let approvalError;
    if (verdict.initial === true) {
      writingSessions.add(session);
      try {
        setApprovalPolicy(session, 'ask');
      } catch (error) {
        approvalError = error;
      } finally {
        writingSessions.delete(session);
      }
      if (officialAutoOf(session)) return fail('official-auto');
      const afterPolicy = effectivePermissionsOf(session);
      if (afterPolicy?.approval !== 'ask' || afterPolicy?.sandbox !== before.sandbox) {
        return fail('coverage-basis-missing: approval-write-not-confirmed', { degraded: true, approvalError, after: afterPolicy });
      }
      const derived = livePresetOf(session);
      if (typeof derived !== 'string' || derived === OFFICIAL_AUTO_PRESET) {
        return fail(derived === OFFICIAL_AUTO_PRESET ? 'official-auto' : 'coverage-unavailable: current-preset-unreadable', { degraded: true });
      }
      // 本进程内记录“插件已使 ask 生效、身份尚未登记”的凭据；第二步失败或读回不符时留作第 6 步继续接管的依据。
      policyOnlyProof.set(session.id, {
        header: session.header,
        sandbox: before.sandbox,
        approval: 'ask',
        candidate: verdict.candidate,
      });
    }
    let setError;
    writingSessions.add(session);
    try {
      presets.set(session, verdict.candidate);
    } catch (error) {
      setError = error;
    } finally {
      writingSessions.delete(session);
    }
    const after = effectivePermissionsOf(session);
    if (officialAutoOf(session)) return fail('official-auto', { degraded: true, setError });
    if (setError !== undefined) {
      return fail('coverage-basis-missing: identity-write-failed', { degraded: true, setError, after });
    }
    if (after?.approval !== 'ask' || after?.sandbox !== before.sandbox) {
      return fail('coverage-basis-missing: identity-write-not-confirmed', { degraded: true, after });
    }
    const afterPreset = livePresetOf(session);
    if (afterPreset !== verdict.candidate) {
      return fail('coverage-basis-missing: identity-write-not-confirmed', { degraded: true, after, afterPreset });
    }
    registeredRootPreset.set(session.id, verdict.candidate);
    if (typeof verdict.rootPreset === 'string' && verdict.rootPreset.length > 0) registeredRootPresetOf.set(session.id, verdict.rootPreset);
    if (typeof verdict.rootSessionId === 'string' && verdict.rootSessionId.length > 0) registeredRootOf.set(session.id, verdict.rootSessionId);
    rememberIdentity({
      sessionId: session.id,
      identity: verdict.candidate,
      ...(typeof verdict.rootSessionId === 'string' && verdict.rootSessionId.length > 0 ? { rootSessionId: verdict.rootSessionId } : {}),
      ...(typeof verdict.rootPreset === 'string' && verdict.rootPreset.length > 0 ? { rootPreset: verdict.rootPreset } : {}),
    });
    followStopped.delete(session.id);
    policyOnlyProof.delete(session.id);
    statusSentenceOf(session.id, 'covered');
    if (phase === 'follow') {
      audit({ phase: 'screen', sid: session.id, action: 'cover', reason: `subagent-follow: root ${verdict.rootPreset} → preset ${verdict.candidate}` });
    } else {
      audit({ phase: 'screen', sid: session.id, action: 'cover', reason: `subagent-coverage: ${phase} wrote preset ${verdict.candidate} (root ${verdict.rootPreset}, sandbox ${String(verdict.effective?.sandbox)})` });
    }
    return { ok: true, candidate: verdict.candidate, rootPreset: verdict.rootPreset, rootSessionId: verdict.rootSessionId, effective: verdict.effective };
  };

  // 停止标记不永久阻止：申请/刷新时按当前事实重新核对，用户切回登记身份、名单内其他预设或
  // 本进程仅写 ask 凭据仍成立且根可用时才解除；任一事实不再成立都继续停止。
  function activeFollowStop(sessionId, cfg, rootPreset) {
    const reason = followStopped.get(sessionId);
    if (reason === undefined) return undefined;
    const session = liveSessionOf(sessionId);
    if (session === undefined || officialAutoOf(session) || effectivePermissionsOf(session)?.approval !== 'ask') return reason;
    const identity = registeredIdentityOf(sessionId);
    const current = livePresetOf(session);
    const registeredState = identity !== undefined && (current === identity
      || (current === 'custom' && identityEquivalenceOf(session, identity)?.ok === true)
      || listedResolvablePreset(cfg, current));
    const proof = identity === undefined ? policyOnlyProofOf(session) : undefined;
    if (!registeredState && proof === undefined) return reason;
    if (rootPreset === undefined || rootPreset === OFFICIAL_AUTO_PRESET || rootPreset === 'custom') return reason;
    const root = promptRootOf(session);
    if (root === undefined) return reason;
    const rootLive = liveSessionOf(root.rootSessionId);
    if (rootLive === undefined || livePresetOf(rootLive) !== rootPreset) return reason;
    const verdict = coverageDecision({ cfg, child: { session }, rootPreset, rootSessionId: root.rootSessionId, phase: 'resume', requireNever: false });
    return verdict.ok === true && verdict.effective.approval === 'ask' && typeof verdict.presets.set === 'function' ? undefined : reason;
  }

  const coverSubagent = async ({ cfg, child, phase, relation }) => {
    const ctx = relation?.ctx ?? relationContextOf();
    if (relationStopped(ctx)) return { ok: false, why: 'root-preset-unknown' };
    // 根当前预设只从本次核实的创建链与存活根读取；旧 H4 根映射不作证明。
    let resolved;
    try {
      resolved = await resolveRootSession({ header: child.header, headerOf: headerOfFor(ctx), presetOf: presetOfRoot, knownHeaderOf });
    } catch (error) {
      resolved = { reason: `root-read-failed: ${String(error?.message ?? error)}` };
    }
    if (relationStopped(ctx)) return { ok: false, why: 'root-preset-unknown' };
    if (resolved.rootPreset === undefined) return { ok: false, why: resolved.reason ?? 'root-preset-unknown' };
    const registered = registeredIdentityOf(child.id);
    const basis = await verifyChildPolicyAsync(child.session, child.header, ctx);
    if (relationStopped(ctx)) return { ok: false, why: 'root-preset-unknown' };
    return coverageDecision({
      cfg,
      child,
      rootPreset: resolved.rootPreset,
      rootSessionId: resolved.rootSessionId,
      phase,
      basis,
      requireNever: registered === undefined,
    });
  };

  // 冷续派也会发 subagent/start。已登记身份若与现状不同：名单内可解析的另一预设仍按第 6 步覆盖请求，
  // 但不改写/登记身份、不跟随根；名单外或审批不是 ask 时只更新说明，不按新会话写入。
  function preserveChangedIdentity(session, options = {}) {
    const identity = registeredIdentityOf(session.id);
    if (identity === undefined) return false;
    const current = livePresetOf(session);
    const approval = effectivePermissionsOf(session)?.approval;
    if (current === identity && approval === 'ask') return false;
    const read = config.read();
    const cfg = read.ok ? read.cfg : undefined;
    const rootPreset = options.rootPreset;
    const rootUsable = typeof rootPreset === 'string' && rootPreset !== OFFICIAL_AUTO_PRESET && rootPreset !== 'custom'
      && Array.isArray(cfg?.trigger?.presets) && cfg.trigger.presets.includes(rootPreset)
      && (cfg?.mode ?? 'rules') !== 'off' && (cfg?.trigger?.subagents ?? 'review') === 'review';
    const listedOther = approval === 'ask' && listedResolvablePreset(cfg, current);
    statusSentenceOf(session.id, rootUsable && listedOther ? 'covered' : 'uncovered');
    refreshStatusSentences(session.id);
    return true;
  }

  /**
   * 从当前会话头沿创建链同步找根（只认本次实例已知头，并逐级核对实例身份/时间）。
   * @param {string|undefined} parentSessionId - 直接创建者会话 id。
   * @returns {object|undefined} 核实根会话，可能等于 parent 自己。
   */
  function rootSessionByChain(parentSessionId) {
    if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) return undefined;
    const parent = knownSessionOf(parentSessionId);
    if (parent === undefined) return undefined;
    const root = resolveRootKnown({
      header: parent.header,
      headerOf: (id) => knownHeaderOf(id),
      knownHeaderOf: (sessionId) => knownHeaderOf(sessionId),
    });
    if (root.rootSessionId === undefined || root.rootHeader === undefined || root.reason !== undefined) return undefined;
    return liveSessionOf(root.rootSessionId);
  }

  /** 异步核实子会话自有审批来源：观察一次（projectionMode:none），只读继承前缀之外的自有事件并立即释放。 */
  const verifyChildPolicyAsync = async (session, expectedHeader, ctx) => {
    const unverified = (detail) => ({ verified: false, reason: BASIS_MISSING_REASON, detail });
    if (relationStopped(ctx)) return unverified('relation-stopped');
    if (session === null || session === undefined || typeof session.id !== 'string') return unverified('session-missing');
    if (officialAutoOf(session)) return unverified('official-auto');
    if (expectedHeader !== undefined && !sameSessionInstance(expectedHeader, session.header)) return unverified('instance-mismatch');
    const query = service('sessionQuery');
    if (query === null || query === undefined || typeof query.observeSession !== 'function') return unverified('no-session-query');
    const controller = new AbortController();
    let onAbort;
    if (ctx.signal !== undefined && typeof ctx.signal.addEventListener === 'function') {
      if (ctx.signal.aborted === true) return unverified('relation-stopped');
      onAbort = () => controller.abort();
      ctx.signal.addEventListener('abort', onAbort, { once: true });
    }
    const bounded = (promise) => new Promise((resolve, reject) => {
      if (relationStopped(ctx)) {
        controller.abort();
        resolve({ kind: 'stopped' });
        return;
      }
      let done = false;
      const finish = (outcome, value, error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        ctx.signal?.removeEventListener?.('abort', abortHandler);
        if (outcome === 'value') resolve(value);
        else if (outcome === 'error') reject(error);
        else resolve({ kind: outcome });
      };
      const abortHandler = () => {
        controller.abort();
        finish('stopped');
      };
      const remaining = Number.isFinite(ctx.deadline) ? Math.max(0, ctx.deadline - now()) : OFFLINE_HEADER_WAIT_MS;
      const timer = setTimeout(() => {
        controller.abort();
        finish('timeout');
      }, remaining);
      if (typeof timer?.unref === 'function') timer.unref();
      ctx.signal?.addEventListener?.('abort', abortHandler, { once: true });
      Promise.resolve(promise).then((value) => finish('value', value), (error) => finish('error', undefined, error));
    });
    let observation;
    let settledObservation = false;
    const dispose = (obs) => {
      if (obs === null || obs === undefined) return;
      try {
        const fn = obs[Symbol.dispose] ?? obs.dispose;
        if (typeof fn === 'function') fn.call(obs);
      } catch {
        // 观察释放失败不改动核实结论。
      }
    };
    try {
      const observationPromise = query.observeSession(session.id, { projectionMode: 'none', signal: controller.signal });
      observationPromise.then((obs) => {
        if (!settledObservation) dispose(obs);
      }, () => {});
      const observed = await bounded(observationPromise);
      if (observed?.kind !== undefined) {
        if (observed.kind === 'stopped' || observed.kind === 'timeout') return unverified(observed.kind);
        return unverified('observe-unavailable');
      }
      observation = observed;
      settledObservation = true;
      if (relationStopped(ctx)) return unverified('relation-stopped');
      const header = observation?.header;
      if (header === null || typeof header !== 'object' || typeof header.id !== 'string' || header.id !== session.id) {
        return unverified('observation-header-mismatch');
      }
      if (!sameSessionInstance(header, expectedHeader ?? session.header)) return unverified('instance-mismatch');
      const live = liveSessionOf(session.id);
      if (live !== undefined && !sameSessionInstance(live.header, expectedHeader ?? session.header)) return unverified('instance-mismatch');
      const inheritedRaw = observation?.inheritedEventCount ?? observation?.data?.inheritedEventCount;
      const inherited = Number.isSafeInteger(inheritedRaw) && inheritedRaw >= 0 ? inheritedRaw : 0;
      const cursor = observation?.cursor;
      const persisted = observation?.persistedEventCount ?? observation?.data?.persistedEventCount;
      let toExclusive;
      if (Number.isSafeInteger(cursor) && cursor >= -1) toExclusive = cursor + 1;
      else if (Number.isSafeInteger(persisted) && persisted >= 0) toExclusive = persisted;
      else return unverified('observation-position-unavailable');
      if (toExclusive < inherited) return unverified('observation-range-invalid');
      let events;
      if (typeof observation?.data?.readEvents === 'function') {
        let readPromise;
        try {
          readPromise = observation.data.readEvents(inherited, toExclusive);
        } catch {
          return unverified('own-events-unreadable');
        }
        const readResult = await bounded(readPromise);
        if (readResult?.kind !== undefined) {
          if (readResult.kind === 'stopped' || readResult.kind === 'timeout') return unverified(readResult.kind);
          return unverified('own-events-unreadable');
        }
        events = readResult;
      } else if (Array.isArray(observation?.events)) {
        events = inherited > 0 ? observation.events.filter((event) => !Number.isSafeInteger(event?.seq) || event.seq >= inherited) : observation.events;
      } else {
        return unverified('own-events-reader-unavailable');
      }
      if (relationStopped(ctx)) return unverified('relation-stopped');
      if (!Array.isArray(events)) return unverified('own-events-invalid');
      return verifyDelegationControls(controlEventsOf(events));
    } catch (error) {
      return unverified(`verify-failed: ${String(error?.message ?? error)}`);
    } finally {
      if (onAbort !== undefined) {
        try { ctx.signal.removeEventListener('abort', onAbort); } catch { /* 信号清理失败忽略 */ }
      }
      if (observation !== undefined) dispose(observation);
    }
  };

  /** 异步装配/枚举前核实子会话来源并暂存结果；写入仍由同步 coverAtAssembly 完成。 */
  const prepareChildPolicy = async (session, options = {}) => {
    if (session === null || session === undefined || typeof session.id !== 'string' || !isDelegatedSessionHeader(session.header)) {
      return { verified: false, reason: BASIS_MISSING_REASON, detail: 'not-delegated' };
    }
    const ctx = relationContextOf(options);
    if (relationStopped(ctx)) return { verified: false, reason: BASIS_MISSING_REASON, detail: 'relation-stopped' };
    if (officialAutoOf(session)) {
      verifiedBasis.delete(session.id);
      return { verified: false, reason: BASIS_MISSING_REASON, detail: 'official-auto' };
    }
    const expectedHeader = session.header;
    const result = await verifyChildPolicyAsync(session, expectedHeader, ctx);
    if (relationStopped(ctx)) return { verified: false, reason: BASIS_MISSING_REASON, detail: 'relation-stopped' };
    const live = liveSessionOf(session.id);
    if (live !== undefined && !sameSessionInstance(live.header, expectedHeader)) {
      verifiedBasis.delete(session.id);
      return { verified: false, reason: BASIS_MISSING_REASON, detail: 'instance-mismatch' };
    }
    if (result.verified === true) {
      verifiedBasis.set(session.id, { header: expectedHeader, result });
    } else {
      verifiedBasis.delete(session.id);
    }
    return result;
  };

  /** 读取异步预核实缓存；只接受同一会话实例。同步瞬间若会话已带自有控制事件，以该实例当前日志为准。 */
  const cachedBasisOf = (session) => {
    if (session !== null && typeof session === 'object' && isDelegatedSessionHeader(session.header)) {
      const events = session.events;
      if (Array.isArray(events)) {
        let own;
        if (typeof session.isOwnSeq === 'function') {
          own = events.filter((event) => {
            try { return session.isOwnSeq(event?.seq) === true; } catch { return false; }
          });
        } else if (Number.isSafeInteger(session.inheritedEventCount)) {
          own = events.filter((event) => Number.isSafeInteger(event?.seq) && event.seq >= session.inheritedEventCount);
        }
        if (own !== undefined) return verifyDelegationControls(controlEventsOf(own));
      }
    }
    const entry = verifiedBasis.get(session?.id);
    if (entry === undefined || !sameSessionInstance(entry.header, session.header)) return undefined;
    return entry.result;
  };

  /**
   * `subagent/start`（design §2.4、§2.8）：委派子会话的同步覆盖。
   * 宿主在子会话建立并登记为存活后**同步**发出本事件，载荷是 `SubagentRunInfo`：`info.id` 是子会话 id、
   * `info.parentSessionId` 是直接创建者（可能是中间层子代理，不一定是根）。根按 header 链同步上溯，
   * 不能等 `await`：覆盖必须与子会话首次装配在同一步完成。
   * 这里把子会话审批策略写成 `ask`（经 `permissionPresets.set(session, candidate)`，候选与子会话沙箱等值，
   * 只改审批钮、不改沙箱），登记 H4 身份，并立刻回读核对：`permissionPresets.current(session)` 应等于候选、
   * 宿主投影的审批应为 `ask`。读回不符只记录，不改写第二次。
   *
   * 官方 `auto` 的根、`danger-full-access` 子会话、沙箱不等值、没有候选、没有 `set`：都不写，原因进审计。
   * 监听器不得等待长任务、不得抛错；任何失败只记录，不得使子会话启动失败。
   * @param {{runId?: string, id?: string, parentSessionId?: string}} info - `SubagentRunInfo`。
   * @param {object} [root] - 测试注入的根 Agent；真实宿主不传，仅作无 sessions 服务时的兼容回退。
   * @returns {void}
   */
  function onSubagentStart(info, root) {
    const sessionId = typeof info?.id === 'string' && info.id.length > 0 ? info.id : undefined;
    try {
      // 非本地子会话不在本进程的策略写入范围内（design §2.8 第 2 条）。
      if (info?.local === false) {
        audit({ phase: 'screen', sid: sessionId, action: 'skip', reason: 'subagent-coverage-skip: remote-child' });
        return;
      }
      const read = config.read();
      if (!read.ok) return;
      const cfg = read.cfg;
      const agents = service('agents');
      const childAgent = agents !== null && agents !== undefined && typeof agents.get === 'function' && sessionId !== undefined ? agents.get(sessionId) : undefined;
      // `agents.get(childId)` 在 `subagent/start` 的同步瞬间可能还没有该子代理；子会话本身已存在，
      // 直接读 sessions.get 才能在首次装配前写入（design §2.8 第 2 步）。
      const childSession = childAgent?.session ?? (sessionId !== undefined ? service('sessions')?.get?.(sessionId) : undefined);
      const session = childSession;
      if (session === undefined || sessionId === undefined) {
        audit({ phase: 'screen', sid: sessionId, action: 'skip', reason: 'subagent-coverage-skip: child session not live at subagent/start' });
        return;
      }
      const header = session.header;
      const info2 = classifySession(header);
      if (info2.kind !== 'subagent') {
        // 不是委派子会话：不覆盖（根由 `agent/created` 登记）。
        return;
      }
      // 只接受与当前实例及直接创建者吻合的 `subagent/start`（design §2.8 第 2 条）。
      if (typeof info?.parentSessionId === 'string' && info.parentSessionId.length > 0
        && header?.parentSession !== info.parentSessionId) {
        audit({ phase: 'screen', sid: sessionId, action: 'skip', reason: 'subagent-start-skip: parent-session-mismatch' });
        return;
      }
      recordObservedHeader(session);
      recordActiveRun(session, info?.runId, { parentSessionId: info?.parentSessionId, local: info?.local });
      // 子会话官方 auto 先于任何状态/身份/预设写入。
      if (officialAutoOf(session)) {
        audit({ phase: 'screen', sid: sessionId, action: 'skip', reason: 'subagent-coverage-skip: official-auto' });
        return;
      }
      const identity = registeredIdentityOf(sessionId);
      // 根只按当前创建链核实，不从旧 H4 根映射或测试注入的根对象取证明；同步入口只用已知/活会话头。
      const root = resolveRootKnown({
        header: session.header,
        headerOf: (id) => knownHeaderOf(id),
        presetOf: presetOfRoot,
        knownHeaderOf,
      });
      const rootSessionId = root.rootSessionId;
      const rootPreset = root.rootPreset;
      if (rootSessionId === undefined || rootPreset === undefined) {
        followStopped.set(sessionId, String(root.reason ?? 'root-preset-unknown'));
        if (registeredIdentityOf(sessionId) !== undefined || promptStates.has(sessionId)) statusSentenceOf(sessionId, 'uncovered');
        stats.coverageFailures += 1;
        audit({ phase: 'screen', sid: sessionId, action: 'skip', reason: `subagent-coverage-skip: ${String(root.reason ?? 'root-preset-unknown')}` });
        return;
      }
      if (preserveChangedIdentity(session, { rootPreset })) return;
      stats.coverageAttempts += 1;
      if (identity !== undefined) {
        // 已有登记身份：仅当前预设/审批均与登记一致（ask）才允许继续/跟随；不经过初始 never 路径。
        const verdict = coverageDecision({
          cfg,
          child: { agent: childAgent, session, header, id: sessionId },
          rootPreset,
          rootSessionId,
          phase: 'start',
          requireNever: false,
        });
        if (verdict.ok !== true) {
          followStopped.set(sessionId, String(verdict.why ?? 'coverage-unavailable'));
          statusSentenceOf(sessionId, 'uncovered');
          stats.coverageFailures += 1;
          audit({ phase: 'screen', sid: sessionId, action: 'skip', reason: `subagent-coverage-skip: ${verdict.why}` });
          return;
        }
        const liveChild = liveSessionOf(sessionId);
        if (verdict.candidate === identity && livePresetOf(liveChild) === identity
          && effectivePermissionsOf(liveChild)?.approval === 'ask'
          && registeredRootPresetOf.get(sessionId) === rootPreset) {
          // 当前身份与登记一致且审批为 ask：保持覆盖，无须重复写同一预设。
          registeredRootOf.set(sessionId, rootSessionId);
          followStopped.delete(sessionId);
          statusSentenceOf(sessionId, 'covered');
          return;
        }
        const written = writeCoverage({ cfg: read.cfg, child: { agent: childAgent, session, header, id: sessionId }, verdict, phase: 'start', expectedHeader: header });
        if (written.ok !== true) {
          followStopped.set(sessionId, String(written.reason));
          stats.coverageFailures += 1;
          if (written.degraded === true) {
            promptStates.delete(sessionId);
            statusSentences.delete(sessionId);
          } else {
            statusSentenceOf(sessionId, 'uncovered');
          }
          audit({ phase: 'screen', sid: sessionId, action: 'degraded', reason: `subagent-coverage-readback-mismatch: ${String(written.reason)}` });
        }
        return;
      }
      // 无登记身份：只有本次实例可核实子会话自有日志的初始委派来源（仍从未改过）才同步写入；冷读取交装配。
      const clue = childPolicyMemory.clueOf(header);
      const basis = cachedBasisOf(session) ?? (clue === undefined
        ? { verified: false, reason: BASIS_MISSING_REASON, detail: 'no-hot-clue' }
        : verifyDelegationControls(clue));
      const verdict = coverageDecision({
        cfg,
        child: { agent: childAgent, session, header, id: sessionId },
        rootPreset,
        rootSessionId,
        phase: 'start',
        basis,
        requireNever: true,
      });
      if (verdict.ok !== true) {
        followStopped.set(sessionId, String(verdict.why ?? 'coverage-unavailable'));
        stats.coverageFailures += 1;
        audit({ phase: 'screen', sid: sessionId, action: 'skip', reason: `subagent-coverage-skip: ${verdict.why}` });
        return;
      }
      const written = writeCoverage({ cfg, child: { agent: childAgent, session, header, id: sessionId }, verdict, phase: 'start', expectedHeader: header });
      if (written.ok !== true) {
        followStopped.set(sessionId, String(written.reason));
        stats.coverageFailures += 1;
        audit({ phase: 'screen', sid: sessionId, action: written.degraded === true ? 'degraded' : 'skip', reason: `subagent-coverage-skip: ${String(written.reason)}` });
      }
    } catch (error) {
      if (typeof sessionId === 'string' && sessionId.length > 0) followStopped.set(sessionId, 'coverage-failed');
      stats.coverageFailures += 1;
      audit({ phase: 'screen', sid: sessionId, action: 'skip', reason: `subagent-coverage-failed: ${String(error?.message ?? error)}` });
    }
  }

  /**
   * `subagent/end`：任务结束或运行实例退出，撤销该子任务的活跃状态和指向它的续派关系
   * （design §2.8、§5.1 父侧说明）。创建链保留，中间级退出不抹掉后代仍用的关系；不唤醒会话。
   * @param {{runId?: string, id?: string, local?: boolean}} info - `SubagentRunInfo` 与结束信息。
   * @returns {void}
   */
  function onSubagentEnd(info) {
    try {
      if (info?.local === false) return;
      const childId = typeof info?.id === 'string' && info.id.length > 0 ? info.id : undefined;
      if (childId === undefined) return;
      clearActiveChild(childId, typeof info?.runId === 'string' ? info.runId : undefined);
    } catch {
      // 关系清理失败只影响父侧说明，下一次装配仍按当前事实求值。
    }
  }

  /**
   * 首次装配前的补写覆盖（design §2.8 第 2 步的同一判定）：`subagent/start` 的同步瞬间拿不到子会话
   * 权限投影时，宿主仍会在首次 `system-prompt/assemble` 前把子会话建好；在 `next()` 之前再判一次，
   * 让宿主生成的 `approval:policy` 与插件状态句看到同一次写入。已有模型可见状态的会话不重试。
   * @param {object} session - 本次装配的会话。
   * @returns {boolean} 是否写入覆盖。
   */
  function coverAtAssembly(session) {
    try {
      if (lifecycle?.accepting?.() === false) return false;
      if (session === undefined || session === null || typeof session.id !== 'string') return false;
      const live = liveSessionOf(session.id);
      if (live !== undefined && live !== session && !sameSessionInstance(live.header, session.header)) return false;
      recordObservedHeader(session);
      if (isDelegatedSessionHeader(session.header)) markActiveAtAssembly(session);
      if (officialAutoOf(session)) {
        if (promptStates.has(session.id)) refreshStatusSentences(session.id);
        return false;
      }
      if (promptStates.has(session.id)) {
        refreshStatusSentences(session.id);
        return false;
      }
      const info = classifySession(session.header);
      if (info.kind !== 'subagent') return false;
      const read = config.read();
      if (!read.ok) return false;
      // 装配异步准备阶段核实/缓存子会话实例与来源；这里同步复核当前链、根存活预设与有效权限后写入。
      const root = resolveRootKnown({
        header: session.header,
        headerOf: (id) => knownHeaderOf(id),
        presetOf: presetOfRoot,
        knownHeaderOf,
      });
      if (root.rootSessionId === undefined || root.rootPreset === undefined) {
        preserveChangedIdentity(session, { rootPreset: undefined });
        audit({ phase: 'screen', sid: session.id, action: 'skip', reason: `subagent-coverage-skip: ${String(root.reason ?? 'root-preset-unknown')}` });
        return false;
      }
      if (preserveChangedIdentity(session, { rootPreset: root.rootPreset })) return false;
      const identity = registeredIdentityOf(session.id);
      const child = { agent: undefined, session, header: session.header, id: session.id };
      if (identity !== undefined) {
        const verdict = coverageDecision({
          cfg: read.cfg,
          child,
          rootPreset: root.rootPreset,
          rootSessionId: root.rootSessionId,
          phase: 'assembly',
          requireNever: false,
        });
        if (verdict.ok !== true) {
          followStopped.set(session.id, String(verdict.why ?? 'coverage-unavailable'));
          statusSentenceOf(session.id, 'uncovered');
          audit({ phase: 'screen', sid: session.id, action: 'skip', reason: `subagent-coverage-skip: ${verdict.why}` });
          return false;
        }
        const liveChild = liveSessionOf(session.id);
        if (verdict.candidate === identity && livePresetOf(liveChild) === identity
          && effectivePermissionsOf(liveChild)?.approval === 'ask'
          && registeredRootPresetOf.get(session.id) === root.rootPreset) {
          // 已登记身份、当前预设/审批一致且根预设未变：维持覆盖，不再重复写同一预设。
          registeredRootOf.set(session.id, root.rootSessionId);
          followStopped.delete(session.id);
          statusSentenceOf(session.id, 'covered');
          return true;
        }
        const written = writeCoverage({ cfg: read.cfg, child, verdict, phase: 'assembly', expectedHeader: session.header });
        if (written.ok !== true) {
          followStopped.set(session.id, String(written.reason));
          promptStates.delete(session.id);
          statusSentences.delete(session.id);
          audit({ phase: 'screen', sid: session.id, action: 'degraded', reason: `subagent-coverage-readback-mismatch: ${String(written.reason)}` });
          return false;
        }
        return true;
      }
      const basis = cachedBasisOf(session) ?? { verified: false, reason: BASIS_MISSING_REASON, detail: 'assembly-not-verified' };
      const verdict = coverageDecision({
        cfg: read.cfg,
        child,
        rootPreset: root.rootPreset,
        rootSessionId: root.rootSessionId,
        phase: 'assembly',
        basis,
        requireNever: true,
      });
      if (verdict.ok !== true) {
        followStopped.set(session.id, String(verdict.why ?? 'coverage-unavailable'));
        audit({ phase: 'screen', sid: session.id, action: 'skip', reason: `subagent-coverage-skip: ${verdict.why}` });
        return false;
      }
      const written = writeCoverage({ cfg: read.cfg, child, verdict, phase: 'assembly', expectedHeader: session.header });
      if (written.ok !== true) {
        followStopped.set(session.id, String(written.reason));
        promptStates.delete(session.id);
        statusSentences.delete(session.id);
        audit({ phase: 'screen', sid: session.id, action: written.degraded === true ? 'degraded' : 'skip', reason: `subagent-coverage-readback-mismatch: ${String(written.reason)}` });
        return false;
      }
      return true;
    } catch (error) {
      if (typeof session?.id === 'string') followStopped.set(session.id, 'coverage-failed');
      audit({ phase: 'screen', sid: session?.id, action: 'skip', reason: `subagent-coverage-failed: ${String(error?.message ?? error)}` });
      return false;
    }
  }

  /**
   * 根会话预设切换的跟随（design §2.4、§2.8 第 5 步）：`session/event` 里根会话的 `permission/preset` 事件
   * （`event.data.preset` 是切到的预设名）发出后，所有以它为根、仍保持登记身份的子会话按新根预设重算覆盖：
   * 新根预设可覆盖 → 写新的等值候选（同一子会话沙箱、审批 `ask`）；新根预设为官方 `auto`、`custom`、不在名单或
   * 子会话沙箱不匹配 → 不覆盖，子会话的状态句改为「不再由独立审查作答」。已写入的策略不回翻。
   * @param {object} session - 发出事件的会话。
   * @param {{type?: string, data?: {preset?: string}}} event
   * @returns {Promise<void>}
   */
  async function onSessionEventForPresets(session, event) {
    try {
      // 先记录本实例同步见到的自有控制事件；这是同步入口的线索，异步入口仍必须读日志核实。
      childPolicyMemory.record(session, event);
      observeAgentMessage(session, event);
      // 本进程“仅写 ask”凭据遇到插件写入之外的任一控制事件即失效，值改回也不恢复（design §2.8 第 3 步）。
      if (typeof session?.id === 'string' && CONTROL_EVENT_TYPES.includes(event?.type) && !writingSessions.has(session)) {
        policyOnlyProof.delete(session.id);
      }
      // 异步预核实的初始来源凭据只对核实前的控制事件成立；后续自有控制事件（含插件自身写入产生的
      // 事件与值被改回）都必须使旧核实失效，避免真实 Session 未暴露 events 时复用旧凭据写入。
      if (typeof session?.id === 'string' && CONTROL_EVENT_TYPES.includes(event?.type)) {
        let owned = false;
        if (typeof session.isOwnSeq === 'function') {
          try { owned = session.isOwnSeq(event?.seq) === true; } catch { owned = false; }
        } else if (Number.isSafeInteger(session.inheritedEventCount) && Number.isSafeInteger(event?.seq)) {
          owned = event.seq >= session.inheritedEventCount;
        } else if (event?.seq === undefined) {
          owned = true;
        }
        if (owned) {
          const entry = verifiedBasis.get(session.id);
          if (entry === undefined || sameSessionInstance(entry.header, session.header)) verifiedBasis.delete(session.id);
        }
      }
      // 本插件自己写入产生的同一事件不递归触发跟随。
      if (writingSessions.has(session)) return;
      const pending = pendingPresets.get(session);
      if (event?.type === 'approval/policy' && !pending && promptStates.has(session?.id)) refreshStatusSentences(session.id);
      if (event?.type !== 'permission/preset' && !(pending && (event?.type === 'sandbox/mode' || event?.type === 'approval/policy'))) return;
      const rootId = typeof session?.id === 'string' ? session.id : undefined;
      if (rootId === undefined) return;
      // 宿主先公布预设名，再同步写沙箱和审批策略；在中间状态 current() 可能仍指向旧预设。
      // 只在这种情况下等本次同步写入结束，再按最终生效值判定，不按事件中的名字直接写子会话。
      const target = event.type === 'permission/preset' ? event.data?.preset : pending.name;
      if (typeof target === 'string' && livePresetOf(session) !== target) {
        if (event.type !== 'permission/preset') return;
        const change = { name: target };
        pendingPresets.set(session, change);
        await Promise.resolve();
        if (pendingPresets.get(session) !== change || !lifecycle.accepting()) return;
      }
      pendingPresets.delete(session);
      if (promptStates.size > 0) refreshStatusSentences();
      const read = config.read();
      if (!read.ok) return;
      if (officialAutoOf(session)) {
        // 根切到官方 auto：不写任何子会话身份/预设，但把已登记子会话状态改为不再覆盖。
        for (const [childId, identity] of registeredRootPreset) {
          if (identity !== undefined) refreshStatusSentences(childId);
        }
        return;
      }
      const ctx = relationContextOf({ signal: lifecycle?.signal });
      if (relationStopped(ctx)) return;
      const agents = service('agents');
      const presets = service('permissionPresets');
      // 旧 registeredRootOf 只用来发现候选子会话；新旧登记身份与活跃运行也可能提供候选。
      // 是否真的属于本次根，必须用当前创建链 + 实例身份重新核实，旧映射不作根证明。
      const candidates = new Set();
      for (const [childId, mappedRoot] of registeredRootOf.entries()) {
        if (mappedRoot === rootId && childId !== rootId) candidates.add(childId);
      }
      for (const childId of registeredRootPreset.keys()) if (childId !== rootId) candidates.add(childId);
      for (const childId of activeRunsByChild.keys()) if (childId !== rootId) candidates.add(childId);
      for (const childId of candidates) {
        if (relationStopped(ctx)) break;
        const childAgent = agents !== null && agents !== undefined && typeof agents.get === 'function' ? agents.get(childId) : undefined;
        const childSession = childAgent?.session ?? liveSessionOf(childId);
        if (childSession === undefined || !isDelegatedSessionHeader(childSession.header)) continue;
        const identity = registeredRootPreset.get(childId);
        if (typeof identity !== 'string' || identity.length === 0) continue;
        // 子会话官方 auto 先于任何写入/身份/状态判断。
        if (officialAutoOf(childSession)) {
          followStopped.set(childId, 'official-auto');
          statusSentenceOf(childId, 'uncovered');
          audit({ phase: 'screen', sid: childId, action: 'skip', reason: 'subagent-follow-skip: official-auto' });
          continue;
        }
        const effective = effectivePermissionsOf(childSession);
        if (livePresetOf(childSession) !== identity || effective?.approval !== 'ask') {
          refreshStatusSentences(childId);
          continue;
        }
        let resolved = resolveRootKnown({
          header: childSession.header,
          headerOf: knownHeaderOf,
          presetOf: presetOfRoot,
          knownHeaderOf,
        });
        if (resolved.rootSessionId === undefined && resolved.reason === 'parent-header-unavailable') {
          try {
            resolved = await resolveRootSession({
              header: childSession.header,
              headerOf: headerOfFor(ctx),
              presetOf: presetOfRoot,
              knownHeaderOf,
            });
          } catch {
            resolved = { reason: 'root-read-failed' };
          }
        }
        if (relationStopped(ctx)) break;
        if (resolved.rootSessionId !== rootId || resolved.rootPreset === undefined
          || resolved.rootHeader === undefined || !sameSessionInstance(resolved.rootHeader, session.header)) {
          // 旧映射指向同 id 的新根/无关根、或链未能核实：不跟随、不写身份。
          refreshStatusSentences(childId);
          continue;
        }
        const verdict = coverageDecision({
          cfg: read.cfg,
          child: { session: childSession },
          rootPreset: resolved.rootPreset,
          rootSessionId: rootId,
          phase: 'follow',
          requireNever: false,
        });
        if (verdict.ok === true) {
          const written = writeCoverage({
            cfg: read.cfg,
            child: { session: childSession },
            verdict,
            phase: 'follow',
            expectedHeader: childSession.header,
          });
          if (written.ok !== true) {
            followStopped.set(childId, String(written.reason));
            statusSentenceOf(childId, 'uncovered');
            audit({ phase: 'screen', sid: childId, action: written.degraded === true ? 'degraded' : 'skip', reason: `subagent-follow-${written.degraded === true ? 'readback-mismatch' : 'skip'}: ${String(written.reason)}` });
          }
        } else {
          // 新根预设不覆盖：登记身份保留供显示，但不再声称由独立审查作答；请求同样交宿主。
          const why = String(verdict.why ?? 'follow-unavailable');
          followStopped.set(childId, why);
          audit({ phase: 'screen', sid: childId, action: 'skip', reason: `subagent-follow-skip: ${why}` });
          statusSentenceOf(childId, 'uncovered');
        }
      }
    } catch (error) {
      audit({ phase: 'screen', action: 'skip', reason: `subagent-follow-failed: ${String(error?.message ?? error)}` });
    }
  }

  /**
   * 装载枚举（design §2.8 第 1 步、§2.4）：`ctx.agents.list()` 里所有 `origin === 'subagent'` 的存活子会话分四类：
   * - 状态文件有 H4 身份且现读 `current` 等于它 → 「已核实」，不改身份；
   * - 有身份但 `current` 不等于它：新预设仍在名单/目录 → 「已核实」（用户或宿主改过，不改身份）；不在名单 → 「曾写入 ask」；
   * - `danger-full-access`（或 `never`）→ 不在覆盖集合；
   * - 其余（含没有身份的）→ 走一次 `coverSubagent`，可覆盖就同步写入并登记，否则记录原因。
   * 返回分类结果供诊断与测试；不在监听器里调用，由运行时在就绪回调里调用一次。
   * @returns {Promise<Array<{sessionId: string, state: string, preset?: string, reason?: string}>>}
   */
  async function enumerateSubagents(options = {}) {
    const ctx = relationContextOf(options);
    const read = config.read();
    const rows = [];
    const agents = service('agents');
    if (read.ok !== true || agents === null || agents === undefined || typeof agents.list !== 'function') return rows;
    let list;
    try {
      list = agents.list();
    } catch {
      return rows;
    }
    for (const agent of Array.isArray(list) ? list : []) {
      const session = agent?.session;
      const sessionId = typeof session?.id === 'string' ? session.id : undefined;
      if (sessionId === undefined || classifySession(session.header).kind !== 'subagent') continue;
      if (relationStopped(ctx)) {
        rows.push({ sessionId, state: 'not-covered', preset: livePresetOf(session), reason: 'enumerate-stopped' });
        continue;
      }
      // 装载枚举同时恢复存活实例的活动关系，供父侧说明使用；不唤醒会话、不写身份。
      recordObservedHeader(session);
      if (activeRunsByChild.get(sessionId)?.size > 0) {
        // 已有运行记录时只更新头，不重复记一次装载运行。
      } else {
        recordActiveRun(session, `enumerate:${sessionId}`, { parentSessionId: session.header?.parentSession, local: true, recovered: true });
      }
      const effective = effectivePermissionsOf(session);
      const registered = registeredIdentityOf(sessionId);
      const current = livePresetOf(session);
      // 子会话官方 auto 先于登记身份/根判定/写入：不覆盖、不写身份、不宣称已覆盖。
      if (officialAutoOf(session)) {
        if (registered !== undefined || promptStates.has(sessionId)) statusSentenceOf(sessionId, 'uncovered');
        followStopped.set(sessionId, 'official-auto');
        rows.push({ sessionId, state: 'not-covered', preset: current, reason: 'official-auto' });
        continue;
      }
      // 装载时先按当前生效配置重判停止接管，不能只看状态文件里的 H4 身份（design §2.8 第 0 条）。
      const stopReason = (read.cfg.mode ?? 'rules') === 'off' ? 'mode-off'
        : (read.cfg.trigger?.subagents ?? 'review') !== 'review' ? 'subagents-skip'
          : undefined;
      if (stopReason !== undefined) {
        if (registered !== undefined || promptStates.has(sessionId)) statusSentenceOf(sessionId, 'uncovered');
        rows.push({ sessionId, state: registered !== undefined ? 'not-covered' : 'not-in-set', preset: current, reason: stopReason });
        continue;
      }
      if (effective?.sandbox === 'danger-full-access' || effective?.approval === 'never' && effective?.sandbox === 'danger-full-access') {
        if (registered !== undefined || promptStates.has(sessionId)) statusSentenceOf(sessionId, 'uncovered');
        rows.push({ sessionId, state: 'not-in-set', preset: current, reason: 'sandbox-danger-full-access' });
        continue;
      }
      // 无 H4 身份且审批已是 ask：无法确认 ask 由谁写入，装载时不覆盖、不写身份（design §2.8）。
      if (registered === undefined && effective?.approval === 'ask') {
        statusSentenceOf(sessionId, 'ask-written');
        rows.push({ sessionId, state: 'ask-written', preset: current, reason: 'approval-ask-without-identity' });
        continue;
      }
      // 根只从本次核实创建链与存活根读取；旧 registeredRootOf 仅作候选线索，不作证明。
      let resolved;
      try {
        resolved = await resolveRootSession({
          header: session.header,
          headerOf: headerOfFor(ctx),
          presetOf: presetOfRoot,
          knownHeaderOf,
        });
      } catch (error) {
        resolved = { reason: `root-read-failed: ${String(error?.message ?? error)}` };
      }
      if (relationStopped(ctx)) {
        rows.push({ sessionId, state: 'not-covered', preset: current, reason: 'enumerate-stopped' });
        continue;
      }
      const rootSessionForState = resolved.rootSessionId === undefined ? undefined : liveSessionOf(resolved.rootSessionId);
      const rootPreset = livePresetOf(rootSessionForState);
      const rootUsable = typeof rootPreset === 'string' && rootPreset !== OFFICIAL_AUTO_PRESET && rootPreset !== 'custom'
        && (read.cfg.trigger?.presets ?? []).includes(rootPreset);
      if (registered !== undefined) {
        if (rootUsable !== true) {
          // 根已不可判定/官方 auto/切出名单：状态句改为交宿主，保留身份供恢复显示。
          statusSentenceOf(sessionId, resolved.rootPreset === OFFICIAL_AUTO_PRESET || rootPreset === OFFICIAL_AUTO_PRESET ? 'uncovered' : 'uncovered');
          const why = rootPreset === OFFICIAL_AUTO_PRESET ? 'official-auto' : `root-unusable:${String(rootPreset ?? resolved.reason)}`;
          rows.push({ sessionId, state: 'not-covered', preset: current, reason: why });
          continue;
        }
        if (effective?.approval !== 'ask') {
          // 已登记但当前有效审批不再是 ask（如用户改为 never）：保留现状，不覆盖、不重写身份。
          statusSentenceOf(sessionId, 'uncovered');
          rows.push({ sessionId, state: 'not-covered', preset: current, reason: `approval-not-ask:${String(effective?.approval)}` });
          continue;
        }
        if (current === registered) {
          followStopped.delete(sessionId);
          statusSentenceOf(sessionId, 'covered');
          rows.push({ sessionId, state: 'verified', preset: current });
          continue;
        }
        if (listedResolvablePreset(read.cfg, current)) {
          // 名单内可解析的另一预设：按第 6 步仍视为已核实覆盖，但不改写/登记身份，也不跟随根。
          followStopped.delete(sessionId);
          statusSentenceOf(sessionId, 'covered');
          rows.push({ sessionId, state: 'verified', preset: current });
          continue;
        }
        // 用户/宿主改成名单外或无法解析的预设：仅保留显示，不跟随、不覆盖、不重写身份。
        followStopped.set(sessionId, `identity-changed:${String(current)}`);
        statusSentenceOf(sessionId, 'uncovered');
        rows.push({ sessionId, state: 'not-covered', preset: current, reason: `identity-changed:${String(current)}` });
        continue;
      }
      const verdict = await coverSubagent({ cfg: read.cfg, child: { agent, session, header: session.header, id: sessionId }, phase: 'enumerate', relation: { ctx } });
      if (relationStopped(ctx)) {
        rows.push({ sessionId, state: 'not-covered', preset: current, reason: 'enumerate-stopped' });
        continue;
      }
      if (verdict.ok === true) {
        const written = writeCoverage({ cfg: read.cfg, child: { agent, session, header: session.header, id: sessionId }, verdict, phase: 'enumerate', expectedHeader: session.header });
        if (written.ok === true) {
          rows.push({ sessionId, state: 'covered', preset: written.candidate });
        } else {
          followStopped.set(sessionId, String(written.reason));
          audit({ phase: 'screen', sid: sessionId, action: written.degraded === true ? 'degraded' : 'skip', reason: `subagent-coverage-skip: ${String(written.reason)}` });
          rows.push({ sessionId, state: 'not-covered', preset: current, reason: written.reason });
        }
      } else {
        if (registered !== undefined) {
          followStopped.set(sessionId, String(verdict.why ?? 'enumerate-coverage-unavailable'));
          statusSentenceOf(sessionId, 'uncovered');
        }
        rows.push({ sessionId, state: 'not-covered', preset: current, reason: verdict.why });
      }
    }
    return rows;
  }

  /**
   * `approval/request`：唯一决定入口。
   * @param {object} req - 宿主 ApprovalRequestEvent。
   * @param {() => Promise<string>} next - 交后续应答者。
   * @returns {Promise<string>} 宿主终态闭集之一。
   */
  async function onApprovalRequest(req, next) {
    stats.requests += 1;
    const requestSessionId = typeof req?.agent?.session?.id === 'string' ? req.agent.session.id : undefined;
    // 请求已取消：不进入任何判断（design §2.7）。
    if (req?.signal?.aborted === true) {
      stats.settled += 1;
      stats.lastDecision = 'cancelled';
      return 'cancelled';
    }
    // 本笔请求的关系核实共享一份总预算（与离线头等待同级），并继承请求取消信号。
    const requestCtx = relationContextOf({ signal: req?.signal });
    const read = config.read();
    if (!read.ok) {
      // 没有可服务的有效配置：不接管，交宿主流程。
      stats.passthrough += 1;
      stats.lastDecision = 'passthrough:config-unavailable';
      return next();
    }
    const cfg = read.cfg;
    // 插件已停止：不进入接管判定，也不做执行位置/本机对象查询。
    if (lifecycle?.accepting?.() !== true) {
      stats.passthrough += 1;
      stats.lastDecision = 'passthrough:plugin-stopping';
      audit({ phase: 'screen', sid: requestSessionId, action: 'skip', reason: 'plugin-stopping' });
      return next();
    }
    const actionLookup = lookupActionCache(req, cache);
    const escalation = identifyEscalation(req);
    // 执行位置分流（design §2.2 第 1–2 条、§2.3「执行位置」）：先把申请绑定到同一次缓存查询的动作记录，
    // 只有确实取得当前执行对象及其工具定义、能证明本机时才进入后续判定；非本机、位置未知或不一致都原样交回
    // 宿主，不查询本机对象、不改官方/预设状态、不调查、不送审、不显示卡片、不写插件审查记录。缓存未命中或
    // 记录缺少定义/父执行证据（含 explicit/independent、日志回退）时按未知交回，不凭本机形态 reason 猜成本机。
    const hostDecision = classifyHost({
      cacheStatus: actionLookup.status,
      record: actionLookup.record,
      escalation,
    });
    if (!hostDecision.local) {
      stats.passthrough += 1;
      stats.lastDecision = `passthrough:${hostDecision.verdict}`;
      // 非本机、未知位置与非升权请求不改模型可见状态句：本条申请不属本插件处理的已确认本机操作。
      audit({ phase: 'screen', sid: requestSessionId, action: 'skip', reason: hostDecision.verdict });
      return next();
    }
    // 官方 `auto` 先于一切排除（design §2.2、§10.3）：本会话当前预设为 `auto` 时不接管、不改写预设、不调用模型。
    if (officialAutoOf(req?.agent?.session)) {
      stats.passthrough += 1;
      stats.lastDecision = 'passthrough:official-auto';
      audit({ phase: 'screen', sid: requestSessionId, action: 'skip', reason: 'official-auto' });
      return next();
    }
    const sessionInfo = classifySession(req?.agent?.session?.header);
    // 接管判定前的读取按防抛处理；任何读取失败按预设未知处理。
    let preset;
    try {
      preset = await resolvePreset(sessionInfo, req?.agent?.session?.header, { signal: req?.signal, deadline: requestCtx.deadline });
    } catch (error) {
      preset = { source: 'own', reason: `preset-read-failed: ${String(error?.message ?? error)}` };
    }
    // 等待后先复核请求取消：取消时不得继续路径判断、状态句或身份写入（design §2.7、§2.8）。
    if (req?.signal?.aborted === true) {
      stats.settled += 1;
      stats.lastDecision = 'cancelled';
      return 'cancelled';
    }
    // 等待期间会话可能切为官方 auto：接管判定前再排除一次，避免按等待前读到的预设继续接管。
    if (officialAutoOf(req?.agent?.session)) {
      stats.passthrough += 1;
      stats.lastDecision = 'passthrough:official-auto';
      audit({ phase: 'screen', sid: requestSessionId, action: 'skip', reason: 'official-auto' });
      return next();
    }
    // 覆盖已在启动/跟随/装配时停止：状态句已改口，请求也交宿主；不能只改状态却继续审查。
    const stopReason = requestSessionId === undefined ? undefined : activeFollowStop(requestSessionId, cfg, preset?.rootPreset);
    if (sessionInfo.kind === 'subagent' && stopReason !== undefined && preset?.stopTakeover !== true) {
      preset = { ...preset, stopTakeover: true, stopReason };
    }
    const deadlineExpired = () => relationDeadlineExpired(requestCtx);
    const markChildUncovered = () => {
      if (sessionInfo.kind !== 'subagent' || requestSessionId === undefined) return;
      if (promptStates.has(requestSessionId) || registeredIdentityOf(requestSessionId) !== undefined) {
        statusSentenceOf(requestSessionId, 'uncovered');
      }
    };
    let decision = decideTakeover({ accepting: lifecycle.accepting(), cfg, escalation, sessionInfo, preset });
    if (decision.take === true && deadlineExpired()) decision = { take: false, why: 'relation-deadline' };
    if (!decision.take) {
      stats.passthrough += 1;
      stats.lastDecision = `passthrough:${decision.why}`;
      // 请求取消已在等待后提前返回，不改状态句；其余不接管原因（含停止接管、根未核实与关系预算耗尽）
      // 在确实交宿主时同步更新已登记的模型可见状态句，避免继续声称由独立审查处理。同步内存更新不受
      // 关系截止限制；身份写入仍只发生在下方接管分支并按截止检查。
      markChildUncovered();
      // 默认不接管也要留下可聚合证据（design §8.2）：逐次交给审计出口，由出口按
      // sid+reason 聚合成一行；auditEverySkip 只决定出口是否逐条写，不决定是否采集。
      // 缺少 sid 的跳过由出口按设计丢弃，避免无会话证据的行。
      audit({ phase: 'screen', sid: requestSessionId, action: 'skip', reason: decision.why });
      return next();
    }
    if (req?.signal?.aborted === true) {
      stats.settled += 1;
      stats.lastDecision = 'cancelled';
      return 'cancelled';
    }
    if (deadlineExpired()) {
      stats.passthrough += 1;
      stats.lastDecision = 'passthrough:relation-deadline';
      markChildUncovered();
      audit({ phase: 'screen', sid: requestSessionId, action: 'skip', reason: 'relation-deadline' });
      return next();
    }
    stats.taken += 1;
    if (sessionInfo.kind === 'subagent' && requestSessionId !== undefined
      && (preset?.via === 'listed-preset' || preset?.via === 'policy-only')
      && effectivePermissionsOf(req?.agent?.session)?.approval === 'ask') {
      statusSentenceOf(requestSessionId, 'covered');
    }
    // 请求时覆盖的身份写入只发生在确实接管之后（design §2.8 第 5 步）：不接管、取消或关系截止后
    // 都不得再写身份。
    if (!deadlineExpired()) {
      try {
        applyPresetIdentity(preset, req?.agent?.session);
      } catch (error) {
        audit({ phase: 'screen', sid: requestSessionId, action: 'skip', reason: `subagent-identity-apply-failed: ${String(error?.message ?? error)}` });
      }
    } else {
      audit({ phase: 'screen', sid: requestSessionId, action: 'skip', reason: 'subagent-identity-apply-skipped: relation-deadline' });
    }

    const approvalId = newId();
    const settlement = createSettlement({ approvalId, now });
    const startedAt = now();
    /** @type {Function} 在飞登记的释放函数；工作 promise 建立后回填。 */
    let release = () => {};
    const run = (async () => {
      try {
        return await decide(req, cfg, escalation, sessionInfo, settlement, approvalId, startedAt, preset, actionLookup);
      } finally {
        release();
      }
    })();
    release = lifecycle.enter(run);
    // `decide` 在坏清单下只完成 H1—H3 与上一份有效规则拦截，返回哨兵表示「交宿主」；宿主应答必须在
    // `onApprovalRequest` 里调用，`decide` 没有 `next` 通道。
    const outcome = await run;
    return outcome === HOST_PASSTHROUGH ? next() : outcome;
  }

  /**
   * 接管后的判定序列（design §2.2、§7.1）：绑定 → 升权目标上限 → H1—H3 → 未知动作处置
   * → 审查 → 人工备用 → 结算。入队前的规则直拒记 `stage:'screened'`；整体不抛异常，任何未预期异常结算为 `rejected`（failure）。
   */
  async function decide(req, cfg, escalation, sessionInfo, settlement, approvalId, startedAt, preset, actionLookup) {
    const signal = req?.signal;
    const lang = cfg.language?.agent === 'zh' ? 'zh' : 'en';
    const text = (key, params) => decisionText(lang, key, params);
    /** 结算来源（design §8.4 decisionSource 闭集）。 */
    const sourceOf = (kind) => (kind === 'hard' || kind === 'ceiling' || kind === 'unknown-subject' ? 'rule'
      : kind === 'model-allow' || kind === 'model-deny' ? 'model'
        : kind === 'human-allow' || kind === 'human-deny' ? 'human'
          : kind === 'timeout' ? 'timeout' : kind === 'failure' || kind === 'plugin-stopped' ? 'failure' : 'unknown');
    const finish = (kind, extra = {}) => {
      settlement.claim({ kind, ...extra });
      stats.settled += 1;
      stats.lastDecision = `${approvalId}:${kind}`;
      return settlement.outcome();
    };
    /** 通知 + 结算：拒绝类结论都要通知；`rule` 为 H1—H3、升权上限或无法辨认动作。 */
    const reject = (kind, binding, stage, reason, extra = {}) => {
      notifyDecision(cfg, binding, {
        kind,
        source: sourceOf(kind),
        stage,
        reason,
        rule: extra.rule,
        risk: extra.risk,
        missingScope: extra.missingScope,
        unverifiedFact: extra.unverifiedFact,
        humanExpired: extra.humanExpired,
        humanUnavailable: extra.humanUnavailable,
        permissionConflict: extra.permissionConflict,
      });
      return finish(kind, { reason, stage, ...(extra.rule !== undefined ? { rule: extra.rule } : {}), ...(extra.failureCode !== undefined ? { failureCode: extra.failureCode } : {}) });
    };
    try {
      if (signal?.aborted === true) return finish('cancelled', { reason: text('cancelled'), stage: 'intake' });

      // 与审查端口使用同一份申请配置快照：关闭共享盘读取时绑定不调用 ensure。
      const shareReads = cfg?.reviewer?.allowShareReads === true;
      const bound = await bindAction({ req, cache, cachedLookup: actionLookup, sessionQuery: service('sessionQuery'), workingDirectory: service('workingDirectory'), signal: combinedSignal(signal, lifecycle.signal), shareReads });
      if (signal?.aborted === true) return finish('cancelled', { reason: text('cancelled'), stage: 'screened' });
      const binding = { ...bound.binding, escalation, approvalId, startedAt, sessionInfo };
      binding.preset = preset?.name ?? preset?.source ?? 'unknown';
      binding.shareReads = shareReads;
      // 跨审批参考理由的权限快照（需求 3.1.5、design §12.1）：记录当时实际生效的预设、沙箱与审批策略；
      // 任一项读不到时不写，审查端口据此不引用往次分析。此快照不是授权依据，审查仍按当前实际权限核对。
      try {
        const livePreset = service('permissionPresets')?.current?.(req?.agent?.session);
        const effective = effectivePermissionsOf(req?.agent?.session);
        if (typeof livePreset === 'string' && livePreset.length > 0 && livePreset !== 'unknown'
          && typeof effective?.sandbox === 'string' && typeof effective?.approval === 'string') {
          binding.permissions = { preset: livePreset, sandbox: effective.sandbox, approval: effective.approval, shareReads };
        }
      } catch { /* 权限快照读不到就不引用旧分析；不改变审批结果。 */ }
      // 会话归属标识（design §8.4、§8.5）：只有委派子代理的行才写父会话与根会话 id（主会话与分叉是独立的根，
      // 不写这两个字段）；根会话经核实可确定时才写，根不能确认或读不到时都不写、不按 id 猜根。
      if (sessionInfo?.kind === 'subagent') {
        if (typeof binding.parentSessionId !== 'string' || binding.parentSessionId.length === 0) {
          const parentId = sessionInfo.parentSession ?? req?.agent?.session?.header?.parentSession;
          if (typeof parentId === 'string' && parentId.length > 0) binding.parentSessionId = parentId;
        }
        if (typeof binding.rootSessionId !== 'string' || binding.rootSessionId.length === 0) {
          // 与根预设使用同一次核实结果（design §8.4）：根不能确认时 `rootSessionId` 缺席，不另读一次猜根。
          if (typeof preset?.rootSessionId === 'string' && preset.rootSessionId.length > 0) binding.rootSessionId = preset.rootSessionId;
        }
      }
      // 接件依据（design §2.1）：在申请进入时认领 asked 位置；账本漏见时按已定位的动作位置保守降级，
      // 不读取最新尾部。审查端口据此固定本次材料上界。
      try {
        const intake = service('intake')?.resolve?.(req);
        if (intake !== undefined) binding.intake = intake;
        else {
          binding.intakeMissing = true;
          if (Number.isSafeInteger(binding.toolCallSeq)) binding.requestCutSeq = Math.max(-1, binding.toolCallSeq - 1);
        }
        if (binding.intake !== undefined) {
          const producer = service('questionQualification');
          if (producer !== null && producer !== undefined && typeof producer.recoverApproval === 'function') {
            const recovered = await producer.recoverApproval({ req, intake: binding.intake, signal: combinedSignal(signal, lifecycle.signal) });
            if (recovered !== undefined && recovered !== null) binding.intake = recovered;
          }
        }
      } catch {
        binding.intakeMissing = true;
      }
      const missing = [...(bound.missing ?? [])];
      binding.missing = missing;

      // 升权目标上限（design §2.2 第 6 步）：超过上限 → 直接拒绝；无法识别 → 记缺失项，按 unknownSubject 处置（不静默走默认）。
      const target = escalation.kind === 'escalation' ? escalationTargetOf(escalation.mode) : undefined;
      binding.target = target;
      binding.requestReason = typeof req?.reason === 'string' ? req.reason : '';
      binding.justification = escalation.kind === 'escalation' ? escalation.justification : '';
      binding.justificationEmpty = escalation.kind === 'escalation' ? escalation.justificationEmpty === true : true;
      if (target !== undefined && !targetWithinCeiling(target, cfg.allowEscalationTo)) {
        return reject('ceiling', binding, 'screened', text('ceiling', { target, ceiling: cfg.allowEscalationTo }));
      }
      if (target === undefined) {
        missing.push('escalation-target');
        binding.unknownTarget = { kind: escalation.kind, mode: escalation.mode, requestedText: escalation.requestedText };
        // 缺失说明按 `language.agent` 渲染：它既进审计，也经 `unknown-subject` 进通知理由（需求两语通知）。
        binding.missingDetail = escalation.kind === 'unparseable'
          ? text('unknown-target-unparseable', { text: String(escalation.requestedText ?? '') })
          : text('unknown-target-mode', { mode: String(escalation.mode) });
      }
      if (missing.length > 0) audit({ phase: 'screen', sid: sessionInfo.id, approvalId, action: 'binding-incomplete', reason: `${missing.join(',')} (${binding.missingDetail ?? bound.reason ?? ''})` });

      // H1—H3 先于一切处置（INV-3）：按可判文本检查——参数未解析时对原文字符串判定；命中即拒绝，人工不能推翻。
      const hard = matchHardDeny({ toolName: binding.toolName, arguments: binding.arguments, argumentsUnparsed: binding.argumentsUnparsed === true }, { language: lang });
      // 形态码、命令键与包装层数是通知选句的固定事实：判定时一并存进绑定，通知不再重复解析参数。
      binding.hardDeny = { hit: hard.hit, rule: hard.rule, commandField: hard.commandField, checked: hard.checked, statements: hard.statements, wrapped: hard.wrapped, notes: hard.notes, result: hard.result === undefined ? undefined : { form: hard.result.form, key: hard.result.key, wrapDepth: hard.result.wrapDepth } };
      if (hard.hit === true) return reject('hard', binding, 'screened', hard.reason, { rule: hard.rule });

      // 动作无法辨认（参数缺失/未解析/目标不可解析）：按 unknownSubject（design §2.2 第 7 步）。
      if (missing.length > 0 && cfg.unknownSubject !== 'review') {
        return reject('unknown-subject', binding, 'screened', text('unknown-subject', { detail: `${missing.join(',')}${binding.missingDetail ? `: ${binding.missingDetail}` : ''}`, policy: 'reject' }));
      }
      binding.unknownSubject = missing.length > 0 ? 'review' : undefined;

      if (signal?.aborted === true) return finish('cancelled', { reason: text('cancelled'), stage: 'screened' });
      // 生效配置整体无效（configHealth.takeover=blocked）时已完成 H1—H3：停止完整接管，其余申请交宿主流程处理。
      if (cfg.configHealth !== undefined && cfg.configHealth.takeover !== 'active') {
        // 本申请最终交宿主，不计入“接管”；taken/settled 仍可对账。
        stats.taken = Math.max(0, stats.taken - 1);
        stats.passthrough += 1;
        stats.lastDecision = `passthrough:config-${cfg.configHealth.takeover}`;
        audit({ phase: 'screen', sid: sessionInfo.id, approvalId, action: 'skip', reason: `config-health:${cfg.configHealth.takeover}` });
        return HOST_PASSTHROUGH;
      }

      // 审查（W5/W6 接入）：端口未接入时不产生允许。
      const reviewSignal = combinedSignal(signal, lifecycle.signal);
      let verdict;
      try {
        verdict = await review(binding, { cfg, signal: reviewSignal });
      } catch (error) {
        verdict = { kind: 'failure', reason: text('port-review-threw', { detail: String(error?.message ?? error) }) };
      }
      if (signal?.aborted === true) return finish('cancelled', { reason: text('cancelled'), stage: 'reviewing' });
      if (lifecycle.accepting() !== true) return reject('plugin-stopped', binding, 'reviewing', text('plugin-stopped'));
      if (!verdict || !['model-allow', 'model-deny', 'timeout', 'failure'].includes(verdict.kind)) {
        verdict = { kind: 'failure', reason: text('port-invalid-verdict', { kind: String(verdict?.kind) }) };
      }
      if (verdict.kind === 'model-allow') {
        // 实际放行前在同一同步段内核对许可状态/版本/绑定/取消/停止/结算，再登记可能执行的操作；不得先返回允许再记账。
        let permit;
        try {
          permit = permissionUsageLedger().commitAllow({
            approvalId,
            binding,
            // 审查期间的抢答以 model-allow 端口形态到达，但决定来源是人工：独立有效并同样发布占用。
            kind: verdict.humanAnswered === true ? 'human' : 'model',
            cancelled: signal?.aborted === true,
            stopped: lifecycle.accepting() !== true,
            settled: settlement.settled !== undefined,
            deadlineAt: verdict.humanAnswered === true ? undefined : binding.reviewDeadlineAt,
            now: now(),
          });
        } catch (error) {
          permit = { ok: false, code: 'internal-error', state: 'unknown', reason: String(error?.message ?? error) };
        }
        if (!permit.ok) {
          if (permit.code === 'cancelled') return finish('cancelled', { reason: text('cancelled'), stage: 'reviewing' });
          if (permit.code === 'plugin-stopped') return reject('plugin-stopped', binding, 'reviewing', text('plugin-stopped'));
          if (permit.code === 'deadline-expired') return reject('timeout', binding, 'reviewing', text('timeout'), { ...(verdict.risk === undefined ? {} : { risk: verdict.risk }) });
          if (permit.code === 'already-committed') {
            // 同一审批已经提交过唯一操作：不再登记第二次，也不重复通知；结算已有时由 finish 返回既有结论。
            return finish('model-allow', { reason: verdict.reason ?? '', risk: verdict.risk, stage: 'reviewing' });
          }
          // 提交段发现新增占用/版本变化时，若剩余时限足够，先把同一审批的冲突事实交回模型续查一次；
          // 只有续查仍给出允许并在同步提交段真正取得许可时才放行。续查不再递归，避免无界重试。
          if ((permit.code === 'permission-unavailable' || permit.code === 'version-conflict' || permit.code === 'permission-conflict')
            && typeof review === 'function'
            && Number.isFinite(binding.reviewDeadlineAt)
            && binding.reviewDeadlineAt - now() > CONFLICT_RESUME_MIN_MS) {
            const state = permit.conflictState === 'in-use' || permit.conflictState === 'exhausted' || permit.conflictState === 'unknown'
              ? permit.conflictState
              : (permit.state === 'in-use' || permit.state === 'exhausted' ? permit.state : 'unknown');
            let resumed;
            try {
              resumed = await review(binding, {
                cfg,
                signal: reviewSignal,
                resume: {
                  kind: 'permission-conflict',
                  state,
                  ...(Array.isArray(permit.limits) ? { limits: permit.limits } : {}),
                  approvalId,
                },
              });
            } catch (error) {
              resumed = { kind: 'failure', reason: text('port-review-threw', { detail: String(error?.message ?? error) }) };
            }
            if (signal?.aborted === true) return finish('cancelled', { reason: text('cancelled'), stage: 'reviewing' });
            if (lifecycle.accepting() !== true) return reject('plugin-stopped', binding, 'reviewing', text('plugin-stopped'));
            if (!resumed || !['model-allow', 'model-deny', 'timeout', 'failure'].includes(resumed.kind)) {
              resumed = { kind: 'failure', reason: text('port-invalid-verdict', { kind: String(resumed?.kind) }) };
            }
            // 续查是第二次真实模型调用：无论改判允许、拒绝还是仍冲突，调用次数与用量都累计两轮。
            for (const field of ['attempts', 'modelCalls', 'compressionCalls']) {
              const prior = verdict[field];
              const next = resumed[field];
              if (Number.isSafeInteger(prior) && prior >= 0 && Number.isSafeInteger(next) && next >= 0) {
                resumed[field] = prior + next;
              }
            }
            resumed.usage = sumUsage(verdict.usage, resumed.usage);
            if (resumed.kind === 'model-allow') {
              let second;
              try {
                second = permissionUsageLedger().commitAllow({
                  approvalId,
                  binding,
                  kind: 'model',
                  cancelled: signal?.aborted === true,
                  stopped: lifecycle.accepting() !== true,
                  settled: settlement.settled !== undefined,
                  deadlineAt: binding.reviewDeadlineAt,
                  now: now(),
                });
              } catch (error) {
                second = { ok: false, code: 'internal-error', state: 'unknown', reason: String(error?.message ?? error) };
              }
              if (second.ok) {
                notifyDecision(cfg, binding, { kind: 'model-allow', source: 'model', stage: 'reviewing', reason: text('model-allow', { detail: resumed.reason ?? '' }), risk: resumed.risk });
                return finish('model-allow', { reason: resumed.reason ?? '', risk: resumed.risk, stage: 'reviewing' });
              }
              if (second.code === 'cancelled') return finish('cancelled', { reason: text('cancelled'), stage: 'reviewing' });
              if (second.code === 'plugin-stopped') return reject('plugin-stopped', binding, 'reviewing', text('plugin-stopped'));
              if (second.code === 'deadline-expired') return reject('timeout', binding, 'reviewing', text('timeout'), { ...(resumed.risk === undefined ? {} : { risk: resumed.risk }) });
              if (second.code === 'already-committed') {
                return finish('model-allow', { reason: resumed.reason ?? '', risk: resumed.risk, stage: 'reviewing' });
              }
              permit = second;
              verdict = resumed;
            } else {
              verdict = resumed;
            }
          }
          if (verdict.kind === 'model-allow') {
            const state = permit.state === 'in-use' || permit.state === 'exhausted' ? permit.state : 'unknown';
            const reason = text(`permission-${state}`);
            // 不把旧的 model-allow 当有效允许；保留原模型结论字段供人工卡片与记录分别标注，
            // 由下面的统一出口按 fallback=ask 转人工（若可用），否则按故障拒绝。
            verdict = {
              ...verdict,
              kind: 'failure',
              reason,
              reasonText: reason,
              failureCode: 'permission-conflict',
              permissionConflict: {
                state,
                ...(permit.conflictState === undefined ? {} : { observed: permit.conflictState }),
                ...(Array.isArray(permit.limits) ? { limits: permit.limits } : {}),
              },
            };
          }
        } else {
          notifyDecision(cfg, binding, { kind: 'model-allow', source: 'model', stage: 'reviewing', reason: text('model-allow', { detail: verdict.reason ?? '' }), risk: verdict.risk });
          return finish('model-allow', { reason: verdict.reason ?? '', risk: verdict.risk, stage: 'reviewing' });
        }
      }
      // 模型给出的范围、事实与风险只是结论字段（design §5.2、§7.7）：原样带进通知与人工卡片，不改变结论类别。
      const scopeFields = {
        ...(verdict.missingScope === undefined ? {} : { missingScope: verdict.missingScope }),
        ...(verdict.unverifiedFact === undefined ? {} : { unverifiedFact: verdict.unverifiedFact }),
        ...(verdict.risk === undefined ? {} : { risk: verdict.risk }),
        ...(verdict.permissionConflict === undefined ? {} : { permissionConflict: verdict.permissionConflict }),
      };
      const innerReason = verdict.reasonText ?? text(verdict.kind, { detail: verdict.reason ?? '' });
      // 未取得允许（含模型拒绝）：fallback=ask 时主会话与分叉可转人工（design §5.2、§7.2）；委派子代理无人工备用。
      if (cfg.fallback === 'ask' && humanFallbackAllowed(sessionInfo)) {
        if (humanHandoff === undefined) {
          const reason = text('human-unavailable', { detail: `${innerReason}; ${text('port-human-handoff-not-wired')}` });
          return reject(verdict.kind, binding, 'waiting-human', reason, { ...scopeFields, humanUnavailable: true });
        }
        let human;
        try {
          human = await humanHandoff(binding, { cfg, signal: reviewSignal, review: verdict });
        } catch (error) {
          human = { kind: 'failure', reason: text('port-human-handoff-threw', { detail: String(error?.message ?? error) }) };
        }
        if (signal?.aborted === true) return finish('cancelled', { reason: text('cancelled'), stage: 'waiting-human' });
        if (lifecycle.accepting() !== true || (human?.kind === 'closed' && human.reason === 'plugin-stopped')) {
          return reject('plugin-stopped', binding, 'waiting-human', text('plugin-stopped'));
        }
        if (human === undefined || human === null) {
          return reject(verdict.kind, binding, 'waiting-human', text('human-unavailable', { detail: `${innerReason}; ${text('port-no-human-channel')}` }), { ...scopeFields, humanUnavailable: true });
        }
        if (human.kind === 'human-allow') {
          let permit;
          try {
            permit = permissionUsageLedger().commitAllow({
              approvalId,
              binding,
              kind: 'human',
              cancelled: signal?.aborted === true,
              stopped: lifecycle.accepting() !== true,
              settled: settlement.settled !== undefined,
              now: now(),
            });
          } catch (error) {
            permit = { ok: false, code: 'internal-error', state: 'unknown', reason: String(error?.message ?? error) };
          }
          if (!permit.ok) {
            if (permit.code === 'cancelled') return finish('cancelled', { reason: text('cancelled'), stage: 'waiting-human' });
            if (permit.code === 'plugin-stopped') return reject('plugin-stopped', binding, 'waiting-human', text('plugin-stopped'));
            if (permit.code === 'already-committed') return finish('human-allow', { reason: human.reason ?? '', stage: 'waiting-human' });
            // 人工允许本身独立有效，但无法登记或绑定不一致时不能假装已安全发布可能执行事实，按未自动取得允许结束。
            return reject('failure', binding, 'waiting-human', text('permission-unknown'), {
              ...(verdict.risk === undefined ? {} : { risk: verdict.risk }),
              permissionConflict: { state: 'unknown' },
            });
          }
          notifyDecision(cfg, binding, { kind: 'human-allow', source: 'human', stage: 'waiting-human', reason: text('human-allow', { detail: human.reason ?? '' }), risk: verdict.risk });
          return finish('human-allow', { reason: human.reason ?? '', stage: 'waiting-human' });
        }
        if (human.kind === 'human-deny') return reject('human-deny', binding, 'waiting-human', text('human-deny', { detail: human.reason ?? '' }), { risk: verdict.risk });
        // 人工到点只来自真正的人工作答超时；通道缺失、抛错、关闭或无效结果都属于不可用（设计 §7.5）。
        const humanTimedOut = human.kind === 'timeout' && human.failureCategory !== 'human-unavailable';
        return reject(verdict.kind, binding, 'waiting-human', text('human-unavailable', { detail: `${human.kind}: ${human.reason ?? ''}` }), { ...scopeFields, ...(humanTimedOut ? { humanExpired: true } : { humanUnavailable: true }) });
      }
      // 阶段取审查端口结论自带的 `stage`（排队中到期、装配前或装配中到点等；需求 §4.3 要求超时说明实际发生于
      // 装配、排队还是审查），结论不带 `stage` 时才按 gate 自身的审查之后记 `reviewing`，阶段仍在闭集内。
      const stage = typeof verdict.stage === 'string' && verdict.stage.length > 0 ? verdict.stage : 'reviewing';
      return reject(verdict.kind, binding, stage, text(verdict.kind, { detail: verdict.reason ?? '' }), { ...scopeFields, ...(verdict.failureCode === undefined ? {} : { failureCode: verdict.failureCode }) });
    } catch (error) {
      // 任何未预期异常：结算为拒绝并记录，不向宿主抛出（design §2.10）。前缀按请求语言取词，宿主错误原样带入。
      const reason = text('port-internal-error', { detail: String(error?.message ?? error) });
      log.warn(`${approvalId} ${reason}`);
      audit({ phase: 'error', sid: sessionInfo.id, approvalId, reason });
      if (settlement.claim({ kind: 'failure', reason, stage: 'error' })) stats.settled += 1;
      stats.lastDecision = `${approvalId}:error`;
      return settlement.outcome();
    }
  }

  /**
   * 设置变更时刷新所有子会话；单个子会话切换预设或装配时只刷新自身。
   * 现读根预设和子会话身份，按接管设置与跟随停止原因更新说明，不写身份或唤醒会话。
   * @param {string} [onlySessionId]
   * @returns {{updated: number, sessions: Array<{sessionId: string, from: string, to: string}>}}
   */
  function refreshStatusSentences(onlySessionId) {
    const updated = [];
    try {
      const read = config.read();
      if (read.ok !== true) return { updated: 0, sessions: [] };
      const cfg = read.cfg;
      const stopped = (cfg.mode ?? 'rules') === 'off' || (cfg.trigger?.subagents ?? 'review') !== 'review';
      const presetsList = read.cfg.trigger?.presets ?? [];
      const usableRootPreset = (rootPreset) => typeof rootPreset === 'string'
        && rootPreset !== OFFICIAL_AUTO_PRESET
        && rootPreset !== 'custom'
        && presetsList.includes(rootPreset);
      const entries = onlySessionId === undefined ? promptStates.entries() : [[onlySessionId, promptStates.get(onlySessionId)]];
      for (const [sessionId, state] of entries) {
        if (!state) continue;
        const from = typeof state.status === 'string' ? state.status : 'uncovered';
        const session = liveSessionOf(sessionId);
        if (effectivePermissionsOf(session)?.approval === 'never') {
          if (from !== 'never') {
            statusSentenceOf(sessionId, 'never');
            updated.push({ sessionId, from, to: 'never' });
          }
          continue;
        }
        // 根只从本次核实创建链与存活根读取；旧 registeredRootOf 映射不作为证明。
        const root = session === undefined ? undefined : promptRootOf(session);
        const rootId = root?.rootSessionId;
        const rootPreset = rootId === undefined ? undefined : livePresetOf(liveSessionOf(rootId));
        const identity = registeredIdentityOf(sessionId);
        const current = livePresetOf(session);
        const approvalNow = effectivePermissionsOf(session)?.approval;
        const rootUsable = usableRootPreset(rootPreset);
        const listedOther = approvalNow === 'ask' && listedResolvablePreset(cfg, current);
        const proof = identity === undefined ? policyOnlyProofOf(session) : undefined;
        let to;
        if (stopped || officialAutoOf(session) || root === undefined || activeFollowStop(sessionId, cfg, rootPreset) !== undefined) {
          to = 'uncovered';
        } else if (identity !== undefined && rootUsable && approvalNow === 'ask'
          && (current === identity || (current === 'custom' && identityEquivalenceOf(session, identity)?.ok === true) || listedOther)) {
          to = 'covered';
        } else if (identity === undefined && rootUsable && approvalNow === 'ask' && proof !== undefined
          && (current === 'custom' || listedResolvablePreset(cfg, current))) {
          to = 'covered';
        } else {
          to = from === 'ask-written' ? 'ask-written' : 'uncovered';
        }
        if (to !== from || statusSentences.get(sessionId) !== to) statusSentenceOf(sessionId, to);
        if (to !== from) updated.push({ sessionId, from, to });
      }
    } catch {
      // 刷新失败只影响说明，不阻断设置保存与审批；下一次装配/请求仍按现状判定。
    }
    return { updated: updated.length, sessions: updated };
  }

  /**
   * 供会话控件共用的离线/重载根核实（design §2.8、§6.1）：只沿已核实创建链读头，根当前预设仍只读
   * 存活根的当前值；读取不到不猜旧登记值。
   * @param {object | undefined} session
   * @returns {Promise<object | undefined>}
   */
  const resolveRootFor = async (session, options = {}) => {
    const header = session?.header;
    if (header === null || header === undefined || typeof header !== 'object') return undefined;
    const ctx = relationContextOf(options);
    if (relationStopped(ctx)) return { reason: 'root-preset-unknown' };
    try {
      const root = await resolveRootSession({ header, headerOf: headerOfFor(ctx), presetOf: presetOfRoot, knownHeaderOf });
      if (relationStopped(ctx)) return { reason: 'root-preset-unknown' };
      return root;
    } catch (error) {
      return { reason: `root-read-failed: ${String(error?.message ?? error)}` };
    }
  };

  return {
    onPreExecute,
    onToolResult,
    onAgentDisposed,
    onAgentCreated,
    onSubagentStart,
    onSubagentEnd,
    prepareAssemblyRelations,
    prepareChildPolicy,
    resolveRootFor,
    coverAtAssembly,
    onSessionEventForPresets,
    enumerateSubagents,
    onApprovalRequest,
    questionScopeOf,
    refreshStatusSentences,
    cache,
    stats,
    /** 诊断与测试：子会话 → 已登记身份；子会话 → 覆盖时的根会话 id；子会话 → 状态句。 */
    registeredRootPreset,
    registeredRootOf,
    registeredRootPresetOf,
    statusSentences,
    /** 状态句读取（design §2.4）：`covered` | `uncovered` | `ask-written`；未覆盖的会话为 `undefined`。 */
    statusOf: (sessionId) => statusSentences.get(sessionId),
    /** 模型可见状态（design §2.8 第 2 条）：只含本插件登记过的子会话，装配替换与状态句共用这一来源。 */
    promptStateOf: (sessionId) => promptStates.get(sessionId),
    /** 每次求值的模型可见说明事实（design §2.8、§5.1）：装配、提供者与同一步 refresh 共用。 */
    promptFactsOf,
    /** 父侧说明逐项（测试与兼容回退）：按当前已核实关系生成。 */
    guidanceItemsOf: (sessionId) => guidanceItemsFor(sessionId, config.read()?.cfg ?? { trigger: { presets: [] } }),
    /** 生命周期状态（测试替身可用来让说明按停止态不注入）。 */
    lifecycleAccepting: () => lifecycle?.accepting?.() !== false,
    /** 已登记状态句的会话 id（停用时逐个切到后一句再注销）。 */
    promptStateIds: () => [...promptStates.keys()],
  };
}

export default createGate;
