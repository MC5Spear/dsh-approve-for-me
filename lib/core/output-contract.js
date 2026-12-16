/**
 * 审查输出契约的解析与一致性检查（design §5.5、requirements §3.5）。
 *
 * 先确定外层结构，再读结论。去除空白后整体是合法 JSON 时只接受单个顶层对象，顶层数组、字符串和标量
 * 不再向内找对象；带普通说明或代码围栏时，按 JSON 字符串、转义及对象和数组的嵌套关系找出全部顶层结构，
 * 只接受唯一独立的顶层对象。多份候选、包裹对象的数组、键值或逗号拼接的片段、未闭合或多余的结构符号、
 * 重复顶层键、已知字段类型或枚举非法、结论内部矛盾都使整条结论无效：不把非法值当成“未提供”，不从
 * 允许或拒绝倒推等级，也不跳过破损的外壳取局部允许。普通文字里的标点、标签和不含对象的方括号不改变
 * 对象的边界；无法确认边界时不提取。未知字段忽略并计数，最小 `{"outcome":"allow"}` 合法。
 *
 * `missing_scope` 与 `unverified_fact` 是可选的辅助说明，逐项检查：只在有效 `deny` 下保留非空且不超过
 * 512 字符的字符串；类型不合、无内容或超长只忽略该项并记录原因，不截成看似完整的范围或事实，不影响
 * 另一项、原理由、结论有效性或重试次数。空白 `rationale` 按未提供处理。
 *
 * 只检查实报字段之间的矛盾：`allow` 配 `critical`、配明填的 `user_authorization=unknown`（不论风险）、
 * 配 `high` 且明填 `low` 授权都无效；`allow` 配 `high` 而未填授权等级仍有效，授权按未提供交给下游，
 * 不把缺字段解释成 `unknown`、`low` 或已达到 `medium`。自相矛盾按未取得合法结论处理，不另加尝试。
 *
 * 解析阶段不裁理由（ISS-580）：完整有效的 `rationale` 原样交给各出口，由记录、通知与卡片各自先按完整
 * 内容脱敏、再按本出口的限长裁剪；记录侧是否只保存了部分理由由记录出口标记，不在解析时决定。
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
 * `rationale` 的记录侧字符上限（design §5.5、§8.4）。解析器不据此裁理由；记录出口先按完整内容脱敏，
 * 处理后的理由仍超过此长度且实际只保存了其中一部分时才标记 `rationaleTruncated`，结论仍按有效采用。
 * 通知与卡片的限长各自独立，不影响已采用的决定，也不据此标记记录裁剪。
 */
export const RATIONALE_MAX_CHARS = 4000;

/** 已知字段名。 */
const KNOWN_FIELDS = Object.freeze(['outcome', 'risk_level', 'user_authorization', 'rationale', 'missing_scope', 'unverified_fact']);
/** 可选的辅助说明：只在 `deny` 下使用，异常只影响本项。 */
const MODEL_NOTE_FIELDS = Object.freeze(['missing_scope', 'unverified_fact']);
const MODEL_NOTE_MAX_CHARS = 512;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isWhitespace = (ch) => /\s/u.test(ch);

/** 从 `from` 向前跳过空白，返回第一个非空白字符之后的位置。 */
function skipBack(text, from) {
  let index = from;
  while (index > 0 && isWhitespace(text[index - 1])) index -= 1;
  return index;
}

/** 从 `from` 向后跳过空白。 */
function skipForward(text, from) {
  let index = from;
  while (index < text.length && isWhitespace(text[index])) index += 1;
  return index;
}

/**
 * 扫描全文，记录 JSON 字符串之外、嵌套深度为 0 处开始的顶层结构（`{` 对象、`[` 数组）与顶层字符串。
 *
 * - 数组内的对象不是顶层候选。闭合的方括号对若不含对象，按普通文字处理（如 `[1]`、`[OK]`），不因普通
 *   文字里的方括号就把对象当成被数组包裹；未闭合的方括号同理。
 * - 深度为 0 处出现的 `}`、`]` 是多余的结构符号；闭合符与开括号类型不符记为错配；扫描结束时仍未闭合的
 *   栈底结构是未闭合结构。
 *
 * @param {string} text
 * @returns {{tokens: Array<{type: 'object' | 'array' | 'string', start: number, end: number, containsObject?: boolean}>,
 *   strayClose: number, mismatched: number, unclosed: {type: 'object' | 'array'} | undefined}}
 */
function scanTopLevel(text) {
  const tokens = [];
  const stack = [];
  let strayClose = -1;
  let mismatched = -1;
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        if (stack.length === 0) tokens.push({ type: 'string', start: stringStart, end: index + 1 });
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      stringStart = index;
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push({ type: ch === '{' ? 'object' : 'array', start: index, containsObject: false });
      // 对象进入任意深度的数组后，该数组就成了包裹对象的外壳。
      if (ch === '{') for (const frame of stack) frame.containsObject = true;
      continue;
    }
    if (ch !== '}' && ch !== ']') continue;
    if (stack.length === 0) {
      if (strayClose === -1) strayClose = index;
      continue;
    }
    const frame = stack.pop();
    if ((ch === '}') !== (frame.type === 'object')) {
      if (mismatched === -1) mismatched = index;
      continue;
    }
    if (stack.length === 0) {
      tokens.push({ type: frame.type, start: frame.start, end: index + 1, ...(frame.type === 'array' ? { containsObject: frame.containsObject } : {}) });
    }
  }
  const bottom = stack[0];
  const unclosed = bottom === undefined || (bottom.type === 'array' && !bottom.containsObject)
    ? undefined
    : { type: bottom.type };
  return { tokens, strayClose, mismatched, unclosed };
}

/**
 * 判断对象是否与相邻的顶层值拼接成了片段：`"key": {…}`、`[…], {…}`、`{…}, "…"` 这类键值或逗号拼接
 * 都不是独立对象。只有冒号或逗号两侧都紧贴 JSON 顶层值时才算拼接；普通说明里的标点（如 `Output:`）
 * 不算。
 * @param {string} text
 * @param {Array<{type: string, start: number, end: number}>} tokens - 全部顶层结构，含按文字处理的方括号对。
 * @param {{start: number, end: number}} object
 * @returns {boolean}
 */
function splicedAround(text, tokens, object) {
  const before = skipBack(text, object.start);
  if (before > 0 && (text[before - 1] === ':' || text[before - 1] === ',')) {
    const neighbor = tokens.find((token) => token.end === skipBack(text, before - 1));
    if (neighbor !== undefined && (text[before - 1] === ',' || neighbor.type === 'string')) return true;
  }
  const after = skipForward(text, object.end);
  if (text[after] === ',') {
    const neighbor = tokens.find((token) => token.start === skipForward(text, after + 1));
    if (neighbor !== undefined) return true;
  }
  return false;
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
 * 校验并归一一个已解析的顶层对象。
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

  const risk = parsed.risk_level;
  const authorization = parsed.user_authorization;
  // 只检查实报字段之间的矛盾（design §5.5 第 5 项）。明填的 `unknown` 是模型自己判定“没有授权证据且与
  // 任务无关”，与任何 `allow` 矛盾，不因风险低、中或未填而放行；未填授权等级不是 `unknown`，`allow` 配
  // `high` 时仍有效，由下游按未提供处理，不代模型判授权。
  if (parsed.outcome === 'allow' && risk === 'critical') {
    return failure('inconsistent-conclusion', 'allow cannot be combined with critical risk');
  }
  if (parsed.outcome === 'allow' && authorization === 'unknown') {
    return failure('inconsistent-conclusion', 'allow cannot be combined with user_authorization unknown');
  }
  if (parsed.outcome === 'allow' && risk === 'high' && authorization === 'low') {
    return failure('inconsistent-conclusion', 'allow with high risk cannot be combined with low authorization');
  }

  // 空白理由按未提供：通知与记录据此显示“未提供”，不把空白冒充为模型给出的理由。
  // 理由不在此处裁剪（ISS-580）：各出口先按完整内容脱敏、再按本出口限长，记录侧另行标记是否只保存了部分。
  const rationaleText = typeof parsed.rationale === 'string' && parsed.rationale.trim().length > 0 ? parsed.rationale : undefined;
  // 辅助说明逐项检查：一项异常只忽略本项并记下原因，另一项与结论照常采用。
  const modelNotes = {};
  const modelNoteIssues = [];
  for (const field of MODEL_NOTE_FIELDS) {
    if (!Object.hasOwn(parsed, field)) continue;
    const value = parsed[field];
    let reason;
    if (parsed.outcome !== 'deny') reason = 'not-deny';
    else if (typeof value !== 'string') reason = 'not-string';
    else if (value.trim().length === 0) reason = 'empty';
    else if (value.length > MODEL_NOTE_MAX_CHARS) reason = 'too-long';
    if (reason === undefined) modelNotes[field] = value;
    else modelNoteIssues.push({ field, reason });
  }

  const conclusion = {
    outcome: parsed.outcome,
    ...(risk === undefined ? {} : { risk_level: risk }),
    ...(authorization === undefined ? {} : { user_authorization: authorization }),
    ...(rationaleText === undefined ? {} : { rationale: rationaleText }),
    ...modelNotes,
    riskSource: risk === undefined ? 'not-provided' : 'model',
    authorizationSource: authorization === undefined ? 'not-provided' : 'model',
    rationaleSource: rationaleText === undefined ? 'not-provided' : 'model',
    unknownFields,
    /** 被忽略的辅助说明及原因：`not-deny`、`not-string`、`empty`、`too-long`。 */
    modelNoteIssues,
  };
  return { ok: true, conclusion };
}

/** 已定位的唯一对象：查重复顶层键后校验字段。 */
function validateTopLevelObject(objectText, parsed) {
  const keyInfo = topLevelKeysOf(objectText);
  if (keyInfo.duplicates.length > 0) {
    return failure('duplicate-top-level-key', `duplicate top-level key: ${keyInfo.duplicates[0]}`, { duplicateKey: keyInfo.duplicates[0] });
  }
  const unknownFields = Object.keys(parsed).filter((key) => !KNOWN_FIELDS.includes(key)).length;
  return validateObject(parsed, unknownFields);
}

/**
 * 解析模型文本为审查结论。
 * @param {unknown} text - 只含文本内容块的模型输出；推理块不得传入。
 * @returns {{ok: true, conclusion: object}
 *   | {ok: false, code: string, detail?: string, field?: string, duplicateKey?: string}
 *   失败码：`empty-response`、`top-level-not-object`、`unbalanced-structure`、`array-wrapped-object`、
 *   `no-json-object`、`unterminated-json-object`、`multiple-top-level-objects`、`spliced-fragment`、
 *   `invalid-json`、`duplicate-top-level-key`，以及字段与一致性校验的 `missing-outcome`、`invalid-field`、
 *   `inconsistent-conclusion`。}
 */
export function parseConclusion(text) {
  if (typeof text !== 'string' || text.trim().length === 0) return failure('empty-response', 'the reply has no text');

  // 整体是合法 JSON 时只接受单个顶层对象；数组、字符串、标量都不再向内找对象。
  const trimmed = text.trim();
  let whole;
  let wholeIsJson = true;
  try {
    whole = JSON.parse(trimmed);
  } catch {
    wholeIsJson = false;
  }
  if (wholeIsJson) {
    if (!isPlainObject(whole)) return failure('top-level-not-object', 'the whole reply is JSON but not an object');
    return validateTopLevelObject(trimmed, whole);
  }

  const scan = scanTopLevel(text);
  if (scan.strayClose !== -1) return failure('unbalanced-structure', `unexpected "${text[scan.strayClose]}" at ${scan.strayClose} closes nothing`);
  if (scan.mismatched !== -1) return failure('unbalanced-structure', `"${text[scan.mismatched]}" at ${scan.mismatched} does not match its opening bracket`);
  const objects = scan.tokens.filter((token) => token.type === 'object');
  if (scan.unclosed !== undefined) {
    if (scan.unclosed.type === 'object') {
      return failure(objects.length > 0 ? 'multiple-top-level-objects' : 'unterminated-json-object', 'a top-level object is not closed');
    }
    return failure('array-wrapped-object', 'an unclosed array wraps the object');
  }
  if (scan.tokens.some((token) => token.type === 'array' && token.containsObject)) {
    return failure('array-wrapped-object', 'the object is wrapped in an array');
  }
  if (objects.length === 0) return failure('no-json-object', 'no top-level JSON object was found');
  if (objects.length > 1) return failure('multiple-top-level-objects', 'more than one top-level object was found');
  const object = objects[0];
  if (splicedAround(text, scan.tokens, object)) return failure('spliced-fragment', 'the object is spliced with another JSON value by a comma or colon');

  const objectText = text.slice(object.start, object.end);
  let parsed;
  try {
    parsed = JSON.parse(objectText);
  } catch (error) {
    return failure('invalid-json', String(error?.message ?? error));
  }
  return validateTopLevelObject(objectText, parsed);
}

/**
 * 输出契约的简短说明：供失败原因与记录使用，不进入模型提示正文。
 * @param {string} code
 * @returns {string}
 */
export function conclusionParseCode(code) {
  return typeof code === 'string' && code.length > 0 ? code : 'parse-invalid';
}
