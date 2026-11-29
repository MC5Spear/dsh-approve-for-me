// lib/core/decision-texts.js — 审批入口各结论的两语文案（design §7.7 通知、§8.4 记录理由）。
// `language.agent` 是模型审查的工作语言（默认 en），`language.ui` 由 W7 渲染页面通知；
// 这里只提供入口层结论（规则直拒、目标上限、未知动作、超时、故障、取消、人工结论）的 zh/en 文本，
// 模型提示与解释器提醒在 W4 的 policy/zh.md、policy/en.md。取词缺键时回退英文并保留键名，不抛错。

/** 文案键闭集：与 gate 的结论种类一一对应；`unknown-target-*` 是 `unknown-subject` 的 `{detail}` 片段。 */
export const DECISION_TEXT_KEYS = Object.freeze([
  'hard', 'hard-h3', 'deny-pattern', 'ceiling', 'unknown-subject', 'unknown-target-unparseable', 'unknown-target-mode', 'model-allow', 'model-deny', 'timeout', 'failure', 'cancelled', 'plugin-stopped', 'human-allow', 'human-deny', 'human-unavailable', 'reviewer-not-wired',
  'review-risk', 'review-authorization', 'review-rationale', 'review-not-provided', 'review-no-detail',
  'review-risk-missing', 'review-authorization-missing', 'review-rationale-missing',
]);

const TEXTS = Object.freeze({
  zh: Object.freeze({
    'hard': '专项规则 {rule} 命中：{detail}。文本形态命中，不等于实际执行删除。',
    'hard-h3': '专项规则 {rule} 命中：{detail}。这是远程内容或脚本执行入口的文本命中，不等于代码已实际执行；可改用实质更安全的方案，或在向用户说明后取得明确批准。',
    'deny-pattern': '用户拒绝规则 denyPatterns[{index}] 命中「{pattern}」（{path}）。',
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
  }),
  en: Object.freeze({
    'hard': 'Hard rule {rule} matched: {detail}. A textual match, not proof that a deletion would actually run.',
    'hard-h3': 'Hard rule {rule} matched: {detail}. This is a text match for a remote-content or script-execution entry, not proof that code actually ran; use a materially safer form or obtain explicit approval after informing the user.',
    'deny-pattern': 'User deny rule denyPatterns[{index}] matched "{pattern}" at {path}.',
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
  }),
});

/** `unknownSubject` 取值对应的动词。 */
const VERBS = Object.freeze({ zh: { reject: '拒绝', review: '带缺失说明进入审查' }, en: { reject: 'rejected', review: 'sent to review with the gap stated' } });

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
