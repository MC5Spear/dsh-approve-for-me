/**
 * 会话类别与委派链（design §2.8、需求 §2.2）。
 *
 * 只使用宿主可核对的会话头字段：`parentSession`、`isSeeded`、`delegationDepth`、`origin`
 * （`dsh-session/lib/types/types.d.ts:59-96`，A 级）。不凭单一父标识判定委派，也不搜索任意上级或旁支。
 * 本模块不接触宿主服务；父会话头与预设读取由调用方注入。
 * @module dsh-approve-for-me/core/session-kind
 */

/** 沿父会话链向上查找根会话的深度上限，防止环或异常链无限循环。 */
export const ROOT_CHAIN_MAX_DEPTH = 16;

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
  if (parentSession === undefined) return { kind: 'main', isSeeded, delegationDepth, origin };
  if (isSeeded && delegationDepth === 0) return { kind: 'fork', parentSession, isSeeded, delegationDepth, origin };
  if (delegationDepth >= 1) return { kind: 'subagent', parentSession, isSeeded, delegationDepth, origin };
  return { kind: 'ambiguous', parentSession, isSeeded, delegationDepth, origin };
}

/**
 * 人工备用是否可用：只有主会话与分叉保留人工备用；委派子代理与类别不明的会话都不弹人工卡片
 * （需求 §2.2；DR-04：根预设不可判定时回退到子会话已登记身份，不直接交人工）。
 * @param {{kind: string}} sessionInfo
 * @returns {boolean}
 */
export function humanFallbackAllowed(sessionInfo) {
  return sessionInfo?.kind === 'main' || sessionInfo?.kind === 'fork';
}

/**
 * 沿父会话链确定根会话及其预设。
 * @param {object} options
 * @param {object} options.header - 当前会话头。
 * @param {(sessionId: string) => Promise<object | undefined>} options.headerOf - 父会话头读取：调用方应优先使用
 *   活会话的 `session.header` 或宿主的轻量 header 接口，不得为 header 交付整份事件日志。
 * @param {(session: {id: string, header: object}) => string | undefined} [options.presetOf] - 根会话预设读取：
 *   优先仍存活会话的 `permissionPresets.current`，其次插件在覆盖时登记的映射。
 * @returns {Promise<{rootSessionId?: string, rootHeader?: object, rootPreset?: string, reason?: string}>}
 *   根不可判定时 `rootPreset` 为 `undefined` 并带 `reason`。
 */
export async function resolveRootSession({ header, headerOf, presetOf }) {
  let current = header;
  let currentId = typeof header?.id === 'string' ? header.id : undefined;
  if (currentId === undefined) return { reason: 'header-without-id' };
  for (let hops = 0; hops < ROOT_CHAIN_MAX_DEPTH; hops += 1) {
    const parentId = classifySession(current).parentSession;
    if (parentId === undefined) {
      const rootPreset = typeof presetOf === 'function' ? presetOf({ id: currentId, header: current }) : undefined;
      return { rootSessionId: currentId, rootHeader: current, rootPreset, reason: rootPreset === undefined ? 'root-preset-unknown' : undefined };
    }
    const parent = await headerOf(parentId);
    if (parent === undefined || parent === null) return { rootSessionId: currentId, rootHeader: current, reason: 'parent-header-unavailable' };
    if (classifySession(parent).parentSession === parentId) return { reason: 'chain-cycle' };
    current = parent;
    currentId = parentId;
  }
  return { reason: 'chain-too-deep' };
}
