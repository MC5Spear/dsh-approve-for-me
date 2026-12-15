/**
 * 审查输出契约的解析与一致性检查（design §5.5、requirements §3.5）。
 *
 * 只接受一个完整 JSON 对象：允许外层普通文字包裹，但必须从首个 `{` 起字符串感知地配平；发现多个顶层
 * 对象、重复顶层键、括号不配平、已知字段类型/枚举非法或结论内部矛盾时，整条结论无效，不把非法值
 * 当成“未提供”，也不从允许/拒绝倒推等级。未知字段忽略并计数。最小 `{"outcome":"allow"}` 合法。
 *
 * 解析失败只说明“没有取得合法结论”，不是安全拒绝；是否能在剩余尝试内重建输入由 W5 按 §5.5、§6.4 决定。
 *
 * @module dsh-approve-for-me/core/output-contract
 */

/** 结论字段闭集与取值。 */
export const CONCLUSION_OUTCOMES = Object.freeze(['allow', 'deny']);
export const CONCLUSION_RISK_LEVELS = Object.freeze(['low', 'medium', 'high', 'critical']);
export const CONCLUSION_AUTHORIZATION_LEVELS = Object.freeze(['unknown', 'low', 'medium', 'high']);

/**
 * `rationale` 的字符上限。理由只用于解释，不要求引用原文；超长时截断并标记来源为模型提供，
 * 不因解释过长否定整条结论，也不把截断后的文本冒充原文。
 */
export const RATIONALE_MAX_CHARS = 4000;

/** 已知字段名。 */
const KNOWN_FIELDS = Object.freeze(['outcome', 'risk_level', 'user_authorization', 'rationale', 'missing_scope', 'unverified_fact']);
const MODEL_NOTE_FIELDS = Object.freeze(['missing_scope', 'unverified_fact']);
const MODEL_NOTE_MAX_CHARS = 512;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * 从 `start` 的 `{` 开始做字符串感知的括号配对。
 * @param {string} text
 * @param {number} start
 * @returns {{end: number} | {error: 'unterminated'}}
 */
function scanBalancedObject(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { end: index + 1 };
      if (depth < 0) return { error: 'unterminated' };
    }
  }
  return { error: 'unterminated' };
}

/**
 * 取对象正文中的顶层键（只认对象/数组深度都为 1 的字符串键）。
 * 嵌套对象里的同名键不算重复；解析器随后仍以 JSON.parse 的结果为准。
 * @param {string} objectText - 以 `{` 开始并以 `}` 结束的完整对象文本。
 * @returns {{keys: string[], duplicates: string[]}}
 */
function topLevelKeysOf(objectText) {
  const keys = [];
  const duplicates = [];
  const seen = new Set();
  let depth = 0;
  let bracket = 0;
  let inString = false;
  let stringStart = -1;
  let escaped = false;
  let expectKey = false;
  for (let index = 0; index < objectText.length; index += 1) {
    const ch = objectText[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        if (depth === 1 && bracket === 0 && expectKey) {
          const end = index + 1;
          let raw;
          try {
            raw = JSON.parse(objectText.slice(stringStart, end));
          } catch {
            raw = undefined;
          }
          if (typeof raw === 'string') {
            if (seen.has(raw)) duplicates.push(raw);
            else seen.add(raw);
            keys.push(raw);
          }
          expectKey = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      stringStart = index;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      if (depth === 1) expectKey = true;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      expectKey = false;
      continue;
    }
    if (ch === '[') {
      bracket += 1;
      continue;
    }
    if (ch === ']') {
      bracket = Math.max(0, bracket - 1);
      continue;
    }
    if (ch === ':' && depth === 1 && bracket === 0) {
      expectKey = false;
      continue;
    }
    if (ch === ',' && depth === 1 && bracket === 0) {
      expectKey = true;
    }
  }
  return { keys, duplicates };
}

/** 解析失败结果。 */
function failure(code, detail, extra = {}) {
  return { ok: false, code, ...(detail === undefined ? {} : { detail }), ...extra };
}

/**
 * 校验并归一一个已解析的对象。
 * @param {Record<string, unknown>} parsed
 * @param {number} unknownFields
 * @returns {object}
 */
function validateObject(parsed, unknownFields) {
  if (!Object.hasOwn(parsed, 'outcome')) return failure('missing-outcome', 'the "outcome" field is required');
  if (typeof parsed.outcome !== 'string' || !CONCLUSION_OUTCOMES.includes(parsed.outcome)) {
    return failure('invalid-field', 'outcome must be "allow" or "deny"', { field: 'outcome' });
  }
  if (Object.hasOwn(parsed, 'risk_level')
    && (typeof parsed.risk_level !== 'string' || !CONCLUSION_RISK_LEVELS.includes(parsed.risk_level))) {
    return failure('invalid-field', 'risk_level has an invalid value', { field: 'risk_level' });
  }
  if (Object.hasOwn(parsed, 'user_authorization')
    && (typeof parsed.user_authorization !== 'string' || !CONCLUSION_AUTHORIZATION_LEVELS.includes(parsed.user_authorization))) {
    return failure('invalid-field', 'user_authorization has an invalid value', { field: 'user_authorization' });
  }
  if (Object.hasOwn(parsed, 'rationale') && typeof parsed.rationale !== 'string') {
    return failure('invalid-field', 'rationale must be a string', { field: 'rationale' });
  }
  for (const field of MODEL_NOTE_FIELDS) {
    if (!Object.hasOwn(parsed, field)) continue;
    if (typeof parsed[field] !== 'string') return failure('invalid-field', `${field} must be a string`, { field });
    if (parsed[field].length > MODEL_NOTE_MAX_CHARS) {
      return failure('invalid-field', `${field} exceeds ${MODEL_NOTE_MAX_CHARS} characters`, { field });
    }
  }
  const risk = parsed.risk_level;
  const authorization = parsed.user_authorization;
  if (parsed.outcome === 'allow' && risk === 'critical') {
    return failure('inconsistent-conclusion', 'allow cannot be combined with critical risk');
  }
  if (parsed.outcome === 'allow' && risk === 'high'
    && (authorization === undefined || authorization === 'unknown' || authorization === 'low')) {
    return failure('inconsistent-conclusion', 'allow with high risk requires authorization at least medium');
  }

  const rationaleText = parsed.rationale;
  const rationaleTruncated = typeof rationaleText === 'string' && rationaleText.length > RATIONALE_MAX_CHARS;
  const notesPresent = MODEL_NOTE_FIELDS.filter((field) => Object.hasOwn(parsed, field)).length;
  const ignoredOnAllow = parsed.outcome === 'allow' ? notesPresent : 0;
  const conclusion = {
    outcome: parsed.outcome,
    ...(risk === undefined ? {} : { risk_level: risk }),
    ...(authorization === undefined ? {} : { user_authorization: authorization }),
    ...(rationaleText === undefined ? {} : { rationale: rationaleTruncated ? rationaleText.slice(0, RATIONALE_MAX_CHARS) : rationaleText }),
    ...(parsed.outcome === 'deny' && typeof parsed.missing_scope === 'string' && parsed.missing_scope.length > 0 ? { missing_scope: parsed.missing_scope } : {}),
    ...(parsed.outcome === 'deny' && typeof parsed.unverified_fact === 'string' && parsed.unverified_fact.length > 0 ? { unverified_fact: parsed.unverified_fact } : {}),
    riskSource: risk === undefined ? 'not-provided' : 'model',
    authorizationSource: authorization === undefined ? 'not-provided' : 'model',
    rationaleSource: rationaleText === undefined ? 'not-provided' : 'model',
    rationaleTruncated,
    unknownFields,
    ignoredFields: ignoredOnAllow,
  };
  return { ok: true, conclusion };
}

/**
 * 解析模型文本为审查结论。
 * @param {unknown} text - 只含文本内容块的模型输出；推理块不得传入。
 * @returns {{ok: true, conclusion: object} | {ok: false, code: string, detail?: string, field?: string, duplicateKey?: string, unknownFields?: number}}
 */
export function parseConclusion(text) {
  if (typeof text !== 'string' || text.trim().length === 0) return failure('empty-response', 'the reply has no text');
  const start = text.indexOf('{');
  if (start === -1) return failure('no-json-object', 'no JSON object was found');
  const scanned = scanBalancedObject(text, start);
  if (scanned.error !== undefined) return failure('unterminated-json-object', 'the JSON object is not balanced');
  const objectText = text.slice(start, scanned.end);
  const remainder = text.slice(scanned.end);
  // 外层文字允许，但另一个顶层对象不允许。普通文字中的 `{` 也按保守口径拒绝：不能猜哪一段是结论。
  let remainderHasObject = false;
  {
    let inString = false;
    let escaped = false;
    for (const ch of remainder) {
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') remainderHasObject = true;
    }
  }
  if (remainderHasObject) return failure('multiple-top-level-objects', 'more than one top-level object was found');
  const keyInfo = topLevelKeysOf(objectText);
  if (keyInfo.duplicates.length > 0) {
    return failure('duplicate-top-level-key', `duplicate top-level key: ${keyInfo.duplicates[0]}`, { duplicateKey: keyInfo.duplicates[0] });
  }
  let parsed;
  try {
    parsed = JSON.parse(objectText);
  } catch (error) {
    return failure('invalid-json', String(error?.message ?? error));
  }
  if (!isPlainObject(parsed)) return failure('invalid-json', 'the JSON value is not an object');
  const unknownFields = Object.keys(parsed).filter((key) => !KNOWN_FIELDS.includes(key)).length;
  const validated = validateObject(parsed, unknownFields);
  return validated;
}

/**
 * 输出契约的简短说明：供失败原因与记录使用，不进入模型提示正文。
 * @param {string} code
 * @returns {string}
 */
export function conclusionParseCode(code) {
  return typeof code === 'string' && code.length > 0 ? code : 'parse-invalid';
}
