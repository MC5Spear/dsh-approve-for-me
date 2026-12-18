/**
 * 执行主机判定（design §2.2 第 3 行、§2.3 第 2 条、§2.6「执行主机」）：决定本次申请是否按本机执行处理。
 *
 * 宿主 `ToolExecution.host` 是本次调用的执行目标，本机为 `undefined`；`exec.parent.host` 是程序内
 * 嵌套调用继承的外层目标（rc.1 与 rc.2 `dsh-tools` 契约相同）。升权请求本身不带这两个字段，
 * 只有 `tools/pre-execute` 旁路缓存里有一份。程序级升权（`run_code`）不把调用目标写进 reason
 * （`dsh-tool-registry-ptc/src/index.ts:232` 只把 `host: 'bound'` 交给工具的 `exec.host`，
 * `src/ptc.ts:399–407` 的 `approveEscalation` 不带 host），所以理由恒为本机形态；远程程序内嵌套的
 * `host: 'bound'` 工具调用则继承外层目标，`exec.host` 与 `exec.parent.host` 同时有值
 * （`dsh-tool-registry-ptc/src/ptc.ts:576–577`、`dsh-tools/src/pipeline.ts:283–293`）。先看缓存，
 * 缓存没有结论才看 reason 的远程描述。
 *
 * 判定为「非本机」时，入口原样 `next()` 把申请交回宿主：不进入本机目录解析（2.6）、不调用调查、
 * 不送审、不显示卡片、不写插件审查记录，也不查询本机同名路径或进程。判定不抛错。
 * 判定规则（design §2.3 第 2 条）：
 * - 缓存命中且 `host` 或 `parentHost` 有值 → 非本机（remote-host / remote-parent-host）；理由恒为本机
 *   形态也不改判为不一致。
 * - 缓存命中且 `host`/`parentHost` 都为空而理由带远程描述 → 不一致（host-reason-mismatch）交回，不替
 *   用户判断哪一方正确。
 * - 缓存未命中（含工具名不符按未命中处理）而理由带远程描述（含展示句）→ 非本机（remote-reason）。
 * - 其余（非升权、不可解析的非升权形态、本机形态理由）→ 按本机继续既有流程；缓存读取失败按
 *   「来源无结论」处理，不猜成本机，后续只看 reason 的远程描述。`switch`、`parameter` 两种执行主机
 *   风格在审批时缓存未命中都只剩 reason 这一线索（`prefix` 风格不涉及：`dsh-tool-exec-host/src/prefix-style.ts:101`
 *   对 `run_code` 直接抛 `programEntry` 错误，118–120 行说明须改用 `switch` 或 `parameter`，故没有远程
 *   `run_code`），见 design §2.3 第 2 条的「残余」一段。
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
 * 是否「有值」：契约里 `ToolExecution.host`/`exec.parent.host` 只会是 `ToolHostTarget` 对象
 * （`{id, cwd?}`，`id` 为非空字符串）或 `undefined`。只有 `undefined`/`null` 表示没有目标；对象
 * （非数组、含非空字符串 `id`）与非空字符串表示有目标；其余取值（`false`、`true`、数字、空串或空白串、
 * 数组、缺 `id` 或 `id` 不是字符串的对象等契约外形态）无法确认本机执行，也按有非本机目标处理并交回宿主，
 * 落在安全的一侧，不是在猜远程。
 * @param {unknown} value
 * @returns {boolean}
 */
export function hasHostTarget(value) {
  return value !== undefined && value !== null;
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
  if (cacheStatus === 'hit') {
    const hostSet = hasHostTarget(record?.host);
    const parentSet = hasHostTarget(record?.parentHost);
    // 缓存明确非本机：按非本机交回，理由恒为本机形态（程序级升权不写 host）也不改判。
    if (hostSet) return { local: false, verdict: HOST_VERDICTS.remoteHost };
    if (parentSet) return { local: false, verdict: HOST_VERDICTS.remoteParentHost };
    // 缓存明确本机而理由带远程形态：不一致交回，不替用户判断哪一方正确。
    if (reasonRemote) return { local: false, verdict: HOST_VERDICTS.mismatch };
    return { local: true, verdict: HOST_VERDICTS.local };
  }
  // 缓存未命中（含名称不一致视为未命中；读取失败按「来源无结论」处理）：只有理由的远程描述能证明非本机，
  // 本机形态理由进入既有本机流程。
  if (reasonRemote) return { local: false, verdict: HOST_VERDICTS.remoteReason };
  return { local: true, verdict: HOST_VERDICTS.local };
}
