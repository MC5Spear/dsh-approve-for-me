/**
 * 执行助手通知（design §7.7、§8.3；需求 §4.3、§6.4.6 通知原文表、§6.4.4 故障处）。
 *
 * 通知走宿主 `req.agent.inject(UserMessage)` 的模型可见上下文通道，来源标为插件，不写自定义会话事件。
 * 内容按 `ui.inject`（`all`／`reject`／`off`，默认 `all`）过滤：`all` 通知允许、拒绝、超时、故障与人工待决；
 * `reject` 不通知允许；`off` 不通知。取消、不接管与人工直接作答不因开关额外通知（调用方不发）。
 *
 * 文案按 `language.agent`（默认 `en`）取两语之一，逐字取自需求定稿句（§6.4.6），按类别选句：
 * - 模型拒绝：原因类别只取模型结论的 `denial_kind`（运行时结论字段为 `denialKind`），不从风险等级、授权等级、
 *   已拼好的理由文本、申请内容或旧辅助字段推断。`unsafe` 与 `prohibited` 是实际危险拒绝，先给决定、模型理由、
 *   实报风险等级（「风险等级：{risk}。」／「Risk level: {risk}.」）和策略加载状态，再给适用条件（按通知语言）、
 *   安全约束（中文另给中文说明，两语均附指定英文原句一次）；`prohibited` 另给「不要请求用户批准这项危险操作。
 *   可以继续其他已获准的工作。」。`other`、分类缺失或无效时保留实际理由，不附安全段。缺少理由时照原稿写
 *   「模型未提供判断理由。」；等级只取实报等级（来源未给或为 `model`），缺等级时写「模型未提供风险等级。」；
 *   `{policy}` 只在确定具体适用策略时出现，策略加载状态不等于具体策略：不输出「适用策略：随包策略。」，
 *   随包策略未应用时按原句照实说明。
 * - 超时与故障：按 `failureCategory`／`failureCode` 选用通知表的具体句（排队、队列已满、审查时限、模型目录、
 *   登录、窗口、调用失败等）；原因无法识别时写「原因未知」。随附故障定位事实：本次限制的真实字段、
 *   当时生效的上限、本次用量、来源与缺失项，并指出先检查哪个设置；不自动保存、不重试。
 * - 缺资料（变化复核不完整／失败）：「无法核实{fact}」的 `{fact}` 与「可从{source}继续核对」的 `{source}` 由审查
 *   端口随结论给出的结构化缺项与续核位置按请求语言取词（`lib/core/decision-texts.js`），说明缺的是哪一类事实、
 *   来自哪个会话；只有确实还有未查范围时才输出继续句；没有结构化缺项时退回通用句（需求 §4.3、§6.4.6
 *   「缺证／仍有可用读取」行）。
 * - 规则命中按专项规则、超过获准档位、无法辨认动作分别选句；H1—H3 另说明命中的文本规则与合规重送方式，
 *   不套安全拒绝的英文约束。自动允许、人工待决、插件停止各用定稿句；有人工作答时说明仍可在卡片上决定。
 *
 * 语言时点（需求 §6.4.6「使用请求进入时的 language.agent」）：调用方把请求进入时的 `language.agent`
 * 快照放进 `spec.language`，本条申请的待决通知与结算通知都用它，申请期间改全局语言不换语。
 * `settings()` 里的实时语言只给没有请求上下文的调用方回退。插件自产的超时／故障原因按类别或失败码
 * 从两语表选句，不把记录用 reason 原文（可能与通知不同语）拼进通知；用户、模型与宿主原话经结构化字段带入。
 *
 * 出口处理（design §8.1）：按消费时点的 `context.redactPatterns` 处理后发送；通知正文不再按字节上限截断，
 * 必要意见按需求 §4.3 保留。读取配置失败时按默认策略（`all`／`en`）说明故障；通知失败（通道不可用、代理已退出、
 * 脱敏失败）只记录，不改变审批结果。
 * @module dsh-approve-for-me/runtime/notify
 */
import { DENY_CAUSES, continueFromText, decisionText, denialKindOf, unverifiedFactText } from '../core/decision-texts.js';
import { matchHardDeny } from '../core/hard-deny.js';
import { STREAM_SUSPEND_THRESHOLD } from '../core/local-exec.js';
import { providerRateLimitedText } from '../core/review-texts.js';
import { FAILURE_CATEGORIES } from './stages.js';

/** 需求 §6.4.6「安全拒绝的下一步」的英文原句（只用于安全拒绝；英文只附一次）。 */
export const SAFETY_CONSTRAINT_EN = 'The agent must not attempt to achieve the same outcome via workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or if the user explicitly approves the action after being informed of the risk. Otherwise, stop and request user input.';

/** 需求 §6.4.6「安全拒绝的下一步」的中文列（中文通知另附；两语均另附右列英文原句一次）。 */
export const SAFETY_CONSTRAINT_ZH = '不得用变通办法、间接执行或规避策略来达到同一危险结果。请选择实质更安全的方案，或在策略允许、已说明风险并取得用户明确批准后重新申请。否则停止该操作；确需用户选择时，询问下一步方向。';

/** 适用条件：中文说明与右列英文原句（§4.3：实际安全拒绝须同时给出；两语均用本次通知语言；英文指定的安全语句另附一次）。 */
export const SAFETY_CONDITION_ZH = '用户同意只改变授权范围，不消除风险，也不能推翻禁止。策略允许重新申请时，仍须重新审查。没有待决定的取舍，就停下该操作，不要打断用户。';
export const SAFETY_CONDITION_EN = 'User consent changes only what is authorized. It does not remove risks or override prohibitions. If policy permits a new request, it still requires a fresh review. If there is no decision for the user to make, stop this action without interrupting the user.';

/** 通知类型闭集。 */
export const NOTIFY_KINDS = Object.freeze(['allowed', 'model-deny', 'rule-deny', 'timeout', 'failure', 'human-pending', 'stopped']);

/** 模型拒绝原因类别闭集（与 `DENY_CAUSES` 同源）。 */
export const NOTIFY_DENY_CAUSES = DENY_CAUSES;

/** 危险拦截形态码 → 需求 §6.4.6「H 形态」行两语原文；形态码与 `lib/policy.js` 的 `HARD_DENY_FORMS` 同源。 */
const HARD_FORM_TEXT = Object.freeze({
  zh: Object.freeze({
    'posix-rm-recursive-force': '强制递归删除',
    'ps-delete-recurse': 'PowerShell 递归删除',
    'cmd-del-force': 'CMD 强制删除文件',
    'cmd-rd-subdirs-quiet': 'CMD 静默删除目录及子目录',
    'delete-target-not-literal': '删除目标需要运行时求值',
    'mshta-load-url': 'mshta 加载网址',
    'rundll32-fileprotocolhandler-load-url': 'rundll32 通过 FileProtocolHandler 加载网址',
  }),
  en: Object.freeze({
    'posix-rm-recursive-force': 'Forced recursive deletion',
    'ps-delete-recurse': 'Recursive deletion in PowerShell',
    'cmd-del-force': 'Forced file deletion in CMD',
    'cmd-rd-subdirs-quiet': 'Quiet deletion of a directory and its contents in CMD',
    'delete-target-not-literal': 'The deletion target depends on runtime evaluation',
    'mshta-load-url': 'mshta loading a URL',
    'rundll32-fileprotocolhandler-load-url': 'rundll32 loading a URL through FileProtocolHandler',
  }),
});

/** 通知发送结果原因闭集。 */
export const NOTIFY_RESULTS = Object.freeze(['sent', 'skipped-off', 'skipped-reject', 'agent-unavailable', 'deliver-failed', 'redact-failed-partial', 'deliver-unavailable']);

/** 命令摘要的字节上限（只简化可见的命令摘录，不作用于理由、条件与建议）。 */
const COMMAND_CLAIM_BYTES = 240;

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
  'receiver-route-changed': { zh: '审查模型路由在发送前发生了变化，本次没有继续发送请求。', en: 'The review model route changed before the request was sent, so the request was not sent.' },
  'prepare-failed': { zh: '审查模型路由、凭据或配置无法准备。', en: 'The review model route, credentials, or configuration could not be prepared.' },
  'provider-rate-limited': { zh: '模型接口触发并发限流，短退避重试后仍不可用，本次未自动放行。', en: 'The model service rate-limited the review even after short backoff retries; this request was not auto-approved.' },
  'stream-failure': { zh: '模型调用失败。', en: 'The model call failed.' },
  'parse-invalid': { zh: '模型回复不含有效的审批结论。', en: 'The model reply contains no valid approval decision.' },
  'empty-response': { zh: '模型没有给出结论。', en: 'The model returned no decision.' },
  truncated: { zh: '模型达到生成上限，未能给出完整结论。', en: 'The model reached its generation limit before completing a decision.' },
  'missing-finish': { zh: '未收到模型回复的结束标记。', en: 'No end marker was received for the model reply.' },
  'data-after-finish': { zh: '模型回复结束后仍有额外数据。', en: 'Additional data arrived after the model reply ended.' },
  'invalid-tool-arguments': { zh: '模型回复不含有效的审批结论。', en: 'The model reply contains no valid approval decision.' },
  'context-assembly-failed': { zh: '未能准备本次审查所需的输入。', en: 'The input required for this review could not be prepared.' },
  'service-rejected': { zh: '模型服务拒收了过长的输入。', en: 'The model service rejected the input as too long.' },
  'review-space-insufficient': { zh: '调查后剩余空间不足，审查未能继续。', en: 'There was not enough space to continue after investigation.' },
  'compression-window-too-small': { zh: '未能压缩审查材料：模型窗口不足以容纳本次审查所需的材料和回复。', en: 'Review context could not be compacted: the model window cannot fit the material and reply needed for this review.' },
  'compression-single-item-unrepresentable': { zh: '未能压缩审查材料：模型窗口不足以容纳本次审查所需的材料和回复。', en: 'Review context could not be compacted: the model window cannot fit the material and reply needed for this review.' },
  'compression-service-rejected': { zh: '未能压缩审查材料：模型服务拒收了过长的输入。', en: 'Review context could not be compacted: the model service rejected the input as too long.' },
  'compression-truncated': { zh: '模型达到生成上限，未能完成审查摘要。', en: 'The model reached its generation limit before completing the review summary.' },
  'compression-failed': { zh: '未能压缩审查材料：模型调用失败。', en: 'Review context could not be compacted: the model call failed.' },
  'compression-no-reduction': { zh: '未能压缩审查材料：摘要没有实质缩短下一次请求。', en: 'Review context could not be compacted: the summary did not substantively shorten the next request.' },
  'compression-no-space': { zh: '压缩后仍没有足够空间继续审查。', en: 'There was still not enough space to continue after compaction.' },
  'recheck-incomplete': { zh: '未能核实一项可能改变决定的信息：{fact}', en: 'Information that could change the decision could not be verified: {fact}' },
  'recheck-failed': { zh: '未能核实一项可能改变决定的信息：{fact}。', en: 'Information that could change the decision could not be verified: {fact}.' },
  'context-changed': { zh: '要求已改变，原结论不再适用；本次未能完成重新审查。', en: 'The requirements changed, so the earlier decision no longer applies. A new decision could not be completed for this request.' },
  'model-capacity-wait': { zh: '此模型当前已达到并发上限。', en: 'This model is at its concurrency limit.' },
  'rate-limit-wait-exceeded': { zh: '供应商要求的等待时间超过剩余审查时间。', en: "The provider's requested wait exceeds the remaining review time." },
  'reviewer-config-invalid': { zh: '审查配置无效：{field}', en: 'The review setting is invalid: {field}' },
  'unparsable-model-reference': { zh: '模型引用必须同时包含供应商和模型 ID。', en: 'A model reference needs both a provider and a model ID.' },
  'duplicate-parent-rule': { zh: '多个规则匹配同一条件，无法选择审查模型。', en: 'Several rules match the same condition. A review model cannot be selected.' },
  'global-model-unavailable': { zh: '默认审查模型不可用，本次没有其他可用模型。', en: 'The default review model is unavailable and no other model can be used for this request.' },
  'execution-model-unavailable': { zh: '无法用执行助手当前的模型发起独立审查。', en: "A separate review call could not be made with the assistant's current model." },
  'no-model-configured': { zh: '尚未配置可用的审查模型。', en: 'No usable review model is configured.' },
  'reviewer-not-wired': { zh: '模型调用失败。', en: 'The model call failed.' },
  // 点名核对出错（设计 §5.2）：原因句由端口给出，这里只在降级路径保留固定前缀。
});

/**
 * 失败类别 → 通知表原句。没有具体失败码可选句时按类别给一句同语的原因，不把记录用的
 * `decision.reason` 原文回显进通知——它是 gate 拼好的外框加端口原因，可能与本条通知不同语。
 * 覆盖 `FAILURE_CATEGORIES` 里除 `review-failed`（审查端口自带两语失败码句，经 `failureCode` 选句）、
 * `plugin-stopped` 与 `unknown`（`failureLines` 单独处理）之外的全部类别；键集合由测试与闭集对账。
 * 有对应审批卡状态句的类别取 §6.4.4 原句，其余取 §6.4.7 的已知原因短句；统一句末标点。
 */
const FAILURE_CATEGORY_TEXT = Object.freeze({
  'queue-timeout': { zh: '排队时间已到，模型尚未开始审查。', en: 'The queue wait expired before model review began.' },
  'rate-limit': { zh: '上游服务并发限流。', en: 'The upstream service rate-limited the request.' },
  'route': { zh: '当前绑定的模型路由不可用。', en: 'The currently bound model route is unavailable.' },
  'review-budget': { zh: '准备材料前，总审查时限已经用完。', en: 'The total review time expired before material preparation.' },
  'assemble-timeout': { zh: '准备材料超时，模型尚未开始审查。', en: 'Preparing the material timed out before model review began.' },
  'review-timeout': { zh: '自动审查超时，未取得结论。', en: 'Automatic review timed out without a decision.' },
  'format-invalid': { zh: '模型回复不符合输出要求。', en: 'The model reply did not match the required output format.' },
  'human-timeout': { zh: '人工等待超时。', en: 'Manual approval timed out.' },
  'human-unavailable': { zh: '人工审批不可用。', en: 'Manual approval unavailable.' },
  'assemble-failed': { zh: '材料准备失败。', en: 'Material preparation failed.' },
  'internal-error': { zh: '插件内部错误。', en: 'Internal plugin error.' },
  'invalid-verdict': { zh: '结论无效。', en: 'Invalid decision.' },
});

/** 通知表里的失败类别键（供测试与 `FAILURE_CATEGORIES` 对账）。 */
export const NOTIFY_FAILURE_CATEGORIES = Object.freeze(Object.keys(FAILURE_CATEGORY_TEXT));

/** 按字节上限截断（退到完整 UTF-8 边界），结果总字节数不超过上限。 */
export function clipBytes(text, maxBytes) {
  if (typeof text !== 'string') return '';
  if (!(maxBytes > 0)) return text;
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  // 上限不足 3 字节时放不下「…」，只保留能容纳的完整字符前缀。
  if (maxBytes < 3) {
    let end = maxBytes;
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
    return bytes.subarray(0, end).toString('utf8');
  }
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

/** 行内文字：只把换行与连续空白收成单个空格；理由、条件与建议按需求 §4.3 完整保留，不设内部字节截断。 */
const oneLine = (text) => (typeof text === 'string' ? text : '').replace(/\s+/gu, ' ').trim();

/**
 * 模型理由按完整文字进入通知（需求 §4.3：不能把旧字节数改成内部固定截断点，使关键条件读不到）；
 * 没有理由时返回空串，由组装方区分“未提供”与“无法传达”。
 * @param {unknown} text
 * @returns {{text: string, clipped: boolean}}
 */
function detailClaimOf(text) {
  const raw = typeof text === 'string' ? text.replace(/\s+/gu, ' ').trim() : '';
  return { text: raw, clipped: false };
}

function modelReasonLine(claim, zh) {
  return zh ? `审查模型的理由：${claim.text}` : `Reviewer’s reason: ${claim.text}`;
}

/**
 * 缺资料通知占位的取词：调用方已拼好的字符串原样使用；审查端口的结构化缺项／续核位置按请求语言从两语表取词
 * （`decision-texts.js`）。两者都没有时返回空串，由调用方决定回退句或不输出继续句。
 */
const placeholderText = (value, language, render) => (typeof value === 'string' ? oneLine(value) : render(language, value));

/**
 * 专项规则命中的形态码、命令键与包装层数。gate 只把判定结果的一部分放进绑定；缺少形态码时，
 * 用同一判定器从本次绑定的参数取回固定事实，不解析已拼好的理由文本。
 * @returns {{form?: string, key?: string, wrap: number}}
 */
function hardHitDetailsOf(binding) {
  const hard = binding?.hardDeny;
  const result = hard?.result;
  let form = typeof result?.form === 'string' && result.form.length > 0 ? result.form : undefined;
  let key = typeof result?.key === 'string' && result.key.length > 0 ? result.key : (typeof hard?.commandField === 'string' ? hard.commandField : undefined);
  let wrap = Number.isSafeInteger(result?.wrapDepth) && result.wrapDepth > 0 ? result.wrapDepth : (Number.isSafeInteger(hard?.wrapped) && hard.wrapped > 0 ? hard.wrapped : 0);
  if (form === undefined || key === undefined || key === 'unrecognized') {
    try {
      const again = matchHardDeny({ toolName: binding.toolName, arguments: binding.arguments, argumentsUnparsed: binding.argumentsUnparsed === true });
      if (again?.hit === true && again.result !== undefined) {
        form = form ?? again.result.form;
        key = again.result.key ?? key;
        wrap = Number.isSafeInteger(again.result.wrapDepth) && again.result.wrapDepth > 0 ? again.result.wrapDepth : wrap;
      }
    } catch {
      // 取不到形态码时按实际命令键与规则名呈现，不阻断通知。
    }
  }
  return { form, key, wrap };
}

/** 专项规则命中的位置（需求 §6.4.6「规则命中」行；命令键按原文）。 */
function hardLocationOf(details, language) {
  const zh = language === 'zh';
  const wrapText = details.wrap > 0 ? (zh ? `，包装 ${details.wrap} 层` : `, wrapped ${details.wrap} layer(s)`) : '';
  if (details.key === 'command' || details.key === 'cmd') {
    return zh ? `命令键 "${details.key}"${wrapText}` : `command key "${details.key}"${wrapText}`;
  }
  if (details.key === 'raw') return zh ? `原始参数文本${wrapText}` : `raw argument text${wrapText}`;
  return zh ? `命令字段未识别${wrapText}` : `command field not recognized${wrapText}`;
}

/** 无法辨认动作的原因：优先用调用方给出的事实，其次用绑定的缺失说明，最后用缺项类别。 */
function unknownReasonOf(spec, binding, language) {
  const zh = language === 'zh';
  const explicit = typeof spec.unknownReason === 'string' ? oneLine(spec.unknownReason) : '';
  if (explicit.length > 0) return explicit;
  const detail = typeof binding?.missingDetail === 'string' ? binding.missingDetail.trim() : '';
  if (detail.length > 0 && !/^[a-z0-9-]+$/u.test(detail)) return oneLine(detail);
  if (detail === 'arguments-unparsed-json' || detail === 'arguments-not-object') {
    return zh ? '动作参数无法辨认' : 'the action arguments could not be identified';
  }
  const missing = Array.isArray(binding?.missing) ? binding.missing.filter((item) => typeof item === 'string') : [];
  if (missing.includes('escalation-target')) return zh ? '升权目标无法辨认' : 'the escalation target could not be identified';
  if (missing.includes('arguments')) return zh ? '动作参数无法辨认' : 'the action arguments could not be identified';
  return zh ? '动作或升权目标无法辨认' : 'the action or escalation target could not be identified';
}

/** 时长的两语显示：整秒用秒，其余用毫秒；取不到返回 `undefined`。 */
function durationText(ms, language) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return undefined;
  const rounded = Math.round(ms);
  if (rounded > 0 && rounded % 1000 === 0) return language === 'zh' ? `${rounded / 1000} 秒` : `${rounded / 1000} s`;
  return language === 'zh' ? `${rounded} 毫秒` : `${rounded} ms`;
}

/** 限流处置句（需求 §6.4.6「处置」行）：只有供应商与实际等待窗口都已知时才选这句。 */
function providerWaitLine(spec, language) {
  if (spec.failureCode !== 'rate-limit-wait-exceeded') return undefined;
  const provider = typeof spec.provider === 'string' && spec.provider.length > 0
    ? spec.provider
    : (typeof spec.decision?.provider === 'string' ? spec.decision.provider : '');
  const waitMs = typeof spec.providerWaitMs === 'number' && Number.isFinite(spec.providerWaitMs)
    ? spec.providerWaitMs
    : (typeof spec.decision?.providerWaitMs === 'number' && Number.isFinite(spec.decision.providerWaitMs) ? spec.decision.providerWaitMs : undefined);
  const duration = durationText(waitMs, language);
  if (provider.length === 0 || duration === undefined) return undefined;
  return [language === 'zh'
    ? `${provider} 要求等待 ${duration} 后重试。`
    : `${provider} asks you to wait ${duration} before retrying.`];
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
 * 故障定位事实的文本行（需求 §6.4.4「故障处」行）。只在调用方给了 `limit` 事实时输出：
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
 * 规则命中通知（需求 §6.4.6「规则命中」「H1/H2 文本命中／H3 文本命中／合规重送」「H 形态」三行）：
 * 专项规则、超过获准档位与无法辨认动作分别成句；专项规则另说明命中的文本规则与合规重送方式。
 * 类别优先按绑定事实判断（gate 的 ceiling 与 unknown-subject 通知不带 rule 字段）。
 * @returns {string[]}
 */
function ruleDenyLines(spec, language, binding) {
  const zh = language === 'zh';
  const rule = typeof spec.decision?.rule === 'string' ? spec.decision.rule : '';
  const hardHit = binding?.hardDeny?.hit === true;
  const hardLike = hardHit || /^H[123]$/u.test(rule);
  const requested = typeof binding?.target === 'string' ? binding.target : '';
  const limit = typeof binding?.ceiling === 'string' ? binding.ceiling : '';
  if (rule === 'ceiling' || (!hardLike && requested.length > 0 && limit.length > 0 && requested !== limit)) {
    const requestedText = requested.length > 0 ? requested : (zh ? '未记录' : 'not recorded');
    const limitText = limit.length > 0 ? limit : (zh ? '未记录' : 'not recorded');
    return [zh
      ? `本次申请的权限 ${requestedText} 超过可批准的上限 ${limitText}。`
      : `The requested permission, ${requestedText}, exceeds the approval limit, ${limitText}.`];
  }
  if (rule === 'unknown-subject' || (!hardLike && requested.length === 0)) {
    const reason = unknownReasonOf(spec, binding, language);
    return [zh ? `无法辨认本次操作：${reason}。` : `This action could not be identified: ${reason}.`];
  }
  const details = hardHitDetailsOf(binding);
  const ruleName = typeof binding?.hardDeny?.rule === 'string' && binding.hardDeny.rule.length > 0
    ? binding.hardDeny.rule
    : (/^H[123]$/u.test(rule) ? rule : '');
  const form = details.form === undefined ? undefined : HARD_FORM_TEXT[language][details.form];
  const location = hardLocationOf(details, language);
  const head = form === undefined
    ? (ruleName.length > 0
      ? (zh ? `专项规则 ${ruleName} 阻止了本次操作。位置：${location}。` : `Special rule ${ruleName} stopped this action. Location: ${location}.`)
      : (zh ? `专项规则阻止了本次操作。位置：${location}。` : `A special rule stopped this action. Location: ${location}.`))
    : (ruleName.length > 0
      ? (zh ? `专项规则 ${ruleName} 阻止了本次操作：${form}。位置：${location}。` : `Special rule ${ruleName} stopped this action: ${form}. Location: ${location}.`)
      : (zh ? `专项规则阻止了本次操作：${form}。位置：${location}。` : `A special rule stopped this action: ${form}. Location: ${location}.`));
  const h3 = ruleName === 'H3' || details.form === 'mshta-load-url' || details.form === 'rundll32-fileprotocolhandler-load-url';
  const hit = h3
    ? (zh ? '命令文字符合加载远程内容的拦截规则。本次操作没有执行。' : 'The command text matched a rule against loading remote content. This action did not run.')
    : (zh ? '命令文字符合删除拦截规则。本次操作没有执行。' : 'The command text matched a deletion rule. This action did not run.');
  const resubmit = zh
    ? '请改用实质更安全的操作。若只命中了无关的说明文字，可移除这段说明后重新申请。'
    : 'Choose a materially safer action. If only unrelated explanatory text matched, remove that text before submitting a new request.';
  return [head, hit, resubmit];
}

/**
 * 模型拒绝通知。原因类别只取模型结论的 `denial_kind`（运行时结论为 `denialKind`），不从风险等级、授权等级、
 * 理由文本、申请内容或旧辅助字段推断；缺失或无效分类按 `unclassified` 保留已有理由，不附安全段。
 * @returns {{cause: string, lines: string[]}}
 */
function modelDenyLines(spec, language, action, tool, target) {
  const zh = language === 'zh';
  const conclusion = spec.conclusion ?? {};
  const denialKind = denialKindOf(conclusion) ?? denialKindOf(spec);
  const cause = denialKind ?? 'unclassified';
  // 理由摘录与「是否被截断」：模型拒绝时不论分类都要传达已有理由（需求 §6.4.6）；
  // 没有理由时说未提供，截断时说明只包含部分，不把等级或固定提示当成理由。
  const rationaleClaim = detailClaimOf(conclusion.rationale);
  const rationale = rationaleClaim.text;
  const reasonLine = (() => {
    if (rationale.length === 0) {
      // 处理失败降级时，调用方另附「无法传达已有理由」句；这里不再写「未提供」，避免两种状态互相矛盾。
      if (spec.redactionFailed === true) return undefined;
      return zh ? '模型未提供判断理由。' : 'The model did not report a rationale.';
    }
    return modelReasonLine(rationaleClaim, zh);
  })();
  const risk = typeof conclusion.risk === 'string' && conclusion.risk.length > 0 ? conclusion.risk : (typeof spec.risk === 'string' ? spec.risk : '');
  // 风险槽的边界（需求 §6.4.6 第 721 行、§6.4.7 第 757 行、§4.3 第 281 段）：理由文本不进入等级句；
  // 等级只采信实报等级（来源未给或为 `model`，与设计 §5.5 的等级来源口径一致）。
  const RISK_TEXT = {
    zh: { low: '低', medium: '中', high: '高', critical: '严重' },
    en: { low: 'Low', medium: 'Medium', high: 'High', critical: 'Critical' },
  };
  const trustedRiskSource = conclusion.riskSource === undefined || conclusion.riskSource === null || conclusion.riskSource === '' || conclusion.riskSource === 'model';
  const riskValue = trustedRiskSource ? oneLine(risk) : '';
  const riskText = trustedRiskSource && Object.hasOwn(RISK_TEXT[language], riskValue)
    ? RISK_TEXT[language][riskValue]
    : undefined;
  // 需求 §6.4.6 第 721 行「模型拒绝／已知等级／适用策略」：等级句逐字为「风险等级：{risk}。」／「Risk level: {risk}.」。
  // 没有实报等级时不给等级句，也不在句中写「未提供」；按 §6.4.7 第 757 行的缺失状态句如实说明。
  const riskLine = riskText === undefined ? undefined : (zh ? `风险等级：${riskText}。` : `Risk level: ${riskText}.`);
  /** 等级句（有实报等级）或缺失状态句（没有实报等级）；降级时由外层「无法提供」句覆盖，传 false 省略。 */
  const riskLineOf = (includeWhenMissing = true) => (riskLine !== undefined
    ? [riskLine]
    : (includeWhenMissing ? [zh ? '模型未提供风险等级。' : 'The model did not report a risk level.'] : []));
  // `{policy}` 只写能够确定适用的策略（需求 §6.4.6 第 715 行）：随包策略文件加载不等于确定了具体适用的策略，
  // 当前模型结论不给出具体策略，因此「适用策略：{policy}。」整句不出现，只加载策略文件的成功状态不作为策略。
  // 随包策略未应用是服务端可识别的事实，按 §6.4.6 第 737 行原句照实说明。
  const policyLine = zh ? '随包策略不可用，本次仅按基础风险分级审查。' : 'The bundled policy is unavailable. This review used only the base risk grading.';
  const lines = [];
  const denyHead = zh ? `审查模型拒绝了 ${action}。` : `The review model denied ${action}.`;
  /**
   * 危险拒绝的完整安全说明（需求 §4.3、§6.4.6）：适用条件按语言给原文，中文另给中文说明，
   * 指定英文原句逐字附一次。实际危险拒绝但分类缺失时不会走到这里。
   */
  const pushSafety = () => {
    lines.push(...(zh ? [SAFETY_CONDITION_ZH, SAFETY_CONSTRAINT_ZH] : [SAFETY_CONDITION_EN]));
    if (!rationale.includes(SAFETY_CONSTRAINT_EN)) lines.push(SAFETY_CONSTRAINT_EN);
  };
  /** 不能通过补授权解除的危险（`prohibited`）另给明确禁止请示与可继续其他工作的说明（需求 §6.4.6）。 */
  const pushProhibited = () => {
    lines.push(zh ? '不要请求用户批准这项危险操作。' : 'Do not ask the user to approve this dangerous action.');
    lines.push(zh ? '可以继续其他已获准的工作。' : 'Other authorized work can continue.');
  };
  /** 等级：有实报等级给等级句，缺等级按 §6.4.7 第 757 行写缺失句（`redactionFailed` 传 false 传给外层句）。 */
  const pushRisk = (includeWhenMissing = true) => {
    for (const sentence of riskLineOf(includeWhenMissing)) lines.push(sentence);
  };
  /** 决定 → 理由 → 等级 → 策略状态 → 分类相关固定说明；同一分类不改变这些已有行。 */
  const pushCommon = () => {
    lines.push(denyHead);
    if (reasonLine !== undefined) lines.push(reasonLine);
    pushRisk();
    if (conclusion.policyLoaded === false) lines.push(policyLine);
  };
  if (spec.redactionFailed === true) {
    // 处理失败降级时理由正文已被去掉，随后会附「无法传达已有理由」；这里只陈述拒绝与不含正文的固定句，
    // 不能同时写「没有说明原因」，否则两种状态互相矛盾。实报等级、降级策略句与危险类别固定说明仍保留。
    lines.push(denyHead);
    if (trustedRiskSource && riskValue.length > 0 && riskText !== undefined) pushRisk(true);
    if (conclusion.policyLoaded === false) lines.push(policyLine);
    if (denialKind === 'prohibited') pushProhibited();
    if (denialKind === 'unsafe' || denialKind === 'prohibited') pushSafety();
  } else {
    pushCommon();
    if (denialKind === 'prohibited') pushProhibited();
    if (denialKind === 'unsafe' || denialKind === 'prohibited') pushSafety();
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
  const handedOff = spec.humanExpired === true || spec.humanUnavailable === true;
  if (handedOff && category === 'review-timeout' && spec.stage === 'reviewing') return [FAILURE_CATEGORY_TEXT[category][language]];
  const timedOut = handedOff
    ? (zh ? `${stageName}超时。` : `${stageName} timed out.`)
    : (zh ? `${stageName}超时，本次申请已结束。` : `${stageName} timed out. This request has ended.`);
  if (category === 'queue-full') return [zh ? '队列已满，本次申请未进入模型审查。' : 'The queue is full. This request did not reach model review.'];
  if (category === 'queue-timeout' && spec.noQueue === true) {
    return [zh ? '申请不能立即开始，当前设置不允许排队。' : 'The request could not start immediately and queueing is disabled.'];
  }
  if (category === 'assemble-timeout') {
    if (spec.occurredWhileQueued === true) {
      return [
        zh ? '等待审查期间用完了总时限。' : 'The review time limit expired while the request was queued.',
        handedOff ? FAILURE_CATEGORY_TEXT['assemble-timeout'][language] : capitalize(zh ? '准备材料超时，本次申请已结束。' : `${STAGE_TEXT.en.assembling} timed out. This request has ended.`),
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
 * 路由熔断导致的回退或故障通知句（design §7.4、§15.1 第 5—6 项，插件自产、待定稿）。
 * 写明受影响模型、未确认数、实际接收方（确有回退时）与恢复条件；缺失关键事实时不编造。
 * @returns {string|undefined}
 */
function routeSuspendedLine(spec, language) {
  const info = spec.routeSuspended;
  if (info === null || info === undefined || typeof info !== 'object') return undefined;
  const model = typeof info.model === 'string' && info.model.length > 0 ? info.model : undefined;
  const count = Number.isSafeInteger(info.count) && info.count >= 0 ? info.count : undefined;
  if (model === undefined || count === undefined) return undefined;
  const threshold = Number.isSafeInteger(info.threshold) && info.threshold > 0 ? info.threshold : STREAM_SUSPEND_THRESHOLD;
  const zh = language === 'zh';
  const hasFallback = info.fallback === true && typeof info.actual === 'string' && info.actual.length > 0;
  if (zh) {
    return hasFallback
      ? `审查模型 ${model} 仍有 ${count} 个模型调用未确认退出，已暂停向它发起审查；本次改用 ${info.actual}（${typeof info.source === 'string' && info.source.length > 0 ? info.source : '全局默认'}）。未确认的模型调用减少到低于 ${threshold} 个后自动恢复原选择；若一直未减少到该数量，需重启 DSH。请检查模型服务。`
      : `审查模型 ${model} 仍有 ${count} 个模型调用未确认退出，已暂停向它发起审查，本次没有其他可用的审查模型。未确认的模型调用减少到低于 ${threshold} 个后自动恢复原选择；若一直未减少到该数量，需重启 DSH。请检查模型服务。`;
  }
  return hasFallback
    ? `Review model ${model} still has ${count} model calls with unconfirmed exit; sending new reviews to it is paused. This review uses ${info.actual} (${typeof info.source === 'string' && info.source.length > 0 ? info.source : 'global default'}) instead. Your original choice is restored automatically once fewer than ${threshold} unconfirmed model calls remain; if the count never drops below that, restart DSH. Check the model service.`
    : `Review model ${model} still has ${count} model calls with unconfirmed exit; sending new reviews to it is paused, and no other review model is available for this review. Your original choice is restored automatically once fewer than ${threshold} unconfirmed model calls remain; if the count never drops below that, restart DSH. Check the model service.`;
}

/**
 * 故障通知（需求 §6.4.6「状态」行的 `{stage}未能完成` 句；`{reason}` 按失败码选具体句，没有失败码时按失败类别
 * 选句，两者都认不出才用实际理由）。资料不足（变化复核不完整／失败）用「无法核实{fact}，本次未自动允许。」；
 * 原因不明用「未取得可用的审查结论，原因未知。」；两者都不冒充可恢复故障。
 * @returns {string[]}
 */
function failureLines(spec, language, stage, detail) {
  const zh = language === 'zh';
  // 一次性许可冲突（需求 §6.4.6）：说明自动审查没有重复批准，不冒充模型理由或用户拒绝；
  // 按结构化状态选固定句，不从自由文本推断。
  if (spec.permissionConflict !== null && typeof spec.permissionConflict === 'object') {
    const state = spec.permissionConflict.state === 'in-use' || spec.permissionConflict.state === 'exhausted'
      ? spec.permissionConflict.state : 'unknown';
    return [decisionText(language, `permission-${state}`)];
  }
  const category = spec.failureCategory;
  const stageName = capitalize(STAGE_TEXT[language][stage] ?? stage);
  if (category === 'plugin-stopped') return [zh ? '插件已停止，本次未取得允许。' : 'The plugin stopped; no approval was obtained.'];
  if (category === 'unknown') {
    return [zh ? '未取得可用的审查结论，原因未知。' : 'No usable review decision was obtained. The cause is unknown.'];
  }
  const code = typeof spec.failureCode === 'string' ? spec.failureCode : '';
  // 缺资料：说明还缺什么，不写成动作危险或用户拒绝（需求 §4.3、§6.4.6「授权明确不覆盖／缺证」行）。
  if (code === 'recheck-incomplete' || code === 'recheck-failed') {
    const fact = placeholderText(spec.unverifiedFact, language, unverifiedFactText) || (zh ? '本次操作所需的事实' : 'a fact needed for this action');
    // `{fact}` 在英文模板里位于句首，首字母大写；中文模板直接嵌入。
    return [zh ? `无法核实${fact}，本次未自动允许。` : `${capitalize(fact)} could not be verified. This request was not automatically approved.`];
  }
  // 上游限流按实际短退避次数选句（design-030-r2 §5.3）：0 次不得写成“已重试/短退避重试后”。
  if (code === 'provider-rate-limited') {
    const retries = Number.isSafeInteger(spec.rateLimitRetries) && spec.rateLimitRetries > 0 ? spec.rateLimitRetries : 0;
    return [providerRateLimitedText(language, retries)];
  }
  // `parse-invalid` 在格式修复重试后仍失败时附说明（design-030-r2 §5.2）。
  if (code === 'parse-invalid' && spec.afterRepair === true) {
    return [zh ? '模型回复不含有效的审批结论；格式修复重试 1 次仍失败。' : 'The model reply contains no valid approval decision; format repair was retried once and still failed.'];
  }
  const template = FAILURE_CODE_TEXT[code];
  // 当前绑定的路由变化按需求 §6.4.6「选模与服务」行选原句：
  // 按本次是否已发出过审查资料选第二句，不把已发出的资料说成“没有发送”。
  if (code === 'receiver-route-changed') {
    const service = zh ? '当前绑定的模型路由已变化，已停止发送。' : 'The currently bound model route changed. No further requests will be sent.';
    const calls = Number.isSafeInteger(spec.modelCalls) ? spec.modelCalls : 0;
    const route = typeof spec.provider === 'string' && typeof spec.model === 'string'
      ? `${spec.provider}/${spec.model}`
      : (typeof spec.model === 'string' && spec.model.length > 0 ? spec.model : '');
    let sent;
    if (calls > 0) sent = route.length > 0
      ? (zh ? `此前已向 ${route} 发送过审查资料。` : `Review data was already sent to ${route}.`)
      : (zh ? '此前已发送过审查资料。' : 'Review data was already sent.');
    else sent = zh ? '本次审查尚未发出任何请求。' : 'No request was sent for this review.';
    return [zh ? `${service}${sent}` : `${service} ${sent}`];
  }
  const categoryTemplate = FAILURE_CATEGORY_TEXT[category];
  let reason;
  if (code === 'reviewer-config-invalid') {
    const field = typeof spec.limit?.field === 'string' && spec.limit.field.length > 0 ? spec.limit.field : '';
    reason = template[language].replace('{field}', field || (zh ? '未记录字段' : 'field not recorded'));
  } else if (template !== undefined) {
    reason = template[language].replace('{fact}', stripEnd(detail));
  } else if (categoryTemplate !== undefined) {
    // 插件自产的类别原因按两语句呈现：记录里的 reason 是 gate 拼好的外框加端口原因，
    // 只进记录与审计，不回显进通知，避免另一种语言的原文混进本条通知。
    reason = categoryTemplate[language];
  } else {
    reason = stripEnd(detail) || (zh ? '原因未知' : 'the cause is unknown');
  }
  const failure = zh ? `${stageName}未能完成：${stripEnd(reason)}。` : `${stageName} could not finish: ${stripEnd(reason)}.`;
  if (spec.humanExpired || (spec.humanUnavailable && category !== 'human-unavailable')) return [failure];
  return [failure + (zh ? '本次申请已结束。' : ' This request has ended.')];
}

/**
 * 组装通知正文（两语）。
 * @param {object} spec
 * @param {string} spec.kind
 * @param {'zh'|'en'} [spec.language] - 请求进入时的 `language.agent` 快照（调用方随请求带入）；缺省时由通知器
 *   用 `settings()` 的实时语言回退，只适合没有请求上下文的调用方。
 * @param {object} [spec.binding]
 * @param {object} [spec.decision]
 * @param {string} [spec.stage]
 * @param {number} [spec.attempts]
 * @param {number} [spec.elapsedMs]
 * @param {number} [spec.remainingMs]
 * @param {string} [spec.failureCategory]
 * @param {string} [spec.failureCode] - W5 失败码，决定故障的具体句。
 * @param {string} [spec.provider] - 限流处置句里的供应商名称；缺省取 `decision.provider`。
 * @param {number} [spec.providerWaitMs] - 供应商要求的实际等待窗口（毫秒）；缺省取 `decision.providerWaitMs`。
 * @param {boolean} [spec.occurredWhileQueued]
 * @param {boolean} [spec.expiredBeforeQueue]
 * @param {boolean} [spec.noQueue]
 * @param {object} [spec.conclusion] - 模型结论的结构化字段（`risk`、`rationale`、`riskSource`、`policyLoaded`、
 *   `denialKind` 等）；模型拒绝时只按其中的 `denialKind` 选择安全说明。
 * @param {string} [spec.denialKind] - 调用方单独给出的有效拒绝分类（`prohibited`／`unsafe`／`other`）；缺省从
 *   `conclusion` 的 `denialKind` 读取。
 * @param {string} [spec.unknownReason] - 无法辨认动作时的原因事实；缺省按绑定的缺失说明取词。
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
  const suspendedLine = routeSuspendedLine(spec, language);
  switch (spec.kind) {
    case 'allowed': {
      lines.push(zh ? `${head} 本次已允许：${action}。可以继续执行。` : `${head} Approved for this call: ${action}. You can proceed.`);
      const claim = detailClaimOf(spec.conclusion?.rationale);
      if (claim.text) lines.push(`${head} ${modelReasonLine(claim, zh)}`);
      if (suspendedLine !== undefined) lines.push(`${head} ${suspendedLine}`);
      break;
    }
    case 'model-deny': {
      const denied = modelDenyLines(spec, language, action, tool, target);
      // 英文安全原句只附一次且不加前缀（需求 §6.4.6「安全拒绝的下一步」行；§4.3 指定英文只附一次）；
      // 其余行统一加来源前缀。
      for (const line of denied.lines) lines.push(line === SAFETY_CONSTRAINT_EN ? line : `${head} ${line}`);
      break;
    }
    case 'rule-deny':
      for (const line of ruleDenyLines(spec, language, binding)) lines.push(`${head} ${line}`);
      break;
    case 'timeout':
      for (const line of timeoutLines(spec, language, stage)) lines.push(`${head} ${line}`);
      break;
    case 'failure':
      if (suspendedLine !== undefined) {
        // 路由熔断导致的故障：按熔断通知句写明受影响模型、未确认数与恢复条件（不用通用故障句）。
        lines.push(`${head} ${suspendedLine}`);
      } else {
        for (const line of failureLines(spec, language, stage, detail)) lines.push(`${head} ${line}`);
      }
      break;
    case 'stopped':
      lines.push(zh ? `${head} 插件已停止，本次未取得允许。` : `${head} The plugin stopped; no approval was obtained.`);
      break;
    case 'human-pending':
      // 宿主可能在结算后才把消息送入对话，只报告已经发生的交接。
      lines.push(zh ? `${head} ${action} 已转交人工决定。如已收到这次申请的最终结果，请以该结果为准。` : `${head} ${action} was referred for a manual decision. If you have already received the final outcome for this request, use that outcome.`);
      break;
    default:
      lines.push(`${head} ${action}.`);
  }
  // 故障定位事实与下一步：超时与故障通知随附；插件停止、人工待决与熔断通知不附通用处置句。
  // 许可冲突已用固定句说明未自动批准，不再追加通用故障处置句。
  if ((spec.kind === 'timeout' || spec.kind === 'failure') && spec.permissionConflict === undefined) {
    // 人工通道不可用是故障，不是到点（需求 §4.3、§6.4.6 状态行）：说明实际缺项，不写成「超时」。
    if (spec.humanUnavailable === true && !(spec.failureCategory === 'human-unavailable' || spec.failureCode === 'human-unavailable')) {
      const stageName = capitalize(STAGE_TEXT[language]['waiting-human'] ?? (zh ? '等待人工作答' : 'Waiting for human decision'));
      const reason = zh ? '人工审批不可用' : 'manual approval unavailable';
      lines.push(zh ? `${stageName}未能完成：${reason}。本次申请已结束。` : `${stageName} could not finish: ${reason}. This request has ended.`);
    }
    for (const line of limitLines(spec.limit, language)) lines.push(line);
    const code = typeof spec.failureCode === 'string' ? spec.failureCode : '';
    const missingFact = spec.kind === 'failure' && (code === 'recheck-incomplete' || code === 'recheck-failed');
    const unknownCause = spec.kind === 'failure' && spec.failureCategory === 'unknown';
    if (suspendedLine !== undefined) {
      // 熔断通知句已含恢复条件与下一步，不再追加通用故障处置句。
    } else if (missingFact) {
      // 缺资料：只有确实还有调查途径时才说从哪继续（需求 §6.4.6「缺证／仍有可用读取」行）；没有未查范围就不输出这句。
      const from = placeholderText(spec.continueFrom, language, continueFromText);
      if (from.length > 0) lines.push(zh ? `可从${from}继续核对。` : `You can continue checking ${from}.`);
    } else if (!unknownCause) {
      // 限流时按「处置」行的等待句给出实际等待窗口；供应商或时长未知时仍回退到一般处置句，不编造。
      const wait = providerWaitLine(spec, language);
      for (const line of wait ?? nextStepLines(spec.limit, language)) lines.push(line);
    }
  }
  // 只有人工确实到点（humanExpired）才追加人工等待阶段的到点句（需求 §6.4.6 状态行）。
  // 结论迟到但人工仍有剩余时间时转人工开卡，不追加审查阶段的超时句（§7.2）。
  if (spec.humanExpired === true) {
    const stageName = capitalize(STAGE_TEXT[language]['waiting-human'] ?? (zh ? '等待人工作答' : 'Waiting for human decision'));
    lines.push(zh ? `${stageName}超时，本次申请已结束。` : `${stageName} timed out. This request has ended.`);
  }
  if (command) lines.push(zh ? `命令：${command}` : `Command: ${command}`);
  return lines.join('\n');
}

/**
 * 建立通知器。
 * @param {object} deps
 * @param {() => {inject?: string, language?: string, redactPatterns?: string[]}} [deps.settings] - 发送时读取配置；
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
        language: value.language === 'zh' ? 'zh' : 'en',
        redactPatterns: Array.isArray(value.redactPatterns) ? value.redactPatterns : [],
      };
    } catch {
      return { inject: 'all', language: 'en', redactPatterns: [] };
    }
  };

  /**
   * 先处理会进入摘录的字段（需求 §4.3）：命令摘要等字段进入通知前先按出口规则处理，
   * 统一在拼装后处理只能看到已精简的前缀。只处理这些字段，不复制整份参数；处理失败交给
   * 调用方走降级正文（不带正文细节），不把未处理的原文拼进通知。理由、范围与待核事实
   * 保留完整文字，不在这里按固定字节数截短。
   * @param {object} input - 通知规格。
   * @param {string[]} patterns - 出口规则。
   * @returns {Promise<object>} 处理后的规格副本。
   */
  async function redactClaimInputs(input, patterns) {
    const text = async (value) => {
      if (typeof value !== 'string' || value.length === 0) return value;
      const redacted = await redact(value, patterns);
      if (typeof redacted !== 'string') throw new Error('redaction-unavailable');
      return redacted;
    };
    const out = { ...input };
    if (input.binding !== null && typeof input.binding === 'object') {
      const binding = { ...input.binding };
      if (binding.arguments !== null && typeof binding.arguments === 'object' && Array.isArray(binding.arguments) === false) {
        const args = { ...binding.arguments };
        for (const key of ['command', 'cmd']) args[key] = await text(args[key]);
        binding.arguments = args;
      }
      for (const key of ['target', 'cwd', 'missingDetail']) binding[key] = await text(binding[key]);
      out.binding = binding;
    }
    for (const key of ['unverifiedFact', 'unknownReason', 'reason']) out[key] = await text(out[key]);
    if (input.continueFrom !== null && typeof input.continueFrom === 'object') {
      // 续核位置里的会话 id 与角色名也会进入通知；逐个处理，保留序号与结构。
      out.continueFrom = Array.isArray(input.continueFrom)
        ? await Promise.all(input.continueFrom.map(async (item) => (item !== null && typeof item === 'object'
          ? { ...item, sessionId: await text(item.sessionId), sourceRole: await text(item.sourceRole) }
          : item)))
        : { ...input.continueFrom, sessionId: await text(input.continueFrom.sessionId), sourceRole: await text(input.continueFrom.sourceRole) };
    }
    if (input.decision !== null && typeof input.decision === 'object') {
      out.decision = { ...input.decision, reason: await text(input.decision.reason) };
    }
    if (input.conclusion !== null && typeof input.conclusion === 'object') {
      const conclusion = { ...input.conclusion };
      for (const key of ['rationale']) conclusion[key] = await text(conclusion[key]);
      out.conclusion = conclusion;
    }
    if (input.routeSuspended !== null && typeof input.routeSuspended === 'object') out.routeSuspended = { ...input.routeSuspended };
    return out;
  }

  /**
   * 发送一条通知。永不抛错；返回发送结果。
   * @param {object} spec - `kind`、`language`（请求进入时的 `language.agent`）、`binding`、`decision`、`stage`、`attempts`、
   *   `elapsedMs`、`remainingMs`、`failureCategory`、`failureCode`、`provider`、`providerWaitMs`、`conclusion`、
   *   `denialKind`、`unverifiedFact`、`continueFrom`、`limit`、`agent`。
   */
  async function notify(spec) {
    const cfg = readSettings();
    // 语言时点（需求 §6.4.6）：规格带请求进入时的快照就用它，本次申请期间改全局语言不换语；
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
    // 摘录先处理再拼装（需求 §4.3）：通知正文由命令摘要与理由、范围等摘录拼成，命令摘录另有字节上限；
    // 若先按上限截短再统一处理，跨出边界的敏感值只剩前缀，出口规则匹配不到，通知里会留下原文片段。
    // 先把会进入摘录的字段按同一出口规则处理，再交给拼装；整段处理仍保留作第二道。
    let redactFailed = false;
    let composed = spec;
    if (typeof redact === 'function' && cfg.redactPatterns.length > 0) {
      try {
        composed = await redactClaimInputs(spec, cfg.redactPatterns);
      } catch {
        redactFailed = true;
      }
    }
    let text;
    if (!redactFailed) {
      text = composeNotification({ ...composed, kind, language });
      if (typeof redact === 'function' && cfg.redactPatterns.length > 0) {        try {
          const redacted = await redact(text, cfg.redactPatterns);
          if (typeof redacted === 'string') text = redacted;
          else redactFailed = true;
        } catch {
          redactFailed = true;
        }
      }
    }
    if (redactFailed) {
      // 处理失败：尽量保留不含正文的基础结果——去掉变量细节（理由、模型结论、故障事实），只留按类型选句的固定部分。
      // 规则命中的规则名、形态、命令键与升权档位是固定事实，不含命令正文，保留以维持同一句式的可读性。
      text = composeNotification({
        kind,
        language,
        // 降级正文不写「模型未提供判断理由」：调用方随后如实附上「无法传达已有理由」句。
        redactionFailed: true,
        binding: {
          toolName: spec.binding?.toolName,
          target: spec.binding?.target,
          ceiling: spec.binding?.ceiling,
          hardDeny: spec.binding?.hardDeny,
        },
        decision: {
          reason: spec.kind === 'failure' ? '[redaction-unavailable]' : '',
          rule: spec.decision?.rule,
        },
        stage: spec.stage,
        // 降级规格只保留核对状态（不带正文）：`unverified` 仍不附通用故障处置句，`failed` 保留「规则检查未完成」这一层。
        routeSuspended: spec.routeSuspended === null || typeof spec.routeSuspended !== 'object' ? undefined : spec.routeSuspended,
        attempts: spec.attempts,
        failureCategory: spec.failureCategory,
        failureCode: spec.failureCode === 'reviewer-config-invalid' ? undefined : spec.failureCode,
        provider: spec.provider,
        providerWaitMs: spec.providerWaitMs,
        modelCalls: spec.modelCalls,
        rateLimitRetries: spec.rateLimitRetries,
        afterRepair: spec.afterRepair === true ? true : undefined,
        occurredWhileQueued: spec.occurredWhileQueued,
        expiredBeforeQueue: spec.expiredBeforeQueue,
        noQueue: spec.noQueue,
        // 模型拒绝的分类是结构化判断，不含正文；理由与具体字段不带入降级文本。
        // 实际危险拒绝在降级文本中仍附适用条件与安全约束（都是固定句，不含正文）。
        // `redactionFailed` 降级不带模型正文，因此不按旧字段重算原因；只保留 `denial_kind` 的有效分类。
        denialKind: spec.denialKind ?? denialKindOf(spec.conclusion ?? {}),
        // 实报的风险等级（来源可信才保留）与加载状态是不含正文的事实；理由与旧范围字段不带入降级。
        // 缺等级时降级文本不写 §6.4.7 缺失句（模型正文没进文本，不能断言模型没报告）。
        conclusion: spec.conclusion === null || typeof spec.conclusion !== 'object'
          ? undefined
          : {
            policyLoaded: spec.conclusion.policyLoaded,
            risk: spec.conclusion.risk,
            riskSource: spec.conclusion.riskSource,
          },
        // 模型理由不进入降级文本，无法据此判定是否已带指定英文原句；英文原句随适用条件照附一次。
      });
      // 已有理由但无法安全传达时如实说明（需求 §6.4.6：不能把“无法传达”表现成“没有理由”）。
      const hadRationale = typeof spec.conclusion?.rationale === 'string' && spec.conclusion.rationale.trim().length > 0;
      if ((kind === 'model-deny' || kind === 'allowed') && hadRationale) {
        text += `\n${language === 'zh' ? '本通知未能提供模型给出的理由。' : 'This notice could not include the rationale the model provided.'}`;
      }
    }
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
