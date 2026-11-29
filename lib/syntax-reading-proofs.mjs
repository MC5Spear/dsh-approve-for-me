/**
 * dsh-approve-for-me — 读取表达式证明器（design §3.4.1「普通源码的误拦修复」）。
 *
 * 为默认键值／Authorization 形态扫描提供**语法分支豁免**的精确跨度：对完整、语法验证成
 * 功且有明确原文跨度的赋值，从受支持的实际语法提取「值是环境读取表达式（或其静态拼
 * 接）」的证明，供隔离脱敏通道把值命中从默认键值扫描中排除。普通字符串、硬编码值、任
 * 意调用、动态属性、计算展开、未闭合或跨行边界无法证明的值不命中本分支（继续走保守
 * 形态匹配）；其余默认规则和定制清单在完整原始材料上运行，不因识别到语法就跳过独立
 * 可疑字节。
 *
 * 首批语言（design §3.4.1）：
 *  - `posix-shell`：明确变量展开（`$NAME`／`${NAME}`，不带 `:-` 等修饰）与双引号内仅由
 *    展开＋固定分隔符组成的串、单引号纯分隔符常量、隐式拼接。仅限有可信解释器标注的
 *    文本（shebang／命令解释器判定）——行级证明。
 *  - `powershell`：`$env:NAME` 环境读取、引号常量与 `+` 静态拼接（双引号内仅 `$env:NAME`
 *    与分隔符）。同样仅限有标注文本。
 *  - `ecmascript`：`process.env.NAME`／`process.env['NAME']` 成员读取、普通字符串拼接与
 *    不带 tag 的模板插值（常量片段仅令牌引用＋短分隔符）。有标注时行级证明；无标注时
 *    仅在词法状态机对完整文本唯一证明（扫描全程状态一致、无未终止字面量、构造全字符
 *    处于代码区）时应用——注释、字符串、模板、正则字面量内的相似文本不取得豁免。
 *
 * 分隔符字符集（静态拼接中的「固定无秘密分隔符」）：空白、`:`、`/`、`-`；模板插值首
 * 批额外允许字面量 `${...}` 之外的同一分隔符集。常量片段含分隔符之外内容（含转义序列
 * ——原始书写即非分隔字符）时该构造整体不豁免（可确定明文值走普通模式遮蔽，不给拼
 * 接豁免），与「同时检查原始书写与解码后的字节」的保守口径一致：转义书写一律不证明。
 *
 * 本模块为固定内置代码（线性扫描、无回溯面、不执行源码、不展开变量），在可终止隔离
 * 工作者内运行（design §3.4.1）；键名闭集＝默认键值六键＋`authorization`（Authorization
 * 头匹配同源识别），大小写不敏感。
 * @module dsh-approve-for-me/syntax-reading-proofs
 */

/** 证明器支持的语言闭集（有标注的行级证明；ecmascript 另支持无标注的完整文本证明）。 */
export const READING_PROOF_LANGUAGES = Object.freeze(['posix-shell', 'powershell', 'ecmascript']);

/**
 * 从文本首行 shebang 探测可信解释器标注（`#!/bin/sh`、`#!/usr/bin/env pwsh`、
 * `#!/usr/bin/env node` 一类）：文件内容自证的语言身份，供语法分支按行级文法证明。
 * 无 shebang 或不可辨识返回 `undefined`（按无标注走 ecmascript 完整文本证明保底）。
 * @param {string} text - 文本（至少含首行即可判定）。
 * @returns {'posix-shell' | 'powershell' | 'ecmascript' | undefined} 语言标注。
 */
export function languageOfShebang(text) {
  if (typeof text !== 'string') return undefined;
  const firstLineEnd = text.indexOf('\n');
  const firstLine = (firstLineEnd === -1 ? text : text.slice(0, firstLineEnd)).trimEnd();
  if (firstLine.startsWith('#!') !== true) return undefined;
  const interpreter = firstLine.slice(2).trim().replace(/^\/usr\/bin\/env\s+/u, '').replace(/^\/(usr\/)?(local\/)?bin\//u, '');
  if (/^(ba|z|da|k|a)?sh\b/u.test(interpreter) === true) return 'posix-shell';
  if (/^(pwsh|powershell)\b/u.test(interpreter) === true) return 'powershell';
  if (/^(node|nodejs|bun|deno)\b/u.test(interpreter) === true) return 'ecmascript';
  return undefined;
}

/** 键名闭集（默认键值六键＋Authorization；大小写不敏感匹配）。 */
const KEY_WORDS = ['password', 'passwd', 'token', 'api_key', 'apikey', 'secret', 'authorization'];

/** 静态拼接允许的分隔符字符（空白按 JS `\s` 实算，含 U+3000）。 */
const IS_SEPARATOR = /[\s:/\-]/u;

/** 「短分隔片段」的字符数上界（设计口径「短」；超过即非分隔豁免片段）。 */
const SEPARATOR_MAX_CHARS = 32;

/** 标识符字符（POSIX 变量名／ECMAScript 成员名／PowerShell 变量名共用 ASCII 形态）。 */
const IS_NAME_CHAR = /[A-Za-z0-9_]/u;

/**
 * 行内键位定位（大小写不敏感；与 redaction-ambiguity 的 nextKeyIn 同法——显式滑动对比，
 * 不用整行 toLowerCase 规避 fold 改长）。
 * @param {string} line - 行文本。
 * @param {number} from - 起始下标。
 * @returns {Array<{at: number, key: string, next: number}>} 行内全部词边界合规的键位。
 */
function keySitesIn(line, from) {
  const sites = [];
  for (const key of KEY_WORDS) {
    const limit = line.length - key.length;
    for (let at = from; at <= limit; at += 1) {
      if (line.slice(at, at + key.length).toLowerCase() === key) {
        // 前后 ASCII 词边界（正则 \b 语义）；`$token` 的 `$` 是非词字符，键位成立。
        const before = at > 0 ? line[at - 1] : '';
        const after = at + key.length < line.length ? line[at + key.length] : '';
        if (IS_NAME_CHAR.test(before) || IS_NAME_CHAR.test(after)) continue;
        sites.push({ at, key, next: at + key.length });
        break;
      }
    }
  }
  sites.sort((a, b) => a.at - b.at);
  return sites;
}

/**
 * 消费一个 `$NAME`／`${NAME}` 展开（POSIX）。
 * @param {string} text - 全文。
 * @param {number} at - 起始下标。
 * @returns {number} 消费后的下标；不构成纯名展开返回 -1（含 `:-` 等修饰形态，保守不证明）。
 */
function consumeShellExpansion(text, at) {
  if (text[at] !== '$') return -1;
  if (text[at + 1] === '{') {
    let i = at + 2;
    const nameStart = i;
    while (i < text.length && IS_NAME_CHAR.test(text[i])) i += 1;
    if (i === nameStart || text[i] !== '}') return -1;
    return i + 1;
  }
  let i = at + 1;
  const nameStart = i;
  while (i < text.length && IS_NAME_CHAR.test(text[i])) i += 1;
  if (i === nameStart) return -1;
  return i;
}

/**
 * POSIX shell 值表达式消费（行级，到行尾）：元素序列（展开／双引号串／单引号常量／分
 * 隔符字符）隐式拼接，任一其他字符即失败。
 * @param {string} text - 全文。
 * @param {number} at - 值起点。
 * @param {number} lineEnd - 行尾（不含换行符）。
 * @returns {number} 消费终点（== lineEnd 才算完整证明）；失败返回 -1。
 */
function consumeShellValue(text, at, lineEnd) {
  let i = at;
  while (i < lineEnd) {
    const ch = text[i];
    if (ch === '$') {
      const next = consumeShellExpansion(text, i);
      if (next === -1) return -1;
      i = next;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < lineEnd && text[i] !== '"') {
        const c = text[i];
        if (c === '$') {
          const next = consumeShellExpansion(text, i);
          if (next === -1) return -1;
          i = next;
          continue;
        }
        if (IS_SEPARATOR.test(c) !== true) return -1;
        i += 1;
      }
      if (i >= lineEnd) return -1; // 双引号未闭合（行级证明不跨行）。
      i += 1;
      continue;
    }
    if (ch === "'") {
      i += 1;
      let len = 0;
      while (i < lineEnd && text[i] !== "'") {
        if (IS_SEPARATOR.test(text[i]) !== true) return -1; // 单引号常量仅分隔符内容。
        i += 1;
        len += 1;
      }
      if (i >= lineEnd || len > SEPARATOR_MAX_CHARS) return -1;
      i += 1;
      continue;
    }
    if (IS_SEPARATOR.test(ch) === true) {
      i += 1;
      continue;
    }
    return -1;
  }
  return i >= lineEnd ? lineEnd : -1;
}

/**
 * 消费一个 `$env:NAME`（PowerShell 环境变量读取；普通 `$NAME` 变量不是环境读取，保守
 * 不证明）。
 * @param {string} text - 全文。
 * @param {number} at - 起始下标。
 * @returns {number} 消费后的下标；非该形态返回 -1。
 */
function consumePwshEnv(text, at) {
  if (text[at] !== '$' || text.slice(at + 1, at + 4).toLowerCase() !== 'env' || text[at + 4] !== ':') return -1;
  let i = at + 5;
  const nameStart = i;
  while (i < text.length && IS_NAME_CHAR.test(text[i])) i += 1;
  if (i === nameStart) return -1;
  return i;
}

/**
 * PowerShell 值表达式消费（行级，到行尾）：`$env:NAME`、引号常量（双引号内仅 `$env:NAME`
 * 与分隔符）、元素经 `+` 连接（空白可散布）。
 * @param {string} text - 全文。
 * @param {number} at - 值起点。
 * @param {number} lineEnd - 行尾。
 * @returns {number} 消费终点；失败返回 -1。
 */
function consumePwshValue(text, at, lineEnd) {
  let i = at;
  let expectOperand = true;
  while (i < lineEnd) {
    const ch = text[i];
    if (IS_SEPARATOR.test(ch) === true && ch !== '/') {
      i += 1;
      continue;
    }
    if (expectOperand) {
      if (ch === '$') {
        const next = consumePwshEnv(text, i);
        if (next === -1) return -1;
        i = next;
        expectOperand = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i += 1;
        let len = 0;
        while (i < lineEnd && text[i] !== quote) {
          const c = text[i];
          if (quote === '"' && c === '$') {
            const next = consumePwshEnv(text, i);
            if (next === -1) return -1;
            i = next;
            continue;
          }
          if (IS_SEPARATOR.test(c) !== true) return -1;
          i += 1;
          len += 1;
        }
        if (i >= lineEnd || len > SEPARATOR_MAX_CHARS) return -1;
        i += 1;
        expectOperand = false;
        continue;
      }
      return -1;
    }
    if (ch === '+') {
      i += 1;
      expectOperand = true;
      continue;
    }
    return -1;
  }
  return expectOperand === true && i > at ? -1 : (i >= lineEnd ? lineEnd : -1);
}

/**
 * 消费一个 `process.env.NAME`／`process.env['NAME']`（ECMAScript 成员读取；动态成员、
 * 调用链、其他对象不证明）。
 * @param {string} text - 全文。
 * @param {number} at - 起始下标。
 * @returns {number} 消费后的下标；非该形态返回 -1。
 */
function consumeEnvMember(text, at) {
  const prefix = 'process.env';
  if (text.slice(at, at + prefix.length).toLowerCase() !== prefix) return -1;
  let i = at + prefix.length;
  if (text[i] === '.') {
    i += 1;
    const nameStart = i;
    while (i < text.length && IS_NAME_CHAR.test(text[i])) i += 1;
    if (i === nameStart) return -1;
    return i;
  }
  if (text[i] === '[' && (text[i + 1] === '"' || text[i + 1] === "'")) {
    const quote = text[i + 1];
    i += 2;
    const nameStart = i;
    while (i < text.length && text[i] !== quote) {
      if (IS_NAME_CHAR.test(text[i]) !== true) return -1; // 成员名仅标识符字符（无转义）。
      i += 1;
    }
    if (i === nameStart || text[i] !== quote || text[i + 1] !== ']') return -1;
    return i + 2;
  }
  return -1;
}

/**
 * ECMAScript 值表达式消费（行级，至行尾或首个 `,;)]}` 终点符）：`process.env` 读取、
 * 引号常量（仅分隔符内容，含转义即不证明）、无 tag 模板（插值仅 `${process.env…}`），
 * 元素经 `+` 连接。终点符后的链式调用（`.` 等）与任意表达式不证明。
 * 词法区核验（regions 在场时）：`process.env` 读取与 `+`／空白须处于代码区（region 0），
 * 引号常量须完整处于字符串区（region 1），模板内禁注释／正则区（region 2/3）且插值中
 * 的读取须处于代码区——字符串／注释里的相似文本因此不取得豁免，而拼接里的合法常量操
 * 作数不因自身处于字符串区被误拒。
 * @param {string} text - 全文。
 * @param {number} at - 值起点。
 * @param {number} lineEnd - 行尾。
 * @param {Uint8Array | null} regions - 词法区（null 时跳过核验，仅行级文法）。
 * @returns {{end: number} | null} 消费终点对象；失败返回 null。
 */
function consumeEcmaValue(text, at, lineEnd, regions) {
  const regionOf = (start, end, expect) => {
    if (regions === null) return true;
    for (let p = start; p < end; p += 1) {
      if (regions[p] !== expect) return false;
    }
    return true;
  };
  const regionAllowed = (start, end, allowed) => {
    if (regions === null) return true;
    for (let p = start; p < end; p += 1) {
      if (allowed.includes(regions[p]) !== true) return false;
    }
    return true;
  };
  let i = at;
  let expectOperand = true;
  let sawReading = false;
  while (i < lineEnd) {
    const ch = text[i];
    if (ch === ',' || ch === ';' || ch === ')' || ch === ']' || ch === '}') break;
    if (/\s/u.test(ch) === true) {
      if (regions !== null && regions[i] !== 0) return null;
      i += 1;
      continue;
    }
    if (expectOperand) {
      if (text.slice(i, i + 'process.env'.length).toLowerCase() === 'process.env'
        && (text[i + 'process.env'.length] === '.' || text[i + 'process.env'.length] === '[')) {
        const next = consumeEnvMember(text, i);
        // 读取操作数核验：`process.env` 前缀须处于代码区（字符串／注释里的构造由此被拒）；
        // 其余结构（成员名及其引号／定界）禁注释与正则区——bracket 成员名的字符串区是构
        // 造自身的合法形态。
        if (next === -1 || regionOf(i, i + 'process.env'.length, 0) !== true
          || regionAllowed(i, next, [0, 1]) !== true) return null;
        i = next;
        sawReading = true;
        expectOperand = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const start = i;
        i += 1;
        let len = 0;
        while (i < lineEnd && text[i] !== ch) {
          if (text[i] === '\\' || IS_SEPARATOR.test(text[i]) !== true) return null;
          i += 1;
          len += 1;
        }
        if (i >= lineEnd || len > SEPARATOR_MAX_CHARS) return null;
        i += 1;
        if (regionOf(start, i, 1) !== true) return null;
        expectOperand = false;
        continue;
      }
      if (ch === '`') {
        const start = i;
        i += 1;
        while (i < lineEnd && text[i] !== '`') {
          const c = text[i];
          if (c === '\\') return null;
          if (c === '$' && text[i + 1] === '{') {
            const inner = consumeEnvMember(text, i + 2);
            if (inner === -1 || text[inner] !== '}' || regionOf(i + 2, i + 2 + 'process.env'.length, 0) !== true
              || regionAllowed(i + 2, inner, [0, 1]) !== true) return null;
            i = inner + 1;
            sawReading = true;
            continue;
          }
          if (text.slice(i, i + 'process.env'.length).toLowerCase() === 'process.env'
            && (text[i + 'process.env'.length] === '.' || text[i + 'process.env'.length] === '[')) {
            const next = consumeEnvMember(text, i);
            if (next === -1 || regionOf(i, i + 'process.env'.length, 0) !== true
              || regionAllowed(i, next, [0, 1]) !== true) return null;
            i = next;
            sawReading = true;
            continue;
          }
          if (IS_SEPARATOR.test(c) !== true) return null;
          i += 1;
        }
        if (i >= lineEnd) return null;
        i += 1;
        // 模板定界／模板体在词法上属字符串区，插值表达式属代码区——禁注释／正则区即可。
        if (regionAllowed(start, i, [0, 1]) !== true) return null;
        expectOperand = false;
        continue;
      }
      return null;
    }
    if (ch === '+') {
      if (regions !== null && regions[i] !== 0) return null;
      i += 1;
      expectOperand = true;
      continue;
    }
    return null;
  }
  if (expectOperand === true || sawReading !== true) return null;
  return { end: i };
}

/**
 * ECMAScript 词法状态机：对完整文本线性扫描，产出每个字符的词法区（0=代码区，1=字符
 * 串／模板，2=注释，3=正则字面量）。扫描到文本尾仍处于未终止字面量／模板／注释时整体
 * 失败（返回 null）——「解析器能对完整文本唯一证明」的失败分支，全文不豁免。`/` 的除
 * 法／正则歧义按前一有意义 token 启发式判定（标识符／字面量／`)`／`]` 之后为除法），
 * 配对文本上与真实词法一致；启发式不建立「不确定」态，配对错误由未终止总闸保底。
 * @param {string} text - 全文。
 * @returns {Uint8Array | null} 每字符词法区；整体失败返回 null。
 */
function ecmaLexRegions(text) {
  const regions = new Uint8Array(text.length);
  let state = 'code'; // code | sq | dq | tpl | tplExpr(stack) | lineComment | blockComment | regex | tplBodyStack
  const tplStack = []; // 模板嵌套（tpl 内 ${ } 表达式里的再嵌套模板）。
  let prevSignificant = ''; // code 区上一个有意义字符（除法/正则启发式）。
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    switch (state) {
      case 'code': {
        if (ch === '/' && next === '/') { state = 'lineComment'; regions[i] = 2; regions[i + 1] = 2; i += 2; continue; }
        if (ch === '/' && next === '*') { state = 'blockComment'; regions[i] = 2; regions[i + 1] = 2; i += 2; continue; }
        if (ch === "'") { state = 'sq'; regions[i] = 1; i += 1; continue; }
        if (ch === '"') { state = 'dq'; regions[i] = 1; i += 1; continue; }
        if (ch === '`') { tplStack.push('tpl'); state = 'tpl'; regions[i] = 1; i += 1; continue; }
        if (ch === '}' && tplStack.length > 0) {
          // 模板插值结束：弹栈回到模板体（嵌套模板的插值正确闭合）。
          tplStack.pop();
          state = 'tpl';
          prevSignificant = '}';
          regions[i] = 1;
          i += 1;
          continue;
        }
        if (ch === '/') {
          const isDivision = /[A-Za-z0-9_$)\]]/u.test(prevSignificant);
          if (isDivision !== true) { state = 'regex'; regions[i] = 3; i += 1; continue; }
        }
        if (/\s/u.test(ch) !== true) prevSignificant = ch;
        regions[i] = 0;
        i += 1;
        continue;
      }
      case 'sq':
      case 'dq': {
        regions[i] = 1;
        if (ch === '\\') {
          if (i + 1 >= text.length) return null;
          regions[i + 1] = 1;
          i += 2;
          continue;
        }
        if ((state === 'sq' && ch === "'") || (state === 'dq' && ch === '"')) state = 'code';
        i += 1;
        continue;
      }
      case 'tpl': {
        regions[i] = 1;
        if (ch === '\\') {
          if (i + 1 >= text.length) return null;
          regions[i + 1] = 1;
          i += 2;
          continue;
        }
        if (ch === '`') {
          // 模板闭合：弹栈（与 `${` 的压栈配对；栈空说明是插值外的异常模板，保守失败）。
          if (tplStack.length === 0) return null;
          tplStack.pop();
          state = 'code';
          prevSignificant = '`';
          i += 1;
          continue;
        }
        if (ch === '$' && next === '{') {
          tplStack.push('tpl');
          state = 'code';
          prevSignificant = '{';
          regions[i] = 1;
          regions[i + 1] = 0;
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      case 'lineComment': {
        regions[i] = 2;
        if (ch === '\n' || ch === '\r') state = 'code';
        i += 1;
        continue;
      }
      case 'blockComment': {
        regions[i] = 2;
        if (ch === '*' && next === '/') {
          regions[i + 1] = 2;
          state = 'code';
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      case 'regex': {
        regions[i] = 3;
        if (ch === '\\') {
          if (i + 1 >= text.length) return null;
          regions[i + 1] = 3;
          i += 2;
          continue;
        }
        if (ch === '\n') return null; // 正则字面量不跨行（未终止）。
        if (ch === '/') { state = 'code'; prevSignificant = '/'; i += 1; continue; }
        if (ch === '[') { state = 'regexClass'; }
        i += 1;
        continue;
      }
      case 'regexClass': {
        regions[i] = 3;
        if (ch === '\\') {
          if (i + 1 >= text.length) return null;
          regions[i + 1] = 3;
          i += 2;
          continue;
        }
        if (ch === ']') state = 'regex';
        if (ch === '\n') return null;
        i += 1;
        continue;
      }
      default:
        return null;
    }
  }
  // 未终止总闸：任何非 code 终态＝完整文本无法唯一证明。
  if (state !== 'code' || tplStack.length > 0) return null;
  // 模板插值 ${...} 回到 code 后，其内的 `}` 需要弹回模板——上面状态机以 code 处理 `}`，
  // 但 tplStack 只用于总闸：模板内的 `}` 由词法事实（tpl 状态只在 ` 或 ${ 切换）保证配对
  // 正确；若文本在模板插值内结束，state 检查已覆盖。tplStack 空即所有模板闭合。
  return regions;
}

/**
 * 计算一段文本中「值为读取表达式（或静态拼接）」的赋值的值精确跨度。
 * @param {string} text - 全文。
 * @param {'posix-shell' | 'powershell' | 'ecmascript' | undefined} language - 可信解释器
 *   标注（shebang／命令解释器判定）；undefined 时仅 ecmascript 支持无标注完整文本证明，
 *   其余语言不证明（保守）。
 * @returns {{spans: Array<{start: number, end: number}>}} 精确跨度列表（升序、不重叠）；
 *   语言不支持或整体解析失败时为空列表（保守降级，不改送原文）。
 */
export function readingSpansOf(text, language) {
  const spans = [];
  if (typeof text !== 'string' || text.length === 0) return { spans };
  // 语言解析：有标注按标注语言行级证明；无标注仅 ecmascript 走「完整文本唯一证明」
  // （词法状态机扫描全程状态一致＋构造处于正确词法区——shell／pwsh 文本按 ecmascript
  // 解析时 `$` 形态不进任何值文法，自然不证明，保守降级）。
  const lang = language === 'posix-shell' || language === 'powershell' || language === 'ecmascript'
    ? language
    : 'ecmascript';
  let regions = null;
  if (lang === 'ecmascript') {
    regions = ecmaLexRegions(text);
    if (regions === null) return { spans };
  }
  let lineStart = 0;
  while (lineStart <= text.length) {
    let lineEnd = text.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd);
    if (line.length > 0) {
      if (lang === 'posix-shell') proveShellLine(text, lineStart, lineEnd, spans);
      else if (lang === 'powershell') provePwshLine(text, lineStart, lineEnd, spans);
      else proveEcmaLine(text, lineStart, lineEnd, regions, spans);
    }
    if (lineEnd >= text.length) break;
    lineStart = lineEnd + 1;
  }
  spans.sort((a, b) => a.start - b.start);
  return { spans };
}

/**
 * UTF-16 索引区间 → 原文 UTF-8 半开字节区间（同一坐标合同的同一边界表转换）。
 * 正则与语法证明的原生索引都是 UTF-16 码元下标；消费侧（脱敏区间、获准视图、引文核验）
 * 一律以原文 UTF-8 半开区间比对。转换拒绝落在代理对内部的边界：区间起点不得切在高
 * 位代理与低位代理之间，终点同理——半开区间不能泄漏半个字符。区间退化（start≥end）、
 * 越界或输入非字符串同样按 `span-not-on-boundary` 拒绝，不猜测邻近合法边界。
 * @param {string} text - 原文（坐标基准）。
 * @param {number} start - 起点（UTF-16 码元下标，含）。
 * @param {number} end - 终点（UTF-16 码元下标，不含）。
 * @returns {{ok: true, start: number, end: number} | {ok: false, code: 'span-not-on-boundary'}}
 *   成功时给出原文 UTF-8 半开字节区间；失败时给出稳定码（不回退到近似区间）。
 */
export function utf8IntervalOf(text, start, end) {
  if (typeof text !== 'string') return { ok: false, code: 'span-not-on-boundary' };
  if (Number.isInteger(start) !== true || Number.isInteger(end) !== true) return { ok: false, code: 'span-not-on-boundary' };
  if (start < 0 || end > text.length || start >= end) return { ok: false, code: 'span-not-on-boundary' };
  const isHighSurrogate = (ch) => ch !== undefined && ch >= '\uD800' && ch <= '\uDBFF';
  const isLowSurrogate = (ch) => ch !== undefined && ch >= '\uDC00' && ch <= '\uDFFF';
  if ((isHighSurrogate(text[start - 1]) && isLowSurrogate(text[start]))
    || (isHighSurrogate(text[end - 1]) && isLowSurrogate(text[end]))) {
    return { ok: false, code: 'span-not-on-boundary' };
  }
  return { ok: true, start: Buffer.byteLength(text.slice(0, start), 'utf8'), end: Buffer.byteLength(text.slice(0, end), 'utf8') };
}

/**
 * POSIX shell 行级证明：`[export ]KEY=值`，值为读取表达式（完整消费到行尾）。
 * @param {string} text - 全文。
 * @param {number} lineStart - 行起点（全文下标）。
 * @param {number} lineEnd - 行尾（不含换行符）。
 * @param {Array<{start: number, end: number}>} spans - 输出收集。
 * @returns {void}
 */
function proveShellLine(text, lineStart, lineEnd, spans) {
  for (const site of keySitesIn(text.slice(lineStart, lineEnd), 0)) {
    let i = lineStart + site.next;
    // `export KEY=值` 由词边界自然命中键位（export 不含键词，无需特殊处理）。
    if (text[i] !== '=') continue;
    i += 1;
    while (i < lineEnd && /\s/u.test(text[i]) === true) i += 1;
    if (i >= lineEnd) continue;
    const end = consumeShellValue(text, i, lineEnd);
    if (end === lineEnd && end > i) spans.push({ start: i, end });
  }
}

/**
 * PowerShell 行级证明：`$KEY = 值`／`$env:KEY = 值`。
 * @param {string} text - 全文。
 * @param {number} lineStart - 行起点。
 * @param {number} lineEnd - 行尾。
 * @param {Array<{start: number, end: number}>} spans - 输出收集。
 * @returns {void}
 */
function provePwshLine(text, lineStart, lineEnd, spans) {
  for (const site of keySitesIn(text.slice(lineStart, lineEnd), 0)) {
    // 键位前缀须为 `$`（`$token`）或 `:`（`$env:token` 的键段；再核 `:` 前确为 `env` 与
    // `$`，避免任意 `x:token` 形态取得豁免）。
    const before = text[lineStart + site.at - 1];
    if (before === ':') {
      const head = text.slice(lineStart, lineStart + site.at - 1);
      if (head.toLowerCase().endsWith('$env') !== true) continue;
    } else if (before !== '$') continue;
    let i = lineStart + site.next;
    while (i < lineEnd && /\s/u.test(text[i]) === true) i += 1;
    if (text[i] !== '=') continue;
    i += 1;
    while (i < lineEnd && /\s/u.test(text[i]) === true) i += 1;
    if (i >= lineEnd) continue;
    const end = consumePwshValue(text, i, lineEnd);
    if (end === lineEnd && end > i) spans.push({ start: i, end });
  }
}

/**
 * ECMAScript 行级证明：`KEY: 值`／`KEY = 值`（构造的词法区核验在消费器内完成）。
 * @param {string} text - 全文。
 * @param {number} lineStart - 行起点。
 * @param {number} lineEnd - 行尾。
 * @param {Uint8Array | null} regions - 词法区。
 * @param {Array<{start: number, end: number}>} spans - 输出收集。
 * @returns {void}
 */
function proveEcmaLine(text, lineStart, lineEnd, regions, spans) {
  for (const site of keySitesIn(text.slice(lineStart, lineEnd), 0)) {
    // 键位须处于代码区（字符串／注释里的键位不证明——跳过该键位）。
    let keyInCode = true;
    for (let at = lineStart + site.at; at < lineStart + site.next; at += 1) {
      if (regions !== null && regions[at] !== 0) {
        keyInCode = false;
        break;
      }
    }
    if (keyInCode !== true) continue;
    let i = lineStart + site.next;
    while (i < lineEnd && /\s/u.test(text[i]) === true) i += 1;
    if (text[i] !== ':' && text[i] !== '=') continue;
    if (regions !== null && regions[i] !== 0) continue;
    i += 1;
    while (i < lineEnd && /\s/u.test(text[i]) === true) i += 1;
    if (i >= lineEnd) continue;
    const consumed = consumeEcmaValue(text, i, lineEnd, regions);
    if (consumed === null || consumed.end <= i) continue;
    spans.push({ start: i, end: consumed.end });
  }
}
