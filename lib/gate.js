/**
 * 审批入口（design §2.2、§2.7、§7.1）：`approval/request` 的唯一决定入口。
 *
 * `createGate` 组装新审批核心的监听器，由 `lib/index.js` 在 lifecycle effect 内登记：
 * - `tools/pre-execute`（`{prepend:true}`）：只把本次调用的完整标识写入旁路缓存，随即 `next()`；
 * - `tools/result` / `agent/disposed`：清理缓存；
 * - `agent/created`：委派子代理的审批策略覆盖（design §2.8），失败不影响会话创建；迁移待确认或 `mode=off` 时不覆盖；
 * - `approval/request`（`{prepend:true}`）：接管判定 → 动作绑定 → 目标上限 → H1—H3 → denyPatterns →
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
import { compileDenyPatterns, scanDenyPatterns } from './core/deny-patterns.js';
import { decisionText } from './core/decision-texts.js';
import { bindAction } from './core/binding.js';
import { identifyEscalation, escalationTargetOf } from './core/escalation.js';
import { classifySession, humanFallbackAllowed, resolveRootSession } from './core/session-kind.js';
import { decideTakeover } from './core/takeover.js';
import { createSettlement } from './core/settlement.js';
import { createActionCache } from './core/action-cache.js';
import { targetWithinCeiling } from './core/constants.js';
import { checkPattern } from './config.js';

let idCounter = 0;
const nextId = () => `afm-${Date.now().toString(36)}-${(idCounter += 1).toString(36)}`;
/** `decide` 交回 onApprovalRequest 的哨兵：坏清单下已做完规则拦截，剩余申请原样交宿主。 */
const HOST_PASSTHROUGH = 'approve-for-me:host-passthrough';

/** 防抛调用：端口或服务替身抛错时只返回 `undefined`。 */
function safeCall(fn, ...args) {
  try {
    return fn(...args);
  } catch {
    return undefined;
  }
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
 * @param {(agent: object, info: {rootPreset: string}) => unknown} [deps.registerIdentity] - H4 身份登记端口（DR-04）；
 *   只能用不改变委派沙箱与审批策略的机制；未提供即按降级处理。
 * @param {{audit?: Function, notify?: Function}} [deps.outlets] - 审计与通知出口（W7）；抛错只记录。
 *   `notify(payload, binding)` 的 `payload` 是 `{kind, source, rule, stage, reason, risk, language, binding}`。
 * @param {() => {ok: boolean, why?: string}} [deps.takeoverGate] - 接管前置门（迁移待确认，design §9.5.1）：
 *   返回 `ok:false` 的请求不接管、原样 `next()`，原因写入统计与审计；同样约束 `agent/created` 的委派覆盖。
 * @param {Function} [deps.workerFactory] - denyPatterns 隔离工作者工厂（测试注入）。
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
  /** 子会话完成覆盖时记录的根会话与根预设；用于根预设变化时只跟随仍保持登记身份的会话。 */
  const registeredRootOf = new Map();
  // 重载恢复：状态文件的 H4 身份只用于显示与覆盖判定，不作为授权或沙箱凭证。
  try {
    const persisted = deps.loadIdentities?.() ?? {};
    for (const [sessionId, record] of Object.entries(persisted)) {
      if (typeof sessionId !== 'string' || sessionId.length === 0 || record === null || typeof record !== 'object') continue;
      if (typeof record.identity === 'string' && record.identity.length > 0) registeredRootPreset.set(sessionId, record.identity);
      if (typeof record.rootPreset === 'string' && record.rootPreset.length > 0) registeredRootOf.set(sessionId, record.rootPreset);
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
   * `{kind, source, rule, stage, reason, risk, language, binding}`。四种终态都经此通知，`reason` 是
   * `language.agent` 的结论文案；通知端口未注入时只记录不发送。
   */
  const notifyDecision = (cfg, binding, { kind, source, rule, stage, reason, risk }) => {
    const payload = { kind, source, rule, stage, reason, risk, language: cfg?.language?.agent ?? 'en', binding };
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

  /**
   * 取父/根会话头：优先活会话对象自带的 `session.header`，其次宿主的轻量 header 读取接口。
   * 不再用 `observeSession` 取 header——该接口会把整份事件数组交付给调用方，长会话上会
   * 线性读取；`requestHeader()` 也不适用：rc.1—rc.5 返回的是 `EpochHeader`（config/tools），
   * 不含 `id/parentSession` 等 `SessionHeader` 字段。无轻量接口时返回 undefined 并记录降级原因。
   * @param {string} sessionId
   * @returns {Promise<object | undefined>}
   */
  const headerOf = async (sessionId) => {
    const live = liveSessionOf(sessionId);
    if (live?.header !== null && live?.header !== undefined && typeof live.header === 'object') return live.header;
    const sessionQuery = service('sessionQuery');
    if (sessionQuery !== null && sessionQuery !== undefined) {
      if (typeof sessionQuery.readTitleSnapshot === 'function') {
        try {
          const snapshot = await sessionQuery.readTitleSnapshot(sessionId);
          if (snapshot?.session !== null && snapshot?.session !== undefined && typeof snapshot.session === 'object') return snapshot.session;
        } catch {
          // 轻量读取失败时继续尝试列表接口。
        }
      }
      if (typeof sessionQuery.listSessions === 'function') {
        try {
          const records = await sessionQuery.listSessions();
          const found = Array.isArray(records) ? records.find((record) => record?.header?.id === sessionId) : undefined;
          if (found?.header !== null && found?.header !== undefined && typeof found.header === 'object') return found.header;
        } catch {
          // 列表接口不可用时只记录降级，不退回整份事件观察。
        }
      }
    }
    log.warn(`会话 ${sessionId} 的轻量 header 接口不可用，无法解析父/根会话；不使用 observeSession 全量读取`);
    return undefined;
  };

  /** 根会话预设：仍存活会话现读优先，其次覆盖时登记的映射。 */
  const presetOfRoot = ({ id }) => {
    const live = livePresetOf(liveSessionOf(id));
    if (live !== undefined) return live;
    return registeredRootPreset.get(id);
  };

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
   * 主会话与分叉取本会话预设。委派子代理一律先判根会话**当前**预设：仍存活根的现读 → 覆盖时登记的根预设 →
   * 都没有则根不可判定；根不可判定、为 `custom`、无法解析或不在名单（含空名单）时不覆盖，登记身份只用于
   * 显示与跟随。根命中后才看子会话自身身份：`custom` 需要有与沙箱等值、审批方向不变的登记身份；
   * 可解析的名单外身份视为用户单独更改；名单内身份与仍保持登记身份的会话按根覆盖并跟随根名变化。
   * @param {object} sessionInfo
   * @param {object} header
   * @returns {Promise<{name?: string, source: 'own' | 'root' | 'subagent-identity', via?: string, reason?: string,
   *   registeredMatch?: boolean, rootPreset?: string, rootSessionId?: string, hostPolicy?: {sandbox?: string, approval?: string},
   *   follow?: {rootPreset: string, candidate?: string}, registerIdentity?: string}>}
   *   `follow` 表示根预设变化、接管后按候选预设重写登记；`registerIdentity` 表示接管后重试登记该身份。
   */
  const resolvePreset = async (sessionInfo, header) => {
    if (sessionInfo.kind === 'subagent') {
      const read = config.read();
      const presetsList = read.ok ? read.cfg.trigger?.presets ?? [] : [];
      const listed = (name) => name !== 'custom' && presetsList.includes(name);
      const session = liveSessionOf(header?.id);
      const current = livePresetOf(session);
      const registered = registeredIdentityOf(header?.id);
      // 第 1 步：先判根当前预设。读取失败只影响根判定，不抛给审批；根不可判定时不覆盖。
      let root;
      try {
        root = await resolveRootSession({ header, headerOf, presetOf: presetOfRoot });
      } catch (error) {
        root = { reason: `root-read-failed: ${String(error?.message ?? error)}` };
      }
      const rootPreset = (() => {
        if (root.rootPreset !== undefined) return root.rootPreset;
        // 根头/根会话不可读时的第二来源：覆盖时登记在状态文件的根预设（design §2.8 第 5 步）。
        const recorded = registeredRootOf.get(header?.id);
        return typeof recorded === 'string' && recorded.length > 0 ? recorded : undefined;
      })();
      if (rootPreset === undefined) {
        // 无活根预设且无登记根预设：不接管、不跟随、不重写身份；登记保留，供根恢复后重新判定。
        return { source: 'root', reason: root.reason ?? 'root-preset-unknown' };
      }
      if (rootPreset === 'custom' || !listed(rootPreset)) {
        // 根已切出名单：按根退出。不写子会话身份或沙箱；已写入的审批策略不回翻，原因里报告宿主当前实际策略。
        return { source: 'root', reason: `root-preset-not-listed:${rootPreset}`, rootPreset, hostPolicy: hostPolicyOf(session) };
      }
      const rootSessionId = root.rootPreset !== undefined ? root.rootSessionId : undefined;
      // 第 2 步：根命中后再看子会话自身身份。
      if (current === 'custom') {
        if (registered === undefined) return { source: 'subagent-identity', reason: 'custom-without-registered-identity', rootPreset };
        const equivalent = identityEquivalenceOf(session, registered);
        if (equivalent.ok !== true) {
          return { source: 'subagent-identity', reason: `registered-identity-not-equivalent:${registered}:${equivalent.reason}`, rootPreset };
        }
        // 等值登记身份：覆盖并重试登记该身份（只登记身份，不改变沙箱与审批方向）。
        return { name: registered, source: 'subagent-identity', via: 'registered-identity', registeredMatch: true, rootPreset, rootSessionId, registerIdentity: registered };
      }
      if (current !== undefined && !listed(current) && current !== registered) {
        // 可解析的名单外身份且不等于登记身份：用户单独更改，不覆盖、不改回根预设。
        return { source: 'subagent-identity', reason: `identity-not-listed:${current}`, rootPreset };
      }
      const priorRoot = registeredRootOf.get(header?.id);
      const holdsRegistered = current === undefined || current === registered;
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
      if (current !== undefined && listed(current)) return { name: current, source: 'subagent-identity', rootPreset, rootSessionId };
      if (current !== undefined && current === registered) {
        return { name: current, source: 'subagent-identity', via: 'registered-identity', registeredMatch: true, rootPreset, rootSessionId };
      }
      // 自身身份不可读（不是明确的 custom）：按根预设覆盖，身份显示按第 2 步的候选重试登记。
      const candidate = candidatePresetFor(rootPreset, safeCall(() => effectivePermissionsOf(session)));
      return {
        name: candidate ?? rootPreset,
        source: 'root',
        rootPreset,
        rootSessionId,
        ...(candidate !== undefined && candidate !== rootPreset ? { registeredMatch: true } : {}),
        ...(candidate === undefined ? {} : { registerIdentity: candidate }),
      };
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
    if (typeof rootPreset === 'string' && rootPreset.length > 0) registeredRootOf.set(sessionId, rootPreset);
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
   * 否则读宿主投影的权限单元状态 `stateOf(session,'permissions')`（`{preset, sandbox, approval}`，rc.1—rc.5 实际形状；
   * `snapshot().values.permissions` 只是客户端视图，不含完整旋钮），沙箱/审批为 `null` 时按宿主回落取
   * `shell.sandboxMode` 与 `approval.config.policy ?? 'ask'`。
   * @param {object} session
   * @returns {{sandbox?: string, approval?: string} | undefined}
   */
  const effectivePermissionsOf = (session) => {
    const presets = service('permissionPresets');
    const current = livePresetOf(session);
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
      knobs = typeof projections?.stateOf === 'function' ? projections.stateOf(session, 'permissions') : undefined;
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
    const names = Array.isArray(catalog) ? catalog : Object.values(catalog ?? {}).flatMap((group) => (Array.isArray(group) ? group.map((option) => option?.name ?? option) : []));
    return names.find((name) => typeof name === 'string' && name !== 'auto' && isAskWithSandbox(name));
  };

  /**
   * `tools/pre-execute`：写入旁路缓存后放行。永不返回 ask/deny/cancel，永不抛错。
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
        const workingDirectory = service('workingDirectory');
        let cwdHint;
        try {
          cwdHint = typeof workingDirectory?.get === 'function' ? workingDirectory.get(session) : undefined;
        } catch {
          cwdHint = undefined;
        }
        cache.put(sessionId, callId, {
          name: exec.name,
          arguments: exec.arguments,
          schema: exec.schema,
          rootCallId: exec.rootCallId,
          parentCallId: typeof exec.parentCallId === 'string' ? exec.parentCallId : undefined,
          parentToken: exec.parent,
          header: session.header,
          cwdHint: typeof cwdHint === 'string' && cwdHint.length > 0 ? { cwd: cwdHint, source: 'working-directory.get' } : undefined,
          // 账本漏见时的降级位置（design §2.1）：pre-execute 时 tool/call 已提交，
          // 当前 seq-1 即该动作的已提交序号；缓存命中也能保留这个保守前缀。
          toolCallSeq: typeof session.seq === 'number' && Number.isFinite(session.seq) && session.seq > 0 ? Math.floor(session.seq) - 1 : undefined,
          at: now(),
        });
      }
    } catch {
      // 缓存写入失败只影响能否走缓存；请求期按日志回退。
    }
    return next();
  }

  /** `tools/result`：清理对应缓存条目。 */
  function onToolResult(exec) {
    try {
      const sessionId = exec?.agent?.session?.id;
      if (typeof sessionId === 'string' && typeof exec?.callId === 'string') cache.delete(sessionId, exec.callId);
    } catch {
      // 清理失败不影响审批。
    }
  }

  /** `agent/disposed`：清掉该会话的全部缓存与登记。 */
  function onAgentDisposed(payload) {
    try {
      const sessionId = payload?.agent?.session?.id;
      if (typeof sessionId === 'string') {
        cache.clearSession(sessionId);
        registeredRootPreset.delete(sessionId);
        registeredRootOf.delete(sessionId);
      }
    } catch {
      // 清理失败不影响审批。
    }
  }

  /**
   * `agent/created`：委派子代理的初始覆盖（design §2.8 第 1—4 步、第 6 步）。
   * 监听器不得等待长任务、不得抛错；任何失败只记录，不得使会话创建失败。
   * 用预设写而不是三钮强写：候选须经 `permissionPresets.set` 写入（只写与当前值不同的旋钮，不改沙箱）；
   * 宿主没有 `set` 时才退化为 `approval.setPolicy(agent,'ask')` 仅改审批策略，并记录该降级不写预设身份。
   * 主会话/分叉只登记身份（写插件自身状态文件，不受接管门与关闭模式限制）；委派覆盖先过 `deps.takeoverGate`
   * （迁移待确认时不覆盖，design §9.5.1），门抛错按不覆盖处理；再查 `mode=off`（design §2.2 第 1 步：`off` 不接管）：
   * 关闭期间两个写入口（`permissionPresets.set` 与退化路径 `approval.setPolicy`）都不调用，也不登记子会话身份，
   * 新建子代理按宿主原有策略运行；重新启用后只对此后新建的子代理生效，关闭前的写入不回翻。
   * @param {{agent: object}} payload
   * @returns {Promise<void>}
   */
  async function onAgentCreated(payload) {
    try {
      const read = config.read();
      if (!read.ok) return;
      const cfg = read.cfg;
      const agent = payload?.agent;
      const session = agent?.session;
      const header = session?.header;
      const info = classifySession(header);
      if (typeof session?.id !== 'string') return;
      if (info.kind === 'main' || info.kind === 'fork') {
        // 登记身份：主会话/分叉登记本会话预设，供日后子会话沿链回退。
        const identity = livePresetOf(session) ?? 'unknown';
        registeredRootPreset.set(session.id, identity);
        registeredRootOf.set(session.id, identity);
        rememberRoot({ sessionId: session.id, identity, rootSessionId: session.id, rootPreset: identity });
        return;
      }
      if (info.kind !== 'subagent' || (cfg.trigger?.subagents ?? 'review') !== 'review') return;

      // 迁移待确认等“不接管”期间不做委派覆盖（design §2.8 第 1 步、§9.5.1）：接管前置门每次现读，
      // 非 ok 或抛错都按不覆盖处理并记录；新建子代理保持宿主默认审批策略，接受后只对此后新建的子代理生效。
      if (typeof deps.takeoverGate === 'function') {
        const gateResult = safeCall(deps.takeoverGate) ?? { ok: false, why: 'takeover-gate-error' };
        if (gateResult?.ok !== true) {
          audit({ phase: 'screen', sid: session.id, action: 'skip', reason: `subagent-coverage-skip: takeover-gate ${String(gateResult?.why ?? 'unknown')}` });
          return;
        }
      }

      // 关闭模式（design §2.2 第 1 步：`mode=off` 不接管）：请求期按 `mode-off` 原样下传，新建子代理同样不覆盖。否则子会话会从
      // `never` 被翻成 `ask`，随后的审批却因关闭而下传，进入没有插件应答的等待。两个写入口都不调用、不登记子会话身份，
      // 子任务按宿主原有策略运行；重新启用后只对此后新建的子代理生效，关闭前的写入不回翻。
      if ((cfg.mode ?? 'rules') === 'off') {
        audit({ phase: 'screen', sid: session.id, action: 'skip', reason: 'subagent-coverage-skip: mode-off' });
        return;
      }

      // 第 1 步：初始覆盖要求根预设可判定且在 trigger.presets 内；`custom` 不是切换目标。
      const root = await resolveRootSession({ header, headerOf, presetOf: presetOfRoot });
      if (root.rootPreset === undefined || root.rootPreset === 'custom' || !(cfg.trigger?.presets ?? []).includes(root.rootPreset)) {
        audit({ phase: 'screen', sid: session.id, action: 'skip', reason: `subagent-coverage-skip: root-preset ${root.rootPreset ?? root.reason ?? 'unknown'}` });
        return;
      }
      stats.coverageAttempts += 1;
      // 第 2 步：候选取有效权限等值且审批为 ask 的预设，不改沙箱。
      const effective = effectivePermissionsOf(session);
      const candidate = candidatePresetFor(root.rootPreset, effective);
      if (candidate === undefined) {
        stats.coverageFailures += 1;
        audit({ phase: 'screen', sid: session.id, action: 'skip', reason: `subagent-coverage-unavailable: no ask preset for sandbox ${String(effective?.sandbox)}` });
        return;
      }
      // 第 3 步：用预设写；没有 set 才退化为只改审批策略。
      const presets = service('permissionPresets');
      if (presets !== null && presets !== undefined && typeof presets.set === 'function') {
        presets.set(session, candidate);
      } else {
        const approval = service('approval');
        if (approval === null || approval === undefined || typeof approval.setPolicy !== 'function') {
          stats.coverageFailures += 1;
          audit({ phase: 'screen', sid: session.id, action: 'skip', reason: 'subagent-coverage-unavailable: permissionPresets.set and approval.setPolicy missing' });
          return;
        }
        approval.setPolicy(agent, 'ask');
        audit({ phase: 'screen', sid: session.id, action: 'degraded', reason: 'subagent-coverage-degraded: approval.setPolicy only; no preset identity written' });
      }
      registeredRootPreset.set(session.id, candidate);
      registeredRootOf.set(session.id, root.rootPreset);
      // H4 身份登记同时写入状态文件，重载后仍可按上次身份恢复显示与覆盖判定。
      rememberIdentity({
        sessionId: session.id,
        identity: candidate,
        rootSessionId: root.rootSessionId,
        rootPreset: root.rootPreset,
      });
      if (candidate !== root.rootPreset) audit({ phase: 'screen', sid: session.id, action: 'cover', reason: `subagent-coverage: displayed identity ${candidate} differs from root preset ${root.rootPreset}` });
    } catch (error) {
      stats.coverageFailures += 1;
      audit({ phase: 'screen', sid: payload?.agent?.session?.id, action: 'skip', reason: `subagent-coverage-failed: ${String(error?.message ?? error)}` });
    }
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
    const read = config.read();
    if (!read.ok) {
      // 没有可服务的有效配置：不接管，交宿主流程。
      stats.passthrough += 1;
      stats.lastDecision = 'passthrough:config-unavailable';
      return next();
    }
    const cfg = read.cfg;
    // 接管前置门（迁移待确认等）：不接管时原样下传，原因可见（design §9.5.1「不接管审批」）。
    if (typeof deps.takeoverGate === 'function') {
      let gate;
      try {
        gate = deps.takeoverGate();
      } catch (error) {
        gate = { ok: false, why: `takeover-gate-error: ${String(error?.message ?? error)}` };
      }
      if (gate === undefined || gate === null || gate.ok !== true) {
        stats.passthrough += 1;
        stats.lastDecision = `passthrough:${gate?.why ?? 'takeover-gate'}`;
        audit({ phase: 'screen', sid: requestSessionId, action: 'skip', reason: String(gate?.why ?? 'takeover-gate') });
        return next();
      }
    }
    const escalation = identifyEscalation(req);
    const sessionInfo = classifySession(req?.agent?.session?.header);
    // 接管判定前的读取按防抛处理；任何读取失败按预设未知处理。
    let preset;
    try {
      preset = await resolvePreset(sessionInfo, req?.agent?.session?.header);
    } catch (error) {
      preset = { source: 'own', reason: `preset-read-failed: ${String(error?.message ?? error)}` };
    }
    const decision = decideTakeover({ accepting: lifecycle.accepting(), cfg, escalation, sessionInfo, preset, toolName: req?.toolName });
    if (!decision.take) {
      stats.passthrough += 1;
      stats.lastDecision = `passthrough:${decision.why}`;
      // 默认不接管也要留下可聚合证据（design §8.2）：逐次交给审计出口，由出口按
      // sid+reason 聚合成一行；auditEverySkip 只决定出口是否逐条写，不决定是否采集。
      // 缺少 sid 的跳过由出口按设计丢弃，避免无会话证据的行。
      audit({ phase: 'screen', sid: requestSessionId, action: 'skip', reason: decision.why });
      return next();
    }
    stats.taken += 1;
    // 请求时覆盖的身份写入只发生在确实接管之后（design §2.8 第 5 步）：不接管时不留任何身份副作用。
    try {
      applyPresetIdentity(preset, req?.agent?.session);
    } catch (error) {
      audit({ phase: 'screen', sid: requestSessionId, action: 'skip', reason: `subagent-identity-apply-failed: ${String(error?.message ?? error)}` });
    }

    const approvalId = newId();
    const settlement = createSettlement({ approvalId, now });
    const startedAt = now();
    /** @type {Function} 在飞登记的释放函数；工作 promise 建立后回填。 */
    let release = () => {};
    const run = (async () => {
      try {
        return await decide(req, cfg, escalation, sessionInfo, settlement, approvalId, startedAt, preset);
      } finally {
        release();
      }
    })();
    release = lifecycle.enter(run);
    // `decide` 在坏清单下只完成 H1—H3 与上一份有效规则拦截，返回哨兵表示「交宿主」；宿主应答必须在
    // `onApprovalRequest` 里调用，`decide` 没有 `next` 通道（ISS-618）。
    const outcome = await run;
    return outcome === HOST_PASSTHROUGH ? next() : outcome;
  }

  /**
   * 接管后的判定序列（design §2.2、§7.1）：绑定 → 升权目标上限 → H1—H3 → 未知动作处置 → denyPatterns（隔离 worker）
   * → 审查 → 人工备用 → 结算。入队前的规则直拒记 `stage:'screened'`；整体不抛异常，任何未预期异常结算为 `rejected`（failure）。
   */
  async function decide(req, cfg, escalation, sessionInfo, settlement, approvalId, startedAt, preset) {
    const signal = req?.signal;
    const lang = cfg.language?.agent === 'zh' ? 'zh' : 'en';
    const text = (key, params) => decisionText(lang, key, params);
    /** 结算来源（design §8.4 decisionSource 闭集）。 */
    const sourceOf = (kind) => (kind === 'hard' || kind === 'deny-pattern' || kind === 'ceiling' || kind === 'unknown-subject' ? 'rule'
      : kind === 'model-allow' || kind === 'model-deny' ? 'model'
        : kind === 'human-allow' || kind === 'human-deny' ? 'human'
          : kind === 'timeout' ? 'timeout' : kind === 'failure' || kind === 'plugin-stopped' ? 'failure' : 'unknown');
    const finish = (kind, extra = {}) => {
      settlement.claim({ kind, ...extra });
      stats.settled += 1;
      stats.lastDecision = `${approvalId}:${kind}`;
      return settlement.outcome();
    };
    /** 通知 + 结算：拒绝类结论都要通知；`rule` 为 H1—H3 层次或 denyPatterns 命中项。 */
    const reject = (kind, binding, stage, reason, extra = {}) => {
      notifyDecision(cfg, binding, { kind, source: sourceOf(kind), stage, reason, rule: extra.rule, risk: extra.risk });
      return finish(kind, { reason, stage, ...(extra.rule !== undefined ? { rule: extra.rule } : {}) });
    };
    try {
      if (signal?.aborted === true) return finish('cancelled', { reason: text('cancelled'), stage: 'intake' });

      const bound = await bindAction({ req, cache, sessionQuery: service('sessionQuery'), workingDirectory: service('workingDirectory'), signal: combinedSignal(signal, lifecycle.signal) });
      if (signal?.aborted === true) return finish('cancelled', { reason: text('cancelled'), stage: 'screened' });
      const binding = { ...bound.binding, escalation, approvalId, startedAt, sessionInfo };
      binding.preset = preset?.name ?? preset?.source ?? 'unknown';
      // 接件依据（design §2.1）：在申请进入时认领 asked 位置；账本漏见时按已定位的动作位置保守降级，
      // 不读取最新尾部。审查端口据此固定本次材料上界。
      try {
        const intake = service('intake')?.resolve?.(req);
        if (intake !== undefined) binding.intake = intake;
        else {
          binding.intakeMissing = true;
          if (Number.isSafeInteger(binding.toolCallSeq)) binding.requestCutSeq = Math.max(-1, binding.toolCallSeq - 1);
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
      binding.hardDeny = { hit: hard.hit, rule: hard.rule, commandField: hard.commandField, checked: hard.checked, statements: hard.statements, wrapped: hard.wrapped, notes: hard.notes };
      if (hard.hit === true) return reject('hard', binding, 'screened', hard.reason, { rule: hard.rule });

      // 动作无法辨认（参数缺失/未解析/目标不可解析）：按 unknownSubject（design §2.2 第 7 步）。
      if (missing.length > 0 && cfg.unknownSubject !== 'review') {
        return reject('unknown-subject', binding, 'screened', text('unknown-subject', { detail: `${missing.join(',')}${binding.missingDetail ? `: ${binding.missingDetail}` : ''}`, policy: 'reject' }));
      }
      binding.unknownSubject = missing.length > 0 ? 'review' : undefined;

      // denyPatterns（design §5.4）：清单无效 → 有上一份有效快照时沿用快照继续拦截（rule-only），
      // 没有快照时只执行 H1—H3；两种模式之后都不进入模型/人工，而把申请交宿主（ISS-618）。
      const denyRules = Array.isArray(cfg.denyPatterns) && cfg.denyPatterns.length > 0;
      if (cfg.denyPatternsInvalid !== undefined) {
        const lastVerified = cfg.denyPatternsInvalid.lastVerified === true;
        binding.denyScan = {
          status: lastVerified ? 'invalid-last-verified' : 'invalid',
          errors: cfg.denyPatternsInvalid.errors,
        };
        audit({ phase: 'screen', sid: sessionInfo.id, approvalId, action: 'degraded', reason: `denyPatterns-invalid${lastVerified ? '-last-verified' : ''}: ${cfg.denyPatternsInvalid.errors.join('；')}` });
        log.warn(`denyPatterns 规则清单无效${lastVerified ? '，沿用上一份有效清单' : '，未应用'}：${cfg.denyPatternsInvalid.errors.join('；')}`);
      }
      if (denyRules) {
        const compiled = compileDenyPatterns(cfg.denyPatterns, checkPattern);
        const remainingMs = (cfg.reviewer?.timeoutMs ?? 0) - (now() - startedAt);
        const deny = await scanDenyPatterns({ toolName: binding.toolName, arguments: binding.arguments }, compiled, {
          remainingMs,
          signal: combinedSignal(signal, lifecycle.signal),
          workerFactory: deps.workerFactory,
          now,
        });
        binding.denyScan = {
          status: deny.status,
          ...(cfg.denyPatternsInvalid === undefined ? {} : { configInvalid: true, lastVerified: cfg.denyPatternsInvalid.lastVerified === true }),
          // `hit` 只在 hit/miss 上给出：故障、未完成、清单无效的记录不能被读成「检查过且未命中」。
          ...(deny.status === 'hit' || deny.status === 'miss' ? { hit: deny.status === 'hit' } : {}),
          incomplete: deny.incomplete === true,
          incompleteReason: deny.incompleteReason,
          strings: deny.strings,
          index: deny.patternIndex,
          path: deny.path,
          code: deny.code,
          note: deny.note,
          budgetMs: deny.budgetMs,
          elapsedMs: deny.elapsedMs,
        };
        if (deny.status === 'invalid') {
          audit({ phase: 'screen', sid: sessionInfo.id, approvalId, action: 'degraded', reason: `denyPatterns-invalid: ${(deny.errors ?? []).join('；')}` });
          log.warn(`denyPatterns 规则清单无效，未应用：${(deny.errors ?? []).join('；')}`);
        } else if (deny.status === 'hit') {
          return reject('deny-pattern', binding, 'screened', text('deny-pattern', { index: deny.patternIndex, pattern: deny.pattern, path: deny.path }), { rule: { index: deny.patternIndex, pattern: deny.pattern } });
        } else if (deny.status === 'fault' || deny.status === 'unfinished') {
          // 执行故障与未完成不是命中也不是未命中：记录后继续，不阻塞 H1—H3、调查或模型，也不否决审批。
          audit({ phase: 'screen', sid: sessionInfo.id, approvalId, action: 'degraded', reason: `denyPatterns-${deny.status}: ${String(deny.code ?? '')} ${String(deny.message ?? '')}`.trim() });
        } else if (deny.incomplete === true) {
          audit({ phase: 'screen', sid: sessionInfo.id, approvalId, action: 'degraded', reason: `denyPatterns-scan-incomplete: ${String(deny.incompleteReason ?? '')}` });
        }
      }
      if (signal?.aborted === true) return finish('cancelled', { reason: text('cancelled'), stage: 'screened' });
      // 坏清单下已完成 H1—H3 与上一份有效规则拦截：停止完整接管，其余申请交宿主流程处理。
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
        notifyDecision(cfg, binding, { kind: 'model-allow', source: 'model', stage: 'reviewing', reason: text('model-allow', { detail: verdict.reason ?? '' }), risk: verdict.risk });
        return finish('model-allow', { reason: verdict.reason ?? '', risk: verdict.risk, stage: 'reviewing' });
      }
      if (verdict.kind === 'model-deny') return reject('model-deny', binding, 'reviewing', text('model-deny', { detail: verdict.reason ?? '' }), { risk: verdict.risk });
      // 未取得允许：fallback=ask 时主会话与分叉可转人工（W6 完成通道）；委派子代理无人工备用。
      if (cfg.fallback === 'ask' && humanFallbackAllowed(sessionInfo)) {
        if (humanHandoff === undefined) {
          const reason = text('human-unavailable', { detail: `${text(verdict.kind, { detail: verdict.reason ?? '' })}; ${text('port-human-handoff-not-wired')}` });
          return reject(verdict.kind, binding, 'waiting-human', reason);
        }
        let human;
        try {
          human = await humanHandoff(binding, { cfg, signal: reviewSignal, review: verdict });
        } catch (error) {
          human = { kind: 'failure', reason: text('port-human-handoff-threw', { detail: String(error?.message ?? error) }) };
        }
        if (signal?.aborted === true) return finish('cancelled', { reason: text('cancelled'), stage: 'waiting-human' });
        if (human === undefined || human === null) {
          return reject(verdict.kind, binding, 'waiting-human', text('human-unavailable', { detail: `${text(verdict.kind, { detail: verdict.reason ?? '' })}; ${text('port-no-human-channel')}` }));
        }
        if (human.kind === 'human-allow') {
          notifyDecision(cfg, binding, { kind: 'human-allow', source: 'human', stage: 'waiting-human', reason: text('human-allow', { detail: human.reason ?? '' }), risk: verdict.risk });
          return finish('human-allow', { reason: human.reason ?? '', stage: 'waiting-human' });
        }
        if (human.kind === 'human-deny') return reject('human-deny', binding, 'waiting-human', text('human-deny', { detail: human.reason ?? '' }), { risk: verdict.risk });
        return reject(verdict.kind, binding, 'waiting-human', text('human-unavailable', { detail: `${human.kind}: ${human.reason ?? ''}` }));
      }
      // 阶段取审查端口结论自带的 `stage`（排队中到期、装配前或装配中到点等；需求 §4.3 要求超时说明实际发生于
      // 装配、排队还是审查），结论不带 `stage` 时才按 gate 自身的审查之后记 `reviewing`，阶段仍在闭集内。
      const stage = typeof verdict.stage === 'string' && verdict.stage.length > 0 ? verdict.stage : 'reviewing';
      return reject(verdict.kind, binding, stage, text(verdict.kind, { detail: verdict.reason ?? '' }));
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

  return {
    onPreExecute,
    onToolResult,
    onAgentDisposed,
    onAgentCreated,
    onApprovalRequest,
    cache,
    stats,
    /** 诊断与测试：子会话 → 已登记身份；子会话 → 覆盖时的根预设。 */
    registeredRootPreset,
    registeredRootOf,
  };
}

export default createGate;
