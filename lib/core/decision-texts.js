// lib/core/decision-texts.js — 审批入口各结论的两语文案（design §7.7 通知、§8.4 记录理由）与模型拒绝原因类别的推导。
// `language.agent` 是模型审查的工作语言（默认 en），`language.ui` 由 W7 渲染页面通知；
// 这里只提供入口层结论（规则直拒、目标上限、未知动作、超时、故障、取消、人工结论）的两语文本，
// 以及运行时审查端口与 gate 自产的超时／排队／装配／故障原因（它们进入同一种结论的 `{detail}`，
// 必须与外框同语，需求 §6.4.6「插件自己的原因按以下原文呈现」），
// 模型提示与解释器提醒在 W4 的 policy/zh.md、policy/en.md。取词缺键时回退英文并保留键名，不抛错。
// 模型拒绝的原因类别（ISS-608）只由 `denyCauseOf` 从结构化字段推导；通知原文按类别选句在 runtime/notify.js。
// 变化复核缺项与续核位置（需求 §4.3「说明缺的是什么」）的类别闭集与两语取词也在这里：审查器按结论产出
// 结构化字段，记录原因与通知 `{fact}`／`{source}` 都从同一张表取词，不把内部串塞进通知。

/**
 * 文案键闭集：与 gate 的结论种类一一对应；`unknown-target-*` 是 `unknown-subject` 的 `{detail}` 片段；
 * `port-*`／`queue-*`／`assemble-*`／`review-timeout`／`human-answered-first` 是运行时审查端口与 gate 自己
 * 产生的超时、排队、装配、故障原因（ISS-513：按请求进入时的 `language.agent` 取词，记录与通知同语）；
 * `unverified-*`／`continue-from`／`recheck-gap*` 是变化复核缺项与续核位置的两语片段。
 */
export const DECISION_TEXT_KEYS = Object.freeze([
  'hard', 'hard-h3', 'ceiling', 'unknown-subject', 'unknown-target-unparseable', 'unknown-target-mode', 'model-allow', 'model-deny', 'timeout', 'failure', 'cancelled', 'plugin-stopped', 'human-allow', 'human-deny', 'human-unavailable', 'reviewer-not-wired',
  'review-risk', 'review-authorization', 'review-rationale', 'review-not-provided', 'review-no-detail',
  'review-risk-missing', 'review-authorization-missing', 'review-rationale-missing',
  'assemble-timeout-queued', 'assemble-timeout-before-queue', 'assemble-timeout', 'assemble-failed', 'review-timeout', 'review-timeout-zero',
  'queue-full', 'queue-timeout', 'queue-timeout-no-queue', 'cancelled-while-queued', 'cancelled-while-human-wait', 'human-answered-first',
  'port-review-threw', 'port-invalid-verdict', 'port-human-handoff-threw', 'port-human-handoff-failed', 'port-human-handoff-not-wired', 'port-no-human-channel', 'port-internal-error',
  'unverified-session-material', 'unverified-pending-input', 'unverified-other', 'continue-from', 'recheck-gap', 'recheck-gap-continue',
  'permission-target', 'permission-target-revoked', 'permission-target-unverified', 'rule-check-failed',
]);

const TEXTS = Object.freeze({
  zh: Object.freeze({
    'hard': '专项规则 {rule} 命中：{detail}。文本形态命中，不等于实际执行删除。',
    'hard-h3': '专项规则 {rule} 命中：{detail}。这是远程内容或脚本执行入口的文本命中，不等于代码已实际执行。',
    'ceiling': '升权目标 {target} 超过 allowEscalationTo={ceiling}。',
    'unknown-subject': '动作无法辨认（{detail}），按 unknownSubject={policy} {verb}。',
    'unknown-target-unparseable': '升权目标无法识别：请求文本「{text}」',
    'unknown-target-mode': '模式 {mode} 不是合法升权目标',
    'model-allow': '模型审查允许：{detail}',
    'model-deny': '模型审查拒绝：{detail}',
    'timeout': '自动审查超时（{detail}），按拒绝结束。',
    'failure': '自动审查失败（{detail}），按拒绝结束。',
    'cancelled': '审批请求已取消。',
    'plugin-stopped': '插件已停用，审查中止，按拒绝结束。',
    'human-allow': '人工允许一次：{detail}',
    'human-deny': '人工拒绝：{detail}',
    'human-unavailable': '人工等待未取得允许（{detail}），按拒绝结束。',
    'reviewer-not-wired': '审查端口未接入，不产生允许。',
    'review-risk': '风险 {level}',
    'review-authorization': '授权 {level}',
    'review-rationale': '理由：{text}',
    'review-not-provided': '未提供',
    'review-no-detail': '未提供风险、授权和理由',
    'review-risk-missing': '风险：未提供',
    'review-authorization-missing': '授权：未提供',
    'review-rationale-missing': '理由：未提供',
    'assemble-timeout-queued': '装配环节超时（实际发生在排队）：审查预算在排队期间耗尽',
    'assemble-timeout-before-queue': '装配前审查预算已耗尽',
    'assemble-timeout': '装配超时：审查总时限已耗尽',
    'assemble-failed': '装配失败：{detail}',
    'review-timeout': '审查超时：总时限已耗尽',
    'review-timeout-zero': 'reviewer.timeoutMs=0，审查预算立即到点',
    'queue-full': '排队队列已满（queueMax={queueMax}），未进入审查',
    'queue-timeout': '排队超时（{waitedMs}ms），未进入审查',
    'queue-timeout-no-queue': '排队超时（不建立等待队列，queueMax=0），未进入审查',
    'cancelled-while-queued': '请求在排队期间已取消',
    'cancelled-while-human-wait': '等待人工决定期间请求已取消',
    'human-answered-first': '人工作答先到（{kind}），自动审查已中止',
    'port-review-threw': '审查端口抛出异常：{detail}',
    'port-invalid-verdict': '审查端口返回了无效的结论类别：{kind}',
    'port-human-handoff-threw': '人工转交抛出异常：{detail}',
    'port-human-handoff-failed': '人工转交失败：{detail}',
    'port-human-handoff-not-wired': '人工转交通道未接入',
    'port-no-human-channel': '没有可用的人工通道',
    'port-internal-error': '审批内部错误：{detail}',
    'unverified-session-material': '{source} 在审查材料固定后新增的会话材料',
    'unverified-pending-input': '{source} 已接收但尚未处理的输入',
    'unverified-other': '复核本次结论所需的审查材料',
    'continue-from': '{source} 事件序号 {from} 起',
    'recheck-gap': '缺项：{facts}',
    'recheck-gap-continue': '续核位置：{from}',
    'permission-target': '现有授权没有覆盖{scope}。',
    'permission-target-revoked': '用户已禁止或撤销{scope}，不要执行这项操作。',
    'permission-target-unverified': '无法核实{fact}，本次未自动允许。',
    'rule-check-failed': '规则检查未完成：{reason}。',
  }),
  en: Object.freeze({
    'hard': 'Hard rule {rule} matched: {detail}. A textual match, not proof that a deletion would actually run.',
    'hard-h3': 'Hard rule {rule} matched: {detail}. This is a text match for a remote-content or script-execution entry, not proof that code actually ran.',
    'ceiling': 'Escalation target {target} exceeds allowEscalationTo={ceiling}.',
    'unknown-subject': 'Action could not be identified ({detail}); unknownSubject={policy} {verb}.',
    'unknown-target-unparseable': 'escalation target not recognized: request text "{text}"',
    'unknown-target-mode': 'mode {mode} is not a valid escalation target',
    'model-allow': 'Model review allowed: {detail}',
    'model-deny': 'Model review denied: {detail}',
    'timeout': 'Automatic review timed out ({detail}); rejected.',
    'failure': 'Automatic review failed ({detail}); rejected.',
    'cancelled': 'The approval request was cancelled.',
    'plugin-stopped': 'Plugin stopped; review aborted and rejected.',
    'human-allow': 'Human allowed once: {detail}',
    'human-deny': 'Human denied: {detail}',
    'human-unavailable': 'No permission obtained from the human wait ({detail}); rejected.',
    'reviewer-not-wired': 'Review port not wired; no permission can be produced.',
    'review-risk': 'risk {level}',
    'review-authorization': 'authorization {level}',
    'review-rationale': 'Rationale: {text}',
    'review-not-provided': 'not provided',
    'review-no-detail': 'risk, authorization, and rationale not provided',
    'review-risk-missing': 'risk: not provided',
    'review-authorization-missing': 'authorization: not provided',
    'review-rationale-missing': 'Rationale: not provided',
    'assemble-timeout-queued': 'Material assembly timed out (it actually ran out while queued): the review budget was spent during the queue wait',
    'assemble-timeout-before-queue': 'The review budget was spent before material assembly',
    'assemble-timeout': 'Material assembly timed out: the total review time ran out',
    'assemble-failed': 'Material assembly failed: {detail}',
    'review-timeout': 'Model review timed out: the total review time ran out',
    'review-timeout-zero': 'reviewer.timeoutMs=0, so the review budget expired immediately',
    'queue-full': 'The queue is full (queueMax={queueMax}); the request did not reach review',
    'queue-timeout': 'Queue wait timed out ({waitedMs}ms); the request did not reach review',
    'queue-timeout-no-queue': 'Queue wait timed out (no waiting queue, queueMax=0); the request did not reach review',
    'cancelled-while-queued': 'request cancelled while queued',
    'cancelled-while-human-wait': 'request cancelled while waiting for human',
    'human-answered-first': 'A human answer arrived first ({kind}); automatic review was aborted',
    'port-review-threw': 'review threw: {detail}',
    'port-invalid-verdict': 'invalid review verdict: {kind}',
    'port-human-handoff-threw': 'human handoff threw: {detail}',
    'port-human-handoff-failed': 'human handoff failed: {detail}',
    'port-human-handoff-not-wired': 'human handoff not wired',
    'port-no-human-channel': 'no human channel',
    'port-internal-error': 'approval internal error: {detail}',
    'unverified-session-material': 'new session material in {source} since the review material was captured',
    'unverified-pending-input': 'accepted input awaiting processing in {source}',
    'unverified-other': 'the review material needed to recheck this decision',
    'continue-from': '{source} from event number {from}',
    'recheck-gap': 'unverified: {facts}',
    'recheck-gap-continue': 'continue from: {from}',
    'permission-target': 'Existing authorization does not cover {scope}.',
    'permission-target-revoked': 'The user prohibited or withdrew permission for {scope}. Do not perform this action.',
    'permission-target-unverified': '{fact} could not be verified. This request was not automatically approved.',
    'rule-check-failed': 'The rule check did not finish: {reason}.',
  }),
});

/** `unknownSubject` 取值对应的动词。 */
const VERBS = Object.freeze({ zh: { reject: '拒绝', review: '带缺失说明进入审查' }, en: { reject: 'rejected', review: 'sent to review with the gap stated' } });

/**
 * 模型拒绝的原因类别闭集（ISS-608；需求 §4.3、§6.4.6 通知表「模型判危险」「授权明确不覆盖」「已禁止或撤销」三行）。
 * 类别只从模型结论的结构化字段推导，不解析已拼好的理由文本，也不从单一等级倒推原因。
 */
export const DENY_CAUSES = Object.freeze(['risk', 'authorization', 'prohibited', 'unclassified', 'no-reason']);

/** 等级来源可信：模型实报；端口未标来源时沿用（旧端口），显式标为未提供或补值的不采用。 */
const levelTrusted = (source) => source === undefined || source === null || source === '' || source === 'model';

/**
 * 推导模型拒绝的原因类别（ISS-608）。只读结构化字段：不解析已拼好的理由文本，也不从单一等级倒推原因。
 * - `prohibited`：模型拒绝附带结构化的撤销／禁止范围（`prohibitedScope` 非空）。变化复核只报「有相关
 *   变化」，不冒充用户已禁止；没有这个字段就不选禁止句。
 * - `authorization`：模型给出 `missingScope` 或 `unverifiedFact`（只说授权没有覆盖的范围或未能核实的事实，
 *   不套用安全拒绝的约束句），或 `risk_level=high` 且 `user_authorization` 为 `low`／`unknown`。
 * - `risk`：`risk_level=critical`。需求 §3.3「严重风险拒绝」，输出契约又禁止 `allow` 配 `critical`，
 *   `deny`+`critical` 只能是严重风险拒绝；这是结论自己给出的危险，不是从等级猜原因。
 *   低或中风险配低授权不据此推断——低授权等级单独不能证明拒绝原因。
 * - `risk` 另含 `risk_level=high` 的其他组合：模型实报了高风险，拒绝按危险处置；只有 `high` 配
 *   `low`／`unknown` 授权才归授权不足。
 * - `unclassified`：模型给了理由，但结构化字段不能可靠分类；通知复用审批卡的中立拒绝句，理由作数据。
 * - `no-reason`：合法 `deny` 而风险、授权、理由都未提供。
 * @param {{risk?: string, authorization?: string, rationale?: string, riskSource?: string, authorizationSource?: string, rationaleSource?: string, prohibitedScope?: string, missingScope?: string, unverifiedFact?: string}} conclusion
 * @returns {string} {@link DENY_CAUSES} 之一。
 */
export function denyCauseOf(conclusion) {
  const prohibitedScope = typeof conclusion?.prohibitedScope === 'string' ? conclusion.prohibitedScope.trim() : '';
  if (prohibitedScope.length > 0) return 'prohibited';
  const missingScope = typeof conclusion?.missingScope === 'string' ? conclusion.missingScope.trim() : '';
  const unverifiedFact = typeof conclusion?.unverifiedFact === 'string' ? conclusion.unverifiedFact.trim() : '';
  if (missingScope.length > 0 || unverifiedFact.length > 0) return 'authorization';
  const risk = levelTrusted(conclusion?.riskSource) ? conclusion?.risk : undefined;
  const authorization = levelTrusted(conclusion?.authorizationSource) ? conclusion?.authorization : undefined;
  if (risk === 'critical') return 'risk';
  if (risk === 'high' && (authorization === 'low' || authorization === 'unknown')) return 'authorization';
  if (risk === 'high') return 'risk';
  const rationale = typeof conclusion?.rationale === 'string' ? conclusion.rationale.trim() : '';
  return rationale.length > 0 ? 'unclassified' : 'no-reason';
}

/**
 * 取一条结论文案。
 * @param {'zh' | 'en'} language
 * @param {string} key - {@link DECISION_TEXT_KEYS} 之一。
 * @param {Record<string, string|number|undefined>} [params]
 * @returns {string}
 */
export function decisionText(language, key, params = {}) {
  const lang = language === 'zh' ? 'zh' : 'en';
  const table = TEXTS[lang];
  const template = table[key] ?? TEXTS.en[key] ?? key;
  return template.replace(/\{(\w+)\}/gu, (_, name) => {
    if (name === 'verb') return VERBS[lang][params.policy] ?? VERBS[lang][params.policy];
    const value = params[name];
    return value === undefined || value === null || value === '' ? '' : String(value);
  });
}

/**
 * 把模型结论中实际提供的风险、授权与理由拼成一段说明，供 `model-allow` / `model-deny` 的 `{detail}`
 * 和审查记录使用。三项都未提供时明确写“未提供”，不从结论倒推等级。
 * @param {'zh' | 'en'} language
 * @param {{risk_level?: string, user_authorization?: string, rationale?: string}} conclusion
 * @returns {string}
 */
export function reviewConclusionDetail(language, conclusion) {
  const lang = language === 'zh' ? 'zh' : 'en';
  const risk = conclusion?.risk_level;
  const authorization = conclusion?.user_authorization;
  const rationale = typeof conclusion?.rationale === 'string' ? conclusion.rationale.trim() : '';
  if (risk === undefined && authorization === undefined && rationale.length === 0) {
    return decisionText(lang, 'review-no-detail');
  }
  const parts = [
    risk === undefined ? decisionText(lang, 'review-risk-missing') : decisionText(lang, 'review-risk', { level: risk }),
    authorization === undefined ? decisionText(lang, 'review-authorization-missing') : decisionText(lang, 'review-authorization', { level: authorization }),
    rationale.length > 0 ? decisionText(lang, 'review-rationale', { text: rationale }) : decisionText(lang, 'review-rationale-missing'),
  ];
  return parts.join(lang === 'zh' ? '；' : '; ');
}

/**
 * 变化复核缺项的类别闭集（需求 §4.3「说明缺的是什么」；design §3.8「报告来源和缺项」）。类别只说明缺的是
 * 哪一类事实，不带内部字段名：
 * - `session-material`：某个来源在审查材料固定后新增的会话材料（事件读取失败，无法确认其中没有撤销或限缩）；
 * - `pending-input`：某个来源已接收但尚未处理的输入（投影缺失或不可读）；
 * - `other`：复核期间重新装配失败，或无法按已知成因归类。
 * 当前复核只读会话事件与待处理输入，没有历史工具读取参与，因此没有 `history` 一类。
 */
export const UNVERIFIED_FACT_ROLES = Object.freeze(['session-material', 'pending-input', 'other']);

/** 缺项成因闭集：决定性来源不可核的几种成因；`gap-unscanned` 是类别补扫仍覆盖不到的空隙，`unclassified` 是认不出成因时的如实记录，不猜类别。 */
export const UNVERIFIED_FACT_KINDS = Object.freeze(['source-unreadable', 'projection-missing', 'pending-input-unreadable', 'reassembly-failed', 'gap-unscanned', 'unclassified']);

/** 来源角色的显示名：`current`／`parent`／`root` 取需求 §6.4.7 的同一行；`ancestor` 是初装配记了缺口的祖先来源。 */
const SOURCE_ROLE_TEXT = Object.freeze({
  zh: Object.freeze({ current: '当前会话', parent: '父会话', root: '根会话', ancestor: '祖先会话' }),
  en: Object.freeze({ current: 'the current session', parent: 'the parent session', root: 'the root session', ancestor: 'the ancestor session' }),
});

/** 来源的可读名称：角色加会话标识；角色认不出只写「会话」，没有标识时只写角色。 */
function sourceLabelOf(lang, item) {
  const role = typeof item?.sourceRole === 'string' && Object.hasOwn(SOURCE_ROLE_TEXT[lang], item.sourceRole) ? item.sourceRole : undefined;
  const label = role === undefined ? (lang === 'zh' ? '会话' : 'the session') : SOURCE_ROLE_TEXT[lang][role];
  const id = typeof item?.sessionId === 'string' && item.sessionId.length > 0 ? item.sessionId : '';
  return id.length > 0 ? `${label} ${id}` : label;
}

/** 单项或数组统一成数组，去掉不是对象的项。 */
const itemsOf = (value) => (Array.isArray(value) ? value : [value]).filter((item) => item !== null && typeof item === 'object');

/** 并列片段的连接：中文用顿号，英文最后一项前用 and（三项起按英文习惯加逗号）。 */
function joinList(lang, parts) {
  if (lang === 'zh') return parts.join('、');
  if (parts.length <= 1) return parts.join('');
  return parts.length === 2 ? `${parts[0]} and ${parts[1]}` : `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}`;
}

/**
 * 缺项的 `{fact}` 文本（需求 §6.4.6「无法核实{fact}」「{fact} could not be verified」两行的占位）。
 * 同一来源的多条成因若文本相同只写一次；一条都没有时返回空串，由调用方决定备用句。
 * @param {'zh' | 'en'} language
 * @param {object|object[]} fact - `{ role, kind, sessionId?, sourceRole? }` 或其数组。
 * @returns {string}
 */
export function unverifiedFactText(language, fact) {
  const lang = language === 'zh' ? 'zh' : 'en';
  const parts = [];
  for (const item of itemsOf(fact)) {
    // 权限变更核对没有更具体的缺项时，用需求 §6.4.5 第 623 行指定的说法，不用通用备用句。
    if (item?.permissionTarget === true) {
      const text = permissionTargetFact(lang);
      if (!parts.includes(text)) parts.push(text);
      continue;
    }
    const role = UNVERIFIED_FACT_ROLES.includes(item?.role) ? item.role : 'other';
    const text = decisionText(lang, `unverified-${role}`, { source: sourceLabelOf(lang, item) });
    if (text.length > 0 && !parts.includes(text)) parts.push(text);
  }
  return joinList(lang, parts);
}

/**
 * 续核位置的 `{source}` 文本（需求 §6.4.6「可从{source}继续核对」「You can continue checking {source}」的占位）：
 * 某会话从某个事件序号起尚未查过。没有带事件序号的位置时返回空串，调用方不输出继续句。
 * @param {'zh' | 'en'} language
 * @param {object|object[]} continueFrom - `{ sessionId, sourceRole?, fromSeq, toSeq? }` 或其数组。
 * @returns {string}
 */
export function continueFromText(language, continueFrom) {
  const lang = language === 'zh' ? 'zh' : 'en';
  const parts = [];
  for (const item of itemsOf(continueFrom)) {
    if (typeof item.sessionId !== 'string' || item.sessionId.length === 0 || !Number.isSafeInteger(item.fromSeq) || item.fromSeq < 0) continue;
    const text = decisionText(lang, 'continue-from', { source: sourceLabelOf(lang, item), from: item.fromSeq });
    if (text.length > 0 && !parts.includes(text)) parts.push(text);
  }
  return joinList(lang, parts);
}

/**
 * 审查端口原因里的缺项说明：随结论进入记录理由与待答卡片，和通知用同一张表取词。两项都没有时返回空串。
 * @param {'zh' | 'en'} language
 * @param {{unverifiedFact?: object|object[], continueFrom?: object|object[]}} gap
 * @returns {string}
 */
export function recheckGapDetail(language, gap) {
  const lang = language === 'zh' ? 'zh' : 'en';
  const facts = unverifiedFactText(lang, gap?.unverifiedFact);
  const from = continueFromText(lang, gap?.continueFrom);
  const parts = [];
  if (facts.length > 0) parts.push(decisionText(lang, 'recheck-gap', { facts }));
  if (from.length > 0) parts.push(decisionText(lang, 'recheck-gap-continue', { from }));
  return parts.join(lang === 'zh' ? '；' : '; ');
}

/** `{scope}` 最多列出的对象数；超出的对象不再列，避免通知过长。 */
export const PERMISSION_TARGET_SCOPE_MAX = 20;

/**
 * 点名核对原因句里的 `{scope}`：没有被点名的对象，按「、」或逗号连接（最多 20 个）；
 * 取不到对象时用通知现有的通用写法「本次操作（{tool}，请求 {target}）」。
 * 已核实的撤销（`revoked`）没有对象时用「本次权限变更」，不拿工具名和请求档位代填。
 * 通知与人工卡片都取这一个值（设计 §7.7、§10.4）。
 * @param {'zh' | 'en'} language
 * @param {{tool?: string, target?: string, uncovered?: Array<string|{target?: string}>, revoked?: boolean}} [input]
 * @returns {string}
 */
export function permissionTargetScope(language, input = {}) {
  const lang = language === 'zh' ? 'zh' : 'en';
  const objects = (Array.isArray(input.uncovered) ? input.uncovered : [])
    .map((item) => (typeof item === 'string' ? item : item?.target))
    .filter((item) => typeof item === 'string' && item.trim().length > 0)
    .slice(0, PERMISSION_TARGET_SCOPE_MAX);
  if (objects.length > 0) return objects.join(lang === 'zh' ? '、' : ', ');
  if (input.revoked === true) return lang === 'zh' ? '本次权限变更' : 'this permission change';
  const tool = typeof input.tool === 'string' && input.tool.length > 0 ? input.tool : (lang === 'zh' ? '未知工具' : 'unknown tool');
  const target = typeof input.target === 'string' && input.target.length > 0 ? input.target : '';
  return lang === 'zh'
    ? `本次操作（${tool}${target ? `，请求 ${target}` : ''}）`
    : `this action (${tool}${target ? `, requested ${target}` : ''})`;
}

/** 无法核实句里的 `{fact}`：需求 §6.4.5 第 623 行指定的具体说法，不用笼统的「本次操作所需的事实」。 */
export function permissionTargetFact(language) {
  return language === 'en'
    ? 'whether the existing authorization covers this permission change'
    : '已有授权是否覆盖本次权限变更';
}

/** 撤销句的 `{scope}`：有未点名对象时列对象；没有时用本次权限变更这一可核实范围，不拿工具名/档位代填。 */
function revokedScopeOf(language, input) {
  const explicit = typeof input.scope === 'string' && input.scope.trim().length > 0 ? input.scope.trim() : '';
  if (explicit.length > 0) return explicit;
  return permissionTargetScope(language, { ...input, revoked: true });
}

/**
 * 点名核对的原因句（设计 §5.2、§7.7）：只按 `status` 选模板，值作普通文本单次替换。
 * @param {'zh' | 'en'} language
 * @param {{status?: string, revoked?: boolean, uncovered?: Array<string|{target?: string}>, tool?: string, target?: string}} [input]
 * @returns {string}
 */
export function permissionTargetReason(language, input = {}) {
  const lang = language === 'zh' ? 'zh' : 'en';
  if (input.status === 'not-named') {
    if (input.revoked === true) {
      return decisionText(lang, 'permission-target-revoked', { scope: revokedScopeOf(lang, input) });
    }
    return decisionText(lang, 'permission-target', { scope: permissionTargetScope(lang, input) });
  }
  if (input.status === 'unverified') {
    // 授权已被后续用户消息撤销：这是已核实的事实，用需求 §6.4.6 的撤销句与可核实范围，
    // 不能再说成「无法核实」，也不另造需求没有的新句。
    if (input.revoked === true) {
      return decisionText(lang, 'permission-target-revoked', { scope: revokedScopeOf(lang, input) });
    }
    const fact = permissionTargetFact(lang);
    return decisionText(lang, 'permission-target-unverified', { fact: lang === 'en' ? fact.charAt(0).toUpperCase() + fact.slice(1) : fact });
  }
  // 故障原因只取一行人可读摘要，稳定错误码留在审计与记录里（design §7.5 第 558 行）。
  const raw = typeof input.reason === 'string' && input.reason.trim().length > 0
    ? input.reason.trim().split(/\r?\n/u)[0].trim()
    : (typeof input.errorSummary === 'string' ? input.errorSummary.trim().split(/\r?\n/u)[0].trim() : '');
  const reason = raw.length > 0 ? raw : (lang === 'zh' ? '核对过程中出现意外错误' : 'an unexpected error occurred during the check');
  return decisionText(lang, 'rule-check-failed', { reason });
}
