/**
 * 会话类别与委派链（design §2.8、需求 §2.2）。
 *
 * 只使用宿主可核对的会话头字段：`parentSession`、`isSeeded`、`delegationDepth`、`origin`
 * （`@deepseek-ai/dsh-session/lib/types/types.d.ts` `SessionHeader`，A 级）。不凭单一父标识判定委派，
 * 也不搜索任意上级或旁支。本模块不接触宿主服务；父会话头与预设读取由调用方注入。
 *
 * 普通分叉是谱系根：宿主建分叉时只把分叉点之前的父事件带进分叉自己的日志，父会话在分叉后的内容
 * 不属于分叉及其子代理的来源，委派根与预设也在分叉处截止（需求 §3.1.1、design §2.8；ISS-584）。
 * @module dsh-approve-for-me/core/session-kind
 */

/**
 * 按会话头分类。
 * - `main`：无父标识；
 * - `fork`：有父标识、`isSeeded=true`、委派深度为零或缺席；
 * - `subagent`：有父标识且委派深度不小于 1；
 * - `ambiguous`：有父标识但类别不明——不做委派覆盖，也不给予人工备用。
 * @param {object | undefined} header - 会话头。
 * @returns {{kind: 'main' | 'fork' | 'subagent' | 'ambiguous', parentSession?: string, isSeeded: boolean, delegationDepth: number, origin?: string}}
 */
export function classifySession(header) {
  const parentSession = typeof header?.parentSession === 'string' && header.parentSession.length > 0 ? header.parentSession : undefined;
  const isSeeded = header?.isSeeded === true;
  const depth = header?.delegationDepth;
  const delegationDepth = Number.isSafeInteger(depth) && depth >= 0 ? depth : 0;
  const origin = typeof header?.origin === 'string' ? header.origin : undefined;
  if (parentSession === undefined) {
    // `origin === 'subagent'` 本身就是委派事实；缺父标识仍是委派子会话，但链不可核实。
    if (origin === 'subagent') return { kind: 'subagent', isSeeded, delegationDepth, origin };
    return { kind: 'main', isSeeded, delegationDepth, origin };
  }
  // side/rewind 的父标识是来源而不是创建关系，独立成根（design §2.8、§3.2）。
  if (origin === 'side' || origin === 'rewind') return { kind: 'main', parentSession, isSeeded, delegationDepth, origin };
  // `origin === 'subagent'` 本身就是委派事实，不依赖委派深度字段是否已写入。
  if (origin === 'subagent') return { kind: 'subagent', parentSession, isSeeded, delegationDepth, origin };
  if (isSeeded && delegationDepth === 0) return { kind: 'fork', parentSession, isSeeded, delegationDepth, origin };
  if (delegationDepth >= 1) return { kind: 'subagent', parentSession, isSeeded, delegationDepth, origin };
  return { kind: 'ambiguous', parentSession, isSeeded, delegationDepth, origin };
}

/**
 * 本次会话是否是宿主的本机委派子会话（design §2.8 第 2 条）：`origin === 'subagent'` 且直接创建者
 * 为已核实的父会话；旧宿主记录没有 origin 时沿用委派深度判定。side/rewind 有父标识但独立成根，
 * 分叉与类别不明都不算委派。
 * @param {object | undefined} header
 * @returns {boolean}
 */
export function isDelegatedSessionHeader(header) {
  if (header === null || typeof header !== 'object') return false;
  const info = classifySession(header);
  if (info.kind === 'subagent') return true;
  if (header.origin === 'side' || header.origin === 'rewind') return false;
  return false;
}

/**
 * 人工备用是否可用：只有主会话与分叉保留人工备用；委派子代理与类别不明的会话都不弹人工卡片
 * （需求 §2.2；design §2.8：根不可判定时不覆盖委派子代理，也不借登记身份转人工）。
 * @param {{kind: string}} sessionInfo
 * @returns {boolean}
 */
export function humanFallbackAllowed(sessionInfo) {
  return sessionInfo?.kind === 'main' || sessionInfo?.kind === 'fork';
}

/**
 * 分叉点。宿主 `SessionStore.fork(source, boundary)` 把源会话 `[0, boundary]` 的事件原样（含 seq）复制进
 * 分叉的日志，并记 `inheritedEventCount = boundary + 1`；合成收尾与分叉后的新事件都在这个前缀之后
 * （`@deepseek-ai/dsh-session/lib/index.js` 的 `fork`、`lib/types/fork.d.ts` 的 `buildForkSeed`，A 级）。
 * 因此分叉日志里 `seq < inheritedEventCount` 是从父会话合法继承的材料，父会话 `seq >= inheritedEventCount`
 * 是分叉后的新内容；这个数值只用于记录边界，不决定是否读取父会话——普通分叉一律不凭父标识读取父会话。
 * @param {{header?: object, inheritedEventCount?: number}} session - 分叉会话头与宿主观察到的继承事件数。
 * @returns {{sessionId: string, parentSession: string, inheritedEventCount?: number, lastInheritedSeq?: number} | undefined}
 *   非普通分叉返回 `undefined`；继承事件数不可读时只返回会话关系，不猜数值。
 */
export function forkBoundaryOf(session) {
  const info = classifySession(session?.header);
  if (info.kind !== 'fork') return undefined;
  const count = session?.inheritedEventCount;
  const inheritedEventCount = Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  return {
    sessionId: session.header.id,
    parentSession: info.parentSession,
    ...(inheritedEventCount === undefined ? {} : { inheritedEventCount, lastInheritedSeq: inheritedEventCount - 1 }),
  };
}

/**
 * 两个会话头是否指向同一会话实例：同一 id，且两边都带的 `createdAt` 相等、已记录的创建关系字段一致。
 * 旧宿主/旧夹具缺少 `createdAt` 时按其余关系字段核对；一边带创建时间、另一边缺失或时间不同都视为不同实例。
 * @param {object | undefined} a
 * @param {object | undefined} b
 * @returns {boolean}
 */
export function sameSessionInstance(a, b) {
  if (a === null || a === undefined || b === null || b === undefined || a.id !== b.id) return false;
  const aTime = Number.isFinite(a.createdAt) ? a.createdAt : undefined;
  const bTime = Number.isFinite(b.createdAt) ? b.createdAt : undefined;
  if (aTime !== bTime) return false;
  for (const field of ['origin', 'parentSession', 'isSeeded']) {
    if ((a[field] ?? null) !== (b[field] ?? null)) return false;
  }
  return true;
}

/**
 * 创建时间晚于子会话的上级不可能是该子会话的祖先（design §2.8「逐级核实」）。
 * 任一边缺少创建时间时不据此推断。
 * @param {object | undefined} parent
 * @param {object | undefined} child
 * @returns {boolean}
 */
export function createdAfterChild(parent, child) {
  return Number.isFinite(parent?.createdAt) && Number.isFinite(child?.createdAt) && parent.createdAt > child.createdAt;
}

/** 可选的实例核对器：返回调用方已知的同一 id 会话头（活会话优先）。 */
function knownHeaderFor(knownHeaderOf, id) {
  if (typeof knownHeaderOf !== 'function') return undefined;
  try {
    const known = knownHeaderOf(id);
    return known !== null && typeof known === 'object' ? known : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 核对一级父会话头。返回拒绝原因或 undefined（可继续上溯）。
 * 错号保留既有 `parent-header-mismatch`；类别不明的链在下一轮返回 `chain-inconsistent`；
 * 同 id 但创建时间/关系字段与已知实例不符时返回 `instance-mismatch`。
 */
function validateParentHeader({ parent, parentId, child, knownHeaderOf }) {
  if (parent === null || typeof parent !== 'object') return 'parent-header-unavailable';
  if (typeof parent.id !== 'string' || parent.id !== parentId) return 'parent-header-mismatch';
  const known = knownHeaderFor(knownHeaderOf, parentId);
  if (known !== undefined && !sameSessionInstance(known, parent)) return 'instance-mismatch';
  if (createdAfterChild(parent, child)) return 'chain-inconsistent';
  return undefined;
}

/**
 * 沿父会话链确定根会话及其预设。逐级迭代并记录已访问的会话 id，不按深度字段或固定层数截断；
 * 遇独立会话（主会话、分叉、side/rewind）即止。类别不明、缺父标识、header 错号、缺父头、创建时间
 * 倒置、与已知同 id 实例不符或成环时不给出根，也不把最后一个可读上级冒充根（design §2.8）。
 * 分叉只带入分叉点之前的父事件，其子代理的委派根与预设取分叉本身，不被更早的会话决定
 * （需求 §2.2、§3.1.1、ISS-584）。
 * @param {object} options
 * @param {object} options.header - 当前会话头。
 * @param {(sessionId: string) => Promise<object | undefined>} options.headerOf - 父会话头读取：调用方应优先使用
 *   活会话的 `session.header` 或宿主的轻量 header 接口，不得为 header 交付整份事件日志。
 * @param {(session: {id: string, header: object}) => string | undefined} [options.presetOf] - 根会话当前预设读取：
 *   只取仍存活根的 `permissionPresets.current`；根离线或不可读时返回 `undefined`，不用旧登记值代替。
 * @param {(sessionId: string) => object | undefined} [options.knownHeaderOf] - 调用方本次实例已知头（活会话优先），
 *   用于拒绝同 id 的旧缓存/新实例混链。
 * @returns {Promise<{rootSessionId?: string, rootHeader?: object, rootPreset?: string, reason?: string}>}
 *   根不可判定时 `rootPreset` 为 `undefined` 并带 `reason`。
 */
export async function resolveRootSession({ header, headerOf, presetOf, knownHeaderOf }) {
  let current = header;
  let currentId = typeof header?.id === 'string' ? header.id : undefined;
  if (currentId === undefined) return { reason: 'header-without-id' };
  const knownStart = knownHeaderFor(knownHeaderOf, currentId);
  if (knownStart !== undefined && !sameSessionInstance(knownStart, current)) return { reason: 'instance-mismatch' };
  const seen = new Set([currentId]);
  for (;;) {
    const info = classifySession(current);
    if (info.kind === 'ambiguous') return { reason: 'chain-inconsistent' };
    if (info.kind !== 'subagent') {
      const rootPreset = typeof presetOf === 'function' ? presetOf({ id: currentId, header: current }) : undefined;
      return { rootSessionId: currentId, rootHeader: current, rootPreset, reason: rootPreset === undefined ? 'root-preset-unknown' : undefined };
    }
    const parentId = info.parentSession;
    if (typeof parentId !== 'string' || parentId.length === 0) return { reason: 'parent-session-missing' };
    if (seen.has(parentId)) return { reason: 'chain-cycle' };
    seen.add(parentId);
    const parent = await headerOf(parentId);
    const parentReason = validateParentHeader({ parent, parentId, child: current, knownHeaderOf });
    if (parentReason !== undefined) return { reason: parentReason };
    current = parent;
    currentId = parentId;
  }
}

/**
 * 同步版本的根链核实：只用本次实例已持有的活会话/已见头，不发起异步读取。
 * `subagent/start` 的同步写入与父侧同步刷新使用它；需要离线补证时由异步入口调用 {@link resolveRootSession}。
 * @param {{header: object, headerOf: (sessionId: string) => object | undefined,
 *   presetOf?: (session: {id: string, header: object}) => string | undefined,
 *   knownHeaderOf?: (sessionId: string) => object | undefined}} options
 * @returns {{rootSessionId?: string, rootHeader?: object, rootPreset?: string, reason?: string}}
 */
export function resolveRootKnown({ header, headerOf, presetOf, knownHeaderOf }) {
  let current = header;
  let currentId = typeof header?.id === 'string' ? header.id : undefined;
  if (currentId === undefined) return { reason: 'header-without-id' };
  const knownStart = knownHeaderFor(knownHeaderOf, currentId);
  if (knownStart !== undefined && !sameSessionInstance(knownStart, current)) return { reason: 'instance-mismatch' };
  const seen = new Set([currentId]);
  for (;;) {
    const info = classifySession(current);
    if (info.kind === 'ambiguous') return { reason: 'chain-inconsistent' };
    if (info.kind !== 'subagent') {
      const rootPreset = typeof presetOf === 'function' ? presetOf({ id: currentId, header: current }) : undefined;
      return { rootSessionId: currentId, rootHeader: current, rootPreset, reason: rootPreset === undefined ? 'root-preset-unknown' : undefined };
    }
    const parentId = info.parentSession;
    if (typeof parentId !== 'string' || parentId.length === 0) return { reason: 'parent-session-missing' };
    if (seen.has(parentId)) return { reason: 'chain-cycle' };
    seen.add(parentId);
    const parent = typeof headerOf === 'function' ? headerOf(parentId) : undefined;
    const parentReason = validateParentHeader({ parent, parentId, child: current, knownHeaderOf });
    if (parentReason !== undefined) return { reason: parentReason };
    current = parent;
    currentId = parentId;
  }
}
