/**
 * 接管判定（design §2.2；需求 §2.1、§2.2）。
 *
 * 按固定顺序逐步判定是否接管本次审批：不接管时原样交宿主其他应答者（调用方 `next()`），
 * 不调用模型、不注入决定。判定只看注入的事实，不接触宿主服务。
 *
 * 顺序：接收状态与 mode → 是否沙箱升权 → 权限预设（委派子代理看委派链根会话）→ 工具名单。
 * 升权目标不可解析或不是合法升权目标时**接管**并按未知动作处理（`unknownSubject`）。
 * 升权目标是否超过 `allowEscalationTo`、动作能否辨认与规则命中在后续步骤（gate）判定。
 * @module dsh-approve-for-me/core/takeover
 */
import { escalationTargetOf } from './escalation.js';

/**
 * 判定接管。
 * @param {object} options
 * @param {boolean} options.accepting - 生命周期是否仍接收。
 * @param {object} options.cfg - 生效配置。
 * @param {{kind: string}} options.escalation - {@link identifyEscalation} 结果。
 * @param {{kind: string}} options.sessionInfo - {@link classifySession} 结果。
 * @param {{name?: string, source: 'own' | 'root', reason?: string}} options.preset - 预设名：
 *   主会话、分叉与类别不明取本会话预设；委派子代理取委派链根会话预设（`source: 'root'`）。
 * @param {string} options.toolName - 请求报告的工具名。
 * @returns {{take: false, why: string} | {take: true, unknownTarget: boolean, presetKnown: boolean, notes: string[]}}
 */
export function decideTakeover({ accepting, cfg, escalation, sessionInfo, preset, toolName }) {
  if (accepting !== true) return { take: false, why: 'plugin-stopping' };
  if ((cfg?.mode ?? 'rules') === 'off') return { take: false, why: 'mode-off' };
  if (escalation?.kind === 'other') return { take: false, why: 'not-escalation' };

  const kind = sessionInfo?.kind ?? 'main';
  if (kind === 'subagent' && (cfg?.trigger?.subagents ?? 'review') !== 'review') return { take: false, why: 'subagents-skip' };
  const presetName = typeof preset?.name === 'string' && preset.name.length > 0 ? preset.name : undefined;
  const presets = Array.isArray(cfg?.trigger?.presets) ? cfg.trigger.presets : [];
  if (presetName === undefined) {
    if (kind === 'subagent') {
      // 委派子代理的身份判定已按 §2.8 第 5 步给出原因：不按 trigger.unknown 覆盖，记录后交宿主。
      const detail = typeof preset?.reason === 'string' && preset.reason.length > 0 ? `:${preset.reason}` : '';
      return { take: false, why: `subagent-identity-unresolved${detail}` };
    }
    // 预设未知：默认保持宿主流程；`review` 才继续审查（需求 §2.1）。
    if ((cfg?.trigger?.unknown ?? 'skip') !== 'review') {
      const detail = typeof preset?.reason === 'string' && preset.reason.length > 0 && preset.reason !== 'preset-unknown' ? `:${preset.reason}` : '';
      return { take: false, why: `preset-unknown${detail}` };
    }
  } else if (!presets.includes(presetName) && preset?.registeredMatch !== true) {
    return { take: false, why: `preset-not-listed:${presetName}` };
  }

  const tools = Array.isArray(cfg?.tools) ? cfg.tools : [];
  if (tools.length > 0 && !tools.includes(toolName)) return { take: false, why: `tool-not-listed:${String(toolName)}` };

  const unknownTarget = escalation.kind !== 'escalation' || escalationTargetOf(escalation.mode) === undefined;
  const notes = [];
  if (presetName === undefined) notes.push('preset-unknown');
  if (kind === 'subagent') notes.push('subagent');
  if (unknownTarget) notes.push(escalation.kind === 'unparseable' ? 'escalation-unparseable' : `escalation-target-invalid:${escalation.mode}`);
  return { take: true, unknownTarget, presetKnown: presetName !== undefined, notes };
}
