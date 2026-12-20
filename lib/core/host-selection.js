/**
 * 执行位置判定（design §2.2 第 1–2 条、§2.3「执行位置」）：决定本次申请是否按本机执行处理。
 *
 * 宿主 `ToolExecution.host` 是本次调用的执行目标，本机为 `undefined`。只有确实取得了本次执行对象和它的工具定义，
 * 且定义声明只在本机运行（`definition.host` 省略）或按当次解析结果绑定目标（`bound`），同时本次 `host` 与外层
 * `parent.host` 都没有目标时，才能按本机处理。定义缺失、名称不符、`explicit` 或 `independent` 工具，以及旁路缓存
 * 未命中时，都没有可证明本机的依据，按未知位置交回宿主。`explicit` 工具自己读取主机参数，`independent` 工具
 * 可能自行寻找目标，二者不经通常的 `resolveHost`；这里没有它们的正式语义证明，不能凭空的 `exec.host` 判成本机。
 *
 * 缓存命中且 `host` 或 `parentHost` 有值时为远端目标（`remote-host` / `remote-parent-host`）；缓存记录能证明
 * 本机而理由带远程描述时为不一致（`host-reason-mismatch`），不替用户判断哪一方正确。缓存未命中（含工具名不符、
 * 同键多条记录无法确认按未命中处理）或记录缺少执行位置证据时，理由的远程描述仍可直接证明非本机（`remote-reason`）；
 * 否则为未知（`unknown-host`），不能仅凭本机形态的 reason 猜成本机。非升权请求不进入位置判定（`not-escalation`）。
 *
 * 判定为非本机或位置未知时，入口原样 `next()` 把申请交回宿主：不进入本机目录解析（§2.4）、不调用调查、
 * 不送审、不显示卡片、不写插件审查记录，也不查询本机同名路径或进程。判定不抛错。
 * @module dsh-approve-for-me/core/host-selection
 */

/** 判定结果的稳定码（进入 `stats.lastDecision` 与聚合跳过的 reason）。 */
export const HOST_VERDICTS = Object.freeze({
  local: 'local',
  remoteHost: 'remote-host',
  remoteParentHost: 'remote-parent-host',
  remoteReason: 'remote-reason',
  mismatch: 'host-reason-mismatch',
  unknownHost: 'unknown-host',
  notEscalation: 'not-escalation',
});

/** 工具定义声明的执行主机模式：省略或非法值都不构成可核实的本机依据。 */
const CONFIRMED_LOCAL_DEFINITION_MODES = new Set(['omitted', 'bound']);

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
 * 从 `tools/pre-execute` 收到的执行对象摘取执行位置证据。只在确实取得了 `ToolExecution` 时调用；
 * `hostCaptured` 标记该记录来自实际执行对象，而不是旧的或无位置的缓存条目。
 * `definitionHost` 为 `omitted`/`bound`/`explicit`/`independent`，定义缺失或名称不符时为 `missing`/`invalid`。
 * @param {object} exec - 宿主 ToolExecution。
 * @returns {{hostCaptured: true, definitionName?: string, definitionHost: string, executionToken?: unknown,
 *   parentPresent: boolean, parentToken?: unknown, host?: unknown, parentHost?: unknown}}
 */
export function readExecutionHostEvidence(exec) {
  const definition = exec?.definition;
  let definitionName;
  let definitionHost = 'missing';
  if (definition !== null && definition !== undefined && typeof definition === 'object') {
    definitionName = typeof definition.name === 'string' ? definition.name : undefined;
    if (definitionName === undefined || definitionName !== exec?.name) definitionHost = 'invalid';
    else if (definition.host === undefined) definitionHost = 'omitted';
    else if (definition.host === 'bound' || definition.host === 'explicit' || definition.host === 'independent') definitionHost = definition.host;
    else definitionHost = 'invalid';
  }
  const parent = exec?.parent;
  const parentPresent = parent !== undefined && parent !== null;
  return {
    hostCaptured: true,
    definitionName,
    definitionHost,
    executionToken: exec?.token,
    parentPresent,
    parentToken: parentPresent ? parent?.token : undefined,
    host: exec?.host,
    parentHost: parentPresent ? parent?.host : undefined,
  };
}

/**
 * 缓存记录是否确实证明本机执行：必须来自实际执行对象，工具名与定义一致，定义声明为省略或 `bound`，
 * 本次目标与外层目标都为空；有父执行时必须带父执行令牌，无父执行时不得残留父令牌。
 * @param {object} record
 * @returns {boolean}
 */
function provesLocalExecution(record) {
  if (record.hostCaptured !== true) return false;
  if (typeof record.name !== 'string' || record.name.length === 0) return false;
  if (record.definitionName !== record.name) return false;
  if (!CONFIRMED_LOCAL_DEFINITION_MODES.has(record.definitionHost)) return false;
  if (hasHostTarget(record.host) || hasHostTarget(record.parentHost)) return false;
  if (typeof record.parentPresent !== 'boolean') return false;
  if (record.parentPresent) {
    if (record.parentToken === undefined || record.parentToken === null) return false;
  } else if (record.parentToken !== undefined && record.parentToken !== null) {
    return false;
  }
  return true;
}

/**
 * 判定本次申请是否本机执行。
 * @param {object} input
 * @param {'hit' | 'miss' | 'mismatch' | 'ambiguous' | undefined} [input.cacheStatus] - 动作缓存查询结果；
 *   只有 `hit` 才可能携带执行位置证据，其余状态一律不能证明本机。
 * @param {object} [input.record] - 缓存命中的记录（含执行位置证据与 `host`、`parentHost`）。
 * @param {object} [input.escalation] - 升权识别结果（`identifyEscalation`）。
 * @returns {{local: boolean, verdict: string}} `verdict` 取 {@link HOST_VERDICTS}；
 *   `local=false` 时调用方按 design §2.2 第 2 条交回宿主。
 */
export function classifyHost({ cacheStatus, record, escalation } = {}) {
  // 非升权请求不进入本机/远程判定：由接管判定按「不是升权」交回宿主，不读取本机对象。
  if (escalation === undefined || escalation === null || escalation.kind === 'other') return { local: false, verdict: HOST_VERDICTS.notEscalation };
  const reasonRemote = escalation.remote === true || escalation.remoteDesc === true;
  if (cacheStatus !== 'hit' || record === null || typeof record !== 'object') {
    // 缓存未命中或读取失败：只有理由的远程描述能证明非本机；本机形态理由不足以确认位置。
    return reasonRemote
      ? { local: false, verdict: HOST_VERDICTS.remoteReason }
      : { local: false, verdict: HOST_VERDICTS.unknownHost };
  }
  // 缓存明确本次或外层目标非本机：按非本机交回，理由恒为本机形态（程序级升权不写 host）也不改判。
  if (hasHostTarget(record.host)) return { local: false, verdict: HOST_VERDICTS.remoteHost };
  if (hasHostTarget(record.parentHost)) return { local: false, verdict: HOST_VERDICTS.remoteParentHost };
  if (provesLocalExecution(record)) {
    // 缓存明确本机而理由带远程形态：不一致交回，不替用户判断哪一方正确。
    if (reasonRemote) return { local: false, verdict: HOST_VERDICTS.mismatch };
    return { local: true, verdict: HOST_VERDICTS.local };
  }
  // 缓存命中但没有可确认本机的定义/父执行证据（含 explicit/independent、定义缺失、旧缓存形态）：
  // 理由带远程描述时按非本机交回，否则位置未知，同样交回宿主。
  if (reasonRemote) return { local: false, verdict: HOST_VERDICTS.remoteReason };
  return { local: false, verdict: HOST_VERDICTS.unknownHost };
}
