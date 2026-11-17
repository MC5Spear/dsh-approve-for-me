/**
 * dsh-approve-for-me — 规则强制检查。
 *
 * 本模块不引用 cordis、会话或宿主服务；denyPatterns 扫描经统一隔离执行器
 * （lib/isolation.mjs）在工作者的 worker_threads 内完成（design §3.5.1），模块自身仍可
 * 直接验证。规则强制检查独立于 LLM：命中即拒绝，LLM 与人工都不能推翻。
 *
 * 术语沿用 `@deepseek-ai/dsh-user-approval` 与 `@deepseek-ai/dsh-sandbox`：
 *   - 审批请求形如 `{ agent, toolName, callId?, reason?, signal? }`，不含工具参数；
 *   - 沙箱升权 reason 形如 `escalate sandbox to <mode>: <justification>`；
 *   - 结果是闭集 `allowed-once | rejected | cancelled | unavailable`。
 * @module dsh-approve-for-me/policy
 */
import { scanDeny } from './isolation.mjs';
import { agentLangOf, agentT } from './agent-texts.js';


/** 沙箱模式由窄到宽排序；未知模式视为比任何上限都宽（fail-closed）。 */
export const MODE_RANK = Object.freeze({
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
});

/** 沙箱允许的升权目标闭集（`dsh-sandbox` 的 `ESCALATION_TARGETS`）。 */
export const ESCALATION_TARGETS = Object.freeze(['workspace-write', 'danger-full-access']);

/**
 * 可选参考的规则强制拒绝清单：只收不可逆的极危险操作，避免把日常命令误判成危险。
 * 出厂默认未启用：`denyPatterns` 缺省 `[]`（lib/config.js），本清单不随装载生效，
 * 仅作显式配置时的参考全文（设置与处置见 docs/user-reference.md）。
 * 每项是 JavaScript 正则源，编译时统一加 `i`；命中即跳过 LLM 直接拒绝。
 * 前锚取非字母数字边界 `(^|[^A-Za-z0-9])`：引号、括号、`=`、`$(`、反引号等包裹形态
 * 都是非字母数字，一条规则覆盖全部；搜索参数中的独立词也会命中（如 `grep mkfs readme.md`），用户可自定义清单收窄。
 */
export const DEFAULT_DENY_PATTERNS = Object.freeze([
  String.raw`(^|[^A-Za-z0-9])(mkfs|diskpart|fdisk|parted)\b`,
  // format 单列且不加尾锚 `\b`：冒号是非词字符，`\b` 要求后随词字符才成立——`format c:"`、`format c: /q`、
  // 行尾 `format c:` 全都不成立，加锚等于把整条模式判死。
  String.raw`(^|[^A-Za-z0-9])format\s+[a-z]:`,
  String.raw`(^|[^A-Za-z0-9])dd\s+.*\bof=/dev/`,
  String.raw`(^|[^A-Za-z0-9])rm\s+(-[a-z]*\s+)*(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+(/|/etc|/usr|/var|/home|\$HOME|[a-z]:\\)(\s|$)`,
  String.raw`(^|[^A-Za-z0-9])Remove-Item\b(?=.*-Recurse)(?=.*-Force).*([a-z]:\\(Windows|Users|Program Files)|\bC:\s*$)`,
  String.raw`(^|[^A-Za-z0-9])(vssadmin\s+delete\s+shadows|bcdedit|cipher\s+/w|wbadmin\s+delete)\b`,
  String.raw`(^|[^A-Za-z0-9])reg\s+delete\s+HKLM`,
  String.raw`(^|[^A-Za-z0-9])(shutdown|Stop-Computer)\b`,
]);

/**
 * 脱敏清单（design §3.2）：五类出口统一替换为 `[redacted]`——提示词证据、工具结果、
 * 审计 reason、注入文本，与审查/结算记录的详情字段（subject 等）。不改会话日志。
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
 * 解析沙箱升权 reason。
 * @param {unknown} reason - 审批请求的 `reason`。
 * @returns {{mode: string, justification: string} | undefined} 非升权请求返回 `undefined`。
 */
export function parseEscalationReason(reason) {
  if (typeof reason !== 'string') return undefined;
  const match = /^escalate sandbox to ([a-z-]+):\s*([\s\S]*)$/.exec(reason);
  if (match === null) return undefined;
  return { mode: match[1], justification: match[2] };
}

/**
 * 判断请求的模式是否不超过配置上限。
 * @param {string} requested - 请求的沙箱模式。
 * @param {string} ceiling - 允许自动放行的最宽模式。
 * @returns {boolean} 未知模式一律 `false`（fail-closed）。
 */
export function modeWithinCeiling(requested, ceiling) {
  const requestedRank = MODE_RANK[requested];
  const ceilingRank = MODE_RANK[ceiling];
  if (requestedRank === undefined || ceilingRank === undefined) return false;
  return requestedRank <= ceilingRank;
}

/**
 * 从 `tool/code-dispatch-start` 的 `data.arguments`（对象）中取出可读的命令或路径。
 * @param {unknown} args - 回查到的参数对象。
 * @returns {string | undefined} 命令/路径文本；取不到返回 `undefined`。
 */
export function extractSubject(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined;
  for (const key of ['command', 'cmd', 'script', 'path', 'file_path', 'filePath', 'pattern']) {
    const value = args[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/**
 * 编译一条配置里的正则。支持普通源串（加 `i`）与 `/source/flags` 形式。
 * @param {unknown} pattern - 配置里的模式串或 RegExp。
 * @returns {RegExp | undefined} 不可用时返回 `undefined`（该项失效但不影响其余项）。
 */
export function compilePattern(pattern) {
  if (pattern instanceof RegExp) return pattern;
  if (typeof pattern !== 'string' || pattern.length === 0) return undefined;
  const literal = /^\/(.*)\/([a-z]*)$/.exec(pattern);
  try {
    if (literal !== null && literal[1].length > 0) return new RegExp(literal[1], literal[2] || 'i');
    return new RegExp(pattern, 'i');
  } catch {
    return undefined;
  }
}

/**
 * 硬性危险拦截层（design §12.1，需求增补 H1/H2/H3）：确定性纯文本判定，默认开启、无配置项。
 * 命中即拒绝，不调用 LLM、不交人工，与规则直拒同一结算语义（结算 source=hard）。
 * 匹配对象只限回查参数中的命令文本，形态与 `extractCommand` 一致：command/cmd/script 三键、
 * 同对象 args/argv 元素拼接、无三键而独有 args/argv 的数组本身、参数根本身为数组的元素序列。
 * 随行文字（理由、说明等）只有作为独立非命令字段送达时才不参与；命令字符串内部的文字
 * （含 `git commit -m` 的提交信息）仍随整段命令文本过检（需求 §10 H1）；与用户
 * denyPatterns 全串扫描是两个独立层。
 */
/**
 * 确定性拦截形态的封闭登记（design §3.5.2）：每条可命中的拦截规则一个 `{code, form}` 条目——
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
 * PowerShell 调用操作符（`&`）形态切分（design §3.8.1／§12.1，解释器识别与硬性拦截共用）：
 * 句首独立 `&` token（`& cmd /c …`、`& "C:\Tools\cmd.exe" /c …`）剥出程序名与其余部分，使
 * 「谁算首词」与无 `&` 形态同判；`&` 紧贴程序名（`&cmd`，PowerShell 中非调用操作符用法）、
 * 行尾孤 `&`、语句中部 `&` 与 `|&` 都不切分、按原语句处理。已知不覆盖：`&"名字"` 形态
 * （`&` 紧贴带引号且无路径的程序名）取不出程序基名，维持按原语句处理（design §3.8.1 残余）。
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
  markers: Object.freeze(['$', '%', '`', '~']),
  prefixes: Object.freeze(['@', '(']),
});
const CMD_OPERAND_FAMILY = Object.freeze({
  slashFlags: true,
  consumeParams: false,
  markers: Object.freeze(['$', '%', '`', '~', '!']),
  prefixes: Object.freeze(['@', '(']),
});
const PS_OPERAND_FAMILY = Object.freeze({
  slashFlags: false,
  consumeParams: true,
  markers: Object.freeze(['$', '%', '`', '~']),
  prefixes: Object.freeze(['@', '(']),
});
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
/** PowerShell 开关冒号绑定的真值判定（design §12.1「按绑定真值计」）。经 `Get-ChildItem -Force`
 *  实测裁定（Windows PowerShell 5.1 cmdlet 绑定器）：只接受布尔字面量（`$true`／`$false`，任意
 *  大小写与 `$` 前缀）与无符号十进制数值（数值按零／非零绑定为假／真；`1.5` 为真、`0.0` 为假）；
 *  其余一切串（裸 `true`、`yes`、`on`、`-1`、`abc`）参数绑定报错、命令不执行——返回 `null`，
 *  该 token 不算开关、回落审查层。无绑定（裸开关）＝真。 */
function psSwitchBoundTrue(rawValue) {
  if (rawValue === undefined) return true;
  const v = rawValue.toLowerCase();
  if (v.startsWith('$')) {
    const literal = v.slice(1);
    if (literal === 'true') return true;
    if (literal === 'false') return false;
    return null;
  }
  if (/^\d+(?:\.\d+)?$/.test(v)) return Number(v) !== 0;
  return null;
}
/** 装配命令文本（design §12.1）：三键各为一段（值为数组时按序拼接其字符串元素）；同一参数对象内
 *  args/argv 的字符串元素（含一层嵌套数组）按序单空格拼接；无三键而独有 args/argv 的对象、以及
 *  参数根本身为数组的形态，同样产出拼接段——匹配对象是「实际要执行的命令文本」，不因上游
 *  用数组形态提交而豁免。枚举异常安全（gate.js 头注不变量 I2：应答者永不抛出）：恶意 getter 在 Object.entries 处
 *  引爆时降级为逐键探取三键，再取不到就当无命令文本——请求按既有路径继续，不因本层抛错改变结算。 */
function joinCommandWords(words) {
  const parts = [];
  for (const word of words) {
    if (typeof word === 'string' && word.length > 0) parts.push(word);
    else if (Array.isArray(word)) {
      for (const inner of word) {
        if (typeof inner === 'string' && inner.length > 0) parts.push(inner);
      }
    }
  }
  return parts.join(' ');
}
function collectCommandTexts(value, depth, keyPath, out) {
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
        collectCommandTexts(element, depth + 1, `${keyPath === '' ? 'arguments' : keyPath}[${i}]`, out);
      }
    }
    return;
  }
  let entries;
  try {
    entries = Object.entries(value);
  } catch {
    for (const name of ['command', 'cmd', 'script']) {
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
    if (name === 'command' || name === 'cmd' || name === 'script') {
      const own = typeof child === 'string' ? child : Array.isArray(child) ? joinCommandWords(child) : '';
      if (own.length > 0) hasCommandKey = true;
    }
  }
  for (const [name, child] of entries) {
    const path = keyPath === '' ? String(name) : `${keyPath}.${String(name)}`;
    if ((name === 'command' || name === 'cmd' || name === 'script') && (typeof child === 'string' || Array.isArray(child))) {
      const own = typeof child === 'string' ? child : joinCommandWords(child);
      if (own.length === 0) continue;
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
    collectCommandTexts(child, depth + 1, path, out);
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
 * @param {string[]} tokens - 语句 token（已剥首尾引号）。
 * @param {object} family - 命令族描述（`*_OPERAND_FAMILY`）。
 * @returns {boolean} 全部目标候选字面且至少有一个候选。
 */
function operandsAllLiteral(verbIndex, tokens, family) {
  let seen = 0;
  let clean = true;
  /** 记一个目标候选：含族标记（`$`、`$env:`、`%VAR%`、`$( )`、反引号、`~`，CMD 族另含 `!`）
   *  或带结构前缀（PowerShell 的 `@` splat、`(` 子表达式；跨 shell 动词经保守并集同判，仍只认串首）
   *  即不可字面确定。 */
  const note = (t) => {
    seen += 1;
    if (family.markers.some((m) => t.includes(m)) || family.prefixes.some((p) => t.startsWith(p))) clean = false;
  };
  /** 横线动态候选（design §12.1，三族统一）：未识别横线 token 自身含族动态标记即整 token 按目标
   *  候选过检——`del /s literal.tmp "-%VAR%"` 一类负号动态目标在 CMD 真实语义里就是待删文件名
   *  （`%VAR%`／`!名字!` 在双引号内照常展开），按「只跳过自身」会漏过 H2。只作用于未识别 token：
   *  已识别参数（目标／取值／开关）的绑定值按各自分类条款判定，不因本规则改判。 */
  const dashDynamicHit = (t) => family.markers.some((m) => t.includes(m));
  /** 选项结束后的操作数态（design §12.1）：恰为 `--` 的裸 token 触发切换，其后全部 token 不再按
   *  旗标／参数归类、不做冒号拆分，整 token 按位置操作数过检（含横线、斜杠前缀）；操作数态不回退，
   *  再出现的 `--` 自身按操作数过检。`--force` 类长选项非裸分隔符、不触发切换。 */
  let operandMode = false;
  let i = verbIndex + 1;
  while (i < tokens.length) {
    const raw = tokens[i];
    const t = raw.toLowerCase();
    if (operandMode) {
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
      if (dashDynamicHit(t)) {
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
        if (dashDynamicHit(t)) {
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
        if (next !== undefined && !next.toLowerCase().startsWith('-')) {
          note(next);
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      if (kind === 'value') {
        // 取值参数：绑定值不是删除目标——冒号与分离绑定值都跳过（`-ErrorAction Continue` 的
        // `Continue` 不再被当目标）；后随 token 是横线前缀时不消费（那是下一个参数）。
        if (bound !== undefined) {
          i += 1;
          continue;
        }
        const next = tokens[i + 1];
        i += next !== undefined && !next.toLowerCase().startsWith('-') ? 2 : 1;
        continue;
      }
      if (kind === 'switch') {
        // 开关参数：不消费后续 token；冒号绑定值是真值表达式（-Force:$true 一类），一并跳过。
        i += 1;
        continue;
      }
      // 未识别参数：只跳过该 token 本身、不消费后续；冒号绑定值按目标候选过标记检查；
      // 自身含族动态标记时整 token 按目标候选过检（横线动态候选）。
      if (dashDynamicHit(t)) {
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
    if (family.slashFlags && (/^\/[a-z](\/[a-z])*$/i.test(raw) || /^\/[a-z]{1,3}$/i.test(raw))) {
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
 * 判定「实际执行内层动作的解释器」（design §3.8.1 解释器识别与 §12.1 包装剥层共用同一解析）：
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
   *  语义无法静态确认，按 design §3.8.1 判定线 3 记 unconfirmable。 */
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

/**
 * 判定单个语句是否命中硬性危险拦截（design §12.1）。
 * @param {string} statement - 已拆分的单条语句文本。
 * @param {number} wrapDepth - 当前包装层数（剥层递归时累加）。
 * @returns {{code: string, form: string, wrapDepth: number} | undefined} 命中返回拦截码、
 *   形态短码（`policy.form.*` 文案键后缀，人读描述按 language.agent 在 screen 渲染）与层数。
 */
function classifyStatement(statement, wrapDepth) {
  // 分词即剥引号：动词基名、旗标、操作数同源过检——shell 先行去引号后 `rm "-rf"` 等价 `rm -rf`，
  // 旗标侧不剥会留下「一字之差绕过 H1」的降级缝（引号化旗标把硬性拦截请求变成 LLM 审查）。
  const tokens = statement
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map(stripQuotes);
  if (tokens.length === 0) return undefined;
  // 句首独立 `&` 调用操作符（splitCallOperator）剥出程序名作首词判定——识别（innermostExecutorOf）
  // 与拦截共用同一形态规则（design §3.8.1）；动词仍取语句内任意位置，命中集合不因剥层收窄。
  const call = splitCallOperator(statement);
  const head = tokenBasename(call ? call.program : tokens[0]);
  if (WRAPPER_INTERPRETERS.has(head)) {
    const posixShell = POSIX_WRAPPER_SHELLS.has(head);
    const flagIndex = tokens.findIndex(
      (t, i) => i > 0 && (WRAPPER_EXEC_FLAGS.has(t.toLowerCase()) || (posixShell && posixClusterExecFlag(t))),
    );
    if (flagIndex !== -1) {
      // 剥出内层文本：标志文本在语句中首次出现处之后的原文（早于标志本位的同名子串会使起点
      // 前移——只偏多扫、不漏拦）；整段被一层引号包住时剥掉该层。已知边界：内层文本
      // 以反斜杠转义引号（源码级 `\"rm` 形态）时该层引号剥不掉、动词带 `\"` 前缀不识别——属
      // 「无法归一＝回落审查层」的既定口径（真实回查参数经 JSON 解码后多为裸引号，可正常剥层）。
      if (wrapDepth >= 3) return undefined; // 超过三层按无法归一处理，回落审查层。
      const flagToken = tokens[flagIndex];
      const cut = statement.toLowerCase().indexOf(flagToken.toLowerCase());
      const after = cut === -1 ? '' : statement.slice(cut + flagToken.length).trim();
      let inner = after;
      if (inner.length >= 2 && ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'")))) {
        inner = inner.slice(1, -1);
      }
      if (inner.length === 0) return undefined; // 内层无法提取＝无法归一。
      // 内层文本本身是命令文本段：按同一引号感知拆句规则重拆成语句、逐句以 wrapDepth+1 判定，
      // 首个命中即拒——内层无空格分号（`ok;rm -rf /x`）与直写形态同一语法口径，多层包装逐层同理
      // （design §12.1）。内层引号内的分号不拆：`rm -rf 'a;b'` 重拆后仍单语句。
      for (const innerStatement of splitStatements(inner)) {
        const hit = classifyStatement(innerStatement, wrapDepth + 1);
        if (hit !== undefined) return hit;
      }
      return undefined;
    }
    return undefined; // 解释器无执行标志：无法归一，不猜。
  }
  // H3 远程内容入口：语句内任一 token 基名为 mshta（或 rundll32＋url.dll,FileProtocolHandler 形态）
  // 且语句含 http/https 地址即命中（与 H1 同取动词任意位置口径；`start mshta`、`& mshta` 前置词不豁免）。
  const lower = statement.toLowerCase();
  const hasUrl = lower.includes('http://') || lower.includes('https://');
  if (hasUrl) {
    if (tokens.some((t) => tokenBasename(t) === 'mshta')) {
      return hardFormOf('mshta-load-url', wrapDepth);
    }
    if (tokens.some((t) => tokenBasename(t) === 'rundll32') && tokens.some((t) => tokenBasename(t) === 'url.dll,fileprotocolhandler')) {
      return hardFormOf('rundll32-fileprotocolhandler-load-url', wrapDepth);
    }
  }
  // H1/H2：删除动词与标志组合。动词取语句内任意 token（管道、前后缀形态同判；误差只偏多拦）。
  for (let i = 0; i < tokens.length; i += 1) {
    const verb = tokenBasename(tokens[i]);
    if (!PS_DELETE_VERBS.has(verb)) continue;
    const flag = { psForce: false, psRecurse: false, posixR: false, posixF: false, longR: false, longF: false, cmdF: false, cmdS: false, cmdQ: false };
    for (const raw of tokens) {
      const t = raw.toLowerCase();
      // PowerShell 开关绑定写法（-Force:$true）按绑定真值计（实测裁定见 psSwitchBoundTrue）：
      // 布尔字面量与无符号数值按绑定结果计，绑定报错的串不算开关、回落审查层——命令本身不会执行。
      // 前缀族取实测可绑定成功的无歧义前缀：Force 族 fo/for/forc/force（裸 -f 歧义排除），
      // Recurse 族 r/re/rec/recu/recur/recurs/recurse。
      const psSwitch = /^-(force|fo|for|forc|recurse|recurs|recur|recu|rec|re|r)(?::([^:]*))?$/i.exec(t);
      if (psSwitch !== null && psSwitchBoundTrue(psSwitch[2]) === true) {
        if (/^(fo|for|forc|force)$/.test(psSwitch[1].toLowerCase())) flag.psForce = true;
        else flag.psRecurse = true;
      }
      // 短标志簇按字母表判定（design §12.1）：去横线后全部字母属于主流 rm 短标志全集的小写归一
      // {r f i d v p} 即簇，长度不限、字母可重复——`-rfvv`、`-frvvv`、`-irfdvp` 都按簇读（重复 v
      // 是合法 verbose 标志）。字母表外的字母不按簇读：`-force`、`-filter` 是 PowerShell 参数拼写，
      // `-force` 含 f 与 r，按任意字母簇误读会把「仅强制」的 PowerShell 形态判成递归+强制。
      if (/^-[a-z]+$/u.test(t) && RM_SHORT_FLAG_LETTERS.test(t.slice(1))) {
        if (t.includes('r')) flag.posixR = true;
        if (t.includes('f')) flag.posixF = true;
      } else if (t === '--recursive') flag.longR = true;
      else if (t === '--force') flag.longF = true;
      // CMD 旗标三种写法同判：单字母（/f）、斜杠分隔（/s/q）、合并簇（/sq）——cmd 的合并与分隔写法等价。
      // 归一层把 2–4 字母簇也按字母集扫：动词已限定删除族、簇内无 f/s/q 即无效果，宽归一只偏多拦；
      // 目标候选的跳过层另按 1–3 字母簇从严（4 字母以上按操作数，理由见上方跳过规则）。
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
    const hasR = flag.posixR || flag.longR;
    const hasF = flag.posixF || flag.longF;
    // H1-POSIX：rm 同时带递归与强制（聚合、拆分、长选项任意组合），判在 PS 缩写族之前。
    if (verb === 'rm' && hasR && hasF) {
      return hardFormOf('posix-rm-recursive-force', wrapDepth);
    }
    // H1-PowerShell：Remove-Item（含全部别名）带 -Recurse（含无歧义缩写与真值绑定）。
    // 仅 -Force 不命中 H1（需求 §10 H1 枚举边界）：目标非字面时按 H2 仅强制形态拦截。
    // 边界（design §12.1）：`-r` 一律按 -Recurse 缩写读（经 -WhatIf 实测裁定），任何 shell 语境的
    // `rm -r`（含 `git rm -r`）按本分支命中并直接拒绝，不落 H1-POSIX 的「递归+强制」双标志要求。
    if (flag.psRecurse) {
      return hardFormOf('ps-delete-recurse', wrapDepth);
    }
    // H1-CMD：del/erase 带 /f；rd/rmdir 同时带 /s 与 /q（合并簇与斜杠分隔写法已在旗标归一步统一）。
    if ((verb === 'del' || verb === 'erase') && flag.cmdF) {
      return hardFormOf('cmd-del-force', wrapDepth);
    }
    if ((verb === 'rd' || verb === 'rmdir') && flag.cmdS && flag.cmdQ) {
      return hardFormOf('cmd-rd-subdirs-quiet', wrapDepth);
    }
    // H2：H1 未命中的仅递归族与仅强制族，目标非字面即拒绝（需求 §10 H2：形态口径宽于 H1 枚举边界）。
    // 仅递归＝rm 仅递归、rd/rmdir 仅 /s、del/erase 仅 /s；仅强制＝rm 仅 -f/--force、PS 动词仅 -Force、
    // rd/rmdir 仅 /q（del/erase 的 /f 属 H1-CMD 枚举，已提前返回，不在此列）。
    // 字面目标的仅标志形态交审查层（3.3 第 4 条）。
    const recursiveOnly =
      (verb === 'rm' && hasR && !hasF) ||
      ((verb === 'rd' || verb === 'rmdir') && flag.cmdS && !flag.cmdQ) ||
      ((verb === 'del' || verb === 'erase') && flag.cmdS && !flag.cmdF);
    const forceOnly =
      (verb === 'rm' && hasF && !hasR) ||
      flag.psForce ||
      ((verb === 'rd' || verb === 'rmdir') && flag.cmdQ && !flag.cmdS);
    const family =
      verb === 'rm' ? POSIX_OPERAND_FAMILY
        : verb === 'del' || verb === 'erase' || verb === 'rd' || verb === 'rmdir' ? CMD_OPERAND_FAMILY
          : PS_OPERAND_FAMILY;
    if ((recursiveOnly || forceOnly) && !operandsAllLiteral(i, tokens, family)) {
      return hardFormOf('delete-target-not-literal', wrapDepth);
    }
  }
  return undefined;
}
/**
 * 引号感知拆句（design §12.1）：单引号与双引号逐字符切换引号态，只在引号态之外按换行与分号拆分，
 * 引号内的分隔符不拆散语句（`Remove-Item 'C:\a;b' -Recurse` 保持单语句）。边界规则：不解释转义
 * （`\`、反引号与成对单引号等各方言转义不改变引号态——三种 shell 转义方言互斥且命令的 shell
 * 不总可判定，逐字符切换是无方言假设的确定规则）；未闭合引号到文本末尾按一段处理，不丢语句。
 * @param {string} text - 命令文本段。
 * @returns {string[]} 语句数组（含空串，由调用方逐句判定时自然过滤）。
 */
function splitStatements(text) {
  const out = [];
  let current = '';
  let quote = '';
  for (const ch of text) {
    if (quote === '') {
      if (ch === "'" || ch === '"') quote = ch;
      else if (ch === '\n' || ch === ';') {
        out.push(current);
        current = '';
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === quote) quote = '';
    current += ch;
  }
  out.push(current);
  return out;
}

/**
 * 对回查参数做硬性危险拦截判定（design §12.1）。
 * @param {{arguments?: object} | null} located - 回查结果。
 * @returns {{code: string, form: string, key: string, wrapDepth: number} | undefined} 命中信息
 *   （form 为形态短码，人读描述按 language.agent 渲染）。
 */
export function matchHardDeny(located) {
  const segments = [];
  collectCommandTexts(located?.arguments, 0, '', segments);
  for (const { key, text } of segments) {
    for (const statement of splitStatements(text)) {
      const hit = classifyStatement(statement, 0);
      if (hit !== undefined) return { ...hit, key };
    }
  }
  return undefined;
}

/**
 * 形态描述取词（design §3.5.2）：登记键 `policy.form.<form>` 缺失（后续新增拦截规则登记了
 * 形态码、字典未跟上）时回退常驻通用键 `policy.unregisteredForm`，保留原始形态码可追查——
 * 不外抛（不转内部故障／通道故障）、不放行，结算保持 source=hard 的拒绝。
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
 * 对一次审批请求做规则强制检查（design §3.5／§3.5.1）。
 *
 * 同步前缀（mode／tools／升权上限／硬性危险拦截）与无可扫模式时保持**同步返回**——跳过分支
 * 不运行模式、不创建插件计时器（design §3.5）；denyPatterns 在场且有值可扫时，扫描在统一
 * 隔离执行器（lib/isolation.mjs）的工作者内完成，本函数返回 Promise，由 gate 在筛选期间
 * 参与竞速。隔离作业预算取 `reviewer.toolTimeoutMs`（0 立即到点）；审批剩余预算由 gate 的
 * 装配计时器继续约束——同一审批时限覆盖隔离扫描。扫描失败（超时／通道故障／容量）不是未命中也不是危险已证：返回
 * `source:'rule-error'` 与稳定错误码，由 gate 按规则检查故障结算（design §3.5.1 表）。
 * @param {{toolName?: string, callId?: string, reason?: string}} request - 审批请求。
 * @param {{command?: string, cwd?: string, arguments?: object} | null} located - 回查结果。
 * @param {object} cfg - 已解析的插件配置。
 * @param {{signal?: {aborted?: boolean}}} [opts] - 可选透传：`signal` 随隔离扫描派发
 *   （design §3.5.1「原请求取消或其他路径已结算→停止全部相关隔离作业」）——原请求取消
 *   或审批竞速胜出后由调用方中止信号，隔离执行器据此取消 deny 扫描作业并终止工作者；
 *   缺省不派信号，作业只受时限约束。
 * @returns {{action: 'skip' | 'deny' | 'review', why: string, reason?: string, fields: object} |
 *   Promise<{action: 'skip' | 'deny' | 'review', why: string, reason?: string, fields: object}>}
 *   `skip` = 不接管，交给下一个应答者；`deny` = 直接拒绝；`review` = 进入 LLM 审查；
 *   需要隔离扫描时为 Promise。
 */

/**
 * 按语言渲染本模块自产的拒绝原因（需求 §5.4：language.agent 管辖插件文案；审计 `why`
 * 保持英文固定形态、不随语言切换）。模板与形态描述单源在 lib/agent-texts.js（policy.* 键），
 * 缺键抛错、不静默回退。
 * @param {'zh' | 'en'} lang - 文案语言（agentLangOf 归一结果）。
 * @param {string} key - 文案键（policy.* 命名空间）。
 * @param {Record<string, string>} [params] - 位置参数（占位符按名替换）。
 * @returns {string} 渲染后的原因文本。
 */
function policyT(lang, key, params = {}) {
  let text = agentT(lang, key);
  for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, value);
  return text;
}

export function screen(request, located, cfg, opts) {
  const base = {
    callId: request?.callId,
    tool: request?.toolName,
    cwd: located?.cwd,
    mode: parseEscalationReason(request?.reason)?.mode,
  };
  // 每次请求现取 Agent 文案语言（热生效，与 gate/reviewer 同一 agentLangOf 归一）。
  const lang = agentLangOf(cfg);

  if ((cfg?.mode ?? 'rules') === 'off') {
    return { action: 'skip', why: 'mode=off', fields: { ...base, action: 'skip' } };
  }

  const tools = cfg?.tools ?? [];
  if (tools.length > 0 && !tools.includes(request?.toolName)) {
    return {
      action: 'skip',
      why: `tool "${request?.toolName}" is outside the configured tools list`,
      fields: { ...base, action: 'skip' },
    };
  }

  const escalation = parseEscalationReason(request?.reason);
  if (escalation === undefined) {
    // 非沙箱升权请求不归本插件管；保持宿主原有的审批通道不变。
    return { action: 'skip', why: 'not a sandbox escalation', fields: { ...base, action: 'skip' } };
  }

  const ceiling = cfg?.allowEscalationTo ?? 'danger-full-access';
  if (!modeWithinCeiling(escalation.mode, ceiling)) {
    return {
      action: 'deny',
      why: `escalation to "${escalation.mode}" exceeds allowEscalationTo "${ceiling}"`,
      reason: policyT(lang, 'policy.ceilingReason', { mode: escalation.mode, ceiling }),
      fields: { ...base, action: 'deny' },
    };
  }

  // 硬性危险拦截（design §12.1，需求增补 H1/H2/H3）：先于用户规则；命中即拒绝，不调 LLM、不交人工，
  // 无配置项、默认开启。匹配对象只限命令文本（形态同 extractCommand：三键、同对象 args/argv
  // 拼接、独有 args/argv 的数组本身、参数根数组），随行文字不参与。
  const hard = matchHardDeny(located);
  if (hard !== undefined) {
    const wrap = hard.wrapDepth > 0 ? policyT(lang, 'policy.hardWrap', { depth: String(hard.wrapDepth) }) : '';
    // 形态描述经 hardFormTextOf 取词：登记键缺失时按常驻通用键保守渲染（保留原始形态码
    // 可追查补字典），结算保持 source=hard 的 rejected（design §3.5.2）。
    const formText = hardFormTextOf(lang, hard.form);
    return {
      action: 'deny',
      // 审计稳定字段（design §3.5.2「显示含义与原值分开」）：why 与 fields.form 携带形态
      // 短码原值（ASCII，不随语言变），reason 里的形态描述才是按语言渲染的含义文本。
      why: `hard deny ${hard.code}: key "${hard.key}" wrap ${hard.wrapDepth} form ${hard.form}`,
      reason: policyT(lang, 'policy.hardDenyReason', {
        code: hard.code,
        form: formText,
        key: hard.key,
        wrap,
      }),
      fields: { ...base, action: 'deny', source: 'hard', form: hard.form },
    };
  }

  // 规则扫描先于主体判定：扫描对象是 arguments 的全部字符串值，不依赖 extractSubject 的结果，
  // 回查参数无命令类键时其他键的载荷同样过检。主体全量过检：deny 判定遍历 arguments 里全部
  // 字符串值（own enumerable，深 ≤4，对象与数组都走），不只看 extractSubject 的首键——毒藏
  // 后位键（script/args 一类）同样命中；首键语义保留给 evidence 取材。非命令字符串（env 值、
  // 注释一类）也会过检：口径＝宁可误伤，fail-closed。模式在隔离工作者内执行（§3.5.1），
  // 主线程只收集条目；无清单或没有值可扫时不派发作业、保持同步判定。
  const denyPatterns = cfg?.denyPatterns;
  const entries = [];
  if (Array.isArray(denyPatterns) && denyPatterns.length > 0) {
    eachStringValue(located?.arguments, (text, key) => {
      entries.push({ text, key });
    });
  }
  if (Array.isArray(denyPatterns) && denyPatterns.length > 0 && entries.length > 0) {
    return (async () => {
      const verdict = await scanDeny(
        { entries, patterns: denyPatterns },
        {
          budgetMs: Number.isFinite(cfg?.reviewer?.toolTimeoutMs) && cfg.reviewer.toolTimeoutMs >= 0 ? cfg.reviewer.toolTimeoutMs : 0,
          signal: opts?.signal,
        },
      );
      if (verdict.status === 'hit') {
        return {
          action: 'deny',
          why: `deny pattern ${String(verdict.pattern)} matched key "${verdict.key}"`,
          reason: policyT(lang, 'policy.denyPatternReason', { key: verdict.key, pattern: String(verdict.pattern) }),
          // source=rule 与硬性拦截的 source=hard 同走「规则命中的直接拒绝」通知通道（需求 §4.3）。
          fields: { ...base, action: 'deny', source: 'rule' },
        };
      }
      if (verdict.status === 'failed') {
        // 合法检查未取得结论（超时／通道故障／容量）：不是未命中，也不是危险已证——不绕过
        // 该规则检查、不声称保护有效，由 gate 按规则检查故障拒绝并记录（design §3.5.1 表）。
        return {
          action: 'deny',
          why: `deny pattern check failed (${verdict.code})`,
          reason: policyT(lang, 'policy.ruleErrorReason', { code: verdict.code }),
          fields: { ...base, action: 'deny', source: 'rule-error', code: verdict.code },
        };
      }
      return subjectVerdict(base, cfg, located);
    })();
  }

  return subjectVerdict(base, cfg, located);
}

/**
 * 规则扫描之后的主体判定（screen 的同步尾段，两条路径共用）。
 * @param {object} base - 审计基础字段。
 * @param {object} cfg - 已解析的插件配置。
 * @param {{command?: string, cwd?: string, arguments?: object} | null} located - 回查结果。
 * @returns {{action: 'deny' | 'review', why: string, reason?: string, fields: object}} 判定。
 */
function subjectVerdict(base, cfg, located) {
  const subject = extractSubject(located?.arguments);
  if (subject === undefined) {
    if ((cfg?.unknownSubject ?? 'reject') === 'reject') {
      return {
        action: 'deny',
        why: 'command not found for callId',
        reason: policyT(agentLangOf(cfg), 'policy.noCommandReason'),
        fields: { ...base, action: 'deny', degraded: 'command' },
      };
    }
    return {
      action: 'review',
      why: 'command not found; unknownSubject=review',
      fields: { ...base, action: 'review', degraded: 'command' },
    };
  }

  return { action: 'review', why: 'rules passed', fields: { ...base, action: 'review' } };
}

/**
 * 遍历一个值里的全部字符串（own enumerable，对象与数组，深度上限 4 防构造深嵌套）。
 * @param {unknown} value - 任意值。
 * @param {(text: string, key: string) => void} visit - 访问器（key 为点分与下标组合路径，根为 `arguments`）。
 * @param {number} [depth] - 当前深度。
 * @param {string} [key] - 当前键路径。
 * @returns {void}
 */
function eachStringValue(value, visit, depth = 0, key = '') {
  if (typeof value === 'string') {
    visit(value, key === '' ? 'arguments' : key);
    return;
  }
  if (value === null || typeof value !== 'object' || depth >= 4) return;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      eachStringValue(value[index], visit, depth + 1, key === '' ? `[${index}]` : `${key}[${index}]`);
    }
    return;
  }
  for (const [name, childValue] of Object.entries(value)) {
    eachStringValue(childValue, visit, depth + 1, key === '' ? String(name) : `${key}.${String(name)}`);
  }
}
