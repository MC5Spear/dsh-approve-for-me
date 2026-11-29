/**
 * 执行助手通知（design §7.7、§8.3；需求 §4.3）。
 *
 * 通知走宿主 `req.agent.inject(UserMessage)` 的模型可见上下文通道，来源标为插件，不写自定义会话事件。
 * 内容按 `ui.inject`（`all`／`reject`／`off`，默认 `all`）过滤：`all` 通知允许、拒绝、超时、故障与人工待决；
 * `reject` 不通知允许；`off` 不通知。取消、不接管与人工直接作答不因开关额外通知（调用方不发）。
 *
 * 文案按 `language.agent`（默认 `en`）取两语之一，按结果类型选句（design §7.7 表）：
 * - 安全拒绝（模型拒绝）：具体风险、适用策略、合规重送方式，附需求 §4.3 的英文约束原文；
 * - 规则命中（专项规则、用户文本规则、升权上限、未知动作）：规则与位置、更安全方案或合规重送，不套英文约束；
 * - 超时：发生于装配、排队、审查还是人工等待，以及本次是否结束；
 * - 故障：实际缺项、已尝试次数、可行下一步；
 * - 自动允许：本次可继续，只对本次有效；
 * - 人工待决：等待决定，未取得允许前不执行。
 *
 * 出口处理（design §8.1）：按消费时点的 `context.redactPatterns` 处理 → 按 `injectMaxBytes`（`0` 不裁剪）裁剪 → 发送。
 * 读取配置失败时按默认策略（`all`／2048／`en`）说明故障；通知失败（通道不可用、代理已退出、裁剪、脱敏失败）
 * 只记录，不改变审批结果。
 * @module dsh-approve-for-me/runtime/notify
 */

/** 需求 §4.3 的英文约束原文（只用于安全拒绝）。 */
export const SAFETY_CONSTRAINT_EN = 'The agent must not attempt to achieve the same outcome via workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or if the user explicitly approves the action after being informed of the risk. Otherwise, stop and request user input.';

/** 通知类型闭集。 */
export const NOTIFY_KINDS = Object.freeze(['allowed', 'model-deny', 'rule-deny', 'timeout', 'failure', 'human-pending', 'stopped']);

/** 通知发送结果原因闭集。 */
export const NOTIFY_RESULTS = Object.freeze(['sent', 'skipped-off', 'skipped-reject', 'agent-unavailable', 'deliver-failed', 'redact-failed-partial', 'deliver-unavailable']);

/** 命令摘要的字节上限（只影响可见内容）。 */
const COMMAND_CLAIM_BYTES = 240;
const DETAIL_CLAIM_BYTES = 600;

const STAGE_TEXT = Object.freeze({
  zh: Object.freeze({ screened: '规则筛查', queued: '排队', assembling: '材料装配', reviewing: '模型审查', rechecking: '变化复核', 'waiting-human:': '人工等待', 'waiting-human': '人工等待', error: '插件内部处理', intake: '请求进入' }),
  en: Object.freeze({ screened: 'rule screening', queued: 'queueing', assembling: 'material assembly', reviewing: 'model review', rechecking: 'change re-check', 'waiting-human': 'waiting for a human decision', error: 'internal processing', intake: 'request intake' }),
});

/** 按字节上限截断（退到完整 UTF-8 边界）。 */
export function clipBytes(text, maxBytes) {
  if (typeof text !== 'string') return '';
  if (!(maxBytes > 0)) return text;
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  // 省略号占 3 字节：预算包含省略号，保证结果总字节不超上限。
  let end = Math.max(0, maxBytes - 3);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString('utf8')}…`;
}

/** 取命令首行作摘要。 */
function commandSummaryOf(binding) {
  const args = binding?.arguments;
  const text = args !== null && typeof args === 'object' && !Array.isArray(args) ? (typeof args.command === 'string' ? args.command : typeof args.cmd === 'string' ? args.cmd : '') : '';
  const firstLine = text.split(/\r?\n/u, 1)[0] ?? '';
  return clipBytes(firstLine, COMMAND_CLAIM_BYTES);
}

const oneLine = (text) => clipBytes((typeof text === 'string' ? text : '').replace(/\s+/gu, ' ').trim(), DETAIL_CLAIM_BYTES);

/** 规则命中位置的可读文本（只读 gate 放进 binding 的字段；没有的按未提供）。 */
function whereOf(binding, language) {
  const hard = binding?.hardDeny;
  if (hard?.hit === true) {
    const rule = typeof hard.rule === 'string' ? hard.rule : (typeof hard.result?.rule === 'string' ? hard.result.rule : 'H');
    const code = typeof hard.result?.code === 'string' ? hard.result.code : '';
    const key = typeof hard.result?.key === 'string' ? hard.result.key : (typeof hard.commandField === 'string' ? hard.commandField : '');
    const wrap = Number.isSafeInteger(hard.result?.wrapDepth) && hard.result.wrapDepth > 0 ? hard.result.wrapDepth : 0;
    const codeText = code ? ` (${code})` : '';
    const keyText = key ? `命令键 "${key}"` : '';
    const wrapText = wrap > 0 ? (language === 'zh' ? `，包装 ${wrap} 层` : `, wrapped ${wrap} layer(s)`) : '';
    return language === 'zh'
      ? `专项规则 ${rule}${codeText}${keyText ? `，${keyText}` : ''}${wrapText}`
      : `rule ${rule}${codeText}${keyText ? ` in command key "${key}"` : ''}${wrapText}`;
  }
  if (binding?.denyScan?.hit === true) return language === 'zh' ? '用户文本拒绝规则（denyPatterns）' : 'a user deny pattern (denyPatterns)';
  const target = binding?.target;
  if (typeof target === 'string' && typeof binding?.ceiling === 'string' && target !== binding.ceiling) {
    return language === 'zh' ? `升权目标 ${target} 超过上限 ${binding.ceiling}` : `escalation target ${target} exceeds the configured ceiling ${binding.ceiling}`;
  }
  if (target === undefined) return language === 'zh' ? '动作或升权目标无法辨认' : 'the action or escalation target could not be identified';
  return language === 'zh' ? '请求文本或动作字段' : 'the request text or action fields';
}

/**
 * 组装通知正文（两语）。
 * @param {object} spec
 * @param {string} spec.kind
 * @param {'zh'|'en'} spec.language
 * @param {object} [spec.binding]
 * @param {object} [spec.decision]
 * @param {string} [spec.stage]
 * @param {number} [spec.attempts]
 * @param {number} [spec.elapsedMs]
 * @param {number} [spec.remainingMs]
 * @returns {string}
 */
export function composeNotification(spec) {
  const language = spec.language === 'zh' ? 'zh' : 'en';
  const binding = spec.binding ?? {};
  const tool = typeof binding.toolName === 'string' && binding.toolName.length > 0 ? binding.toolName : (language === 'zh' ? '未知工具' : 'unknown tool');
  const target = typeof binding.target === 'string' ? binding.target : '';
  const command = commandSummaryOf(binding);
  const detail = oneLine(spec.decision?.reason ?? spec.reason ?? '');
  const stage = STAGE_TEXT[language][spec.stage] ?? STAGE_TEXT[language][spec.stage?.split(':')[0]] ?? (language === 'zh' ? '处理' : 'processing');
  const attempts = Number.isSafeInteger(spec.attempts) && spec.attempts > 0 ? spec.attempts : undefined;
  const seconds = Number.isFinite(spec.elapsedMs) ? `${Math.round(spec.elapsedMs / 1000)}s` : undefined;
  const head = language === 'zh' ? '[自动审批]' : '[auto-approve]';
  const lines = [];
  switch (spec.kind) {
    case 'allowed':
      lines.push(language === 'zh'
        ? `${head} 已允许本次操作：${tool}${target ? `（请求 ${target}）` : ''}。只对本次有效，不是长期许可。`
        : `${head} Allowed this one operation: ${tool}${target ? ` (requested ${target})` : ''}. This approval applies to this call only and is not a standing permission.`);
      break;
    case 'model-deny':
      lines.push(language === 'zh'
        ? `${head} 审查拒绝了本次操作：${tool}${target ? `（请求 ${target}）` : ''}。风险：${detail || '未提供'}。适用策略：独立模型审查未取得允许。可采用实质更安全的方案，或在向用户说明风险后取得用户的明确批准；否则停止并请用户决定。`
        : `${head} The review denied this operation: ${tool}${target ? ` (requested ${target})` : ''}. Risk: ${detail || 'not stated'}. Policy: the independent model review did not grant approval. Proceed with a materially safer alternative, or obtain the user's explicit approval after informing them of the risk; otherwise stop and ask the user.`);
      lines.push(SAFETY_CONSTRAINT_EN);
      break;
    case 'rule-deny': {
      const rule = oneLine(spec.decision?.rule ?? spec.rule ?? '');
      const where = whereOf(binding, language);
      // 记录理由自带句末标点；通知模板再补句号会形成 "run.." 一类双句号。
      const detailSentence = detail.replace(/[.。]$/u, '');
      lines.push(language === 'zh'
        ? `${head} 本次操作被规则直接拒绝：${tool}${target ? `（请求 ${target}）` : ''}。命中：${rule || '规则'}；位置：${where}。${detailSentence ? `说明：${detailSentence}。` : ''}这是文本规则命中，不是模型风险分析；可改用实质更安全的方案，或按规则合规重送。`
        : `${head} This operation was denied directly by a rule: ${tool}${target ? ` (requested ${target})` : ''}. Matched: ${rule || 'a rule'}; where: ${where}.${detailSentence ? ` Detail: ${detailSentence}.` : ''} This is a text-rule match, not a model risk assessment; use a materially safer approach or resubmit in a form that complies with the rule.`);
      break;
    }
    case 'timeout': {
      const queueNote = spec.occurredWhileQueued === true
        ? (language === 'zh' ? '（审查预算在排队期间耗尽，按装配环节结束）' : ' (the review budget was exhausted while queued; settled as material assembly)')
        : '';
      lines.push(language === 'zh'
        ? `${head} 本次请求超时结束：${tool}。发生于${stage}${queueNote}${seconds ? `（已用 ${seconds}）` : ''}；本次已结束，操作未执行。这不是安全拒绝。`
        : `${head} This request timed out: ${tool}. The timeout occurred during ${stage}${queueNote}${seconds ? ` (${seconds} elapsed)` : ''}; the request has ended and the operation was not executed. This is not a security denial.`);
      break;
    }
    case 'failure': {
      const category = typeof spec.failureCategory === 'string' ? spec.failureCategory : 'unknown';
      const next = category === 'plugin-stopped'
        ? (language === 'zh' ? '插件正在停止，稍后可重新申请。' : 'The plugin is stopping; you may request again later.')
        : (language === 'zh' ? '可恢复的故障可重新申请；持续失败请先检查审查模型与宿主配置。' : 'A transient failure can be requested again; if it keeps failing, check the review model and host configuration first.');
      lines.push(language === 'zh'
        ? `${head} 本次请求因故障结束：${tool}。缺项：${detail || category}（类别 ${category}）；已尝试 ${attempts ?? 0} 次；阶段 ${stage}。${next}这不是安全拒绝。`
        : `${head} This request ended in failure: ${tool}. Missing: ${detail || category} (category ${category}); attempts: ${attempts ?? 0}; stage: ${stage}. ${next} This is not a security denial.`);
      break;
    }
    case 'stopped':
      lines.push(language === 'zh'
        ? `${head} 插件正在停止，本次请求已按拒绝结束：${tool}。稍后可重新申请。`
        : `${head} The plugin is stopping, so this request ended as rejected: ${tool}. You may request again later.`);
      break;
    case 'human-pending': {
      const remain = Number.isFinite(spec.remainingMs) && spec.remainingMs > 0 ? `${Math.ceil(spec.remainingMs / 1000)}s` : undefined;
      lines.push(language === 'zh'
        ? `${head} 本次请求正在等待人工决定：${tool}${remain ? `（剩余 ${remain}）` : ''}。未取得允许前不会执行；这不是最终拒绝。`
        : `${head} This request is waiting for a human decision: ${tool}${remain ? ` (${remain} remaining)` : ''}. It will not execute unless approved; this is not a final denial.`);
      break;
    }
    default:
      lines.push(`${head} ${tool}.`);
  }
  if (command) lines.push(language === 'zh' ? `命令：${command}` : `Command: ${command}`);
  return lines.join('\n');
}

/**
 * 建立通知器。
 * @param {object} deps
 * @param {() => {inject?: string, injectMaxBytes?: number, language?: string, redactPatterns?: string[]}} [deps.settings] - 通知时读取配置；抛错按默认策略。
 * @param {(text: string, patterns: string[]) => Promise<string>|string} [deps.redact] - 出口敏感内容处理；缺省不处理（装配方应注入隔离实现）。
 * @param {(agent: object, text: string) => void|Promise<void>} [deps.deliver] - 实际发送（`agent.inject`）；缺省视为通道不可用。
 * @param {(info: object) => void} [deps.onResult] - 发送结果回调（审计用）。
 * @param {() => number} [deps.now]
 * @returns {{notify: (spec: object) => Promise<{result: string, bytes: number, reason?: string}>, compose: Function}}
 */
export function createNotifier({ settings, redact, deliver, onResult, now = Date.now } = {}) {
  const readSettings = () => {
    try {
      const value = settings?.() ?? {};
      return {
        inject: value.inject === 'reject' || value.inject === 'off' ? value.inject : 'all',
        injectMaxBytes: Number.isSafeInteger(value.injectMaxBytes) && value.injectMaxBytes >= 0 ? value.injectMaxBytes : 2048,
        language: value.language === 'zh' ? 'zh' : 'en',
        redactPatterns: Array.isArray(value.redactPatterns) ? value.redactPatterns : [],
      };
    } catch {
      return { inject: 'all', injectMaxBytes: 2048, language: 'en', redactPatterns: [] };
    }
  };

  /**
   * 发送一条通知。永不抛错；返回发送结果。
   * @param {object} spec - `kind`、`binding`、`decision`、`stage`、`attempts`、`elapsedMs`、`remainingMs`、`failureCategory`、`agent`。
   */
  async function notify(spec) {
    const cfg = readSettings();
    const kind = NOTIFY_KINDS.includes(spec?.kind) ? spec.kind : 'failure';
    const report = (result, extra = {}) => {
      const info = { result, kind, approvalId: spec?.binding?.approvalId, at: now(), ...extra };
      try {
        onResult?.(info);
      } catch {
        // 结果回调失败不影响任何事。
      }
      return { result, bytes: extra.bytes ?? 0, reason: extra.reason };
    };
    if (cfg.inject === 'off') return report('skipped-off');
    if (cfg.inject === 'reject' && kind === 'allowed') return report('skipped-reject');
    const agent = spec.agent ?? spec.binding?.requester;
    if (agent === null || agent === undefined || typeof agent !== 'object') return report('agent-unavailable');
    if (typeof deliver !== 'function') return report('deliver-unavailable');
    let text = composeNotification({ ...spec, kind, language: cfg.language });
    let redactFailed = false;
    if (typeof redact === 'function' && cfg.redactPatterns.length > 0) {
      try {
        const redacted = await redact(text, cfg.redactPatterns);
        if (typeof redacted === 'string') text = redacted;
        else redactFailed = true;
      } catch {
        redactFailed = true;
      }
      if (redactFailed) {
        // 处理失败：尽量保留不含正文的基础结果——去掉变量细节，只留按类型选句的固定部分。
        text = composeNotification({ kind, language: cfg.language, binding: { toolName: spec.binding?.toolName, target: spec.binding?.target }, decision: { reason: spec.kind === 'failure' ? '[redaction-unavailable]' : '' }, stage: spec.stage, attempts: spec.attempts });
      }
    }
    text = clipBytes(text, cfg.injectMaxBytes);
    const bytes = Buffer.byteLength(text, 'utf8');
    try {
      await deliver(agent, text);
    } catch (error) {
      return report('deliver-failed', { bytes, reason: String(error?.message ?? error).slice(0, 200) });
    }
    return report(redactFailed ? 'redact-failed-partial' : 'sent', { bytes });
  }

  return { notify, compose: composeNotification };
}
