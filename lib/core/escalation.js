/**
 * 沙箱升权识别（design §2.3）：把审批请求的 reason 文本解析为升权目标、理由与执行主机线索。
 *
 * 宿主 `dsh-sandbox` 的 `approveEscalation` 发起升权审批时固定写两种 reason
 * （`dsh-sandbox/src/escalation.ts`，rc.1 与 rc.2 相同），并在 `displayReason` 放本地化展示句：
 * - 本机：`"escalate sandbox to <mode>: <justification>"`；
 * - 远程：`"escalate sandbox to <mode> on <host> in <directory>: <justification>"`，
 *   远程申请在本机提出、主机显示名与绝对目录取自调用目标。
 * 请求对象没有独立的模式、主机或参数字段，因此只能按句式解析；解析失败按未知动作处理，不猜。
 *
 * 结果三类：
 * - `escalation`：解析成功，带 `mode`（沙箱模式）、`justification`（发起方理由，可为空）与 `via`；
 *   远程描述还带 `remote`（`host`、`directory`，取自描述文本，不用于查询）；
 * - `unparseable`：前缀命中但目标或分隔不合法（空目标、未知模式、缺分隔）；
 * - `other`：不是升权请求，交宿主其他应答者。
 *
 * 远程描述的分隔：先取 `to ` 与第一个 `: ` 之间的文本作目标段。`<mode>` 后跟 ` on <host> in <directory>`
 * 即远程描述，`on ` 之前是模式；主机名或目录理论上可含 `: `，此时切分会把余下部分当理由，
 * 只能得到目标未知（`unparseable`），由宿主分流按非本机交回，不当作本机模式处理。
 * @module dsh-approve-for-me/core/escalation
 */
import {
  ESCALATION_DISPLAY_MIDDLE,
  ESCALATION_DISPLAY_MIDDLE_ZH,
  ESCALATION_DISPLAY_PREFIXES,
  ESCALATION_DISPLAY_REMOTE_PREFIXES,
  ESCALATION_REASON_PREFIX,
  REMOTE_TARGET_IN,
  REMOTE_TARGET_ON,
  SANDBOX_MODES,
} from './constants.js';

/**
 * 拆分远程描述 `<host> in <directory>`：以第一个 ` in ` 为界；任一侧为空时返回 `undefined`，
 * 不补造主机或目录。只作分类与诊断，不用来访问任何目标。
 * @param {string} text
 * @returns {{host: string, directory: string} | undefined}
 */
export function splitRemoteTarget(text) {
  const at = text.indexOf(REMOTE_TARGET_IN);
  if (at <= 0) return undefined;
  const host = text.slice(0, at).trim();
  const directory = text.slice(at + REMOTE_TARGET_IN.length).trim();
  if (host.length === 0 || directory.length === 0) return undefined;
  return { host, directory };
}

/**
 * 解析升级目标段（`to ` 之后、第一个 `: ` 之前）：本机为 `<mode>`；远程为 `<mode> on <host> in <directory>`。
 * 仍以第一个 ` on ` 为界取模式：`on ` 之前的模式必须正好是合法沙箱模式（`on ` 之后的主机名本身可含
 * ` on `，不能再往后找 ` on ` 当界）。
 * @param {string} rawTarget - 已去除首尾空白的升级目标文本。
 * @param {'reason' | 'display'} via
 * @returns {object}
 */
function parseTarget(rawTarget, via) {
  const onAt = rawTarget.indexOf(REMOTE_TARGET_ON);
  if (onAt !== -1) {
    const mode = rawTarget.slice(0, onAt).trim();
    const remote = splitRemoteTarget(rawTarget.slice(onAt + REMOTE_TARGET_ON.length));
    // 远程描述里模式必须合法、` in ` 两侧非空；任一不成立时不猜目标——`unparseable` + `remoteDesc`，
    // 由审批入口按 2.3 第 2 条直接按非本机交回宿主（不再先判范围）。
    if (mode.length === 0 || !SANDBOX_MODES.includes(mode) || remote === undefined) {
      return { kind: 'unparseable', via, requestedText: rawTarget.slice(0, 80), remoteDesc: true };
    }
    return { kind: 'remote-target', mode, remote, via };
  }
  const mode = rawTarget;
  if (mode.length === 0 || /\s/u.test(mode) || !SANDBOX_MODES.includes(mode)) {
    return { kind: 'unparseable', via, requestedText: rawTarget.slice(0, 80) };
  }
  return { kind: 'target', mode, via };
}

/**
 * 按 `<target>: <justification>` 切分；升级目标段交给 {@link parseTarget} 识别本机或远程。
 * @param {string} rest - 前缀之后的文本。
 * @param {'reason' | 'display'} via
 * @returns {object} 识别结果。
 */
function splitTargetAndJustification(rest, via) {
  const separator = rest.indexOf(': ');
  const head = separator === -1 ? rest : rest.slice(0, separator);
  const justification = separator === -1 ? '' : rest.slice(separator + 2);
  const target = parseTarget(head.trim(), via);
  // 无法解析时保留请求原文片段（与前缀之后的前 80 字符一致），供通知如实说明是哪段文本识别不了。
  if (target.kind === 'unparseable') return { ...target, requestedText: rest.slice(0, 80) };
  const result = {
    kind: 'escalation',
    mode: target.mode,
    justification,
    justificationEmpty: justification.trim().length === 0,
    via,
  };
  if (target.kind === 'remote-target') {
    result.remote = true;
    result.remoteHost = target.remote.host;
    result.remoteDirectory = target.remote.directory;
  }
  return result;
}

/**
 * 识别审批请求是否为沙箱升权。
 * @param {{reason?: unknown, displayReason?: unknown}} req - 审批请求。
 * @returns {object} 识别结果：`escalation` | `unparseable` | `other`。
 */
export function identifyEscalation(req) {
  const reason = typeof req?.reason === 'string' ? req.reason : undefined;
  if (reason !== undefined && reason.startsWith(ESCALATION_REASON_PREFIX)) {
    return splitTargetAndJustification(reason.slice(ESCALATION_REASON_PREFIX.length), 'reason');
  }
  // reason 缺失或不匹配时，按展示句式识别（先本机 en/zh，再远程 en/zh；只认完整前缀与分隔）。
  const display = req?.displayReason;
  if (display !== null && display !== undefined && typeof display === 'object') {
    // 本机展示句：`<prefix><mode><middle><justification>`。
    for (const [locale, prefix] of Object.entries(ESCALATION_DISPLAY_PREFIXES)) {
      const text = typeof display[locale] === 'string' ? display[locale] : undefined;
      if (text === undefined || !text.startsWith(prefix)) continue;
      const middle = locale === 'zh' ? ESCALATION_DISPLAY_MIDDLE_ZH : ESCALATION_DISPLAY_MIDDLE;
      const rest = text.slice(prefix.length);
      const separator = rest.indexOf(middle);
      const head = (separator === -1 ? rest : rest.slice(0, separator)).trim();
      if (!SANDBOX_MODES.includes(head)) return { kind: 'unparseable', via: 'display', requestedText: head.slice(0, 80) };
      return {
        kind: 'escalation',
        mode: head,
        justification: separator === -1 ? '' : rest.slice(separator + middle.length),
        justificationEmpty: separator === -1 || rest.slice(separator + middle.length).trim().length === 0,
        via: 'display',
      };
    }
    // 远程展示句：en `Allow this operation on <host> in <directory> with <mode> permissions: <justification>`；
    // zh `允许本次操作在 <host> 的 <directory> 中使用 <mode> 权限：<justification>`。只认完整形态，不猜模式。
    for (const [locale, prefix] of Object.entries(ESCALATION_DISPLAY_REMOTE_PREFIXES)) {
      const text = typeof display[locale] === 'string' ? display[locale] : undefined;
      if (text === undefined || !text.startsWith(prefix)) continue;
      const rest = text.slice(prefix.length);
      const middle = locale === 'zh' ? ' 中使用 ' : ' with ';
      const suffix = locale === 'zh' ? ESCALATION_DISPLAY_MIDDLE_ZH : ESCALATION_DISPLAY_MIDDLE;
      const at = rest.indexOf(middle);
      const modeAt = rest.indexOf(suffix, at === -1 ? 0 : at + middle.length);
      if (at <= 0 || modeAt === -1) return { kind: 'unparseable', via: 'display', requestedText: rest.slice(0, 80), remoteDesc: true };
      const location = rest.slice(0, at).trim();
      const hostAt = locale === 'zh' ? location.indexOf(' 的 ') : location.indexOf(REMOTE_TARGET_IN);
      if (hostAt <= 0) return { kind: 'unparseable', via: 'display', requestedText: rest.slice(0, 80), remoteDesc: true };
      const host = location.slice(0, hostAt).trim();
      const directory = location.slice(hostAt + (locale === 'zh' ? 3 : REMOTE_TARGET_IN.length)).trim();
      const mode = rest.slice(at + middle.length, modeAt).trim();
      if (host.length === 0 || directory.length === 0 || !SANDBOX_MODES.includes(mode)) {
        return { kind: 'unparseable', via: 'display', requestedText: rest.slice(0, 80), remoteDesc: true };
      }
      const justification = rest.slice(modeAt + suffix.length);
      return {
        kind: 'escalation',
        mode,
        justification,
        justificationEmpty: justification.trim().length === 0,
        via: 'display',
        remote: true,
        remoteHost: host,
        remoteDirectory: directory,
      };
    }
  }
  return { kind: 'other' };
}

/**
 * 升权目标：合法沙箱模式中可作为升权审批目标的闭集（`read-only` 不是升权目标）。
 * @param {string} mode
 * @returns {string | undefined}
 */
export function escalationTargetOf(mode) {
  return mode === 'workspace-write' || mode === 'danger-full-access' ? mode : undefined;
}
