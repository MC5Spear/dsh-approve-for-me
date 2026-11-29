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
 *     B 的窄豁免（脱敏边界歧义）：终止符是**包住键值的成对引号**的闭合引号——键前紧邻同种
 *     未转义引号且该引号在词字符之后不成立（字面量起点）、键后未消费引号（否则键前引号
 *     与键后引号成对、值在引号之外）、终止符未被转义（值体排除三种引号，故它是键前引号
 *     之后的首个引号，二者必成对）——且闭合引号后**紧跟**结构性分隔符（`)` `]` `}` `,`
 *     `;`）时不判：引号已是可证的值终点，分隔符是代码而非秘密延续。只豁免这一形态：
 *     闭合引号后接其他字符（含隔空白后再接分隔符、拼接运算符）、反引号、键前无引号、
 *     值含 Han（A′ 先判）与跨行均维持原判；
 *   - B2：破折号／弯引号／省略号类终止符（U+2013–U+2014、U+2018–U+201F、U+2026）后紧邻
 *     Han 表意字（终止符可能是中文行文的排版连字符，值内表意文字与其粘连按歧义处理；
 *     维持紧邻口径，值纯 ASCII 时是唯一覆盖）；
 *   - C：值起点为双引号或单引号，且行内没有键值模式可整值匹配的闭合（未闭合引号值不被
 *     键值模式的任何分支匹配，键名与值将整段明文外送；YAML 单引号值内的 `''` 是转义
 *     单引号、不是闭合，键值模式只匹配到首个 `''`、其后同值文本同样漏出，按歧义处理）；
 *     行内闭合且模式可整值匹配时引号界定无歧义、按匹配闭合引号整段跳过该键位（值体内的
 *     `key=` 与引号不是独立键位，闭合后的行文照常续扫）。行内无闭合时按下方跨行引号块
 *     处理：双引号值内的反斜杠是转义对、`\"` 不闭合；单引号值内的反斜杠是字面字符、不
 *     转义任何引号（YAML 语义），只有 `''` 表示一个单引号、不闭合。真闭合引号前有奇数个
 *     反斜杠时键值模式把闭合引号吞进转义对、整段匹配失败，同样按歧义处理（真闭合在本行
 *     也只扣该行）。
 *     反引号值起点不进 C——其零长值＋标点终止＋后邻可见已由 B 承接（现状保持）。
 * 空白成员按 JS `\s` 实算（先 `\s` 判定再看后邻）：U+3000 全角空格同时落在
 * `\s` 与 CJK 标点区间，按空白成员处理、不进 B 的标点类。
 *
 * 跨行延续（design §3.4.1：未闭合或跨行的键值按原文保守匹配，无法证明秘密终点即停止发送
 * 受影响单位，分页不得暴露后缀）。歧义按整块成立，`kvAmbiguityOf` 任一块（或任一单行歧义）
 * 成立即判，`kvAmbiguousLineRangesOf` 给出各块或单行歧义行在全文坐标上的区间：
 *   - 行尾反斜杠：键位行以反斜杠收尾时，值在下一行延续、终点不可证——键行与其后全部连续
 *     续行是一个延续块（上一行以反斜杠收尾，下一行就属值内容；首个不以反斜杠收尾的续行
 *     是值的最后一行，也计入块）。判据对键位的每种值形态同一成立：裸值推进到行尾、裸值
 *     在行内终止（空白或标点）后其后的行文以反斜杠收尾、未闭合引号值、闭合引号值之后的
 *     行尾反斜杠。行尾反斜杠不看转义奇偶：转义语义随语言而异，奇偶不能证明值在键行终止
 *     （shell 的未闭合引号值里行尾 `\\` 是转义后的反斜杠，其后的换行照属值内容），一律
 *     按延续处理。
 *   - 未闭合引号值：键行上的引号值无行内可整值匹配的闭合时，值延续到后续行——歧义块从
 *     键行到闭合引号所在行（含该行；行内闭合引号之后的内容一并扣留）；全文件找不到闭合
 *     引号时块延伸到文末。闭合按同种引号判定：双引号值内的反斜杠是转义对、`\"` 不闭合；
 *     单引号值内的反斜杠是字面字符、不转义任何引号（YAML 语义），只有 `''` 表示一个单引号、
 *     不闭合，真闭合行按配对后的引号定位；真闭合前奇数个反斜杠导致键值模式整段匹配失败时
 *     同样按歧义块扣留。键行同时以反斜杠收尾时，引号块与行尾反斜杠块取并集。
 *   - 无值键的次行引号值：键行无值（`key:`／`key =` 后无非空值，或只有行内 `#` 注释——
 *     YAML 注释不是值）时，值可以写在下一缩进更深的非空、非注释行并以引号开启（YAML 合法
 *     形态：`token: # 注释` 或 `token:` 换行 `  "SYNTH_START` 换行 `  CONT"`）。查找次行时
 *     跳过空白行与注释行（首个非空白字符是 `#`）。次行引号在本行未闭合时，块从键行到闭合
 *     引号所在行（含；无闭合到文末）；次行是含 `''` 的单引号值（键值模式无法整值匹配）、
 *     或键行有行内注释／键与值行之间夹注释行（模式无法跨过注释文本匹配次行值）时，即使
 *     真闭合在本行也按歧义块处理。次行未缩进更深、首个非空白字符不是引号、引号已在本行
 *     闭合且值内无 `''` 也无注释屏障、或没有次行时不判（普通无值键）。闭合判定与引号值
 *     扫描同口径：双引号按反斜杠转义对，单引号反斜杠为字面字符、只有 `''` 为转义对且
 *     不闭合。
 *   - 链式块：处理完一个块后，块内仍可能开启新的跨行块——闭合引号之后的剩余部分出现
 *     键位且其引号值在本行未闭合时，从该行再成一跨行块；行内未找到未闭合引号键位时，
 *     任一命中键位的行尾反斜杠同样从该行再成一延续块（两种块起点同判：该行同时是前块
 *     闭合行与后块键行，两段区间在共享行上重叠）；行尾反斜杠续行、单行歧义行上的未
 *     闭合引号键位同样成块。各块逐段列出、起点升序，块后不在块内的普通行不扩块；链尾
 *     全文无闭合引号时末块延伸到文末。共享行的剩余部分**逐键位**续扫：裸值字符类含
 *     `;`、`,` 与 `=`，值体会吞掉本行后续键位的键名（`secret=ordinary;token="…` 的
 *     `token`）——每判定完一个键位只前移过该键名，其后的键位（`;`／`,`／空白分隔的多组
 *     key=value）仍按键位逐个重新判定，不得把剩余整段当作单一裸值跳过；否则后续键位的
 *     未闭合引号块整段漏出，其续行不带键名、脱敏后是明文。顶层逐行判定同用此推进口径：
 *     行尾空引号、无内容的 `secret=ordinary;token="` 的第二个键位照样判定，未闭合引号从
 *     该行成跨行块到闭合引号行（无闭合到文末），不因值体吞并而跳过。
 * 只有键位行触发——不含键值形态的行（行文、路径里的键名）行尾反斜杠不判，普通多行文本
 * 中的引号也不判。键值模式只遮键行上的值体（引号分支不跨行、裸值分支不吃引号），续行
 * 不带键名、脱敏后是明文，所以歧义必须按整块成立。行按三种行终止符（`\n`、`\r\n`、`\r`）
 * 切分（`logicalLinesOf`），行文本不含终止符——CRLF 行尾的 CR 不参与「行尾是否反斜杠」
 * 的判定。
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
/** 空白行判定（只含空白成员的行；YAML 无值键的次行检查跳过这些行）。 */
const IS_BLANK_LINE = /^\s*$/u;
/** Han 表意字判定（`\p{Script=Han}`，含扩展区；假名等非表意文字不计）。 */
const IS_HAN = /\p{Script=Han}/u;
/** B2 类终止符：破折号／弯引号／省略号（与终止集内三个 Unicode 区间组完全重合）。 */
const IS_DASH_QUOTE_ELLIPSIS = /[\u2013\u2014\u2018-\u201F\u2026]/u;
/** ASCII 词字符（正则 `\b` 的词定义）。 */
const IS_ASCII_WORD = /[A-Za-z0-9_]/u;
/**
 * B 窄豁免认可的结构性分隔符（脱敏边界歧义）：闭合引号后**紧跟**这些字符时，该字符按代码
 * 分隔符处理、不算秘密延续。清单闭集：闭合三类括号、逗号与分号；不含运算符、点号、
 * 冒号与任意字母数字。
 */
const STRUCTURAL_SEPARATORS = new Set([')', ']', '}', ',', ';']);

/** 行判定结果：不歧义（null）、单行歧义、键位行以反斜杠收尾（延续块的键行）、未闭合引号值。 */
const VERDICT_LINE = 'line';
const VERDICT_CONTINUATION = 'continuation';
const VERDICT_QUOTED_OPEN = 'quoted-open';

/**
 * 按行终止符切分的逻辑行（`\n`、`\r\n`、`\r` 三种形态同一处理）：每行给出不含终止符的
 * 行文本与全文坐标（UTF-16 下标，`[start, end)`；终点即终止符起点或文末）。只做切分，
 * 不改写文本；空文本给出一行空行。
 * @param {string} text - 全文。
 * @returns {Array<{text: string, start: number, end: number}>} 逻辑行（升序、首尾相接）。
 */
export function logicalLinesOf(text) {
  const lines = [];
  let start = 0;
  for (let at = 0; at < text.length; at += 1) {
    const ch = text[at];
    if (ch !== '\n' && ch !== '\r') continue;
    lines.push({ text: text.slice(start, at), start, end: at });
    // CRLF 是一个终止符：`\r` 之后紧跟的 `\n` 不另成空行。
    const pair = ch === '\r' && text[at + 1] === '\n' ? 2 : 1;
    start = at + pair;
    at += pair - 1;
  }
  lines.push({ text: text.slice(start), start, end: text.length });
  return lines;
}

/**
 * 行内某位置的字符是否被反斜杠转义（紧邻其前的连续反斜杠数为奇数）。
 * @param {string} line - 行文本。
 * @param {number} index - 字符位置。
 * @returns {boolean} 是否转义。
 */
function isEscapedAt(line, index) {
  let backslashes = 0;
  for (let at = index - 1; at >= 0 && line[at] === '\\'; at -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

/**
 * B 的窄豁免判定（脱敏边界歧义，见模块头注）：终止符是否为包住键值的成对引号的闭合引号，
 * 且其后紧跟结构性分隔符。
 * @param {string} line - 行文本。
 * @param {number} keyAt - 键名起点下标。
 * @param {boolean} postKeyQuote - 键后可选引号是否已被消费（消费则值在引号之外，不豁免）。
 * @param {number} terminatorAt - 终止符下标。
 * @param {string} terminator - 终止符字符。
 * @returns {boolean} 是否豁免该键位的 B 判定。
 */
function quotedLiteralDelimited(line, keyAt, postKeyQuote, terminatorAt, terminator) {
  if (postKeyQuote === true || (terminator !== '"' && terminator !== "'")) return false;
  const openingAt = keyAt - 1;
  if (openingAt < 0 || line[openingAt] !== terminator) return false;
  if (isEscapedAt(line, openingAt)) return false;
  if (openingAt > 0 && IS_ASCII_WORD.test(line[openingAt - 1])) return false;
  if (isEscapedAt(line, terminatorAt)) return false;
  const next = terminatorAt + 1;
  return next < line.length && STRUCTURAL_SEPARATORS.has(line[next]);
}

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
 * 行内全部键位（升序，大小写不敏感）：单遍逐字符判定，键名首字母先筛（p／t／a／s），命中
 * 才做整词对比——不用整行 toLowerCase 索引，规避 `İ` 一类 fold 改变长度后的下标错位。
 * 一次扫描给出全部位置：块内续扫要按**键位**推进（裸值字符类含 `;`、`,` 与 `=`，值体会吞掉
 * 后续键位的键名，不能按值体推进），逐次重扫整行会退化成平方开销。
 * @param {string} line - 行文本。
 * @returns {Array<{at: number, key: string}>} 键名出现位置（升序；词边界留给判定处复核）。
 */
function keyHitsOf(line) {
  const hits = [];
  for (let at = 0; at < line.length; at += 1) {
    const head = line[at];
    // 大小写不敏感的键名首字母快筛（不做整行 toLowerCase，避免 fold 改变长度的下标错位）。
    const lower = head >= 'A' && head <= 'Z' ? head.toLowerCase() : head;
    if (lower !== 'p' && lower !== 't' && lower !== 'a' && lower !== 's') continue;
    for (const key of KEY_WORDS) {
      if (key[0] !== lower) continue;
      if (line.slice(at, at + key.length).toLowerCase() === key) hits.push({ at, key });
    }
  }
  return hits;
}

/**
 * 注释行判定（首个非空白字符是 `#`）：YAML 注释行不是值，可出现在无值键行与次行值之间。
 * @param {string} text - 行文本（不含行终止符）。
 * @returns {boolean} 是否注释行。
 */
function isCommentLine(text) {
  let at = 0;
  while (at < text.length && IS_WHITESPACE.test(text[at])) at += 1;
  return at < text.length && text[at] === '#';
}

/**
 * 单引号值能否被键值模式的单引号分支整值匹配（含真闭合引号）。YAML 单引号值内的
 * 反斜杠是字面字符，而键值模式的单引号分支仍按 `\\.` 吞掉下一个字符：真闭合引号前有
 * 奇数个反斜杠时，模式会把闭合引号吞进转义对，继续在本行后文找引号闭合；本行后没有
 * 可闭合引号时模式整段匹配失败，键名与值将明文外送。真闭合后还有引号时模式会越过
 * 真闭合（多遮而非漏遮），不构成歧义。值内含 `''` 时模式只匹配到首个 `''`，由调用方
 * 的 `hasYamlEscape` 另行承接。
 * @param {string} text - 逻辑行文本（不含行终止符）。
 * @param {number} openAt - 单引号值的开引号下标。
 * @param {number} closeAt - YAML 真闭合引号下标（同一行）。
 * @returns {boolean} 模式至少能匹配到真闭合引号（含）时为 true；整段匹配失败为 false。
 */
function yamlSingleQuotePatternMatches(text, openAt, closeAt) {
  let backslashes = 0;
  for (let at = closeAt - 1; at > openAt && text[at] === '\\'; at -= 1) backslashes += 1;
  if (backslashes % 2 === 0) return true;
  // 真闭合引号被模式当作转义对内的字符；继续按 `\\.` 语义找本行内可闭合的引号。
  for (let at = closeAt + 1; at < text.length; at += 1) {
    if (text[at] === '\\') {
      at += 1;
      continue;
    }
    if (text[at] === "'") return true;
  }
  return false;
}

/**
 * YAML 无值键行的次行引号值起点：键行无值时值可以写在下一缩进行并以引号开启
 * （`token:` 换行 `  "SYNTH_START` 换行 `  CONT"`）。次行须缩进比键行更深、首个非空白
 * 字符是双引号或单引号。双引号值在本行未闭合时成跨行块；单引号值内的 `''` 是 YAML
 * 转义单引号、不是闭合，含 `''` 的单引号值即使真闭合在本行也成块——键值模式只匹配到
 * 首个 `''`，其后同值文本会以明文外送。键行值只有行内 `#` 注释、或键行与值行之间夹有
 * 注释行时，键值模式的 `\s*` 无法跨过注释文本匹配次行值——值行即使在本行闭合也整段
 * 外送，同样按歧义块处理。其余形态（无次行、未缩进更深、不是引号、引号已在本行闭合且
 * 无 `''`、无模式匹配缺口与注释屏障）返回 null，普通无值键不误判。闭合判定与引号值扫描
 * 同口径：双引号值内的反斜杠是转义对、`\"` 不闭合；单引号值内的反斜杠是字面字符、不转义
 * 任何引号，只有 `''` 表示一个单引号、不闭合；真闭合前奇数个反斜杠使模式整段匹配失败时
 * 同样成块。
 * @param {string} line - 无值键行文本（不含行终止符）。
 * @param {{nextContent?: () => ({text: string, delta: number, commentGap?: boolean} | null)} | null}
 *   options - 行判定选项；只有提供 `nextContent` 时才检查次行。
 * @param {boolean} inlineComment - 键行值是否只有行内 `#` 注释（YAML 注释不是值）。
 * @returns {{quote: string, openAt: number, delta: number} | null} 引号种类、开引号在次行
 *   内的下标与次行距当前行的行数。
 */
function yamlQuoteOpeningAfter(line, options, inlineComment) {
  const nextContent = options === null || options === undefined ? undefined : options.nextContent;
  if (typeof nextContent !== 'function') return null;
  const next = nextContent();
  if (next === null || typeof next !== 'object' || typeof next.text !== 'string') return null;
  let keyIndent = 0;
  while (keyIndent < line.length && IS_WHITESPACE.test(line[keyIndent])) keyIndent += 1;
  let at = 0;
  while (at < next.text.length && IS_WHITESPACE.test(next.text[at])) at += 1;
  if (at <= keyIndent) return null; // 次行未缩进或缩进不更深：不是该键的跨行值行。
  const quote = next.text[at];
  if (quote !== '"' && quote !== "'") return null;
  let scan = at + 1;
  let closedAt = -1;
  while (scan < next.text.length) {
    if (quote === '"' && next.text[scan] === '\\') {
      scan += 2; // 双引号值内的反斜杠转义下一字符（行尾悬挂反斜杠即无闭合）。
      continue;
    }
    // YAML 单引号值内的反斜杠是字面字符、不转义任何引号；对应位置是 `''` 时才是转义
    // 单引号、不闭合。
    if (quote === "'" && next.text[scan] === "'" && next.text[scan + 1] === "'") {
      scan += 2;
      continue;
    }
    if (next.text[scan] === quote) {
      closedAt = scan;
      break;
    }
    scan += 1;
  }
  // 单引号值含 `''` 时键值模式只匹配到首个 `''`，其后的同值文本以明文外送——真闭合在
  // 本行也成块（调用方按真闭合定位块尾；本行闭合时块尾即本行）。
  const hasYamlEscape = closedAt > at && quote === "'"
    && next.text.slice(at + 1, closedAt).includes("''");
  // 真闭合引号前有奇数个反斜杠时模式把闭合引号吞进转义对；本行后没有可闭合引号时整值
  // 匹配失败、键名与值明文外送——即使真闭合在本行也成块。
  const patternGap = closedAt > at && quote === "'"
    && yamlSingleQuotePatternMatches(next.text, at, closedAt) !== true;
  // 注释屏障：行内注释或跳过注释行后，模式无法跨过非空白文本匹配次行值——闭合值同样外送。
  const commentBarrier = inlineComment === true || next.commentGap === true;
  if (closedAt >= 0 && hasYamlEscape !== true && patternGap !== true && commentBarrier !== true) return null; // 值界定明确且模式可整值匹配。
  if (Number.isInteger(next.delta) !== true || next.delta < 1) return null;
  return { quote, openAt: at, delta: next.delta };
}

/**
 * 单行歧义判定（判据 A′／B／B2／C 与行尾反斜杠即成块，见模块头注；design §3.4.1 语法
 * 分支豁免与跨行扩展）。
 * @param {string} line - 行文本（不含行终止符）。
 * @param {number} offset - 行起点在全文中的绝对偏移（豁免区间按全文坐标比较）。
 * @param {Array<{start: number, end: number}> | null} exempted - 读取表达式证明跨度
 *   （design §3.4.1）：键位的值区完整落在跨度内时跳过该键位（值已被证明为环境读取表
 *   达式，键名与分隔符无秘密）；null 或空时不豁免任何键位。
 * @param {{from?: number, blockOnly?: boolean,
 *   nextContent?: () => ({text: string, delta: number, commentGap?: boolean} | null)} | null}
 *   [options] - 链式块的块内续扫与无值键的次行检查：`from` 从行内指定下标起找键位；
 *   `blockOnly` 只找跨行块开启——未闭合引号值优先（其块可能越过行尾反斜杠延续段），行内
 *   再没有未闭合引号键位时任一命中键位的行尾反斜杠也成延续块（从该共享行起、可与前块
 *   重叠）；忽略单行歧义——该行已被前块扣留。续扫按**键位**推进（每判定完一个键位只前移
 *   过该键名）：裸值字符类含 `;`、`,` 与 `=`，值体会吞掉本行后续键位的键名，按值体终点
 *   跳过会漏掉后续键位的未闭合引号块。缺省从行首做完整判定；完整判定对不歧义的裸值同样
 *   按键位推进（不沿值体终点前移），裸值吞并后的键位逐个重新判定，行尾未闭合引号值照样
 *   从该行成块。`nextContent` 在键行无值（含只有行内 `#` 注释）时惰性取得下一非空、非
 *   注释行（跳过空白行与注释行；`delta` 是距当前行的行数，≥1；`commentGap` 表示其间跨过
 *   注释行）：次行缩进更深且以引号开启时，该键行按跨行引号块判（YAML 合法的次行引号值
 *   ——键行无值不匹配键值模式，值行到闭合行将明文外送；含 `''` 的单引号值或注释屏障使
 *   模式无法整值匹配时，真闭合在本行也判）；未提供或形态不成立时不判。
 * @returns {'line' | 'continuation' | {kind: 'quoted-open', quote: string, openAt: number,
 *   continues: boolean, openLineDelta?: number} | null} 任一键位命中即整行歧义：需扣留的
 *   引号值（未闭合，或含 YAML `''` 转义、键值模式只匹配到首个 `''` 的单引号值，或真闭合
 *   前奇数个反斜杠使键值模式整段匹配失败）返回 `quoted-open`（由调用方定位闭合引号所在行；
 *   `openAt` 是开引号在其行内的下标，`openLineDelta` 是该行距当前行的行数——缺省 0 表示开
 *   引号在当前行，YAML 次行引号值为正数；`continues` 表示键行是否以反斜杠收尾）；除该形态
 *   外，键位行以反斜杠收尾时为 'continuation'（延续块的键行，值形态不限；块内续扫的全行未
 *   找到未闭合引号键位时同样返回，作为链式块的延续块起点），其余命中为 'line'；不歧义为 null。
 */
function lineAmbiguous(line, offset = 0, exempted = null, options = null) {
  const from = options !== null && Number.isInteger(options.from) === true ? options.from : 0;
  const blockOnly = options !== null && options.blockOnly === true;
  const coveredBy = (start, end) => {
    if (exempted === null || exempted.length === 0) return false;
    for (const span of exempted) {
      if (span.start <= start && end <= span.end && end > start) return true;
    }
    return false;
  };
  // 行尾反斜杠即成块：键位行以反斜杠收尾时值在下一行延续、终点不可证（不看转义奇偶，
  // 见模块头注）。证明跨度内的键位先豁免——值已证明是读取表达式。块内续扫不即时返回
  // 延续块：先把整行扫完找未闭合引号键位（引号块可能越过续行段），行内再没有时按本行
  // 任一命中键位的行尾反斜杠起链式延续块。
  const lineContinues = line.endsWith('\\');
  let blockOnlyContinuation = false;
  // 键位游标（升序、只前进）：`index` 之后的首个键位与逐次重扫整行的返回序列逐项相等。
  const hits = keyHitsOf(line);
  // 裸值终点＝值起点之后的首个终止符（无则行尾）。值起点在一次调用内单调递增（块内续扫按
  // 键位推进时可能回退到上一次值终点之前，但仍在同一终止符之前），终止符查找只前移扫描一次
  // ——病态行（`token=x;token=x;…` 一类每个裸值都拖到行尾的重复键名）逐次重扫会退化成平方。
  let terminatorScan = 0;
  const bareValueEndAt = (start) => {
    if (terminatorScan < start) terminatorScan = start;
    while (terminatorScan < line.length && terminatorKindOf(line[terminatorScan]) === null) terminatorScan += 1;
    return terminatorScan;
  };
  let hitCursor = 0;
  let index = from;
  while (index < line.length) {
    while (hitCursor < hits.length && hits[hitCursor].at < index) hitCursor += 1;
    if (hitCursor >= hits.length) return blockOnlyContinuation === true ? VERDICT_CONTINUATION : null;
    const hit = hits[hitCursor];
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
    // 键后可选引号（["']?）；是否消费留给 B 窄豁免判定（消费则键前引号与它成对）。
    const postKeyQuote = cursor < line.length && (line[cursor] === '"' || line[cursor] === "'");
    if (postKeyQuote) cursor += 1;
    // 分隔符前空白（\s*）。
    while (cursor < line.length && IS_WHITESPACE.test(line[cursor])) cursor += 1;
    if (cursor >= line.length || (line[cursor] !== '=' && line[cursor] !== ':')) {
      index = hit.at + 1;
      continue;
    }
    cursor += 1;
    // 分隔符后空白（\s*，F-3：`password= 值` 带前导空白与正则同判）。
    const valueStart = cursor;
    while (cursor < line.length && IS_WHITESPACE.test(line[cursor])) cursor += 1;
    // 行内注释：空白之后的首字符是 `#`——YAML 注释不是值，键行按无值键处理。`#` 紧贴
    // 分隔符（无空白）不属 YAML 注释，仍按裸值判定。
    const inlineComment = cursor > valueStart && cursor < line.length && line[cursor] === '#';
    if (cursor >= line.length || inlineComment === true) {
      // 键行无值（`key:` / `key =` 后无非空值，或只有行内 `#` 注释——YAML 注释不是值）：
      // 值可以写在下一缩进更深的非空、非注释行并以引号开启（YAML 合法跨行值）。键行本身
      // 不匹配键值模式、值行不带键名，整段会以明文外送——按跨行引号块判，块从键行到闭合行
      // （无闭合到文末）。普通无值键（无次行、次行未缩进更深、首字符不是引号、引号在本行
      // 闭合且值内无 `''`）不判。
      const nextQuote = yamlQuoteOpeningAfter(line, options, inlineComment);
      if (nextQuote !== null) {
        return {
          kind: VERDICT_QUOTED_OPEN,
          quote: nextQuote.quote,
          openAt: nextQuote.openAt,
          continues: false,
          openLineDelta: nextQuote.delta,
        };
      }
      return null; // 值空且行尽：正则同样不匹配，无后续文本。
    }
    const first = line[cursor];
    if (first === '"' || first === "'") {
      // C（判据 v2）：引号值不被键值模式的任何分支匹配，键名与值将整段明文外送——行内无
      // 可整值匹配的闭合时值延续到后续行，返回 quoted-open 由调用方定位闭合引号所在行
      // （全文无闭合则到文末）；行内闭合且模式可整值匹配时引号界定无歧义、跳过该键位。
      let scan = cursor + 1;
      let closed = false;
      while (scan < line.length) {
        const ch = line[scan];
        if (first === '"' && ch === '\\') {
          scan += 2; // 双引号值内的反斜杠转义下一字符（行尾悬挂反斜杠即无闭合）。
          continue;
        }
        // YAML 单引号值内的反斜杠是字面字符、不转义任何引号；对应位置是 `''` 时才是
        // 转义单引号、不闭合（双引号无此形态）。
        if (first === "'" && ch === "'" && line[scan + 1] === "'") {
          scan += 2;
          continue;
        }
        if (ch === first) {
          closed = true;
          break;
        }
        scan += 1;
      }
      if (closed === true && coveredBy(offset + cursor, offset + scan)) {
        // 引号值整体已被证明为读取表达式（拼接常量等）：不歧义（design §3.4.1）。
        index = scan + 1;
        continue;
      }
      // 单引号值含 `''` 时键值模式只匹配到首个 `''`，其后的同值文本以明文外送——真闭合
      // 在本行也按跨行引号块处理（由调用方定位真闭合行；本行闭合时块即本行）。
      const hasYamlEscape = closed === true && first === "'"
        && line.slice(cursor + 1, scan).includes("''");
      // 真闭合引号前有奇数个反斜杠时模式把闭合引号吞进转义对；本行后没有可闭合引号时
      // 整值匹配失败、键名与值明文外送——真闭合在本行也按歧义块处理（块即本行）。
      const patternGap = closed === true && first === "'"
        && yamlSingleQuotePatternMatches(line, cursor, scan) !== true;
      if (closed !== true || hasYamlEscape === true || patternGap === true) {
        // 跨行引号块：块到闭合引号所在行（含）；闭合定位见 quotedCloseOf。
        return {
          kind: VERDICT_QUOTED_OPEN,
          quote: first,
          openAt: cursor,
          continues: lineContinues,
        };
      }
      // 行尾反斜杠即成块：闭合引号值之后的行尾反斜杠同样成块——引号只界定键行上的值，
      // 续行的归属不可证。块内续扫继续找新跨行块；行内没有未闭合引号键位时，本行命中
      // 键位的行尾反斜杠作为链式延续块起点返回（从该共享行起、可与前块重叠）。
      if (lineContinues === true) {
        if (blockOnly !== true) return VERDICT_CONTINUATION;
        blockOnlyContinuation = true;
      }
      // 闭合引号之后的文本才是可续扫的行文：按匹配闭合引号整段跳过该值，值体内的
      // `key=`／引号不是独立键位（旧实现只移过开引号，值内 `password=` 被当成键位，
      // 其内层引号未闭合时吞掉后续安全行到 EOF）。
      index = scan + 1;
      continue;
    }
    // 反引号起点不进 C：走下方裸值推进——'`' 属标点类终止符、零长值，其后邻可见即由 B
    // 判定（现状保持，行为边界表钉住 `password=`abc`` 一类形态）。
    // 裸值推进：显式字符类逐字符扫描（无嵌套量词正则；终止符查找按调用内单调前移，见上）。
    const end = bareValueEndAt(cursor);
    // 裸值已被证明为读取表达式（design §3.4.1）：键位不歧义（值区完整落在证明跨度内）。
    if (coveredBy(offset + cursor, offset + end)) {
      index = end + 1;
      continue;
    }
    // 行尾反斜杠即成块（design §3.4.1 跨行扩展）：裸值推进到行尾且以反斜杠收尾，或值在
    // 行内终止（空白、标点）而其后的行文以反斜杠收尾——值体在下一行延续、终点不可证，该行
    // 是延续块的键行（块的范围由调用方按后续行展开）。块内续扫只找新跨行块，不重复判定。
    if (lineContinues === true) {
      if (blockOnly !== true) return VERDICT_CONTINUATION;
      blockOnlyContinuation = true;
    }
    if (blockOnly === true) {
      // 块内续扫：只关心新跨行块的开启（未闭合引号或行尾反斜杠延续），裸值的单行判据
      // 不参与（该行已随前块扣留）。按**键位**推进而不是跳过整个裸值：裸值字符类含 `;`、
      // `,` 与 `=`，值体会吞掉本行后续键位的键名（`CLOSED"; secret=ordinary;token="…`
      // 的 `token`）——按 `end + 1` 跳过会让后续键位的未闭合引号块整段漏出（其续行不带
      // 键名、脱敏后是明文），只前移过当前键名、后续键位逐个重新判定。
      index = hit.at + 1;
      continue;
    }
    const value = line.slice(cursor, end);
    // A′（判据 v2）：裸值值体含 ≥1 Han 表意字即歧义，不论终止形态——值体内的表意文字
    // 无法与紧贴行文机械区分（句读前的序列不可证非被吞行文，终止符不可证非秘密内部标点）；
    // 拖行尾、终止于句读、终止于空白同判（吸收原 A 与原 B3），纯 ASCII 值不受影响。
    if (IS_HAN.test(value)) return VERDICT_LINE;
    if (end >= line.length) return null; // 纯 ASCII 值拖行尾是明示残余（正常行文）。
    const terminator = line[end];
    if (terminatorKindOf(terminator) === 'whitespace') {
      // 纯 ASCII 值空白终止的后续行文按明示残余外送（无标点信号即普通 token 边界；空白按
      // \s 实算含换行，次行同属残余——值体含 Han 者已由 A′ 承接，键行以反斜杠收尾者已按
      // 延续块承接）。
      index = end + 1;
      continue;
    }
    // B（判据 v2）：标点类终止符后紧邻或隔空白序列存在 ASCII 可见秘密构成字符——终止符
    // 可能是秘密内部标点、其后 ASCII 文本可能是秘密延续；隔空白者是内部间距的同族形态。
    // 可见字符排除引号（引号口径裁决不变：引号位置的后邻不算可见秘密构成字符）。
    // 窄豁免（脱敏边界歧义）：终止符是包住键值的成对引号的闭合引号、其后紧跟结构性分隔符时
    // 引号已是可证值终点，分隔符按代码处理（见 quotedLiteralDelimited）。
    let after = end + 1;
    while (after < line.length && IS_WHITESPACE.test(line[after])) after += 1;
    if (after < line.length && isAsciiVisibleNonQuote(line[after])
      && !quotedLiteralDelimited(line, hit.at, postKeyQuote, end, terminator)) {
      return VERDICT_LINE;
    }
    // B2：破折号／弯引号／省略号类终止符后紧邻 Han（值纯 ASCII 时唯一覆盖；维持紧邻口径，
    // 隔空白接 Han 者按残余外送）。
    const adjacent = end + 1 < line.length ? line[end + 1] : null;
    if (IS_DASH_QUOTE_ELLIPSIS.test(terminator) && adjacent !== null && IS_HAN.test(adjacent)) return VERDICT_LINE;
    // 该键位不歧义：只前移过当前键名、继续找行内下一键位，不沿裸值终点前移——裸值字符类
    // 含 `;`、`,` 与 `=`，值体会吞掉其后的键名（`secret=ordinary;token="` 的 `token`）；
    // 按值体终点跳过会让该键位的行尾未闭合空引号整段漏判（其续行不带键名、脱敏后是明文）。
    // 后续键位逐个重新判定，与块内续扫同一推进口径。
    index = hit.at + 1;
  }
  // 块内续扫在行内没有未闭合引号键位时，按本行命中键位的行尾反斜杠起链式延续块。
  return blockOnlyContinuation === true ? VERDICT_CONTINUATION : null;
}

/**
 * 引号值的闭合位置（跨行引号块）：从开引号之后逐行查找同种闭合引号。双引号值内的反斜杠
 * 转义下一字符（`\"` 不闭合）；YAML 单引号值内的反斜杠是字面字符、不转义任何引号，只有
 * `''` 表示一个单引号、不闭合（与引号值扫描同口径）。行终止符不参与转义——双引号值行尾
 * 反斜杠转义的是换行本身，下一行的引号仍按未转义判定，行尾悬挂反斜杠跳过后落到下一行
 * 开头；单引号值内反斜杠为字面字符，不受该规则影响。
 * @param {Array<{text: string, start: number, end: number}>} lines - `logicalLinesOf` 的逻辑行。
 * @param {number} startLine - 键行下标。
 * @param {number} openAt - 开引号在键行内的下标。
 * @param {string} quote - 引号种类（`"` 或 `'`）。
 * @returns {{line: number, at: number} | null} 闭合引号所在行下标与行内下标；
 *   全文无闭合返回 null。
 */
function quotedCloseOf(lines, startLine, openAt, quote) {
  for (let index = startLine; index < lines.length; index += 1) {
    const text = lines[index].text;
    let at = index === startLine ? openAt + 1 : 0;
    while (at < text.length) {
      const ch = text[at];
      if (quote === '"' && ch === '\\') {
        at += 2; // 双引号值内的反斜杠转义下一字符（行尾悬挂反斜杠即无闭合）。
        continue;
      }
      // YAML 单引号值内的反斜杠是字面字符、不转义任何引号；对应位置是 `''` 时才是转义
      // 单引号、不闭合。
      if (quote === "'" && ch === "'" && text[at + 1] === "'") {
        at += 2;
        continue;
      }
      if (ch === quote) return { line: index, at };
      at += 1;
    }
  }
  return null;
}

/**
 * 歧义区间扫描（两个导出接口的共同实现）：逐逻辑行判定并展开跨行块，返回全文坐标上的
 * UTF-16 半开区间 `[start, end)`（起点升序、不含行终止符；链式块可共享边界行而重叠）。
 * - 单行歧义：区间＝该行；
 * - 行尾反斜杠块（键行判定为 'continuation'）：区间＝键行起、到最后一条续行止——键行以
 *   反斜杠收尾则下一行属值内容，逐行推进到首个不以反斜杠收尾的行为止（该行是值的最后
 *   一行，也计入块）；
 * - 跨行引号块（键行判定为 `quoted-open`）：区间＝键行起、到闭合引号所在行（含）止；全文
 *   无闭合引号时到最后一行（文末）。键行同时以反斜杠收尾时再按行尾反斜杠推进，取两者
 *   较后的行。无值键的次行引号值同样成块：开引号在键行之后的非空、非注释行（判定的
 *   `openLineDelta`），块起点仍是键行。
 * 块内的行不再单独判定（已整块覆盖），但仍要检查块内是否开启新的跨行块：闭合引号之后
 * 的剩余部分、行尾反斜杠续行与单行歧义行都可能带新的未闭合引号键位；行内再没有未闭合
 * 引号键位时，命中键位的行尾反斜杠也从该行再起一个链式延续块。每发现一处就按该行再成
 * 一链式块（首行可与前块末行相同，见模块头注），逐块推入区间；链式块同样按行尾反斜杠
 * 扩展并继续检查其闭合行与续行。块内续扫用 `lineAmbiguous` 的 `blockOnly` 模式，只识别
 * 跨行块开启，不重复计入单行歧义。
 * @param {string} text - 全文。
 * @param {Array<{start: number, end: number}> | null} exempted - 证明跨度（全文坐标）。
 * @param {boolean} firstOnly - 首个区间成立即返回（整体判定用）。
 * @returns {Array<{start: number, end: number}>} 歧义区间（起点升序）。
 */
function ambiguousRangesOf(text, exempted, firstOnly) {
  const lines = logicalLinesOf(text);
  const ranges = [];
  // 下一非空、非注释行（无值键的次行引号值检查用）：惰性求值——只有键行无值或只有行内
  // 注释时调用，跳过空白行与注释行，给出距当前行的行数与是否跨过注释行（注释屏障使键值
  // 模式无法匹配次行值）。
  const nextContentOf = (lineIndex) => {
    let commentGap = false;
    for (let at = lineIndex + 1; at < lines.length; at += 1) {
      const text = lines[at].text;
      if (IS_BLANK_LINE.test(text)) continue;
      if (isCommentLine(text)) {
        commentGap = true;
        continue;
      }
      return { text, delta: at - lineIndex, commentGap };
    }
    return null;
  };
  // 同一块不被重复登记：父延续块会把它的键行再次交给块内续扫（从行首重扫），命中同一
  // 键位时区间与父块完全相同——块已登记，只按后续续行继续找新块。
  const emitted = new Set();
  const pushRange = (start, end) => {
    const key = `${start}:${end}`;
    if (emitted.has(key)) return;
    emitted.add(key);
    ranges.push({ start, end });
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const verdict = lineAmbiguous(line.text, line.start, exempted, { nextContent: () => nextContentOf(index) });
    if (verdict === null) continue;
    // 块内续扫位置（行下标→行内起始下标）：取该行最靠后的起点，避免把已处于引号值内的
    // 文本再次当作键位；同一行后来的闭合位置（更靠后）覆盖先前按行首扫描的位置。
    const tasks = new Map();
    const enqueue = (lineIndex, from) => {
      if (lineIndex < 0 || lineIndex >= lines.length) return;
      const existing = tasks.get(lineIndex);
      if (existing === undefined || from > existing) tasks.set(lineIndex, from);
    };
    let coveredLast = index;
    if (typeof verdict === 'object' && verdict.kind === VERDICT_QUOTED_OPEN) {
      // 开引号通常在键行；无值键的引号值在键行之后的非空行（openLineDelta）。
      const quoteLine = index + (Number.isInteger(verdict.openLineDelta) ? verdict.openLineDelta : 0);
      const close = quotedCloseOf(lines, quoteLine, verdict.openAt, verdict.quote);
      coveredLast = close === null ? lines.length - 1 : close.line;
      if (verdict.continues === true) {
        let continuationLast = index;
        while (lines[continuationLast].text.endsWith('\\') && continuationLast + 1 < lines.length) continuationLast += 1;
        if (continuationLast > coveredLast) coveredLast = continuationLast;
      }
      if (close !== null) {
        // 闭合引号之后是本块唯一还能开启新块的位置；闭合行之后的续行（行尾反斜杠扩展）
        // 不在引号值内，逐行从行首检查。
        enqueue(close.line, close.at + 1);
        for (let at = close.line + 1; at <= coveredLast; at += 1) enqueue(at, 0);
      }
    } else if (verdict === VERDICT_CONTINUATION) {
      while (lines[coveredLast].text.endsWith('\\') && coveredLast + 1 < lines.length) coveredLast += 1;
      // 续行的归属不可证：整段都是值内容，逐行检查是否另有未闭合引号键位开启新块。
      for (let at = index; at <= coveredLast; at += 1) enqueue(at, 0);
    } else {
      enqueue(index, 0);
    }
    pushRange(line.start, lines[coveredLast].end);
    if (firstOnly) return ranges;
    while (tasks.size > 0) {
      let nextLine = -1;
      for (const lineIndex of tasks.keys()) {
        if (nextLine === -1 || lineIndex < nextLine) nextLine = lineIndex;
      }
      const from = tasks.get(nextLine);
      tasks.delete(nextLine);
      const next = lineAmbiguous(
        lines[nextLine].text,
        lines[nextLine].start,
        exempted,
        { from, blockOnly: true, nextContent: () => nextContentOf(nextLine) },
      );
      if (next === null) continue;
      if (next === VERDICT_CONTINUATION) {
        // 闭合行剩余部分（或续行）的键位以反斜杠收尾：从该共享行再成一延续块，区间到
        // 首条不以反斜杠收尾的续行（含）。该行已随前块扣留，两段区间在此重叠（父延续
        // 块自己的键行会被再次命中、区间完全相同——pushRange 去重，只继续查后续续行）。
        let nextLast = nextLine;
        while (lines[nextLast].text.endsWith('\\') && nextLast + 1 < lines.length) nextLast += 1;
        pushRange(lines[nextLine].start, lines[nextLast].end);
        if (nextLast > coveredLast) coveredLast = nextLast;
        for (let at = nextLine + 1; at <= nextLast; at += 1) enqueue(at, 0);
        continue;
      }
      if (typeof next !== 'object' || next.kind !== VERDICT_QUOTED_OPEN) continue;
      const quoteLine = nextLine + (Number.isInteger(next.openLineDelta) ? next.openLineDelta : 0);
      const close = quotedCloseOf(lines, quoteLine, next.openAt, next.quote);
      let nextLast = close === null ? lines.length - 1 : close.line;
      if (next.continues === true) {
        let continuationLast = nextLine;
        while (lines[continuationLast].text.endsWith('\\') && continuationLast + 1 < lines.length) continuationLast += 1;
        if (continuationLast > nextLast) nextLast = continuationLast;
      }
      pushRange(lines[nextLine].start, lines[nextLast].end);
      if (nextLast > coveredLast) coveredLast = nextLast;
      if (close !== null) {
        enqueue(close.line, close.at + 1);
        for (let at = close.line + 1; at <= nextLast; at += 1) enqueue(at, 0);
      }
    }
    index = coveredLast;
  }
  return ranges;
}

/**
 * 判定一段文本是否含裸口令边界歧义（任一行或任一跨行块命中即 true）。
 * 判定基于原文执行（脱敏产物已遮值、无法据产物判定）；文本不是字符串或为空返回 false。
 * `exemptedSpans`（design §3.4.1 读取表达式证明跨度，来自隔离工作者回传）在场时，值区
 * 完整落在跨度内的键位不判歧义——与脱敏替换侧的豁免同口径（同一证明源）。
 * @param {string} text - 待判定原文（可含多行）。
 * @param {Array<{start: number, end: number}>} [exemptedSpans] - 证明跨度（全文坐标）。
 * @returns {boolean} 是否命中歧义判据。
 */
export function kvAmbiguityOf(text, exemptedSpans) {
  if (typeof text !== 'string' || text.length === 0) return false;
  const exempted = Array.isArray(exemptedSpans) && exemptedSpans.length > 0 ? exemptedSpans : null;
  return ambiguousRangesOf(text, exempted, true).length > 0;
}

/**
 * 歧义区间清单（脱敏边界歧义按行隔离的数据源）：判定与 `kvAmbiguityOf` 同口径（同一判据、
 * 同一证明跨度、同一次逻辑行切分），返回每个单行歧义行、行尾反斜杠块或跨行引号块在
 * **全文**坐标上的 UTF-16 半开区间 `[start, end)`（起点升序，不含行终止符；行尾反斜杠
 * 块的区间覆盖键行与全部连续续行，跨行引号块的区间覆盖键行到闭合引号所在行，全文无闭合
 * 引号时到文末）。链式块（闭合行或延续块的键行再开启新块：未闭合引号键位，或行内无
 * 未闭合引号键位时键位的行尾反斜杠）逐块列出：后块从前块的闭合行／共享行起，两段区间
 * 在该行上重叠；调用方须按全部块整块扣留，不能只取首块。只做判定、不改写文本；调用方
 * 据此在整份脱敏产物上扣这些区间的并集投影，其余行照常送达。
 * @param {string} text - 待判定原文（可含多行）。
 * @param {Array<{start: number, end: number}>} [exemptedSpans] - 证明跨度（全文坐标）。
 * @returns {Array<{start: number, end: number}>} 歧义区间；无歧义返回空数组。
 */
export function kvAmbiguousLineRangesOf(text, exemptedSpans) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const exempted = Array.isArray(exemptedSpans) && exemptedSpans.length > 0 ? exemptedSpans : null;
  return ambiguousRangesOf(text, exempted, false);
}
