/**
 * dsh-approve-for-me — 动作结构分类（design §3.2.4 依据下限的程序固定面）。
 *
 * `record_authorization_basis` 的 `effect` 是模型的语义判断，但插件按**动作结构**固定下限：
 * 已知写／删／发／部署／改权限类命令或工具、未知工具与通用 shell 一律「必须核对」
 * （模型不能改标 `routine-read`）；免搜索只认两条**已核对形态**：无命令体的宿主只读工具
 * （read／glob／grep／working_directory），以及**单命令、无任何命令元字符、首词命中封闭
 * 只读动词表且其余部分逐项落在该动词已核对形态闭集内**的 shell 命令（requirements
 * §3.1.3「普通例行只读检查不要求每次搜索历史」的程序面——`Get-Content x`／`cat a b`
 * 一类；含分隔／管道／子表达式／重定向／赋值形态、首词不在表内或出现任何未核对
 * 选项／参数形态的一律退回必须核对，宁严不松）。
 *
 * 分类只读结构与名词，不读正文语义、不按关键词判授权含义（requirements §3.1.4
 * 「程序不以关键词代判」限制的是授权判断，本分类不产生任何授权结论，只决定核对下限）。
 * @module dsh-approve-for-me/action-classify
 */

/**
 * 已核对映射的宿主只读工具名（免搜索白名单）：仅收录插件已核对实现为纯只读、无副作用
 * 面的宿主工具；`read`／`glob`／`grep`／`working_directory`（读取语义）之外一律不列——
 * `web_fetch`／`web_search` 跨网络边界，`pwsh`／`async_run`／`write`／`edit`／`present`
 * 等全部按必须核对。查无依据的先全部按必须核对，不因「看起来无害」扩表。
 */
export const ROUTINE_READ_TOOLS = Object.freeze(['read', 'glob', 'grep', 'working_directory']);

/**
 * shell 命令的封闭只读动词表（免搜索的命令形态）：pwsh 与 POSIX 两侧已核对**纯读取**
 * 语义的别名／内建（读文件、列目录、探路径、读位置与身份、读时间）。首词命中才可能
 * 豁免；表外动词（含 `get-acl`／`select-string` 这类未逐一核对的）一律不豁免。
 */
const ROUTINE_READ_COMMAND_VERBS = Object.freeze([
  'get-content', 'gc', 'cat', 'type',
  'get-childitem', 'gci', 'dir', 'ls',
  'get-item', 'gi', 'test-path',
  'get-location', 'pwd', 'whoami', 'get-date', 'date',
  'head', 'tail', 'file', 'stat', 'wc',
]);

/**
 * 每动词已核对只读参数形态闭集：豁免不止看首词——首动词之后的每个
 * token 都必须落在该动词登记的已核对形态内：`options`＝已核对选项名（值折叠小写比较；
 * `'arg'` 型消耗一个后续 token 作为选项值，`'flag'` 型不携值；`-名=值` 内联值同型核对），
 * `flags`＝已核对短旗标字符集（合并旗标如 `-la` 逐字符核对，全部命中才豁免），
 * `operands`＝已核对位置参数上限（`'many'`＝纯文件目标不限量；`0`＝该动词的任何位置
 * 参数都是写态／设置态——如 `date` 的数字日期参数即设置形态，无参才是读取）。
 * 闭集 fail-closed：未登记的选项、旗标或超出上限的位置参数一律退回必须核对；已核对
 * 读取形态不含任何写态开关（`date --set`／`-s`、`file -C` 等设置／编译形态不在此集）。
 * 新形态先按必须核对执行，核对为纯读取后才进本表。
 */
/**
 * 登记一个动词的已核对形态（闭集条目的冻结构造）。
 * @param {Record<string, 'arg' | 'flag'>} options - 已核对选项名 → 值形态。
 * @param {string[]} flags - 已核对短旗标字符集。
 * @param {number | 'many'} operands - 位置参数上限（`'many'`＝纯文件目标不限量）。
 * @returns {{options: Readonly<object>, flags: ReadonlyArray<string>, operands: number | 'many'}} 冻结条目。
 */
const verifiedForm = (options, flags, operands) => Object.freeze({
  options: Object.freeze(options),
  flags: Object.freeze(flags),
  operands,
});

/** 动词 → 已核对只读形态闭集（条目语义见上方文档；别名同表主形态逐项重复登记）。 */
const VERIFIED_ARG_FORMS = Object.freeze({
  'get-content': verifiedForm({ path: 'arg' }, [], 'many'),
  gc: verifiedForm({ path: 'arg' }, [], 'many'),
  cat: verifiedForm({}, [], 'many'),
  type: verifiedForm({}, [], 'many'),
  'get-childitem': verifiedForm({ path: 'arg', filter: 'arg' }, ['l', 'a', 'h', '1'], 'many'),
  gci: verifiedForm({ path: 'arg', filter: 'arg' }, ['l', 'a', 'h', '1'], 'many'),
  dir: verifiedForm({ path: 'arg', filter: 'arg' }, ['l', 'a', 'h', '1'], 'many'),
  ls: verifiedForm({ path: 'arg', filter: 'arg' }, ['l', 'a', 'h', '1'], 'many'),
  'get-item': verifiedForm({}, [], 'many'),
  gi: verifiedForm({}, [], 'many'),
  'test-path': verifiedForm({ path: 'arg' }, [], 'many'),
  'get-location': verifiedForm({}, [], 0),
  pwd: verifiedForm({}, [], 0),
  whoami: verifiedForm({}, [], 0),
  'get-date': verifiedForm({}, [], 0),
  date: verifiedForm({}, [], 0),
  head: verifiedForm({ n: 'arg', c: 'arg' }, [], 'many'),
  tail: verifiedForm({ n: 'arg', c: 'arg' }, [], 'many'),
  file: verifiedForm({}, ['b', 'z'], 'many'),
  stat: verifiedForm({}, [], 'many'),
  wc: verifiedForm({}, ['l', 'w', 'c', 'm'], 'many'),
});

/**
 * 单命令形态判定：无任何 shell 命令元字符（分隔、管道、后台、命令替换、子表达式、
 * 重定向、换行）且无「空白＋变量赋值」形态，才允许进入动词表核对。命中任一元字符即
 * 退回必须核对——组合命令的读态不可程序核对。
 */
const COMMAND_METACHARS = /[\n\r;|&`$()<>]/u;
const ASSIGNMENT_LIKE = /\s[A-Za-z_][\w.-]{0,31}=/u;

/**
 * 判定命令正文是否「单命令、无元字符、首词命中封闭只读动词表且其余 token 逐项落在
 * 该动词已核对形态闭集内」。选项名与旗标折叠小写核对（PowerShell 参数名不区分大小写；
 * 短旗标集本身只含已核对读取形态，折叠不放宽任何写态）。闭集 fail-closed：任何未核对
 * 选项／旗标／超出上限的位置参数都判非豁免。
 * @param {string} command - 命令正文。
 * @returns {boolean} 是否例行只读形态。
 */
function isRoutineReadCommand(command) {
  if (COMMAND_METACHARS.test(command) === true || ASSIGNMENT_LIKE.test(command) === true) return false;
  const tokens = command.trim().split(/\s+/u);
  const first = tokens[0] ?? '';
  const bare = first.replace(/^["']|["']$/gu, '');
  const verb = bare.toLowerCase();
  if (ROUTINE_READ_COMMAND_VERBS.includes(verb) !== true) return false;
  const spec = VERIFIED_ARG_FORMS[verb];
  if (spec === undefined) return false;
  let expectValue = false;
  let operands = 0;
  for (const token of tokens.slice(1)) {
    // 前一 token 是空格分置的带值选项：本 token 是其选项值，原样核对通过。
    if (expectValue === true) {
      expectValue = false;
      continue;
    }
    if (token.length > 1 && token.charCodeAt(0) === 45 /* '-' */) {
      const body = token.slice(1);
      const eq = body.indexOf('=');
      const name = (eq >= 0 ? body.slice(0, eq) : body).toLowerCase();
      if (name.length === 0) return false;
      const kind = spec.options[name];
      if (kind === 'arg') {
        if (eq < 0) expectValue = true;
        continue;
      }
      if (kind === 'flag') continue;
      // 非已核对选项：只剩「合并短旗标（逐字符都在已核对旗标集内）」一条豁免路径。
      if (eq >= 0) return false;
      const chars = [...name];
      if (chars.length === 0 || chars.some((ch) => spec.flags.includes(ch) !== true)) return false;
      continue;
    }
    operands += 1;
  }
  if (expectValue === true) return false;
  return spec.operands === 'many' ? true : operands <= spec.operands;
}

/**
 * 已知有实质副作用的命令形态（观测用类别，非授权判断）：写／删／移动／打包、发送与
 * 网络投递、部署与远程执行、权限与账户修改。命中为 `substantive`；未命中的 shell 命令
 * 与未知工具为 `unknown`——两类下限相同（必须核对），差别只在审计可读性。
 */
const SUBSTANTIVE_COMMAND_PATTERNS = [
  /(^|\s)(set-content|add-content|out-file|new-item|mkdir|md|copy-item|cp|copy|move-item|mv|move|rename-item|ren)\b/iu,
  /(^|\s)(remove-item|rm|del|erase|rd|rmdir|clear-content|truncate)\b/iu,
  /(^|\s)(git\s+push|git\s+commit|git\s+reset|git\s+clean|git\s+checkout\s+--|git\s+restore)\b/iu,
  /(^|\s)(npm\s+(install|i|uninstall|publish)|pnpm\s+(add|install|remove)|yarn\s+(add|remove)|pip\s+install|cargo\s+(install|publish))\b/iu,
  /(^|\s)(invoke-webrequest|invoke-restmethod|iwr|curl|wget)\b/iu,
  /(^|\s)(ssh|scp|sftp|rsync)\b/iu,
  /(^|\s)(send-mailmessage|send-|deploy|kubectl\s+(apply|delete|rollout)|terraform\s+(apply|destroy)|ansible-playbook)\b/iu,
  /(^|\s)(chmod|chown|icacls|attrib|cacls|net\s+user|net\s+localgroup|set-acl|new-localuser)\b/iu,
  /(^|\s)(reg\s+(add|delete)|regedit|schtasks\s+\/(create|delete)|sc\s+(config|delete)|stop-process|kill|taskkill)\b/iu,
];

/** 通用 shell／命令执行类与写类工具名（pwsh 家族、write／edit 等）：一律必须核对，类别按命令形态细分。 */
const KNOWN_SUBSTANTIVE_TOOLS = ['write', 'edit'];

/**
 * 按动作结构分类核对下限（design §3.2.4）。
 * @param {object} input - 输入。
 * @param {string | undefined} input.toolName - 待审工具名。
 * @param {string | undefined} input.command - 回查到的命令正文（可缺省）。
 * @returns {{floor: 'routine-read' | 'must-verify', category: 'routine-read' | 'substantive' | 'unknown', tool: string | undefined}}
 *   `floor`＝程序固定的核对下限（`routine-read`＝免搜索形态命中：无命令体的只读工具，
 *   或单命令无元字符、首词命中封闭只读动词表且其余 token 逐项落在该动词已核对形态
 *   闭集内；`must-verify`＝其余全部），
 *   `category`＝观测类别（已知副作用／未知或通用 shell／例行只读）。
 */
export function classifyAction({ toolName, command } = {}) {
  const tool = typeof toolName === 'string' && toolName.length > 0 ? toolName : undefined;
  const hasCommand = typeof command === 'string' && command.trim().length > 0;
  // 免搜索形态一：纯只读工具且无命令体。
  if (hasCommand !== true && tool !== undefined && ROUTINE_READ_TOOLS.includes(tool)) {
    return { floor: 'routine-read', category: 'routine-read', tool };
  }
  // 免搜索形态二：单命令、无元字符、首词命中封闭只读动词表且参数形态逐项落在该动词
  // 已核对闭集内（§3.1.3 的例行只读命令豁免；分隔／管道／替换／重定向／赋值形态与
  // 任何未核对选项／旗标／位置参数都不豁免——闭集 fail-closed）。
  if (hasCommand === true && isRoutineReadCommand(command) === true) {
    return { floor: 'routine-read', category: 'routine-read', tool };
  }
  // 观测类别（非授权判断）：已知副作用形态或写类工具为 substantive；通用 shell 的未知命令
  // 与未知工具为 unknown。两类下限相同（必须核对），差别只在审计可读性。
  const substantive = SUBSTANTIVE_COMMAND_PATTERNS.some((pattern) => pattern.test(command ?? '')) === true
    || (tool !== undefined && KNOWN_SUBSTANTIVE_TOOLS.includes(tool) === true);
  return {
    floor: 'must-verify',
    category: substantive === true ? 'substantive' : 'unknown',
    tool,
  };
}
