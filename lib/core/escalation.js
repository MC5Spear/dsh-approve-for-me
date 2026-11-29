/**
 * 沙箱升权识别（design §2.3）：把审批请求的 reason 文本解析为升权目标与理由。
 *
 * 宿主 `dsh-sandbox` 发起升权审批时固定写 `reason: "escalate sandbox to <mode>: <justification>"`
 * （`dsh-sandbox/lib/index.js:109`，A 级），并在 `displayReason.{en,zh}` 放本地化展示句。
 * 请求对象没有独立的模式或参数字段，因此只能按句式解析；解析失败按未知动作处理，不猜。
 *
 * 结果三类：
 * - `escalation`：解析成功，带 `mode`（沙箱模式）、`justification`（发起方理由，可为空）与 `via`；
 * - `unparseable`：前缀命中但目标或分隔不合法（空目标、未知模式、缺分隔）；
 * - `other`：不是升权请求，交宿主其他应答者。
 * @module dsh-approve-for-me/core/escalation
 */
import { ESCALATION_DISPLAY_MIDDLE, ESCALATION_DISPLAY_MIDDLE_ZH, ESCALATION_DISPLAY_PREFIXES, ESCALATION_REASON_PREFIX, SANDBOX_MODES } from './constants.js';

/**
 * 按 `<mode>: <justification>` 切分；模式段不含空白且在沙箱模式闭集内才算合法。
 * @param {string} rest - 前缀之后的文本。
 * @param {'reason' | 'display'} via
 * @returns {object} 识别结果。
 */
function splitModeAndJustification(rest, via) {
  const separator = rest.indexOf(': ');
  const head = separator === -1 ? rest : rest.slice(0, separator);
  const mode = head.trim();
  const justification = separator === -1 ? '' : rest.slice(separator + 2);
  if (mode.length === 0 || /\s/u.test(mode) || !SANDBOX_MODES.includes(mode)) {
    return { kind: 'unparseable', via, requestedText: rest.slice(0, 80) };
  }
  return { kind: 'escalation', mode, justification, justificationEmpty: justification.trim().length === 0, via };
}

/**
 * 识别审批请求是否为沙箱升权。
 * @param {{reason?: unknown, displayReason?: unknown}} req - 审批请求。
 * @returns {object} 识别结果：`escalation` | `unparseable` | `other`。
 */
export function identifyEscalation(req) {
  const reason = typeof req?.reason === 'string' ? req.reason : undefined;
  if (reason !== undefined && reason.startsWith(ESCALATION_REASON_PREFIX)) {
    return splitModeAndJustification(reason.slice(ESCALATION_REASON_PREFIX.length), 'reason');
  }
  // reason 缺失或不匹配时，按展示句式识别（先 en 后 zh，只认完整前缀与分隔）。
  const display = req?.displayReason;
  if (display !== null && display !== undefined && typeof display === 'object') {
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
