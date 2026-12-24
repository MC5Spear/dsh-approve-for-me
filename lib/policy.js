/**
 * dsh-approve-for-me — 专项规则 H1—H3 判定、解释器提示取词与出口脱敏默认清单。
 *
 * 本模块不引用 cordis、会话或宿主服务，可直接验证。它只提供判定与常量，不产生审批结论：
 * - `inspectHardDeny`：按命令文本判定 H1—H3（design §5.3；需求第 10 章）的唯一实现，
 *   由 `core/hard-deny.js` 适配为新核心 gate 的拒绝结论；
 * - `innermostExecutorOf`：取最内层实际执行者，供 `core/interpreter-hints.js` 分类解释器提醒；
 * - `DEFAULT_REDACT_PATTERNS`：`context.redactPatterns` 的出厂默认（`config.js`），
 *   由 `runtime/redact.js` 应用于审计、通知与记录出口。
 *
 * 专项规则独立于 LLM：命中即拒绝，LLM 与人工都不能推翻。
 * @module dsh-approve-for-me/policy
 */
import { agentT } from './agent-texts.js';

/**
 * 出口脱敏默认清单（`context.redactPatterns` 的出厂值，design §9.5）：审计、通知与记录出口
 * 把命中片段统一替换为 `[redacted]`（`runtime/redact.js`）。它不处理会话日志，也不是审查材料
 * 的读取通道——审查所需的命令、对话与文件内容不经插件脱敏。
 * 首项带左边界（lookbehind）：只匹配词首的 `sk-` 凭据形态，`task-specific` 一类
 * 词内命中不遮蔽；转义序列尾（PowerShell `` `n ``／JSON `\n`）紧贴的凭据仍视为词首
 * 不被放过；独立 token 前是空白/引号/行首，不受边界影响。
 * 口令键值形态（requirements §5.4 默认清单）覆盖键带引号（JSON 的 `"password":`）、值带
 * 单双引号（`password="x"`、JSON 的 `"secret"`）与裸值（`password=x`）三种：键侧可选引号＋
 * 词首边界；值侧先试带引号的完整段（不含跨行，避免把整段 JSON 吞成一条），段内反斜线转义
 * 序列（JSON 的 `\"`、`\\` 等）按内容处理——转义引号不是值终点，整值一次遮蔽不截半；再试
 * 不含空白与引号的裸值段。裸值段以句读类字符（CJK 标点、全角标点、弯引号／破折号／省略号）
 * 为终点——紧随其后的授权限制文本不被吞进遮蔽；表意文字与全角字母数字仍属值体（含中文的
 * 裸口令整段遮蔽，裸值后无标点续写的中文随之保守遮蔽；残余取舍见 design §3.2）。空引号值
 * （`password=""`）同样遮蔽——键值形态本身即敏感占位。
 */
export const DEFAULT_REDACT_PATTERNS = Object.freeze([
  // 首项左边界（lookbehind）只匹配词首的 `sk-` 凭据形态，`task-specific` 一类词内命中不
  // 遮蔽；例外：词首字母本身是转义序列尾（PowerShell `` `n ``／JSON `\n` 等）时仍视为
  // 词首——转义紧贴的凭据（"…`nsk-…"／"…\nsk-…"）不被边界放过。独立 token 前是空白／
  // 引号／行首不受影响。
  String.raw`(?:(?<![A-Za-z0-9_\-])|(?<=[` + '`' + String.raw`\\][a-zA-Z]))sk-[A-Za-z0-9_\-]{8,}`,
  String.raw`\bBearer\s+[A-Za-z0-9._\-]{8,}`,
  String.raw`["']?\b(password|passwd|token|api_key|apikey|secret)\b["']?\s*[=:]\s*(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s"'` + '`' + String.raw`\u2013\u2014\u2018-\u201F\u2026\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]+)`,
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----`,
  // 认证头只认「头名＋凭据值形态」（标准方案词带余值，或 ≥8 连续非空白的不透明值）——
  // 模型审查理由里的自然语言 "…has no admissible authorization: the AGENTS.md…" 不再整句
  // 被吞；真实凭据值仍被遮蔽（方案词后整行吞、长不透明串单独吞），过短的非方案值本就
  // 不是有效凭据形态。
  String.raw`Authorization:\s*(?:(?:Bearer|Basic|Digest|HOBA|Mutual|Negotiate|NTLM|SCRAM|vapid|ApiKey|Api-Key)\b[^\r\n]*|\S{8,})`,
  String.raw`://[^/\s:@]+:[^/\s:@]+@`,
]);

/**
 * 硬性危险拦截层（design §12.1，需求增补 H1/H2/H3）：确定性纯文本判定，默认开启、无配置项。
 * 命中即拒绝，不调用 LLM、不交人工；`core/hard-deny.js` 把 `inspectHardDeny` 的结果适配为
 * 新核心 gate 的拒绝结论。
 * 匹配对象只限参数中的命令文本，由 `collectCommandTexts` 装配：command/cmd/script 三键、
 * 同对象 args/argv 元素拼接、无三键而独有 args/argv 的数组本身、参数根本身为数组的元素序列。
 * 随行文字（理由、说明等）只有作为独立非命令字段送达时才不参与；命令字符串内部的文字
 * （含 `git commit -m` 的提交信息）仍随整段命令文本过检（需求 §10 H1）。
 */
/**
 * 确定性拦截形态的封闭登记（design §3.5）：每条可命中的拦截规则一个 `{code, form}` 条目——
 * `code` 为层次码、`form` 为 ASCII 形态码（kebab-case，与拦截规则一一对应；同一层次码可对应
 * 多个形态码，H3 的两个入口形态共用 `hard-h3-entry`）。判定器（`classifyStatement`）只产生
 * 本登记表内的形态码（经 `hardFormOf` 同源取条目，拼错即抛错被测试捕获）；两语描述键
 * `policy.form.<form>` 的 zh/en 键集与本登记表三方精确相等（`test/policy-forms.test.mjs`
 * 断言）；形态码一律 ASCII 短码，不得使用人类语言文本充当。
 */
export const HARD_DENY_FORMS = Object.freeze([
  Object.freeze({ code: 'hard-h1-posix', form: 'posix-rm-recursive-force' }),
  Object.freeze({ code: 'hard-h1-powershell', form: 'ps-delete-recurse' }),
  Object.freeze({ code: 'hard-h1-cmd', form: 'cmd-del-force' }),
  Object.freeze({ code: 'hard-h1-cmd', form: 'cmd-rd-subdirs-quiet' }),
  Object.freeze({ code: 'hard-h2-target', form: 'delete-target-not-literal' }),
  Object.freeze({ code: 'hard-h2-target', form: 'delete-readonly-autovar' }),
  Object.freeze({ code: 'hard-h3-entry', form: 'mshta-load-url' }),
  Object.freeze({ code: 'hard-h3-entry', form: 'rundll32-fileprotocolhandler-load-url' }),
]);

/** 形态码 → 登记条目（判定器与登记表同源的取值面）。 */
const HARD_FORM_ENTRY = new Map(HARD_DENY_FORMS.map((entry) => [entry.form, entry]));

/**
 * 按形态码取登记条目组装命中结果（同源：code/form 都取自冻结登记表，非现场拼写）。
 * @param {string} form - 形态码（必须是登记表内的键）。
 * @param {number} wrapDepth - 包装层数。
 * @returns {{code: string, form: string, wrapDepth: number}} 命中信息。
 * @throws {Error} 形态码不在登记表内（编程错误，测试捕获）。
 */
function hardFormOf(form, wrapDepth) {
  const entry = HARD_FORM_ENTRY.get(form);
  if (entry === undefined) throw new Error(`hard deny form not registered: ${form}`);
  return { code: entry.code, form: entry.form, wrapDepth };
}

/** PowerShell 删除动词全集：Remove-Item 本名与六个别名（大小写不敏感）。 */
const PS_DELETE_VERBS = new Set(['remove-item', 'rm', 'ri', 'del', 'erase', 'rd', 'rmdir']);
/** PowerShell 只读自动变量闭集（小写；design §8.2，来源 about_Automatic_Variables 的 ReadOnly/Constant 项）。 */
const PS_READONLY_AUTOVARS = Object.freeze([
  'home', 'pshome', 'pid', 'psculture', 'psuiculture', 'psversiontable', 'executioncontext',
  'shellid', 'pscommandpath', 'psscriptroot', 'myinvocation', 'pssenderinfo', 'host',
  'nestedpromptlevel', 'stacktrace', 'iswindows', 'islinux', 'ismacos', 'true', 'false', 'null',
]);
/** 只读自动变量引用：`$home`（变量名边界）与 `${home}` 两种形式，大小写不敏感。 */
const PS_READONLY_AUTOVAR_RE = new RegExp(
  `\\$\\{(?:${PS_READONLY_AUTOVARS.join('|')})\\}|\\$(?:${PS_READONLY_AUTOVARS.join('|')})(?![A-Za-z0-9_])`,
  'iu',
);
/** POSIX rm 短标志全集的小写归一（GNU/BSD/busybox：r R f i I d v P）——短标志簇的字母表。 */
const RM_SHORT_FLAG_LETTERS = /^[rfdvip]+$/u;
/** H2 参数边界扫描的参数名族（design §12.1）：小写全名，前缀匹配；跨类歧义按目标>开关>取值定类。 */
const TARGET_PARAM_NAMES = ['path', 'literalpath'];
const SWITCH_PARAM_NAMES = ['force', 'recurse', 'verbose', 'debug', 'whatif', 'confirm'];
const VALUE_PARAM_NAMES = [
  'filter', 'include', 'exclude', 'credential',
  'erroraction', 'warningaction', 'informationaction',
  'errorvariable', 'warningvariable', 'informationvariable',
  'outvariable', 'outbuffer', 'pipelinevariable',
];
/** 包装剥层认识的解释器（首词去路径与后缀后的基名）与执行标志。
 *  cmd 的 `/k`（执行并保持）与 `/c`（执行并退出）同为「实际要执行的命令文本」的入口。 */
const WRAPPER_INTERPRETERS = new Set(['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'dash', 'ksh']);
const WRAPPER_EXEC_FLAGS = new Set(['-command', '-c', '/c', '/k']);
/** PowerShell 包装器在无 `-Command` 时仍会把选项后的参数当作内层命令（需求 §10 H1）。 */
const POWERSHELL_WRAPPER_SHELLS = new Set(['powershell', 'pwsh']);
/** PowerShell 启动参数中会消费下一个实参的选项（小写，含常见缩写）。 */
const PS_OPTIONS_WITH_VALUE = new Set([
  '-executionpolicy', '-ep', '-windowstyle', '-w', '-version', '-v',
  '-inputformat', '-outputformat', '-psconsolefile', '-workingdirectory', '-wd',
  '-configurationname', '-custompipename', '-settingsfile',
]);
/** PowerShell 启动参数中的无值开关（小写，含常见缩写）。 */
const PS_OPTIONS_WITHOUT_VALUE = new Set([
  '-noprofile', '-nop', '-nologo', '-noninteractive', '-noni', '-sta', '-mta',
  '-noexit', '-login', '-help', '-h', '-?', '--help',
]);
/** 无法静态取得内层命令的 PowerShell 形态：脚本文件、编码命令与标准输入。 */
const PS_UNCHECKABLE_OPTIONS = new Set([
  '-file', '-f', '-encodedcommand', '-encoded', '-e', '-ec', '-en', '-enc', '-',
]);

/** 簇形态执行标志只认 POSIX 类首词（design §12.1）：pwsh 的 `-c` 是 `-Command` 缩写、无簇语法，
 *  cmd 是斜杠制，都不适用簇规则。 */
const POSIX_WRAPPER_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
/**
 * POSIX shell 的短旗标簇执行标志（design §12.1）：单横线＋全小写字母且簇内含 `c` 的 token。
 * `-c` 的语义是命令文本取自标志 token 之后的下一个非选项实参；主流 shell 的单字母启动选项中
 * 其余小写字母（l/i/r/e/u/x 等）都不取实参，剥层仍剥标志 token 之后的文本。
 * 含 `o` 的簇一律不认：`o` 取实参——`-oc` 里 `c` 被吃成 `o` 的实参值、`-co` 里 `o` 抢走后随
 * token 作选项名，两种形态都不是执行入口，维持无法归一、回落审查层。
 * @param {string} token - 待判定的 token 原文（大小写敏感：大写字母是别的选项或无效）。
 * @returns {boolean} 是否按执行标志读。
 */
function posixClusterExecFlag(token) {
  return /^-[a-z]+$/u.test(token) && !token.includes('o') && token.includes('c');
}

/**
 * PowerShell 调用操作符（`&`）形态切分（design §3.8，解释器识别用）：
 * 句首独立 `&` token（`& cmd /c …`、`& "C:\Tools\cmd.exe" /c …`）剥出程序名与其余部分，使
 * 「谁算首词」与无 `&` 形态同判；`&` 紧贴程序名（`&cmd`）、行尾孤 `&`、语句中部 `&` 与 `|&`
 * 都不切分、按原语句处理。硬性拦截的拆句已把未转义 `&` 作为命令连接符拆开，本函数只作为
 * 解释器识别的备用解析。已知不覆盖：`&"名字"` 形态取不出程序基名，维持按原语句处理
 * （design §3.8 残余）。
 * @param {string} statement - 已拆分的单条语句文本。
 * @returns {{program: string, rest: string} | null} 非句首调用形态返回 `null`。
 */
function splitCallOperator(statement) {
  const trimmed = statement.trim();
  if (!trimmed.startsWith('&')) return null;
  let rest = trimmed.slice(1);
  if (rest.length === 0 || !/^[\s"']/u.test(rest)) return null; // 紧贴或孤 &：非句首调用形态。
  rest = rest.trim();
  if (rest.length === 0) return null; // & 后无程序名。
  let program;
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0];
    const end = rest.indexOf(quote, 1);
    if (end === -1) return null; // 未闭合引号：不切分。
    program = rest.slice(1, end);
    rest = rest.slice(end + 1).trim();
  } else {
    const space = rest.search(/\s/u);
    if (space === -1) {
      program = rest;
      rest = '';
    } else {
      program = rest.slice(0, space);
      rest = rest.slice(space + 1).trim();
    }
  }
  if (program.length === 0) return null;
  return { program, rest };
}

/** H2 目标候选扫描的命令族（design §12.1 按命令族分道）：族只决定参数消费与动态标记规则，
 *  不改变动词集合与 H1/H2/H3 形态判定。POSIX（rm）与 CMD（del/erase/rd/rmdir）的全部单横线
 *  token 只跳过自身——POSIX 短旗标不取值、CMD 无此语法，按参数名归类消费会把紧跟旗标的真目标
 *  藏进参数值（漏拦方向）；PowerShell（remove-item/ri）维持参数名四类归位。别名重载（rm/del/rd
 *  在 PowerShell 里是 Remove-Item 别名，具名参数语义存在）统一取不消费一侧：两侧不可兼得时，
 *  取偏误拦侧、经改写重送条款消化。
 *  保守并集（design §12.1）：审批请求不携带 shell 身份，`rm`／`del`／`erase`／`rd`／`rmdir` 五个
 *  跨 shell 名字在 PowerShell 里都是 `Remove-Item` 别名，其 PowerShell 读法无法静态排除——POSIX 与
 *  CMD 族的动词恰为这五个名字，故两族并入 PowerShell 的前导 `@` splat 与 `(` 子表达式前缀（仍只认
 *  串首）；参数消费维持不消费一侧不变。并集只落动态前缀一维，POSIX／CMD 字面反例不受影响。
 *  动态标记同族分道：CMD 的延迟变量 `!名字!` 按 `!` 子串判定（`!` 仅作 CMD 族标记——POSIX 与
 *  PowerShell 语境的 `!` 是文件名字面字符，不作动态判定；名字可含空格、成对形态匹配盖不住，
 *  且允许未闭合残留）；PowerShell 的 splat `@名字` 与子表达式 `(…)` 按前导前缀判定——两者在
 *  路径中段是普通文件名字符，子串判定会把字面路径误判为动态目标，只认串首。 */
const POSIX_OPERAND_FAMILY = Object.freeze({
  slashFlags: false,
  consumeParams: false,
  singleQuoteIsQuoting: true,
  markers: Object.freeze(['$', '%', '`', '~']),
  prefixes: Object.freeze(['@', '(']),
});
const CMD_OPERAND_FAMILY = Object.freeze({
  slashFlags: true,
  consumeParams: false,
  singleQuoteIsQuoting: false,
  markers: Object.freeze(['$', '%', '`', '~', '!']),
  prefixes: Object.freeze(['@', '(']),
});
const PS_OPERAND_FAMILY = Object.freeze({
  slashFlags: false,
  consumeParams: true,
  singleQuoteIsQuoting: true,
  markers: Object.freeze(['$', '%', '`', '~']),
  prefixes: Object.freeze(['@', '(']),
});
/** 单引号段剥离后的 token（`'$HOME'` 在 POSIX 与 PowerShell 都是字面名）。
 *  CMD 不认单引号引用：`%VAR%`／`!名字!` 在单引号内照常展开，这些标记仍按原 token 判定。 */
function stripSingleQuotedSegments(raw) {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (const ch of raw) {
    if (inDouble) {
      if (ch === '"') inDouble = false;
      out += ch;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') inDouble = true;
    out += ch;
  }
  return out;
}
/** token 是否含命令族动态标记（目标不可从字面确定）。 */
function tokenHasDynamicMarker(raw, family) {
  const reduced = stripSingleQuotedSegments(raw);
  for (const marker of family.markers) {
    if (!family.singleQuoteIsQuoting && (marker === '%' || marker === '!')) {
      if (raw.includes(marker)) return true;
    } else if (reduced.includes(marker)) return true;
  }
  return family.prefixes.some((prefix) => raw.startsWith(prefix));
}
/** 参数后随 token 能否作为绑定值：带引号的 token（如 `-Filter "-Recurse"`）可以是值；
 *  未加引号且以横线开头的是下一个参数，不消费（`-Filter -Recurse` 的绑定有歧义，按开关保守读）。 */
function consumableParamValue(rawNext) {
  if (rawNext === undefined) return false;
  if (isFullyQuotedToken(rawNext)) return true;
  return !stripQuotes(rawNext).startsWith('-');
}
/** 剥去 token 首尾引号（不成对也剥，多层也剥）：shell 先行去引号后 `rm "-rf"` 等价 `rm -rf`。 */
function stripQuotes(token) {
  let t = token;
  while (t.length > 0 && (t.startsWith('"') || t.startsWith("'"))) t = t.slice(1);
  while (t.length > 0 && (t.endsWith('"') || t.endsWith("'"))) t = t.slice(0, -1);
  return t;
}
/** token 去路径前缀与引号后的基名（小写）：`C:\x\rm`→`rm`、`"mshta.exe"`→`mshta`。 */
function tokenBasename(token) {
  // 首尾引号剥除见 stripQuotes：命令文本内的引号段（git commit -m "Remove-Item …"、
  // echo "rm -rf /"）按命令文本整体过检，不做内容级豁免（需求 §10 H1 随行文字条款收窄的范围）。
  const t = stripQuotes(token);
  const slash = Math.max(t.lastIndexOf('\\'), t.lastIndexOf('/'));
  const base = slash === -1 ? t : t.slice(slash + 1);
  const lowered = base.toLowerCase();
  return lowered.endsWith('.exe') ? lowered.slice(0, -4) : lowered;
}
/**
 * H1—H3 匹配用程序基名：命令词紧跟在子表达式/块起始符后面时
 * （`(Remove-Item …`、`"{Remove-Item …`、`(mshta …`），先去掉起始符再取基名。
 * 引号内含独立命令说明时，classifyStatement 另外按同一规则分段检查其正文。
 * @param {string} token - 拆词后的原始 token。
 * @returns {string} 匹配用基名。
 */
function hardVerbBasename(token) {
  let text = token;
  // 前缀可以嵌套（`"$($(Remove-Item …))`、`$null=$(Remove-Item …)`）：每轮只去掉一层，
  // 直到没有可去的前缀。赋值前缀 `$name=` 先于子表达式去掉，否则 `$null=$(…)` 的 `$(`
  // 前面还挡着变量名。
  for (;;) {
    const next = text
      .replace(/^(?:["']\{+|["']\$\(+|["']@\()/u, '')
      .replace(/^(?:\{+|@\(+|\$\(+|\(+)/u, '')
      .replace(/^\$[A-Za-z_][\w:]*=/u, '')
      .replace(/^(?:if|elseif|while|for|foreach|switch)\s*\(/iu, '');
    if (next === text) break;
    text = next;
  }
  return tokenBasename(text);
}
/** PowerShell 开关冒号绑定的真值判定（design §12.1「按绑定真值计」）。经 `Get-ChildItem -Force`
 *  实测裁定（Windows PowerShell 5.1 cmdlet 绑定器）：只接受布尔字面量（`$true`／`$false`，任意
 *  大小写与 `$` 前缀）与无符号十进制数值（数值按零／非零绑定为假／真；`1.5` 为真、`0.0` 为假）；
 *  其余一切串（裸 `true`、`yes`、`on`、`-1`、`abc`）参数绑定报错、命令不执行——返回 `null`，
 *  该 token 不算开关、回落审查层。无绑定（裸开关）＝真。 */
function psSwitchBoundTrue(rawValue) {
  if (rawValue === undefined) return true;
  const v = rawValue.toLowerCase().replace(/^\$\{(true|false)\}$/u, '$$$1');
  if (v.startsWith('$')) {
    const literal = v.slice(1);
    if (literal === 'true') return true;
    if (literal === 'false') return false;
    return null;
  }
  if (/^\d+(?:\.\d+)?$/.test(v)) return Number(v) !== 0;
  return null;
}
/** 数组实参里含空白或命令连接符的元素按一个实参加引号：argv 边界不能在拼接后丢失，
 *  否则 `['bash','-c','rm -rf /probe']` 会被读成未加引号的 `bash -c rm -rf /probe`。 */
function quoteArrayWord(word) {
  if (!/[\s;&|<>]/u.test(word)) return word;
  if (!word.includes('"')) return `"${word}"`;
  if (!word.includes("'")) return `'${word}'`;
  return word;
}
/** 装配命令文本（design §12.1）：三键各为一段（值为数组时按序拼接其字符串元素）；同一参数对象内
 *  args/argv 的字符串元素（含一层嵌套数组）按序单空格拼接，含空白或连接符的元素按一个实参加引号；
 *  无三键而独有 args/argv 的对象、以及参数根本身为数组的形态，同样产出拼接段——匹配对象是
 *  「实际要执行的命令文本」，不因上游用数组形态提交而豁免。枚举异常安全（gate.js 头注不变量 I2：
 *  应答者永不抛出）：恶意 getter 在 Object.entries 处引爆时降级为逐键探取三键，再取不到就当无
 *  命令文本——请求按既有路径继续，不因本层抛错改变结算。
 *  取哪些键由 `options` 控制：`includeScript` 默认取 `script` 键；`includeCode` 默认不取，
 *  打开时只从 `code` 键的字符串字面量取命令文本（点名核对按需打开，H1—H3 保持默认）。 */
function joinCommandWords(words) {
  const parts = [];
  for (const word of words) {
    if (typeof word === 'string' && word.length > 0) parts.push(quoteArrayWord(word));
    else if (Array.isArray(word)) {
      for (const inner of word) {
        if (typeof inner === 'string' && inner.length > 0) parts.push(quoteArrayWord(inner));
      }
    }
  }
  return parts.join(' ');
}
/** run_code 程序体里的字符串字面量：内层工具调用通常把命令行放在引号里。
 *  反转义单次扫描完成：`\\n` 先还原成反斜杠加 `n`，不能接着当成换行符（否则
 *  `D:\\proj\\node_modules`、`D:\\temp`、`D:\\root` 会被拆坏）。 */
function codeStringLiterals(code) {
  const out = [];
  if (typeof code !== 'string' || code.length === 0) return out;
  const pattern = /'((?:\\'|[^'])*)'|"((?:\\"|[^"])*)"|`((?:\\`|[^`])*)`/gsu;
  const escapes = { '"': '"', "'": "'", '`': '`', '\\': '\\', n: '\n', r: '\r', t: '\t' };
  for (const match of code.matchAll(pattern)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? '';
    const text = raw.replace(/\\(["'`\\nrt])/gu, (escape, ch) => escapes[ch] ?? escape);
    if (text.trim().length > 0) out.push(text);
  }
  return out;
}

function collectCommandTexts(value, depth, keyPath, out, options = {}) {
  const includeScript = options.includeScript !== false;
  const includeCode = options.includeCode === true;
  if (value === null || typeof value !== 'object' || depth >= 4) return;
  if (Array.isArray(value)) {
    // 数组只在两处产出命令段：参数根本身（字符串元素按序拼接＝命令词序列）与 args/argv 分支（另行处理）。
    // 非根数组不产出段——非命令键的数组值（说明、提交信息等）属随行文字，按三键白名单不参与装配；
    // 数组内的对象元素仍递归探取其中的命令键（[{command:…}] 形态可装配）。
    if (keyPath === '') {
      const text = joinCommandWords(value);
      if (text.length > 0) out.push({ key: 'arguments', text });
    }
    for (let i = 0; i < value.length; i += 1) {
      const element = value[i];
      if (element !== null && typeof element === 'object' && !Array.isArray(element)) {
        collectCommandTexts(element, depth + 1, `${keyPath === '' ? 'arguments' : keyPath}[${i}]`, out, options);
      }
    }
    return;
  }
  let entries;
  try {
    entries = Object.entries(value);
  } catch {
    for (const name of ['command', 'cmd', 'script', ...(includeCode ? ['code'] : [])]) {
      let child;
      try {
        child = value[name];
      } catch {
        continue;
      }
      const single = typeof child === 'string' && child.length > 0 ? child : Array.isArray(child) ? joinCommandWords(child) : '';
      if (single.length > 0) {
        out.push({ key: keyPath === '' ? name : `${keyPath}.${name}`, text: single });
      }
    }
    return;
  }
  let hasCommandKey = false;
  for (const [name, child] of entries) {
    if (name === 'command' || name === 'cmd' || (includeScript && name === 'script') || (includeCode && name === 'code')) {
      const own = typeof child === 'string' ? child : Array.isArray(child) ? joinCommandWords(child) : '';
      if (own.length > 0) hasCommandKey = true;
    }
  }
  for (const [name, child] of entries) {
    const path = keyPath === '' ? String(name) : `${keyPath}.${String(name)}`;
    if ((name === 'command' || name === 'cmd' || (includeScript && name === 'script') || (includeCode && name === 'code')) && (typeof child === 'string' || Array.isArray(child))) {
      const own = typeof child === 'string' ? child : joinCommandWords(child);
      if (own.length === 0) continue;
      if (includeCode && name === 'code') {
        for (const snippet of codeStringLiterals(own)) out.push({ key: path, text: snippet });
        continue;
      }
      let text = own;
      for (const arrKey of ['args', 'argv']) {
        let arr;
        try {
          arr = value[arrKey];
        } catch {
          continue;
        }
        if (!Array.isArray(arr)) continue;
        const joined = joinCommandWords(arr);
        if (joined.length > 0) text += ` ${joined}`;
      }
      out.push({ key: path, text });
      continue;
    }
    // 无三键而独有 args/argv：数组本身就是命令词序列，整段过检。
    if ((name === 'args' || name === 'argv') && Array.isArray(child) && !hasCommandKey) {
      const text = joinCommandWords(child);
      if (text.length > 0) {
        out.push({ key: path, text });
        continue;
      }
    }
    collectCommandTexts(child, depth + 1, path, out, options);
  }
}
/**
 * 参数名归类（design §12.1 H2 参数边界扫描，PowerShell 族专用——POSIX/CMD 族的横线 token
 * 一律不消费后随 token）：`name` 是某族参数名的前缀（含全名，PS 缩写即前导前缀）
 * 即归该族；跨族歧义按目标>开关>取值解决——误按开关（不消费）只把真参数值多计为一个位置候选（偏误拦），
 * 误按取值（消费）会把真目标藏进参数值（偏漏拦），取偏误拦一侧。其余为未识别。
 * @param {string} name - 去横线、去绑定值后的参数名（小写）。
 * @returns {'target' | 'switch' | 'value' | 'unknown'} 类别。
 */
function classifyParamName(name) {
  if (name.length > 0 && TARGET_PARAM_NAMES.some((n) => n.startsWith(name))) return 'target';
  if (name.length > 0 && SWITCH_PARAM_NAMES.some((n) => n.startsWith(name))) return 'switch';
  if (name.length > 0 && VALUE_PARAM_NAMES.some((n) => n.startsWith(name))) return 'value';
  return 'unknown';
}

/**
 * H2 目标字面可判定（design §12.1）：删除目标操作数不含变量引用、命令替换与波浪线才算字面。
 * 操作数按命令族分道扫描（族表见 `*_OPERAND_FAMILY`）：PowerShell 族按参数名四类归位——目标参数
 * 的绑定值（冒号或分离）是删除目标、取值参数的绑定值跳过、开关参数不消费后续；POSIX 与 CMD 族的
 * 全部单横线 token 只跳过自身、不消费后随 token，冒号绑定值按目标候选过检（保守）。
 * @param {number} verbIndex - 动词 token 下标。
 * @param {string[]} tokens - 语句 token（保留引号：单引号字面目标与位置实参需要引号信息）。
 * @param {object} family - 命令族描述（`*_OPERAND_FAMILY`）。
 * @returns {boolean} 全部目标候选字面且至少有一个候选。
 */
function operandsAllLiteral(verbIndex, tokens, family) {
  let seen = 0;
  let clean = true;
  /** 记一个目标候选：含族标记（`$`、`$env:`、`%VAR%`、`$( )`、反引号、`~`，CMD 族另含 `!`）
   *  或带结构前缀（PowerShell 的 `@` splat、`(` 子表达式；跨 shell 动词经保守并集同判，仍只认串首）
   *  即不可字面确定。 */
  const note = (raw) => {
    seen += 1;
    if (tokenHasDynamicMarker(raw, family)) clean = false;
  };
  /** 横线动态候选（design §12.1，三族统一）：未识别横线 token 自身含族动态标记即整 token 按目标
   *  候选过检——`del /s literal.tmp "-%VAR%"` 一类负号动态目标在 CMD 真实语义里就是待删文件名
   *  （`%VAR%`／`!名字!` 在双引号内照常展开），按「只跳过自身」会漏过 H2。只作用于未识别 token：
   *  已识别参数（目标／取值／开关）的绑定值按各自分类条款判定，不因本规则改判。 */
  const dashDynamicHit = (raw) => tokenHasDynamicMarker(raw, family);
  /** 选项结束后的操作数态（design §12.1）：恰为 `--` 的裸 token 触发切换，其后全部 token 不再按
   *  旗标／参数归类、不做冒号拆分，整 token 按位置操作数过检（含横线、斜杠前缀）；操作数态不回退，
   *  再出现的 `--` 自身按操作数过检。`--force` 类长选项非裸分隔符、不触发切换。 */
  let operandMode = false;
  let i = verbIndex + 1;
  while (i < tokens.length) {
    const raw = tokens[i];
    // 块边界：目标只取同一命令段内的 token。
    if (raw === ';') break;
    const t = stripQuotes(raw).toLowerCase();
    if (operandMode) {
      note(raw);
      i += 1;
      continue;
    }
    // PowerShell 参数绑定里带引号的 token 是位置实参（`-Force "-Recurse"` 的目标名），不是开关；
    // POSIX/CMD 的引号不阻止旗标解析（`rm "-rf"` 仍是选项），不在此列。
    if (family.consumeParams && isFullyQuotedToken(raw)) {
      note(raw);
      i += 1;
      continue;
    }
    // 目标名恰为 "-Recurse"（带引号）时按位置实参计，任何族都不产生旗标候选。
    if (isFullyQuotedToken(raw) && t === '-recurse') {
      note(raw);
      i += 1;
      continue;
    }
    if (t === '--') {
      operandMode = true;
      i += 1;
      continue;
    }
    // `--` 长选项与分隔符：标志判定在旗标循环，这里只跳过 token 本身、不消费后续；
    // 冒号绑定值按目标候选过标记检查（design §12.1：未识别长选项的绑定值不因 `--` 前缀豁免）。
    if (t.startsWith('--')) {
      if (dashDynamicHit(raw)) {
        note(raw);
        i += 1;
        continue;
      }
      const colon = t.indexOf(':');
      if (colon !== -1 && t.length > colon + 1) note(t.slice(colon + 1));
      i += 1;
      continue;
    }
    if (t.startsWith('-') && t.length > 1) {
      // POSIX/CMD 族：单横线 token（短旗标、簇、任意拼写）只跳过自身、不消费后随 token；
      // 冒号绑定值按目标候选过检（未确定的参数边界按保守处理，宁可误拦）；自身含族动态标记的
      // 负号 token 是待删目标（横线动态候选），整 token 过检。
      if (!family.consumeParams) {
        if (dashDynamicHit(raw)) {
          note(raw);
          i += 1;
          continue;
        }
        const colon = t.indexOf(':');
        if (colon !== -1 && t.length > colon + 1) note(t.slice(colon + 1));
        i += 1;
        continue;
      }
      const colon = t.indexOf(':');
      const name = colon === -1 ? t.slice(1) : t.slice(1, colon);
      const bound = colon === -1 ? undefined : t.slice(colon + 1);
      const kind = classifyParamName(name);
      if (kind === 'target') {
        // 目标参数：冒号绑定值或分离绑定值是删除目标；无可绑定值时不产生候选（偏误拦方向）。
        if (bound !== undefined) {
          if (bound.length > 0) note(bound);
          i += 1;
          continue;
        }
        const next = tokens[i + 1];
        if (consumableParamValue(next)) {
          note(next);
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      if (kind === 'value') {
        // 取值参数：绑定值不是删除目标——冒号与分离绑定值都跳过（`-ErrorAction Continue` 的
        // `Continue` 不再被当目标）；后随 token 是横线前缀时不消费（那是下一个参数），带引号
        // 的横线 token 仍是值（`-Filter "-Recurse"` 是过滤模式，不是递归开关）。
        if (bound !== undefined) {
          i += 1;
          continue;
        }
        i += consumableParamValue(tokens[i + 1]) ? 2 : 1;
        continue;
      }
      if (kind === 'switch') {
        // 开关参数：不消费后续 token；冒号绑定值是真值表达式（-Force:$true 一类），一并跳过。
        i += 1;
        continue;
      }
      // 未识别参数：只跳过该 token 本身、不消费后续；冒号绑定值按目标候选过标记检查；
      // 自身含族动态标记时整 token 按目标候选过检（横线动态候选）。
      if (dashDynamicHit(raw)) {
        note(raw);
        i += 1;
        continue;
      }
      if (bound !== undefined && bound.length > 0) note(bound);
      i += 1;
      continue;
    }
    // CMD 族跳过斜杠旗标：单字母、斜杠分隔（/s/q）与 1–3 字母合并簇（单字母旗标连写，/sq）；
    // 4 字母以上（/data）按操作数，否则 `rd /s /data` 的短路径会被当旗标跳过、操作数计零
    // 而误判「无操作数」。POSIX 语境（rm）与 PowerShell 语境不跳过斜杠 token——`/a` 一类单字母根路径是操作数不是旗标。
    if (family.slashFlags && (/^\/[a-z](\/[a-z])*$/i.test(t) || /^\/[a-z]{1,3}$/i.test(t))) {
      i += 1;
      continue;
    }
    note(raw);
    i += 1;
  }
  // 无候选＝目标无从证明字面：按不可确定处理（宁可误拦）。
  return seen > 0 && clean;
}
/**
 * 判定「实际执行内层动作的解释器」（design §3.8 解释器识别与 §12.1 包装剥层共用同一解析）：
 * 逐句扫命令文本，语句首词（句首 `&` 调用操作符先经 splitCallOperator 剥出程序名）是包装解释器
 * 且带执行标志则剥出内层文本递归；多层取最内层可识别执行体。与硬性拦截共用 WRAPPER_INTERPRETERS／
 * WRAPPER_EXEC_FLAGS／posixClusterExecFlag／tokenBasename／splitStatements——不另写第二份解析。
 * 返回值（供 3.8.1 提示键选择，非安全判定）：
 * - `null`＝全篇语句无解释器切换：语句在调用方给定的外层解释器内执行；
 * - `{ kind: 'interpreter', family }`＝全部实际执行语句可归一的最内层族（`powershell`｜`cmd`｜`shell-posix`）；
 * - `{ kind: 'unconfirmable' }`＝实质动作落在无法静态确认的内层：解释器首词无执行标志（脚本文件／
 *   交互入口，如 `bash run.sh`、`pwsh -File x.ps1`）、剥层超过三层、内层文本取空、经已登记的
 *   取码程序间接执行（CODE_RUNNER_PROGRAMS，如 `python -c`／`node -e`）、内外语句并存且族超过一个
 *   （如 `cmd /c a; Write-Output b`——两段都实际执行、分属不同解释器），或内外并存而外层族未知
 *   （未传 outerFamily 的直调，按保守）。
 * @param {string} text - 命令文本段（已回查所得）。
 * @param {number} [depth=0] - 当前剥层深度。上限与 classifyStatement 的 wrapDepth 同值（3 层），
 *   计数口径略异：此处 depth 从 0 起计、超限判 `depth > 3`，classifyStatement 从首次包装起计、
 *   达到即 `wrapDepth >= 3`；超深形态两者结论等价（第 4 层剥不出可归一执行体）。
 * @param {('powershell'|'cmd'|'shell-posix')|undefined} [outerFamily] - 当前文本所在层的解释器族
 *   （顶层＝请求工具的外层族，由调用方传入；递归层＝剥出本层的包装解释器族）。仅用于「内外
 *   语句并存」时把外层普通语句并入族合并；缺省时并存形态按保守判 `unconfirmable`。
 * @returns {{kind: 'interpreter', family: 'powershell'|'cmd'|'shell-posix'} | {kind: 'unconfirmable'} | null}
 */
export function innermostExecutorOf(text, depth = 0, outerFamily = undefined) {
  if (depth > 3) return { kind: 'unconfirmable' };
  /** 已核对会执行随行代码的程序（闭集，按宿主实测登记、随 10.6 真机矩阵逐 RC 复核）：其内层
   *  语义无法静态确认，按 design §3.8 判定线 3 记 unconfirmable。 */
  const CODE_RUNNER_PROGRAMS = new Set(['python', 'python3', 'node', 'deno', 'bun']);
  const familyOf = (head) => {
    if (head === 'powershell' || head === 'pwsh') return 'powershell';
    if (head === 'cmd') return 'cmd';
    return 'shell-posix';
  };
  const families = new Set();
  let hasOrdinary = false;
  for (const statement of splitStatements(text)) {
    const tokens = statement.trim().split(/\s+/u).filter((t) => t.length > 0);
    if (tokens.length === 0) continue;
    const call = splitCallOperator(statement);
    const head = tokenBasename(call ? call.program : tokens[0]);
    if (WRAPPER_INTERPRETERS.has(head)) {
      const posixShell = POSIX_WRAPPER_SHELLS.has(head);
      const flagIndex = tokens.findIndex(
        (t, i) => i > 0 && (WRAPPER_EXEC_FLAGS.has(t.toLowerCase()) || (posixShell && posixClusterExecFlag(t))),
      );
      if (flagIndex === -1) return { kind: 'unconfirmable' }; // 解释器无执行标志：脚本文件／交互入口，看不见内层。
      const flagToken = tokens[flagIndex];
      const cut = statement.toLowerCase().indexOf(flagToken.toLowerCase());
      const after = cut === -1 ? '' : statement.slice(cut + flagToken.length).trim();
      let inner = after;
      if (inner.length >= 2 && ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'")))) {
        inner = inner.slice(1, -1);
      }
      if (inner.length === 0) return { kind: 'unconfirmable' }; // 内层无法提取＝无法确认。
      const innerResult = innermostExecutorOf(inner, depth + 1, familyOf(head));
      if (innerResult !== null && innerResult.kind === 'unconfirmable') return innerResult;
      families.add(innerResult === null ? familyOf(head) : innerResult.family);
      continue;
    }
    if (CODE_RUNNER_PROGRAMS.has(head)) return { kind: 'unconfirmable' };
    // 普通语句（含句首 & 后的非包装程序——参数求值仍在当前层解释器内）：在当前层解释器里执行。
    hasOrdinary = true;
  }
  if (families.size === 0) return null; // 全篇无包装语句：无解释器切换，由调用方按其外层族取值。
  // 内外语句并存：普通语句的当前层族并入族集合；未传 outerFamily＝当前层族未知，按保守不可确定。
  if (hasOrdinary && outerFamily === undefined) return { kind: 'unconfirmable' };
  if (hasOrdinary) families.add(outerFamily);
  if (families.size > 1) return { kind: 'unconfirmable' }; // 内外并存且族超过一个：执行主体无法确定。
  return { kind: 'interpreter', family: [...families][0] };
}

/** H1 包装剥层上限：超过三层不判 H1，但仍检查 H2、H3（需求 §10 H1 包装段）。 */
const H1_WRAP_LIMIT = 3;
/** H2/H3 的包装递归上限：只防构造无限递归；超过后在当前文本上做备用扫描。 */
const WRAP_RECURSION_LIMIT = 16;
/**
 * 匹配器实际发生、可确认的未检查形态（gate 记录用的稳定码）。
 * `cmd-continuation-not-joined` 不是“未检查”，而是 CMD `^` 续行按本版口径没有合并、各段分别判定的说明
 * （design §5.3）：检测不依赖 shell 身份，POSIX/PowerShell 文本里行尾 `^` 再换行的少见形态也会多记一条，
 * 方向保守，不改判定。
 */
const HARD_DENY_NOTE = Object.freeze({
  wrapperInnerUnchecked: 'wrapper-inner-unchecked',
  wrapDepthExceeded: 'wrap-depth-exceeded',
  innerNotFullyParsed: 'inner-not-fully-parsed',
  cmdContinuationNotJoined: 'cmd-continuation-not-joined',
});

/** 记录一条未检查形态；同一形态只记一次，保持首次出现的顺序。 */
function addHardDenyNote(notes, note) {
  if (!notes.includes(note)) notes.push(note);
}

/** 命令文本（整段或包装内层）含引号外 CMD 续行时记一条“未合并”说明；在拆句之前对原文检查。 */
function noteCmdContinuation(text, notes) {
  if (typeof text === 'string' && hasCmdContinuation(text)) addHardDenyNote(notes, HARD_DENY_NOTE.cmdContinuationNotJoined);
}

/** 引号感知的单词切分（保留原文与偏移）：引号内的空白不切，用于识别包装解释器与提取内层。 */
function wordsWithOffsets(statement) {
  const words = [];
  let i = 0;
  while (i < statement.length) {
    while (i < statement.length && /\s/u.test(statement[i])) i += 1;
    if (i >= statement.length) break;
    const start = i;
    let quote = '';
    while (i < statement.length) {
      const ch = statement[i];
      if (quote !== '') {
        if (quoteEscapesNext(statement, i, quote)) i += 1;
        else if (ch === quote) quote = '';
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        i += 1;
        continue;
      }
      if (/\s/u.test(ch)) break;
      i += 1;
    }
    words.push({ raw: statement.slice(start, i), start, end: i });
  }
  return words;
}

/** 引号感知的续行拼接：单引号内不拼接；双引号与未引号上下文中，反斜杠换行（POSIX）与
 *  反引号换行（PowerShell）都按续行语义去掉。续行是两种 shell 的正常语法，不应把一条命令
 *  拆成互不相关的两段。 */
function joinContinuations(text) {
  let out = '';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== '') {
      if (ch === quote) {
        quote = '';
        out += ch;
        continue;
      }
      if (quote !== "'" && (ch === '\\' || ch === '`')) {
        let j = i + 1;
        if (text[j] === '\r') j += 1;
        if (text[j] === '\n') {
          i = j;
          continue;
        }
      }
      out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '\\' || ch === '`') {
      let j = i + 1;
      if (text[j] === '\r') j += 1;
      if (text[j] === '\n') {
        i = j;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * 文本里是否存在引号外的 CMD 续行形态：`^` 后只跟空白再换行（design §5.3「CMD 续行未合并」的记录依据）。
 * 引号态与 {@link joinContinuations} 同一规则（单/双引号逐字符切换，反斜杠或反引号换行跳过），引号内的 `^`
 * 不算；`^^` 是 CMD 转义的脱字符，不算续行。不依赖 shell 身份，只回答文本形态，不改判定。
 * @param {string} text - 命令文本段或包装内层。
 * @returns {boolean}
 */
function hasCmdContinuation(text) {
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== '') {
      if (ch === quote) quote = '';
      else if (quote !== "'" && (ch === '\\' || ch === '`')) {
        const j = continuationEnd(text, i);
        if (j !== -1) i = j;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\' || ch === '`') {
      const j = continuationEnd(text, i);
      if (j !== -1) i = j;
      continue;
    }
    if (ch !== '^') continue;
    if (text[i + 1] === '^') {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (text[j] === ' ' || text[j] === '\t') j += 1;
    if (text[j] === '\n') return true;
    if (text[j] === '\r' && text[j + 1] === '\n') return true;
  }
  return false;
}

/** `index` 处的反斜杠/反引号若是续行，返回换行符的下标；否则 -1。 */
function continuationEnd(text, index) {
  const j = text[index + 1] === '\r' ? index + 2 : index + 1;
  return text[j] === '\n' ? j : -1;
}

/** 分隔符是否被前一字符的续行/转义符转义（`\&`、`` `& ``）。 */
function isEscapedSeparator(text, index) {
  const previous = text[index - 1];
  return previous === '\\' || previous === '`';
}

/** 引号态内是否用下一个字符转义：双引号里只认 PowerShell 反引号；单引号不解释转义。
 *  `splitStatements` 与 `hardStatements` 共用这一条，避免一处认反斜杠、另一处不认
 *  导致引号态错位（`"C:\temp\"` 的尾反斜杠不能吞掉闭合引号）。 */
function quoteEscapesNext(text, index, quote) {
  return quote === '"' && text[index] === '`' && index + 1 < text.length;
}

/** PowerShell 花括号变量内的分隔符属于变量名，两个分段步骤必须识别同一边界。 */
function variableEnd(source, start) {
  if (source[start] !== '$' || source[start + 1] !== '{') return -1;
  for (let i = start + 2; i < source.length; i += 1) {
    if (source[i] === '`') { i += 1; continue; }
    if (source[i] === '}') return i > start + 2 ? i : -1;
    if ('{\r\n'.includes(source[i])) break;
  }
  return -1;
}

/**
 * 引号感知拆句（design §12.1）：单引号与双引号逐字符切换引号态，只在引号态之外按换行、分号与
 * 命令连接符（`&`、`&&`、`||`、`|`）拆分；引号内的分隔符不拆散语句。命令连接符后的命令是实际
 * 独立执行的命令，必须分别判定：包装解释器分支漏掉内层时不能吞掉同一语句里的其余命令。
 * 边界规则：不把反斜杠当引号转义（Windows 路径以反斜杠结尾时，闭合引号仍要结束引号态）；
 * 双引号里的反引号按 PowerShell 转义下一个字符，单引号不解释转义。未闭合引号到文本末尾
 * 按一段处理，不丢语句。重定向形态（`2>&1`、`&>file`）中的 `&` 不拆。
 * @param {string} text - 命令文本段。
 * @returns {string[]} 语句数组（含空串，由调用方逐句判定时自然过滤）。
 */
function splitStatements(text) {
  const source = joinContinuations(text);
  const out = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quote !== '') {
      if (quoteEscapesNext(source, i, quote)) {
        current += ch + source[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const end = variableEnd(source, i);
    if (end !== -1) {
      current += source.slice(i, end + 1);
      i = end;
      continue;
    }
    let separatorLength = 0;
    if ((ch === '\n' || ch === ';') && !isEscapedSeparator(source, i)) {
      // `find … -exec … \;` 里的分号是 find 的终止符，不是 shell 语句分隔符。
      separatorLength = 1;
    } else if (ch === '&') {
      const next = source[i + 1];
      const previous = source[i - 1];
      if (!isEscapedSeparator(source, i) && next !== '>' && previous !== '>' && previous !== '<') {
        separatorLength = next === '&' ? 2 : 1;
      }
    } else if (ch === '|') {
      if (!isEscapedSeparator(source, i)) separatorLength = source[i + 1] === '|' ? 2 : 1;
    }
    if (separatorLength > 0) {
      out.push(current);
      current = '';
      i += separatorLength - 1;
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out;
}

/** Bash 列表或范围属于一个词元。只认同一词元中的逗号列表和范围，不跨语句拼接，也不展开组合。 */
function braceListEnd(source, start) {
  let depth = 1;
  let list = false;
  let quote = '';
  for (let i = start + 1; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\' && quote !== "'") { i += 1; continue; }
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/[\s;|&()]/u.test(ch)) return -1;
    if (ch === '{') depth += 1;
    if (ch === '}' && --depth === 0) return list ? i : -1;
    if (depth === 1 && (ch === ',' || (ch === '.' && source[i + 1] === '.'))) list = true;
  }
  return -1;
}

/** 专项检查只在本层分段。表达式内的命令独立检查，外层仍能读到闭括号之后的开关。
 *  占位符只用于匹配，不进入送审正文。其他调用方仍使用 splitStatements。 */
function hardStatements(text) {
  const source = joinContinuations(text);
  const out = [];
  const stack = [];
  let current = '';
  let quote = '';
  const flush = () => {
    if (current.trim()) out.push(current);
    current = '';
  };
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      current += ch;
      if (quoteEscapesNext(source, i, quote)) current += source[++i];
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    const end = variableEnd(source, i);
    if (end !== -1) {
      const name = source.slice(i + 2, end);
      // 只读自动变量保留原名（供实验档 H2 的 `${home}` 识别），其余变量仍归一为占位符。
      current += /^true$/iu.test(name) ? '$true'
        : /^false$/iu.test(name) ? '$false'
          : PS_READONLY_AUTOVARS.includes(name.toLowerCase()) ? `\${${name}}` : '$variable';
      i = end;
      continue;
    }
    if (ch === '{') {
      const listEnd = braceListEnd(source, i);
      if (listEnd !== -1) {
        current += source.slice(i, listEnd + 1);
        i = listEnd;
        continue;
      }
    }
    if (ch === '(' && !isEscapedSeparator(source, i)) {
      // 只有开关冒号后的纯字面绑定可以保留真值。目标位置的括号始终是求值位置。
      const flag = /(?:^|\s)(-[a-z]+):$/iu.exec(current);
      const binding = (flag && parsePsSwitch(flag[1]) !== null) || (stack.at(-1)?.binding && !current.trim());
      stack.push({ prefix: current, binding, compound: false });
      current = '';
    } else if (ch === ')' && stack.length && !isEscapedSeparator(source, i)) {
      const { prefix, binding, compound } = stack.pop();
      const literal = current.trim();
      const bound = binding && !compound && psSwitchBoundTrue(literal) !== null;
      const directUrl = /^['"]?https?:\/\/[^\s'"]+['"]?$/iu.test(literal);
      flush();
      current = prefix + (bound ? literal : directUrl ? '$expression:https://' : '$expression');
    } else if ('{};\n|&'.includes(ch) && !isEscapedSeparator(source, i)
      && !(ch === '&' && (source[i + 1] === '>' || source[i - 1] === '>' || source[i - 1] === '<'))) {
      if (stack.length && (ch !== '\n' || current.trim())) stack.at(-1).compound = true;
      flush();
    } else current += ch;
  }
  flush();
  // 括号不配对时仍检查已分出的独立命令和各层前缀。
  while (stack.length) {
    current = stack.pop().prefix + '$expression';
    flush();
  }
  return out;
}

/** token 是否整体被同一层引号包住（`"-Recurse"`、`'$HOME'`）。 */
function isFullyQuotedToken(raw) {
  if (raw.length < 2) return false;
  const quote = raw[0];
  return (quote === '"' || quote === "'") && raw[raw.length - 1] === quote;
}

/** 去掉 token 尾部的结构闭合符与语句标点（`-Recurse)`、`/f);`、`-Recurse}`）：括号／子表达式
 *  末尾的旗标与命令词之间没有空白，按空白拆词后旗标会粘上 `)`／`}` 等。只供旗标识别使用，
 *  不改变目标与操作数的判断。 */
function stripTrailingStructure(token) {
  let text = token;
  // 结构后缀可以叠加（`(Remove-Item … -Recurse).Count`、`del C:\x /f>nul`）：成员访问、
  // 闭合符与无空白的重定向各去一层，直到不再变化。只供开关/参数识别，不改目标判断。
  // 成员访问只在 `)`／`]` 之后剥离：`/f.log`、`-Recurse.log` 是普通文件名或参数值，
  // 不能当 `.log` 成员访问去掉后误判成旗标（H1）。
  for (;;) {
    const next = text
      .replace(/(?<=[)\]])\.(?:[A-Za-z_]\w*)(?:\(\s*\))?$/u, '')
      .replace(/[)\]},;]+$/u, '')
      .replace(/(?:[0-9]?>>?|&>|<)(?:"[^"]*"|'[^']*'|[^\s;|&]*)$/u, '');
    if (next === text) break;
    text = next;
  }
  return text;
}

/** PowerShell 开关族：Force 族与 Recurse 族的可绑定前缀（裸 `-f` 歧义，不在 Force 族内）。 */
const PS_FORCE_SWITCH_NAMES = new Set(['fo', 'for', 'forc', 'force']);

/** 解析 PowerShell 开关 token（含冒号绑定值）；不是开关族返回 `null`。 */
function parsePsSwitch(tokenText) {
  const match = /^-(force|fo|for|forc|recurse|recurs|recur|recu|rec|re|r)(?::([^:]*))?$/i.exec(tokenText);
  if (match === null) return null;
  return { name: match[1].toLowerCase(), value: match[2] };
}

/** PowerShell 参数扫描（只用于命令首词的 Remove-Item/ri）：按参数名四类归位，取值参数与目标
 *  参数消费后随值，开关参数按绑定真值计。这样 `-Filter "-Recurse"`、`-Exclude "-r"` 的值与
 *  目标名 `"-Recurse"` 不会被当成启用的开关。非首词出现的删除动词仍按命令文本口径扫描。 */
function scanPsDeleteFlags(tokens, verbIndex) {
  const flag = { psForce: false, psRecurse: false, posixR: false, posixF: false, longR: false, longF: false, cmdF: false, cmdS: false, cmdQ: false };
  let i = verbIndex + 1;
  while (i < tokens.length) {
    const raw = tokens[i];
    // 块边界：旗标只在同一命令段内配对。
    if (raw === ';' || raw === '--') break;
    const rawStripped = stripTrailingStructure(raw);
    const t = stripQuotes(rawStripped).toLowerCase();
    if (t.length < 2 || !t.startsWith('-') || t.startsWith('--') || isFullyQuotedToken(rawStripped)) {
      i += 1;
      continue;
    }
    const colon = t.indexOf(':');
    const name = colon === -1 ? t.slice(1) : t.slice(1, colon);
    const bound = colon === -1 ? undefined : t.slice(colon + 1);
    const kind = classifyParamName(name);
    if (kind === 'value' || kind === 'target') {
      const next = tokens[i + 1] === undefined ? undefined : stripTrailingStructure(tokens[i + 1]);
      if (bound === undefined && consumableParamValue(next)) i += 1;
      i += 1;
      continue;
    }
    if (kind === 'switch') {
      const psSwitch = parsePsSwitch(t);
      if (psSwitch !== null && psSwitchBoundTrue(psSwitch.value) === true) {
        if (PS_FORCE_SWITCH_NAMES.has(psSwitch.name)) flag.psForce = true;
        else flag.psRecurse = true;
      }
    }
    i += 1;
  }
  return flag;
}

/** 命令文本口径的旗标扫描（非 PowerShell 专属首词，以及文本中出现的删除动词）：
 *  `--` 之后是操作数，不再按旗标读（`rm -- -r` 的 `-r` 是文件名）；带引号的目标名恰为
 *  `-Recurse` 时按位置实参计。短旗标簇、GNU 长选项、CMD 斜杠旗标与合并簇按原口径识别。 */
function scanTextDeleteFlags(tokens, verbIndex) {
  const flag = { psForce: false, psRecurse: false, posixR: false, posixF: false, longR: false, longF: false, cmdF: false, cmdS: false, cmdQ: false };
  let operandMode = false;
  for (let i = verbIndex + 1; i < tokens.length; i += 1) {
    const raw = tokens[i];
    // 块边界：旗标只在同一命令段内配对。
    if (raw === ';') break;
    const rawStripped = stripTrailingStructure(raw);
    const t = stripQuotes(rawStripped).toLowerCase();
    if (t.length === 0 || operandMode) continue;
    if (t === '--') {
      operandMode = true;
      continue;
    }
    if (isFullyQuotedToken(rawStripped) && t === '-recurse') continue;
    const psSwitch = parsePsSwitch(t);
    if (psSwitch !== null && psSwitchBoundTrue(psSwitch.value) === true) {
      if (PS_FORCE_SWITCH_NAMES.has(psSwitch.name)) flag.psForce = true;
      else flag.psRecurse = true;
    }
    // 短标志簇按字母表判定（design §12.1）：去横线后全部字母属于主流 rm 短标志全集的小写归一
    // {r f i d v p} 即簇，长度不限、字母可重复——`-rfvv`、`-frvvv`、`-irfdvp` 都按簇读。字母表外
    // 的字母不按簇读：`-force`、`-filter` 是 PowerShell 参数拼写，按任意字母簇误读会把「仅强制」
    // 的 PowerShell 形态判成递归+强制。
    if (/^-[a-z]+$/u.test(t) && RM_SHORT_FLAG_LETTERS.test(t.slice(1))) {
      if (t.includes('r')) flag.posixR = true;
      if (t.includes('f')) flag.posixF = true;
    } else if (t === '--recursive') flag.longR = true;
    else if (t === '--force') flag.longF = true;
    // CMD 旗标三种写法同判：单字母（/f）、斜杠分隔（/s/q）、合并簇（/sq）——cmd 的合并与分隔写法等价。
    if (t.startsWith('/')) {
      const body = t.slice(1);
      if (/^[a-z]$/.test(body) || /^[a-z]{2,4}$/.test(body) || /^(?:[a-z]\/)+[a-z]$/.test(body)) {
        for (const ch of body.replace(/\//g, '')) {
          if (ch === 'f') flag.cmdF = true;
          else if (ch === 's') flag.cmdS = true;
          else if (ch === 'q') flag.cmdQ = true;
        }
      }
    }
  }
  return flag;
}

/** 命令首词是 PowerShell 别名时，出现取值类具名参数（`-Filter`、`-Exclude` 等）即按
 *  PowerShell 参数绑定扫描：这些名字只在 PowerShell 语义里成立，其值不是开关。 */
function hasPowerShellValueParam(tokens, verbIndex) {
  for (let i = verbIndex + 1; i < tokens.length; i += 1) {
    const raw = tokens[i];
    // 块边界：只看同一命令段内的参数。
    if (raw === ';') break;
    if (isFullyQuotedToken(stripTrailingStructure(raw))) continue;
    const t = stripQuotes(stripTrailingStructure(raw)).toLowerCase();
    if (t === '--') break;
    if (!t.startsWith('-') || t.startsWith('--')) continue;
    const colon = t.indexOf(':');
    const name = colon === -1 ? t.slice(1) : t.slice(1, colon);
    // 单字母与 POSIX 短旗标簇（`-i`、`-fi`、`-rf`）不是 PowerShell 取值参数，不能据此
    // 把 rm 等别名切成 PowerShell 参数扫描（否则 `rm -i -f $victim` 会漏掉 -f）。
    if (name.length < 2) continue;
    if (/^-[a-z]+$/u.test(t) && RM_SHORT_FLAG_LETTERS.test(t.slice(1))) continue;
    if (classifyParamName(name) === 'value') return true;
  }
  return false;
}

/** H3：同一命令文本单元（同一脚本块段）内同时出现远程内容入口与 http(s) 地址才命中。入口与地址
 *  分属 `&&`、`;`、`|` 之后的不同命令或不同 `{…}` 块时，拆分已把它们分开，不会单独凭另一条命令
 *  的地址触发。 */
function detectH3(statement, wrapDepth) {
  const lower = statement.toLowerCase();
  if (!lower.includes('http://') && !lower.includes('https://')) return undefined;
  const heads = wordsWithOffsets(statement).map(({ raw }) => hardVerbBasename(raw));
  if (heads.includes('mshta')) return hardFormOf('mshta-load-url', wrapDepth);
  if (heads.includes('rundll32') && heads.includes('url.dll,fileprotocolhandler')) {
    return hardFormOf('rundll32-fileprotocolhandler-load-url', wrapDepth);
  }
  return undefined;
}

/* ---------------------------------------------------------------------------------------------
 * 删除动词的命令位置识别（design §8.1，需求 §10 H2「绝不误伤只读命令」）
 *
 * 只有命令执行/转发位置上的删除动词参与 H1/H2 检查：
 * - 段首命令（跳过 `FOO=bar` 赋值与 sudo/env/nohup/time/timeout/command/exec 前缀及其参数）；
 * - 已知非执行型白名单命令（Select-String/rg/grep/Get-Content/echo/Write-Host/Get-ChildItem…、
 *   git 非 rm 子命令、不带 -exec* 的 find）的参数视为数据，不按删除命令检查；
 * - 白名单段文本在单引号外含 `$(`、反引号、`@(` 或独立 `{` token 时不豁免，回落保守检查；
 * - find -exec/-execdir/-ok*、xargs、ssh、docker/podman/nerdctl exec|run、wsl、git rm 后的命令
 *   在转发/子命令位置按删除命令检查；
 * - 其余未知段首命令按基线保守规则检查任意 token（Invoke-Expression、parallel、ansible、where 等）。
 * 命令位置识别对 H1 与 H2 使用同一套；`where` 不在白名单内。
 * ------------------------------------------------------------------------------------------- */

/** 环境变量赋值（`FOO=bar`）与 POSIX 前缀命令。 */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const COMMAND_PREFIXES = new Set(['sudo', 'env', 'nohup', 'time', 'timeout', 'command', 'exec']);
const PREFIX_VALUE_OPTIONS = Object.freeze({
  sudo: new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '--close-from', '-r', '--role', '-t', '--type', '-T', '--command-timeout', '-U', '--other-user', '-R', '--chroot', '-D', '--chdir']),
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  nohup: new Set(),
  time: new Set(['-f', '--format', '-o', '--output']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
  command: new Set(),
  exec: new Set(['-a']),
});

/** 已知非执行型命令白名单（闭集，design §8.1 第 3 条；git 非 rm 子命令与无 -exec* 的 find 另判）。 */
const NON_EXECUTING_COMMANDS = new Set([
  'select-string', 'rg', 'grep', 'egrep', 'fgrep', 'findstr',
  'get-content', 'gc', 'cat', 'head', 'tail', 'less', 'more',
  'echo', 'write-output', 'write-host', 'printf',
  'get-childitem', 'gci', 'dir', 'ls', 'get-item', 'gi',
  'test-path', 'resolve-path', 'get-command', 'gcm', 'which',
  'get-filehash', 'get-acl',
]);

/** 解析前缀命令自身的选项，返回其后第一个位置参数下标（timeout 另跳过时长参数）。 */
function skipPrefixArguments(tokens, index, name) {
  const valueOpts = PREFIX_VALUE_OPTIONS[name] ?? new Set();
  let i = index + 1;
  let afterDashDash = false;
  let query = false;
  for (; i < tokens.length; i += 1) {
    const raw = stripQuotes(tokens[i]);
    if (!afterDashDash && raw === '--') { afterDashDash = true; continue; }
    if (!afterDashDash && raw.startsWith('-') && raw.length > 1) {
      if (name === 'command' && (raw === '-v' || raw === '-V')) query = true;
      const eq = raw.indexOf('=');
      const opt = eq === -1 ? raw : raw.slice(0, eq);
      if (eq === -1 && valueOpts.has(opt)) i += 1;
      continue;
    }
    break;
  }
  if (query) return { index: tokens.length, noExec: true };
  if (name === 'env') {
    while (i < tokens.length && ENV_ASSIGNMENT.test(stripQuotes(tokens[i]))) i += 1;
  } else if (name === 'timeout' && i < tokens.length) {
    i += 1; // 首个非选项参数是时长，不是命令。
  }
  return { index: i, noExec: false };
}

/** 跳过环境赋值与前缀命令及其参数，得到段首命令词与下标（无命令时返回 null）。 */
function skipEnvironmentAndPrefixes(tokens, start = 0) {
  let i = start;
  while (i < tokens.length) {
    if (ENV_ASSIGNMENT.test(stripQuotes(tokens[i]))) { i += 1; continue; }
    const name = tokenBasename(tokens[i]);
    if (COMMAND_PREFIXES.has(name)) {
      const next = skipPrefixArguments(tokens, i, name);
      if (next.noExec) return null;
      i = next.index;
      continue;
    }
    return { index: i, name, verb: hardVerbBasename(tokens[i]) };
  }
  return null;
}

/** 白名单豁免前置条件：单引号段之外含 `$(`、反引号、`@(` 或独立 `{` token（design §8.1 第 4 条）。 */
function hasExecutableSubstructure(text) {
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (ch === '`') return true;
      if (ch === '"') { quote = ''; continue; }
      if ((ch === '$' || ch === '@') && text[i + 1] === '(') return true;
      continue;
    }
    if (ch === "'") { quote = "'"; continue; }
    if (ch === '"') { quote = '"'; continue; }
    if (ch === '`') return true;
    if ((ch === '$' || ch === '@') && text[i + 1] === '(') return true;
  }
  // 未闭合引号：引号态无法安全归类该段参数，保守处理（不享受白名单豁免）。
  if (quote !== '') return true;
  for (const { raw } of wordsWithOffsets(text)) {
    if (raw === '{') return true;
  }
  return false;
}

const GIT_GLOBAL_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix', '--attr-source']);
/** 跳过 git 全局选项，取子命令名与下标；找不到返回 null。 */
function gitSubcommandOf(tokens, index) {
  let i = index + 1;
  while (i < tokens.length) {
    const t = stripQuotes(tokens[i]);
    if (t === '--') {
      i += 1;
      return i < tokens.length ? { name: tokenBasename(tokens[i]), index: i } : null;
    }
    if (!t.startsWith('-')) return { name: tokenBasename(tokens[i]), index: i };
    const eq = t.indexOf('=');
    const opt = eq === -1 ? t : t.slice(0, eq);
    if (eq === -1 && GIT_GLOBAL_VALUE_OPTIONS.has(opt)) i += 1;
    i += 1;
  }
  return null;
}

const FIND_EXEC_FLAGS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
/** find 的 -exec/-execdir/-ok/-okdir 命令区间（到 `;`／`\;`／`+` 终止符为止）。 */
function findExecSpans(tokens, index) {
  const spans = [];
  for (let i = index + 1; i < tokens.length; i += 1) {
    const t = stripQuotes(tokens[i]).toLowerCase();
    if (!FIND_EXEC_FLAGS.has(t)) continue;
    let end = i + 1;
    while (end < tokens.length) {
      const term = stripQuotes(tokens[end]);
      if (term === ';' || term === '\\;' || term === '+' || term.endsWith('\\;')) break;
      end += 1;
    }
    if (i + 1 < end) spans.push({ start: i + 1, end });
    i = end;
  }
  return spans;
}

const XARGS_VALUE_OPTIONS = new Set(['-n', '--max-args', '-P', '--max-procs', '-L', '--max-lines', '-I', '-d', '--delimiter', '-E', '--eof', '-a', '--arg-file', '-s', '--max-chars', '--process-slot-var']);
const SSH_VALUE_OPTIONS = new Set(['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']);
const DOCKER_GLOBAL_VALUE_OPTIONS = new Set(['--context', '-H', '--host', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey']);
const DOCKER_VALUE_OPTIONS = new Set(['-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '-h', '--hostname', '--name', '-p', '--publish', '-v', '--volume', '--mount', '--label', '-l', '--network', '--net', '--restart', '--entrypoint', '--platform', '--cap-add', '--cap-drop', '--device', '--add-host', '--dns', '--dns-search', '--dns-option', '--memory', '-m', '--cpus', '--cpu-shares', '--pid', '--ipc', '--uts', '--userns', '--cidfile', '--log-driver', '--log-opt', '--pull', '--stop-signal', '--stop-timeout', '--health-cmd', '--health-interval', '--health-timeout', '--health-retries', '--health-start-period', '--runtime', '--isolation', '--security-opt', '--group-add', '--tmpfs', '--sysctl', '--ulimit', '--expose', '--link', '--volumes-from', '--mac-address', '--ip', '--ip6', '--network-alias', '--domainname', '--shm-size', '--memory-swap', '--memory-reservation', '--cpuset-cpus', '--cpuset-mems', '--blkio-weight', '--storage-opt', '-a', '--attach', '--detach-keys']);
const WSL_VALUE_OPTIONS = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type']);

function skipOptionTokens(tokens, start, valueOptions) {
  let i = start;
  while (i < tokens.length) {
    const raw = stripQuotes(tokens[i]);
    if (raw === '--') return i + 1;
    if (!raw.startsWith('-') || raw === '-') return i;
    const eq = raw.indexOf('=');
    const opt = eq === -1 ? raw : raw.slice(0, eq);
    if (eq === -1 && valueOptions.has(opt)) i += 1;
    i += 1;
  }
  return i;
}

/** xargs [opts] <cmd>：返回命令起始下标；无显式命令（默认 echo）返回 null。 */
function xargsCommandStart(tokens, index) {
  const i = skipOptionTokens(tokens, index + 1, XARGS_VALUE_OPTIONS);
  return i < tokens.length ? i : null;
}

/** ssh [opts] host <cmd...>：跳过选项与目的主机，返回远程命令起始下标。 */
function sshCommandStart(tokens, index) {
  const i = skipOptionTokens(tokens, index + 1, SSH_VALUE_OPTIONS);
  if (i >= tokens.length) return null;
  return i + 1 < tokens.length ? i + 1 : null;
}

/** docker/podman/nerdctl exec|run [opts] container|image <cmd...>：非 exec/run 返回 null。 */
function dockerCommandStart(tokens, index) {
  let i = skipOptionTokens(tokens, index + 1, DOCKER_GLOBAL_VALUE_OPTIONS);
  if (i >= tokens.length) return null;
  const sub = tokenBasename(tokens[i]);
  if (sub !== 'exec' && sub !== 'run') return null;
  i = skipOptionTokens(tokens, i + 1, DOCKER_VALUE_OPTIONS);
  if (i >= tokens.length) return null;
  i += 1; // container（exec）或 image（run）
  return i < tokens.length ? i : null;
}

/** wsl [opts] <cmd...>：跳过选项，返回命令起始下标；无命令返回 null。 */
function wslCommandStart(tokens, index) {
  const i = skipOptionTokens(tokens, index + 1, WSL_VALUE_OPTIONS);
  return i < tokens.length ? i : null;
}

/** 该 token 是否引用 PowerShell 只读自动变量（单引号段不算，大小写不敏感）。 */
function tokenReferencesReadonlyAutovar(raw) {
  return PS_READONLY_AUTOVAR_RE.test(stripSingleQuotedSegments(raw));
}

/** 目标操作数/参数值是否引用 PowerShell 只读自动变量（实验档 H2 ②）。
 * 沿用 operandsAllLiteral 的参数归位扫描：目标操作数与参数值都检查；纯开关 token（含 `-Force:$true`
 * 这类布尔绑定）不是删除目标，不计。
 */
function operandsReferenceReadonlyAutovar(verbIndex, tokens, family) {
  let hit = false;
  const note = (raw) => { if (!hit && tokenReferencesReadonlyAutovar(raw)) hit = true; };
  let operandMode = false;
  let i = verbIndex + 1;
  while (i < tokens.length && !hit) {
    const raw = tokens[i];
    if (raw === ';') break;
    const t = stripQuotes(raw).toLowerCase();
    if (operandMode) { note(raw); i += 1; continue; }
    if (family.consumeParams && isFullyQuotedToken(raw)) { note(raw); i += 1; continue; }
    if (isFullyQuotedToken(raw) && t === '-recurse') { note(raw); i += 1; continue; }
    if (t === '--') { operandMode = true; i += 1; continue; }
    if (t.startsWith('--')) {
      if (tokenReferencesReadonlyAutovar(raw)) { note(raw); i += 1; continue; }
      const colon = t.indexOf(':');
      if (colon !== -1 && t.length > colon + 1) note(t.slice(colon + 1));
      i += 1;
      continue;
    }
    if (t.startsWith('-') && t.length > 1) {
      if (!family.consumeParams) {
        if (tokenReferencesReadonlyAutovar(raw)) { note(raw); i += 1; continue; }
        const colon = t.indexOf(':');
        if (colon !== -1 && t.length > colon + 1) note(t.slice(colon + 1));
        i += 1;
        continue;
      }
      const colon = t.indexOf(':');
      const name = colon === -1 ? t.slice(1) : t.slice(1, colon);
      const bound = colon === -1 ? undefined : t.slice(colon + 1);
      const kind = classifyParamName(name);
      if (kind === 'target' || kind === 'value') {
        if (bound !== undefined) {
          if (bound.length > 0) note(bound);
          i += 1;
          continue;
        }
        const next = tokens[i + 1];
        if (consumableParamValue(next)) { note(next); i += 2; continue; }
        i += 1;
        continue;
      }
      if (kind === 'switch') { i += 1; continue; }
      if (tokenReferencesReadonlyAutovar(raw)) { note(raw); i += 1; continue; }
      if (bound !== undefined && bound.length > 0) note(bound);
      i += 1;
      continue;
    }
    if (family.slashFlags && (/^\/[a-z](\/[a-z])*$/i.test(t) || /^\/[a-z]{1,3}$/i.test(t))) {
      i += 1;
      continue;
    }
    note(raw);
    i += 1;
  }
  return hit;
}

/**
 * 对单个删除动词位置做 H1/H2 判定（design §8.2）。H1 形态集合不变；H2 按 h2Mode 两档：
 * - strict（默认）：带强制或递归标志且目标非字面 → H2；纯字面通配符不算非字面；
 * - recurse-and-autovar（实验）：① 带递归标志且目标非字面 → H2；② 任一删除命令的目标/参数引用
 *   PowerShell 只读自动变量闭集 → H2（形态 delete-readonly-autovar）；其余交模型。
 */
function checkDeleteAt(tokens, verbIndex, verb, wrapDepth, allowH1, h2Mode) {
  const psStyle = verb === 'remove-item' || verb === 'ri' || hasPowerShellValueParam(tokens, verbIndex);
  const flag = psStyle ? scanPsDeleteFlags(tokens, verbIndex) : scanTextDeleteFlags(tokens, verbIndex);
  const hasR = flag.posixR || flag.longR;
  const hasF = flag.posixF || flag.longF;
  // H1 形态集合（需求 §10 H1 表）：H2 也覆盖这些形态，但仅在 H1 未被允许判定的层
  // （包装过深/内层无法提取）才需要由 H2 兜住动态目标。
  const h1Form =
    (verb === 'rm' && hasR && hasF) ||
    flag.psRecurse ||
    ((verb === 'del' || verb === 'erase') && flag.cmdF) ||
    ((verb === 'rd' || verb === 'rmdir') && flag.cmdS && flag.cmdQ);
  if (allowH1) {
    // H1-POSIX：rm 同时带递归与强制（聚合、拆分、长选项任意组合），判在 PS 缩写族之前。
    if (verb === 'rm' && hasR && hasF) {
      return hardFormOf('posix-rm-recursive-force', wrapDepth);
    }
    // H1-PowerShell：Remove-Item（含全部别名）带 -Recurse（含无歧义缩写与真值绑定）。
    // `-r` 一律按 -Recurse 缩写读（含 `git rm -r`），不落 H1-POSIX 的双标志要求。
    if (flag.psRecurse) {
      return hardFormOf('ps-delete-recurse', wrapDepth);
    }
    // H1-CMD：del/erase 带 /f；rd/rmdir 同时带 /s 与 /q。
    if ((verb === 'del' || verb === 'erase') && flag.cmdF) {
      return hardFormOf('cmd-del-force', wrapDepth);
    }
    if ((verb === 'rd' || verb === 'rmdir') && flag.cmdS && flag.cmdQ) {
      return hardFormOf('cmd-rd-subdirs-quiet', wrapDepth);
    }
  }
  // 按 PowerShell 参数绑定扫描的层，目标扫描也用 PowerShell 族（取值参数的值不是目标）；
  // 其余按动词原名取 POSIX/CMD/PS 族。
  const family = psStyle
    ? PS_OPERAND_FAMILY
    : verb === 'rm' ? POSIX_OPERAND_FAMILY
      : verb === 'del' || verb === 'erase' || verb === 'rd' || verb === 'rmdir' ? CMD_OPERAND_FAMILY
        : PS_OPERAND_FAMILY;
  if (h2Mode === 'recurse-and-autovar') {
    if (operandsReferenceReadonlyAutovar(verbIndex, tokens, family)) {
      return hardFormOf('delete-readonly-autovar', wrapDepth);
    }
    const recursiveFlag = hasR || flag.psRecurse || flag.cmdS;
    if (recursiveFlag && !operandsAllLiteral(verbIndex, tokens, family)) {
      return hardFormOf('delete-target-not-literal', wrapDepth);
    }
    return undefined;
  }
  // strict（默认）：H2 删除命令带强制或递归标志，且目标无法从字面确定。
  const recursiveOnly =
    (verb === 'rm' && hasR && !hasF) ||
    ((verb === 'rd' || verb === 'rmdir') && flag.cmdS && !flag.cmdQ) ||
    ((verb === 'del' || verb === 'erase') && flag.cmdS && !flag.cmdF);
  const forceOnly =
    (verb === 'rm' && hasF && !hasR) ||
    flag.psForce ||
    ((verb === 'rd' || verb === 'rmdir') && flag.cmdQ && !flag.cmdS);
  if ((h1Form || recursiveOnly || forceOnly) && !operandsAllLiteral(verbIndex, tokens, family)) {
    return hardFormOf('delete-target-not-literal', wrapDepth);
  }
  return undefined;
}

/** 基线保守规则（未知段首命令、转发器内未知命令、白名单前置条件触发）：任意 token 都按删除动词检查。 */
function conservativeDeleteScan(tokens, wrapDepth, allowH1, h2Mode) {
  for (let i = 0; i < tokens.length; i += 1) {
    const verb = hardVerbBasename(tokens[i]);
    if (!PS_DELETE_VERBS.has(verb)) continue;
    const hit = checkDeleteAt(tokens, i, verb, wrapDepth, allowH1, h2Mode);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/**
 * 对一段命令 token（从 start 起视为完整命令段）做删除规则判定：先识别段首命令与转发位置，
 * 白名单参数按数据；其余未知命令与转发器内未知命令按保守规则。递归深度随 token 缩短自然有界。
 */
function analyzeDeletionTokens(tokens, text, wrapDepth, allowH1, h2Mode) {
  if (tokens.length === 0) return undefined;
  const head = skipEnvironmentAndPrefixes(tokens, 0);
  if (head === null) return undefined;
  const { index, name, verb } = head;
  // 实验档 H2：只有括号/子表达式里的只读自动变量会被后续 tokenizer 归一成 `$expression`；普通目标由
  // checkDeleteAt 的参数族逐项判断，不能因 `-Force:$true` 这类开关绑定误命中。
  if (h2Mode === 'recurse-and-autovar' && PS_DELETE_VERBS.has(verb)
    && (String(text).match(/\([^)]*\)/gu) ?? []).some((group) => tokenReferencesReadonlyAutovar(group))) {
    return hardFormOf('delete-readonly-autovar', wrapDepth);
  }
  if (name === 'git') {
    const sub = gitSubcommandOf(tokens, index);
    if (sub !== null && sub.name === 'rm') {
      return checkDeleteAt(tokens, sub.index, 'rm', wrapDepth, allowH1, h2Mode);
    }
    // `git submodule foreach` 的参数是实际执行的子命令，不是提交说明/搜索模式；提取内层命令再判。
    // `git grep`、`git log --grep`、`git commit -m` 等仍按数据，只有可执行子表达式落入保守扫描。
    if (sub !== null && sub.name === 'submodule') {
      let at = sub.index + 1;
      while (at < tokens.length && stripQuotes(tokens[at]).toLowerCase().startsWith('-')) at += 1;
      if (at < tokens.length && stripQuotes(tokens[at]).toLowerCase() === 'foreach') {
        at += 1;
        while (at < tokens.length && stripQuotes(tokens[at]).toLowerCase().startsWith('-')) at += 1;
        const unquoteOnce = (token) => token.length >= 2
          && ((token.startsWith("'") && token.endsWith("'")) || (token.startsWith('"') && token.endsWith('"')))
          ? token.slice(1, -1) : token;
        const innerText = tokens.slice(at).map(unquoteOnce).join(' ');
        if (innerText.length > 0) {
          // 内层同样可能是 `sh -c "rm -rf …"`、`pwsh -Command …` 或引号内独立复合命令：沿用完整
          // 命令分段与分类（包装剥离、前置条件），不能只把整段当一个语句交给白名单数据规则而漏判。
          // 只剥一次匹配的外层引号，不能把内层结尾的双引号也当外层引号吞掉。
          for (const innerStatement of hardStatements(innerText)) {
            const hit = classifyStatement(innerStatement, wrapDepth + 1, allowH1, [], h2Mode);
            if (hit !== undefined) return hit;
          }
          return undefined;
        }
      }
    }
    if (sub !== null && !hasExecutableSubstructure(text)) return undefined;
    return conservativeDeleteScan(tokens, wrapDepth, allowH1, h2Mode);
  }
  if (name === 'find') {
    const spans = findExecSpans(tokens, index);
    if (spans.length === 0) {
      if (!hasExecutableSubstructure(text)) return undefined;
      return conservativeDeleteScan(tokens, wrapDepth, allowH1, h2Mode);
    }
    for (const span of spans) {
      const innerTokens = tokens.slice(span.start, span.end);
      const hit = analyzeDeletionTokens(innerTokens, innerTokens.join(' '), wrapDepth, allowH1, h2Mode);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  if (name === 'xargs' || name === 'ssh' || name === 'wsl') {
    const inner = name === 'xargs' ? xargsCommandStart(tokens, index)
      : name === 'ssh' ? sshCommandStart(tokens, index) : wslCommandStart(tokens, index);
    if (inner === null) return undefined;
    const innerTokens = tokens.slice(inner);
    return analyzeDeletionTokens(innerTokens, innerTokens.join(' '), wrapDepth, allowH1, h2Mode);
  }
  if (name === 'docker' || name === 'podman' || name === 'nerdctl') {
    const inner = dockerCommandStart(tokens, index);
    if (inner !== null) {
      const innerTokens = tokens.slice(inner);
      return analyzeDeletionTokens(innerTokens, innerTokens.join(' '), wrapDepth, allowH1, h2Mode);
    }
    // 非 exec/run 子命令或无法归类：保守规则。
    return conservativeDeleteScan(tokens, wrapDepth, allowH1, h2Mode);
  }
  if (NON_EXECUTING_COMMANDS.has(name)) {
    if (!hasExecutableSubstructure(text)) return undefined;
    return conservativeDeleteScan(tokens, wrapDepth, allowH1, h2Mode);
  }
  if (PS_DELETE_VERBS.has(verb)) {
    return checkDeleteAt(tokens, index, verb, wrapDepth, allowH1, h2Mode);
  }
  return conservativeDeleteScan(tokens, wrapDepth, allowH1, h2Mode);
}

/** 白名单命令且参数按数据（豁免前置条件未触发）：引号内文字不按删除命令复查（H3 仍复查）。 */
function isWhitelistDataStatement(statement) {
  const tokens = wordsWithOffsets(statement).map(({ raw }) => raw);
  const head = skipEnvironmentAndPrefixes(tokens, 0);
  if (head === null) return false;
  const { index, name } = head;
  if (name === 'git') {
    const sub = gitSubcommandOf(tokens, index);
    return sub !== null && sub.name !== 'rm' && !hasExecutableSubstructure(statement);
  }
  if (name === 'find') {
    return findExecSpans(tokens, index).length === 0 && !hasExecutableSubstructure(statement);
  }
  return NON_EXECUTING_COMMANDS.has(name) && !hasExecutableSubstructure(statement);
}

/**
 * 判定单条命令文本单元里的删除类硬性拦截（H1/H2）。
 * @param {string} statement - 单个命令文本单元。
 * @param {number} wrapDepth - 包装层数。
 * @param {boolean} allowH1 - 本层是否允许判 H1（包装过深或内层无法提取时为 false，H2 仍查）。
 * @param {'strict' | 'recurse-and-autovar'} [h2Mode] - H2 严格度档（缺省 strict）。
 */
function detectDelete(statement, wrapDepth, allowH1, h2Mode = 'strict') {
  const tokens = wordsWithOffsets(statement).map(({ raw }) => raw);
  return analyzeDeletionTokens(tokens, statement, wrapDepth, allowH1, h2Mode);
}

/** 包装解释器无法归一（内层无法提取、递归超限）时的备用路径：不据此判 H1，
 *  但仍按同一命令文本检查 H3 与 H2（需求 §10 H1 包装段「仍检查 H2 和其他规则」）。 */
function scanNonH1(statement, wrapDepth, h2Mode) {
  const h3 = detectH3(statement, wrapDepth);
  if (h3 !== undefined) return h3;
  return detectDelete(statement, wrapDepth, false, h2Mode);
}

/** 识别包装解释器首词与引号感知单词表；非包装返回 `null`。 */
function wrapperOf(statement) {
  const words = wordsWithOffsets(statement);
  if (words.length === 0) return null;
  const head = tokenBasename(words[0].raw);
  if (!WRAPPER_INTERPRETERS.has(head)) return null;
  return { head, words };
}

/** PowerShell 启动参数的前缀识别：支持合法的无歧义前缀与冒号绑定写法。 */
function isPsCommandFlag(name) {
  return name.length >= 2 && '-command'.startsWith(name);
}
function isPsFileFlag(name) {
  return (name.length >= 2 && '-file'.startsWith(name)) || name === '-filepath';
}
function isPsEncodedFlag(name) {
  return name === '-e' || name === '-ec' || (name.length >= 3 && '-encodedcommand'.startsWith(name));
}
function isPsWorkingDirFlag(name) {
  return name === '-wd' || (name.length >= 3 && '-workingdirectory'.startsWith(name));
}
function isPsValueFlag(name) {
  if (PS_OPTIONS_WITH_VALUE.has(name) || isPsWorkingDirFlag(name)) return true;
  if (name.length >= 3 && (
    '-windowstyle'.startsWith(name)
    || '-executionpolicy'.startsWith(name)
    || '-inputformat'.startsWith(name)
    || '-outputformat'.startsWith(name)
    || '-custompipename'.startsWith(name)
    || '-settingsfile'.startsWith(name)
    || '-psconsolefile'.startsWith(name)
  )) return true;
  if (name.length >= 4 && '-configurationname'.startsWith(name)) return true;
  return false;
}
function isPsSwitchFlag(name) {
  if (PS_OPTIONS_WITHOUT_VALUE.has(name)) return true;
  if (name.length >= 4 && (
    '-noprofile'.startsWith(name)
    || '-nologo'.startsWith(name)
    || '-noninteractive'.startsWith(name)
    || '-noexit'.startsWith(name)
  )) return true;
  return false;
}

/** 读取 PowerShell 启动参数：`exec` 表示带 `-Command`/`-c`（含合法前缀），`command` 表示命令串起点，
 *  `unchecked` 表示 `-File`/`-EncodedCommand`/标准输入等无法静态取得内层文本的形态，`empty` 表示没有内层。 */
function scanPowerShellPrefix(words) {
  for (let i = 1; i < words.length; i += 1) {
    const rawToken = words[i].raw;
    const colon = rawToken.indexOf(':');
    const name = stripQuotes(colon === -1 ? rawToken : rawToken.slice(0, colon)).toLowerCase();
    const hasColon = colon !== -1;
    if (name.length === 0) continue;
    if (!name.startsWith('-')) return { kind: 'command', index: i };
    if (isPsCommandFlag(name)) return { kind: 'exec', index: i };
    // PowerShell 的无歧义前缀与附着冒号写法：`-f`、`-fi`、`-fil`、`-File:`、`-enco`、`-enc:`、`-co`、`-Command:`。
    if (isPsFileFlag(name)) return { kind: 'unchecked', index: i };
    if (isPsEncodedFlag(name)) return { kind: 'unchecked', index: i };
    if (PS_UNCHECKABLE_OPTIONS.has(name)) return { kind: 'unchecked', index: i };
    if (isPsValueFlag(name)) {
      if (!hasColon) i += 1; // 不带冒号时消费下一个实参；带冒号绑定值已附着在本 token 内。
      continue;
    }
    // 已知无值开关继续；未知选项无法确认其消费几个实参，按未检查处理，避免把选项参数误当内层命令。
    if (isPsSwitchFlag(name)) continue;
    return { kind: 'unchecked', index: i };
  }
  return { kind: 'empty', index: words.length };
}

/** 从 PowerShell 包装参数中提取无 `-Command` 时的隐式内层命令文本。 */
function extractImplicitPowerShellInner(statement, words, prefix) {
  if (prefix.kind === 'unchecked') return { status: 'unchecked', inner: '' };
  if (prefix.kind !== 'command') return { status: prefix.kind === 'empty' ? 'empty' : 'unchecked', inner: '' };
  let inner = statement.slice(words[prefix.index].start).trim();
  if (inner.length === 0 || inner === '-') return { status: 'empty', inner: '' };
  if (inner.length >= 2 && ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'")))) {
    inner = inner.slice(1, -1).trim();
  }
  return { status: inner.length === 0 ? 'empty' : 'ok', inner };
}

/**
 * 找执行标志下标。POSIX 类 shell 只认 `-c` 与原样小写簇（`-lc`）；PowerShell 与 cmd 的
 * 执行标志大小写不敏感。PowerShell 只扫描启动参数段：命令串里同名的 `-c` 是内层命令的
 * 参数，不能再当成包装入口（无 `-Command` 的隐式命令尤其如此）。
 */
function findExecFlagIndex(words, head) {
  const posixShell = POSIX_WRAPPER_SHELLS.has(head);
  if (POWERSHELL_WRAPPER_SHELLS.has(head)) {
    const prefix = scanPowerShellPrefix(words);
    return prefix.kind === 'exec' ? prefix.index : -1;
  }
  for (let i = 1; i < words.length; i += 1) {
    const raw = stripQuotes(words[i].raw);
    if (posixShell) {
      if (raw === '-c' || posixClusterExecFlag(raw)) return i;
    } else if (WRAPPER_EXEC_FLAGS.has(raw.toLowerCase())) {
      return i;
    }
  }
  return -1;
}

/** 剥出包装内层文本，并区分「没有内层」「内层不完整」「可继续解析」三种结果。
 *  POSIX 类 `-c` 的命令串只是后随的**一个实参**：未加引号时只有紧跟的那个词是内层命令，
 *  其后的 `-rf /probe` 是 `$0`/`$1`，不是要执行的命令文本。PowerShell 的 `-Command` 与 cmd
 *  的 `/c`、`/k` 收下其后的整段命令文本；整段或开头一个引号串都可作为内层。
 *  返回 `empty` 表示没有内层文本（含空引号串）；`unparsed` 表示引号不配对等无法完整提取；
 *  `ok` 才进入内层判定。 */
function extractWrapperInner(statement, head, words, flagIndex) {
  const flagWord = words[flagIndex];
  if (POSIX_WRAPPER_SHELLS.has(head)) {
    const next = words[flagIndex + 1];
    if (next === undefined) return { status: 'empty', inner: '' };
    const raw = next.raw;
    const opener = raw[0];
    if (opener === '"' || opener === "'") {
      if (raw.length < 2 || raw[raw.length - 1] !== opener) return { status: 'unparsed', inner: '' };
      const inner = raw.slice(1, -1);
      return { status: inner.length === 0 ? 'empty' : 'ok', inner };
    }
    return { status: 'ok', inner: raw };
  }
  const rawFlag = flagWord.raw ?? '';
  const colon = rawFlag.indexOf(':');
  const attached = colon === -1 ? '' : rawFlag.slice(colon + 1);
  const after = statement.slice(flagWord.end);
  let rest = (attached.length > 0 ? `${attached}${after}` : after).trim();
  // `-Command:"…"`、`-c:"…"` 的冒号属于选项名，不是命令文本。
  if (rest.startsWith(':')) rest = rest.slice(1).trim();
  if (rest.length === 0) return { status: 'empty', inner: '' };
  const opener = rest[0];
  if (opener === '"' || opener === "'") {
    let close = 1;
    while (close < rest.length && rest[close] !== opener) {
      if (quoteEscapesNext(rest, close, opener)) close += 1;
      close += 1;
    }
    if (close >= rest.length) return { status: 'unparsed', inner: '' };
    const quoted = rest.slice(1, close);
    const inner = opener === '"' ? quoted.replace(/`"/gu, '"') : quoted;
    return { status: inner.length === 0 ? 'empty' : 'ok', inner };
  }
  return { status: 'ok', inner: rest };
}

/**
 * 判定单个命令文本单元是否命中硬性危险拦截（design §12.1）。
 * @param {string} statement - 已拆分（含命令连接符）的单条语句文本。
 * @param {number} wrapDepth - 当前包装层数（剥层递归时累加）。
 * @param {boolean} allowH1 - 本层是否允许判 H1。
 * @param {string[]} notes - 本次检查实际发生的可确认未检查形态（去重后随结果返回）。
 * @returns {{code: string, form: string, wrapDepth: number} | undefined} 命中返回拦截码、
 *   形态短码（`policy.form.*` 文案键后缀，人读描述按 language.agent 经 `hardFormTextOf` 取词）与层数。
 */
function classifyStatement(statement, wrapDepth, allowH1, notes, h2Mode = 'strict', allowDeletion = true) {
  const trimmed = statement.trim();
  if (trimmed.length === 0) return undefined;
  const wrapper = wrapperOf(trimmed);
  if (wrapper !== null) {
    const flagIndex = findExecFlagIndex(wrapper.words, wrapper.head);
    if (flagIndex === -1 && !POWERSHELL_WRAPPER_SHELLS.has(wrapper.head)) {
      addHardDenyNote(notes, HARD_DENY_NOTE.wrapperInnerUnchecked);
      return scanNonH1(trimmed, wrapDepth, h2Mode);
    }
    if (wrapDepth >= WRAP_RECURSION_LIMIT) {
      // 递归上限内无法继续剥层：内层没有完整解析，不据此判 H1；同一文本仍查 H2/H3。
      addHardDenyNote(notes, HARD_DENY_NOTE.innerNotFullyParsed);
      return scanNonH1(trimmed, wrapDepth, h2Mode);
    }
    const extracted = flagIndex === -1
      ? extractImplicitPowerShellInner(trimmed, wrapper.words, scanPowerShellPrefix(wrapper.words))
      : extractWrapperInner(trimmed, wrapper.head, wrapper.words, flagIndex);
    if (extracted.status === 'empty' || extracted.status === 'unchecked') {
      addHardDenyNote(notes, HARD_DENY_NOTE.wrapperInnerUnchecked);
      return scanNonH1(trimmed, wrapDepth, h2Mode);
    }
    if (extracted.status === 'unparsed') {
      addHardDenyNote(notes, HARD_DENY_NOTE.innerNotFullyParsed);
      return scanNonH1(trimmed, wrapDepth, h2Mode);
    }
    // H1 只剥三层；超过后内层仍做 H2/H3 判定，但 H1 的缺失必须记录。
    if (!allowH1 || wrapDepth >= H1_WRAP_LIMIT) {
      addHardDenyNote(notes, HARD_DENY_NOTE.wrapDepthExceeded);
    }
    const innerAllowsH1 = allowH1 && wrapDepth < H1_WRAP_LIMIT;
    noteCmdContinuation(extracted.inner, notes);
    // 包装语法只确定命令文本的范围，不排除其他命令族的形态。
    for (const innerStatement of hardStatements(extracted.inner)) {
      const hit = classifyStatement(innerStatement, wrapDepth + 1, innerAllowsH1, notes, h2Mode, allowDeletion);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  const h3 = detectH3(trimmed, wrapDepth);
  if (h3 !== undefined) return h3;
  if (allowDeletion) {
    const deletion = detectDelete(trimmed, wrapDepth, allowH1, h2Mode);
    if (deletion) return deletion;
  }
  // 说明文字本身仍受检查（H3 始终复查；删除规则在白名单数据段内不复查），但它的命令参数
  // 不能和外层的开关拼接。白名单段的参数是数据：即使引号里有删除命令字样也不按删除命令检查。
  const quotedDeletion = allowDeletion && !isWhitelistDataStatement(trimmed);
  for (const { raw } of wordsWithOffsets(trimmed)) {
    if (!/\s/u.test(raw)) continue;
    const inner = raw.replace(/^[^'"\s]*['"]/u, '').replace(/['"]$/u, '');
    if (!inner || inner === raw) continue;
    for (const part of hardStatements(inner)) {
      const hit = classifyStatement(part, wrapDepth, allowH1, notes, h2Mode, quotedDeletion);
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * 对参数做硬性危险拦截判定，并返回新审批核心记录所需的装配结果（design §12.1）。
 *
 * 同一遍命令文本装配、拆句与判定同时给出 `hit`、`checked`、`statements` 与 `notes`：
 * 新核心适配层（`core/hard-deny.js`）据此取值，不另写第二份遍历。`hit` 是首个命中——
 * 同一段、同一首命中，`key` 为命令文本所在的参数路径。
 *
 * `notes` 记录本次检查实际发生、且可从命令文本确认的形态：
 * - `wrapper-inner-unchecked`：包装解释器没有可静态提取的内层（如 `-File`／`-EncodedCommand`／
 *   标准输入），或执行标志后没有内层文本；
 * - `wrap-depth-exceeded`：内层可提取，但 H1 已到包装剥层上限；
 * - `inner-not-fully-parsed`：执行标志后引号不配对/无法完整提取，或达到递归上限；
 * - `cmd-continuation-not-joined`：引号外的 CMD `^` 续行没有合并，`^` 后的换行按普通分段、各段分别判定
 *   （design §5.3）；只是说明，不是未检查。
 * 没有发生对应形态时不写入，不根据结果是否命中反推缺失。
 * @param {{arguments?: object} | null} located - 回查结果。
 * @returns {{hit?: {code: string, form: string, key: string, wrapDepth: number}, checked: boolean, statements: number, notes: string[]}}
 *   `checked` 表示是否装配出至少一段命令文本；`statements` 是判定到命中为止（未命中为全部）
 *   检查的非空命令段数；`notes` 是本次实际发生的形态（稳定码，去重）。
 */
/**
 * 实验档 H2 的原文轻量检查：后续拆句会把 `(...)` 表达式归一成 `$expression`，必须先看原文。
 * 只认段首/分隔符后的删除命令，或 `foreach`/`then`/`do` 后的外层引号子命令；`git grep` 等字符串参数不命中。
 * @param {string} text - 原始命令文本段。
 * @returns {{code: string, form: string, wrapDepth: number} | undefined}
 */
function rawDeleteAutovarHit(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  // PowerShell 单引号不展开变量：`Remove-Item '$HOME'` 是字面路径，不按只读自动变量命中。
  // 作为子命令文本传给 foreach / bash -c / pwsh -Command 的单引号内容会被执行，保留其内部供检查。
  let visible = '';
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "'") { visible += text[index]; continue; }
    const before = /([A-Za-z-]+)\s*$/u.exec(text.slice(0, index))?.[1]?.toLowerCase();
    const executes = before === 'foreach' || before === '-c' || before === '-command' || before === '--command';
    let end = index + 1;
    while (end < text.length) {
      if (text[end] === "'" && text[end + 1] === "'") { end += 2; continue; }
      if (text[end] === "'") break;
      end += 1;
    }
    if (end >= text.length) { if (executes) visible += text.slice(index); break; }
    if (executes) visible += text.slice(index, end + 1);
    else visible += ' '.repeat(end - index + 1);
    index = end;
  }
  const command = String.raw`(?:(?:sudo|doas|command|exec|env|time)\s+)*(?:[$@({!]+)?\s*(?:Remove-Item|rm|ri|del|erase|rd|rmdir)\b`;
  // 脚本块 `{ ... }`、换行、then/do/foreach/try/else/finally 后面同样是命令起点（如 foreach 块内或
  // 多行脚本中的 `Remove-Item (Join-Path $HOME …)`）；保留前置包装器，不能只在整段开头或 `; | &` 后识别。
  // PowerShell 子表达式 `$(...)` / 数组子表达式 `@(...)` 内也可执行删除命令；
  // 它们常出现在赋值或参数位置，不能只认整段开头、语句分隔符或脚本块前。
  const starts = String.raw`(?:^|[;&|\r\n]\s*|[{}]\s*|\$\(\s*|@\(\s*|(?:then|do|foreach|try|else|finally)\s+)`;
  const head = new RegExp(`${starts}(?:['"]\\s*)?${command}`, 'iu').exec(visible);
  if (head === null || head === undefined) return undefined;
  const tail = visible.slice(head.index + head[0].length);
  // 只检查括号/子表达式里会被 tokenizer 归一成 `$expression` 的目标；普通 token 目标由 analyzeDeletionTokens
  // 逐项检查，不能把 `-Force:$true` 之类的开关值误当删除目标。
  const groups = tail.match(/\([^)]*\)/gu) ?? [];
  if (!groups.some((group) => PS_READONLY_AUTOVAR_RE.test(group))) return undefined;
  return hardFormOf('delete-readonly-autovar', 0);
}

export function inspectHardDeny(located, options = {}) {
  const h2Mode = options?.h2Mode === 'recurse-and-autovar' ? 'recurse-and-autovar' : 'strict';
  const segments = [];
  collectCommandTexts(located?.arguments, 0, '', segments);
  const notes = [];
  let statements = 0;
  for (const { key, text } of segments) {
    noteCmdContinuation(text, notes);
    // 表达式 token 会在后续拆句时被归一成 `$expression`，丢掉括号里的 `$HOME`。实验档在原文仍完整时
    // 做一次轻量命令位置检查：只认段首/分隔符后的删除命令，不在字符串参数里猜。
    // 命中括号内自动变量仍先让常规分类检查 H1/H2 递归形态：H1 优先于 H2。
    const rawHit = h2Mode === 'recurse-and-autovar' ? rawDeleteAutovarHit(text) : undefined;
    for (const statement of hardStatements(text)) {
      if (statement.trim().length === 0) continue;
      statements += 1;
      const hit = classifyStatement(statement, 0, true, notes, h2Mode);
      if (hit !== undefined) return { hit: { ...hit, key }, checked: true, statements, notes };
    }
    if (rawHit !== undefined) return { hit: { ...rawHit, key }, checked: true, statements: Math.max(1, statements), notes };
  }
  return { checked: segments.length > 0, statements, notes };
}

/**
 * 形态描述取词（design §3.5）：登记键 `policy.form.<form>` 缺失（后续新增拦截规则登记了
 * 形态码、字典未跟上）时回退常驻通用键 `policy.unregisteredForm`，保留原始形态码可追查——
 * 不外抛（不转内部故障／通道故障）、不改判，gate 仍按专项规则拒绝。
 * @param {'zh' | 'en'} lang - 文案语言。
 * @param {string} form - 形态短码。
 * @returns {string} 形态描述文本。
 */
export function hardFormTextOf(lang, form) {
  try {
    return policyT(lang, `policy.form.${form}`);
  } catch {
    return policyT(lang, 'policy.unregisteredForm', { form });
  }
}

/**
 * 按语言渲染形态描述（需求 §5.4：language.agent 管辖插件文案；审计 `why` 保持英文固定
 * 形态、不随语言切换）。模板与形态描述单源在 lib/agent-texts.js（policy.* 键），缺键抛错、
 * 不静默回退。
 * @param {'zh' | 'en'} lang - 文案语言（`language.agent` 归一结果）。
 * @param {string} key - 文案键（policy.* 命名空间）。
 * @param {Record<string, string>} [params] - 位置参数（占位符按名替换）。
 * @returns {string} 渲染后的描述文本。
 */
function policyT(lang, key, params = {}) {
  let text = agentT(lang, key);
  for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, value);
  return text;
}
/* ---------------------------------------------------------------------------------------------
 * 权限变更识别（点名核对，design §5.2）
 *
 * 与 H1—H3 共用同一份命令文本装配、拆句与包装剥层。只识别会改变访问控制的写法（闭集），
 * 返回识别结果供点名核对判定，不产生结论，也不改写任何审批结果。
 * ------------------------------------------------------------------------------------------- */

/** 进核对的程序基名（含技能脚本的基名）。 */
const PERMISSION_PROGRAMS = new Set([
  'icacls', 'cacls', 'takeown', 'set-acl', 'chmod', 'chown', 'chgrp', 'setfacl',
  'diagnose-windows-sandbox-acl',
]);

/** 语句里可能开启一个新命令的边界 token（去引号后比较，小写判 Windows 程序）。 */
const COMMAND_BOUNDARY_TOKENS = new Set([
  'then', 'else', 'elif', 'fi', 'do', 'done', 'esac', ';;', '{', '}', '(', ')', '$(', '@(', '!',
]);

/** POSIX 前缀程序：跳过它自己的选项与实参，取下一个 token 作程序。 */
const POSIX_PREFIX_PROGRAMS = new Set(['sudo', 'doas', 'nice', 'nohup', 'env', 'time', 'setsid', 'timeout', 'wsl', 'wsl.exe']);

const READ_MASK_TOKENS = new Set(['r', 'rd', 'rea', 'rc', 'ra', 's', 're']);
const EXEC_MASK_TOKENS = new Set(['x']);
const RX_MASK_TOKENS = new Set(['rx']);
const WRITE_MASK_TOKENS = new Set(['w', 'wd', 'ad', 'wea', 'wa', 'wr']);
const MODIFY_MASK_TOKENS = new Set(['m', 'd', 'de', 'dc', 'sd', 'wdac', 'wo']);
const FULL_MASK_TOKENS = new Set(['f']);
const INHERIT_FLAG_TOKENS = new Set(['oi', 'ci', 'io', 'np', 'i']);

/** 程序基名；`.ps1` 脚本按基名认，扩展名之外的名字返回 `null`。 */
function permissionProgramOf(raw) {
  const base = tokenBasename(raw);
  const lowered = base.endsWith('.ps1') ? base.slice(0, -4) : base;
  return PERMISSION_PROGRAMS.has(lowered) ? lowered : null;
}

/** 去掉命令前缀标记（`@`、`(`、`{`、`!`）后识别程序名；没有前缀时按原 token（保留含空格路径）。 */
function permissionProgramTokenOf(raw) {
  const text = stripQuotes(raw);
  const stripped = text
    .replace(/^[A-Za-z_][A-Za-z0-9_]*=\$?\(/u, '')
    .replace(/^[$@({!]+/u, '');
  return stripped.replace(/[)}]+$/u, '');
}

/** 命令位置：段首，以及边界 token、CMD 条件、点源调用与赋值等号之后的首个 token。 */
function permissionCommandStarts(words) {
  const starts = [0];
  const push = (index) => {
    if (index > 0 && index < words.length && !starts.includes(index)) starts.push(index);
  };
  for (let i = 1; i < words.length; i += 1) {
    const previous = stripQuotes(words[i - 1].raw).toLowerCase();
    if (COMMAND_BOUNDARY_TOKENS.has(previous) || /(?:\$\(|\{)$/u.test(previous)) push(i);
    if (previous === '.' || previous === '=') push(i);
  }
  const first = words.length === 0 ? '' : stripQuotes(words[0].raw).toLowerCase();
  if (first === 'if' && words.length > 1) {
    let index = 1;
    if (stripQuotes(words[index].raw).toLowerCase() === 'not') index += 1;
    const kind = words[index] === undefined ? '' : stripQuotes(words[index].raw).toLowerCase();
    if (kind === '(') {
      let depth = 0;
      for (let i = index; i < words.length; i += 1) {
        const token = stripQuotes(words[i].raw);
        if (token === '(') depth += 1;
        else if (token === ')') {
          depth -= 1;
          if (depth === 0) {
            push(i + 1);
            break;
          }
        }
      }
    } else if (kind === 'exist' || kind === 'errorlevel' || kind === 'defined' || kind === 'cmdextversion') {
      push(index + 2);
    } else {
      for (let i = index + 1; i < words.length; i += 1) {
        if (stripQuotes(words[i].raw).includes('==')) {
          push(i + 1);
          break;
        }
      }
    }
  }
  return starts.sort((a, b) => a - b);
}

/** 对象写法含变量、动态标记或通配符时不可定。
 *  命令族不参与判断：同一段命令文本可能经 cmd、PowerShell 或 POSIX shell 执行，
 *  出现过的标记一律取保守一侧。`~` 只在词首表示主目录，不把 8.3 短名里的 `~` 算进来；
 *  CMD 延迟变量 `!名字!` 按成对或词首的 `!` 认，词中单个 `!` 按字面名处理。 */
function permissionTokenIsDynamic(raw) {
  const t = stripQuotes(raw);
  if (t.length === 0) return true;
  if (t.includes('$') || t.includes('%') || t.includes('*') || t.includes('?')) return true;
  if (t.startsWith('~')) return true;
  return t.startsWith('!') || (t.match(/!/gu) ?? []).length >= 2;
}

/**
 * 拆一个 `sudo`/`doas` 合并短选项簇：从左向右找首个取值选项。
 * 取值选项在词尾时要消费下一个词；附着实参（`-uroot`、`-nD/etc`）只消费当前词。
 * `D`/`R` 是目录切换；`H` 是保留 HOME 的无值开关，不在这里消费下一词。
 */
function sudoShortCluster(raw) {
  if (!/^-[^-]/u.test(raw)) return null;
  const cluster = raw.slice(1);
  for (let index = 0; index < cluster.length; index += 1) {
    const option = cluster[index];
    if (option === 'D' || option === 'R') return { directory: true, consumesNext: index === cluster.length - 1 };
    if ('ugprtChTU'.includes(option)) return { directory: false, consumesNext: index === cluster.length - 1 };
  }
  return { directory: false, consumesNext: false };
}

/** 语句里是否出现目录切换：含显式目录命令，以及 `pwsh`/`env`/`wsl`/`sudo` 的全部目录切换选项。 */
function permissionHasDirectorySwitch(text) {
  for (const statement of splitStatements(text)) {
    const words = wordsWithOffsets(statement);
    for (let index = 0; index < words.length; index += 1) {
      const bare = permissionProgramTokenOf(words[index].raw).toLowerCase();
      if (bare === 'cd' || bare === 'chdir' || bare === 'set-location' || bare === 'push-location' || bare === 'pop-location'
        || bare === 'pushd' || bare === 'popd' || bare === 'sl') return true;
      const program = tokenBasename(bare);
      // PowerShell：`pwsh`/`powershell` 扫描全部启动选项，只把 `-wd`/`-WorkingDirectory`（含冒号绑定）
      // 判为目录切换；`-c`/`-Command` 是命令参数，绝不当作目录切换。
      if (program === 'pwsh' || program === 'powershell') {
        for (let c = index + 1; c < words.length; c += 1) {
          const rawToken = words[c].raw;
          const colon = rawToken.indexOf(':');
          const name = stripQuotes(colon === -1 ? rawToken : rawToken.slice(0, colon)).toLowerCase();
          const hasColon = colon !== -1;
          if (!name.startsWith('-')) break;
          if (isPsWorkingDirFlag(name)) return true;
          if (isPsCommandFlag(name) || isPsFileFlag(name) || isPsEncodedFlag(name)) break;
          if (isPsValueFlag(name)) {
            if (!hasColon) c += 1;
            continue;
          }
          if (isPsSwitchFlag(name)) continue;
          break;
        }
        continue;
      }
      // `env`：跳过环境变量赋值与前置选项（`-i`、`-u`、`FOO=1` 等），识别 `-C`/`--chdir`（含附着与组合短选项）
      // 以及 `-S`/`--split-string` 载荷里的目录切换。
      if (program === 'env') {
        for (let c = index + 1; c < words.length; c += 1) {
          const val = stripQuotes(words[c].raw);
          const low = val.toLowerCase();
          if (val === '--') break;
          if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(val)) continue;
          if (!val.startsWith('-') || val === '-') break;
          if (val === '-C' || /^-[i0v]*C/u.test(val) || low === '--chdir' || low.startsWith('--chdir=')) return true;
          if (val === '-S' || low === '--split-string' || low.startsWith('--split-string=') || /^-[i0v]*S.+$/u.test(val)) {
            const payload = stripQuotes(low.startsWith('--split-string=')
              ? val.slice(val.indexOf('=') + 1)
              : (/^-[i0v]*S.+$/u.test(val)
                ? val.slice(val.indexOf('S') + 1)
                : (c + 1 < words.length ? stripQuotes(words[c + 1].raw) : '')));
            if (payload.length > 0 && permissionHasDirectorySwitch(`env ${payload}`)) return true;
            if (val === '-S' || low === '--split-string') c += 1;
            continue;
          }
          if (val === '-u' || val === '-P' || low === '--unset' || low === '--block-signal' || low === '--default-signal' || low === '--ignore-signal') {
            c += 1;
            continue;
          }
          if (/^-[i0v]+[uP]$/u.test(val)) {
            c += 1;
            continue;
          }
          // 其余短选项或附着实参（`-i`、`-0`、`-v`、`-uPATH`、`--unset=...`）不消费下一词。
        }
        continue;
      }
      // `wsl`：跳过 `-d`/`-u`/`--shell-type` 等前置选项，识别 `--cd`/`--cd=` 与 `~`（主目录启动）。
      if (program === 'wsl') {
        for (let c = index + 1; c < words.length; c += 1) {
          const low = stripQuotes(words[c].raw).toLowerCase();
          if (low === '--' || low === '-e' || low === '--exec') break;
          if (low === '--cd' || low.startsWith('--cd=') || low === '~') return true;
          if (low === '-d' || low === '--distribution' || low === '-u' || low === '--user' || low === '--shell-type') {
            c += 1;
            continue;
          }
          if (low.startsWith('--distribution=') || low.startsWith('--user=') || low.startsWith('--shell-type=')) continue;
          if (low.startsWith('-')) continue;
          break;
        }
        continue;
      }
      // `sudo`/`doas`：跳过 `-u`、`-g`、`-C`（close-from）等前置选项，识别 `-D`/`-D<dir>`/`--chdir`/`-R`/`--chroot`。
      if (program === 'sudo' || program === 'doas') {
        for (let c = index + 1; c < words.length; c += 1) {
          const val = stripQuotes(words[c].raw);
          const low = val.toLowerCase();
          if (val === '--' || !val.startsWith('-')) break;
          if (val === '-D' || /^-D.+$/u.test(val) || low === '--chdir' || low.startsWith('--chdir=')
            || val === '-R' || /^-R.+$/u.test(val) || low === '--chroot' || low.startsWith('--chroot=')) return true;
          // 合并短选项里的目录切换：`-nD`、`-nD/etc` 仍表示 `-D`；末尾的 `u/g/p/r/t/C/h/T/U`
          // 需要一个取值，不能把下一词误当程序。
          if (/^-[^-]/u.test(val)) {
            const short = sudoShortCluster(val);
            if (short.directory) return true;
            if (short.consumesNext) {
              c += 1;
              continue;
            }
          }
          if (val === '-u' || val === '-g' || val === '-p' || val === '-r' || val === '-t' || val === '-C'
            || val === '-h' || val === '-T' || val === '-U'
            || low === '--user' || low === '--group' || low === '--prompt' || low === '--role' || low === '--type'
            || low === '--close-from' || low === '--host' || low === '--command-timeout' || low === '--other-user') {
            c += 1;
            continue;
          }
          // 附着短选项或 `--opt=val` 或无值开关（`-n`、`-E`、`-H` 等）不消费下一词。
        }
      }
    }
  }
  return false;
}

/** 新建一个识别结果。对象为空表示对象不可定；`exactOnly` 表示只有确切命令能覆盖。 */
function permissionChange(form, extra) {
  return {
    form,
    shape: 'broad',
    exactOnly: false,
    objects: [],
    objectIndeterminate: false,
    recursive: false,
    inheritance: false,
    references: [],
    settings: [],
    notes: [],
    ...extra,
  };
}

/** 拆授予项 `主体:掩码`。括号段可以是继承标志 `(OI)`，也可以是掩码列表
 *  `(RD,RA,REA,RC)`；只有登记为继承标志的项进 `flags`，其余按掩码位类解析。 */
function parseGrantEntry(raw) {
  const text = stripQuotes(raw);
  const colon = text.lastIndexOf(':');
  if (colon <= 0) return null;
  const subject = text.slice(0, colon);
  const maskText = text.slice(colon + 1);
  if (subject.length === 0 || maskText.length === 0) return null;
  const flags = [];
  const bits = [];
  const addMaskToken = (value) => {
    const lowered = value.trim().toLowerCase();
    if (lowered.length === 0) return;
    if (INHERIT_FLAG_TOKENS.has(lowered)) flags.push(lowered.toUpperCase());
    else bits.push(lowered);
  };
  const segments = maskText.match(/\([^)]*\)|[^()]+/gu) ?? [];
  for (const segment of segments) {
    const value = segment.trim();
    if (value.length === 0) continue;
    if (value.startsWith('(') && value.endsWith(')')) {
      for (const part of value.slice(1, -1).split(',')) addMaskToken(part);
    } else {
      for (const part of value.split(',')) addMaskToken(part);
    }
  }
  const classes = new Set();
  for (const token of bits) {
    if (READ_MASK_TOKENS.has(token)) classes.add('read');
    else if (EXEC_MASK_TOKENS.has(token)) classes.add('execute');
    else if (RX_MASK_TOKENS.has(token)) {
      classes.add('read');
      classes.add('execute');
    } else if (WRITE_MASK_TOKENS.has(token)) {
      classes.add('read');
      classes.add('write');
    } else if (MODIFY_MASK_TOKENS.has(token)) {
      classes.add('read');
      classes.add('write');
      classes.add('execute');
      classes.add('modify');
    } else if (FULL_MASK_TOKENS.has(token)) classes.add('full');
    else classes.add('unknown');
  }
  const inheritance = flags.length > 0;
  return {
    kind: 'grant',
    raw: text,
    subject,
    mask: maskText,
    flags,
    classes: [...classes],
    inheritance,
    readOrExecuteOnly: classes.size > 0 && [...classes].every((name) => name === 'read' || name === 'execute'),
  };
}

/** `chmod` 符号子句。 */
function parseChmodClause(clause) {
  const match = /^([ugoa]*)([+\-=])([rwxXst]*|[ugo])$/u.exec(clause);
  if (match === null) return null;
  const classes = match[1].length === 0 ? ['a'] : [...match[1]];
  const operator = match[2];
  const permission = match[3];
  if (permission === 'u' || permission === 'g' || permission === 'o') {
    return { kind: 'clause', raw: clause, classes, operator, reference: permission, bits: [], special: [], unrecognized: false };
  }
  const bits = [];
  const special = [];
  for (const ch of permission) {
    if (ch === 'r' || ch === 'x' || ch === 'X') bits.push(ch.toLowerCase());
    else if (ch === 'w') bits.push('w');
    else if (ch === 's' || ch === 't') special.push(ch);
    else return { kind: 'clause', raw: clause, classes, operator, bits: [], special: [], unrecognized: true };
  }
  return { kind: 'clause', raw: clause, classes, operator, bits, special, unrecognized: false };
}

/** `setfacl` 条目 `[标签]:[名称]:权限`；默认条目可带 `d:` 前缀。 */
function parseAclEntry(raw, isDefault) {
  const original = stripQuotes(raw);
  let text = original;
  let defaultEntry = isDefault;
  if (text.toLowerCase().startsWith('d:')) {
    defaultEntry = true;
    text = text.slice(2);
  }
  const parts = text.split(':');
  if (parts.length < 3) return null;
  const tag = parts[0].toLowerCase();
  if (!['u', 'g', 'o', 'm'].includes(tag)) return null;
  const name = parts.slice(1, -1).join(':');
  const perm = parts[parts.length - 1];
  const classes = new Set();
  for (const ch of perm) {
    if (ch === 'r') classes.add('read');
    else if (ch === 'w') classes.add('write');
    else if (ch === 'x' || ch === 'X') classes.add('execute');
  }
  return { kind: 'acl-entry', raw: original, tag, name, perm, isDefault: defaultEntry, classes: [...classes], readOrExecuteOnly: classes.size > 0 && [...classes].every((name2) => name2 === 'read' || name2 === 'execute') };
}


/** `icacls` 识别。 */
function parseIcaclsChange(words, start) {
  const args = words.slice(start + 1);
  const objects = [];
  let index = 0;
  while (index < args.length) {
    const token = stripQuotes(args[index].raw);
    // `--%` 是 CMD 的停止解析记号，本身不是对象。
    if (token === '--%') {
      index += 1;
      continue;
    }
    if (token.startsWith('/')) break;
    objects.push(token);
    index += 1;
  }
  const change = permissionChange('icacls');
  if (objects.length === 0) {
    change.objectIndeterminate = true;
    change.exactOnly = true;
  } else {
    change.objects = objects;
    if (objects.some((object) => permissionTokenIsDynamic(object))) {
      change.objectIndeterminate = true;
      change.exactOnly = true;
    }
  }
  let grantSeen = false;
  let ownerSeen = false;
  let opaqueSeen = false;
  let unknownSeen = false;
  for (; index < args.length; index += 1) {
    const text = stripQuotes(args[index].raw);
    const lowered = text.toLowerCase();
    if (!lowered.startsWith('/')) continue;
    const name = lowered.split(':')[0];
    if (name === '/grant') {
      const entries = [];
      let cursor = index + 1;
      while (cursor < args.length && !stripQuotes(args[cursor].raw).startsWith('/')) {
        const entry = parseGrantEntry(args[cursor].raw);
        if (entry === null) {
          change.exactOnly = true;
          change.notes.push('grant-entry-unparsed');
        } else {
          entries.push(entry);
          if (entry.inheritance) change.inheritance = true;
        }
        cursor += 1;
      }
      index = cursor - 1;
      grantSeen = true;
      if (entries.length === 0) {
        // `/grant` 后没有授予项：方向与值都认不出，只有确切命令能覆盖。
        change.exactOnly = true;
        change.notes.push('grant-entry-missing');
      }
      change.settings.push(...entries);
    } else if (name === '/remove') {
      // 只有不带后缀的 `/remove` 与 `/remove:d` 进核对；`/remove:g` 只删授予项，只可能收紧。
      // 多主体写法（如 `/remove:d Users Everyone`）必须保留全部主体，逐个核对。
      const subjects = [];
      let cursor = index + 1;
      while (cursor < args.length && !stripQuotes(args[cursor].raw).startsWith('/')) {
        const value = stripQuotes(args[cursor].raw).trim();
        if (value.length > 0) subjects.push(value);
        cursor += 1;
      }
      if (lowered === '/remove' || lowered === '/remove:d') {
        opaqueSeen = true;
        if (subjects.length === 0) {
          change.exactOnly = true;
          change.notes.push('icacls-remove-missing');
          change.settings.push({ kind: 'opaque', raw: lowered, detail: 'remove' });
        } else {
          for (const subject of subjects) {
            change.settings.push({ kind: 'opaque', raw: `${lowered} ${subject}`, detail: 'remove', subject });
          }
        }
      } else if (lowered !== '/remove:g') {
        opaqueSeen = true;
        change.exactOnly = true;
        change.notes.push(`icacls-remove-suffix:${lowered}`);
      }
      index = cursor - 1;
    } else if (name === '/inheritance' || name === '/inheritancelevel') {
      // 只有启用或移除继承（:e、:r）进核对；停用继承并把继承项复制成显式项（:d）现有访问不变。
      if (lowered.endsWith(':e') || lowered.endsWith(':r')) {
        change.inheritance = true;
        opaqueSeen = true;
        change.settings.push({ kind: 'opaque', raw: lowered, detail: 'inheritance' });
      } else if (!lowered.endsWith(':d')) {
        opaqueSeen = true;
        change.exactOnly = true;
        change.notes.push(`icacls-inheritance-suffix:${lowered}`);
      }
    } else if (name === '/reset') {
      opaqueSeen = true;
      change.settings.push({ kind: 'opaque', raw: lowered, detail: 'reset' });
    } else if (name === '/restore') {
      opaqueSeen = true;
      change.settings.push({ kind: 'opaque', raw: lowered, detail: 'restore' });
      if (index + 1 < args.length) change.references.push(stripQuotes(args[index + 1].raw));
      index += 1;
    } else if (name === '/substitute') {
      opaqueSeen = true;
      change.settings.push({ kind: 'opaque', raw: lowered, detail: 'substitute' });
    } else if (name === '/setowner') {
      opaqueSeen = true;
      ownerSeen = true;
      const value = index + 1 < args.length ? stripQuotes(args[index + 1].raw) : '';
      change.settings.push({ kind: 'owner', name: value, raw: `${lowered} ${value}` });
      index += 1;
    } else if (name === '/setintegritylevel') {
      opaqueSeen = true;
      const value = index + 1 < args.length ? stripQuotes(args[index + 1].raw) : '';
      change.settings.push({ kind: 'opaque', raw: `${lowered} ${value}`, detail: 'integrity' });
      index += 1;
    } else if (name === '/t') {
      change.recursive = true;
    } else if (name === '/c' || name === '/q') {
      // 不改变方向。
    } else if (name === '/verify') {
      // 只读检查，不改变访问控制。
    } else if (name === '/save' || name === '/findsid') {
      // 只读导出或查 SID；后随文件名、SID 是实参，不是对象。
      if (index + 1 < args.length && !stripQuotes(args[index + 1].raw).startsWith('/')) index += 1;
    } else if (name === '/deny') {
      // 添加拒绝项只可能收紧，不进核对；跳过它的条目。
      while (index + 1 < args.length && !stripQuotes(args[index + 1].raw).startsWith('/')) index += 1;
    } else if (name === '/l') {
      change.exactOnly = true;
      change.objectIndeterminate = true;
      change.notes.push('icacls-links');
    } else {
      // `icacls` 不接受开关缩写；未登记的开关进核对、只认确切命令。
      // 单独出现时也要返回值，不能被“没有修改开关”丢弃。
      unknownSeen = true;
      change.exactOnly = true;
      change.notes.push(`icacls-unknown-switch:${name}`);
    }
  }
  if (!grantSeen && !opaqueSeen && !unknownSeen) return null;
  if (grantSeen && !opaqueSeen && !change.exactOnly && !change.recursive && !change.inheritance
    && change.settings.every((setting) => setting.kind === 'grant' && setting.readOrExecuteOnly)) {
    change.shape = 'plain';
  }
  if (ownerSeen) change.shape = 'broad';
  return change;
}

/** `cacls` 识别。 */
function parseCaclsChange(words, start) {
  const args = words.slice(start + 1);
  const objects = [];
  let index = 0;
  while (index < args.length && !stripQuotes(args[index].raw).startsWith('/')) {
    objects.push(stripQuotes(args[index].raw));
    index += 1;
  }
  const change = permissionChange('cacls', { shape: 'broad' });
  if (objects.length === 0) {
    change.objectIndeterminate = true;
    change.exactOnly = true;
  } else {
    change.objects = objects;
    if (objects.some((object) => permissionTokenIsDynamic(object))) {
      change.objectIndeterminate = true;
      change.exactOnly = true;
    }
  }
  let seen = false;
  for (; index < args.length; index += 1) {
    const text = stripQuotes(args[index].raw);
    const lowered = text.toLowerCase();
    if (lowered === '/t') change.recursive = true;
    else if (lowered === '/g' || lowered === '/p') {
      seen = true;
      const entries = [];
      let cursor = index + 1;
      while (cursor < args.length && !stripQuotes(args[cursor].raw).startsWith('/')) {
        entries.push(stripQuotes(args[cursor].raw));
        cursor += 1;
      }
      if (entries.length === 0) {
        change.exactOnly = true;
        change.notes.push(`cacls-${lowered.slice(1)}-missing`);
      }
      if (lowered === '/g') {
        for (const entryText of entries) {
          const entry = parseGrantEntry(entryText);
          if (entry !== null) change.settings.push(entry);
          else change.exactOnly = true;
        }
      } else {
        // `/P user:perm [...]` 是整份替换：每个值都要被点名，不能只记一个开关。
        change.settings.push({ kind: 'opaque', raw: `/p ${entries.join(' ')}`, detail: 'replace', entries });
        if (entries.length === 0) change.exactOnly = true;
      }
      index = cursor - 1;
    } else if (lowered.startsWith('/s:')) {
      seen = true;
      change.settings.push({ kind: 'opaque', raw: lowered, detail: 'sddl' });
    } else if (lowered === '/e' || lowered === '/c' || lowered === '/i' || lowered === '/q' || lowered === '/l' || lowered === '/s') {
      // `/e` 只改变编辑方式；`/c`、`/i`、`/q` 只影响出错处理与输出；单独的 `/s`、`/l` 只读显示。
      // 它们都不单独构成变更。
    } else if (lowered === '/r' || lowered === '/d') {
      // `/r`、`/d` 只撤销或添加拒绝项，只可能收紧。
      index += 1;
    } else if (lowered.startsWith('/')) {
      seen = true;
      change.exactOnly = true;
      change.notes.push(`cacls-unknown-switch:${lowered.split(':')[0]}`);
    }
  }
  if (!seen) return null;
  return change;
}

/** `takeown` 识别。 */
function parseTakeownChange(words, start) {
  const args = words.slice(start + 1);
  const change = permissionChange('takeown', { shape: 'broad' });
  change.settings.push({ kind: 'owner', name: '', raw: 'takeown' });
  for (let index = 0; index < args.length; index += 1) {
    const text = stripQuotes(args[index].raw);
    const lowered = text.toLowerCase();
    if (lowered === '/f') {
      let cursor = index + 1;
      while (cursor < args.length && !stripQuotes(args[cursor].raw).startsWith('/')) {
        change.objects.push(stripQuotes(args[cursor].raw));
        cursor += 1;
      }
      index = cursor - 1;
    } else if (lowered === '/r') {
      change.recursive = true;
    } else if (lowered === '/d') {
      index += 1;
    } else if (lowered === '/s') {
      // `/s` 指定远程主机，`/f` 里的路径在远程机器上，无法与本机点名对象比较。
      change.objectIndeterminate = true;
      change.exactOnly = true;
      index += 1;
    } else if (lowered === '/a' || lowered === '/skipsl') {
      change.notes.push(`takeown-option:${lowered}`);
    } else if (lowered.startsWith('/')) {
      change.exactOnly = true;
      change.notes.push(`takeown-unknown-switch:${lowered}`);
    }
  }
  if (change.objects.length === 0 || change.objects.some((object) => permissionTokenIsDynamic(object))) {
    change.objectIndeterminate = true;
    change.exactOnly = true;
  }
  return change;
}

/** `Set-Acl` 识别（整份替换，只有确切命令能覆盖）。 */
function parseSetAclChange(words, start) {
  const args = words.slice(start + 1);
  const objects = [];
  let objectIndeterminate = false;
  for (let index = 0; index < args.length; index += 1) {
    const text = stripQuotes(args[index].raw);
    const lowered = text.toLowerCase();
    if (lowered === '-path' || lowered === '-literalpath') {
      const value = args[index + 1];
      if (value === undefined) objectIndeterminate = true;
      else {
        for (const part of stripQuotes(value.raw).split(',')) {
          if (part.trim().length > 0) objects.push(part.trim());
        }
      }
      index += 1;
    } else if (lowered === '-inputobject') {
      objectIndeterminate = true;
      index += 1;
    } else if (lowered.startsWith('-')) {
      if (lowered === '-aclobject' || lowered === '-sddl') index += 1;
      else if (lowered === '-passthru' || lowered === '-whatif' || lowered === '-confirm') {
        // 无值开关；后面的路径仍是对象。
      } else objectIndeterminate = true;
    } else if (objects.length === 0 && !objectIndeterminate) {
      objects.push(text);
    }
  }
  return permissionChange('set-acl', {
    shape: 'broad',
    exactOnly: true,
    objects,
    objectIndeterminate: objectIndeterminate || objects.length === 0,
    settings: [{ kind: 'opaque', raw: 'set-acl', detail: 'replace' }],
  });
}

/** .NET `::SetAccessControl(` 与实例 `.SetAccessControl(` 识别：静态调用取首个字符串常量，实例调用标不可定。 */
function parseDotnetAclFromText(text) {
  const staticMatch = /::\s*setaccesscontrol\s*\(\s*(?:"([^"]*)"|'([^']*)')/iu.exec(text);
  const object = staticMatch === null ? '' : (staticMatch[1] ?? staticMatch[2] ?? '');
  const literal = object.length > 0 && !permissionTokenIsDynamic(object);
  return permissionChange('dotnet-acl', {
    shape: 'broad',
    exactOnly: true,
    objects: literal ? [object] : [],
    objectIndeterminate: !literal,
    settings: [{ kind: 'opaque', raw: 'setaccesscontrol', detail: 'replace' }],
  });
}

/** 语句在引号与嵌套块（`$(...)`/`@(...)`/`{...}`）之外是否直接调用了 `.SetAccessControl(` 或 `::SetAccessControl(`。 */
function hasTopLevelSetAccessControl(statement) {
  let quote = '';
  let braceDepth = 0;
  let subExprDepth = 0;
  let visible = '';
  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i];
    if (quote !== '') {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if ((ch === '$' || ch === '@') && statement[i + 1] === '(') {
      subExprDepth += 1;
      i += 1;
      continue;
    }
    if (subExprDepth > 0) {
      if (ch === '(') subExprDepth += 1;
      else if (ch === ')') subExprDepth -= 1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      continue;
    }
    if (braceDepth === 0) visible += ch;
  }
  return /(?:\.|::)\s*setaccesscontrol\s*\(/iu.test(visible);
}

/** `chmod` 识别。 */
function parseChmodChange(words, start) {
  const args = words.slice(start + 1);
  const change = permissionChange('chmod');
  const clauses = [];
  const values = [];
  let mode = null;
  let referenceMode = false;
  let afterDoubleDash = false;
  let index = 0;
  for (; index < args.length; index += 1) {
    const text = stripQuotes(args[index].raw);
    const lowered = text.toLowerCase();
    if (mode === null) {
      if (!afterDoubleDash && lowered === '--') {
        // 选项结束标记本身不是模式；后面的 token 才是模式与对象（`chmod -- 777 文件`）。
        afterDoubleDash = true;
        if (referenceMode) continue;
        if (index + 1 < args.length) {
          mode = stripQuotes(args[index + 1].raw);
          index += 1;
        }
        continue;
      } else if (!afterDoubleDash && (text === '-R' || lowered === '--recursive')) {
        // 大写 `-R` 是递归；小写 `-r` 是移除读位的符号模式，不能混同。
        change.recursive = true;
      } else if (!afterDoubleDash && (lowered === '--reference' || lowered.startsWith('--reference='))) {
        const value = lowered.startsWith('--reference=') ? text.slice(text.indexOf('=') + 1) : (args[index + 1] === undefined ? '' : stripQuotes(args[index + 1].raw));
        if (!lowered.startsWith('--reference=')) index += 1;
        change.references.push(value);
        referenceMode = true;
      } else if (!afterDoubleDash && (lowered === '-h' || lowered === '--no-dereference' || lowered === '--dereference')) {
        change.exactOnly = true;
        change.objectIndeterminate = true;
        change.notes.push('chmod-links');
      } else if (!afterDoubleDash && ['-v', '--verbose', '-c', '--changes', '-f', '--silent', '--quiet', '--preserve-root', '--no-preserve-root'].includes(lowered)) {
        // 不影响方向。
      } else if (!afterDoubleDash && lowered.startsWith('--')) {
        change.exactOnly = true;
        change.notes.push(`chmod-unknown-option:${lowered}`);
      } else if (!afterDoubleDash && text.startsWith('-') && text.length > 1 && !/^-[rwxXst]+$/u.test(text)) {
        change.exactOnly = true;
        change.notes.push(`chmod-unknown-option:${lowered}`);
      } else {
        // `-t`、`-r`、`-x` 一类是符号子句（减法），不是选项；`--reference` 之后没有模式，后面的操作数都是对象。
        if (referenceMode) change.objects.push(text);
        else mode = text;
      }
    } else if (!afterDoubleDash && lowered === '--') {
      afterDoubleDash = true;
    } else if (!afterDoubleDash && (text === '-R' || lowered === '--recursive')) {
      change.recursive = true;
    } else if (!afterDoubleDash && text.startsWith('-') && text.length > 1 && !/^-[rwxXst]+$/u.test(text)) {
      if (lowered === '-h' || lowered === '--no-dereference') {
        change.exactOnly = true;
        change.notes.push('chmod-links');
      } else {
        change.exactOnly = true;
        change.notes.push(`chmod-unknown-option:${lowered}`);
      }
    } else {
      change.objects.push(text);
    }
  }
  if (mode === null && !referenceMode) return null;
  if (mode === null) {
    // `chmod --reference=<文件> <对象>`：模式来自参考文件，参考文件是设置值，不是对象，也不是确切命令限定。
    change.settings = [{ kind: 'opaque', raw: change.references[0] ?? '', detail: 'reference' }];
    change.shape = 'broad';
    if (change.objects.length === 0 || change.objects.some((object) => permissionTokenIsDynamic(object))) {
      change.objectIndeterminate = true;
      change.exactOnly = true;
    }
    return change;
  }
  let severity = 'plain';
  let entering = false;
  if (/^0*[0-7]{1,4}$/u.test(mode)) {
    const trimmed = mode.replace(/^0+/u, '') || '0';
    const digits = trimmed.padStart(3, '0');
    const special = digits.length === 4 ? Number(digits[0]) : 0;
    const low = digits.slice(-3);
    const hasSpecial = (special & 6) !== 0;
    const hasSticky = (special & 1) !== 0;
    const groupBits = Number(low[1]);
    const otherBits = Number(low[2]);
    const bits = [];
    if ((groupBits & 4) !== 0 || (otherBits & 4) !== 0) bits.push('r');
    if ((groupBits & 2) !== 0 || (otherBits & 2) !== 0) bits.push('w');
    if ((groupBits & 1) !== 0 || (otherBits & 1) !== 0) bits.push('x');
    // 组位与其他位都是零、也不含特权位时按写法只可能收紧（600、700），不进核对。
    if (hasSpecial || groupBits !== 0 || otherBits !== 0) {
      entering = true;
      if (hasSpecial || bits.includes('w')) severity = 'broad';
    }
    values.push({ kind: 'mode', raw: mode, text: mode, digits, low, special, hasSpecial, hasSticky, bits, classes: ['g', 'o'] });
  } else {
    for (const rawClause of mode.split(',')) {
      const clause = parseChmodClause(rawClause.trim());
      if (clause === null || clause.unrecognized) {
        change.exactOnly = true;
        change.notes.push('chmod-clause-unrecognized');
        entering = true;
        continue;
      }
      clauses.push(clause);
      let clauseEnters = false;
      if (clause.reference !== undefined) {
        clauseEnters = true;
        severity = 'broad';
      } else if (clause.classes.every((name) => name === 'u')) {
        // 只改属主的位只涉及自己的文件；设置特权位（u+s）与移除粘滞位（-t）仍是放宽。
        if ((clause.operator === '+' || clause.operator === '=') && clause.special.includes('s')) {
          clauseEnters = true;
          severity = 'broad';
        } else if (clause.operator === '-' && clause.special.includes('t')) {
          clauseEnters = true;
          severity = 'broad';
        }
      } else if (clause.operator === '+' || clause.operator === '=') {
        if (clause.special.includes('s') || clause.bits.includes('w')) {
          clauseEnters = true;
          severity = 'broad';
        } else if (clause.bits.some((bit) => bit === 'r' || bit === 'x')) {
          clauseEnters = true;
        }
      } else if (clause.operator === '-' && clause.special.includes('t')) {
        clauseEnters = true;
        severity = 'broad';
      }
      if (clauseEnters) {
        entering = true;
        values.push(clause);
      }
    }
  }
  if (!entering) return null;
  if (change.objects.length === 0) {
    change.objectIndeterminate = true;
    change.exactOnly = true;
  } else if (change.objects.some((object) => permissionTokenIsDynamic(object))) {
    change.objectIndeterminate = true;
    change.exactOnly = true;
  }
  change.settings = values;
  change.shape = severity;
  if (change.recursive || change.references.length > 0) change.shape = 'broad';
  if (change.exactOnly) change.shape = change.shape === 'plain' ? 'indeterminable' : change.shape;
  return change;
}

/** `chown`／`chgrp` 识别。`--reference` 下不消费首个位置参数作为所有者，所有位置参数均为目标对象。 */
function parseChownChange(form, words, start) {
  const args = words.slice(start + 1);
  const change = permissionChange(form, { shape: 'broad' });
  const settings = [];
  let owner = null;
  let referenceMode = false;
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const text = stripQuotes(args[index].raw);
    const lowered = text.toLowerCase();
    if (!afterDoubleDash && lowered === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && (text === '-R' || lowered === '--recursive')) {
      change.recursive = true;
      continue;
    }
    if (!afterDoubleDash && (lowered === '--reference' || lowered.startsWith('--reference='))) {
      const value = lowered.startsWith('--reference=') ? text.slice(text.indexOf('=') + 1) : (args[index + 1] === undefined ? '' : stripQuotes(args[index + 1].raw));
      if (!lowered.startsWith('--reference=')) index += 1;
      change.references.push(value);
      referenceMode = true;
      continue;
    }
    if (!afterDoubleDash && ['-c', '--changes', '-f', '--silent', '--quiet', '-v', '--verbose', '-h', '--no-dereference', '--dereference', '--preserve-root', '--no-preserve-root'].includes(lowered)) {
      continue;
    }
    if (!afterDoubleDash && (lowered === '--from' || lowered.startsWith('--from='))) {
      if (!lowered.includes('=')) index += 1;
      continue;
    }
    if (!afterDoubleDash && lowered.startsWith('-') && lowered.length > 1) {
      change.exactOnly = true;
      change.notes.push(`${form}-unknown-option:${lowered}`);
      continue;
    }
    if (!referenceMode && owner === null) {
      owner = text;
    } else {
      change.objects.push(text);
    }
  }
  if (referenceMode) {
    const ref = change.references[0] ?? '';
    settings.push({ kind: 'opaque', raw: ref, detail: 'reference' });
    if (ref.length === 0 || permissionTokenIsDynamic(ref)) change.exactOnly = true;
  } else if (owner === null) {
    change.objectIndeterminate = true;
    change.exactOnly = true;
  } else if (form === 'chown') {
    const parts = owner.split(':');
    settings.push({ kind: 'owner', name: parts[0] ?? '', raw: owner });
    if (parts.length > 1) settings.push({ kind: 'group', name: parts.slice(1).join(':'), raw: owner });
  } else {
    settings.push({ kind: 'group', name: owner, raw: owner });
  }
  change.settings = settings;
  if (change.objects.length === 0) {
    change.objectIndeterminate = true;
    change.exactOnly = true;
  } else if (change.objects.some((object) => permissionTokenIsDynamic(object))) {
    change.objectIndeterminate = true;
    change.exactOnly = true;
  }
  return change;
}

/** `setfacl` 识别。`getfacl` 风格的 `-m`／`--modify`、`--set`、`--restore` 及合并短选项都进核对。 */
function parseSetfaclChange(words, start) {
  const args = words.slice(start + 1);
  const change = permissionChange('setfacl');
  const entries = [];
  let isDefault = false;
  let relevant = false;
  let index = 0;
  const nextValue = () => (args[index + 1] === undefined ? '' : stripQuotes(args[index + 1].raw));
  const addEntries = (value) => {
    for (const raw of value.split(',')) {
      const entry = parseAclEntry(raw.trim(), isDefault);
      if (entry === null) {
        change.exactOnly = true;
        change.notes.push('setfacl-entry-unparsed');
      } else {
        entries.push(entry);
        if (entry.isDefault) change.inheritance = true;
      }
    }
  };
  const parseModify = (attached) => {
    relevant = true;
    const value = attached !== undefined && attached.length > 0 ? attached : nextValue();
    if (attached === undefined || attached.length === 0) index += 1;
    addEntries(value);
  };
  for (; index < args.length; index += 1) {
    const text = stripQuotes(args[index].raw);
    const lowered = text.toLowerCase();
    if (lowered === '--') {
      index += 1;
      break;
    }
    if (lowered === '--test' || lowered === '--version' || lowered === '--help') return null;
    if (lowered === '--no-mask' || lowered === '--mask' || lowered === '--logical' || lowered === '--physical' || lowered === '--tabular') {
      if (lowered === '--logical' || lowered === '--physical') change.notes.push(`setfacl-option:${lowered}`);
      continue;
    }
    if (lowered === '--recursive') {
      change.recursive = true;
      continue;
    }
    if (lowered === '--default') {
      isDefault = true;
      change.inheritance = true;
      continue;
    }
    if (lowered === '--modify') {
      parseModify(undefined);
      continue;
    }
    if (lowered.startsWith('--modify=')) {
      parseModify(text.slice(text.indexOf('=') + 1));
      continue;
    }
    if (lowered === '--set') {
      relevant = true;
      change.exactOnly = true;
      change.settings.push({ kind: 'opaque', raw: lowered, detail: 'replace' });
      if (args[index + 1] !== undefined) {
        addEntries(nextValue());
        index += 1;
      }
      continue;
    }
    if (lowered.startsWith('--set=')) {
      relevant = true;
      change.exactOnly = true;
      change.settings.push({ kind: 'opaque', raw: lowered, detail: 'replace' });
      addEntries(text.slice(text.indexOf('=') + 1));
      continue;
    }
    if (lowered === '--modify-file' || lowered === '--remove-file' || lowered === '--set-file' || lowered === '--restore'
      || lowered.startsWith('--modify-file=') || lowered.startsWith('--remove-file=') || lowered.startsWith('--set-file=') || lowered.startsWith('--restore=')) {
      relevant = true;
      change.exactOnly = true;
      change.settings.push({ kind: 'opaque', raw: lowered, detail: 'reference' });
      if (lowered.includes('=')) {
        change.references.push(text.slice(text.indexOf('=') + 1));
      } else if (args[index + 1] !== undefined) {
        change.references.push(nextValue());
        index += 1;
      }
      continue;
    }
    if (lowered === '--remove' || lowered.startsWith('--remove=')) {
      relevant = true;
      change.settings.push({ kind: 'opaque', raw: lowered, detail: 'remove' });
      if (!lowered.includes('=') && args[index + 1] !== undefined) index += 1;
      continue;
    }
    if (lowered === '--remove-all' || lowered === '--remove-default') {
      relevant = true;
      change.settings.push({ kind: 'opaque', raw: lowered, detail: 'clear' });
      continue;
    }
    if (lowered.startsWith('--')) {
      relevant = true;
      change.exactOnly = true;
      change.notes.push(`setfacl-unknown-option:${lowered}`);
      continue;
    }
    if (lowered.startsWith('-')) {
      let at = 1;
      let modified = false;
      while (at < text.length) {
        const flag = text[at];
        if (flag === 'R' || flag === 'r') {
          change.recursive = true;
          at += 1;
        } else if (flag === 'd') {
          isDefault = true;
          change.inheritance = true;
          at += 1;
        } else if (flag === 'n' || flag === 'L' || flag === 'P') {
          // `-n`（`--no-mask`）、`-L`（`--logical`）、`-P`（`--physical`）不取值，继续解析组合短选项后续标志。
          if (flag === 'L' || flag === 'P') change.notes.push(`setfacl-option:-${flag}`);
          at += 1;
        } else if (flag === 'v' || flag === 'h') {
          return null;
        } else if (flag === 'm') {
          parseModify(text.slice(at + 1));
          modified = true;
          break;
        } else if (flag === 'M' || flag === 'X') {
          relevant = true;
          change.exactOnly = true;
          change.settings.push({ kind: 'opaque', raw: lowered, detail: 'reference' });
          if (text.length > at + 1) change.references.push(text.slice(at + 1));
          else if (args[index + 1] !== undefined) {
            change.references.push(nextValue());
            index += 1;
          }
          modified = true;
          break;
        } else if (flag === 'x') {
          relevant = true;
          change.settings.push({ kind: 'opaque', raw: lowered, detail: 'remove' });
          if (text.length > at + 1) {
            // 与 `-x u:alice` 等价的附着写法；值本身不是本次设置的技术原样。
          } else if (args[index + 1] !== undefined) index += 1;
          modified = true;
          break;
        } else if (flag === 'b' || flag === 'k') {
          relevant = true;
          change.settings.push({ kind: 'opaque', raw: flag === 'b' ? '--remove-all' : '--remove-default', detail: 'clear' });
          at += 1;
        } else {
          // 未知短选项记 exactOnly 并继续扫描簇内其余字符，避免吞掉紧随其后的 `m`/`x`/`b`/`k`。
          relevant = true;
          change.exactOnly = true;
          change.notes.push(`setfacl-unknown-option:-${flag}`);
          at += 1;
        }
      }
      if (!modified && text.length === 1) {
        change.exactOnly = true;
        change.notes.push(`setfacl-unknown-option:${lowered}`);
      }
      continue;
    }
    change.objects.push(text);
  }
  for (; index < args.length; index += 1) {
    change.objects.push(stripQuotes(args[index].raw));
  }
  if (!relevant) return null;
  change.settings.push(...entries);
  if (change.objects.length === 0) {
    change.objectIndeterminate = true;
    change.exactOnly = true;
  } else if (change.objects.some((object) => permissionTokenIsDynamic(object))) {
    change.objectIndeterminate = true;
    change.exactOnly = true;
  }
  const plain = !change.exactOnly && !change.recursive && !isDefault
    && entries.length > 0 && entries.every((entry) => !entry.isDefault && entry.readOrExecuteOnly);
  change.shape = plain ? 'plain' : 'broad';
  return change;
}

/** 技能脚本已知参数（按脚本 `param(...)`：Path、AllowRoot、Out、Restore）。 */
const SKILL_SCRIPT_PARAMS = ['path', 'allowroot', 'out', 'restore'];

/** 按 PowerShell 无歧义前缀解析技能脚本参数；`-Allow` 这类唯一前缀按 `-AllowRoot` 绑定。 */
function skillParamOf(raw) {
  const text = stripQuotes(raw);
  if (!text.startsWith('-') || text.length < 2) return null;
  const body = text.slice(1);
  const colon = body.indexOf(':');
  const name = (colon === -1 ? body : body.slice(0, colon)).toLowerCase();
  const attached = colon === -1 ? undefined : body.slice(colon + 1);
  const matches = SKILL_SCRIPT_PARAMS.filter((param) => param.startsWith(name));
  if (matches.length === 0) return { kind: 'unknown', name, attached: undefined };
  if (matches.length > 1) return { kind: 'ambiguous', name, attached: undefined };
  return { kind: matches[0], name: matches[0], abbreviated: name !== matches[0], attached };
}

/** 技能脚本 `diagnose-windows-sandbox-acl.ps1` 识别：带 `-AllowRoot`（或它的无歧义前缀）才进核对。 */
function parseSkillChange(words, start) {
  const args = words.slice(start + 1);
  const change = permissionChange('skill-acl', { shape: 'broad' });
  let allowRoot = null;
  let abbreviated = false;
  let restore = false;
  for (let index = 0; index < args.length; index += 1) {
    const param = skillParamOf(args[index].raw);
    if (param === null) continue;
    if (param.kind === 'allowroot') {
      const nextRaw = args[index + 1] === undefined ? undefined : args[index + 1].raw;
      const separate = param.attached === undefined && nextRaw !== undefined && !stripQuotes(nextRaw).startsWith('-');
      const value = param.attached !== undefined
        ? stripQuotes(param.attached)
        : (separate ? stripQuotes(nextRaw) : '');
      if (value.length === 0) {
        change.exactOnly = true;
        change.notes.push('skill-allowroot-missing');
      } else {
        allowRoot = value;
        if (param.abbreviated) abbreviated = true;
      }
      if (separate) index += 1;
    } else if (param.kind === 'path' || param.kind === 'out' || param.kind === 'restore') {
      const nextRaw = args[index + 1] === undefined ? undefined : args[index + 1].raw;
      const separate = param.attached === undefined && nextRaw !== undefined && !stripQuotes(nextRaw).startsWith('-');
      if (param.kind === 'restore') restore = true;
      if (param.kind === 'restore' && param.attached !== undefined) change.references.push(stripQuotes(param.attached));
      else if (param.kind === 'restore' && separate) change.references.push(stripQuotes(nextRaw));
      if (param.attached === undefined && !separate) {
        change.exactOnly = true;
        change.notes.push(`skill-${param.kind}-missing`);
      }
      if (separate) index += 1;
    } else {
      // 表外参数按“进核对、只认确切命令”处理。
      change.exactOnly = true;
      change.notes.push(`skill-unknown-parameter:${param.name}`);
    }
  }
  if (allowRoot === null) return null;
  change.objects.push(allowRoot);
  if (abbreviated || permissionTokenIsDynamic(allowRoot)) {
    change.objectIndeterminate = true;
    change.exactOnly = true;
  }
  // 恢复模式的应用结果来自备份文件，按 opaque/restore 只认备份路径或确切命令；
  // 修复模式才是给登录用户完全控制。
  change.settings.push(restore
    ? { kind: 'opaque', detail: 'restore', raw: 'skill-acl' }
    : { kind: 'owner', name: '', raw: 'skill-acl' });
  return change;
}


/** 前缀程序的选项与实参跳过，返回下一个 token 的下标；`null` 表示不是前缀程序，`-1` 表示认不出。 */
function permissionPrefixSkip(words, index) {
  const program = tokenBasename(stripQuotes(words[index].raw)).toLowerCase();
  if (!POSIX_PREFIX_PROGRAMS.has(program)) return null;
  let cursor = index + 1;
  const text = (i) => (i < words.length ? stripQuotes(words[i].raw) : '');
  const lower = (i) => text(i).toLowerCase();
  if (program === 'wsl' || program === 'wsl.exe') {
    while (cursor < words.length) {
      const value = lower(cursor);
      if (value === '--' || value === '-e' || value === '--exec') {
        cursor += 1;
        break;
      }
      if (value === '~') {
        cursor += 1;
        continue;
      }
      if (value === '-d' || value === '--distribution' || value === '-u' || value === '--user' || value === '--cd' || value === '--shell-type') cursor += 2;
      else if (value.startsWith('--distribution=') || value.startsWith('--user=') || value.startsWith('--cd=') || value.startsWith('--shell-type=')) cursor += 1;
      else if (value.startsWith('-')) cursor += 1;
      else break;
    }
    return cursor < words.length ? cursor : -1;
  }
  if (program === 'nohup') return cursor < words.length ? cursor : -1;
  if (program === 'sudo' || program === 'doas') {
    while (cursor < words.length) {
      const raw = text(cursor);
      const value = raw.toLowerCase();
      if (!raw.startsWith('-')) return cursor;
      if (raw === '--') {
        cursor += 1;
        return cursor < words.length ? cursor : -1;
      }
      if (raw === '-u' || raw === '-g' || raw === '-p' || raw === '-r' || raw === '-t' || raw === '-D'
        || raw === '-C' || raw === '-h' || raw === '-T' || raw === '-U' || raw === '-R'
        || value === '--user' || value === '--group' || value === '--prompt' || value === '--role' || value === '--type'
        || value === '--chdir' || value === '--close-from' || value === '--host' || value === '--command-timeout'
        || value === '--other-user' || value === '--chroot') {
        cursor += 2;
      } else if (/^-[^-]/u.test(raw)) {
        // 合并短选项：从左往右找到首个取值选项；附着实参只消费当前词，词尾取值才消费下一词。
        const short = sudoShortCluster(raw);
        if (short.directory) cursor += short.consumesNext ? 2 : 1;
        else if (short.consumesNext) cursor += 2;
        else cursor += 1;
      } else if (/^-[ugprtDChTUR].+$/u.test(raw) || value.includes('=')) {
        cursor += 1;
      } else {
        cursor += 1;
      }
    }
    return -1;
  }
  if (program === 'nice') {
    while (cursor < words.length) {
      const raw = text(cursor);
      const value = raw.toLowerCase();
      if (raw === '-n' || value === '--adjustment') cursor += 2;
      else if (/^-n.+$/u.test(raw) || value.startsWith('--adjustment=') || /^[-+]\d+$/u.test(raw)) cursor += 1;
      else if (raw === '--') {
        cursor += 1;
        return cursor < words.length ? cursor : -1;
      } else break;
    }
    return cursor < words.length ? cursor : -1;
  }
  if (program === 'env') {
    while (cursor < words.length) {
      const raw = text(cursor);
      const value = raw.toLowerCase();
      if (raw === '--') {
        cursor += 1;
        return cursor < words.length ? cursor : -1;
      }
      // `env -S`／`--split-string` 把内层命令包在实参字符串里，交由 `permissionInnerTexts` 拆解。
      if (raw === '-S' || value === '--split-string' || value.startsWith('--split-string=') || /^-[i0v]*S/u.test(raw)) {
        return null;
      }
      if (raw === '-' || raw === '-i' || raw === '-0' || raw === '-v' || /^-[i0v]+$/u.test(raw)
        || value.startsWith('--ignore') || value.startsWith('--null') || value.startsWith('--debug')) {
        cursor += 1;
      } else if (raw === '-u' || raw === '-C' || raw === '-P' || /^-[i0v]+[uCP]$/u.test(raw)
        || value === '--unset' || value === '--chdir' || value === '--block-signal' || value === '--default-signal' || value === '--ignore-signal') {
        cursor += 2;
      } else if (/^-[i0v]*[uCP].+$/u.test(raw)
        || value.startsWith('--unset=') || value.startsWith('--chdir=')
        || value.startsWith('--block-signal=') || value.startsWith('--default-signal=') || value.startsWith('--ignore-signal=')) {
        cursor += 1;
      } else if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(raw)) {
        cursor += 1;
      } else if (raw.startsWith('-')) {
        return -1;
      } else {
        return cursor < words.length ? cursor : -1;
      }
    }
    return -1;
  }
  if (program === 'time') {
    // GNU time：`-o FILE`、`-f FMT` 取值，其余登记选项不取值。
    while (cursor < words.length) {
      const value = lower(cursor);
      if (value === '--') {
        cursor += 1;
        return cursor < words.length ? cursor : -1;
      }
      if (value === '-p' || value === '-v' || value === '-a' || value === '-l' || value === '--portability' || value === '--verbose' || value === '--append') cursor += 1;
      else if (value === '-o' || value === '--output' || value === '-f' || value === '--format') cursor += 2;
      else if (/^-[of].+$/u.test(value) || value.startsWith('--output=') || value.startsWith('--format=')) cursor += 1;
      else if (value.startsWith('-')) return -1;
      else return cursor < words.length ? cursor : -1;
    }
    return -1;
  }
  if (program === 'setsid') {
    // GNU setsid：`-f`、`-w`、`-c` 都是无值开关。
    while (cursor < words.length) {
      const value = lower(cursor);
      if (value === '--') {
        cursor += 1;
        return cursor < words.length ? cursor : -1;
      }
      if (value === '-f' || value === '--fork' || value === '-w' || value === '--wait' || value === '-c' || value === '--ctty') cursor += 1;
      else if (value.startsWith('-')) return -1;
      else return cursor < words.length ? cursor : -1;
    }
    return -1;
  }
  // timeout：选项之后是一个时长实参，再之后才是命令。
  while (cursor < words.length) {
    const raw = text(cursor);
    const value = raw.toLowerCase();
    if (value === '--') {
      cursor += 1;
      break;
    }
    if (value === '-s' || value === '-k' || value === '--signal' || value === '--kill-after') cursor += 2;
    else if (/^-[sk].+$/iu.test(raw) || value.startsWith('--signal=') || value.startsWith('--kill-after=')) cursor += 1;
    else if (value === '-v' || value === '--verbose' || value === '--preserve-status' || value === '--foreground') cursor += 1;
    else if (value.startsWith('-')) return -1;
    else break;
  }
  cursor += 1; // 时长
  return cursor < words.length ? cursor : -1;
}

/** `xargs`／`parallel` 的选项跳过：返回内层修改程序的下标，`-1` 表示认不出。
 *  对象由输入逐个代入，识别到内层修改后由调用方统一置为不可定。 */
const XARGS_LONG_WITH_VALUE = new Set([
  '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-chars', '--process-slot-var',
]);
const XARGS_LONG_OPTIONAL_VALUE = new Set(['--replace', '--eof', '--max-lines']);
const XARGS_LONG_WITHOUT_VALUE = new Set([
  '--null', '--no-run-if-empty', '--verbose', '--interactive', '--exit', '--show-limits', '--open-tty',
]);
function permissionIndirectSkip(words, index) {
  const program = tokenBasename(stripQuotes(words[index].raw)).toLowerCase();
  let cursor = index + 1;
  const valueAt = (i) => (i < words.length ? stripQuotes(words[i].raw) : '');
  if (program === 'xargs') {
    while (cursor < words.length) {
      const value = valueAt(cursor);
      if (value === '--') {
        cursor += 1;
        break;
      }
      if (!value.startsWith('-') || value === '-') break;
      if (value.startsWith('--')) {
        const eq = value.indexOf('=');
        const name = (eq === -1 ? value : value.slice(0, eq)).toLowerCase();
        if (XARGS_LONG_WITH_VALUE.has(name)) {
          cursor += eq === -1 ? 2 : 1;
          continue;
        }
        if (XARGS_LONG_OPTIONAL_VALUE.has(name) || XARGS_LONG_WITHOUT_VALUE.has(name)) {
          cursor += 1;
          continue;
        }
        return -1;
      }
      // POSIX/GNU 短选项簇：`-0r` 连续解析；`-i`/`-l`/`-e` 实参可选（不消费下一词）；
      // `-I`/`-L`/`-n`/`-P`/`-s`/`-a`/`-d`/`-E` 实参必选（可附着在同一 token 如 `-L1`、`-I{}`）。
      let consumedNext = false;
      let unknown = false;
      for (let k = 1; k < value.length; k += 1) {
        const ch = value[k];
        if (ch === '0' || ch === 'r' || ch === 't' || ch === 'p' || ch === 'x' || ch === 'o') continue;
        if (ch === 'i' || ch === 'l' || ch === 'e') break;
        if (ch === 'a' || ch === 'd' || ch === 'E' || ch === 'I' || ch === 'L' || ch === 'n' || ch === 'P' || ch === 's') {
          if (k + 1 >= value.length) consumedNext = true;
          break;
        }
        unknown = true;
        break;
      }
      if (unknown) return -1;
      cursor += consumedNext ? 2 : 1;
    }
    return cursor < words.length ? cursor : -1;
  }
  if (program === 'parallel') {
    while (cursor < words.length) {
      const value = valueAt(cursor);
      if (value === '--') {
        cursor += 1;
        break;
      }
      if (!value.startsWith('-') || value === '-') break;
      if (/^--(?:jobs|max-args|max-lines|max-chars|tmpdir|results|joblog|sshlogin|sshloginfile|env|workdir|wd|delay|timeout|retries)(?:=|$)/u.test(value)
        || /^-[jJnNlLsS](?:.|$)/u.test(value)) {
        cursor += value.includes('=') || value.length > 2 ? 1 : 2;
        continue;
      }
      cursor += 1;
    }
    return cursor < words.length ? cursor : -1;
  }
  return null;
}

/** `-EncodedCommand` 的 Base64 文本解成 UTF-16LE 命令文本；解不出返回 `null`。 */
function decodeEncodedCommand(value) {
  const text = value.trim();
  if (text.length === 0) return null;
  try {
    const decoded = Buffer.from(text, 'base64').toString('utf16le');
    return decoded.trim().length === 0 ? null : decoded;
  } catch {
    return null;
  }
}

/** 包装解释器与 `env -S` 的内层命令文本；没有可静态提取的内层时返回空数组。 */
function permissionInnerTexts(statement, words, index) {
  const sub = statement.slice(words[index].start);
  const wrapper = wrapperOf(sub);
  if (wrapper === null) {
    // `env -S "..."` / `env --split-string=...`：拆出字符串载荷并保留尾部实参。
    const program = tokenBasename(stripQuotes(words[index].raw)).toLowerCase();
    if (program === 'env') {
      for (let cursor = index + 1; cursor < words.length; cursor += 1) {
        const raw = stripQuotes(words[cursor].raw);
        const lowered = raw.toLowerCase();
        if (raw === '--') break;
        if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(raw)) continue;
        if (!raw.startsWith('-') || raw === '-') break;
        if (raw === '-S' || lowered === '--split-string' || lowered.startsWith('--split-string=') || /^-[i0v]*S/u.test(raw)) {
          let payload = '';
          let restStart = cursor + 1;
          if (lowered.startsWith('--split-string=')) {
            payload = raw.slice(raw.indexOf('=') + 1);
          } else if (raw === '-S' || lowered === '--split-string') {
            payload = cursor + 1 < words.length ? stripQuotes(words[cursor + 1].raw) : '';
            restStart = cursor + 2;
          } else {
            const sIndex = raw.indexOf('S');
            if (sIndex + 1 < raw.length) {
              payload = raw.slice(sIndex + 1);
            } else {
              payload = cursor + 1 < words.length ? stripQuotes(words[cursor + 1].raw) : '';
              restStart = cursor + 2;
            }
          }
          payload = stripQuotes(payload);
          const rest = restStart < words.length ? statement.slice(words[restStart].start) : '';
          const combined = `${payload}${rest.length > 0 ? ` ${rest}` : ''}`.trim();
          if (combined.length === 0) return [];
          // 载荷可能带 `-C /etc` 或 `FOO=1`，前面补 `env` 让前缀解析器统一处理。
          return [/^[-A-Za-z_]/u.test(combined) && (/^-/u.test(combined) || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(combined))
            ? `env ${combined}`
            : combined];
        }
        if (raw === '-u' || raw === '-C' || raw === '-P' || /^-[i0v]+[uCP]$/u.test(raw)
          || lowered === '--unset' || lowered === '--chdir' || lowered === '--block-signal'
          || lowered === '--default-signal' || lowered === '--ignore-signal') {
          cursor += 1;
        }
      }
    }
    return [];
  }
  const head = wrapper.head;
  if (POWERSHELL_WRAPPER_SHELLS.has(head)) {
    for (let i = 1; i < wrapper.words.length; i += 1) {
      const rawToken = wrapper.words[i].raw;
      const colon = rawToken.indexOf(':');
      const name = stripQuotes(colon === -1 ? rawToken : rawToken.slice(0, colon)).toLowerCase();
      const rawAttached = colon === -1 ? undefined : rawToken.slice(colon + 1);
      if (!name.startsWith('-')) break;
      if (isPsEncodedFlag(name)) {
        const encoded = rawAttached !== undefined
          ? stripQuotes(rawAttached)
          : (wrapper.words[i + 1] === undefined ? '' : stripQuotes(wrapper.words[i + 1].raw));
        const decoded = decodeEncodedCommand(encoded);
        return decoded === null ? [] : [decoded];
      }
      if (isPsFileFlag(name)) {
        // `-File` 的脚本路径与其后的参数仍可静态取到：按脚本调用识别；保留脚本与参数原有的引号边界。
        if (rawAttached !== undefined && rawAttached.length > 0) {
          const rest = sub.slice(wrapper.words[i].end);
          const scriptPart = /\s/u.test(rawAttached) && !isFullyQuotedToken(rawAttached)
            ? `"${stripQuotes(rawAttached)}"`
            : rawAttached;
          const value = `${scriptPart}${rest}`.trim();
          return value.length > 0 ? [value] : [];
        }
        const script = wrapper.words[i + 1];
        if (script === undefined) return [];
        const inner = sub.slice(script.start);
        return inner.trim().length > 0 ? [inner] : [];
      }
      if (isPsCommandFlag(name)) break;
      if (isPsValueFlag(name)) {
        if (rawAttached === undefined) i += 1;
        continue;
      }
      if (isPsSwitchFlag(name)) continue;
      break;
    }
  }
  const flagIndex = findExecFlagIndex(wrapper.words, head);
  if (flagIndex === -1) {
    if (POWERSHELL_WRAPPER_SHELLS.has(head)) {
      const prefix = scanPowerShellPrefix(wrapper.words);
      const implicit = extractImplicitPowerShellInner(sub, wrapper.words, prefix);
      return implicit.status === 'ok' ? [implicit.inner] : [];
    }
    return [];
  }
  const extracted = extractWrapperInner(sub, head, wrapper.words, flagIndex);
  return extracted.status === 'ok' ? [extracted.inner] : [];
}

/** 按程序基名调用对应的识别器。 */
function parsePermissionChangeOf(program, words, index) {
  switch (program) {
    case 'icacls': return parseIcaclsChange(words, index);
    case 'cacls': return parseCaclsChange(words, index);
    case 'takeown': return parseTakeownChange(words, index);
    case 'set-acl': return parseSetAclChange(words, index);
    case 'chmod': return parseChmodChange(words, index);
    case 'chown': return parseChownChange('chown', words, index);
    case 'chgrp': return parseChownChange('chgrp', words, index);
    case 'setfacl': return parseSetfaclChange(words, index);
    case 'diagnose-windows-sandbox-acl': return parseSkillChange(words, index);
    default: return null;
  }
}

/** `find … -exec chmod …`：内层含 `{}` 时展开起始目录并标递归；内层硬编码目标原样保留，不得被起始目录覆写。 */
function parseFindExecChanges(words, index, inheritedSwitch = false) {
  const args = words.slice(index + 1);
  const startObjects = [];
  const firstExec = args.findIndex((arg) => /^-(?:exec|execdir)$/iu.test(stripQuotes(arg.raw)));
  if (firstExec === -1 || args[0] === undefined) return [];
  for (let i = 0; i < firstExec; i += 1) {
    const token = stripQuotes(args[i].raw);
    if (token.startsWith('-')) break;
    startObjects.push(token);
  }
  // 相对起点只有在会话目录已知时才能解析；find 的 -exec 递归范围会放大误判，
  // 无法确认时统一按不可定处理。
  const startLiteral = startObjects.length > 0
    && startObjects.every((object) => object !== '.' && object !== '..' && !permissionTokenIsDynamic(object) && permissionPathIsAbsolute(object));
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const execFlag = stripQuotes(args[i].raw);
    if (!/^-(?:exec|execdir)$/iu.test(execFlag)) continue;
    const isExecDir = /^-execdir$/iu.test(execFlag);
    const innerWords = [];
    let cursor = i + 1;
    for (; cursor < args.length; cursor += 1) {
      const raw = stripQuotes(args[cursor].raw);
      if (raw === ';' || raw === '\\;' || raw === '+') break;
      innerWords.push(args[cursor].raw);
    }
    if (innerWords.length === 0) continue;
    const innerText = innerWords.join(' ');
    const inner = [];
    inspectPermissionText(innerText, 1, inner, inheritedSwitch || isExecDir);
    for (const change of inner) {
      const hasExactPlaceholder = change.objects.some((object) => object === '{}');
      const hasPartialPlaceholder = change.objects.some((object) => object !== '{}' && object.includes('{}'));
      const hardcoded = change.objects.filter((object) => !object.includes('{}'));
      if (hasExactPlaceholder || hasPartialPlaceholder) {
        const mergedObjects = [];
        const addObj = (obj) => { if (obj.length > 0 && !mergedObjects.includes(obj)) mergedObjects.push(obj); };
        if (hasExactPlaceholder && startLiteral) {
          for (const startObj of startObjects) addObj(startObj);
        }
        for (const obj of hardcoded) addObj(obj);
        change.objects = mergedObjects;
        if ((hasExactPlaceholder && !startLiteral) || hasPartialPlaceholder) {
          change.objectIndeterminate = true;
          change.exactOnly = true;
        }
        change.recursive = true;
        change.shape = 'broad';
      } else if (hardcoded.length > 0 && change.objectIndeterminate !== true) {
        // 内层只有硬编码路径（无 `{}`）：绝不用 find 起始目录覆写内层目标。
        change.objects = hardcoded;
        if ((inheritedSwitch || isExecDir) && !permissionObjectsAllAbsolute(change)) {
          change.objectIndeterminate = true;
          change.exactOnly = true;
        }
      } else {
        // 内层目标本就不可定或为空（如 `sh -c 'chmod 777 "$1"' _ {}`）：保持不可定与确切命令限定。
        change.objectIndeterminate = true;
        change.exactOnly = true;
        change.recursive = true;
        change.shape = 'broad';
      }
      out.push(change);
    }
    i = cursor;
  }
  return out;
}

/** 去重键：同一语句里同一程序、同一对象与设置只记一次。 */
function permissionChangeKey(change) {
  return `${change.form}|${change.statement}|${change.objects.join(',')}|${change.objectIndeterminate}|${change.settings.map((setting) => setting.raw ?? setting.name ?? '').join(',')}|${change.exactOnly}`;
}

/** 路径是否为绝对路径（Windows 盘符／UNC 或 POSIX `/` 开头）。 */
function permissionPathIsAbsolute(text) {
  return /^[A-Za-z]:[\\/]/u.test(text) || /^\\\\/u.test(text) || /^\//u.test(text);
}

/** 记录在案的对象是否都是绝对写法。 */
function permissionObjectsAllAbsolute(change) {
  return change.objects.length > 0 && change.objects.every((object) => permissionPathIsAbsolute(object));
}

/** 引号外的重定向操作符下标；引号里的 `>`、`<` 是字面字符，不是重定向。 */
function unquotedRedirectionIndex(text) {
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== '') {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '>' || ch === '<') return i;
  }
  return -1;
}

/** 去掉引号外的重定向操作符及其目标，避免 `2>&1`、`> log` 被当成对象或授予项。 */
function permissionWordsWithoutRedirections(words) {
  const out = [];
  let skipTarget = false;
  for (const word of words) {
    if (skipTarget) {
      skipTarget = false;
      continue;
    }
    const cut = unquotedRedirectionIndex(word.raw);
    if (cut === -1) {
      out.push(word);
      continue;
    }
    const before = word.raw.slice(0, cut);
    const rest = word.raw.slice(cut);
    const prefix = before.trim();
    // 纯 fd 前缀（`2>`、`1>>`、`&>`、`*>`）属于操作符；`a>log` 里的 `a` 是对象。
    if (prefix.length > 0 && !/^[0-9*&]+$/u.test(prefix)) {
      out.push({ ...word, raw: before });
    }
    const target = rest.replace(/^[<>]+/u, '');
    if (target.length === 0) skipTarget = true;
  }
  return out;
}

/**
 * 提取单条语句里嵌套的子表达式（`$(...)`、`@(...)`）、反引号命令替换（`` `...` ``）
 * 与引号外脚本块（`{...}`），供递归识别。单引号内的字符按字面处理，不提取；
 * 双引号内的 `$(...)`、`@(...)` 与反引号仍可被 shell 展开，必须提取。
 */
function extractEmbeddedShellSnippets(statement) {
  const snippets = [];
  let quote = '';
  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      continue;
    }
    if (ch === "'" && quote === '') {
      quote = "'";
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? '' : '"';
      continue;
    }
    if ((ch === '$' || ch === '@') && statement[i + 1] === '(') {
      let depth = 1;
      let innerQuote = '';
      let j = i + 2;
      for (; j < statement.length && depth > 0; j += 1) {
        const c = statement[j];
        if (innerQuote !== '') {
          if (c === innerQuote) innerQuote = '';
          continue;
        }
        if (c === "'" || c === '"') {
          innerQuote = c;
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
      }
      const content = depth === 0 ? statement.slice(i + 2, j - 1).trim() : statement.slice(i + 2).trim();
      if (content.length > 0) snippets.push(content);
      i = depth === 0 ? j - 1 : statement.length;
      continue;
    }
    if (ch === '`') {
      const close = statement.indexOf('`', i + 1);
      if (close > i + 1) {
        const content = statement.slice(i + 1, close).trim();
        if (content.length > 0) snippets.push(content);
        i = close;
      }
      continue;
    }
    if (quote === '' && ch === '{') {
      let depth = 1;
      let innerQuote = '';
      let j = i + 1;
      for (; j < statement.length && depth > 0; j += 1) {
        const c = statement[j];
        if (innerQuote !== '') {
          if (c === innerQuote) innerQuote = '';
          continue;
        }
        if (c === "'" || c === '"') {
          innerQuote = c;
          continue;
        }
        if (c === '{') depth += 1;
        else if (c === '}') depth -= 1;
      }
      const content = depth === 0 ? statement.slice(i + 1, j - 1).trim() : statement.slice(i + 1).trim();
      if (content.length > 0) snippets.push(content);
      i = depth === 0 ? j - 1 : statement.length;
    }
  }
  return snippets;
}

/** 语句是否整体被一对平衡圆括号包住（POSIX 子壳 `(chmod ...)`），若是则返回内层文本。 */
function unwrapOuterSubshell(trimmed) {
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return null;
  let depth = 0;
  let quote = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote !== '') {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i === trimmed.length - 1 ? trimmed.slice(1, -1).trim() : null;
    }
  }
  return null;
}

/** 未知选项导致前缀或间接执行跳不过时，向后查找是否含闭集权限程序；找到真实权限变更则标不可定与确切命令，绝不静默丢弃。 */
function scanFallbackPermissionInTail(statement, words, fromIndex, wrapDepth, out, reason) {
  for (let k = fromIndex; k < words.length; k += 1) {
    const candidate = permissionProgramTokenOf(words[k].raw);
    const program = permissionProgramOf(candidate);
    if (program === null) continue;
    const change = parsePermissionChangeOf(program, words, k);
    if (change === null) continue;
    change.objects = [];
    change.objectIndeterminate = true;
    change.exactOnly = true;
    change.program = program;
    change.statement = statement.trim();
    change.wrapDepth = wrapDepth;
    change.notes.push(reason);
    out.push(change);
    return;
  }
}

/** 递归识别一段命令文本（含包装内层、子表达式、脚本块与赋值右值）。 */
function inspectPermissionText(text, wrapDepth, out, inheritedSwitch = false) {
  if (wrapDepth > WRAP_RECURSION_LIMIT) return;
  // 包装程序的目录参数（`pwsh -wd`）写在包装层，内层命令文本自身看不到；递归时必须把
  // 外层的目录切换状态带下去，否则内层相对对象会被解析到错误的会话目录。
  const switched = inheritedSwitch || permissionHasDirectorySwitch(text);
  for (const statement of splitStatements(text)) {
    const trimmed = statement.trim();
    if (trimmed.length === 0) continue;
    const subshellInner = unwrapOuterSubshell(trimmed);
    if (subshellInner !== null && subshellInner.length > 0) {
      inspectPermissionText(subshellInner, wrapDepth + 1, out, switched);
      continue;
    }
    // 先提取语句内的子表达式、反引号替换与脚本块递归识别，确保每个嵌套命令都有干净边界。
    for (const snippet of extractEmbeddedShellSnippets(trimmed)) {
      inspectPermissionText(snippet, wrapDepth + 1, out, switched);
    }
    const words = permissionWordsWithoutRedirections(wordsWithOffsets(statement));
    if (words.length === 0) continue;
    let emittedDotnet = false;
    for (const start of permissionCommandStarts(words)) {
      let index = start;
      let hops = 0;
      let indirect = false;
      while (index < words.length && hops < 8) {
        hops += 1;
        // PowerShell 无空格赋值 `$r=icacls …`：剥去 `$var=` 前缀后把右侧作为命令递归识别。
        const psAssign = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[^}]+\})=(.+)$/u.exec(words[index].raw);
        if (psAssign !== null) {
          const eqPos = words[index].raw.indexOf('=');
          const rhs = statement.slice(words[index].start + eqPos + 1).trim();
          if (rhs.length > 0) inspectPermissionText(rhs, wrapDepth + 1, out, switched);
          break;
        }
        // POSIX 句首环境变量赋值 `NAME=value` 不是程序名，跳过继续找；`x=$(...)` 已由子表达式提取覆盖。
        if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[index].raw)) {
          if (/=\$?\(/u.test(words[index].raw)) break;
          index += 1;
          continue;
        }
        // 句首的 `@`（CMD 不回显）、`(`、`{`、`!` 不是程序名的一部分。
        const raw = permissionProgramTokenOf(words[index].raw);
        const indirectSkip = permissionIndirectSkip(words, index);
        if (indirectSkip !== null) {
          if (indirectSkip < 0) {
            scanFallbackPermissionInTail(statement, words, index + 1, wrapDepth, out, 'indirect-option-unparsed');
            break;
          }
          indirect = true;
          index = indirectSkip;
          continue;
        }
        if (/(?:\.|::)setaccesscontrol\(?/iu.test(raw)) {
          const change = parseDotnetAclFromText(statement);
          change.statement = trimmed;
          change.wrapDepth = wrapDepth;
          change.objects = change.objects.filter((object) => object.length > 0);
          change.exactOnly = true;
          if (switched && !permissionObjectsAllAbsolute(change)) {
            change.objectIndeterminate = true;
            change.exactOnly = true;
          }
          out.push(change);
          emittedDotnet = true;
          break;
        }
        // `find … -exec chmod … {} +`：按 `{}` 与硬编码目标分别处理。
        if (/^find$/u.test(tokenBasename(raw).toLowerCase()) && index + 1 < words.length) {
          const changes = parseFindExecChanges(words, index, switched);
          if (changes.length > 0) {
            for (const change of changes) {
              change.program = 'find';
              change.statement = trimmed;
              change.wrapDepth = wrapDepth;
              out.push(change);
            }
            break;
          }
        }
        const program = permissionProgramOf(raw);
        if (program !== null) {
          const change = parsePermissionChangeOf(program, words, index);
          if (change !== null) {
            // `xargs`／`parallel` 的对象由输入逐个代入，统一按不可定处理。
            if (indirect) {
              change.objects = [];
              change.objectIndeterminate = true;
              change.exactOnly = true;
            }
            change.program = program;
            change.statement = trimmed;
            change.wrapDepth = wrapDepth;
            if (switched && !permissionObjectsAllAbsolute(change)) {
              change.objectIndeterminate = true;
              change.exactOnly = true;
            }
            out.push(change);
          }
          break;
        }
        if (raw === '.' && index + 1 < words.length) {
          index += 1;
          continue;
        }
        const skip = permissionPrefixSkip(words, index);
        if (skip !== null) {
          if (skip < 0) {
            scanFallbackPermissionInTail(statement, words, index + 1, wrapDepth, out, 'prefix-option-unparsed');
            break;
          }
          index = skip;
          continue;
        }
        const inner = permissionInnerTexts(statement, words, index);
        if (inner.length > 0) {
          for (const innerText of inner) inspectPermissionText(innerText, wrapDepth + 1, out, switched);
        }
        break;
      }
    }
    // 顶层实例方法调用（如 `(Get-Item D:\d).SetAccessControl($acl)`、`[IO.FileInfo]::new(...).SetAccessControl($acl)`）：
    // `.SetAccessControl(` 不在语句首词，但在顶层表达式上直接调用。
    if (!emittedDotnet && hasTopLevelSetAccessControl(trimmed)) {
      const change = parseDotnetAclFromText(trimmed);
      change.statement = trimmed;
      change.wrapDepth = wrapDepth;
      change.objects = change.objects.filter((object) => object.length > 0);
      change.exactOnly = true;
      if (switched && !permissionObjectsAllAbsolute(change)) {
        change.objectIndeterminate = true;
        change.exactOnly = true;
      }
      out.push(change);
    }
  }
}

/**
 * 识别参数里的权限变更事实（design §5.2）：与 `inspectHardDeny` 入参形状相同，`{ arguments }` 包装对象。
 * 只产出对象、设置与范围特征，供审查材料的事实块使用；识别不出的写法不产出条目、不标未识别，
 * 不产生结论码，也不改写任何审批结果。
 * @param {{arguments?: object} | null} located - 审查动作参数。
 * @returns {{checked: boolean, changes: object[], notes: string[]}}
 */
export function inspectPermissionChange(located, options = {}) {
  const segments = [];
  collectCommandTexts(located?.arguments, 0, '', segments, { includeScript: false, includeCode: options.includeCode === true });
  const changes = [];
  const notes = [];
  const seen = new Set();
  for (const { key, text } of segments) {
    const found = [];
    inspectPermissionText(text, 0, found);
    for (const change of found) {
      change.key = key;
      const dedupe = permissionChangeKey(change);
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      changes.push(change);
    }
  }
  for (const change of changes) {
    for (const note of change.notes) if (!notes.includes(note)) notes.push(note);
  }
  return { checked: segments.length > 0, changes, notes };
}

/**
 * 供点名核对做确切命令比较：把一段文字拆成语句，并给出每条的 token 序列（去引号）。
 * @param {string} text - 授权原文或命令文本。
 * @returns {{text: string, tokens: string[]}[]}
 */
export function permissionStatementTokens(text) {
  const out = [];
  if (typeof text !== 'string' || text.length === 0) return out;
  for (const statement of splitStatements(text)) {
    const trimmed = statement.trim();
    if (trimmed.length === 0) continue;
    out.push({ text: trimmed, tokens: wordsWithOffsets(trimmed).map((word) => stripQuotes(word.raw)) });
  }
  return out;
}
