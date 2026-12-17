/**
 * 执行主机判定（design §2.2 第 3 行、§2.3 第 2 条、§2.6「执行主机」）：决定本次申请是否按本机执行处理。
 *
 * 宿主 `ToolExecution.host` 是本次调用的执行目标，本机为 `undefined`；`exec.parent.host` 是程序内
 * 嵌套调用继承的外层目标（rc.1 与 rc.2 `dsh-tools` 契约相同）。升权请求本身不带这两个字段，
 * 只有 `tools/pre-execute` 旁路缓存里有一份；缓存未命中时只能看 reason 的远程描述。
 *
 * 判定为「非本机或无法确认」时，入口原样 `next()` 把申请交回宿主：不进入本机目录解析（2.6）、
 * 不调用调查、不送审、不显示卡片、不写插件审查记录，也不查询本机同名路径或进程。判定不抛错；
 * 无法从任何来源取得本机结论时一律按非本机交回，不猜成本机。
 *
 * 判定规则（design §2.3 第 2 条）：
 * - 缓存命中：`host` 或 `parentHost` 有值 → 非本机。两者都为空而理由带远程描述 → 缓存与理由
 *   不一致；两者有值而理由是明确的本机形态 → 同样不一致。不一致也交回并记 `host-reason-mismatch`，
 *   不替用户判断哪一方正确。
 * - 缓存未命中：理由（含展示句补充识别）带远程描述 → 非本机。本机形态（或非升权、不可解析但无
 *   远程线索）→ 按本机继续既有流程（与现状一致）。
 * @module dsh-approve-for-me/core/host-selection
 */

/** 判定结果的稳定码（进入 `stats.lastDecision` 与聚合跳过的 reason）。 */
export const HOST_VERDICTS = Object.freeze({
  local: 'local',
  remoteHost: 'remote-host',
  remoteParentHost: 'remote-parent-host',
  remoteReason: 'remote-reason',
  mismatch: 'host-reason-mismatch',
});

/**
 * 是否「有值」：`ToolHostTarget` 为对象；任何非空值都按有值处理，只有 `undefined`、`null`、`false`、
 * 空串视为无目标——异常形态按非本机而非本机处理，宁可交回宿主。
 * @param {unknown} value
 * @returns {boolean}
 */
export function hasHostTarget(value) {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

/**
 * 判定本次申请是否本机执行。
 * @param {object} input
 * @param {'hit' | 'miss' | 'mismatch' | undefined} [input.cacheStatus] - `cache` 查询结果状态；工具名
 *   不一致（`mismatch`）按未命中处理，由动作回退决定动作。
 * @param {object} [input.record] - 缓存命中的记录（含 `host`、`parentHost`）。
 * @param {object} [input.escalation] - 升权识别结果（`identifyEscalation`）。
 * @returns {{local: boolean, verdict: string}} `verdict` 取 {@link HOST_VERDICTS}；
 *   `local=false` 时调用方按 design §2.2 第 3 行交回宿主。
 */
export function classifyHost({ cacheStatus, record, escalation } = {}) {
  // 非升权请求不进入本机/远程判定：由接管判定按「不是升权」交回宿主。
  if (escalation === undefined || escalation === null || escalation.kind === 'other') return { local: true, verdict: HOST_VERDICTS.local };
  const reasonRemote = escalation.remote === true || escalation.remoteDesc === true;
  const reasonLocalForm = escalation.kind === 'escalation' && escalation.remote !== true;
  if (cacheStatus === 'hit') {
    const hostSet = hasHostTarget(record?.host);
    const parentSet = hasHostTarget(record?.parentHost);
    if (hostSet && reasonLocalForm) return { local: false, verdict: HOST_VERDICTS.mismatch };
    if (parentSet && !hostSet && reasonLocalForm) return { local: false, verdict: HOST_VERDICTS.mismatch };
    if (hostSet) return { local: false, verdict: HOST_VERDICTS.remoteHost };
    if (parentSet) return { local: false, verdict: HOST_VERDICTS.remoteParentHost };
    if (reasonRemote) return { local: false, verdict: HOST_VERDICTS.mismatch };
    return { local: true, verdict: HOST_VERDICTS.local };
  }
  if (reasonRemote) return { local: false, verdict: HOST_VERDICTS.remoteReason };
  return { local: true, verdict: HOST_VERDICTS.local };
}
