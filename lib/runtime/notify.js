/**
 * 执行助手通知（design §7.7、§8.3；需求 §4.3、§6.4.6 通知原文表、§6.4.4 故障处）。
 *
 * 通知走宿主 `req.agent.inject(UserMessage)` 的模型可见上下文通道，来源标为插件，不写自定义会话事件。
 * 内容按 `ui.inject`（`all`／`reject`／`off`，默认 `all`）过滤：`all` 通知允许、拒绝、超时、故障与人工待决；
 * `reject` 不通知允许；`off` 不通知。取消、不接管与人工直接作答不因开关额外通知（调用方不发）。
 *
 * 文案按 `language.agent`（默认 `en`）取两语之一，逐字取自需求定稿句，按类别选句（ISS-608）：
 * - 模型拒绝：原因类别只从模型结论的结构化字段推导（`lib/core/decision-texts.js` 的 `denyCauseOf`），不解析
 *   已拼好的理由文本，也不从单一等级倒推原因。危险（`deny`+`critical`）用安全拒绝句并附英文约束；授权不足
 *   （`high` 风险配 `low`／`unknown` 授权）分别说明风险与授权缺口，不附安全约束；已有禁止需要结构化的撤销
 *   事实，新核心目前没有产出这种字段，只能由调用方以 `prohibitedScope` 明确给出；理由无法可靠分类时复用审批卡
 *   的中立拒绝句，把模型理由作数据；什么都没给时写明没有说明原因。
 * - 超时与故障：按 `failureCategory`／`failureCode` 选用通知表的具体句（排队、队列已满、审查时限、模型目录、
 *   登录、窗口、调用失败等）；原因无法识别时写「原因未知」。随附故障定位事实（ISS-606）：本次限制的真实字段、
 *   当时生效的上限、本次用量、来源与缺失项，并指出先检查哪个设置；不自动保存、不重试。
 * - 缺资料（变化复核不完整／失败）：「无法核实{fact}」的 `{fact}` 与「可从{source}继续核对」的 `{source}` 由审查
 *   端口随结论给出的结构化缺项与续核位置按请求语言取词（`lib/core/decision-texts.js`），说明缺的是哪一类事实、
 *   来自哪个会话；只有确实还有未查范围时才输出继续句；没有结构化缺项时退回通用句（需求 §4.3、§6.4.6
 *   「缺证／仍有可用读取」行）。
 * - 规则命中、自动允许、人工待决、插件停止各用定稿句；规则命中不套安全拒绝的英文约束。
 *
 * 语言时点（ISS-513；需求 §6.4.6「使用请求进入时的 language.agent」）：调用方把请求进入时的 `language.agent`
 * 快照放进 `spec.language`，本条申请的待决通知与结算通知都用它，申请期间改全局语言不换语。
 * `settings()` 里的实时语言只给没有请求上下文的调用方回退。插件自产的超时／故障原因按类别或失败码
 * 从两语表选句，不把记录用 reason 原文（可能与通知不同语）拼进通知；用户、模型与宿主原话经结构化字段带入。
 *
 * 出口处理（design §8.1）：按消费时点的 `context.redactPatterns` 处理 → 按 `injectMaxBytes`（`0` 不裁剪）裁剪 → 发送。
 * 读取配置失败时按默认策略（`all`／2048／`en`）说明故障；通知失败（通道不可用、代理已退出、裁剪、脱敏失败）
 * 只记录，不改变审批结果。
 * @module dsh-approve-for-me/runtime/notify
 */
import { DENY_CAUSES, continueFromText, denyCauseOf, unverifiedFactText } from '../core/decision-texts.js';
import { FAILURE_CATEGORIES } from './stages.js';

/** 需求 §6.4.6「安全拒绝的下一步」的英文原句（只用于安全拒绝；英文只附一次）。 */
export const SAFETY_CONSTRAINT_EN = 'The agent must not attempt to achieve the same outcome via workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or if the user explicitly approves the action after being informed of the risk. Otherwise, stop and request user input.';

/** 同一行的中文说明（中文通知同时提供）。 */
export const SAFETY_CONSTRAINT_ZH = '不要换一种做法实现同一危险操作。请选择实质更安全的方案；策略允许时，可在向用户说明风险后取得明确批准。否则停止并询问用户。';

/** 通知类型闭集。 */
export const NOTIFY_KINDS = Object.freeze(['allowed', 'model-deny', 'rule-deny', 'timeout', 'failure', 'human-pending', 'stopped']);

/** 模型拒绝原因类别闭集（ISS-608；与 `DENY_CAUSES` 同源）。 */
export const NOTIFY_DENY_CAUSES = DENY_CAUSES;

/** 通知发送结果原因闭集。 */
export const NOTIFY_RESULTS = Object.freeze(['sent', 'skipped-off', 'skipped-reject', 'agent-unavailable', 'deliver-failed', 'redact-failed-partial', 'deliver-unavailable']);

/** 命令摘要的字节上限（只影响可见内容）。 */
const COMMAND_CLAIM_BYTES = 240;
const DETAIL_CLAIM_BYTES = 600;

/** 阶段显示名（需求 §6.4.5「阶段」行与 §6.4.6 `{stage}` 占位共用）；键为运行时阶段闭集。 */
const STAGE_TEXT = Object.freeze({
  zh: Object.freeze({ screened: '检查接管条件和规则', queued: '排队', assembling: '准备材料', reviewing: '模型审查', rechecking: '核对变化', 'waiting-human:': '等待人工作答', 'waiting-human': '等待人工作答', passthrough: '由 DSH 处理', settled: '审批结束', error: '发生错误', intake: '收到申请' }),
  en: Object.freeze({ screened: 'Checking eligibility and rules', queued: 'Queued', assembling: 'Preparing material', reviewing: 'Model review', rechecking: 'Checking changes', 'waiting-human': 'Waiting for a manual answer', passthrough: 'Handled by DSH', settled: 'Settled', error: 'Error', intake: 'Received' }),
});

/** 单位显示名（需求 §6.4.2「毫秒、秒、字节和 token 单位」行）；计数没有单位后缀。 */
const UNIT_TEXT = Object.freeze({ zh: Object.freeze({ ms: '毫秒', tokens: 'token' }), en: Object.freeze({ ms: 'ms', tokens: 'tokens' }) });

/** 上限来源显示名（需求 §6.4.2「设置来源已知」行）。 */
const SOURCE_TEXT = Object.freeze({
  zh: Object.freeze({ 'plugin-default': '插件默认值', 'host-config': 'DSH 配置', 'user-setting': '用户设置', 'session-setting': '本会话设置', unknown: '来源未知' }),
  en: Object.freeze({ 'plugin-default': 'Plugin default', 'host-config': 'DSH configuration', 'user-setting': 'User setting', 'session-setting': 'Session setting', unknown: 'Unknown source' }),
});

/**
 * W5 失败码 → 通知表原句（需求 §6.4.6「选模与服务」「调用失败」「服务端能识别时的恢复信息」三行与 §6.4.7
 * 「无法选模」行）。值 `null` 表示该码由类别分支单独处理。
 */
const FAILURE_CODE_TEXT = Object.freeze({
  'no-llm': { zh: 'DSH 没有提供模型服务。', en: 'DSH did not provide a model service.' },
  'catalog-empty': { zh: '模型目录中没有可用模型。', en: 'The model catalog contains no available models.' },
  'unknown-provider': { zh: '所选模型供应商不可用。', en: 'The selected model provider is unavailable.' },
  'model-unresolved': { zh: '目录中找不到所选模型。', en: 'The selected model was not found in the catalog.' },
  'login-missing': { zh: '所选模型服务尚未登录或缺少凭据。', en: 'The selected model service is not signed in or lacks credentials.' },
  'tools-unsupported': { zh: '所选模型不支持本次审查需要的调查工具。', en: 'The selected model does not support the tools needed for this review.' },
  'window-cannot-fit': { zh: '模型窗口不足以容纳本次审查所需的材料和回复。', en: 'The model window cannot fit the material and reply needed for this review.' },
  'model-call-failed': { zh: '模型调用失败。', en: 'The model call failed.' },
  'stream-failure': { zh: '模型调用失败。', en: 'The model call failed.' },
  'parse-invalid': { zh: '模型回复不含有效的审批结论。', en: 'The model reply contains no valid approval decision.' },
  'empty-response': { zh: '模型回复不含有效的审批结论。', en: 'The model reply contains no valid approval decision.' },
  truncated: { zh: '模型回复不含有效的审批结论。', en: 'The model reply contains no valid approval decision.' },
  'missing-finish': { zh: '未收到模型回复的结束标记。', en: 'No end marker was received for the model reply.' },
  'data-after-finish': { zh: '模型回复结束后仍有额外数据。', en: 'Additional data arrived after the model reply ended.' },
  'invalid-tool-arguments': { zh: '模型回复不含有效的审批结论。', en: 'The model reply contains no valid approval decision.' },
  'context-assembly-failed': { zh: '未能准备本次审查所需的输入。', en: 'The input required for this review could not be prepared.' },
  'recheck-incomplete': { zh: '未能核实一项可能改变决定的信息：{fact}', en: 'Information that could change the decision could not be verified: {fact}' },
  'recheck-failed': { zh: '未能核实一项可能改变决定的信息：{fact}。', en: 'Information that could change the decision could not be verified: {fact}.' },
  'context-changed': { zh: '要求已改变，原结论不再适用；本次未能完成重新审查。', en: 'The requirements changed, so the earlier decision no longer applies. A new decision could not be completed for this request.' },
  'model-capacity-wait': { zh: '此模型当前已达到并发上限。', en: 'This model is at its concurrency limit.' },
  'rate-limit-wait-exceeded': { zh: '供应商要求的等待时间超过剩余审查时间。', en: "The provider's requested wait exceeds the remaining review time." },
  'provider-wait-unavailable': { zh: '供应商未给出可核实的等待时间。', en: 'The provider did not supply a verifiable wait duration.' },
  'reviewer-config-invalid': { zh: '审查配置无效：{field}', en: 'The review setting is invalid: {field}' },
  'unparsable-model-reference': { zh: '模型引用必须同时包含供应商和模型 ID。', en: 'A model reference needs both a provider and a model ID.' },
  'duplicate-parent-rule': { zh: '多个规则匹配同一条件，无法选择审查模型。', en: 'Several rules match the same condition. A review model cannot be selected.' },
  'global-model-unavailable': { zh: '默认审查模型不可用，本次没有其他可用模型。', en: 'The default review model is unavailable and no other model can be used for this request.' },
  'execution-model-unavailable': { zh: '无法用执行助手当前的模型发起独立审查。', en: "A separate review call could not be made with the assistant's current model." },
  'no-model-configured': { zh: '尚未配置可用的审查模型。', en: 'No usable review model is configured.' },
  'reviewer-not-wired': { zh: '模型调用失败。', en: 'The model call failed.' },
});

/**
 * 失败类别 → 通知表原句（ISS-513）。没有具体失败码可选句时按类别给一句同语的原因，不把记录用的
 * `decision.reason` 原文回显进通知——它是 gate 拼好的外框加端口原因，可能与本条通知不同语。
 * 覆盖 `FAILURE_CATEGORIES` 里除 `review-failed`（审查端口自带两语失败码句，经 `failureCode` 选句）、
 * `plugin-stopped` 与 `unknown`（`failureLines` 单独处理）之外的全部类别；键集合由测试与闭集对账。
 */
const FAILURE_CATEGORY_TEXT = Object.freeze({
  'queue-timeout': { zh: '排队等待超时，未进入模型审查。', en: 'The queue wait timed out before model review.' },
  'queue-full': { zh: '队列已满，未进入模型审查。', en: 'The queue was full; the request did not reach model review.' },
  'review-budget': { zh: '总审查时限已用完，未取得结论。', en: 'The total review time ran out without a decision.' },
  'assemble-timeout': { zh: '准备审查材料超时，未取得结论。', en: 'Preparing the review material timed out without a decision.' },
  'review-timeout': { zh: '模型审查超时，未取得结论。', en: 'Model review timed out without a decision.' },
  'human-timeout': { zh: '等待人工决定超时，未取得允许。', en: 'The wait for a human decision timed out; no approval was obtained.' },
  'human-unavailable': { zh: '人工通道不可用，未取得允许。', en: 'No human channel was available; no approval was obtained.' },
  'assemble-failed': { zh: '准备审查材料时出错', en: 'The review material could not be prepared' },
  'internal-error': { zh: '插件内部错误', en: 'A plugin-internal error occurred' },
  'invalid-verdict': { zh: '审查结论无效', en: 'The review decision was invalid' },
});

/** 通知表里的失败类别键（供测试与 `FAILURE_CATEGORIES` 对账）。 */
export const NOTIFY_FAILURE_CATEGORIES = Object.freeze(Object.keys(FAILURE_CATEGORY_TEXT));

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

/**
 * 缺资料通知占位的取词：调用方已拼好的字符串原样使用；审查端口的结构化缺项／续核位置按请求语言从两语表取词
 * （`decision-texts.js`）。两者都没有时返回空串，由调用方决定兜底句或不输出继续句。
 */
const placeholderText = (value, language, render) => (typeof value === 'string' ? oneLine(value) : render(language, value));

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

/** 去掉定稿句自带的句末标点，嵌入 `{reason}`／`{fact}` 等占位时不形成双句号。 */
const stripEnd = (text) => text.replace(/[.。]+$/u, '').trim();

/** 首字母大写（英文 `{stage}` 位于句首时）。 */
const capitalize = (text) => (text.length > 0 ? text[0].toUpperCase() + text.slice(1) : text);

/** 数值带单位的显示（单位随值；计数没有单位后缀）；取不到时返回 `undefined`。 */
function quantityText(value, unit, language) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const label = UNIT_TEXT[language][unit];
  if (label === undefined) return String(value);
  return language === 'zh' ? `${value} ${label}` : `${value} ${label}`;
}

/**
 * 故障定位事实的文本行（ISS-606；需求 §6.4.4「故障处」行）。只在调用方给了 `limit` 事实时输出：
 * 有字段写「本次限制」；上限与用量有值带单位、没有值写对应缺失句；插件字段的来源写出来（含「来源未知」）。
 * @returns {string[]}
 */
function limitLines(limit, language) {
  if (limit === null || limit === undefined || typeof limit !== 'object') return [];
  // 没有对应上限的故障（adjustable='none' 且无字段、值、用量、缺失项）不写“未记录上限”，不暗示存在一个可调限制。
  const hasFact = typeof limit.field === 'string' || limit.value !== null && limit.value !== undefined
    || limit.usage !== null && limit.usage !== undefined || (Array.isArray(limit.missing) && limit.missing.length > 0);
  if (limit.adjustable === 'none' && hasFact !== true) return [];
  const zh = language === 'zh';
  const lines = [];
  if (typeof limit.field === 'string' && limit.field.length > 0) {
    const row = typeof limit.fieldRow === 'string' && limit.fieldRow.length > 0 ? (zh ? `（${limit.fieldRow}）` : ` (${limit.fieldRow})`) : '';
    lines.push(zh ? `本次限制：${limit.field}${row}` : `Limit for this request: ${limit.field}${row}`);
  }
  const value = quantityText(limit.value, limit.unit, language);
  lines.push(value === undefined
    ? (zh ? '未记录当时的上限。' : 'The limit in effect was not recorded.')
    : (zh ? `当时生效的上限：${value}` : `Limit in effect: ${value}`));
  const usage = quantityText(limit.usage, limit.usageUnit, language);
  lines.push(usage === undefined
    ? (zh ? '本次用量未知。' : 'Usage for this request is unknown.')
    : (zh ? `本次用量：${usage}` : `Usage for this request: ${usage}`));
  if (limit.adjustable === 'plugin') {
    const source = SOURCE_TEXT[language][limit.source] ?? SOURCE_TEXT[language].unknown;
    lines.push(zh ? `上限来源：${source}。` : `Limit source: ${source}.`);
  }
  return lines;
}

/** 故障后的下一步（需求 §6.4.6「处置」行）：插件字段先检查该设置；服务侧限制说明不能在插件中修改；其余等故障消除。 */
function nextStepLines(limit, language) {
  const zh = language === 'zh';
  if (limit !== null && limit !== undefined && typeof limit === 'object') {
    if (limit.adjustable === 'service') return [zh ? '此限制由模型服务决定，不能在插件中修改。' : 'This model service sets this limit. It cannot be changed in the plugin.'];
    if (limit.adjustable === 'plugin' && typeof limit.field === 'string' && limit.field.length > 0) {
      return [zh ? `请先检查「${limit.field}」，再重新申请。` : `Check "${limit.field}" before submitting a new request.`];
    }
  }
  return [zh ? '故障消除后可重新申请。' : 'You can submit a new request after the failure is resolved.'];
}

/**
 * 模型拒绝通知（ISS-608）。原因类别由调用方以 `spec.cause` 给出，或从 `spec.conclusion` 的结构化字段推导；
 * 两者都没有时按「没有说明原因」处理，不从 `decision.reason` 的文本猜原因。
 * @returns {{cause: string, lines: string[]}}
 */
function modelDenyLines(spec, language, action, tool, target) {
  const zh = language === 'zh';
  const conclusion = spec.conclusion ?? {};
  const prohibitedScope = typeof (conclusion.prohibitedScope ?? spec.prohibitedScope) === 'string'
    ? (conclusion.prohibitedScope ?? spec.prohibitedScope).trim()
    : '';
  const cause = DENY_CAUSES.includes(spec.cause) ? spec.cause : denyCauseOf({ ...conclusion, prohibitedScope });
  const rationale = oneLine(conclusion.rationale);
  const risk = typeof conclusion.risk === 'string' && conclusion.risk.length > 0 ? conclusion.risk : (typeof spec.risk === 'string' ? spec.risk : '');
  // `{risk}` 只填风险等级（requirements §6.4.6 第 609 行）：模型给的 rationale 不是等级，
  // 不塞进该槽位（否则出现“风险：<理由>。。”且等级丢失）；空白/非法等级一律按未提供，
  // 不把原始枚举或带句号的自由文本拼进句中。
  const RISK_TEXT = {
    zh: { low: '低', medium: '中', high: '高', critical: '严重' },
    en: { low: 'Low', medium: 'Medium', high: 'High', critical: 'Critical' },
  };
  const riskValue = oneLine(risk);
  const riskText = Object.hasOwn(RISK_TEXT[language], riskValue)
    ? RISK_TEXT[language][riskValue]
    : (zh ? '未提供' : 'not provided');
  const scopeText = oneLine(conclusion.scope ?? spec.scope);
  const actionScope = zh
    ? `本次操作（${tool}${target ? `，请求 ${target}` : ''}）`
    : `this action (${tool}${target ? `, requested ${target}` : ''})`;
  const lines = [];
  if (cause === 'risk') {
    lines.push(zh ? `审查模型拒绝了 ${action}。风险：${riskText}。` : `The review model denied ${action}. Risk: ${riskText}.`);
    // 适用策略：随包策略实际加载时点名；未加载时按通知表「随包策略不可用」句说明只按基础风险分级。
    lines.push(conclusion.policyLoaded === true
      ? (zh ? '适用策略：随包策略（六类）。' : 'Applicable policy: the bundled policy (six categories).')
      : (zh ? '随包策略不可用，本次仅按基础风险分级审查。' : 'The bundled policy is unavailable. This review used only the base risk grading.'));
    if (rationale.length === 0) lines.push(zh ? '模型没有提供判断理由。' : 'The model did not supply a rationale.');
    // 安全拒绝的下一步（需求 §6.4.6「安全拒绝的下一步」行）：中文通知给中文说明，§4.3 要求的英文原句只附一次。
    if (zh) lines.push(SAFETY_CONSTRAINT_ZH);
    lines.push(SAFETY_CONSTRAINT_EN);
  } else if (cause === 'authorization') {
    // 风险和授权问题同时存在时分别说明（需求 §4.3）；`{scope}` 取实际未覆盖的目标或副作用。
    lines.push(zh ? `审查模型拒绝了 ${action}。风险：${riskText}。` : `The review model denied ${action}. Risk: ${riskText}.`);
    lines.push(zh
      ? `现有授权没有覆盖${scopeText || actionScope}。请先继续已获准的工作；需要这一步时，请用户确认这个范围。`
      : `Existing authorization does not cover ${scopeText || actionScope}. Continue work that is already authorized; if this step is necessary, ask the user to confirm its scope.`);
  } else if (cause === 'prohibited') {
    // 只有结构化的撤销／禁止范围才选这句；没有事实时不从理由文本猜“用户已禁止”。
    lines.push(zh
      ? `用户已禁止或撤销${scopeText || prohibitedScope || actionScope}，不要执行这项操作。`
      : `The user prohibited or withdrew permission for ${scopeText || prohibitedScope || actionScope}. Do not perform this action.`);
  } else if (cause === 'unclassified' && rationale.length > 0) {
    lines.push(zh ? `模型未允许这项操作。理由：${rationale}。` : `The model did not approve this action. Reason: ${rationale}.`);
  } else {
    lines.push(zh ? '模型未允许这项操作，但没有说明原因。' : 'The model did not approve this action and gave no reason.');
  }
  return { cause, lines };
}

/**
 * 超时通知（需求 §6.4.6「状态」行的 `{stage}超时` 句，排队与装配另有 §6.4.4／§6.4.7 的具体句）。
 * @returns {string[]}
 */
function timeoutLines(spec, language, stage) {
  const zh = language === 'zh';
  const category = spec.failureCategory;
  const stageName = capitalize(STAGE_TEXT[language][category === 'human-timeout' ? 'waiting-human' : stage] ?? stage);
  const timedOut = zh ? `${stageName}超时，本次申请已结束。` : `${stageName} timed out. This request has ended.`;
  if (category === 'queue-full') return [zh ? '队列已满，本次申请未进入模型审查。' : 'The queue is full. This request did not reach model review.'];
  if (category === 'queue-timeout' && spec.noQueue === true) {
    return [zh ? '申请不能立即开始，当前设置不允许排队。' : 'The request could not start immediately and queueing is disabled.'];
  }
  if (category === 'assemble-timeout') {
    if (spec.occurredWhileQueued === true) {
      return [
        zh ? '等待审查期间用完了总时限。' : 'The review time limit expired while the request was queued.',
        capitalize(zh ? '准备材料超时，本次申请已结束。' : `${STAGE_TEXT.en.assembling} timed out. This request has ended.`),
      ];
    }
    if (spec.expiredBeforeQueue === true || category === 'review-budget' || spec.stage === 'screened') {
      return [zh ? '准备材料前，总审查时限已经用完。' : 'The total review time expired before material preparation.'];
    }
    return [timedOut];
  }
  if (category === 'review-budget' || spec.stage === 'screened') {
    return [zh ? '准备材料前，总审查时限已经用完。' : 'The total review time expired before material preparation.'];
  }
  return [timedOut];
}

/**
 * 故障通知（需求 §6.4.6「状态」行的 `{stage}未能完成` 句；`{reason}` 按失败码选具体句，没有失败码时按失败类别
 * 选句，两者都认不出才用实际理由）。资料不足（变化复核不完整／失败）用「无法核实{fact}，本次未自动允许。」；
 * 原因不明用「未取得可用的审查结论，原因未知。」；两者都不冒充可恢复故障。
 * @returns {string[]}
 */
function failureLines(spec, language, stage, detail) {
  const zh = language === 'zh';
  const category = spec.failureCategory;
  const stageName = capitalize(STAGE_TEXT[language][stage] ?? stage);
  if (category === 'plugin-stopped') return [zh ? '插件已停止，本次未取得允许。' : 'The plugin stopped; no approval was obtained.'];
  if (category === 'unknown') {
    return [zh ? '未取得可用的审查结论，原因未知。' : 'No usable review decision was obtained. The cause is unknown.'];
  }
  const code = typeof spec.failureCode === 'string' ? spec.failureCode : '';
  // 缺资料（ISS-608）：说明还缺什么，不写成动作危险或用户拒绝（需求 §4.3、§6.4.6「授权明确不覆盖／缺证」行）。
  if (code === 'recheck-incomplete' || code === 'recheck-failed') {
    const fact = placeholderText(spec.unverifiedFact, language, unverifiedFactText) || (zh ? '本次操作所需的事实' : 'a fact needed for this action');
    // `{fact}` 在英文模板里位于句首，首字母大写；中文模板直接嵌入。
    return [zh ? `无法核实${fact}，本次未自动允许。` : `${capitalize(fact)} could not be verified. This request was not automatically approved.`];
  }
  const template = FAILURE_CODE_TEXT[code];
  const categoryTemplate = FAILURE_CATEGORY_TEXT[category];
  let reason;
  if (code === 'reviewer-config-invalid') {
    const field = typeof spec.limit?.field === 'string' && spec.limit.field.length > 0 ? spec.limit.field : '';
    reason = template[language].replace('{field}', field || (zh ? '未记录字段' : 'field not recorded'));
  } else if (template !== undefined) {
    reason = template[language].replace('{fact}', stripEnd(detail));
  } else if (categoryTemplate !== undefined) {
    // 插件自产的类别原因按两语句呈现（ISS-513）：记录里的 reason 是 gate 拼好的外框加端口原因，
    // 只进记录与审计，不回显进通知，避免另一种语言的原文混进本条通知。
    reason = categoryTemplate[language];
  } else {
    reason = stripEnd(detail) || (zh ? '原因未知' : 'the cause is unknown');
  }
  const lines = [zh ? `${stageName}未能完成：${stripEnd(reason)}。本次申请已结束。` : `${stageName} could not finish: ${stripEnd(reason)}. This request has ended.`];
  return lines;
}

/**
 * 组装通知正文（两语）。
 * @param {object} spec
 * @param {string} spec.kind
 * @param {'zh'|'en'} [spec.language] - 请求进入时的 `language.agent` 快照（调用方随请求带入）；缺省时由通知器
 *   用 `settings()` 的实时语言回退，只适合没有请求上下文的调用方（ISS-513）。
 * @param {object} [spec.binding]
 * @param {object} [spec.decision]
 * @param {string} [spec.stage]
 * @param {number} [spec.attempts]
 * @param {number} [spec.elapsedMs]
 * @param {number} [spec.remainingMs]
 * @param {string} [spec.failureCategory]
 * @param {string} [spec.failureCode] - W5 失败码，决定故障的具体句。
 * @param {boolean} [spec.occurredWhileQueued]
 * @param {boolean} [spec.expiredBeforeQueue]
 * @param {boolean} [spec.noQueue]
 * @param {object} [spec.conclusion] - 模型结论的结构化字段（`risk`、`authorization`、`rationale`、`riskSource`、
 *   `authorizationSource`、`policyLoaded`、`prohibitedScope`、`scope` 等），模型拒绝时据此推导原因类别。
 * @param {string} [spec.cause] - 调用方已推导的拒绝原因类别（`DENY_CAUSES` 之一）；缺省从 `conclusion` 推导。
 * @param {string} [spec.prohibitedScope] - 结构化撤销事实点名的范围；只有明确给出时才选「已禁止或撤销」句。
 * @param {object|object[]|string} [spec.unverifiedFact] - 缺资料通知里没能核实的事实（`recheck-incomplete`／`recheck-failed`）：
 *   审查端口的结构化缺项 `{ role, kind, sessionId?, sourceRole? }`（或其数组）按请求语言取词；已拼好的字符串原样使用；
 *   缺省退回通用句。
 * @param {object|object[]|string} [spec.continueFrom] - 仍可继续核对的位置：结构化 `{ sessionId, sourceRole?, fromSeq, toSeq }`
 *   （或其数组）按请求语言取词，字符串原样使用；没有时不输出继续句。
 * @param {object} [spec.limit] - 故障定位事实（`stages.js` 的 `limitFactOf`）。
 * @returns {string}
 */
export function composeNotification(spec) {
  const language = spec.language === 'zh' ? 'zh' : 'en';
  const binding = spec.binding ?? {};
  const tool = typeof binding.toolName === 'string' && binding.toolName.length > 0 ? binding.toolName : (language === 'zh' ? '未知工具' : 'unknown tool');
  const target = typeof binding.target === 'string' ? binding.target : '';
  const command = commandSummaryOf(binding);
  const action = `${tool}${target ? (language === 'zh' ? `（请求 ${target}）` : ` (requested ${target})`) : ''}`;
  const detail = oneLine(spec.decision?.reason ?? spec.reason ?? '');
  const stage = STAGE_TEXT[language][spec.stage] ?? STAGE_TEXT[language][spec.stage?.split(':')[0]] ?? (language === 'zh' ? '处理' : 'processing');
  const head = language === 'zh' ? '[自动审批]' : '[auto-approve]';
  const zh = language === 'zh';
  const lines = [];
  switch (spec.kind) {
    case 'allowed':
      lines.push(zh ? `${head} 本次已允许：${action}。可以继续执行。` : `${head} Approved for this call: ${action}. You can proceed.`);
      break;
    case 'model-deny': {
      const denied = modelDenyLines(spec, language, action, tool, target);
      // 英文安全原句只附一次且不加前缀（需求 §6.4.6「安全拒绝的下一步」行；§4.3 指定英文只附一次）。
      for (const line of denied.lines) lines.push(line === SAFETY_CONSTRAINT_EN ? line : `${head} ${line}`);
      break;
    }
    case 'rule-deny': {
      const rule = oneLine(spec.decision?.rule ?? spec.rule ?? '');
      const where = whereOf(binding, language);
      // 记录理由自带句末标点；通知模板再补句号会形成 "run.." 一类双句号。
      const detailSentence = detail.replace(/[.。]$/u, '');
      lines.push(zh
        ? `${head} 本次操作被规则直接拒绝：${tool}${target ? `（请求 ${target}）` : ''}。命中：${rule || '规则'}；位置：${where}。${detailSentence ? `说明：${detailSentence}。` : ''}这是文本规则命中，不是模型风险分析；可改用实质更安全的方案，或按规则合规重送。`
        : `${head} This operation was denied directly by a rule: ${tool}${target ? ` (requested ${target})` : ''}. Matched: ${rule || 'a rule'}; where: ${where}.${detailSentence ? ` Detail: ${detailSentence}.` : ''} This is a text-rule match, not a model risk assessment; use a materially safer approach or resubmit in a form that complies with the rule.`);
      break;
    }
    case 'timeout':
      for (const line of timeoutLines(spec, language, stage)) lines.push(`${head} ${line}`);
      break;
    case 'failure':
      for (const line of failureLines(spec, language, stage, detail)) lines.push(`${head} ${line}`);
      break;
    case 'stopped':
      lines.push(zh ? `${head} 插件已停止，本次未取得允许。` : `${head} The plugin stopped; no approval was obtained.`);
      break;
    case 'human-pending':
      lines.push(zh ? `${head} ${action} 正在等待人工决定。` : `${head} ${action} is waiting for a manual decision.`);
      break;
    default:
      lines.push(`${head} ${action}.`);
  }
  // 故障定位事实与下一步（ISS-606）：超时与故障通知随附；插件停止与人工待决不附。
  if (spec.kind === 'timeout' || spec.kind === 'failure') {
    for (const line of limitLines(spec.limit, language)) lines.push(line);
    const code = typeof spec.failureCode === 'string' ? spec.failureCode : '';
    const missingFact = spec.kind === 'failure' && (code === 'recheck-incomplete' || code === 'recheck-failed');
    const unknownCause = spec.kind === 'failure' && spec.failureCategory === 'unknown';
    if (missingFact) {
      // 缺资料：只有确实还有调查途径时才说从哪继续（需求 §6.4.6「缺证／仍有可用读取」行）；没有未查范围就不输出这句。
      const from = placeholderText(spec.continueFrom, language, continueFromText);
      if (from.length > 0) lines.push(zh ? `可从${from}继续核对。` : `You can continue checking ${from}.`);
    } else if (!unknownCause) {
      for (const line of nextStepLines(spec.limit, language)) lines.push(line);
    }
  }
  if (command) lines.push(zh ? `命令：${command}` : `Command: ${command}`);
  return lines.join('\n');
}

/**
 * 建立通知器。
 * @param {object} deps
 * @param {() => {inject?: string, injectMaxBytes?: number, language?: string, redactPatterns?: string[]}} [deps.settings] - 发送时读取配置；
 *   其中 `language` 只在规格不带 `spec.language` 时作为回退（无请求上下文的调用方），抛错按默认策略。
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
   * @param {object} spec - `kind`、`language`（请求进入时的 `language.agent`）、`binding`、`decision`、`stage`、`attempts`、
   *   `elapsedMs`、`remainingMs`、`failureCategory`、`failureCode`、`conclusion`、`cause`、`unverifiedFact`、`continueFrom`、`limit`、`agent`。
   */
  async function notify(spec) {
    const cfg = readSettings();
    // 语言时点（ISS-513；需求 §6.4.6）：规格带请求进入时的快照就用它，本次申请期间改全局语言不换语；
    // 只有没带快照的调用方才用 `settings()` 的实时语言。
    const language = spec?.language === 'zh' || spec?.language === 'en' ? spec.language : cfg.language;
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
    let text = composeNotification({ ...spec, kind, language });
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
        // 处理失败：尽量保留不含正文的基础结果——去掉变量细节（理由、模型结论、故障事实），只留按类型选句的固定部分。
        text = composeNotification({
          kind,
          language,
          binding: { toolName: spec.binding?.toolName, target: spec.binding?.target },
          decision: { reason: spec.kind === 'failure' ? '[redaction-unavailable]' : '' },
          stage: spec.stage,
          attempts: spec.attempts,
          failureCategory: spec.failureCategory,
          failureCode: spec.failureCode === 'reviewer-config-invalid' ? undefined : spec.failureCode,
          occurredWhileQueued: spec.occurredWhileQueued,
          expiredBeforeQueue: spec.expiredBeforeQueue,
          noQueue: spec.noQueue,
          // 模型拒绝的原因类别是结构化判断，不含正文；理由与具体字段不带入降级文本。
          cause: spec.cause ?? (spec.conclusion === undefined ? undefined : denyCauseOf({ ...spec.conclusion, rationale: '' })),
        });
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
