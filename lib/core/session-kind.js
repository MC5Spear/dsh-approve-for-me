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
 * 沿父会话链确定根会话及其预设。逐级迭代并记录已访问的会话 id，不按深度字段或固定层数截断；
 * 遇独立会话（主会话、分叉、side/rewind）即止。类别不明、缺父标识、header 错号、缺父头或成环时
 * 不给出根，也不把最后一个可读上级冒充根（design §2.8）。分叉只带入分叉点之前的父事件，
 * 其子代理的委派根与预设取分叉本身，不被更早的会话决定（需求 §2.2、§3.1.1、ISS-584）。
 * @param {object} options
 * @param {object} options.header - 当前会话头。
 * @param {(sessionId: string) => Promise<object | undefined>} options.headerOf - 父会话头读取：调用方应优先使用
 *   活会话的 `session.header` 或宿主的轻量 header 接口，不得为 header 交付整份事件日志。
 * @param {(session: {id: string, header: object}) => string | undefined} [options.presetOf] - 根会话当前预设读取：
 *   只取仍存活根的 `permissionPresets.current`；根离线或不可读时返回 `undefined`，不用旧登记值代替。
 * @returns {Promise<{rootSessionId?: string, rootHeader?: object, rootPreset?: string, reason?: string}>}
 *   根不可判定时 `rootPreset` 为 `undefined` 并带 `reason`。
 */
export async function resolveRootSession({ header, headerOf, presetOf }) {
  let current = header;
  let currentId = typeof header?.id === 'string' ? header.id : undefined;
  if (currentId === undefined) return { reason: 'header-without-id' };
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
    if (parent === null || typeof parent !== 'object') return { reason: 'parent-header-unavailable' };
    if (typeof parent.id !== 'string' || parent.id !== parentId) return { reason: 'parent-header-mismatch' };
    current = parent;
    currentId = parentId;
  }
}
