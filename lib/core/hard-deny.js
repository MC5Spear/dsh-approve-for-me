/**
 * 专项规则 H1—H3（design §5.3；需求第 10 章）——新审批核心适配层。
 *
 * H1—H3 在模型与人工之前执行，默认开启、不可配置关闭、不依赖语言策略文件或用户配置。
 * 命中后新核心 gate 直接返回 `rejected`，理由说明规则、形态与命令键；不调用模型、不显示人工卡片、
 * 不允许人工推翻。判定只按命令文本，命中表示文本形态，不等于实际执行删除，也不把命中改写成安全判断。
 *
 * **判定单一来源。** 匹配、拆句与包装剥层全部由 `lib/policy.js` 的 `inspectHardDeny` 完成
 * （`docs/design.md` §12.1）；本模块是它唯一的生产调用方，不保留第二份匹配实现，只做三件事：
 * 1. 接收新核心的 `{toolName, arguments, argumentsUnparsed}` 输入，转交同一判定（参数未解析时把原文当一段命令文本再判）；
 * 2. 把 `{code, form, key, wrapDepth}` 映射为新核心的 `{hit, rule, reason, result}`，理由按 `language.agent` 取两语文案；
 * 3. 补齐 gate 记录所需的 `commandField`、`checked`、`statements`、`notes`、`wrapped`；`notes` 合并匹配器
 *    实际发生且可确认的未检查形态与适配层可确认的缺失（参数非对象/未解析、shell 工具无命令字段、
 *    命令文本未装配、顶层命令字段未识别），不伪造。匹配器缺失标记的稳定码：
 *    `wrapper-inner-unchecked`（无静态内层：-File／-EncodedCommand／标准输入，或执行标志后为空）、
 *    `wrap-depth-exceeded`（内层可提取但 H1 已到包装剥层上限）、`inner-not-fully-parsed`（引号不配对/无法完整提取）；
 *    另有 `cmd-continuation-not-joined`（引号外 CMD `^` 续行未合并、各段分别判定的说明，不是未检查）。
 *
 * **命令文本范围**沿用 `policy.js` 的装配口径：`command`／`cmd`／`script` 三键、同一参数对象内
 * `args`／`argv` 元素拼接、无三键而独有 `args`／`argv` 的数组、参数根数组，以及嵌套对象内的命令键；
 * 独立的 `description`、`justification`、`reason` 等说明字段不参与。`run_code` 的程序体不是命令文本，
 * 记为未检查，交模型按实际载荷判断。该装配范围比 design §5.3 的「shell 工具读 command、其他工具读
 * 顶层 command/cmd」更宽；250 条需求矩阵的匹配对象形态用例要求这一保守范围（宁可多拦），
 * 适配层不另行收窄。
 *
 * **保守边界**（与 `policy.js` 同口径）：PowerShell 反引号续行与 POSIX 反斜杠续行先合并，CMD `^`
 * 续行不合并（按分段判定并记录 `cmd-continuation-not-joined`）；引号外按 `;`、换行、`&`、`&&`、`|` 分段，每段独立判定，
 * 不跨段聚合递归/强制标志、入口或 URL。包装解释器只处理所在段；无执行标志、内层无法提取或包装过深时只放弃该段的 H1
 * 内层判定，H2/H3 仍按同一命令文本检查，不据此判安全。上述形态的细分覆盖在
 * `test/h13-newcore-matrix.test.mjs` 的 250 条夹具上执行。
 * @module dsh-approve-for-me/core/hard-deny
 */
import { hardFormTextOf, inspectHardDeny } from '../policy.js';
import { decisionText } from './decision-texts.js';

/** shell 类工具名（去路径与扩展名后小写）→ 命令族；仅用于「命令字段未识别」备注。 */
const SHELL_FAMILY_OF = Object.freeze({
  pwsh: 'powershell',
  powershell: 'powershell',
  pwsh_persistent: 'powershell',
  powershell_persistent: 'powershell',
  bash: 'posix',
  sh: 'posix',
  zsh: 'posix',
  dash: 'posix',
  bash_persistent: 'posix',
  sh_persistent: 'posix',
  cmd: 'cmd',
  persistent_shell: 'unknown',
  shell: 'unknown',
});

/**
 * 工具名归属：去掉路径与扩展名后小写。
 * @param {unknown} name
 * @returns {string}
 */
export const basenameOf = (name) => {
  if (typeof name !== 'string') return '';
  const base = name.split(/[\\/]/u).at(-1);
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/u, '');
};

/** 命中码 → 需求层次（H1/H2/H3）；登记表保证码以 hard-h1／hard-h2／hard-h3 开头。 */
const ruleOfCode = (code) => {
  if (code.startsWith('hard-h2')) return 'H2';
  if (code.startsWith('hard-h3')) return 'H3';
  return 'H1';
};

/**
 * 新核心记录的命令字段：只认顶层 `command`／`cmd` 字符串。
 * 判定本身不限于这两个字段（见模块头注），该字段只表示适配层从哪个顶层键取得命令文本；
 * 嵌套、数组或 `script` 形态命中也记为 `unrecognized`，`checked` 另行标明是否实际检查了文本。
 * @param {unknown} args
 * @returns {'command' | 'cmd' | 'unrecognized'}
 */
function commandFieldOf(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'unrecognized';
  if (typeof args.command === 'string') return 'command';
  if (typeof args.cmd === 'string') return 'cmd';
  return 'unrecognized';
}

/**
 * 对一次调用的命令文本执行 H1—H3（新核心 gate 的公开入口）。
 * 参数未解析成 JSON（`argumentsUnparsed`）或参数根是字符串时，统一匹配器无法从对象里取命令键；
 * 此时把原文字符串整体当作一段命令文本再检查一次，并在 `notes` 记「参数未解析」——按文本可判的部分判定，
 * 不把未解析参数记成已核对。
 * @param {{toolName?: unknown, arguments?: unknown, argumentsUnparsed?: boolean}} action - 审批请求中已绑定的工具名与完整参数。
 * @param {{language?: 'zh' | 'en', h2Mode?: 'strict' | 'recurse-and-autovar'}} [options] - 理由文案语言（缺省 zh 以兼容既有调用）与 H2 档位（缺省 strict）。
 * @returns {{hit: boolean, rule?: 'H1' | 'H2' | 'H3', reason?: string, result?: {rule: 'H1' | 'H2' | 'H3', code: string, form: string, key: string, wrapDepth: number}, commandField: 'command' | 'cmd' | 'unrecognized', checked: boolean, statements: number, wrapped: number, notes: string[]}}
 *   `checked` 表示是否装出至少一段命令文本；`statements` 是检查到命中（未命中为全部）的非空段数；
 *   `wrapped` 是命中所在的包装层数；`notes` 合并匹配器与适配层实际发生且可确认的未检查形态。
 */
export function matchHardDeny(action, options = {}) {
  const language = options.language === 'en' ? 'en' : 'zh';
  const h2Mode = options.h2Mode === 'recurse-and-autovar' ? 'recurse-and-autovar' : 'strict';
  const toolName = action?.toolName;
  const args = action?.arguments;
  const notes = [];
  const matcherNotes = [];
  const addNotes = (target, source) => {
    for (const note of source ?? []) if (!target.includes(note)) target.push(note);
  };
  let inspected = inspectHardDeny({ arguments: args }, { h2Mode });
  addNotes(matcherNotes, inspected.notes);
  const rawText = typeof args === 'string' ? args : action?.argumentsUnparsed === true && args !== null && typeof args === 'object' && typeof args.raw === 'string' ? args.raw : undefined;
  if (rawText !== undefined) {
    notes.push(typeof args === 'string' ? 'arguments-not-object' : 'arguments-unparsed-json');
    const rawInspected = inspectHardDeny({ arguments: { command: rawText } }, { h2Mode });
    addNotes(matcherNotes, rawInspected.notes);
    if (inspected.hit === undefined && rawInspected.hit !== undefined) inspected = { ...rawInspected, hit: { ...rawInspected.hit, key: 'raw' } };
    else inspected = { ...inspected, checked: inspected.checked || rawInspected.checked, statements: inspected.statements + rawInspected.statements };
  } else if (args === null || typeof args !== 'object') {
    notes.push('arguments-not-object');
  }
  const commandField = commandFieldOf(args);
  const shellTool = Object.hasOwn(SHELL_FAMILY_OF, basenameOf(toolName));
  if (!inspected.checked && shellTool) notes.push('shell-tool-without-command-field');
  else if (!inspected.checked && args !== null && args !== undefined && typeof args === 'object') notes.push('command-text-not-assembled');
  if (inspected.checked && !shellTool && commandField === 'unrecognized') notes.push('command-field-unrecognized');
  addNotes(notes, matcherNotes);
  const base = {
    commandField,
    checked: inspected.checked,
    statements: inspected.statements,
    notes,
  };
  if (inspected.hit === undefined) return { hit: false, wrapped: 0, ...base };
  const rule = ruleOfCode(inspected.hit.code);
  const wrap = inspected.hit.wrapDepth > 0 ? (language === 'zh' ? `；包装 ${inspected.hit.wrapDepth} 层` : `; wrapped ${inspected.hit.wrapDepth} layer(s)`) : '';
  const detail = language === 'zh'
    ? `${hardFormTextOf('zh', inspected.hit.form)}（命令键 "${inspected.hit.key}"${wrap}）`
    : `${hardFormTextOf('en', inspected.hit.form)} (command key "${inspected.hit.key}"${wrap})`;
  const reason = rule === 'H2'
    ? decisionText(language, inspected.hit.form === 'delete-readonly-autovar' ? 'hard-h2-autovar' : h2Mode === 'recurse-and-autovar' ? 'hard-h2-recursive' : 'hard-h2-strict', { detail })
    : decisionText(language, rule === 'H3' ? 'hard-h3' : 'hard', { rule, detail });
  return {
    hit: true,
    rule,
    reason,
    result: { rule, ...inspected.hit },
    wrapped: inspected.hit.wrapDepth,
    ...base,
  };
}
