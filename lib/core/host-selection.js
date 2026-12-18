/**
 * 执行主机判定（design §2.2 第 3 行、§2.3 第 2 条、§2.6「执行主机」）：决定本次申请是否按本机执行处理。
 *
 * 宿主 `ToolExecution.host` 是本次调用的执行目标，本机为 `undefined`；`exec.parent.host` 是程序内
 * 嵌套调用继承的外层目标（rc.1 与 rc.2 `dsh-tools` 契约相同）。升权请求本身不带这两个字段，
 * `tools/pre-execute` 旁路缓存里有一份；同次 `pre-execute` 另向宿主公开服务 `ctx.toolExecHosts` 的
 * `selectionOf(session)` 取一份会话选择（rc.1/rc.2 `dsh-tool-exec-host/src/service.ts:101–109`）。
 * 程序级升权（`run_code`）不把调用目标写进 reason（`dsh-tool-registry-ptc/src/index.ts:232` 只把
 * `host: 'bound'` 交给工具的 `exec.host`，`src/ptc.ts:399–407` 的 `approveEscalation` 不带 host），
 * 所以理由恒为本机形态；先由缓存、再由选择取非本机证据，两者都没有结论才看 reason 的远程描述。
 *
 * 判定为「非本机或按远程描述无法确认」时，入口原样 `next()` 把申请交回宿主：不进入本机目录解析（2.6）、
 * 不调用调查、不送审、不显示卡片、不写插件审查记录，也不查询本机同名路径或进程。判定不抛错。
 * 判定规则（design §2.3 第 2 条）：
 * - 缓存命中且 `host` 或 `parentHost` 有值 → 非本机（remote-host / remote-parent-host）；理由恒为本机
 *   形态也不改判为不一致。
 * - 缓存命中且 `host`/`parentHost` 都为空而理由带远程描述 → 不一致（host-reason-mismatch）交回，不替
 *   用户判断哪一方正确。
 * - 选择有值（`toolExecHosts.selectionOf` 快照）→ 非本机（selection-remote-host），缓存命中或未命中
 *   都一样；选择是宿主公开的正向非本机证据，不依赖理由形态。
 * - 缓存未命中且选择无结论、理由带远程描述（含展示句）→ 非本机（remote-reason）。
 * - 其余（非升权、不可解析的非升权形态、本机形态理由）→ 按本机继续既有流程；缓存或选择读取失败按
 *   「来源无结论」处理，不猜成本机，后续只看 reason 的远程描述。`parameter`/`prefix` 风格没有该服务，
 *   运行在远程执行主机上的程序级升权（`run_code`）在缓存未命中时因此仍是本机流程，见 design §2.3
 *   的「剩余风险」一段。
 * @module dsh-approve-for-me/core/host-selection
 */

/** 判定结果的稳定码（进入 `stats.lastDecision` 与聚合跳过的 reason）。 */
export const HOST_VERDICTS = Object.freeze({
  local: 'local',
  remoteHost: 'remote-host',
  remoteParentHost: 'remote-parent-host',
  selectionRemoteHost: 'selection-remote-host',
  remoteReason: 'remote-reason',
  mismatch: 'host-reason-mismatch',
});

/**
 * 是否「有值」：`ToolHostTarget` 为对象、`ToolExecHostSelection` 为 `{host, cwd}`；只有 `undefined`、
 * `null`、`false` 与去空白后为空的字符串视为无目标。异常形态按非本机而非本机处理，宁可交回宿主。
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
 * @param {{status: 'hit', host: unknown} | undefined} [input.hostSelection] - 同次 `pre-execute` 记下的执行主机
 *   选择快照（`host` 非空）；`undefined` 表示该来源没有可用结论（服务缺席、本机选择或读取失败，gate 统一按无结论传入）。
 * @returns {{local: boolean, verdict: string}} `verdict` 取 {@link HOST_VERDICTS}；
 *   `local=false` 时调用方按 design §2.2 第 3 行交回宿主。
 */
export function classifyHost({ cacheStatus, record, escalation, hostSelection } = {}) {
  // 非升权请求不进入本机/远程判定：由接管判定按「不是升权」交回宿主。
  if (escalation === undefined || escalation === null || escalation.kind === 'other') return { local: true, verdict: HOST_VERDICTS.local };
  const reasonRemote = escalation.remote === true || escalation.remoteDesc === true;
  const selectionHostSet = hostSelection?.status === 'hit' && hasHostTarget(hostSelection.host);
  if (cacheStatus === 'hit') {
    const hostSet = hasHostTarget(record?.host);
    const parentSet = hasHostTarget(record?.parentHost);
    // 缓存明确非本机：按非本机交回，理由恒为本机形态（程序级升权不写 host）也不改判。
    if (hostSet) return { local: false, verdict: HOST_VERDICTS.remoteHost };
    if (parentSet) return { local: false, verdict: HOST_VERDICTS.remoteParentHost };
    // 缓存明确本机而理由带远程形态：不一致交回。缓存未命中情况同理。
    if (reasonRemote) return { local: false, verdict: HOST_VERDICTS.mismatch };
    // 缓存的执行位置是本机，但同次选择给出非本机（例如 close-reset 顺序或选择在 pre-execute 后改变）：
    // 选择是宿主公开的正向非本机证据，按非本机交回。
    if (selectionHostSet) return { local: false, verdict: HOST_VERDICTS.selectionRemoteHost };
    return { local: true, verdict: HOST_VERDICTS.local };
  }
  // 缓存未命中（含名称不一致视为未命中）：选择有值按非本机，理由远程形态同理；两者都无结论才按本机继续。
  if (selectionHostSet) return { local: false, verdict: HOST_VERDICTS.selectionRemoteHost };
  if (reasonRemote) return { local: false, verdict: HOST_VERDICTS.remoteReason };
  return { local: true, verdict: HOST_VERDICTS.local };
}
