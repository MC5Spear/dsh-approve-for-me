/**
 * dsh-approve-for-me — 裸口令边界歧义扫描器（design §3.2 残余段／§3.2.2）。
 *
 * 边界歧义无法靠扩大终止集消除：值体与紧贴行文的边界、终止符与秘密内部标点不可机械
 * 区分（吞限制句→错误允许；内部标点→后缀明文漏出，两向风险由同组判据承接）。命中判据
 * 的行由隔离脱敏通道（lib/isolation.mjs 的 `redactAll`）后置改写为
 * `{ok:false, code:'redaction-ambiguous'}`，下游经既有失败通道整行换占位、行恒不完整、
 * 不得作为依据——本模块只做判定，不改写任何文本。
 *
 * 判据 v2（与 docs/design.md §3.2 四判据句一致，终止集不扩大）：
 *   - A′：裸值值体含 ≥1 个 Han 表意字即歧义，不论终止形态——值体内的表意文字无法与
 *     紧贴行文机械区分（句读前的表意文字既可能是口令成分、也可能是被值体吞掉的限制
 *     行文，终止符本身又可能是秘密内部标点）；拖行尾、终止于句读、终止于空白同判，
 *     吸收原 A 与原 B3（值纯 ASCII 的正常行文不受影响）；
 *   - B：标点类终止符（终止集的非空白成员，含 ASCII 引号 `` " `` `` ' `` `` ` `` 与全角
 *     标点区间）后**紧邻或隔空白序列**存在 ASCII 可见秘密构成字符（终止符可能是秘密
 *     内部标点、其后 ASCII 文本可能是秘密延续；隔空白者是内部间距的同族形态；可见字符
 *     排除引号，与引号口径裁决一致——引号不算后邻可见字符）；
 *   - B2：破折号／弯引号／省略号类终止符（U+2013–U+2014、U+2018–U+201F、U+2026）后紧邻
 *     Han 表意字（终止符可能是中文行文的排版连字符，值内表意文字与其粘连按歧义处理；
 *     维持紧邻口径，值纯 ASCII 时是唯一覆盖）；
 *   - C：值起点为双引号或单引号且行内无未转义同种闭合（未闭合引号值不被键值模式的
 *     任何分支匹配，键名与值将整段明文外送；闭合在场则引号界定无歧义、跳过该键位）。
 *     反引号值起点不进 C——其零长值＋标点终止＋后邻可见已由 B 承接（现状保持）。
 * 空白成员按 JS `\s` 实算（先 `\s` 判定再看后邻）：U+3000 全角空格同时落在
 * `\s` 与 CJK 标点区间，按空白成员处理、不进 B 的标点类。
 *
 * 扫描器是固定内置代码：键位定位与值体推进为显式字符类逐字符扫描（单字符判定正则，
 * 无嵌套量词、无回溯面），复刻既有键值脱敏的键边界（ASCII 词边界）、可选引号与分隔符
 * `\s*[=:]\s*`（分隔符后 `\s*` 照正则吃掉——`password= 值` 带前导空白同判）语义。
 * 不违 §3.5.1 的隔离约束——该节约束的是模型／配置 pattern 不在主线程编译试跑，固定
 * 内置代码同 policy.js parseEscalationReason 先例。
 *
 * 本模块零依赖（不引用项目内其他模块、仅用语言内置），lib/policy.js 与
 * lib/isolation.mjs 引用本模块的常量与判定不成环。字符类常量与 policy.js
 * DEFAULT_REDACT_PATTERNS 的裸值口令键值模式逐字对应——测试以独立冻结的字面量断言
 * 两侧逐字相等（policy.js 侧不在本工作包内改由常量拼装，两侧互为漂移哨兵）。
 * @module dsh-approve-for-me/redaction-ambiguity
 */

/** 歧义降级稳定码（design §4.6 降级词汇表：区别于执行失败的 redaction-failed）。 */
export const REDACTION_AMBIGUOUS = 'redaction-ambiguous';

/** 口令键值模式的键名交替（与 policy.js 裸值模式逐字对应）。 */
export const KV_KEY_ALT = 'password|passwd|token|api_key|apikey|secret';

/**
 * 裸值值体字符类（补集即终止集）：排除空白（`\s`）、三种引号与 CJK／全角标点、弯引号、
 * 破折号、省略号区间（与 policy.js 裸值分支逐字对应；全角字母数字不在排除区间、仍属值体）。
 */
export const KV_VALUE_BODY_CLASS = String.raw`[^\s"'` + '`' + String.raw`\u2013\u2014\u2018-\u201F\u2026\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]`;

/** 裸值终止集（值体字符类的补集呈现）：`\s` ∪ 引号（`"` `'` `` ` ``）∪ 上述标点区间。 */
export const KV_TERMINATOR_CLASS = String.raw`[\s"'` + '`' + String.raw`\u2013\u2014\u2018-\u201F\u2026\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]`;

/**
 * 默认清单的裸值口令键值模式源串（由上方常量拼装，拼装结果与 policy.js
 * DEFAULT_REDACT_PATTERNS 该项现源串逐字相等——测试用独立冻结字面量钉住两侧）。
 * 隔离通道以 `spec.source === KV_BARE_SOURCE` 识别生效清单是否含默认裸值模式，
 * 仅在该模式在场时启用歧义判定（自定义清单整体替换语义不变）。
 */
export const KV_BARE_SOURCE = String.raw`["']?\b(` + KV_KEY_ALT + String.raw`)\b["']?\s*[=:]\s*(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|` + KV_VALUE_BODY_CLASS + String.raw`+)`;

/** 键名清单（KV_KEY_ALT 的拆解面，扫描器逐键定位）。 */
const KEY_WORDS = ['password', 'passwd', 'token', 'api_key', 'apikey', 'secret'];

/** 空白成员判定（JS `\s`；U+3000 按空白实算——先本判定再看标点区间，见模块头注）。 */
const IS_WHITESPACE = /\s/u;
/** Han 表意字判定（`\p{Script=Han}`，含扩展区；假名等非表意文字不计）。 */
const IS_HAN = /\p{Script=Han}/u;
/** B2 类终止符：破折号／弯引号／省略号（与终止集内三个 Unicode 区间组完全重合）。 */
const IS_DASH_QUOTE_ELLIPSIS = /[\u2013\u2014\u2018-\u201F\u2026]/u;
/** ASCII 词字符（正则 `\b` 的词定义）。 */
const IS_ASCII_WORD = /[A-Za-z0-9_]/u;

/**
 * 单字符的终止集归类。
 * @param {string} ch - 待归类字符（单字符）。
 * @returns {'whitespace' | 'punct' | null} 空白成员、标点类成员或值体字符（null）。
 */
function terminatorKindOf(ch) {
  // 先 \s 实算（F-4 裁决）：U+3000 的双重身份按空白成员处理，不进标点类。
  if (IS_WHITESPACE.test(ch)) return 'whitespace';
  const code = ch.codePointAt(0);
  if (ch === '"' || ch === "'" || ch === '`'
    || (code >= 0x2013 && code <= 0x2014) || (code >= 0x2018 && code <= 0x201F) || code === 0x2026
    || (code >= 0x3000 && code <= 0x303F) || (code >= 0xFF01 && code <= 0xFF0F)
    || (code >= 0xFF1A && code <= 0xFF20) || (code >= 0xFF3B && code <= 0xFF40)
    || (code >= 0xFF5B && code <= 0xFF65)) return 'punct';
  return null;
}

/**
 * ASCII 可见秘密构成字符（B／B3 的后邻判据）：0x21–0x7E 且排除三种 ASCII 引号——
 * 引号不算「后邻可见字符」（引号口径裁决，B3 与 B 同口径）；全角引号非 ASCII、天然不属本集。
 * @param {string} ch - 待判字符。
 * @returns {boolean} 是否计入后邻可见字符。
 */
function isAsciiVisibleNonQuote(ch) {
  const code = ch.codePointAt(0);
  if (code < 0x21 || code > 0x7e) return false;
  return ch !== '"' && ch !== "'" && ch !== '`';
}

/**
 * 行内下一个键位（大小写不敏感，显式滑动对比——不用整行 toLowerCase 索引，规避
 * `İ` 一类 fold 改变长度后的下标错位）。
 * @param {string} line - 行文本。
 * @param {number} from - 起始下标。
 * @returns {{at: number, key: string} | null} 最早键位；无键名返回 null。
 */
function nextKeyIn(line, from) {
  let bestAt = -1;
  let bestKey = null;
  for (const key of KEY_WORDS) {
    const limit = line.length - key.length;
    for (let at = from; at <= limit; at += 1) {
      if (line.slice(at, at + key.length).toLowerCase() === key) {
        if (bestAt === -1 || at < bestAt) {
          bestAt = at;
          bestKey = key;
        }
        break;
      }
    }
  }
  return bestAt === -1 ? null : { at: bestAt, key: bestKey };
}

/**
 * 单行歧义判定（判据 A／B／B2／B3，见模块头注）。
 * @param {string} line - 行文本（不含换行符）。
 * @returns {boolean} 命中任一判据即 true（任一键位命中即整行歧义）。
 */
function lineAmbiguous(line) {
  let index = 0;
  while (index < line.length) {
    const hit = nextKeyIn(line, index);
    if (hit === null) return false;
    const next = hit.at + hit.key.length;
    // 键前后 ASCII 词边界（正则 \b 语义）：xpassword= 一类词内出现不成立，前移重找。
    if (hit.at > 0 && IS_ASCII_WORD.test(line[hit.at - 1])) {
      index = hit.at + 1;
      continue;
    }
    if (next < line.length && IS_ASCII_WORD.test(line[next])) {
      index = next;
      continue;
    }
    let cursor = next;
    // 键后可选引号（["']?）。
    if (cursor < line.length && (line[cursor] === '"' || line[cursor] === "'")) cursor += 1;
    // 分隔符前空白（\s*）。
    while (cursor < line.length && IS_WHITESPACE.test(line[cursor])) cursor += 1;
    if (cursor >= line.length || (line[cursor] !== '=' && line[cursor] !== ':')) {
      index = hit.at + 1;
      continue;
    }
    cursor += 1;
    // 分隔符后空白（\s*，F-3：`password= 值` 带前导空白与正则同判）。
    while (cursor < line.length && IS_WHITESPACE.test(line[cursor])) cursor += 1;
    if (cursor >= line.length) return false; // 值空且行尽：正则同样不匹配，无后续文本。
    const first = line[cursor];
    if (first === '"' || first === "'") {
      // C（判据 v2）：未闭合引号值不被键值模式的任何分支匹配，键名与值将整段明文外送——
      // 行内无未转义同种闭合即判歧义（保守占位）；闭合在场则引号界定无歧义、跳过该键位。
      let scan = cursor + 1;
      let closed = false;
      while (scan < line.length) {
        const ch = line[scan];
        if (ch === '\\') {
          scan += 2; // 转义对（与带引号分支的 \\. 同语义；行尾悬挂反斜杠即无闭合）。
          continue;
        }
        if (ch === first) {
          closed = true;
          break;
        }
        scan += 1;
      }
      if (closed !== true) return true;
      index = cursor + 1;
      continue;
    }
    // 反引号起点不进 C：走下方裸值推进——'`' 属标点类终止符、零长值，其后邻可见即由 B
    // 判定（现状保持，行为边界表钉住 `password=`abc`` 一类形态）。
    // 裸值推进：显式字符类逐字符扫描（无嵌套量词正则）。
    let end = cursor;
    while (end < line.length && terminatorKindOf(line[end]) === null) end += 1;
    const value = line.slice(cursor, end);
    // A′（判据 v2）：裸值值体含 ≥1 Han 表意字即歧义，不论终止形态——值体内的表意文字
    // 无法与紧贴行文机械区分（句读前序列不可证非被吞行文，终止符不可证非秘密内部标点）；
    // 拖行尾、终止于句读、终止于空白同判（吸收原 A 与原 B3），纯 ASCII 值不受影响。
    if (IS_HAN.test(value)) return true;
    if (end >= line.length) {
      return false; // 纯 ASCII 值拖行尾：明示残余（正常行文），且行已尽。
    }
    const terminator = line[end];
    if (terminatorKindOf(terminator) === 'whitespace') {
      // 纯 ASCII 值空白终止的后续行文按明示残余外送（无标点信号即普通 token 边界；
      // 空白按 \s 实算含换行，次行同属残余——值体含 Han 者已由 A′ 承接）。
      index = end + 1;
      continue;
    }
    // B（判据 v2）：标点类终止符后紧邻或隔空白序列存在 ASCII 可见秘密构成字符——终止符
    // 可能是秘密内部标点、其后 ASCII 文本可能是秘密延续；隔空白者是内部间距的同族形态。
    // 可见字符排除引号（引号口径裁决不变：引号位置的后邻不算可见秘密构成字符）。
    let after = end + 1;
    while (after < line.length && IS_WHITESPACE.test(line[after])) after += 1;
    if (after < line.length && isAsciiVisibleNonQuote(line[after])) return true;
    // B2：破折号／弯引号／省略号类终止符后紧邻 Han（值纯 ASCII 时唯一覆盖；维持紧邻口径，
    // 隔空白接 Han 者按残余外送）。
    const adjacent = end + 1 < line.length ? line[end + 1] : null;
    if (IS_DASH_QUOTE_ELLIPSIS.test(terminator) && adjacent !== null && IS_HAN.test(adjacent)) return true;
    // 该键位不歧义：从终止符后继续找行内下一键位（值后文本可能含第二键）。
    index = end + 1;
  }
  return false;
}

/**
 * 判定一段文本是否含裸口令边界歧义行（逐行扫描，任一行任一键位命中即 true）。
 * 判定基于原文执行（脱敏产物已遮值、无法据产物判定）；文本不是字符串或为空返回 false。
 * @param {string} text - 待判定原文（可含多行）。
 * @returns {boolean} 是否命中歧义判据。
 */
export function kvAmbiguityOf(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  for (const line of text.split('\n')) {
    if (lineAmbiguous(line)) return true;
  }
  return false;
}
