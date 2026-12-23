/**
 * 历史拒绝文案的真实来源索引与插件注记（design §7、需求 §3.1、§6.4）。
 *
 * 宿主对非用户决定的拒绝也常写「the user rejected…」；插件按自身结算记录
 * `(event.sessionId, callId)` 对照真实决定来源，在审查输入里附加 `plugin-note`。
 * 只改审查材料文本，不改宿主事件、不写会话日志。
 */

/** 宿主通用拒绝文案（design §7）：只有匹配它的工具报错才查来源并附注。 */
export const HOST_REFUSAL_PATTERN = /SANDBOX_ESCALATION_REJECTED|the user rejected escalating|APPROVAL_(?:REJECTED|CANCELLED)/u;

/** 插件注记可用的五种来源词（宪章 `plugin-note` 标签集，design §7 + §13.2 待决 1 默认）。 */
export const REFUSAL_TAGS = Object.freeze(['review-timeout', 'provider-rate-limit', 'model-deny', 'hard-rule', 'plugin-failure']);

const NOTE_PREFIX = Object.freeze({
  zh: '[plugin-note: 此前的拒绝来自',
  en: '[plugin-note: this earlier refusal came from',
});
const NOTE_SUFFIX = Object.freeze({
  zh: '，不是用户直接拒绝或撤销委托]',
  en: ', NOT a direct user rejection or mandate revocation]',
});
export const HOST_REFUSAL_NOTE_UNINDEXED = Object.freeze({
  zh: '[plugin-note: 插件没有这次拒绝的记录；它可能不是用户的直接拒绝]',
  en: '[plugin-note: the plugin has no record of this refusal; it may not be a direct user rejection]',
});

/** 按界面/审查语言生成插件注记；未知标签返回 undefined。 */
export function pluginNoteOf(tag, language = 'en') {
  const lang = language === 'zh' ? 'zh' : 'en';
  if (tag === 'unindexed') return HOST_REFUSAL_NOTE_UNINDEXED[lang];
  if (!REFUSAL_TAGS.includes(tag)) return undefined;
  return `${NOTE_PREFIX[lang]} ${tag}${NOTE_SUFFIX[lang]}`;
}

/**
 * 插件结算记录 → 注记标签：真实用户拒绝/人工允许/取消返回 `'none'`（不附注）。
 * | 记录 | 标签 |
 * | human rejected | none（真实用户拒绝；人工允许同样不标） |
 * | hard / rule | hard-rule |
 * | model | model-deny |
 * | timeout | review-timeout |
 * | failure + provider-rate-limited / rate-limit-wait-exceeded | provider-rate-limit |
 * | 其他 failure / cancelled / unknown | plugin-failure |
 * @param {object|undefined|null} record
 * @returns {string}
 */
export function refusalTagOf(record) {
  if (record === null || record === undefined || typeof record !== 'object') return 'unindexed';
  if (record.decisionSource === 'human') return 'none';
  if (record.decisionRuleKind === 'hard' || record.decisionSource === 'rule') return 'hard-rule';
  if (record.decisionSource === 'model') return 'model-deny';
  if (record.decisionSource === 'timeout') return 'review-timeout';
  if (record.decisionSource === 'failure') {
    return (record.failureCode === 'provider-rate-limited' || record.failureCode === 'rate-limit-wait-exceeded')
      ? 'provider-rate-limit'
      : 'plugin-failure';
  }
  if (record.decisionSource === 'cancelled' || record.decisionSource === 'unknown') return 'plugin-failure';
  return 'plugin-failure';
}

/**
 * 统一的拒绝来源注记判定：初始装配与历史工具共用，保证模型翻查旧消息时得到同一标签/说明。
 * @param {unknown} text - 工具结果正文。
 * @param {{sessionId?: string, callId?: string, isError?: boolean, lookup?: Function, language?: string}} options
 * @returns {{tag: string, note: string, unindexed: boolean} | undefined}
 */
export function refusalNoteOf(text, options = {}) {
  if (options.isError !== true || typeof text !== 'string' || !HOST_REFUSAL_PATTERN.test(text)) return undefined;
  const record = typeof options.lookup === 'function' ? options.lookup(options.sessionId, options.callId) : undefined;
  const tag = record === undefined ? 'unindexed' : refusalTagOf(record);
  if (tag === 'none') return undefined;
  const note = pluginNoteOf(tag, options.language);
  if (note === undefined) return undefined;
  return { tag, note, unindexed: record === undefined };
}

const INDEX_KEYS = Object.freeze(['decisionSource', 'decisionRuleKind', 'failureCode', 'finalOutcome']);

/**
 * 最近 2000 条结算行的内存索引（design §7）：键为 `(sessionId, callId)`。
 * 只保存摘要字段（不受正文采集档影响）；查询使用事件所属的 sessionId。
 * @param {{max?: number}} [options]
 */
export function createRefusalIndex(options = {}) {
  const max = Number.isSafeInteger(options.max) && options.max > 0 ? options.max : 2000;
  const byKey = new Map();
  const order = [];
  const keyOf = (sessionId, callId) => `${sessionId}\u0000${callId}`;
  /** 登记一条结算行（kind 缺省或为 settle 时）。返回是否登记。 */
  function record(row) {
    if (row === null || typeof row !== 'object') return false;
    if (row.kind !== undefined && row.kind !== 'settle') return false;
    const sessionId = typeof row.sessionId === 'string' && row.sessionId.length > 0 ? row.sessionId : undefined;
    const callId = typeof row.callId === 'string' && row.callId.length > 0 ? row.callId : undefined;
    if (sessionId === undefined || callId === undefined) return false;
    const key = keyOf(sessionId, callId);
    const summary = { sessionId, callId };
    for (const field of INDEX_KEYS) {
      if (typeof row[field] === 'string' || row[field] === null) summary[field] = row[field];
    }
    if (!byKey.has(key)) order.push(key);
    byKey.set(key, summary);
    while (order.length > max) {
      const oldest = order.shift();
      byKey.delete(oldest);
    }
    return true;
  }
  /** 按事件所属会话与调用标识查询；无记录返回 undefined。 */
  function lookup(sessionId, callId) {
    if (typeof sessionId !== 'string' || typeof callId !== 'string') return undefined;
    return byKey.get(keyOf(sessionId, callId));
  }
  return { record, lookup, size: () => byKey.size };
}
