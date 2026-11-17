/**
 * dsh-approve-for-me — 审查器专用只读工具集。
 *
 * 双执行面（design §3.4）：生产路径（`rt.review`）按请求携带本地取证读取会话
 * （ctx.localEvidence，lib/local-evidence.js）——四个工具的一切读取／枚举经受限读绑定
 * 「绑定根内相对打开」，授权范围＝宿主确认的工作区根＋匹配行的额外目录；没有会话 cwd
 * （workspace-unavailable）、没有经证明的等价适配器（非 Windows／koffi 缺失，
 * path-binding-unavailable）或授权根身份失效（root-changed）时按稳定错误码回喂，
 * 不返回内容或枚举结果、不退回 node:fs 路径 API——不能把降级当本地目录功能已交付。
 * `node:fs` 路径 API（open/readdir/realpath/stat）保留在**未携带读取会话的直测回退面**
 * （实例级测试与工具语义单测），不构成生产取证路径；realpath／stat 在生产面只作展示
 * 诊断，不独立授予读取资格。
 * 根与目标的敏感根围栏（根围栏判据 / design §3.4「路径」段）：绑定面就绪后核对每个授权根
 * （工作区根＋匹配行额外目录，额外目录不豁免）的实际解析路径与句柄设备路径，命中或位于
 * DSH 敏感根（`DSH_HOME` 与默认 `~/.dsh`）之内即该根不可用，按 `root-rejected` 强制拒绝。
 * 目标级比对按**终句柄观测**执行：每次读取／枚举／再核重开目标后，对本次打开的终句柄观测
 * NT 规范终路径（`GetFinalPathNameByHandleW`，VOLUME_NAME_NT＋FILE_NAME_NORMALIZED，每终
 * 句柄一次），观测值过 NT 围栏段前缀判定（NT 围栏经 QueryDosDeviceW 名映射＋根推导回退
 * 换算取得）；观测失败即无法证明终对象不在敏感根内，按 `path-observation-unavailable`
 * 保守拒止（不放正文、不回退根级观测值或字面比对）。根自身作为枚举目标（空段链）对该次
 * 枚举重观测，不复用注册观测值。目标级观测比对是叠加层，不取代既有结构性保护：根句柄一次
 * 取得并钉住（同名字符串替换不产生新授权）、根内逐段相对打开、每段打开后核验并拒绝重解析、
 * 敏感字面名称两层先行拒止、文件 id／内容哈希再核——观测比对承接的恰是这些保护拦不住的
 * 形态：授权根在会话中途被整体移动（含移入敏感根，字面授权路径照旧映射原根）与 8.3 短名
 * 一类非重解析别名使终对象实际位于敏感根内。glob 与 grep 遍历内的目录按跳过处理（计数可
 * 观测）、grep 逐候选按剔除处理（观测失败计入 skipped），正文与枚举结果不出。
 * `read_file` 先整文件脱敏后分页（design §3.4「read_file 的先脱敏后分页」段）：
 * 从已核验句柄读入整个文件、整体脱敏（隔离工作者）后，任何一页都从整文件脱敏结果切出；
 * 整文件脱敏结果按「文件对象身份＋内容代次」缓存于请求内，同请求分页续读复用、对象变化
 * 失效重建；超过单文件扫描界或整份脱敏失败时任何页不返回。
 * 相对目标只按本次已核实执行目录解析（design §3.4「路径」段）：没有已核实执行
 * 目录时按 `cwd-unavailable` 回喂，不以插件进程 cwd 顶替；绝对目标不受影响。
 * `read_file` 成功页签发请求内 local ref（design §3.2.1「designated」段＋§3.4）：
 * 绑定要素与整文件脱敏缓存键同源（获准根、文件对象身份、内容代次、整文件脱敏结果哈希），
 * 记录表挂请求内状态（WeakMap 键＝toolContext，与脱敏缓存同生命周期），经 `localRefInfoOf`
 * 暴露只读查询供授权依据判定侧校验 designated.localRef；失败／超界／拒止形态不签发，
 * 正文自称的 token 不在记录表、不取得关联。
 * 本地计量进共享账本（design §3.6）：请求上下文携带共享账本（budget）与请求键
 * （correlationKey）时——目录遍历／枚举按 `directories`、候选收集按 `fileCandidates`、
 * 整文件读取与 grep 输入按 `scannedBytes` 经 meter 落同一账本（缓存命中照常计量）；
 * 到界停止新增工作（目录／候选停止遍历、扫描字节拒读，稳定码 budget-directories／
 * budget-file-candidates／budget-scanned-bytes 随审计行可观测）；隔离作业 correlation
 * 以请求键前缀化（read-file-whole／tool-result／readonly-tool），经宿主装配的派发前
 * 检查按输入字节预扣 scannedBytes（到界／中止不再派发新作业）、结算记录按实际输入结清。
 * 账本缺席（直测回退面）时计量与到界全部为无操作，工具行为不变。
 * 只读性由构造保证——不触发审批、不派生进程、不联网；敏感名称拒止清单两面共用。
 * 实例闭包状态是**未传上下文时的回退基线**；生产路径按请求构造快照、经 `run` 的第 4 参
 * 显式传入——在飞任务的基准目录/文案语言/超时/遮蔽清单/本地读取会话不受并发请求或热改影响。
 * @module dsh-approve-for-me/readonly-tools
 */
import { open, opendir, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { agentT } from './agent-texts.js';
import {
  redactText as redactTextIsolated,
  redactAll as redactAllIsolated,
  redactionPlaceholder,
  runSession as runIsolationSession,
  runWorkerTask,
} from './isolation.mjs';
import { RestrictedReadError } from './restricted-read.js';

/**
 * DSH 数据根目录：`DSH_HOME` 优先、缺省回落 `~/.dsh`——与本插件 reviews 目录同一解析口径
 * （lib/index.js 的 reviewsDir）；拒止围栏与自身落盘必须同源，自己写在哪就拒读到哪。
 * @returns {string} home 根。
 */
export function dshHome() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  return configured.length > 0 ? configured : join(homedir(), '.dsh');
}

/** 取词并做 `{param}` 占位替换（模型侧文案全部来自 agent-texts 字典）。 */
function fmt(text, params) {
  let out = text;
  for (const [key, value] of Object.entries(params ?? {})) out = out.replaceAll(`{${key}}`, String(value));
  return out;
}

/** 单次 `read_file` 的字节上限。 */
export const READ_MAX_BYTES = 64 * 1024;
/** `list_dir` 的条目上限。 */
export const LIST_MAX_ENTRIES = 200;
/** `glob` 的匹配上限。 */
export const GLOB_MAX_ENTRIES = 200;
/** `grep` 的匹配上限。 */
export const GREP_MAX_MATCHES = 100;
/** `grep` 单行字符数上限：超长行整行跳过、不截断（计数进结果尾部说明）。 */
export const GREP_MAX_LINE_CHARS = 500;
/** grep 源串长度上限：取证用正则远短于此，超限直接判不安全。 */
export const PATTERN_MAX_CHARS = 256;
/** grep 单文件字节上限：超过即跳过并在结果里说明，不整读进内存。 */
export const GREP_MAX_FILE_BYTES = 1024 * 1024;
/** grep 候选文件数上限（过滤后计数）：一次取证合理的文件数，达上限即停止搜索。 */
export const GREP_MAX_CANDIDATES = 200;
/** grep 原始候选上限（过滤前）：glob 过滤式在工作者内执行，主线程只按原始量封顶收集。 */
export const GREP_MAX_RAW_CANDIDATES = 2000;
/** glob 原始路径上限（匹配前）：遍历收集的相对路径批量送工作者匹配。 */
export const GLOB_MAX_RAW_PATHS = 2000;
/**
 * `read_file` 整文件扫描上限（design §3.4）：先整文件脱敏后分页要求读入整个
 * 文件，超过此界时不外送原文、不退回局部脱敏分页——稳定失败码＋实际覆盖说明回喂。
 * 可行下一步是改选更小文件、更窄目标或已有范围内其他不超过此界的材料；`grep` 对
 * 每文件同受 1 MiB 界约束（超界文件跳过），对同一超界文件改用 grep 仍取不到证据，
 * 拆分或改写文件不是恢复路径，调高预算也不解除该固定界（错误文案同此口径）。
 */
export const READ_WHOLE_MAX_BYTES = 1024 * 1024;
/** 请求内整文件脱敏缓存的条目上限：超出后按先入先出淘汰（每条 ≤1 MiB，防请求内无界驻留）。 */
const REDACTION_CACHE_MAX = 32;
/** 静态判据④的相邻量词原子连跑阈值：`a*a*a*a*b` 一类多项式回溯形态在此拦下。 */
export const ADJACENT_QUANTIFIERS_LIMIT = 4;
/** 单次遍历的目录数上限，防止在巨大目录树上打转。 */
const WALK_MAX_DIRS = 4000;

/** 凭据类文件名（按 basename 匹配）。 */
const DENIED_BASENAMES = Object.freeze([
  /^\.credentials/u,
  /^id_rsa/u,
  /^id_ed25519/u,
  /^\.env/u,
  /_history$/u,
  /^\.netrc$/u,
  /^\.git-credentials$/u,
  /^\.npmrc$/u,
  /^settings\.ya?ml$/u,
]);

/** 凭据类扩展名。 */
const DENIED_EXTENSIONS = new Set(['.pem', '.key', '.pfx', '.kdbx']);

/** 凭据类目录：`.ssh` 下全部拒止；`.aws` 下 `credentials`；`.docker` 下 `config.json`。 */
const DENIED_DIRECTORIES = Object.freeze({
  '.ssh': null,
  '.aws': 'credentials',
  '.docker': 'config.json',
});

/**
 * 浏览器规范存储的拒止清单（design §3.4）：键是上下文段名、值是该上下文之后任意层级
 * 都拒止的敏感基名，全部小写精确匹配、逐名列出。Chromium 系同布局浏览器（Edge、Chrome、
 * Chromium、Brave 等）认 `User Data` 段——`Login Data`/`Login Data For Account` 存登录凭据、
 * `Cookies` 存会话（`Network/Cookies` 新位置由任意层级自然覆盖）、`Web Data` 存自动填充与
 * 支付卡数据、`Local State` 含 os_crypt 密钥（上述密文的解密入口）；Firefox 认 `Profiles` 段
 * ——`logins.json`、`key4.db`/`key3.db`、`cookies.sqlite` 及其 `-wal` 变体。逐名列出而非
 * 前缀匹配，避免外溢到无关基名。
 */
const DENIED_BROWSER_CONTEXTS = Object.freeze({
  'user data': Object.freeze(['login data', 'login data for account', 'cookies', 'web data', 'local state']),
  profiles: Object.freeze(['logins.json', 'key4.db', 'key3.db', 'cookies.sqlite', 'cookies.sqlite-wal']),
});

/**
 * PowerShell 历史文件的拒止清单（design §3.4）：键是上下文段名（小写精确匹配）、值是对
 * 该段之后任意层级小写基名匹配的正则数组。PSReadLine 把交互历史按宿主名存为
 * `<宿主名>_history.txt`——默认控制台、Windows Terminal、VS Code 集成终端里都是
 * `ConsoleHost_history.txt`，VS Code 的 PowerShell 扩展控制台是
 * `Visual Studio Code Host_history.txt`；标准位置 Windows 在
 * `%APPDATA%\Microsoft\Windows\PowerShell\PSReadLine\`，Unix 在
 * `~/.local/share/powershell/PSReadLine/`（`$XDG_DATA_HOME` 变体同含该段）。宿主名随
 * 宿主程序而定、不可枚举，按 `_history.txt` 后缀形态一次覆盖全部宿主变体；该目录是组件
 * 专属数据目录，段内此形态没有常规用户文件，误伤范围接近零。历史中的口令与内部命令由此
 * 不能进入模型输入；改存后不再含 `PSReadLine` 段或不以 `_history.txt` 结尾的迁移副本
 * 与改名副本同属「不承诺识别改名副本」的既有边界。
 */
const DENIED_HISTORY_CONTEXTS = Object.freeze({
  psreadline: Object.freeze([/_history\.txt$/u]),
});

/**
 * 判断路径是否命中读取拒止清单。
 * @param {string} target - 目标路径（调用方已解析为绝对路径）。
 * @returns {{denied: boolean, reason?: string}} 判定结果。
 */
export function isDeniedPath(target) {
  const normalized = target.replace(/\\/gu, '/');
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  const basename = segments[segments.length - 1] ?? '';
  // 名称型清单在大小写不敏感的文件系统上必须同样不敏感，否则磁盘上的 SETTINGS.YAML 会漏过。
  const lowerBasename = basename.toLowerCase();
  for (const pattern of DENIED_BASENAMES) {
    if (pattern.test(lowerBasename)) return { denied: true, reason: `basename ${basename}` };
  }
  // 扩展名从基名最后一个点起取，点在首位（基名即扩展名的裸点文件，如 `.pem`）同样算扩展名；
  // 清单只含四个凭据类后缀，`.gitignore` 一类无主干隐藏文件的「后缀」不在清单内，不受影响。
  const dot = basename.lastIndexOf('.');
  if (dot >= 0 && DENIED_EXTENSIONS.has(basename.slice(dot).toLowerCase())) {
    return { denied: true, reason: `extension ${basename.slice(dot)}` };
  }
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index].toLowerCase();
    if (!Object.hasOwn(DENIED_DIRECTORIES, segment)) continue;
    const expected = DENIED_DIRECTORIES[segment];
    if (expected === null) return { denied: true, reason: `directory ${segment}` };
    if (segments[index + 1]?.toLowerCase() === expected) {
      return { denied: true, reason: `file ${segment}/${expected}` };
    }
  }
  // 浏览器规范存储：路径中先出现上下文段、其后任意层级出现列名基名即拒止（design §3.4）。
  // 只认上下文段真实在场——普通目录下的同名文件（如叫 Cookies、logins.json 的说明文档）
  // 不受影响，正例由测试固定；上下文段自身作为目标（列目录）也不在此拒止。段名与基名的
  // 匹配均不区分大小写；与 directory/file 类 reason 同口径，以小写形态写入 reason。
  for (let index = 0; index < segments.length - 1; index += 1) {
    const context = segments[index].toLowerCase();
    // hasOwn 防原型键：constructor 一类段名会取到 Object.prototype 的继承属性（函数），
    // 与上面 DENIED_DIRECTORIES 分支同口径，不能靠 undefined 判缺席。
    if (!Object.hasOwn(DENIED_BROWSER_CONTEXTS, context)) continue;
    const names = DENIED_BROWSER_CONTEXTS[context];
    for (let scan = index + 1; scan < segments.length; scan += 1) {
      const name = segments[scan].toLowerCase();
      if (names.includes(name)) return { denied: true, reason: `browser ${context}/${name}` };
    }
  }
  // PowerShell 历史文件：路径中先出现 PSReadLine 段、其后任意层级基名命中该段的历史形态
  // 即拒止（design §3.4）。只认上下文段真实在场——段外同名后缀的普通文件照常可读，段自身
  // 作为目标（列目录）不拒止，与浏览器上下文段同口径；段名与基名匹配不区分大小写，
  // reason 以小写形态写入。hasOwn 防原型键，与上面两个查表分支同纪律。
  for (let index = 0; index < segments.length - 1; index += 1) {
    const context = segments[index].toLowerCase();
    if (!Object.hasOwn(DENIED_HISTORY_CONTEXTS, context)) continue;
    for (let scan = index + 1; scan < segments.length; scan += 1) {
      const name = segments[scan].toLowerCase();
      if (DENIED_HISTORY_CONTEXTS[context].some((pattern) => pattern.test(name))) {
        return { denied: true, reason: `history ${context}/${name}` };
      }
    }
  }
  return { denied: false };
}

/**
 * 判定路径是否落在 DSH 数据根之内（design §3.4）：路径前缀围栏，不按目录名匹配——
 * 只看「是否在 home 根之下」，不看段名，工作区同名 `sessions` 目录不受影响。
 * 两个根都判：`DSH_HOME`（若设置）与默认 `~/.dsh`——操作者迁移 home 后旧目录仍在磁盘上，双根都拒。
 * 目标与根都取「字面＋真实路径」双形态比较：home 以 8.3 短名或符号链接／联结点（junction）拼写
 * 给出时按物理根拦截，别名拼写不能绕过；根下不存在的路径按字面形态对字面根命中，不要求文件在场。
 * 根不存在时没有 realpath，只有字面形态（与 checkDenied 的字面回退同一纪律）。
 * 每次判定现做 realpath、不缓存：DSH_HOME 可热改、联结点可重指向，围栏按当前文件系统逐次解析。
 * 误伤范围：`DSH_HOME` 指到工作区内部/其父目录属自伤配置，接受。
 * @param {string} real - 目标经 realpath 归一（或不存在时字面回退）的绝对路径。
 * @param {string} literal - 目标剥流后缀后的字面绝对路径。
 * @param {() => string} [dshHomeOf] - home 取法注入点（测试注入临时目录）。
 * @returns {Promise<{denied: boolean, reason?: string}>} 判定结果。
 */
async function dshHomeVerdict(real, literal, dshHomeOf = dshHome) {
  // 目标形态集：常态 realpath 与字面相同，集合退化为单形态。
  const targets = [...new Set([resolve(real), resolve(literal)].map((path) => path.toLowerCase()))];
  const roots = [];
  const primary = dshHomeOf();
  if (typeof primary === 'string' && primary.length > 0) roots.push(primary);
  const fallback = join(homedir(), '.dsh');
  if (!roots.some((root) => resolve(root).toLowerCase() === resolve(fallback).toLowerCase())) {
    roots.push(fallback);
  }
  // 大小写不敏感的前缀比较（Windows 文件系统语义）；每个根的字面与真实路径两形态都作围栏。
  const fences = new Set();
  for (const root of roots) {
    const literalRoot = resolve(root).toLowerCase();
    fences.add(literalRoot);
    try {
      const physicalRoot = (await realpath(resolve(root))).toLowerCase();
      if (physicalRoot !== literalRoot) fences.add(physicalRoot);
    } catch { /* 根 realpath 失败（典型为根不存在）：只有字面形态 */ }
  }
  for (const target of targets) {
    for (const fence of fences) {
      if (target === fence || target.startsWith(fence + sep) || target.startsWith(`${fence}/`)) {
        return { denied: true, reason: 'dsh-home' };
      }
    }
  }
  return { denied: false };
}

/**
 * 敏感根清单（根围栏判据 / design §3.4「路径」段）：`DSH_HOME`（注入取法）与默认 `~/.dsh`
 * 双根，与 dshHomeVerdict 的根集同口径——操作者迁移 home 后旧目录仍在磁盘上，双根都拒。
 * @param {() => string} dshHomeOf - home 取法注入点。
 * @returns {string[]} 敏感根（绝对路径，未去大小写）。
 */
function sensitiveRootsOf(dshHomeOf) {
  const roots = [];
  const primary = dshHomeOf();
  if (typeof primary === 'string' && primary.length > 0) roots.push(primary);
  const fallback = join(homedir(), '.dsh');
  if (!roots.some((root) => resolve(root).toLowerCase() === resolve(fallback).toLowerCase())) {
    roots.push(fallback);
  }
  return roots;
}

/** 小写归一的路径键（与前缀围栏比较配套）。 */
const lowerPathKey = (pathText) => resolve(String(pathText)).toLowerCase();

/**
 * target 是否等于 fence 或位于其内：整段前缀（`fence＋分隔符`）而非简单字符串前缀，
 * 与 dshHomeVerdict 的围栏比较同口径；两侧都已小写归一。
 * @param {string} targetLower - 小写归一的目标路径。
 * @param {string} fenceLower - 小写归一的围栏路径。
 * @returns {boolean} 是否命中。
 */
function pathInsideFence(targetLower, fenceLower) {
  return targetLower === fenceLower
    || targetLower.startsWith(fenceLower.endsWith(sep) || fenceLower.endsWith('/') ? fenceLower : `${fenceLower}\\`)
    || targetLower.startsWith(`${fenceLower}/`);
}

/**
 * 根级敏感围栏计算（根围栏判据 / design §3.4「路径」段）：对会话已注册的每个授权根，取
 * 「实际解析路径」（注入的解析器——默认 node:fs realpath，联结点／短名拼写在此归一为
 * 物理位置）与「句柄设备路径」（绑定层 rootIdentity），与 DSH 敏感根比对——命中或位于
 * 其内即该根不可用（root-rejected）。用户配置的额外目录与工作区根同一判定，不豁免。
 * 设备路径（NT 命名空间）与敏感根（Win32 路径）的比对经卷映射换算，两条来源：敏感根
 * 盘符的 NT 前缀优先经 QueryDosDeviceW 系统名映射查询取得（纯名字服务，不触碰敏感对象、
 * 无新观测原语；`\Device\...` 形态直接用，`\??\<盘符>\...`（subst）形态递归换算一次）
 * ——同卷多盘符（mountvol／subst）形态由此闭合；授权根的实际 Win32 路径与其设备路径
 * 尾段对齐的根推导保留为回退（名映射查询失败或未注入时），对齐形态两层——实际解析路径
 * 优先，解析失败（根被整体改名移走）时按授权根字面路径与注册观测对对齐，反例①（rename
 * 整根）形态由此闭合。两者都不可得时该围栏只有 Win32 形态参与：Win32 实际路径比对已
 * 覆盖联结点把根指向敏感根的命中形态，NT 形态是句柄所指的加固面；残余不可得形态（如
 * 名映射被系统策略拒绝且根推导两层都失败的盘符）按当前形态不产生 NT 围栏、如实保留，
 * 不虚构围栏也不据此宣称闭合（design §11.3 真机核验项）。
 * @param {{rootPath: string, identity?: {devicePath?: string | null}}[]} roots - 会话根快照。
 * @param {() => string} dshHomeOf - home 取法注入点。
 * @param {(pathText: string) => Promise<string>} resolveActual - 实际路径解析器（默认 realpath）。
 * @param {((driveLetter: string) => Promise<string[] | null>) | null} [dosDeviceOf] - 盘符名
 *   映射查询注入点（会话的 dosDeviceTargets）；缺席时只用根推导回退。
 * @returns {Promise<{rejectedRootKeys: Set<string>, win32Fences: Set<string>, ntFences: Set<string>}>}
 *   命中根的小写键集合与两种围栏形态（供目标级设备路径比对复用）。
 */
async function computeRootFence(roots, dshHomeOf, resolveActual, dosDeviceOf = null) {
  // 敏感根围栏：字面＋实际两形态（实际形态解析失败——典型为根不存在——只有字面形态）。
  const win32Fences = new Set();
  for (const sensitive of sensitiveRootsOf(dshHomeOf)) {
    win32Fences.add(lowerPathKey(sensitive));
    try {
      const actual = await resolveActual(resolve(sensitive));
      if (typeof actual === 'string' && actual.length > 0) win32Fences.add(lowerPathKey(actual));
    } catch { /* 解析失败按字面围栏（与 dshHomeVerdict 的字面回退同纪律） */ }
  }
  // 各授权根的实际 Win32 路径（联结点／短名拼写在此暴露物理位置）。
  const actualByRoot = new Map();
  for (const root of roots) {
    try {
      actualByRoot.set(root, await resolveActual(resolve(root.rootPath)));
    } catch {
      actualByRoot.set(root, null);
    }
  }
  // 卷映射推导（回退来源）：授权根的 Win32 形态去盘符后的尾段与其注册设备路径尾段对齐 →
  // 盘符↔NT 卷前缀。Win32 形态优先取实际解析路径（联结点／短名拼写在此归一）；实际解析
  // 失败（典型为根被整体改名移走——注册观测对不随移动失效，反例①形态）回退授权根字面
  // 路径对齐（字面含别名段时对不齐，按不可得如实处理；首个对齐成功的形态生效）。
  const volumePrefixes = new Map();
  for (const root of roots) {
    const actual = actualByRoot.get(root);
    const devicePath = typeof root.identity?.devicePath === 'string' ? root.identity.devicePath.toLowerCase() : '';
    if (devicePath.length === 0) continue;
    const forms = [];
    if (typeof actual === 'string' && actual.length > 0) forms.push(actual.toLowerCase());
    forms.push(resolve(root.rootPath).toLowerCase());
    for (const form of forms) {
      const drive = /^([a-z]):\\/u.exec(form);
      if (drive === null) continue;
      const tail = form.slice(2);
      if (devicePath.endsWith(tail) && devicePath.length > tail.length) {
        volumePrefixes.set(drive[1], devicePath.slice(0, devicePath.length - tail.length));
        break;
      }
    }
  }
  /**
   * 盘符的 NT 卷前缀（优先来源：QueryDosDeviceW 名映射）。`\Device\...` 目标直接作前缀；
   * `\??\<盘符>\尾段`（subst 把盘符映射到 Win32 路径）取其盘符递归换算一次（深度限 2
   * 防环）再拼回尾段；查询失败返回 null（调用方回退根推导）。
   */
  const mappedDrivePrefix = async (driveLetter, depth = 0) => {
    if (dosDeviceOf === null || typeof dosDeviceOf !== 'function') return null;
    let targets;
    try {
      targets = await dosDeviceOf(driveLetter);
    } catch {
      return null;
    }
    if (Array.isArray(targets) !== true) return null;
    for (const raw of targets) {
      const target = String(raw ?? '').toLowerCase().replace(/[\\/]+$/u, '');
      if (target.startsWith('\\device\\')) return target;
      const link = /^\\\?\?\\([a-z]):\\(.*?)$/u.exec(target);
      if (link !== null && depth < 2) {
        const nested = await mappedDrivePrefix(link[1], depth + 1);
        if (nested !== null) {
          return nested + (link[2].length > 0 ? `\\${link[2].replace(/[\\/]+$/u, '')}` : '');
        }
      }
    }
    return null;
  };
  // 敏感围栏的 NT 形态：盘符前缀优先名映射，回退根推导；都不可得时该围栏无 NT 形态。
  const ntFences = new Set();
  for (const fence of win32Fences) {
    const drive = /^([a-z]):\\/u.exec(fence);
    if (drive === null) continue;
    const prefix = (await mappedDrivePrefix(drive[1])) ?? volumePrefixes.get(drive[1]);
    if (prefix !== undefined && prefix !== null) ntFences.add(`${prefix}${fence.slice(2)}`);
  }
  // 命中判定：根的实际 Win32 路径或句柄设备路径任一落在围栏内 → root-rejected；
  // 实际路径（两形态任一）命中通用敏感名清单同样 root-rejected（终柄敏感名：授权根经
  // junction／重解析落到敏感名——如整根指向 .ssh——时整根拒绝，与目标级终柄判定
  // 同源清单；名称级语义与字面路径判定一致，不新增围栏形态）。
  const rejectedRootKeys = new Set();
  for (const root of roots) {
    const actual = actualByRoot.get(root);
    const actualLower = typeof actual === 'string' && actual.length > 0 ? lowerPathKey(actual) : null;
    const devicePath = typeof root.identity?.devicePath === 'string' ? root.identity.devicePath.toLowerCase() : null;
    const win32Hit = actualLower !== null && [...win32Fences].some((fence) => pathInsideFence(actualLower, fence));
    const ntHit = devicePath !== null && devicePath.length > 0
      && [...ntFences].some((fence) => pathInsideFence(devicePath, fence));
    const nameHit = (actualLower !== null && isDeniedPath(actual).denied)
      || (devicePath !== null && devicePath.length > 0 && isDeniedPath(root.identity.devicePath).denied);
    if (win32Hit || ntHit || nameHit) rejectedRootKeys.add(lowerPathKey(root.rootPath));
  }
  return { rejectedRootKeys, win32Fences, ntFences };
}

/**
 * 终句柄观测的设备路径是否落在敏感根 NT 围栏内（目标级比对，design §3.4「路径」段）。
 * 输入是 identity.finalDevicePath——本次打开的终句柄上逐次观测的 NT 规范终路径（不是
 * 根注册观测值）：每终句柄一次、随每次读取／枚举／再核重开发生。本函数只判命中；
 * 观测失败（null／空）不由本函数处置——调用面按 path-observation-unavailable 保守
 * 拒止或跳过（围栏为空即 NT 围栏不可得时不命中：非重解析路径无法跨卷进入敏感根，
 * 与观测失败是两回事，后者仍保守处置）。
 * @param {string | null | undefined} finalDevicePath - 终句柄终路径观测值。
 * @param {Set<string>} ntFences - 小写 NT 围栏集合。
 * @returns {boolean} 是否命中。
 */
function devicePathRejected(finalDevicePath, ntFences) {
  if (typeof finalDevicePath !== 'string' || finalDevicePath.length === 0 || ntFences.size === 0) return false;
  const lower = finalDevicePath.toLowerCase();
  for (const fence of ntFences) {
    if (pathInsideFence(lower, fence)) return true;
  }
  return false;
}

/**
 * 终句柄观测的最终路径是否命中通用敏感名清单（终柄敏感名：终柄路径与字面／解析 Win32 路径
 * 并列过同一套名称级判定）。经 junction／重解析点落到敏感名的对象由此不再逃逸；清单语义
 * 本来就是名称级匹配，这里直接复用 {@link isDeniedPath}（反斜杠归一、逐段 basename／目录
 * ／浏览器与历史上下文判定全部同源）。只判命中；观测失败（null／空）不由本函数处置。
 * @param {string | null | undefined} finalDevicePath - 终句柄终路径观测值。
 * @returns {boolean} 是否命中。
 */
function sensitiveNameRejected(finalDevicePath) {
  if (typeof finalDevicePath !== 'string' || finalDevicePath.length === 0) return false;
  return isDeniedPath(finalDevicePath).denied;
}

/**
 * 终句柄观测失败的保守拒绝结果（design §3.4「路径」段：观测失败即无法证明终对象不在
 * 敏感根内，按 path-observation-unavailable 拒止回喂，不回退根级观测值或字面比对）。
 * 文案用独立键 tool.deniedDshUnverified——只说明无法核实、未取得正文；实际命中的
 * root-rejected 才走 deniedDsh 模板断言位于 DSH 数据目录，reason 位两处同源
 * （协议码原样随行，§7.5）。
 * @param {(key: string, params?: object) => string} t - 语言取词器。
 * @param {string} raw - 模型给出的原始路径（回显用）。
 * @returns {object} 错误结果。
 */
function pathObservationUnavailableResult(t, raw) {
  return {
    text: t('tool.deniedDshUnverified', { path: raw, reason: 'path-observation-unavailable' }),
    isError: true,
    denied: true,
    deniedReason: 'path-observation-unavailable',
  };
}

/**
 * 终句柄观测是否可得（观测失败＝finalDevicePath 缺席：查询失败、返回空或超长截断，
 * 绑定层一律置 null）。观测失败与围栏不可得是两回事：前者无法证明终对象不在敏感根内、
 * 一律保守处置；后者（ntFences 为空）只是比对输入缺席、比对自然不命中。
 * @param {object | undefined} identity - 绑定层返回的对象身份。
 * @returns {boolean} 终路径观测值在场。
 */
function finalObservationPresent(identity) {
  return typeof identity?.finalDevicePath === 'string' && identity.finalDevicePath.length > 0;
}

/**
 * 把 glob 模式编译成正则。支持 `**`、`*`、`?`；方括号按字面量转义，不解析字符类语法；
 * `/` 只作为路径分隔符。
 * @param {string} pattern - glob 模式。
 * @returns {RegExp} 匹配整个相对路径（`/` 分隔）的正则。
 */
export function globToRegExp(pattern) {
  const source = pattern.replace(/\\/gu, '/');
  let out = '^';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '*') {
      if (source[index + 1] === '*') {
        index += 1;
        if (source[index + 1] === '/') {
          index += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(char)) {
      out += `\\${char}`;
    } else {
      out += char;
    }
  }
  return new RegExp(`${out}$`, 'u');
}

/**
 * 判断 index 处是否开始一个量词（`*`/`+`/`?` 或合法 `{n,m}` 形态）。
 * 判据④的连跑计数用：原子带量词时计数由量词分支自增，原子分支只在前瞻到「无量化」时清零。
 * @param {string} source - 正则源串。
 * @param {number} index - 待判位置。
 * @returns {boolean} 是否量词起点。
 */
function isQuantifierAhead(source, index) {
  const char = source[index];
  if (char === undefined) return false;
  if (char === '*' || char === '+' || char === '?') return true;
  return char === '{' && /^\{\d+(,\d*)?\}/u.test(source.slice(index));
}

/**
 * 静态校验模型给出的 grep 正则（design §3.4）：拒止已知病态回溯形态——静态判据挡形态，
 * 工作者线程挡时长（通过检查的模式也不在主线程执行，超时与取消由 `terminate()` 强制生效）。
 * 分界：本函数只校验「模型 pattern」；deny/redact 配置（操作者自担）与 `globToRegExp` 的生成式
 * 翻译不套此校验——拒止操作者的 deny 规则会让防护静默失效，比病态回溯更危险；生成式匹配
 * 全程在工作者内执行，由线程终止机制承接时限。
 * 判据：①长度 ≤ `PATTERN_MAX_CHARS`；②量词作用于组、且组体内（含嵌套）出现过量词或 `|` → 拒止
 * （嵌套量词、`(a|a)*` 类歧义选择一并覆盖；前后视组按普通组归组；惰性量词与贪婪同形）；
 * ③反向引用 `\1`–`\9`（含 `\k<name>` 命名形式）→ 拒止；④相邻量词原子连跑达 `ADJACENT_QUANTIFIERS_LIMIT` → 拒止
 * （`a*a*a*a*b` 一类可变跨度紧邻堆叠；带量词原子由量词自增计数，无量化原子与零宽转义中断
 * 连跑；组边界与 `|` 透明——`a*(?:b*c*d*)e*` 与 `a*b*c*d*e` 同形归一；残余形态由工作者终止机制承接）。
 * @param {string} source - 正则源串。
 * @returns {string | undefined} 拒止稳定码（拒止码两语：`pattern-too-long`／`backreference`
 *   ／`quantified-complex-group`／`adjacent-quantified-atoms`——码保真随行，两语解释由
 *   `unsafePatternReason` 查字典）；安全时返回 `undefined`。
 */
export function assertSafePattern(source) {
  if (source.length > PATTERN_MAX_CHARS) {
    return 'pattern-too-long';
  }
  /** 每个未闭合组的「复杂」标记：组内（含嵌套内容）出现过量词或 `|`。 */
  const complexStack = [];
  /**
   * 续算通道（与 complexStack 平行入栈）：无量化原子会中断连跑，但若它恰好是「即将被组量化」
   * 的组内末原子，该中断需在组闭处撤销——`(a)*(b)*(c)*(d)*` 与 `a*a*a*a*` 同级回溯（组的量化
   * 性＝末原子带量词），记下中断前的连跑值，`)` 后随量词时恢复，由量词分支正常自增。组开把
   * 组外待续算压栈：嵌套组的内组首原子不得覆写外层已捕获的组前连跑（`a*b*c*(?:d(?:e))*` 与
   * `a*b*c*(?:(?:d)e)*` 同语言同拦）；组闭未恢复时向外交接——更早的中断优先，替换的语义安全
   * 由量化组首原子的重捕获保证（消耗性恢复后链自组前真实连跑重新起算）。
   */
  const carryStack = [];
  let runBeforeAtomReset = 0;
  let atomResetCarry = false;
  let lastAtomWasGroup = false;
  let lastGroupComplex = false;
  let quantifiedRun = 0;
  const resetRunForAtom = () => {
    if (!atomResetCarry) runBeforeAtomReset = quantifiedRun;
    atomResetCarry = true;
    quantifiedRun = 0;
  };
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\\') {
      const next = source[index + 1];
      // 反向引用整类拒止（design §3.4 判据③）：数字形式 `\1`–`\9` 与命名形式 `\k<name>`。
      if ((next >= '1' && next <= '9') || next === 'k') return 'backreference';
      index += 1;
      // 多字符转义按语法整段消费为一个原子（`\xHH`、`\uHHHH`、`\u{...}`、`\cX`、`\p{…}`／`\P{…}`）：
      // 逐字符读会把 `\x41` 拆成幻影原子、把连跑逐次清零（`\x41*`×4 与 `A*`×4 同级回溯）。
      if (next === 'x') {
        for (let h = 0; h < 2 && /[0-9a-fA-F]/u.test(source[index + 1] ?? ''); h += 1) index += 1;
      } else if (next === 'u') {
        if (source[index + 1] === '{') {
          while (source[index + 1] !== '}' && index + 1 < source.length) index += 1;
          if (source[index + 1] === '}') index += 1;
        } else {
          for (let h = 0; h < 4 && /[0-9a-fA-F]/u.test(source[index + 1] ?? ''); h += 1) index += 1;
        }
      } else if (next === 'c') {
        if (/[A-Za-z]/u.test(source[index + 1] ?? '')) index += 1;
      } else if (next === 'p' || next === 'P') {
        if (source[index + 1] === '{') {
          while (source[index + 1] !== '}' && index + 1 < source.length) index += 1;
          if (source[index + 1] === '}') index += 1;
        } else if (source[index + 1] !== undefined) index += 1;
      }
      lastAtomWasGroup = false;
      // 转义原子带量词时保留连跑计数（量词分支自增）；无量化才中断。零宽断言按中断计，唯独
      // `\B` 例外：它是宽容零宽（对全部内部位置成立），不消除分割歧义——`a*a*a*\Ba*` 与
      // `a*a*a*a*` 的四段歧义同构，按不中断计（偏多拦口径）。
      if (!isQuantifierAhead(source, index + 1) && next !== 'B') resetRunForAtom();
      continue;
    }
    if (char === '[') {
      // 字符类：内含的 `|` 与量词都不参与归组，整段消费到未转义的 `]`。
      index += 1;
      while (index < source.length && source[index] !== ']') {
        if (source[index] === '\\') index += 1;
        index += 1;
      }
      lastAtomWasGroup = false;
      if (!isQuantifierAhead(source, index + 1)) resetRunForAtom();
      continue;
    }
    if (char === '(') {
      // 捕获/非捕获/前后视组一律按普通组归组；组前缀字符（`?:`、`?=`、`?!`、`?<=`、`?<!`、`?<name>`）
      // 先消费掉——否则 `(?:ab)+` 的 `?` 会被当成量词把组误标成「复杂」，放行范围误收窄。
      // 组开边界透明：`a*(?:b*c*)` 与 `a*b*c*` 同形归一，连跑计数跨组继续。组开把组外待续算
      // 压栈、组内重新起算——组外无量化原子的中断是真实隔断（`a*b*c(x)*(y)*` 左右两段不相邻），
      // 不得被组闭恢复撤销；压栈值供组闭未恢复时按「更早者优先」交还给外层。
      complexStack.push(false);
      carryStack.push([runBeforeAtomReset, atomResetCarry]);
      lastAtomWasGroup = false;
      atomResetCarry = false;
      if (source[index + 1] === '?') {
        index += 2;
        const lead = source[index];
        if (lead === ':' || lead === '=' || lead === '!') {
        } else if (lead === '<') {
          index += 1;
          const behind = source[index];
          if (behind === '=' || behind === '!') index += 1;
          else {
            while (index < source.length && /[A-Za-z0-9_]/u.test(source[index])) index += 1;
            if (source[index] === '>') index += 1;
          }
          index -= 1;
        } else {
          index -= 1; // 裸 `(?)`（u 旗标下编译报错）等形态不在此消费，交编译期报错拦下。
        }
      }
      continue;
    }
    if (char === ')') {
      const complex = complexStack.pop() ?? false;
      if (complexStack.length > 0 && complex) complexStack[complexStack.length - 1] = true;
      lastAtomWasGroup = true;
      lastGroupComplex = complex;
      // 组闭边界：无量化组等价于其内容原子（`(?:a*b*c*)d*` 与 `a*b*c*d*` 同形归一，连跑跨组继续）；
      // 量化组的量化性＝末原子带量词——末原子的中断在此撤销（恢复中断前连跑），由后随量词分支
      // 正常自增，`(a)*(b)*(c)*(d)*`、`(?:ab)+(?:cd)+(?:ef)+(?:gh)+` 与裸写四级连跑同拦。恢复后
      // 回到组开前的续算状态（外层自己的待续算不被本组消费）；未恢复（无后随量词）时向外交接：
      // 本组末原子的中断传递外承（嵌套量化组 `x*((a))*` 的恢复义务由外层组闭承接），组开前已有
      // 更早续算时保留更早的（其捕获的连跑上下文更大）。
      const outerCarry = carryStack.pop() ?? [0, false];
      if (atomResetCarry && isQuantifierAhead(source, index + 1)) {
        quantifiedRun = runBeforeAtomReset;
        runBeforeAtomReset = outerCarry[0];
        atomResetCarry = outerCarry[1];
      } else if (outerCarry[1]) {
        runBeforeAtomReset = outerCarry[0];
        atomResetCarry = true;
      }
      continue;
    }
    if (char === '|') {
      if (complexStack.length > 0) complexStack[complexStack.length - 1] = true;
      lastAtomWasGroup = false;
      atomResetCarry = false; // 分支边界：他分支的中断不带入本分支的组闭恢复。
      continue; // 选择边界透明：歧义选择由判据②归组，连跑计数跨分支继续。
    }
    if (char === '*' || char === '+' || char === '?') {
      // 惰性后缀（`*?`、`+?`、`??`）与贪婪同形，一并消费。
      if (source[index + 1] === '?') index += 1;
      if (lastAtomWasGroup && lastGroupComplex) return 'quantified-complex-group';
      if (complexStack.length > 0) complexStack[complexStack.length - 1] = true;
      lastAtomWasGroup = false;
      quantifiedRun += 1;
      if (quantifiedRun >= ADJACENT_QUANTIFIERS_LIMIT) return 'adjacent-quantified-atoms';
      continue;
    }
    if (char === '{') {
      // `{n,m}` 量词；非此形态按字面量消费（`u` 旗标下非法花括号在编译时报错，走 regexFail 路径）。
      const matched = /^\{\d+(,\d*)?\}/u.exec(source.slice(index));
      if (matched !== null) {
        index += matched[0].length - 1;
        if (source[index + 1] === '?') index += 1;
        if (lastAtomWasGroup && lastGroupComplex) return 'quantified-complex-group';
        if (complexStack.length > 0) complexStack[complexStack.length - 1] = true;
        lastAtomWasGroup = false;
        quantifiedRun += 1;
        if (quantifiedRun >= ADJACENT_QUANTIFIERS_LIMIT) return 'adjacent-quantified-atoms';
      } else {
        // 字面量花括号是消费性原子，中断连跑（续算通道同其他原子）。
        resetRunForAtom();
      }
      lastAtomWasGroup = false;
      continue;
    }
    lastAtomWasGroup = false;
    // 字面量字符（含 `.`）带量词时保留连跑计数（量词分支自增）；无量化才中断。
    if (!isQuantifierAhead(source, index + 1)) resetRunForAtom();
  }
  return undefined;
}

/**
 * 拒止稳定码 → 随语言解释（拒止码两语：中文模型路径不再内嵌自产英文原因——码保真随行，
 * 普通说明进两语字典；闭集显式映射，未知码按码原样透传，不吞不改）。
 * @param {(key: string, params?: object) => string} t - 语言取词器。
 * @param {string} code - `assertSafePattern` 的拒止码。
 * @returns {string} 随语言的解释文本。
 */
function unsafePatternReason(t, code) {
  if (code === 'pattern-too-long') return t('tool.unsafeReason.pattern-too-long', { max: PATTERN_MAX_CHARS });
  if (code === 'backreference' || code === 'quantified-complex-group' || code === 'adjacent-quantified-atoms') {
    return t(`tool.unsafeReason.${code}`);
  }
  return code;
}

/**
 * 解析调用方给出的路径；相对路径以 `rootDir` 为基准。
 * `rootDir` 为空（本次调用没有已核实执行目录）时相对目标解析为 `null`——
 * 由调用方按 `cwd-unavailable` 回喂，绝不以插件进程 cwd 顶替；绝对目标不受影响。
 * @param {unknown} raw - 原始路径参数。
 * @param {string | null} rootDir - 已核实执行目录（基准）；null＝没有已核实目录。
 * @returns {string | null} 绝对路径；相对目标且无基准时为 null。
 */
function resolveTarget(raw, rootDir) {
  if (typeof raw !== 'string' || raw.length === 0) return rootDir ?? null;
  if (isAbsolute(raw)) return resolve(raw);
  return rootDir === null || rootDir === undefined ? null : resolve(join(rootDir, raw));
}

/**
 * `read_file` 的整文件脱敏管线（design §3.4「read_file 的先脱敏后分页」）：
 * 从已核验句柄读入的整个文件先整体脱敏（隔离工作者，请求快照清单），任何一页都从
 * 整文件脱敏结果切出；结果按缓存键存于请求内状态，同请求分页续读复用，对象身份或
 * 内容代次变化（键组成部分变化）即自然失效重建。整文件超过单文件扫描界→稳定失败码
 * 与实际覆盖说明，不外送原文、不退回局部脱敏分页；整份脱敏失败→任何页不返回，
 * 只回占位说明。清单为空时整文件脱敏即原文本身（不派工作者），分页语义不变。
 * 计量（design §3.6 本地计量进共享账本）：整文件读取按读入字节计 `scannedBytes`
 * （缓存命中照常计量，不因缓存命中免计量）；到界拒读（账本无余量＝不开始新读取）；
 * 整份脱敏作业的 correlation 按请求键前缀化，经隔离派发前检查预扣、结算记录结清。
 * 缓存键与内容代次（design §3.4「对象绑定」）：代次＝整读原文的 SHA-256——键含哈希则
 * 读取前不可知，两执行面经 `deriveCacheKey(rawSha256)` 在读后组键（缓存命中的节省落在
 * 脱敏作业上：同代次免重复整体脱敏；整读本身每次执行，使同尺寸改写必然被哈希变化捕获，
 * 不依赖时间戳预检——时间戳可被复原，不承担正确性）。`deriveCacheKey` 缺席时维持读前
 * 静态键路径（`cacheKey` 直接查表）。
 * @param {object} params - 参数。
 * @param {string} params.cacheKey - 缓存键（`deriveCacheKey` 缺席时的读前静态键）。
 * @param {(rawSha256: string) => string} [params.deriveCacheKey] - 读后组键（对象身份＋内容
 *   哈希＋执行面标记）；提供时不再做读前查表——键须读入原文后才可算。
 * @param {number} params.sizeBytes - 句柄给出的整文件字节数（先判界再读取）。
 * @param {() => Promise<Buffer>} params.readWhole - 从已核验句柄读尽整文件。
 * @param {{redactPatterns: string[], toolTimeoutMs: number, budget?: object, correlationKey?: string}} params.ctx - 生效上下文。
 * @param {{redactionCache: Map}} params.state - 请求内状态。
 * @param {AbortSignal} [params.signal] - 取消信号。
 * @returns {Promise<{kind: 'ok', buffer: Buffer, cache: 'hit' | 'miss', rawHash?: string, rawSha1?: string}
 *   | {kind: 'limit', size: number} | {kind: 'budget', asked: number, remaining: number,
 *   limit: number | undefined} | {kind: 'budget-exceeded', asked: number, actual: number,
 *   limit: number | undefined, used: number | undefined} | {kind: 'redaction-failed', code: string}>} 管线结果。
 *   `rawSha1`＝整读原文的 SHA-1（与宿主 change digest 同算法、同「整读原文」读法——不脱敏、
 *   不分段；随 `rawHash` 同批计算，仅多一次摘要），供 localRef 记录表的内容对应比对
 *   （§3.4 封存片段锚定）。
 */
async function redactedWholeOf({ cacheKey, deriveCacheKey, sizeBytes, readWhole, ctx, state, signal }) {
  if (deriveCacheKey === undefined) {
    const cached = state.redactionCache.get(cacheKey);
    if (cached !== undefined) {
      meterBudget(ctx, 'scannedBytes', sizeBytes);
      return { kind: 'ok', buffer: cached, cache: 'hit' };
    }
  }
  if (sizeBytes > READ_WHOLE_MAX_BYTES) return { kind: 'limit', size: sizeBytes };
  // 扫描字节预扣（design §3.4/§3.6 预扣语义）：新整读开始前按句柄给出的整文件字节预扣
  // scannedBytes——余量不足即拒（带请求量／剩余量／上限），不开始读取；读毕按实际字节
  // 结清，读取间隙文件增长导致实际越界同样按稳定失败回喂、不回裁成成功页。读前静态键
  // 路径（`deriveCacheKey` 缺席）的缓存命中免预扣、照常计量返回（上方分支）；读后组键
  // 路径（生产两执行面）缓存命中同样整读核哈希并预扣——缓存节省的是脱敏作业，不是整读
  // 与预扣。
  const grant = reserveBudget(ctx, 'scannedBytes', sizeBytes);
  if (grant.ok !== true) {
    return { kind: 'budget', asked: grant.asked, remaining: grant.remaining, limit: grant.limit };
  }
  const raw = await readWhole();
  const settled = settleBudget(ctx, 'scannedBytes', raw.length);
  if (settled.ok !== true) {
    return { kind: 'budget-exceeded', asked: sizeBytes, actual: raw.length, limit: settled.limit, used: settled.used };
  }
  // 读毕固定上限复检：读取间隙文件增长越过 1MiB（初检 sizeBytes 未拦）时按同一整读上限
  // 稳定失败回喂——先结清（实际用量已入账）再复检，不回裁成成功页、不放宽上限。
  if (raw.length > READ_WHOLE_MAX_BYTES) {
    return { kind: 'limit', size: raw.length };
  }
  let rawHash;
  let rawSha1;
  let effectiveKey = cacheKey;
  if (deriveCacheKey !== undefined) {
    rawHash = createHash('sha256').update(raw).digest('hex');
    rawSha1 = createHash('sha1').update(raw).digest('hex');
    effectiveKey = deriveCacheKey(rawHash);
  }
  const cached = state.redactionCache.get(effectiveKey);
  if (cached !== undefined) {
    return { kind: 'ok', buffer: cached, cache: 'hit', ...(rawHash !== undefined ? { rawHash, rawSha1 } : {}) };
  }
  let redacted = raw;
  if (Array.isArray(ctx.redactPatterns) && ctx.redactPatterns.length > 0) {
    const finished = await redactTextIsolated(raw.toString('utf8'), ctx.redactPatterns, {
      budgetMs: ctx.toolTimeoutMs,
      signal,
      meta: { correlation: correlationOf(ctx, 'read-file-whole') },
    });
    if (finished.ok !== true) return { kind: 'redaction-failed', code: finished.code ?? 'unknown' };
    redacted = Buffer.from(finished.text, 'utf8');
  }
  if (state.redactionCache.size >= REDACTION_CACHE_MAX) {
    state.redactionCache.delete(state.redactionCache.keys().next().value);
  }
  state.redactionCache.set(effectiveKey, redacted);
  return { kind: 'ok', buffer: redacted, cache: 'miss', ...(rawHash !== undefined ? { rawHash, rawSha1 } : {}) };
}

/**
 * 按整文件脱敏结果切页：字节切片（与既有 offset/limit 协议一致）＋截断标记（标记针对
 * 脱敏结果的剩余量——分页的切分对象是整文件脱敏结果，不是原始文件）。
 * @param {Buffer} whole - 整文件脱敏结果。
 * @param {number} offset - 起始字节偏移。
 * @param {number} limit - 页字节上限。
 * @param {boolean} hitCap - 是否触到 64 KiB 上限（分页读取是调用方的显式意图，不视为超限）。
 * @returns {{text: string, suffix: string}} 页文本与截断后缀。
 */
function pageFromWhole(whole, offset, limit, hitCap) {
  const text = whole.subarray(offset, offset + limit).toString('utf8');
  const suffix = offset + limit < whole.length && hitCap
    ? `\n<truncated omitted_approx_tokens="${Math.ceil(Math.max(0, whole.length - offset - limit) / 4)}" />`
    : '';
  return { text, suffix };
}

/**
 * 嵌套脱敏派发的剩余预算（单工具调用截止收缩，docs/issues.md 超时重派项）：工具体内
 * 派发的隔离子作业（正文／路径脱敏、批量与逐条目重发）不再各得完整单工具时限——每次
 * 派发按 `min(单工具时限, 剩余截止)` 收缩，到点后预算为 0（隔离层 0 预算立即结算、不建
 * 工作者＝「到点后不再新增派发」的隔离层承接；与外层 withTimeout 的「超时只返回不终止
 * 任务」分工——体内任务由本守卫停派，已在飞作业由会话自身到期终止）。
 * `ctx.deadlineAt` 缺席（无 run() 包装的直调／测试形态）按原单工具时限语义回退，不抛错。
 * @param {object} ctx - 生效上下文（toolTimeoutMs＋可选 deadlineAt）。
 * @returns {number} 本次派发的预算毫秒（0＝到点，不派发）。
 */
function nestedRedactBudgetMs(ctx) {
  const base = Number.isFinite(ctx?.toolTimeoutMs) && ctx.toolTimeoutMs > 0 ? ctx.toolTimeoutMs : 0;
  if (base <= 0) return 0;
  if (Number.isFinite(ctx?.deadlineAt) !== true) return base;
  return Math.max(0, Math.min(base, Math.round(ctx.deadlineAt - Date.now())));
}

/**
 * 跳过分族的审计行文本（docs/issues.md 部分查询记录项）：正计数族按 `族:数` 逗号拼接
 * （如 `large:1,unverified:2`），无正计数族时 undefined。与 redactionSkipped 总数互补
 * （分族含 redaction，总数键保留既有消费方）；分族闭集 {large, unverified, redaction,
 * long} 由两执行面同构产生，契约性截断（sessionCapped／maxMatches 满额）不属分族。
 * @param {object} [skips] - 结果携带的分族计数对象。
 * @returns {string | undefined} 审计行片段（不含 `skips=` 前缀）。
 */
function skipFamiliesTextOf(skips) {
  if (skips === null || typeof skips !== 'object' || Array.isArray(skips)) return undefined;
  const parts = Object.entries(skips)
    .filter(([, count]) => typeof count === 'number' && count > 0)
    .map(([family, count]) => `${family}:${count}`);
  return parts.length > 0 ? parts.join(',') : undefined;
}

/**
 * grep 送匹配前的**整文件脱敏**（design §3.4「脱敏完成后交隔离匹配器」）：读入的候选正文
 * 在丢弃文件上下文前先整体脱敏（请求快照清单，隔离工作者），隔离匹配器与命中行都只见
 * 脱敏正文——多行敏感块（如 PEM）因整文件上下文在场被整体遮蔽，不存在「命中行脱离
 * 上下文后末端重复同一正则遮不住」的窗口；命中行号与 read_file 的整文件脱敏分页因此
 * 同基准（两者都从脱敏产物取行/切片，不再引用原文行号）。脱敏结果按原文 SHA-256 缓存于
 * 请求内状态（同内容代次免重复整体脱敏；缓存只省脱敏作业，读取与计量照常）。清单为空
 * 时原文即脱敏文（不派工作者）。整份脱敏失败→该文件不参与匹配、不外送原文：调用方按
 * 单文件／目录两种口径分别处理（整次失败回喂／跳过计数并入尾部说明）。
 * @param {string} content - 已读入的候选原文（UTF-8 文本）。
 * @param {object} ctx - 生效上下文（redactPatterns/toolTimeoutMs/correlationKey）。
 * @param {{redactionCache: Map}} state - 请求内状态。
 * @param {AbortSignal} [signal] - 取消信号。
 * @returns {Promise<{ok: true, text: string} | {ok: false, code: string}>} 脱敏（或直通）
 *   正文；失败时返回稳定码（不返回原文）。
 */
async function redactGrepContent(content, ctx, state, signal) {
  if (!Array.isArray(ctx.redactPatterns) || ctx.redactPatterns.length === 0) {
    return { ok: true, text: content };
  }
  const cacheKey = `grep|${createHash('sha256').update(content, 'utf8').digest('hex')}`;
  const cached = state.redactionCache.get(cacheKey);
  if (cached !== undefined) return { ok: true, text: cached.toString('utf8') };
  const finished = await redactTextIsolated(content, ctx.redactPatterns, {
    budgetMs: nestedRedactBudgetMs(ctx),
    signal,
    meta: { correlation: correlationOf(ctx, 'grep-whole') },
  });
  if (finished.ok !== true) return { ok: false, code: finished.code ?? 'unknown' };
  if (state.redactionCache.size >= REDACTION_CACHE_MAX) {
    state.redactionCache.delete(state.redactionCache.keys().next().value);
  }
  state.redactionCache.set(cacheKey, Buffer.from(finished.text, 'utf8'));
  return { ok: true, text: finished.text };
}

/**
 * grep 命中行**路径前缀**的脱敏（design §3.4「grep」行路径出口）：命中行以
 * 「绝对路径:行号: 脱敏正文」组装后返回体按 `preRedacted` 末端豁免重复处理——末端不再
 * 脱敏的前提下，文件名／目录名中命中生效清单（默认密钥或自定义规则）的秘密必须在组装前
 * 由本入口遮蔽，否则随命中前缀原样进入模型结果。与正文同清单、同隔离通道；清单为空时
 * 原样返回（不派作业）。脱敏失败 fail-closed：不外送原路径，由调用方分别按单文件（整次
 * 失败回喂稳定码）／目录（跳过计数并入尾部说明）处置。
 * @param {string} abs - 候选的已解析绝对路径（命中前缀的原文）。
 * @param {object} ctx - 生效上下文（redactPatterns/toolTimeoutMs/correlationKey）。
 * @param {AbortSignal} [signal] - 取消信号。
 * @returns {Promise<{ok: true, text: string} | {ok: false, code: string}>} 脱敏（或直通）
 *   路径；失败时返回稳定码（不返回原路径）。
 */
async function redactGrepPath(abs, ctx, signal) {
  if (!Array.isArray(ctx.redactPatterns) || ctx.redactPatterns.length === 0) {
    return { ok: true, text: abs };
  }
  const finished = await redactTextIsolated(abs, ctx.redactPatterns, {
    budgetMs: nestedRedactBudgetMs(ctx),
    signal,
    meta: { correlation: correlationOf(ctx, 'grep-path') },
  });
  if (finished.ok !== true) return { ok: false, code: finished.code ?? 'unknown' };
  return { ok: true, text: finished.text };
}

/**
 * 目录 grep 的 kept 候选路径**前置批量**脱敏（design §3.4「grep」行路径出口，大目录
 * 可用性）：逐候选派发使隔离作业数翻倍（正文＋路径各一次、最坏 2×候选数冷启），大目录
 * 超时风险较基线翻倍——本入口在逐候选循环之前把全部 kept 路径合并为**一次批量作业**
 * （redactAll 按字节自动切块，同清单同隔离通道同 kv 歧义判据），作业数回到基线量级。
 * 单条目失败（容量／超时／歧义）仍按条目失败回喂，由调用方按跳过计数处置；清单为空
 * 直通（不派作业）。与单候选 redactGrepPath 同语义、不同粒度。
 * @param {Array<{id: number, abs: string}>} entries - kept 候选（id＝候选下标）。
 * @param {object} ctx - 生效上下文（redactPatterns/toolTimeoutMs/correlationKey＋deadlineAt）。
 * @param {AbortSignal} [signal] - 取消信号。
 * @param {{isOpen: () => boolean}} [exchange] - 会话交换面（供给回调收到的 exchange）；
 *   在场时批次与逐条目重发前核父会话存活（docs/issues.md 超时重派项：超时或取消后不再
 *   新增工作），终态后的条目按 `session-closed` 稳定码结算、不再派发——该计数不并入
 *   存活结果的脱敏跳过族（会话终态时整次调用按超时／取消错误结算，条目状态不进协议面）。
 * @returns {Promise<Map<number, {ok: true, text: string} | {ok: false, code: string}>>}
 *   按候选下标索引的脱敏（或直通）结果；失败条目返回稳定码（不返回原路径）。
 */
async function redactGrepPaths(entries, ctx, signal, exchange) {
  const map = new Map();
  if (entries.length === 0) return map;
  if (!Array.isArray(ctx.redactPatterns) || ctx.redactPatterns.length === 0) {
    for (const entry of entries) map.set(entry.id, { ok: true, text: entry.abs });
    return map;
  }
  // 会话终态守卫：父会话（grep 会话执行位）已终态即全部条目按 session-closed 结算，
  // 不再新增批量派发（资源归还：终态会话的迟到供给不得再占用隔离池）。
  if (typeof exchange?.isOpen === 'function' && exchange.isOpen() !== true) {
    for (const entry of entries) map.set(entry.id, { ok: false, code: 'session-closed' });
    return map;
  }
  const opts = { budgetMs: nestedRedactBudgetMs(ctx), signal, meta: { correlation: correlationOf(ctx, 'grep-path') } };
  const { items } = await redactAllIsolated(
    { items: entries.map((entry) => ({ id: entry.id, text: entry.abs })), patterns: ctx.redactPatterns },
    opts,
  );
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  for (const item of items) {
    if (item.ok === true) {
      map.set(item.id, { ok: true, text: item.text });
      continue;
    }
    // 条目级失败语义恢复：批量作业按**块**结算——块级失败（容量／超时／通道）会把整块
    // 条目都标失败，而目录 grep 的逐候选跳过语义要求条目级判定。对失败条目逐条目重发
    // 一次单条目作业：普通条目恢复成功，真正病态（单条目亦越界/歧义）的条目维持失败——
    // 作业数上界回到逐候选派发形态（全部失败时 N＋1 个作业），正常路径仍是单批量作业。
    // 重发前守卫（docs/issues.md 超时重派项）：会话已终态即停止新增派发，该条目按
    // session-closed 稳定码结算（不并入存活结果的脱敏跳过族）；预算按剩余截止即时收缩
    //（不逐条重获完整单工具时限，到点后为 0＝隔离层不建工作者）。
    if (typeof exchange?.isOpen === 'function' && exchange.isOpen() !== true) {
      map.set(item.id, { ok: false, code: 'session-closed' });
      continue;
    }
    const single = await redactTextIsolated(byId.get(item.id)?.abs ?? '', ctx.redactPatterns, {
      budgetMs: nestedRedactBudgetMs(ctx),
      signal,
      meta: { correlation: correlationOf(ctx, 'grep-path') },
    });
    map.set(item.id, single.ok === true ? { ok: true, text: single.text } : { ok: false, code: single.code ?? 'unknown' });
  }
  return map;
}

/** 请求内 local ref 记录表条目上限（FIFO 淘汰防无界驻留；条目为小对象，读取面另受工具轮次约束）。
 *  已被依据登记引用的 token 从淘汰中钉住（design §3.4「指定授权的固定版本绑定」：已成立
 *  指定不自我失效）——淘汰只作用于未被引用的条目；极端形态（在表条目全部被钉住）跳过本轮
 *  淘汰，登记次数受工具轮次约束，不构成无界增长入口。 */
const LOCAL_REF_MAX = 64;

/**
 * read_file 成功页随附的 local ref 标记行（design §3.2.1「designated」段＋§3.4）：
 * 协议不变块（与 `<truncated ... />` 同口径，两语一致、不本地化），以独立行附在成功页
 * 正文之后。token 请求内唯一且不可猜测（128 位随机），正文自称的 token 不在记录表、校验
 * 自然不成立；失败／超界／拒止形态不签发也不附行。
 * @param {string} bodyText - 成功页正文（含截断标记，原样保留）。
 * @param {string} token - 记录表 token。
 * @returns {string} 拼接结果：标记独立成行——正文以换行结尾或为空时直接拼接，否则补一个
 *   换行分隔（不因正文自身尾换行产生空行）。
 */
function withLocalRef(bodyText, token) {
  const separator = bodyText.length === 0 || bodyText.endsWith('\n') ? '' : '\n';
  return `${bodyText}${separator}[localRef: ${token}]`;
}

/**
 * 签发请求内 local ref（design §3.2.1）：绑定要素与整文件脱敏缓存键同源——
 * 获准根（rootPath）、文件对象身份（identityKey）、内容代次（generation＝缓存键的代次
 * 组成部分）与整文件脱敏结果哈希（SHA-256）。同一对象身份的同代次读取复用同一 token；
 * 读到新代次（缓存键变化＝整读哈希变化）时旧条目作废（superseded：哈希不再与最新读取
 * 一致，designated 校验按失效拒绝）并签新 token；同名替换使身份变化（新文件 id）——
 * 新身份签新 token，旧 token 不靠 superseded 标记、由引用时再核的身份比对直接失效
 * （design §3.4）。记录表挂请求内状态（WeakMap 键＝toolContext，与整文件脱敏缓存同一
 * 生命周期），请求结束随上下文对象一起不可达。
 * @param {{localRefs: {byToken: Map<string, object>, latestOfIdentity: Map<string, string>,
 *   pinnedTokens: Set<string>}}} state
 *   - 请求内状态。
 * @param {object} params - 绑定要素。
 * @param {'fs' | 'nt'} params.face - 执行面标记（fs＝直测回退面；nt＝受限读绑定面）。
 * @param {string} params.identityKey - 文件对象身份（绑定面＝文件 id 键；fs 面 dev:ino）。
 * @param {string} params.generation - 内容代次（整读原文的 SHA-256，两面同语义）。
 * @param {string} params.rootPath - 获准根（绑定面＝mapPath 的授权根；fs 直测面＝已核实
 *   执行目录，无基准时为保守标记——直测面不构成生产取证路径）。
 * @param {string} params.cacheKey - 整文件脱敏缓存键（对象身份＋代次＋执行面标记）。
 * @param {string} params.path - 本次读取的已解析绝对路径（记录表内部要素，供获准根复核）。
 * @param {Buffer} params.whole - 整文件脱敏结果（哈希源）。
 * @param {string} [params.contentSha1] - 整读原文的 SHA-1（固定读法：整读原文、不脱敏不分段，
 *   与宿主 change digest 同算法；design §3.4 封存片段锚定的内容对应比对基准）。缺席＝该面
 *   未按读后组键路径整读（防御形态），条目不带此字段，内容对应按缺证拒绝。
 * @returns {string} 记录表 token（`lref:<32 位十六进制>`）。
 */
function issueLocalRef(state, { face, identityKey, generation, rootPath, cacheKey, path, whole, contentSha1 }) {
  const ledger = state.localRefs;
  const currentToken = ledger.latestOfIdentity.get(identityKey);
  if (currentToken !== undefined) {
    const current = ledger.byToken.get(currentToken);
    if (current !== undefined) {
      if (current.superseded !== true && current.cacheKey === cacheKey) return currentToken;
      current.superseded = true; // 新代次：旧条目哈希不再与最新读取一致，校验按失效拒绝。
    }
  }
  const token = `lref:${randomBytes(16).toString('hex')}`;
  ledger.byToken.set(token, {
    face,
    identityKey,
    generation,
    rootPath,
    cacheKey,
    path,
    hash: createHash('sha256').update(whole).digest('hex'),
    ...(typeof contentSha1 === 'string' && contentSha1.length > 0 ? { contentSha1 } : {}),
    issuedAt: Date.now(),
    superseded: false,
  });
  ledger.latestOfIdentity.set(identityKey, token);
  if (ledger.byToken.size > LOCAL_REF_MAX) {
    // 淘汰豁免（design §3.4）：被依据登记引用（pinLocalRef 钉住）的条目不淘汰——已成立
    // 指定不自我失效；FIFO 游标跳过钉住条目取最早的未钉住条目，全部钉住时跳过本轮淘汰。
    let oldest;
    for (const candidate of ledger.byToken.keys()) {
      if (ledger.pinnedTokens.has(candidate) !== true) {
        oldest = candidate;
        break;
      }
    }
    if (oldest !== undefined) {
      const oldestEntry = ledger.byToken.get(oldest);
      ledger.byToken.delete(oldest);
      if (oldestEntry !== undefined && ledger.latestOfIdentity.get(oldestEntry.identityKey) === oldest) {
        ledger.latestOfIdentity.delete(oldestEntry.identityKey);
      }
    }
  }
  return token;
}

/**
 * 钉住一个已被依据登记引用的 local ref token（design §3.4「已被依据登记引用的 token 从容量
 * 淘汰中钉住」）：登记点（record_authorization_basis 登记成功）由装配层经实例方法调用；钉住
 * 条目不参与 LOCAL_REF_MAX 的 FIFO 淘汰，结算点再核仍可命中。未签发／已淘汰的 token 钉不住
 * （返回 false，调用方不据此改变判定——按未签发拒绝由登记面的记录表查询承担）。
 * @param {object} state - 请求内状态（`requestStateOf` 产物）。
 * @param {unknown} token - localRef token。
 * @returns {boolean} 是否确实钉住了在表条目。
 */
function pinLocalRefInState(state, token) {
  if (typeof token !== 'string' || token.length === 0) return false;
  const ledger = state.localRefs;
  if (ledger.byToken.has(token) !== true) return false;
  ledger.pinnedTokens.add(token);
  return true;
}

/**
 * 有界目录遍历；不跟随符号链接，符号链接目录不进入。
 * 上下文携带共享账本时逐目录执行批协议（design §3.4/§3.6）：每目录枚举前预扣
 * `directories` 1 与枚举名字节估算、批毕按实际结清；预扣被拒即停止遍历
 * （budgetStopped 标记，调用方按 partial 回喂），结清越界记入 `settleExceeded`
 * （调用方按 exhausted 失败回喂、不回裁成成功页）。
 * @param {string} root - 起始目录。
 * @param {number} maxDirs - 目录数上限。
 * @param {(path: string, entry: import('node:fs').Dirent) => boolean} visit - 返回 `false` 停止遍历。
 * @param {{budget?: object} | undefined} [ctx] - 生效上下文（账本缺席不计量）。
 * @returns {Promise<{scanned: number, stopped: boolean, budgetStopped: boolean,
 *   settleExceeded?: {item: string, limit: number | undefined, used: number | undefined}}>} 遍历统计。
 */
async function walk(root, maxDirs, visit, ctx) {
  const queue = [root];
  let scanned = 0;
  while (queue.length > 0) {
    const current = queue.shift();
    if (scanned >= maxDirs) return { scanned, stopped: true, budgetStopped: false };
    // 目录枚举批协议（design §3.4/§3.6：按批预扣、批毕结清）：每个目录的枚举是一批——
    // 先预扣 directories 1，再按估算条数预扣枚举名字节；任一预扣被拒即停止遍历
    // （budgetStopped，已枚举结果按 partial 由调用方回喂）；枚举毕按实际结清，实际越界
    // 记入 settleExceeded（调用方按 exhausted 失败回喂，不回裁成成功页）。
    const dirGrant = reserveBudget(ctx, 'directories', 1);
    if (dirGrant.ok !== true) return { scanned, stopped: true, budgetStopped: true };
    const bytesGrant = reserveBudget(ctx, 'scannedBytes', FS_ENUM_RESERVE_ENTRIES * ENTRY_NAME_RESERVE_BYTES);
    if (bytesGrant.ok !== true) {
      settleBudget(ctx, 'directories', 0); // 该目录未枚举：归还目录预扣（清预扣、不落账）。
      return { scanned, stopped: true, budgetStopped: true };
    }
    scanned += 1;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      // 打不开（消失／权限）跳过该目录：不计目录数、不落名字节（与旧计量口径一致）。
      settleBudget(ctx, 'directories', 0);
      settleBudget(ctx, 'scannedBytes', 0);
      continue;
    }
    const settledBytes = settleBudget(ctx, 'scannedBytes', entryNameBytes(entries));
    settleBudget(ctx, 'directories', 1);
    if (settledBytes.ok !== true) {
      return {
        scanned,
        stopped: true,
        budgetStopped: true,
        settleExceeded: { item: 'scannedBytes', limit: settledBytes.limit, used: settledBytes.used },
      };
    }
    for (const entry of entries) {
      const child = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (visit(child, entry) === false) return { scanned, stopped: true, budgetStopped: false };
      if (entry.isDirectory()) queue.push(child);
    }
  }
  return { scanned, stopped: false, budgetStopped: false };
}

/**
 * 有界目录遍历（受限读绑定版，design §3.4）：目录经本地取证会话逐段相对打开、
 * 枚举凭同一句柄续读；reparse 目录不进入、reparse 条目交 visit 决定（与 fs 版
 * 「不跟随符号链接」同语义）。单目录枚举故障跳过该目录继续；取消（cancelled）上抛，
 * 不把半程结果当完整枚举。上下文携带共享账本时逐目录执行批协议（design §3.4/§3.6，
 * 与 fs 版 walk 同口径）：目录预扣 `directories` 1、每页 listMore 前预扣枚举名字节并
 * 页毕按实际结清；预扣被拒停止遍历（budgetStopped），结清越界记入 `settleExceeded`
 * （调用方按 exhausted 失败回喂）。
 * 目标级终句柄观测比对（design §3.4「路径」段）：openDir 成功后比对本次句柄的
 * finalDevicePath——观测值命中敏感根 NT 围栏、或观测失败（无法证明该目录不在敏感根
 * 内）时跳过该目录不枚举（与打不开同位处置），计入 skippedFenced（审计行可观测）；
 * 围栏缺席（fence null，围栏面不可得）时不比对，与单文件目标同口径不抢答。
 * @param {object} session - 本地取证读取会话（ctx.localEvidence）。
 * @param {string} base - 起始目录（已确认在授权根内）。
 * @param {number} maxDirs - 目录数上限。
 * @param {(path: string, entry: {name: string, isDirectory: boolean, isReparsePoint: boolean, sizeBytes: number}) => boolean} visit
 *   - 返回 `false` 停止遍历。
 * @param {{budget?: object} | undefined} [ctx] - 生效上下文（账本缺席不计量）。
 * @param {{ntFences: Set<string>} | null | undefined} [fence] - 根围栏形态（缺席不比对）。
 * @returns {Promise<{scanned: number, stopped: boolean, budgetStopped: boolean,
 *   skippedFenced: number,
 *   settleExceeded?: {item: string, limit: number | undefined, used: number | undefined}}>} 遍历统计。
 */
async function walkBound(session, base, maxDirs, visit, ctx, fence) {
  const queue = [base];
  let scanned = 0;
  let skippedFenced = 0;
  while (queue.length > 0) {
    const current = queue.shift();
    if (scanned >= maxDirs) return { scanned, stopped: true, budgetStopped: false, skippedFenced };
    // 目录枚举批协议（design §3.4/§3.6，与 fs 版 walk 同口径）：先预扣 directories 1；
    // 每页 listMore 前按页条数上界预扣枚举名字节、页毕按实际结清——预扣被拒即停止遍历
    // （budgetStopped），结清越界记入 settleExceeded（调用方按 exhausted 失败回喂）。
    // 目录数按目录恰计一次：离开该目录时统一结清（finally，含提前停止与取消路径）。
    const dirGrant = reserveBudget(ctx, 'directories', 1);
    if (dirGrant.ok !== true) return { scanned, stopped: true, budgetStopped: true, skippedFenced };
    const dir = await session.openDir(current).catch(() => null);
    if (dir === null) {
      settleBudget(ctx, 'directories', 0); // 打不开（消失／reparse／权限）不计目录数（与旧口径一致）。
      continue; // 跳过，不中断其余目录。
    }
    // 目标级终句柄观测比对（design §3.4「路径」段）：命中围栏或观测失败 → 跳过该目录
    // 不枚举（与打不开同位处置），计数可观测；已开的句柄照常关闭。终柄路径命中通用
    // 敏感名清单（终柄敏感名：经 junction 落到敏感名的目录同样跳过）不计入围栏计数。
    // 观测失败保守拒止无条件执行（同 read/list 口径：围栏计算故障不放行，design §3.4）。
    if (!finalObservationPresent(dir.identity)
      || (fence !== null && fence !== undefined && devicePathRejected(dir.identity.finalDevicePath, fence.ntFences))) {
      skippedFenced += 1;
      settleBudget(ctx, 'directories', 0);
      await session.close(dir.id).catch(() => {});
      continue;
    }
    if (sensitiveNameRejected(dir.identity?.finalDevicePath)) {
      settleBudget(ctx, 'directories', 0);
      await session.close(dir.id).catch(() => {});
      continue;
    }
    scanned += 1;
    let dirEnumerated = false; // 至少成功枚举一页才计目录数（整目录枚举失败与旧口径一致不计）。
    try {
      let exhausted = false;
      while (!exhausted) {
        const bytesGrant = reserveBudget(ctx, 'scannedBytes', ENUM_PAGE_RESERVE_ENTRIES * ENTRY_NAME_RESERVE_BYTES);
        if (bytesGrant.ok !== true) {
          settleBudget(ctx, 'scannedBytes', 0); // 该页未开始：归还字节预扣。
          return { scanned, stopped: true, budgetStopped: true, skippedFenced };
        }
        let page;
        try {
          page = await session.listMore(dir.id, LIST_MAX_ENTRIES);
        } catch (error) {
          settleBudget(ctx, 'scannedBytes', 0);
          if (error instanceof RestrictedReadError && error.code === 'cancelled') throw error;
          break; // 单目录枚举故障：按目录跳过（与 fs 版 readdir 失败同口径）。
        }
        dirEnumerated = true;
        const settledBytes = settleBudget(ctx, 'scannedBytes', entryNameBytes(page.entries));
        if (settledBytes.ok !== true) {
          return {
            scanned,
            stopped: true,
            budgetStopped: true,
            skippedFenced,
            settleExceeded: { item: 'scannedBytes', limit: settledBytes.limit, used: settledBytes.used },
          };
        }
        for (const entry of page.entries) {
          const child = join(current, entry.name);
          if (visit(child, entry) === false) return { scanned, stopped: true, budgetStopped: false, skippedFenced };
          if (entry.isDirectory && entry.isReparsePoint !== true) queue.push(child);
        }
        exhausted = page.done === true;
      }
    } finally {
      settleBudget(ctx, 'directories', dirEnumerated ? 1 : 0);
      await session.close(dir.id).catch(() => {});
    }
  }
  return { scanned, stopped: false, budgetStopped: false, skippedFenced };
}

/**
 * 从绑定句柄读尽文件（每次 64 KiB、循环至 eof；大小上限由调用方在读取前按 sizeBytes
 * 核过，循环仅作分页装配）。与绑定层读取语义一致：不重解析路径、不改写内容。
 * @param {object} session - 本地取证读取会话。
 * @param {string} id - 绑定对象 id（openFile 返回）。
 * @returns {Promise<Buffer>} 全部内容。
 */
async function readAllBound(session, id) {
  const chunks = [];
  let offset = 0;
  for (;;) {
    const page = await session.read(id, offset, READ_MAX_BYTES);
    chunks.push(page.bytes);
    if (page.eof === true || page.bytes.length === 0) break;
    offset = page.nextOffset;
  }
  return Buffer.concat(chunks);
}

/**
 * 绑定路径（受限读会话）失败的稳定文案映射：会话级三码（workspace-unavailable／
 * path-binding-unavailable／root-changed）与跨根 path-escape 有专文案；cancelled 用
 * 取消文案；其余闭集码（file-not-found／reparse-refused／invalid-segment／
 * not-a-directory／handle-exhausted／channel-failed）按 inaccessible 形态回喂——错误
 * 文本只含稳定码与模型自带的路径回显，不携带 NTSTATUS／原生文本／设备路径。
 * @param {(key: string, params?: object) => string} t - 语言取词器。
 * @param {unknown} error - 捕获值。
 * @param {string} raw - 模型给出的原始路径（回显用）。
 * @returns {{text: string, isError: boolean, denied: boolean, bindingCode?: string}} 结果。
 */
function bindingFailureOf(t, error, raw) {
  if (error instanceof RestrictedReadError) {
    if (error.code === 'workspace-unavailable') {
      return { text: t('tool.workspaceUnavailable'), isError: true, denied: false, bindingCode: error.code };
    }
    if (error.code === 'path-binding-unavailable') {
      return { text: t('tool.pathBindingUnavailable'), isError: true, denied: false, bindingCode: error.code };
    }
    if (error.code === 'root-changed') {
      return { text: t('tool.rootChanged'), isError: true, denied: false, bindingCode: error.code };
    }
    if (error.code === 'path-escape') {
      return { text: t('tool.pathEscape', { path: raw }), isError: true, denied: false, bindingCode: error.code };
    }
    if (error.code === 'cancelled') {
      return { text: t('tool.cancelled'), isError: true, denied: false };
    }
    return {
      text: t('tool.inaccessible', { path: raw, error: `restricted-read: ${error.code}` }),
      isError: true,
      denied: false,
      bindingCode: error.code,
    };
  }
  return { text: t('tool.inaccessible', { path: raw, error: errorText(error) }), isError: true, denied: false };
}

/**
 * grep 结果尾部说明（fs／绑定两执行面共用，防两处拼接漂移）：命中满额、跳过计数与
 * 截断来源按 design §4.2／§3.4 的既有口径排列。
 * @param {(key: string, params?: object) => string} t - 语言取词器。
 * @param {object} stats - 计数（hits/maxMatches/skippedLarge/skippedUnverified/skippedLong/
 *   skippedRedaction/sessionCapped/rawCapped/walkBudgetHit/readBudgetStop）。
 * @returns {string} 后缀（含前导换行；无说明项为空串）。
 */
function grepSuffixOf(t, stats) {
  const parts = [];
  if (stats.hits.length >= stats.maxMatches) parts.push(t('tool.firstNMatches', { n: stats.maxMatches }));
  if (stats.skippedLarge > 0) parts.push(t('tool.grepSkippedLarge', { n: stats.skippedLarge }));
  if (stats.skippedUnverified > 0) parts.push(t('tool.grepSkippedUnverified', { n: stats.skippedUnverified }));
  if (stats.skippedRedaction > 0) {
    parts.push(t('tool.grepSkippedRedaction', { n: stats.skippedRedaction }));
  }
  if (stats.skippedLong > 0) {
    parts.push(t('tool.grepSkippedLong', { n: stats.skippedLong, max: GREP_MAX_LINE_CHARS }));
  }
  // 截断说明按实际触发的上限取值：过滤后候选上限（200）或原始收集上限（2000）。
  const cappedAt = stats.sessionCapped
    ? GREP_MAX_CANDIDATES
    : stats.rawCapped
      ? GREP_MAX_RAW_CANDIDATES
      : 0;
  if (cappedAt > 0) parts.push(t('tool.grepTruncated', { n: cappedAt }));
  // 目录数预算说明追加在末位：它与候选上限是两个独立的不完整来源，可以同场并列。
  if (stats.walkBudgetHit) parts.push(t('tool.walkLimit'));
  // 扫描字节预算停止读取（部分结果）：候选已收集、逐候选读取被预扣拒绝——与遍历停止
  // 并列的独立不完整来源（design §3.4/§3.6）。
  if (stats.readBudgetStop) parts.push(t('tool.scanBudgetStop'));
  return parts.length > 0 ? `\n${parts.join('\n')}` : '';
}

/** 四个只读工具的 JSON Schema 描述（en 档，与审查请求 `GenerateOptions.tools` 现状逐字相同）；双语正文由 agent-texts 唯一持有。 */
export const TOOL_SCHEMAS = agentT('en', 'tool.schemas');

/**
 * 本地取证读取会话形态判定（最小结构面：ensure／assertReady＋打开／读／枚举／关闭）。
 * 缺失／非对象＝走 node:fs 直测回退面；生产装配恒传完整会话（lib/local-evidence.js）。
 * @param {unknown} value - 候选对象。
 * @returns {boolean} 是否会话形态。
 */
function isEvidenceSession(value) {
  return value !== null && typeof value === 'object'
    && typeof value.ensure === 'function'
    && typeof value.assertReady === 'function'
    && typeof value.openFile === 'function'
    && typeof value.openDir === 'function'
    && typeof value.read === 'function'
    && typeof value.listMore === 'function'
    && typeof value.close === 'function';
}

/**
 * 共享账本形态判定（最小结构面：meter／atLimit／reserve／settle 四函数在场即认；测试注入
 * 真实 createBudget 同面）。缺席＝无操作：直测回退面不计量、不预扣、不到界，工具行为不变
 * （design §3.6 账本缺席不阻断）。预扣／结清面随 §3.4/§3.6 批协议一并要求——只有 meter
 * 的假账本不再被当作可预扣账本。
 * @param {unknown} value - 候选对象。
 * @returns {boolean} 是否账本形态。
 */
function isBudgetFace(value) {
  return value !== null && typeof value === 'object'
    && typeof value.meter === 'function'
    && typeof value.atLimit === 'function'
    && typeof value.reserve === 'function'
    && typeof value.settle === 'function';
}

/**
 * 账本计量（design §3.6 meter 语义，防抛）：已发生用量直接落账——重复读、分页、错误返回
 * 照常累计，不因缓存命中免计量；通道故障不改变工具结果。读前静态键路径（`deriveCacheKey`
 * 缺席）的缓存命中免预扣、照常经本入口计量返回；读后组键路径（生产两执行面）缓存命中
 * 同样整读、预扣后经本入口计量。
 * @param {{budget?: object} | undefined} ctx - 生效上下文。
 * @param {string} item - 账本项名（directories／fileCandidates／scannedBytes）。
 * @param {number} n - 实际用量。
 * @returns {void}
 */
function meterBudget(ctx, item, n) {
  if (ctx?.budget === undefined) return;
  try {
    ctx.budget.meter(item, n);
  } catch { /* 计量通道故障不改变工具结果 */ }
}

/**
 * 账本预扣（design §3.4/§3.6 预扣语义，防抛）：新读取／遍历开始前按可知规模占额——投影
 * 到界即拒（不开始该批）；拒绝结果携带请求量／剩余量／上限，供稳定失败码的三元组说明。
 * 账本缺席或通道故障恒为放行（与 meter 的故障口径一致：观测通道故障不改变工具结果）。
 * @param {{budget?: object} | undefined} ctx - 生效上下文。
 * @param {string} item - 账本项名。
 * @param {number} n - 预估用量（正数）。
 * @returns {{ok: true} | {ok: false, aborted?: boolean, asked: number, remaining: number,
 *   limit: number | undefined}} 预扣结果；`remaining` 按 `limit − basis` 折算（basis 缺席
 *   的中止／已越界形态按 0）。
 */
function reserveBudget(ctx, item, n) {
  if (ctx?.budget === undefined) return { ok: true };
  try {
    const verdict = ctx.budget.reserve(item, n);
    if (verdict.ok === true) return { ok: true };
    const limit = typeof verdict.limit === 'number' ? verdict.limit : undefined;
    const remaining = typeof verdict.basis === 'number' && typeof limit === 'number'
      ? Math.max(0, limit - verdict.basis)
      : 0;
    return {
      ok: false,
      ...(verdict.aborted === true ? { aborted: true } : {}),
      asked: typeof verdict.asked === 'number' ? verdict.asked : Math.max(0, Math.floor(n)),
      remaining,
      limit,
    };
  } catch {
    return { ok: true };
  }
}

/**
 * 账本结清（design §3.4/§3.6 批毕结清，防抛）：清空该项未结预扣并按实际用量落账——
 * 实际越界（如读取间隙文件增长）如实返回失败，调用方按稳定失败码回喂、不回裁成成功页；
 * 实际为 0＝该批未开始的归还（清预扣、不落账）。账本缺席恒成功。
 * @param {{budget?: object} | undefined} ctx - 生效上下文。
 * @param {string} item - 账本项名。
 * @param {number} actual - 实际用量。
 * @returns {{ok: true} | {ok: false, limit: number | undefined, used: number | undefined}} 结清结果。
 */
function settleBudget(ctx, item, actual) {
  if (ctx?.budget === undefined) return { ok: true };
  try {
    const verdict = ctx.budget.settle(item, actual);
    if (verdict.ok === true) return { ok: true };
    return {
      ok: false,
      limit: typeof verdict.limit === 'number' ? verdict.limit : undefined,
      used: typeof verdict.used === 'number' ? verdict.used : undefined,
    };
  } catch {
    return { ok: true };
  }
}

/** 单条目录名／候选路径的扫描字节预扣估算上界：NTFS 文件名 ≤255 个 UTF-16 字符，UTF-8
 *  编码 ≤1020 字节，取 1024——枚举返回量读前不可知，按条数上界×每条上界预扣，批毕按
 *  实际结清（design §3.4「按可知规模预扣」；实际只可能小于估算，结清不越界）。 */
const ENTRY_NAME_RESERVE_BYTES = 1024;

/** list_dir 与绑定面单页枚举的预扣条数上界：展示 200 条＋截断探测 1 条。 */
const ENUM_PAGE_RESERVE_ENTRIES = LIST_MAX_ENTRIES + 1;

/** fs 面 readdir 单批预扣估算条数：返回量不可知（整目录一次返回），固定 512 条估算；
 *  批毕按实际名长结清，巨型目录的实际用量如实落账（越界按结清失败回喂）。 */
const FS_ENUM_RESERVE_ENTRIES = 512;

/** 目录条目名的字节合计（目录遍历的扫描字节计量口径：枚举产出的名字量）。 */
const entryNameBytes = (entries) => {
  let sum = 0;
  for (const entry of entries) sum += Buffer.byteLength(entry?.name ?? '', 'utf8');
  return sum;
};

/**
 * 隔离作业 correlation（design §3.6 隔离计量接线）：请求键在场时以 `<类别>:<请求键>`
 * 前缀化——宿主装配的派发前检查按输入字节预扣 scannedBytes（到界不再派发新隔离作业、
 * 中止不再派发），结算记录按实际输入结清；缺省保持裸类别（不可路由，直测面行为不变）。
 * @param {{correlationKey?: string} | undefined} ctx - 生效上下文。
 * @param {string} kind - 作业类别（read-file-whole／tool-result／readonly-tool）。
 * @returns {string} correlation。
 */
const correlationOf = (ctx, kind) => (ctx?.correlationKey !== undefined ? `${kind}:${ctx.correlationKey}` : kind);

/**
 * 创建只读工具集。
 * @param {object} [options] - 构造选项。
 * @param {string} [options.rootDir] - 相对路径的基准目录（通常为会话 cwd）。
 * @param {number} [options.timeoutMs] - 单次调用超时；超时按「无证据」处理。
 * @param {readonly string[]} [options.redactPatterns] - 工具结果脱敏清单（统一隔离执行器内执行）。
 * @param {object} [options.localEvidence] - 本地取证读取会话（绑定执行面实例注入点；生产路径
 *   按请求快照经 `run` 上下文传入——lib/local-evidence.js 的 createLocalEvidenceSession 产物）。
 * @param {object} [options.budget] - 共享账本实例基线（meter＋atLimit 函数面；design §3.6
 *   本地计量，生产路径按请求快照经 `run` 上下文传入，缺省不计量）。
 * @param {string} [options.correlationKey] - 请求键实例基线（隔离作业 correlation 前缀化用，
 *   生产路径按请求快照经 `run` 上下文传入，缺省保持裸类别不可路由）。
 * @param {(fields: object) => void} [options.audit] - 每次调用的审计入口（不写文件内容）。
 * @returns {{schemas: readonly object[], run: (name: string, args: object, signal?: AbortSignal, context?: {rootDir?: string, lang?: string, toolTimeoutMs?: number, redactPatterns?: string[], localEvidence?: object, budget?: object, correlationKey?: string}) => Promise<{text: string, isError: boolean, denied: boolean}>}}
 *   工具集；`run` 永不抛出（第 4 参＝请求绑定上下文；未传时按实例状态现读；前提＝注入的
 *   audit 自身不抛——生产装配全程吞错）。
 */
export function createReadonlyTools(options = {}) {
  // 已核实执行目录基线：未提供即为 null——相对目标按 cwd-unavailable 回喂，
  // 绝不以插件进程 cwd 顶替（生产路径由 rt.review 按请求快照传入已核实的执行目录）。
  let rootDir = typeof options.rootDir === 'string' && options.rootDir.length > 0 ? options.rootDir : null;
  // 模型侧文案语言（工具说明＋结果模板）实例基线（缺省 zh）；生产路径按请求快照传入，setter 为直测回退。
  let lang = options.lang === 'en' ? 'en' : 'zh';
  // 超时与脱敏清单是可变实例基线；`run` 未传上下文时现读（setter 直测路径），
  // 生产路径按请求快照传入——在飞任务不读实例状态，热改自下一次审查生效。
  let toolTimeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 5000;
  let redactPatterns = options.redactPatterns ?? [];
  // 本地取证读取会话实例基线（直测绑定面注入点；生产路径按请求快照经上下文传入，
  // 未携带会话时四个工具走 node:fs 直测回退面——不构成生产取证路径）。
  let localEvidence = isEvidenceSession(options.localEvidence) ? options.localEvidence : undefined;
  // DSH 数据根取法注入点（默认与 reviewsDir 同源；测试注入临时目录）。
  const dshHomeOf = options.dshHomeOf ?? dshHome;
  // 实际路径解析器注入点（根围栏判据 根围栏）：默认 node:fs realpath——与 dshHomeVerdict
  // 同机制（Windows 联结点／短名拼写解析为物理根）；测试注入替身以离线驱动判定逻辑。
  const resolveActualPath =
    typeof options.resolveActualPath === 'function' ? options.resolveActualPath : (pathText) => realpath(pathText);
  const audit = options.audit ?? (() => {});
  // 分发级测试注入点——注入真·慢任务以驱动真实超时；生产装配不传。
  const invokeOverride = options.invoke;
  // 共享账本与请求键实例基线（design §3.6 本地计量进共享账本）：生产路径按请求快照经
  // 上下文传入（lib/index.js 挂请求账本与请求键）；直测路径可经构造选项注入，缺省无操作。
  let budget = isBudgetFace(options.budget) ? options.budget : undefined;
  let correlationKey = typeof options.correlationKey === 'string' && options.correlationKey.length > 0
    ? options.correlationKey
    : undefined;
  /** 请求内状态（整文件脱敏缓存＋根围栏 memo＋local ref 记录表）：
   *  以请求绑定上下文对象为键（生产装配每请求构造同一 toolContext 对象、该请求全部工具
   *  调用共用）；未传上下文的直测路径共用实例级状态对象——单实例单请求语义。local ref
   *  记录表（byToken＋对象身份→最新代次）与脱敏缓存同生命周期，请求结束随上下文对象不可达。 */
  const requestStates = new WeakMap();
  let fallbackState = null;
  function requestStateOf(context) {
    if (context !== undefined && context !== null && typeof context === 'object') {
      let state = requestStates.get(context);
      if (state === undefined) {
        state = { redactionCache: new Map(), rootFence: undefined, localRefs: { byToken: new Map(), latestOfIdentity: new Map(), pinnedTokens: new Set() } };
        requestStates.set(context, state);
      }
      return state;
    }
    fallbackState ??= { redactionCache: new Map(), rootFence: undefined, localRefs: { byToken: new Map(), latestOfIdentity: new Map(), pinnedTokens: new Set() } };
    return fallbackState;
  }
  /** 按指定语言取词并替换占位；语言缺省取实例状态（直测回退路径）。 */
  const T = (key, params, l = lang) => fmt(agentT(l, key), params);

  /**
   * 解析本次调用的生效上下文。
   * 未传 `context` 时按实例状态**现读**（setter 直测路径与既有语义不变）；
   * 传入时逐字段校验，非法或缺省字段回落实例状态——生产路径由 `rt.review` 在请求进入时
   * 构造完整快照，任务执行期间不读实例状态，并发下后到请求无法改写在飞任务的取证上下文。
   * @param {{rootDir?: string, lang?: string, toolTimeoutMs?: number, redactPatterns?: string[],
   *   localEvidence?: object, budget?: object, correlationKey?: string} | undefined} context - 请求绑定上下文。
   * @returns {{rootDir: string, lang: string, toolTimeoutMs: number, redactPatterns: string[],
   *   localEvidence?: object, budget?: object, correlationKey?: string}} 生效上下文。
   */
  function contextOf(context) {
    if (context === undefined || context === null) return { rootDir, lang, toolTimeoutMs, redactPatterns, localEvidence, budget, correlationKey };
    return {
      rootDir: typeof context.rootDir === 'string' && context.rootDir.length > 0 ? context.rootDir : rootDir,
      lang: context.lang === 'en' || context.lang === 'zh' ? context.lang : lang,
      toolTimeoutMs: Number.isFinite(context.toolTimeoutMs) && context.toolTimeoutMs >= 0 ? context.toolTimeoutMs : toolTimeoutMs,
      redactPatterns: Array.isArray(context.redactPatterns) && context.redactPatterns.every((item) => typeof item === 'string')
        ? [...context.redactPatterns]
        : redactPatterns,
      localEvidence: isEvidenceSession(context.localEvidence) ? context.localEvidence : localEvidence,
      // 共享账本与请求键（design §3.6 本地计量）：非账本形态／非字符串回落实例基线（缺省无操作）。
      budget: isBudgetFace(context.budget) ? context.budget : budget,
      correlationKey: typeof context.correlationKey === 'string' && context.correlationKey.length > 0
        ? context.correlationKey
        : correlationKey,
    };
  }

  /**
   * 执行一次工具调用并计时；异常与超时都转成错误结果，绝不外抛（审计自身不抛为前提——
   * 生产装配全程吞错，测试替代注入需自守）。工具结果脱敏（§3.5）在统一隔离执行器内
   * 完成——主线程不跑配置正则；失败换固定占位（不返回原文），审计记 `redaction-failed`。
   * @param {string} name - 工具名。
   * @param {object} args - 模型给出的参数。
   * @param {AbortSignal} [signal] - 审查请求的取消信号。
   * @param {{rootDir?: string, lang?: string, toolTimeoutMs?: number, redactPatterns?: string[],
   *   localEvidence?: object, budget?: object, correlationKey?: string}} [context]
   *   - 请求绑定上下文：传入时基准目录/文案语言/超时/遮蔽清单/本地读取会话按本请求执行，
   *     不受实例状态影响；携带 localEvidence 时四个工具走受限读绑定执行面；携带 budget
   *     （共享账本）与 correlationKey（请求键）时本地计量进共享账本、隔离作业按请求键
   *     路由（design §3.6）。
   * @returns {Promise<{text: string, isError: boolean, denied: boolean, bindingCode?: string}>}
   *   回喂给模型的文本；绑定/到界族稳定码随行（§8.2 证据查询投影按码单列拒绝形态）。
   */
  async function run(name, args, signal, context) {
    const startedAt = Date.now();
    const pathArg = args?.path ?? args?.cwd ?? args?.file_path;
    const ctx = contextOf(context);
    // 单工具调用截止（嵌套派发守卫，docs/issues.md 超时重派项）：与下方 withTimeout 同窗
    // 同锚——工具体内派发的隔离子作业（正文／路径脱敏、批量与逐条目重发）按剩余截止收缩
    // 预算（nestedRedactBudgetMs），到点或会话终态后不再新增派发；外层超时只返回结果不
    // 终止任务，体内停派由该守卫承担、在飞作业由会话／作业自身到期终止。
    ctx.deadlineAt = startedAt + (Number.isFinite(ctx.toolTimeoutMs) && ctx.toolTimeoutMs > 0 ? ctx.toolTimeoutMs : 0);
    // 请求内状态（整文件脱敏缓存／根围栏 memo）：以原始请求上下文对象为键。
    const state = requestStateOf(context);
    let result;
    try {
      result = await withTimeout(() => invoke(name, args ?? {}, signal, ctx, state), ctx.toolTimeoutMs, signal, ctx.lang);
    } catch (error) {
      result = { text: T('tool.failed', { name, error: errorText(error) }, ctx.lang), isError: true, denied: false };
    }
    let text = result.text;
    let redactionFailed = false;
    // 只脱敏成功文本：错误文本由插件模板生成（超时/取消/失败/拒止文案与系统异常 message），
    // 不承载工具读出的文件内容；跳过脱敏保住模型可见的失败原因——超时路径的剩余预算为零，
    // 若照样进脱敏 lane 会把「超时」文案换成占位，破坏工具协议。read_file 的成功文本已在
    // 工具体内完成**整文件脱敏后分页**：任何一页都从整文件脱敏结果切出，包装层
    // 不再对切出的局部页重复脱敏。
    if (Array.isArray(ctx.redactPatterns) && ctx.redactPatterns.length > 0 && typeof result.text === 'string' && result.text.length > 0
      && result.isError !== true && result.preRedacted !== true) {
      // 预算取本工具时限的剩余段（工具体已消耗的部分不重复赠予；超时路径余量为零＝占位）。
      const remainingMs = Math.max(0, startedAt + ctx.toolTimeoutMs - Date.now());
      const finished = await redactTextIsolated(result.text, ctx.redactPatterns, {
        budgetMs: remainingMs,
        signal,
        meta: { correlation: correlationOf(ctx, 'tool-result') },
      });
      if (finished.ok === true) text = finished.text;
      else {
        text = redactionPlaceholder(finished.code);
        redactionFailed = true;
      }
    }
    const degradedBase = result.denied === true ? 'denied' : result.unverified === true ? 'unverified' : 'none';
    // 跳过分族的审计行片段（docs/issues.md 部分查询记录项）：与 redactionSkipped 总数
    // 互补（分族含 redaction，总数键保留既有消费方）。
    const skipFamiliesText = skipFamiliesTextOf(result.skips);
    audit({
      phase: 'tool',
      tool: name,
      path: typeof pathArg === 'string' ? pathArg : '-',
      ms: Date.now() - startedAt,
      degraded: redactionFailed ? `${degradedBase}+redaction-failed` : degradedBase,
      // 拒止命中类别随行写出（dsh-home / basename …）；无法核实（design §3.4 绑定纪律）单列标记——
      // 它不是拒止命中，也不是安全结论，审计行据此与两类终态可区分。绑定执行面的会话级
      // 失败（workspace-unavailable／path-binding-unavailable／root-changed／path-escape）
      // 以 binding=<code> 记录，与拒止、超时、取消三类终态可区分；共享账本到界的稳定码
      // （budget-directories／budget-file-candidates／budget-scanned-bytes）同位随记。
      // read_file 的整文件读取与脱敏计量随本审计行记录（wholeBytes＝整文件脱敏结果字节数、
      // cache＝请求内缓存命中与否）；目录／候选／扫描字节已按 design §3.6 经上下文携带的
      // 共享账本落账（meter 直接落账、atLimit 到界停止新增工作）。
      reason: `bytes=${Buffer.byteLength(text, 'utf8')} denied=${result.denied === true ? 'yes' : 'no'}${
        result.deniedReason !== undefined ? ` deny=${result.deniedReason}` : ''
      }${result.unverified === true ? ' unverified=yes' : ''}${
        result.bindingCode !== undefined ? ` binding=${result.bindingCode}` : ''
      }${
        typeof result.fenceSkip === 'number' && result.fenceSkip > 0 ? ` fenceSkip=${result.fenceSkip}` : ''
      }${
        typeof result.redactionSkipped === 'number' && result.redactionSkipped > 0
          ? ` redactionSkipped=${result.redactionSkipped}`
          : ''
      }${
        skipFamiliesText !== undefined ? ` skips=${skipFamiliesText}` : ''
      }${
        result.wholeMeter !== undefined ? ` wholeBytes=${result.wholeMeter.bytes} cache=${result.wholeMeter.cache}` : ''
      }`,
    });
    return {
      text,
      isError: result.isError === true,
      denied: result.denied === true,
      // read_file 成功页签发的 localRef token：随结果透传（记录表本体仍在请求
      // 状态，经 localRefInfoOf 查询）；失败形态无此字段。
      ...(typeof result.localRef === 'string' ? { localRef: result.localRef } : {}),
      // 绑定/到界族稳定码随结果透传（§8.2 evidenceQueries 条目按码单列拒绝形态）：
      // 包装层不剥离——审计行 binding=<code> 与审查器证据查询投影同源同码；denied
      // 策略拒止无绑定码（类别随审计行 deny=<reason>，投影侧记 'denied'）。
      ...(typeof result.bindingCode === 'string' && result.bindingCode.length > 0 ? { bindingCode: result.bindingCode } : {}),
      // 目录 grep 部分不完整的结构化计数：skips 分族对象＋redactionSkipped
      // 计数随结果透传——审查侧 probes／evidenceQueries 投影据此保留 partial 状态。
      ...(result.skips !== undefined && result.skips !== null && typeof result.skips === 'object' ? { skips: result.skips } : {}),
      ...(typeof result.redactionSkipped === 'number' && result.redactionSkipped > 0
        ? { redactionSkipped: result.redactionSkipped }
        : {}),
    };
  }

  /**
   * 分发到具体工具。
   * @param {string} name - 工具名。
   * @param {object} args - 参数。
   * @param {AbortSignal} [signal] - 取消信号。
   * @param {{rootDir: string | null, lang: string}} ctx - 本次调用生效上下文。
   * @param {{redactionCache: Map, rootFence: object | null | undefined}} state - 请求内状态。
   * @returns {Promise<{text: string, isError: boolean, denied: boolean}>} 结果。
   */
  async function invoke(name, args, signal, ctx, state) {
    // options.invoke 覆盖分发本身：测试注入点（超时用例需要一个真·慢任务，不得用「已中止」冒充），生产装配不传。
    if (invokeOverride !== undefined) return invokeOverride(name, args, signal);
    // 双执行面（design §3.4）：携带本地取证读取会话时四个工具走受限读绑定（跨根拒绝、
    // 会话级失败稳定回喂）；未携带时走 node:fs 直测回退面（实例级测试，不构成生产取证路径）。
    const bound = ctx.localEvidence !== undefined;
    switch (name) {
      case 'read_file':
        return bound ? runReadFileBound(args, ctx, state, signal) : runReadFile(args, ctx, state, signal);
      case 'list_dir':
        return bound ? runListDirBound(args, ctx, state) : runListDir(args, ctx);
      case 'glob':
        return bound ? runGlobBound(args, signal, ctx, state) : runGlob(args, signal, ctx);
      case 'grep':
        return bound ? runGrepBound(args, signal, ctx, state) : runGrep(args, signal, ctx, state);
      default:
        return { text: T('tool.unknown', { name }, ctx.lang), isError: true, denied: false };
    }
  }

  /**
   * 剥离 NTFS 备用数据流后缀（`file.txt:stream` / `file.txt::$DATA`）。
   * 不剥离时，按 basename 的拒止规则会被 `settings.yaml::$DATA` 这类写法绕过。
   * @param {string} resolved - 已解析为绝对路径的路径。
   * @returns {string} 去掉流后缀的路径。
   */
  function stripAlternateStream(resolved) {
    const match = /^([a-zA-Z]:[\\/][^:]*?):[^\\/]*$/u.exec(resolved);
    return match === null ? resolved : match[1];
  }

  /**
   * 判定一个路径是否命中读取拒止清单（统一入口）。
   * 先拒 UNC/设备命名空间，再剥流后缀，再做 realpath 归一化（不存在的路径按字面判定，
   * 不能用「不存在」绕过拒止清单），最后查 DSH 数据根围栏与名称清单。
   * 名称清单与围栏同取字面＋真实双形态：字面形态保留入口路径里的敏感名——以敏感名为
   * 名的联结点指向普通名目录时仍拒止；真实形态携带链接解析后的敏感名——普通名入口
   * 指向敏感目录时仍拒止。两个方向任一命中即拒止，别名拼写不能绕过名称清单
   * （围栏侧双形态见 dshHomeVerdict）。
   * @param {string} raw - 目标路径（可相对）。
   * @param {string} [rootDirOf] - 相对路径基准（缺省实例状态；请求绑定路径传 ctx.rootDir）。
   * @returns {Promise<{denied: boolean, reason?: string, path: string, real?: string, openPath?: string}>}
   *   判定结果；未命中时 `real`＝剥流后缀后 realpath 归一化的真实路径、`openPath`＝真实路径
   *   拼回原流后缀（design §3.4 绑定纪律：判定按剥后缀形态，读取用同一物理路径加同一后缀）。
   */
  async function checkDenied(raw, rootDirOf = rootDir) {
    const resolved = resolveTarget(raw, rootDirOf);
    if (resolved === null) {
      // 相对目标且本次没有已核实执行目录：按 cwd-unavailable 语义回传，
      // 不以插件进程 cwd 顶替；由调用方转稳定错误码。
      return { denied: false, cwdUnavailable: true, path: String(raw) };
    }
    if (/^[\\/]{2}/u.test(resolved)) {
      return { denied: true, reason: 'UNC 或设备路径', path: resolved };
    }
    const stripped = stripAlternateStream(resolved);
    let real = stripped;
    try {
      real = await realpath(stripped);
    } catch {
      // 不存在的路径没有 realpath；按字面路径判定，避免用「不存在」绕过拒止清单。
      real = stripped;
    }
    // DSH 数据根围栏先于名称清单——sessions、approve-for-me/reviews、current-url.txt
    // 都在 home 前缀内自动覆盖，不逐名枚举（home 内后续新增的文件同样落在围栏内）。
    const fence = await dshHomeVerdict(real, stripped, dshHomeOf);
    if (fence.denied) return { denied: true, reason: fence.reason, path: resolved };
    // 形态以小写为去重键折叠、保留原拼写：常态两串相同，集合退化为单形态，reason 即
    // isDeniedPath 的返回值、不加形态前缀；仅大小写不同的两串同样折叠，不产生双形态标记。
    const seen = new Set();
    const forms = [];
    for (const form of [stripped, real]) {
      const key = form.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      forms.push(form);
    }
    // 名称清单逐形态判定，字面在前：先按模型写出的路径拒止，再按链接解析后的真实路径
    // 拒止；两形态都命中时按字面命中报告，报告拼写与模型写出的请求路径一致。双形态命中
    // 时 reason 前缀 literal/real 标记来源形态（basename/extension 保留传入拼写；
    // directory/file 段名由 isDeniedPath 内部小写产出——调用方不追加小写化，谓词本体不改）。
    for (let index = 0; index < forms.length; index += 1) {
      const verdict = isDeniedPath(forms[index]);
      if (!verdict.denied) continue;
      const reason = forms.length === 2 ? `${index === 0 ? 'literal' : 'real'} ${verdict.reason}` : verdict.reason;
      return { denied: true, reason, path: resolved };
    }
    // openPath：真实路径拼回原流后缀——判定按剥后缀形态做，读取对同一物理路径加同一后缀，
    // 不能用「流后缀」把字面形态与读取形态分开（design §3.4 绑定纪律）。
    const streamSuffix = resolved.slice(stripped.length);
    return { denied: false, path: resolved, real, openPath: real + streamSuffix };
  }

  /**
   * 相对目标的执行目录判定（design §3.4「路径」段）：本次调用没有已核实执行
   * 目录（生效 rootDir 为空——实例与请求上下文都没有提供）时，相对目标按
   * `cwd-unavailable` 稳定码回喂，不以插件进程 cwd 顶替；绝对目标不受影响。
   * glob 的基准（args.cwd 缺省＝rootDir）同样经此判定：无基准即回喂。
   * @param {unknown} raw - 目标路径（可相对）。
   * @param {{rootDir: string | null, lang: string}} ctx - 生效上下文。
   * @returns {object | undefined} cwd-unavailable 结果；undefined＝放行。
   */
  function cwdGate(raw, ctx) {
    if (typeof raw !== 'string' || raw.length === 0 || isAbsolute(raw) || ctx.rootDir !== null) {
      return undefined;
    }
    return {
      text: T('tool.cwdUnavailable', { path: raw }, ctx.lang),
      isError: true,
      denied: false,
      bindingCode: 'cwd-unavailable',
    };
  }

  /**
   * 解析并校验目标路径；命中拒止清单直接返回错误结果。
   * @param {unknown} raw - 原始路径。
   * @returns {Promise<{path?: string, denied: boolean, result?: object}>} 解析结果。
   */
  async function guard(raw, ctx) {
    const t = (key, params) => T(key, params, ctx.lang);
    if (typeof raw !== 'string' || raw.length === 0) {
      return { denied: false, result: { text: t('tool.missingPath'), isError: true, denied: false } };
    }
    const cwdUnavailable = cwdGate(raw, ctx);
    if (cwdUnavailable !== undefined) return { denied: false, result: cwdUnavailable };
    const verdict = await checkDenied(raw, ctx.rootDir);
    if (verdict.denied) {
      return {
        denied: true,
        result: {
          text: t(verdict.reason === 'dsh-home' ? 'tool.deniedDsh' : 'tool.deniedRead', {
            path: raw,
            reason: verdict.reason,
          }),
          isError: true,
          denied: true,
          deniedReason: verdict.reason,
        },
      };
    }
    return { path: verdict.path, denied: false, real: verdict.real, openPath: verdict.openPath };
  }

  /**
   * 「检查对象＝读取对象」绑定（design §3.4）——**fs 直测回退面的旧多次检查算法，不
   * 构成生产范围隔离**（模块头：生产路径经受限读绑定，本函数只在未携带读取会话的直测
   * 注入下可达）。序列：打开判定一已核实的真实路径（realpath 后拼回流后缀）取句柄——
   * 打开对象是判定的物理解析产物，模型路径中的联结点段已被消除，打开后的翻转不再影响
   * 句柄；句柄 fstat 后对模型原路径重跑拒止判定（判定二）；再对判定二的解析真实路径取
   * stat 身份，与句柄身份一致才允许从句柄读取。该序列**非原子**：路径可在各步之间反复
   * 切换，design §3.4 的路径原子反例（判定后切出、复查前切回、stat 前再切出的三次
   * 切换）即可使身份比对一致而句柄实际指向范围外对象——增加复查次数或事后比较
   * dev/ino 都修复不了（design §3.4「读取对象的保证」），本函数不据此声称排除劫持，
   * 生产范围隔离由 NT 父句柄逐段相对打开＋拒绝重解析承担。
   * 失败三分（design §5.2）：判定二命中→拒止（带 reason，静默与否由调用方口径决定）；
   * 身份不一致或核验 stat 失败→「无法核实」（未取得证据：不是拒止命中，也不是安全结论）；
   * open 失败→上抛（调用方按既有调用失败口径处理）。身份退化（任一侧 dev/ino 全 0）时按
   * 两次解析的真实路径字符串一致判定（win32 大小写不敏感；POSIX 的 dev/ino 恒可用，
   * 退化分支实际只在身份原语缺失的平台触达）。
   * @param {string} raw - 模型给出的原始路径（判定二按原样重解析）。
   * @param {{real: string, openPath: string}} firstVerdict - 判定一结果（openPath＝打开目标）。
   * @param {string} rootDirOf - 相对路径基准。
   * @returns {Promise<{kind: 'handle', handle: import('node:fs/promises').FileHandle, info: object}
   *   | {kind: 'denied', reason: string} | {kind: 'unverified'}>} 绑定结果；handle 形态由调用方负责关闭。
   */
  async function openVerified(raw, firstVerdict, rootDirOf) {
    const handle = await open(firstVerdict.openPath, 'r');
    try {
      const info = await handle.stat();
      const recheck = await checkDenied(raw, rootDirOf);
      if (recheck.denied) {
        await handle.close();
        return { kind: 'denied', reason: recheck.reason };
      }
      let after;
      try {
        after = await stat(recheck.real);
      } catch {
        await handle.close();
        return { kind: 'unverified' };
      }
      const identityKnown = (info.dev !== 0 || info.ino !== 0) && (after.dev !== 0 || after.ino !== 0);
      const sameObject = identityKnown
        ? info.dev === after.dev && info.ino === after.ino
        : resolve(firstVerdict.real).toLowerCase() === resolve(recheck.real).toLowerCase();
      if (!sameObject) {
        await handle.close();
        return { kind: 'unverified' };
      }
      return { kind: 'handle', handle, info };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  async function runReadFile(args, ctx, state, signal) {
    const t = (key, params) => T(key, params, ctx.lang);
    const guarded = await guard(args.path, ctx);
    if (guarded.result !== undefined) return guarded.result;
    const offset = Number.isFinite(args.offset) && args.offset >= 0 ? Math.floor(args.offset) : 0;
    const explicitLimit = Number.isFinite(args.limit) && args.limit > 0;
    const limit = explicitLimit ? Math.min(Math.floor(args.limit), READ_MAX_BYTES) : READ_MAX_BYTES;
    // 绑定序列（design §3.4）：判定一（guard 内）→ 打开判定已核实的真实路径 →
    // 句柄 fstat → 对原路径重跑判定 → 身份一致才从句柄读取；目录形态并入句柄
    // （fstat.isDirectory，本机实测 open(目录,'r') 成功、读内容报 EISDIR，该分支经句柄可达）。
    const bound = await openVerified(args.path, guarded, ctx.rootDir);
    if (bound.kind === 'denied') {
      return {
        text: t(bound.reason === 'dsh-home' ? 'tool.deniedDsh' : 'tool.deniedRead', {
          path: args.path,
          reason: bound.reason,
        }),
        isError: true,
        denied: true,
        deniedReason: bound.reason,
      };
    }
    if (bound.kind === 'unverified') {
      return { text: t('tool.unverifiedPath', { path: args.path }), isError: true, denied: false, unverified: true };
    }
    try {
      if (bound.info.isDirectory()) {
        return { text: t('tool.isDir', { path: args.path }), isError: true, denied: false };
      }
      // 先整文件脱敏后分页：读入整个文件、整体脱敏后才切页；任何一页都
      // 不得从未脱敏或局部脱敏的原文切出。缓存键＝对象身份（dev/ino）＋内容代次
      // （整读原文 SHA-256，design §3.4——读后组键，同尺寸改写必然使哈希变化）；
      // 与绑定面收敛同一判定语义（身份变＝替换、代次变＝改写），两面共用同一反例矩阵。
      const identityKey = `${bound.info.dev}:${bound.info.ino}`;
      let generation = '';
      const whole = await redactedWholeOf({
        cacheKey: `fs|${identityKey}`,
        deriveCacheKey: (rawSha256) => {
          generation = rawSha256;
          return `fs|${identityKey}|${rawSha256}`;
        },
        sizeBytes: bound.info.size,
        readWhole: () => bound.handle.readFile(),
        ctx,
        state,
        signal,
      });
      if (whole.kind === 'limit') {
        return {
          text: T('tool.readFileWholeLimit', { size: whole.size, max: READ_WHOLE_MAX_BYTES }, ctx.lang),
          isError: true,
          denied: false,
          bindingCode: 'whole-file-scan-limit',
        };
      }
      if (whole.kind === 'budget') {
        return {
          text: T('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' }, ctx.lang)
            + T('tool.budgetReserveRefused', {
              requested: whole.asked,
              remaining: whole.remaining,
              limit: whole.limit,
              unit: ctx.lang === 'en' ? 'bytes' : '字节',
            }, ctx.lang),
          isError: true,
          denied: false,
          bindingCode: 'budget-scanned-bytes',
        };
      }
      if (whole.kind === 'budget-exceeded') {
        return {
          text: T('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' }, ctx.lang)
            + T('tool.budgetSettleExceeded', {
              actual: whole.used ?? whole.actual,
              limit: whole.limit,
              unit: ctx.lang === 'en' ? 'bytes' : '字节',
            }, ctx.lang),
          isError: true,
          denied: false,
          bindingCode: 'budget-scanned-bytes',
        };
      }
      if (whole.kind === 'redaction-failed') {
        return {
          text: T('tool.readFileRedactionFailed', { code: whole.code }, ctx.lang),
          isError: true,
          denied: false,
          bindingCode: 'redaction-failed',
        };
      }
      const hitCap = !explicitLimit || args.limit > READ_MAX_BYTES;
      const page = pageFromWhole(whole.buffer, offset, limit, hitCap);
      // 成功页签发请求内 local ref：绑定要素与脱敏缓存键同源（对象身份 dev:ino、
      // 代次＝整读原文 SHA-256、整文件脱敏结果哈希；fs 直测面以已核实执行目录充当根标记）。
      // contentSha1＝整读原文 SHA-1（固定读法，与宿主 change digest 同算法）——内容对应比对基准。
      const localRef = issueLocalRef(state, {
        face: 'fs',
        identityKey,
        generation,
        rootPath: ctx.rootDir ?? 'fs:unrooted',
        cacheKey: `fs|${identityKey}|${generation}`,
        path: guarded.path,
        whole: whole.buffer,
        contentSha1: whole.rawSha1,
      });
      return {
        text: withLocalRef(`${page.text}${page.suffix}`, localRef),
        isError: false,
        denied: false,
        preRedacted: true,
        wholeMeter: { bytes: whole.buffer.length, cache: whole.cache },
        localRef,
      };
    } finally {
      await bound.handle.close();
    }
  }

  async function runListDir(args, ctx) {
    const t = (key, params) => T(key, params, ctx.lang);
    const guarded = await guard(args.path, ctx);
    if (guarded.result !== undefined) return guarded.result;
    // 目录枚举绑定（design §3.4）：opendir 打开判定一已核实的真实路径——目录流
    // 绑定打开时的目录对象（本机实测：开后翻转联结点不影响已打开流的枚举）；开后对原路径
    // 重跑判定（判定二），两次解析的真实路径一致才消费枚举。open 句柄无目录枚举能力、
    // Dir 句柄无 fstat，字符串一致是本工具可达的最强核验（design §6）。
    const dir = await opendir(guarded.openPath);
    let earlyResult;
    try {
      const recheck = await checkDenied(args.path, ctx.rootDir);
      if (recheck.denied) {
        earlyResult = {
          text: t(recheck.reason === 'dsh-home' ? 'tool.deniedDsh' : 'tool.deniedList', {
            path: args.path,
            reason: recheck.reason,
          }),
          isError: true,
          denied: true,
          deniedReason: recheck.reason,
        };
      } else if (resolve(guarded.real).toLowerCase() !== resolve(recheck.real).toLowerCase()) {
        earlyResult = { text: t('tool.unverifiedPath', { path: args.path }), isError: true, denied: false, unverified: true };
      }
    } catch (error) {
      await dir.close().catch(() => {});
      throw error;
    }
    if (earlyResult !== undefined) {
      // 未进入迭代就要返回：目录流由本分支显式关闭。
      await dir.close().catch(() => {});
      return earlyResult;
    }
    // 目录枚举批协议（design §3.4/§3.6：首批被拒＝零进展按 exhausted 回喂）：单目录枚举
    // 是一批——预扣 directories 1 与枚举名字节估算（≤201 条×每条名字上界），任一预扣被拒
    // 都不进入迭代；批毕按实际结清，结清越界按 exhausted 失败回喂、不返回条目正文。
    const dirGrant = reserveBudget(ctx, 'directories', 1);
    if (dirGrant.ok !== true) {
      await dir.close().catch(() => {});
      return {
        text: t('tool.budgetExhausted', { item: 'evidence.maxDirectories' })
          + t('tool.budgetReserveRefused', {
            requested: dirGrant.asked,
            remaining: dirGrant.remaining,
            limit: dirGrant.limit,
            unit: ctx.lang === 'en' ? 'entries' : '个',
          }),
        isError: true,
        denied: false,
        bindingCode: 'budget-directories',
      };
    }
    const enumGrant = reserveBudget(ctx, 'scannedBytes', ENUM_PAGE_RESERVE_ENTRIES * ENTRY_NAME_RESERVE_BYTES);
    if (enumGrant.ok !== true) {
      settleBudget(ctx, 'directories', 0); // 该批未开始：归还目录预扣。
      await dir.close().catch(() => {});
      return {
        text: t('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' })
          + t('tool.budgetReserveRefused', {
            requested: enumGrant.asked,
            remaining: enumGrant.remaining,
            limit: enumGrant.limit,
            unit: ctx.lang === 'en' ? 'bytes' : '字节',
          }),
        isError: true,
        denied: false,
        bindingCode: 'budget-scanned-bytes',
      };
    }
    // 迭代期目录流归 for-await 所有：耗尽或 break 都会自动关闭句柄（显式再关会报
    // ERR_DIR_CLOSED）；多取一条用于判定截断（≤200 展示），超量条目不进入内存。
    const entries = [];
    let settledBytes = { ok: true };
    try {
      for await (const entry of dir) {
        entries.push(entry);
        if (entries.length > LIST_MAX_ENTRIES) break;
      }
    } finally {
      // 迭代中途抛错（IO 故障等）也按已收集量结清批预扣——finally 保证不把估算预扣
      // 泄漏给同请求后续工具（与 walk()／walkBound() 的结清纪律一致）。
      settledBytes = settleBudget(ctx, 'scannedBytes', entryNameBytes(entries));
      settleBudget(ctx, 'directories', 1);
    }
    if (settledBytes.ok !== true) {
      // 结清越界（读取间隙用量增长）：本次枚举按 exhausted 失败回喂，不返回条目正文。
      return {
        text: t('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' })
          + t('tool.budgetSettleExceeded', {
            actual: settledBytes.used,
            limit: settledBytes.limit,
            unit: ctx.lang === 'en' ? 'bytes' : '字节',
          }),
        isError: true,
        denied: false,
        bindingCode: 'budget-scanned-bytes',
      };
    }
    const shown = entries.slice(0, LIST_MAX_ENTRIES);
    const lines = shown.map((entry) => {
      const kind = entry.isDirectory() ? 'dir ' : entry.isSymbolicLink() ? 'link' : 'file';
      return `${kind}\t${entry.name}`;
    });
    if (entries.length > shown.length) {
      // `<truncated ... />` 标记是不变块，后缀计数文案随语言。
      lines.push(`<truncated omitted_approx_tokens="0" />${t('tool.truncatedDirSuffix', { n: entries.length })}`);
    }
    return { text: lines.join('\n'), isError: false, denied: false };
  }

  async function runGlob(args, signal, ctx) {
    const t = (key, params) => T(key, params, ctx.lang);
    if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
      return { text: t('tool.missingPattern'), isError: true, denied: false };
    }
    const base = resolveTarget(args.cwd, ctx.rootDir);
    // 基准缺失（args.cwd 相对或缺省，且本次没有已核实执行目录）：cwd-unavailable。
    if (base === null) {
      return {
        text: T('tool.cwdUnavailable', { path: args.cwd ?? '.' }, ctx.lang),
        isError: true,
        denied: false,
        bindingCode: 'cwd-unavailable',
      };
    }
    const baseVerdict = await checkDenied(base, ctx.rootDir);
    if (baseVerdict.denied) {
      return {
        text: t(baseVerdict.reason === 'dsh-home' ? 'tool.deniedDsh' : 'tool.deniedList', {
          path: args.cwd ?? base,
          reason: baseVerdict.reason,
        }),
        isError: true,
        denied: true,
        deniedReason: baseVerdict.reason,
      };
    }
    // 匹配式在工作者线程执行（design §3.4）：glob 模式经 `globToRegExp` 生成的正则同样可能
    // 病态回溯（`*a*a*a*a*b` 一类），主线程只负责遍历收集与拒止路径检查。
    const matcher = globToRegExp(args.pattern);
    const paths = [];
    let candidatesBudgetHit = false;
    const walkResult = await walk(base, WALK_MAX_DIRS, (child, entry) => {
      if (signal?.aborted === true) return false;
      if (!entry.isFile()) return true;
      if (paths.length >= GLOB_MAX_RAW_PATHS) return false;
      // 候选预扣（design §3.4/§3.6 批协议）：每收集一个候选预扣 fileCandidates 1，
      // 预扣被拒即停止收集（部分结果）；批毕（遍历结束）按实际收集数结清。
      const grant = reserveBudget(ctx, 'fileCandidates', 1);
      if (grant.ok !== true) {
        candidatesBudgetHit = true;
        return false;
      }
      paths.push({ rel: relative(base, child).split(sep).join('/'), abs: child });
      return true;
    }, ctx);
    settleBudget(ctx, 'fileCandidates', paths.length);
    if (signal?.aborted === true) return { text: t('tool.cancelled'), isError: true, denied: false };
    // 遍历中结清越界（枚举名字节实际超限）：整次调用按 exhausted 失败回喂，不回裁成
    // 成功页（design §3.4 反例矩阵：不许把超限扫描裁成完整成功）。
    if (walkResult.settleExceeded !== undefined) {
      return {
        text: t('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' })
          + t('tool.budgetSettleExceeded', {
            actual: walkResult.settleExceeded.used,
            limit: walkResult.settleExceeded.limit,
            unit: ctx.lang === 'en' ? 'bytes' : '字节',
          }),
        isError: true,
        denied: false,
        bindingCode: 'budget-scanned-bytes',
      };
    }
    // 路径批次整批送工作者判定（收集上限 2× 命中上限：主线程还要过一遍拒止清单才会满额）。
    const workerResult = await runInRegexWorker(
      { kind: 'glob', matcherSource: matcher.source, paths, maxMatches: GLOB_MAX_ENTRIES * 2 },
      ctx.toolTimeoutMs,
      signal,
      correlationOf(ctx, 'readonly-tool'),
    );
    if (workerResult.ok !== true) {
      return workerResult.kind === 'timeout'
        ? { text: t('tool.timeout', { ms: ctx.toolTimeoutMs }), isError: true, denied: false }
        : workerResult.kind === 'cancelled'
          ? { text: t('tool.cancelled'), isError: true, denied: false }
          : { text: t('tool.workerFail', { error: workerResult.message }), isError: true, denied: false };
    }
    // 逐个过拒止清单：收集期不做拒止检查（异步 checkDenied 放不进同步遍历回调），匹配
    // 结果回来后才过滤——列出凭据文件名本身也是外泄，过滤必须在呈现前完成。
    const matches = [];
    for (const item of workerResult.matched) {
      if (matches.length >= GLOB_MAX_ENTRIES) break;
      const verdict = await checkDenied(item.abs, ctx.rootDir);
      if (verdict.denied) continue;
      matches.push(item.abs);
    }
    const suffix = matches.length >= GLOB_MAX_ENTRIES
      ? `\n${t('tool.firstNEntries', { n: GLOB_MAX_ENTRIES })}`
      : walkResult.stopped
        ? `\n${t('tool.walkLimit')}`
        : '';
    return {
      text: `${matches.join('\n')}${suffix}`,
      isError: false,
      denied: false,
      // 账本到界的不完整来源按稳定码随审计行可观测（budget-directories／budget-file-candidates）。
      ...(walkResult.budgetStopped === true ? { bindingCode: 'budget-directories' } : {}),
      ...(candidatesBudgetHit ? { bindingCode: 'budget-file-candidates' } : {}),
    };
  }

  async function runGrep(args, signal, ctx, state) {
    const t = (key, params) => T(key, params, ctx.lang);
    if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
      return { text: t('tool.missingPattern'), isError: true, denied: false };
    }
    // 模型 pattern 先过静态安全校验——嵌套量词、歧义选择、反向引用与相邻量词原子连跑直接
    // 回喂错误文本，模型可改写重试；静态判据挡形态、工作者线程挡时长与编译：源串在
    // `grep-init` 的工作者内编译，非法源串经稳定标记（`E_GREP_PATTERN_COMPILE`）回喂错误
    // 文本——主线程不 new RegExp、不试跑（design §3.4／§3.5.1）。
    const unsafe = assertSafePattern(args.pattern);
    if (unsafe !== undefined) {
      return { text: t('tool.unsafePattern', { reason: unsafePatternReason(t, unsafe) }), isError: true, denied: false };
    }
    const maxMatches = Number.isFinite(args.maxMatches) && args.maxMatches > 0
      ? Math.min(Math.floor(args.maxMatches), GREP_MAX_MATCHES)
      : GREP_MAX_MATCHES;
    const cwdGateResult = cwdGate(args.path, ctx);
    if (cwdGateResult !== undefined) return cwdGateResult;
    const targetVerdict = await checkDenied(args.path, ctx.rootDir);
    if (targetVerdict.cwdUnavailable === true) {
      // 相对目标且本次没有已核实执行目录：checkDenied 的回传在此转稳定错误码。
      return {
        text: T('tool.cwdUnavailable', { path: String(args.path) }, ctx.lang),
        isError: true,
        denied: false,
        bindingCode: 'cwd-unavailable',
      };
    }
    if (targetVerdict.denied) {
      return {
        text: t(targetVerdict.reason === 'dsh-home' ? 'tool.deniedDsh' : 'tool.deniedGrep', {
          path: args.path,
          reason: targetVerdict.reason,
        }),
        isError: true,
        denied: true,
        deniedReason: targetVerdict.reason,
      };
    }
    const target = targetVerdict.path;
    const filter = typeof args.glob === 'string' && args.glob.length > 0 ? globToRegExp(args.glob) : undefined;
    let info;
    try {
      info = await stat(target);
    } catch (error) {
      return { text: t('tool.inaccessible', { path: args.path, error: errorText(error) }), isError: true, denied: false };
    }
    // 候选收集与全部文件 I/O 在主线程（design §3.4 分工）：异步遍历、可中止、
    // 有目录数与原始量上限；判定一（checkDenied）对原始候选逐个执行（现状口径），kept 只
    // 决定绑定读取的范围。工作者只做 glob 过滤与逐行匹配，不碰文件系统。单文件目标不过
    // glob 过滤，且绑定核验失败按单文件错误语义返回（design §5.2），不进会话。
    let candidates = [];
    let rawCapped = false;
    let walkBudgetHit = false;
    let candidatesBudgetHit = false;
    let walkBudgetStopped = false;
    // 遍历中结清越界（walk 填入）：整次调用按 exhausted 失败回喂（下方统一出口）。
    let walkSettleExceeded;
    // 逐候选读取的预算停止／结清越界（kept 循环填入）：停止按部分结果、越界按失败。
    let readBudgetStop = false;
    let readSettleExceeded;
    let single = null;
    let skippedLarge = 0;
    let skippedUnverified = 0;
    let skippedRedaction = 0;
    if (info.isFile()) {
      // 形态预分支（stat(target).isFile()）只决定单文件还是目录遍历，不参与绑定纪律；
      // 单文件的内容读取同样走绑定序列：判定一已过（targetVerdict），打开→重判→身份核验。
      const bound = await openVerified(args.path, targetVerdict, ctx.rootDir);
      if (bound.kind === 'denied') {
        return {
          text: t(bound.reason === 'dsh-home' ? 'tool.deniedDsh' : 'tool.deniedGrep', {
            path: args.path,
            reason: bound.reason,
          }),
          isError: true,
          denied: true,
          deniedReason: bound.reason,
        };
      }
      if (bound.kind === 'unverified') {
        return { text: t('tool.unverifiedPath', { path: args.path }), isError: true, denied: false, unverified: true };
      }
      try {
        if (bound.info.size > GREP_MAX_FILE_BYTES) {
          skippedLarge = 1; // 单文件超阈值：计 skippedLarge、不读取，与旧口径一致。
        } else {
          // 单文件批协议（design §3.4/§3.6）：读取前预扣候选 1 与扫描字节（句柄尺寸），
          // 预扣被拒＝零进展按 exhausted 失败回喂；读毕按实际结清（间隙增长越界同拒）。
          const candGrant = reserveBudget(ctx, 'fileCandidates', 1);
          const bytesGrant = reserveBudget(ctx, 'scannedBytes', bound.info.size);
          if (candGrant.ok !== true || bytesGrant.ok !== true) {
            settleBudget(ctx, 'fileCandidates', 0);
            settleBudget(ctx, 'scannedBytes', 0);
            const refused = candGrant.ok !== true ? candGrant : bytesGrant;
            return {
              text: t('tool.budgetExhausted', { item: candGrant.ok !== true ? 'evidence.maxFileCandidates' : 'evidence.maxScannedBytes' })
                + t('tool.budgetReserveRefused', {
                  requested: refused.asked,
                  remaining: refused.remaining,
                  limit: refused.limit,
                  unit: ctx.lang === 'en' ? (candGrant.ok !== true ? 'entries' : 'bytes') : (candGrant.ok !== true ? '个' : '字节'),
                }),
              isError: true,
              denied: false,
              bindingCode: candGrant.ok !== true ? 'budget-file-candidates' : 'budget-scanned-bytes',
            };
          }
          const content = await bound.handle.readFile({ encoding: 'utf8' });
          const actualBytes = Buffer.byteLength(content, 'utf8');
          const settledBytes = settleBudget(ctx, 'scannedBytes', actualBytes);
          settleBudget(ctx, 'fileCandidates', 1);
          if (settledBytes.ok !== true) {
            return {
              text: t('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' })
                + t('tool.budgetSettleExceeded', {
                  actual: settledBytes.used,
                  limit: settledBytes.limit,
                  unit: ctx.lang === 'en' ? 'bytes' : '字节',
                }),
              isError: true,
              denied: false,
              bindingCode: 'budget-scanned-bytes',
            };
          }
          // 送匹配前整文件脱敏（design §3.4「脱敏完成后交隔离匹配器」）：单文件目标的
          // 整份脱敏失败＝整次调用失败（与 read_file「任何页不返回，只回占位说明」同口径），
          // 不回退「先匹配原文、后遮蔽命中」的旧序。
          const safeSingle = await redactGrepContent(content, ctx, state, signal);
          if (safeSingle.ok !== true) {
            return {
              text: t('tool.grepRedactionFailed', { code: safeSingle.code }),
              isError: true,
              denied: false,
              bindingCode: 'redaction-failed',
            };
          }
          // 命中前缀的路径同清单脱敏：路径中的秘密不因末端 preRedacted 豁免外送；
          // 单文件面路径脱敏失败与正文失败同口径（整次失败，不回退原路径组装）——文案
          // 指明失败面在路径（与正文失败区分，docs/issues.md 文案混称项）。
          const safePath = await redactGrepPath(target, ctx, signal);
          if (safePath.ok !== true) {
            return {
              text: t('tool.grepPathRedactionFailed', { code: safePath.code }),
              isError: true,
              denied: false,
              bindingCode: 'redaction-failed',
            };
          }
          single = { abs: safePath.text, content: safeSingle.text };
        }
      } finally {
        await bound.handle.close();
      }
      candidates = single === null ? [] : [{ rel: '', abs: target }];
    } else {
      const raw = [];
      const walkResult = await walk(target, WALK_MAX_DIRS, (child, entry) => {
        if (signal?.aborted === true) return false;
        if (!entry.isFile()) return true;
        if (raw.length >= GREP_MAX_RAW_CANDIDATES) {
          rawCapped = true;
          return false;
        }
        // 候选预扣（design §3.4/§3.6 批协议，与 glob 同口径）：每收集一个候选预扣
        // fileCandidates 1，预扣被拒即停止收集（部分结果）；批毕按实际收集数结清。
        const grant = reserveBudget(ctx, 'fileCandidates', 1);
        if (grant.ok !== true) {
          candidatesBudgetHit = true;
          return false;
        }
        raw.push({ rel: relative(target, child).split(sep).join('/'), abs: child });
        return true;
      }, ctx);
      settleBudget(ctx, 'fileCandidates', raw.length);
      // walk 停止的三种来源，单次调用只有一个停止出口：信号取消与原始候选收集上限都经
      // visit 返回 false 立即返回（rawCapped 置位即返回，不会再停于目录数预算出口），
      // 目录数预算由 scanned 达到 WALK_MAX_DIRS 触发——预算外的目录未搜索，静默省略会让
      // 空结果被误读为完整无匹配，尾部以 tool.walkLimit 说明；rawCapped 的不完整由
      // grepTruncated 说明。账本到界（目录／候选）同样经 visit 返回 false 停止，walkLimit
      // 说明覆盖两源，稳定码（budget-directories／budget-file-candidates）随审计行可观测。
      // 取消也置 stopped，但取消在拼尾部前已按错误文本结算返回，
      // 本标记不会被消费。单文件目标不走 walk，标记恒为假。
      walkBudgetStopped = walkResult.budgetStopped === true;
      walkBudgetHit = walkResult.stopped && !rawCapped;
      walkSettleExceeded = walkResult.settleExceeded;
      candidates = [];
      for (const file of raw) {
        if (signal?.aborted === true) break;
        const verdict = await checkDenied(file.abs, ctx.rootDir);
        if (!verdict.denied) candidates.push({ rel: file.rel, abs: file.abs, verdict });
      }
    }
    if (signal?.aborted === true) return { text: t('tool.cancelled'), isError: true, denied: false };
    // 遍历中结清越界（枚举名字节实际超限）：整次调用按 exhausted 失败回喂，不回裁成
    // 成功页（design §3.4 反例矩阵）。
    if (walkSettleExceeded !== undefined) {
      return {
        text: t('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' })
          + t('tool.budgetSettleExceeded', {
            actual: walkSettleExceeded.used,
            limit: walkSettleExceeded.limit,
            unit: ctx.lang === 'en' ? 'bytes' : '字节',
          }),
        isError: true,
        denied: false,
        bindingCode: 'budget-scanned-bytes',
      };
    }
    // 会话式分发（design §3.4）：init 携带候选与模式，工作者回 kept 计划；主线程
    // 逐 kept 候选绑定读取（打开判定一的真实路径→重判→身份核验→句柄读取）并按回执逐文件
    // 发送（在飞窗口 1），命中满额即停发剩余候选；skippedLarge／skippedUnverified 在主线程
    // 计数，skippedLong 与 capped 由工作者回传，主线程只拼结果尾部说明。会话不按候选数
    // 短路：零候选（空目录／全被拒止／单文件超界）也派发，模式编译检查因此在工作者内
    // 恒定执行，非法 pattern 不会因「恰好没东西可搜」被误报为无匹配。
    let hits = [];
    let skippedLong = 0;
    let sessionCapped = false;
    let patternRejected = false;
    {
      const sessionResult = await runRegexSession(
        {
          kind: 'grep-init',
          pattern: args.pattern,
          filterSource: filter !== undefined && !info.isFile() ? filter.source : undefined,
          candidates: candidates.map((item) => ({ rel: item.rel, abs: item.abs })),
          maxMatches,
          maxCandidates: GREP_MAX_CANDIDATES,
          maxLineChars: GREP_MAX_LINE_CHARS,
        },
        async (plan, exchange) => {
          sessionCapped = plan.capped;
          if (plan.compileFailed === true) {
            // 模式编译失败（工作者侧、稳定标记）：不发送任何文件即收尾，外层按模式错误回喂。
            patternRejected = true;
            exchange.end();
            return;
          }
          if (single !== null) {
            // 单文件：绑定与读取已在会话前完成，直接作为唯一文件送匹配。
            await exchange.sendFile({ kind: 'grep-file', index: 0, abs: single.abs, content: single.content });
            exchange.end();
            return;
          }
          // kept 候选路径前置批量脱敏（大目录可用性）：全部候选路径合并为一次批量作业
          //（redactAll 按字节自动切块），替代逐候选派发——隔离作业数回到基线量级（正文
          // 逐候选＋路径一批）；单条目失败仍按跳过计数处置（循环内逐条目回查）。会话交换
          // 面随入参传入：批次与逐条目重发前核父会话存活（docs/issues.md 超时重派项）。
          const pathEntries = [];
          for (const item of plan.kept) {
            const source = candidates[item.index];
            if (source?.abs !== undefined) pathEntries.push({ id: item.index, abs: source.abs });
          }
          const safePaths = await redactGrepPaths(pathEntries, ctx, signal, exchange);
          for (const item of plan.kept) {
            if (!exchange.isOpen()) return;
            // 到点守卫：单工具调用截止已过即停止新增候选工作（读取／脱敏派发），已并账
            // 进度由会话自身到期结算承接（docs/issues.md 超时重派项——超时后不再新增）。
            if (Date.now() >= ctx.deadlineAt) return;
            const source = candidates[item.index];
            if (source === undefined) continue;
            let bound;
            try {
              bound = await openVerified(source.abs, source.verdict, ctx.rootDir);
            } catch {
              continue; // open 失败（消失/权限）按跳过处理，不中断其余候选（沿用现状口径）。
            }
            if (bound.kind === 'denied') continue; // 判定二命中：静默剔除（现状口径）。
            if (bound.kind === 'unverified') {
              skippedUnverified += 1; // 核验失败先于大小上限：不重复计 skippedLarge（design §4.2）。
              continue;
            }
            try {
              if (bound.info.size > GREP_MAX_FILE_BYTES) {
                skippedLarge += 1;
                continue;
              }
              // 逐候选读取批协议（design §3.4/§3.6）：读取前按句柄尺寸预扣扫描字节，预扣
              // 被拒＝停止读取（部分结果＋说明项）；读毕按实际结清，间隙增长越界按失败回喂。
              const grant = reserveBudget(ctx, 'scannedBytes', bound.info.size);
              if (grant.ok !== true) {
                readBudgetStop = true;
                break;
              }
              const content = await bound.handle.readFile({ encoding: 'utf8' });
              const settled = settleBudget(ctx, 'scannedBytes', Buffer.byteLength(content, 'utf8'));
              if (settled.ok !== true) {
                readSettleExceeded = settled;
                break;
              }
              // 送匹配前整文件脱敏（design §3.4）：逐候选整份脱敏失败→该文件不参与匹配，
              // 按跳过计数并入尾部说明后继续（与超大文件／超长行「跳过后继续并报告跳过数」
              // 同族），不外送原文、不中断其余候选。
              const safe = await redactGrepContent(content, ctx, state, signal);
              if (safe.ok !== true) {
                skippedRedaction += 1;
                continue;
              }
              // 命中前缀的路径同清单脱敏（前置批量作业的结果）：条目失败按跳过计数处置
              //（不外送原路径，不中断其余候选）——与正文脱敏失败同族。
              const safeItemPath = safePaths.get(item.index);
              if (safeItemPath?.ok !== true) {
                skippedRedaction += 1;
                continue;
              }
              if (!exchange.isOpen()) return;
              const receipt = await exchange.sendFile({ kind: 'grep-file', index: item.index, abs: safeItemPath.text, content: safe.text });
              if (receipt !== undefined && receipt.hitsTotal >= maxMatches) break; // 满额停发（design §4.2）。
            } finally {
              await bound.handle.close();
            }
          }
          exchange.end();
        },
        ctx.toolTimeoutMs,
        signal,
        correlationOf(ctx, 'readonly-tool'),
      );
      if (sessionResult.ok !== true) {
        return sessionResult.kind === 'timeout'
          ? { text: t('tool.timeout', { ms: ctx.toolTimeoutMs }), isError: true, denied: false }
          : sessionResult.kind === 'cancelled'
            ? { text: t('tool.cancelled'), isError: true, denied: false }
            : { text: t('tool.workerFail', { error: sessionResult.message }), isError: true, denied: false };
      }
      hits = sessionResult.hits;
      skippedLong = sessionResult.skippedLong;
      if (patternRejected) {
        // 模式编译失败是模型参数错误，回喂稳定码错误文本（工作者不外带异常细节），不静默
        // 按无匹配处理。
        return { text: t('tool.regexFail', { error: 'E_GREP_PATTERN_COMPILE' }), isError: true, denied: false };
      }
    }
    // 逐候选读取中结清越界（间隙增长实际超限）：整次调用按 exhausted 失败回喂（design
    // §3.4 反例矩阵）；预扣被拒的读取停止是部分结果，经尾部说明与稳定码可观测。
    if (readSettleExceeded !== undefined) {
      return {
        text: t('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' })
          + t('tool.budgetSettleExceeded', {
            actual: readSettleExceeded.used,
            limit: readSettleExceeded.limit,
            unit: ctx.lang === 'en' ? 'bytes' : '字节',
          }),
        isError: true,
        denied: false,
        bindingCode: 'budget-scanned-bytes',
      };
    }
    // 尾部说明拼接与绑定执行面共用同一装配（grepSuffixOf），两执行面的口径不漂移。
    const suffix = grepSuffixOf(t, {
      hits,
      maxMatches,
      skippedLarge,
      skippedUnverified,
      skippedRedaction,
      skippedLong,
      sessionCapped,
      rawCapped,
      walkBudgetHit,
      readBudgetStop,
    });
    // 部分不完整的结构化计数：目录形态下各跳过族计数随结果透传（>0 才记），
    // 审计行与摘要投影据此保留「部分候选未搜索」的状态，不把部分结果伪装成完整成功。
    const skippedTotal = skippedLarge + skippedUnverified + skippedRedaction + skippedLong;
    return {
      text: `${hits.join('\n')}${suffix}`,
      isError: false,
      denied: false,
      // 命中行已取自整文件脱敏后的正文（design §3.4 送匹配前脱敏）：包装层不再对结果
      // 重复脱敏（与 read_file 的 preRedacted 同口径）。
      preRedacted: true,
      ...(skippedTotal > 0
        ? {
          skips: {
            ...(skippedLarge > 0 ? { large: skippedLarge } : {}),
            ...(skippedUnverified > 0 ? { unverified: skippedUnverified } : {}),
            ...(skippedRedaction > 0 ? { redaction: skippedRedaction } : {}),
            ...(skippedLong > 0 ? { long: skippedLong } : {}),
          },
          ...(skippedRedaction > 0 ? { redactionSkipped: skippedRedaction } : {}),
        }
        : {}),
      // 账本到界的不完整来源按稳定码随审计行可观测（budget-directories／budget-file-candidates／budget-scanned-bytes）。
      ...(walkBudgetStopped ? { bindingCode: 'budget-directories' } : {}),
      ...(candidatesBudgetHit ? { bindingCode: 'budget-file-candidates' } : {}),
      ...(readBudgetStop ? { bindingCode: 'budget-scanned-bytes' } : {}),
    };
  }

  // ── 受限读绑定执行面（ctx.localEvidence 在场；design §3.4「范围／路径／读取对象」）──
  // 四个工具的取证读取全部经本地取证读取会话映射为「授权根内相对打开」：字面拒止先行
  // （deniedLiteral——DSH 数据根围栏＋敏感名称清单，与 fs 面同一清单源），授权判定由
  // 会话的根集合承担（跨根＝path-escape），句柄与身份核验由绑定层承担（reparse 逐段拒
  // 绝、目录身份＝设备路径＋段链）。node:fs 不参与本面的一切取证读取。
  // 根级敏感围栏（根围栏判据）：授权根（含用户配置的额外目录——不豁免）的实际路径或句柄
  // 设备路径命中 DSH 敏感根即该根不可用，按 root-rejected 强制拒绝。目标级比对按终句柄
  // 观测执行：每次打开后比对 identity.finalDevicePath（本次终句柄的实测终路径，每终句柄
  // 一次）——观测失败按 path-observation-unavailable 保守拒止，见模块头「根与目标的
  // 敏感根围栏」段。

  /**
   * 根围栏 memo（请求内一次）：会话就绪后按根快照计算敏感命中根集合与围栏形态。
   * 会话不就绪或根快照缺席 → null——后续打开路径按既有稳定码回喂，围栏不抢答；
   * 就绪失败对会话是终态（ensure 单例），null 结果随请求状态 memo。
   * @param {object} session - 本地取证读取会话。
   * @param {{rootFence: object | null | undefined}} state - 请求内状态。
   * @returns {Promise<{rejectedRootKeys: Set<string>, win32Fences: Set<string>, ntFences: Set<string>} | null>}
   *   围栏；null＝本次请求不可得。
   */
  async function rootFenceOf(session, state) {
    if (state.rootFence !== undefined) return state.rootFence;
    let fence = null;
    try {
      const ensured = await session.ensure();
      if (ensured.status === 'ready' && Array.isArray(ensured.roots)) {
        fence = await computeRootFence(
          ensured.roots,
          dshHomeOf,
          resolveActualPath,
          typeof session.dosDeviceTargets === 'function'
            ? (drive) => session.dosDeviceTargets(drive)
            : null,
        );
      }
    } catch {
      fence = null; // 计算故障不阻断工具面（打开路径仍按绑定层稳定码回喂），也不冒充无敏感根。
    }
    state.rootFence = fence;
    return fence;
  }

  /**
   * root-rejected 拒绝结果（稳定码随 deniedDsh 的 reason 位携带，deniedReason／审计同源）。
   * @param {(key: string, params?: object) => string} t - 语言取词器。
   * @param {string} raw - 模型给出的原始路径（回显用）。
   * @returns {object} 错误结果。
   */
  function rootRejectedResult(t, raw) {
    return {
      text: t('tool.deniedDsh', { path: raw, reason: 'root-rejected' }),
      isError: true,
      denied: true,
      deniedReason: 'root-rejected',
    };
  }

  /**
   * 根围栏判定（绑定面四工具共用，根围栏判据）：目标映射到的授权根若命中敏感围栏，按
   * root-rejected 强制拒绝——授权根路径中间的联结点把根实际指向敏感根、或根本身在
   * 敏感根之内，都属命中形态；用户配置的额外目录不豁免。会话未就绪或映射失败
   * （跨根 path-escape／root-changed）不在此抢答，交由既有打开路径回喂对应稳定码。
   * @param {object} session - 本地取证读取会话。
   * @param {string} absolutePath - 已解析的目标绝对路径。
   * @param {{rootFence: object | null | undefined}} state - 请求内状态。
   * @param {(key: string, params?: object) => string} t - 语言取词器。
   * @param {string} raw - 模型给出的原始路径（回显用）。
   * @returns {Promise<object | undefined>} 拒绝结果；undefined＝放行。
   */
  async function rootRejectGate(session, absolutePath, state, t, raw) {
    let fence = state.rootFence;
    if (fence === undefined) {
      try {
        await session.assertReady(); // 就绪失败不在此抢答（打开路径回喂原稳定码）。
        fence = await rootFenceOf(session, state); // ensure 已 memo，二次调用零开销。
      } catch {
        return undefined;
      }
    }
    if (fence === null || fence === undefined) return undefined;
    let mapped;
    try {
      mapped = session.mapPath(absolutePath);
    } catch {
      return undefined;
    }
    if (mapped.ok !== true) return undefined;
    if (fence.rejectedRootKeys.has(lowerPathKey(mapped.rootPath))) return rootRejectedResult(t, raw);
    return undefined;
  }

  /**
   * 字面拒止判定（绑定面共用入口）：剥流后缀后按字面形态查围栏与名称清单——这只是
   * 第一道。授权根内经联结点／重解析落位不由字面判定覆盖：绑定层逐段相对打开拒绝
   * reparse 终段（不可核验），中间联结点的实际落位由终句柄观测比对补判——围栏
   * （devicePathRejected）与通用敏感名清单（终柄敏感名）在观测最终路径上并列执行；
   * 围栏只在围栏根自身做 realpath（拒绝方向，不授予读取资格）。
   * @param {string} resolved - 已解析的绝对路径。
   * @returns {Promise<{denied: boolean, reason?: string}>} 判定结果。
   */
  async function deniedLiteral(resolved) {
    const stripped = stripAlternateStream(resolved);
    // DSH 数据根围栏先于名称清单——home 前缀内的拒止自动覆盖（与 checkDenied 同序）。
    const fence = await dshHomeVerdict(stripped, stripped, dshHomeOf);
    if (fence.denied) return { denied: true, reason: fence.reason };
    const verdict = isDeniedPath(stripped);
    return verdict.denied ? { denied: true, reason: verdict.reason } : { denied: false };
  }

  /**
   * 解析并校验目标路径（绑定面）；命中拒止清单直接返回错误结果，未命中返回解析后的
   * 绝对路径（授权 containment 判定交给会话的 mapPath／打开协议）。
   * @param {unknown} raw - 原始路径。
   * @param {{lang: string, rootDir: string}} ctx - 生效上下文。
   * @param {string} [denyKey] - 拒止文案键（read/list/grep 各自口径）。
   * @returns {Promise<{path?: string, denied: boolean, result?: object}>} 解析结果。
   */
  async function guardBound(raw, ctx, denyKey = 'tool.deniedRead') {
    const t = (key, params) => T(key, params, ctx.lang);
    if (typeof raw !== 'string' || raw.length === 0) {
      return { denied: false, result: { text: t('tool.missingPath'), isError: true, denied: false } };
    }
    const cwdUnavailable = cwdGate(raw, ctx);
    if (cwdUnavailable !== undefined) return { denied: false, result: cwdUnavailable };
    const resolved = resolveTarget(raw, ctx.rootDir);
    const verdict = await deniedLiteral(resolved);
    if (verdict.denied) {
      return {
        denied: true,
        result: {
          text: t(verdict.reason === 'dsh-home' ? 'tool.deniedDsh' : denyKey, { path: raw, reason: verdict.reason }),
          isError: true,
          denied: true,
          deniedReason: verdict.reason,
        },
      };
    }
    return { path: resolved, denied: false };
  }

  /**
   * read_file（绑定面）：字面拒止→授权根内相对打开（绑定层在取得句柄前再判一次名称
   * 清单）→同句柄读取。目录终段由绑定打开拒绝（not-a-directory），reparse 终段不可
   * 核验（unverified 同 fs 面口径）；会话级失败与跨根失败按闭集码稳定回喂。
   */
  /**
   * 绑定面入口判定（cwd 判定→根围栏判定，四工具共用）：相对目标无已核实执行目录按
   * cwd-unavailable 回喂；目标映射的授权根命中敏感围栏按 root-rejected
   * 强制拒绝（根围栏判据）——先于字面拒止清单：命中的根本身不可用，root-rejected 比
   * dsh-home／basename 更准确地描述「授权无效」这一层（敏感根内的直接根、经联结点
   * 指向敏感根的额外目录同为此形态）。会话未就绪或映射失败不抢答（打开路径回喂
   * 原稳定码）。
   * @param {unknown} raw - 模型给出的原始路径。
   * @param {{rootDir: string | null, lang: string}} ctx - 生效上下文。
   * @param {object} session - 本地取证读取会话。
   * @param {{rootFence: object | null | undefined}} state - 请求内状态。
   * @param {(key: string, params?: object) => string} t - 语言取词器。
   * @returns {Promise<{result?: object, pathText?: string}>} 拒绝结果或解析出的绝对路径。
   */
  async function boundEntryGate(raw, ctx, session, state, t) {
    if (typeof raw !== 'string' || raw.length === 0) return {};
    const cwdUnavailable = cwdGate(raw, ctx);
    if (cwdUnavailable !== undefined) return { result: cwdUnavailable };
    const pathText = resolveTarget(raw, ctx.rootDir);
    const rejected = await rootRejectGate(session, pathText, state, t, raw);
    if (rejected !== undefined) return { result: rejected };
    return { pathText };
  }

  /**
   * read_file（绑定面）：入口判定（cwd／根围栏）→字面拒止→授权根内相对打开（绑定层在
   * 取得句柄前再判一次名称清单）→目标级终句柄观测比对（identity.finalDevicePath）→
   * 整文件读入＋整文件脱敏后按页切分。目录终段由绑定打开拒绝（not-a-directory），
   * reparse 终段不可核验（unverified 同 fs 面口径）；会话级失败与跨根失败按闭集码稳定回喂。
   */
  async function runReadFileBound(args, ctx, state, signal) {
    const t = (key, params) => T(key, params, ctx.lang);
    const session = ctx.localEvidence;
    const gated = await boundEntryGate(args.path, ctx, session, state, t);
    const guarded = gated.result !== undefined
      ? gated
      : await guardBound(gated.pathText ?? args.path, ctx);
    if (guarded.result !== undefined) return guarded.result;
    const offset = Number.isFinite(args.offset) && args.offset >= 0 ? Math.floor(args.offset) : 0;
    const explicitLimit = Number.isFinite(args.limit) && args.limit > 0;
    const limit = explicitLimit ? Math.min(Math.floor(args.limit), READ_MAX_BYTES) : READ_MAX_BYTES;
    let opened;
    try {
      opened = await session.openFile(guarded.path);
    } catch (error) {
      // 中性类型错误：not-a-directory 无法区分「终段是目录」与「中间段是文件」
      // ——不指称目标类型、不建议 list_dir（fstat 已确证终段为目录的 fs 面才建议）。
      if (error instanceof RestrictedReadError && error.code === 'not-a-directory') {
        return { text: t('tool.notFileNeutral', { path: args.path }), isError: true, denied: false };
      }
      if (error instanceof RestrictedReadError && error.code === 'reparse-refused') {
        return { text: t('tool.unverifiedPath', { path: args.path }), isError: true, denied: false, unverified: true };
      }
      return bindingFailureOf(t, error, args.path);
    }
    if (opened.status === 'denied') {
      // 防御性回显（guardBound 与绑定层同源判定，常态不可达）：按名称清单 reason 拒止。
      const verdict = isDeniedPath(stripAlternateStream(guarded.path));
      const reason = verdict.reason ?? 'denied';
      return { text: t('tool.deniedRead', { path: args.path, reason }), isError: true, denied: true, deniedReason: reason };
    }
    try {
      // 目标级终句柄观测比对（design §3.4「路径」段）：观测值落在敏感根 NT 围栏内 →
      // root-rejected（与根级命中同码）；观测失败（finalDevicePath 缺席）即无法证明
      // 终对象不在敏感根内 → path-observation-unavailable 保守拒止，不回退根级观测值
      // 或字面比对。
      const fence = await rootFenceOf(session, state);
      // 观测失败保守拒止无条件执行（design §3.4「路径」段：观测失败即按
      // path-observation-unavailable 拒止回喂）——不因围栏计算故障（fence=null）放行：
      // 围栏缺席时终柄敏感名判定同样无从执行，正文不外送。
      if (!finalObservationPresent(opened.identity)) return pathObservationUnavailableResult(t, args.path);
      if (fence !== null && devicePathRejected(opened.identity.finalDevicePath, fence.ntFences)) {
        return rootRejectedResult(t, args.path);
      }
      // 终柄路径并列过通用敏感名清单（终柄敏感名）：观测到的最终 NT 路径命中敏感名 → 与
      // 字面／解析路径命中同一稳定拒绝（同码同文案，不因经 junction 到达而放行）。
      const sensitiveFinal = isDeniedPath(opened.identity?.finalDevicePath ?? '');
      if (sensitiveFinal.denied) {
        const reason = sensitiveFinal.reason ?? 'denied';
        return { text: t('tool.deniedRead', { path: args.path, reason }), isError: true, denied: true, deniedReason: reason };
      }
      // 先整文件脱敏后分页：同句柄读尽整个文件、整体脱敏后才切页。缓存键与内容代次按
      // design §3.4「对象绑定」：对象身份＝已持有句柄上的文件 id（FileIdInformation 优先、
      // FileInternalInformation 回退），内容代次＝整读原文 SHA-256（读后组键）——同尺寸
      // 改写使哈希变化→代次变化→键变化（整读重建）；同名替换使文件 id 变化→按新对象整读
      // 重建，旧 token 引用时身份比对直接失效。文件 id 查询不可得的面：缓存键退化为路径
      // 身份＋内容哈希（正文正确性由哈希承接），不签发 localRef（登记降级）。
      const fileIdentity = opened.fileIdentity ?? null;
      const identityKey = fileIdentity !== null
        ? fileIdentity.key
        : opened.identity?.identityKey ?? `id:${opened.id}`;
      let generation = '';
      const whole = await redactedWholeOf({
        cacheKey: `nt|${identityKey}`,
        deriveCacheKey: (rawSha256) => {
          generation = rawSha256;
          return `nt|${identityKey}|${rawSha256}`;
        },
        sizeBytes: opened.sizeBytes,
        readWhole: () => readAllBound(session, opened.id),
        ctx,
        state,
        signal,
      });
      if (whole.kind === 'limit') {
        return {
          text: T('tool.readFileWholeLimit', { size: whole.size, max: READ_WHOLE_MAX_BYTES }, ctx.lang),
          isError: true,
          denied: false,
          bindingCode: 'whole-file-scan-limit',
        };
      }
      if (whole.kind === 'budget') {
        return {
          text: T('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' }, ctx.lang)
            + T('tool.budgetReserveRefused', {
              requested: whole.asked,
              remaining: whole.remaining,
              limit: whole.limit,
              unit: ctx.lang === 'en' ? 'bytes' : '字节',
            }, ctx.lang),
          isError: true,
          denied: false,
          bindingCode: 'budget-scanned-bytes',
        };
      }
      if (whole.kind === 'budget-exceeded') {
        return {
          text: T('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' }, ctx.lang)
            + T('tool.budgetSettleExceeded', {
              actual: whole.used ?? whole.actual,
              limit: whole.limit,
              unit: ctx.lang === 'en' ? 'bytes' : '字节',
            }, ctx.lang),
          isError: true,
          denied: false,
          bindingCode: 'budget-scanned-bytes',
        };
      }
      if (whole.kind === 'redaction-failed') {
        return {
          text: T('tool.readFileRedactionFailed', { code: whole.code }, ctx.lang),
          isError: true,
          denied: false,
          bindingCode: 'redaction-failed',
        };
      }
      // 分页读取是调用方的显式意图，不视为超限；截断按整文件脱敏结果的剩余量判定
      // （分页的切分对象是脱敏结果；清单为空时与按句柄尺寸判定的旧语义等价）。
      const hitCap = !explicitLimit || args.limit > READ_MAX_BYTES;
      const page = pageFromWhole(whole.buffer, offset, limit, hitCap);
      // 成功页签发请求内 local ref：绑定要素与脱敏缓存键同源（文件 id 身份＋整读 SHA-256
      // 代次＋整文件脱敏结果哈希）；获准根取 mapPath 的授权根（openFile 已成功＝根集合
      // 已装配，mapPath 同步可得；映射失败按保守标记，不阻断签发——校验侧的根一致性复核
      // 按条目拒绝）。文件 id 查询不可得（fileIdentity 为 null）不签发：该面无对象身份可
      // 绑，designated 关联按未签发拒绝（design §3.4 登记降级）。contentSha1＝整读原文
      // SHA-1（固定读法，与宿主 change digest 同算法）——内容对应比对基准。
      let rootPath = 'nt:unmapped';
      try {
        const mapped = session.mapPath(guarded.path);
        if (mapped.ok === true) rootPath = mapped.rootPath;
      } catch { /* 防御：签发时映射异常按保守标记记录 */ }
      const localRef = fileIdentity === null ? null : issueLocalRef(state, {
        face: 'nt',
        identityKey,
        generation,
        rootPath,
        cacheKey: `nt|${identityKey}|${generation}`,
        path: guarded.path,
        whole: whole.buffer,
        contentSha1: whole.rawSha1,
      });
      if (localRef === null) {
        return {
          text: page.text + page.suffix,
          isError: false,
          denied: false,
          preRedacted: true,
          wholeMeter: { bytes: whole.buffer.length, cache: whole.cache },
        };
      }
      return {
        text: withLocalRef(`${page.text}${page.suffix}`, localRef),
        isError: false,
        denied: false,
        preRedacted: true,
        wholeMeter: { bytes: whole.buffer.length, cache: whole.cache },
        localRef,
      };
    } finally {
      await session.close(opened.id).catch(() => {});
    }
  }

  /**
   * list_dir（绑定面）：入口判定（cwd／根围栏）→字面拒止→目录经授权根内相对打开，枚举凭
   * 同一句柄续读（绑定层分页不丢条目）；恰满 200 条时以零消费探测区分「未枚举完」与
   * 「恰好 200」，标记只在确认有余量时给出。目录打开不做基名拒止——列名可见不算读正文
   * （与绑定层同口径）。
   */
  async function runListDirBound(args, ctx, state) {
    const t = (key, params) => T(key, params, ctx.lang);
    const session = ctx.localEvidence;
    const gated = await boundEntryGate(args.path, ctx, session, state, t);
    const guarded = gated.result !== undefined
      ? gated
      : await guardBound(gated.pathText ?? args.path, ctx, 'tool.deniedList');
    if (guarded.result !== undefined) return guarded.result;
    let dir;
    try {
      dir = await session.openDir(guarded.path);
    } catch (error) {
      return bindingFailureOf(t, error, args.path);
    }
    try {
      // 目标级终句柄观测比对（design §3.4「路径」段）：观测值落在敏感根 NT 围栏内 →
      // root-rejected；观测失败 → path-observation-unavailable 保守拒止。空段链（根
      // 自身枚举）的 identity.finalDevicePath 是该次枚举的重观测值——根被移动进敏感根
      // 后按此处命中，不复用注册观测值。
      const fence = await rootFenceOf(session, state);
      // 观测失败保守拒止无条件执行（同 read 口径：围栏计算故障不放行，design §3.4）。
      if (!finalObservationPresent(dir.identity)) return pathObservationUnavailableResult(t, args.path);
      if (fence !== null && devicePathRejected(dir.identity.finalDevicePath, fence.ntFences)) {
        return rootRejectedResult(t, args.path);
      }
      // 终柄路径并列过通用敏感名清单（终柄敏感名）：同 read 口径，观测最终路径命中敏感名
      // → 同一稳定拒绝（同码同文案）。
      const sensitiveFinal = isDeniedPath(dir.identity?.finalDevicePath ?? '');
      if (sensitiveFinal.denied) {
        const reason = sensitiveFinal.reason ?? 'denied';
        return { text: t('tool.deniedList', { path: args.path, reason }), isError: true, denied: true, deniedReason: reason };
      }
      // 目录枚举批协议（design §3.4/§3.6，与 fs 面同口径）：首批被拒＝零进展按 exhausted
      // 回喂；批毕按实际结清（含截断探测那一条的名字字节），结清越界按 exhausted 失败回喂。
      const dirGrant = reserveBudget(ctx, 'directories', 1);
      if (dirGrant.ok !== true) {
        return {
          text: t('tool.budgetExhausted', { item: 'evidence.maxDirectories' })
            + t('tool.budgetReserveRefused', {
              requested: dirGrant.asked,
              remaining: dirGrant.remaining,
              limit: dirGrant.limit,
              unit: ctx.lang === 'en' ? 'entries' : '个',
            }),
          isError: true,
          denied: false,
          bindingCode: 'budget-directories',
        };
      }
      const enumGrant = reserveBudget(ctx, 'scannedBytes', ENUM_PAGE_RESERVE_ENTRIES * ENTRY_NAME_RESERVE_BYTES);
      if (enumGrant.ok !== true) {
        settleBudget(ctx, 'directories', 0); // 该批未开始：归还目录预扣。
        return {
          text: t('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' })
            + t('tool.budgetReserveRefused', {
              requested: enumGrant.asked,
              remaining: enumGrant.remaining,
              limit: enumGrant.limit,
              unit: ctx.lang === 'en' ? 'bytes' : '字节',
            }),
          isError: true,
          denied: false,
          bindingCode: 'budget-scanned-bytes',
        };
      }
      // 枚举批的结清纪律（design §3.4 批毕结清）：中途抛错（通道故障等）也按已收集量
      // 结清——不把估算预扣泄漏给同请求后续工具（与 fs 面、walk()／walkBound() 一致）。
      let actualNameBytes = 0;
      const collected = { lines: [], exhausted: false };
      let settledBytes = { ok: true };
      try {
        const page = await session.listMore(dir.id, LIST_MAX_ENTRIES);
        actualNameBytes = entryNameBytes(page.entries);
        collected.lines = page.entries.slice(0, LIST_MAX_ENTRIES).map((entry) => {
          const kind = entry.isReparsePoint ? 'link' : entry.isDirectory ? 'dir ' : 'file';
          return `${kind}\t${entry.name}`;
        });
        collected.exhausted = page.done === true;
        if (!collected.exhausted && page.entries.length >= LIST_MAX_ENTRIES) {
          // 单条探测：恰满 200 时 done=false 不区分「还有余量」与「恰好 200」——取一条
          // （不展示）把扫描推进到能判定的位置。工具无游标协议，首 200 条展示不受影响；
          // 未枚举完不谎报，恰好 200 不虚标。探测条目同批结清（估算含 201 条）。
          const probe = await session.listMore(dir.id, 1);
          actualNameBytes += entryNameBytes(probe.entries);
          collected.exhausted = probe.done === true;
        }
      } finally {
        settledBytes = settleBudget(ctx, 'scannedBytes', actualNameBytes);
        settleBudget(ctx, 'directories', 1);
      }
      if (settledBytes.ok !== true) {
        return {
          text: t('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' })
            + t('tool.budgetSettleExceeded', {
              actual: settledBytes.used,
              limit: settledBytes.limit,
              unit: ctx.lang === 'en' ? 'bytes' : '字节',
            }),
          isError: true,
          denied: false,
          bindingCode: 'budget-scanned-bytes',
        };
      }
      if (!collected.exhausted) {
        collected.lines.push(`<truncated omitted_approx_tokens="0" />${t('tool.truncatedDirMore', { n: collected.lines.length })}`);
      }
      return { text: collected.lines.join('\n'), isError: false, denied: false };
    } finally {
      await session.close(dir.id).catch(() => {});
    }
  }

  /** 基准目录在授权根内的先行判定（glob／grep 目录形态共用）：边界失败必须显式回喂——
   *  空结果会被模型误读为「完整无匹配」，不能静默吞掉 path-escape／root-changed。 */
  async function assertBaseMapped(session, base, t, rawForEcho) {
    try {
      await session.assertReady();
      const mapped = session.mapPath(base);
      if (mapped.ok !== true) throw new RestrictedReadError(mapped.code, base);
      return undefined;
    } catch (error) {
      return bindingFailureOf(t, error, rawForEcho);
    }
  }

  /** glob（绑定面）：遍历经绑定句柄（reparse 目录不进入、reparse 条目不收集），匹配式
   *  仍在工作者线程执行；匹配结果呈现前逐条过字面拒止清单（列出凭据文件名也是外泄）。 */
  async function runGlobBound(args, signal, ctx, state) {
    const t = (key, params) => T(key, params, ctx.lang);
    if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
      return { text: t('tool.missingPattern'), isError: true, denied: false };
    }
    const session = ctx.localEvidence;
    const base = resolveTarget(args.cwd, ctx.rootDir);
    if (base === null) {
      // 基准缺失（args.cwd 相对或缺省，且本次没有已核实执行目录）：cwd-unavailable。
      return {
        text: T('tool.cwdUnavailable', { path: args.cwd ?? '.' }, ctx.lang),
        isError: true,
        denied: false,
        bindingCode: 'cwd-unavailable',
      };
    }
    // 根围栏判定（根围栏判据）：遍历基准的授权根命中敏感围栏 → root-rejected（先于字面拒止）。
    const rootRejected = await rootRejectGate(session, base, state, t, args.cwd ?? base);
    if (rootRejected !== undefined) return rootRejected;
    const baseGuard = await guardBound(base, ctx, 'tool.deniedList');
    if (baseGuard.result !== undefined) return baseGuard.result;
    const boundary = await assertBaseMapped(session, base, t, args.cwd ?? base);
    if (boundary !== undefined) return boundary;
    const matcher = globToRegExp(args.pattern);
    const paths = [];
    let candidatesBudgetHit = false;
    // 目标级终句柄观测比对的围栏形态（design §3.4「路径」段）：glob 遍历内的目录经
    // walkBound 比对终句柄观测——命中或观测失败即跳过不枚举（计数可观测）。
    const targetFence = await rootFenceOf(session, state);
    const walkResult = await walkBound(session, base, WALK_MAX_DIRS, (child, entry) => {
      if (signal?.aborted === true) return false;
      if (entry.isDirectory || entry.isReparsePoint) return true;
      if (paths.length >= GLOB_MAX_RAW_PATHS) return false;
      // 候选预扣（design §3.4/§3.6 批协议，与 fs 面同口径）：每收集一个候选预扣
      // fileCandidates 1，预扣被拒即停止收集（部分结果）；批毕按实际收集数结清。
      const grant = reserveBudget(ctx, 'fileCandidates', 1);
      if (grant.ok !== true) {
        candidatesBudgetHit = true;
        return false;
      }
      paths.push({ rel: child.slice(base.length).replace(/^\\+/u, '').split(sep).join('/'), abs: child });
      return true;
    }, ctx, targetFence);
    settleBudget(ctx, 'fileCandidates', paths.length);
    const fenceSkipped = walkResult.skippedFenced ?? 0;
    if (signal?.aborted === true) return { text: t('tool.cancelled'), isError: true, denied: false };
    // 遍历中结清越界（枚举名字节实际超限）：整次调用按 exhausted 失败回喂，不回裁成
    // 成功页（design §3.4 反例矩阵，与 fs 面同口径）。
    if (walkResult.settleExceeded !== undefined) {
      return {
        text: t('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' })
          + t('tool.budgetSettleExceeded', {
            actual: walkResult.settleExceeded.used,
            limit: walkResult.settleExceeded.limit,
            unit: ctx.lang === 'en' ? 'bytes' : '字节',
          }),
        isError: true,
        denied: false,
        bindingCode: 'budget-scanned-bytes',
      };
    }
    const workerResult = await runInRegexWorker(
      { kind: 'glob', matcherSource: matcher.source, paths, maxMatches: GLOB_MAX_ENTRIES * 2 },
      ctx.toolTimeoutMs,
      signal,
      correlationOf(ctx, 'readonly-tool'),
    );
    if (workerResult.ok !== true) {
      return workerResult.kind === 'timeout'
        ? { text: t('tool.timeout', { ms: ctx.toolTimeoutMs }), isError: true, denied: false }
        : workerResult.kind === 'cancelled'
          ? { text: t('tool.cancelled'), isError: true, denied: false }
          : { text: t('tool.workerFail', { error: workerResult.message }), isError: true, denied: false };
    }
    const matches = [];
    for (const item of workerResult.matched) {
      if (matches.length >= GLOB_MAX_ENTRIES) break;
      // 呈现层字面判定（终句柄名称拒止同判注）：遍历侧 walkBound 已按终句柄观测跳过敏感名目录（其
      // 下文件不进 matched），此处字面判定是呈现前的最后一道过滤；经别名落到敏感名的
      // 候选由遍历侧承接，不在呈现层重复观测。
      const verdict = await deniedLiteral(item.abs);
      if (verdict.denied) continue;
      matches.push(item.abs);
    }
    const suffix = matches.length >= GLOB_MAX_ENTRIES
      ? `\n${t('tool.firstNEntries', { n: GLOB_MAX_ENTRIES })}`
      : walkResult.stopped
        ? `\n${t('tool.walkLimit')}`
        : '';
    return {
      text: `${matches.join('\n')}${suffix}`,
      isError: false,
      denied: false,
      ...(walkResult.budgetStopped === true ? { bindingCode: 'budget-directories' } : {}),
      ...(candidatesBudgetHit ? { bindingCode: 'budget-file-candidates' } : {}),
      ...(fenceSkipped > 0 ? { fenceSkip: fenceSkipped } : {}),
    };
  }

  /** grep（绑定面）：候选收集经绑定遍历、逐文件内容经绑定句柄分页读取（reparse 终段
   *  按不可核验计入 skippedUnverified）；正则会话与 fs 面同构（工作者线程执行匹配）。 */
  async function runGrepBound(args, signal, ctx, state) {
    const t = (key, params) => T(key, params, ctx.lang);
    if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
      return { text: t('tool.missingPattern'), isError: true, denied: false };
    }
    const unsafe = assertSafePattern(args.pattern);
    if (unsafe !== undefined) {
      return { text: t('tool.unsafePattern', { reason: unsafePatternReason(t, unsafe) }), isError: true, denied: false };
    }
    const maxMatches = Number.isFinite(args.maxMatches) && args.maxMatches > 0
      ? Math.min(Math.floor(args.maxMatches), GREP_MAX_MATCHES)
      : GREP_MAX_MATCHES;
    const session = ctx.localEvidence;
    const gated = await boundEntryGate(args.path, ctx, session, state, t);
    const guarded = gated.result !== undefined
      ? gated
      : await guardBound(gated.pathText ?? args.path, ctx, 'tool.deniedGrep');
    if (guarded.result !== undefined) return guarded.result;
    const target = guarded.path;
    const filter = typeof args.glob === 'string' && args.glob.length > 0 ? globToRegExp(args.glob) : undefined;
    // 形态预分支不经 stat（stat 只作展示诊断，design §3.4）：绑定打开自身给出终段形态——
    // 文件开成功、目录报 not-a-directory、reparse 报 reparse-refused。
    let candidates = [];
    let rawCapped = false;
    let walkBudgetHit = false;
    let candidatesBudgetHit = false;
    let walkBudgetStopped = false;
    // 遍历中结清越界（walkBound 填入）：整次调用按 exhausted 失败回喂（下方统一出口）。
    let walkSettleExceeded;
    // 逐候选读取的预算停止／结清越界（kept 循环填入）：停止按部分结果、越界按失败。
    let readBudgetStop = false;
    let readSettleExceeded;
    let single = null;
    let skippedLarge = 0;
    let skippedUnverified = 0;
    let skippedRedaction = 0;
    let targetIsFile = false;
    let opened = null;
    // 终句柄观测剔除计数（观测失败类，design §3.4「路径」段）：逐候选观测失败的剔除与
    // walkBound 跳过的目录都计入（审计行可观测）；围栏命中类静默剔除不计数（与名称清单
    // 命中同口径）。
    let fenceSkipped = 0;
    // 目标级终句柄观测比对的围栏形态：根围栏 memo 已就绪（零额外打开），单文件终态、
    // 目录遍历（walkBound 经参数接收）与逐候选发送共用。
    const targetFence = await rootFenceOf(session, state);
    try {
      opened = await session.openFile(target);
    } catch (error) {
      if (error instanceof RestrictedReadError && error.code === 'not-a-directory') {
        opened = null;
      } else if (error instanceof RestrictedReadError && error.code === 'reparse-refused') {
        return { text: t('tool.unverifiedPath', { path: args.path }), isError: true, denied: false, unverified: true };
      } else {
        return bindingFailureOf(t, error, args.path);
      }
    }
    if (opened !== null && opened.status === 'denied') {
      const verdict = isDeniedPath(stripAlternateStream(target));
      const reason = verdict.reason ?? 'denied';
      return { text: t('tool.deniedGrep', { path: args.path, reason }), isError: true, denied: true, deniedReason: reason };
    }
    if (opened !== null) {
      targetIsFile = true;
      // 目标级终句柄观测比对（design §3.4「路径」段）：观测值落在敏感根 NT 围栏内 →
      // root-rejected；观测失败 → path-observation-unavailable 保守拒止，不读内容。
      // 观测失败保守拒止无条件执行（同 read/list 口径：围栏计算故障不放行，design §3.4）。
      if (!finalObservationPresent(opened.identity)) {
        await session.close(opened.id).catch(() => {});
        return pathObservationUnavailableResult(t, args.path);
      }
      if (targetFence !== null && devicePathRejected(opened.identity.finalDevicePath, targetFence.ntFences)) {
        await session.close(opened.id).catch(() => {});
        return rootRejectedResult(t, args.path);
      }
      // 终柄路径并列过通用敏感名清单（终柄敏感名）：同 read/list 口径，先关句柄再稳定拒绝。
      const sensitiveFinal = isDeniedPath(opened.identity?.finalDevicePath ?? '');
      if (sensitiveFinal.denied) {
        await session.close(opened.id).catch(() => {});
        const reason = sensitiveFinal.reason ?? 'denied';
        return { text: t('tool.deniedGrep', { path: args.path, reason }), isError: true, denied: true, deniedReason: reason };
      }
      // 单文件：句柄尺寸判界，内容经同句柄分页读尽（绑定读取 64 KiB/次）。
      try {
        if (opened.sizeBytes > GREP_MAX_FILE_BYTES) {
          skippedLarge = 1; // 单文件超阈值：计 skippedLarge、不读取，与 fs 面口径一致。
        } else {
          // 单文件批协议（design §3.4/§3.6，与 fs 面同口径）：读取前预扣候选 1 与扫描
          // 字节（句柄尺寸），预扣被拒＝零进展按 exhausted 失败回喂；读毕按实际结清。
          const candGrant = reserveBudget(ctx, 'fileCandidates', 1);
          const bytesGrant = reserveBudget(ctx, 'scannedBytes', opened.sizeBytes);
          if (candGrant.ok !== true || bytesGrant.ok !== true) {
            settleBudget(ctx, 'fileCandidates', 0);
            settleBudget(ctx, 'scannedBytes', 0);
            const refused = candGrant.ok !== true ? candGrant : bytesGrant;
            return {
              text: t('tool.budgetExhausted', { item: candGrant.ok !== true ? 'evidence.maxFileCandidates' : 'evidence.maxScannedBytes' })
                + t('tool.budgetReserveRefused', {
                  requested: refused.asked,
                  remaining: refused.remaining,
                  limit: refused.limit,
                  unit: ctx.lang === 'en' ? (candGrant.ok !== true ? 'entries' : 'bytes') : (candGrant.ok !== true ? '个' : '字节'),
                }),
              isError: true,
              denied: false,
              bindingCode: candGrant.ok !== true ? 'budget-file-candidates' : 'budget-scanned-bytes',
            };
          }
          const content = (await readAllBound(session, opened.id)).toString('utf8');
          const actualBytes = Buffer.byteLength(content, 'utf8');
          const settledBytes = settleBudget(ctx, 'scannedBytes', actualBytes);
          settleBudget(ctx, 'fileCandidates', 1);
          if (settledBytes.ok !== true) {
            return {
              text: t('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' })
                + t('tool.budgetSettleExceeded', {
                  actual: settledBytes.used,
                  limit: settledBytes.limit,
                  unit: ctx.lang === 'en' ? 'bytes' : '字节',
                }),
              isError: true,
              denied: false,
              bindingCode: 'budget-scanned-bytes',
            };
          }
          // 送匹配前整文件脱敏（design §3.4，与 fs 面单文件同口径）：整份脱敏失败＝整次
          // 调用失败（占位说明＋稳定码），不回退先匹配原文的旧序。
          const safeSingle = await redactGrepContent(content, ctx, state, signal);
          if (safeSingle.ok !== true) {
            return {
              text: t('tool.grepRedactionFailed', { code: safeSingle.code }),
              isError: true,
              denied: false,
              bindingCode: 'redaction-failed',
            };
          }
          // 命中前缀的路径同清单脱敏（与 fs 面单文件同口径）：路径中的秘密不因
          // 末端 preRedacted 豁免外送；失败与正文失败同口径（整次失败）——文案指明
          // 失败面在路径（与正文失败区分，docs/issues.md 文案混称项）。
          const safePath = await redactGrepPath(target, ctx, signal);
          if (safePath.ok !== true) {
            return {
              text: t('tool.grepPathRedactionFailed', { code: safePath.code }),
              isError: true,
              denied: false,
              bindingCode: 'redaction-failed',
            };
          }
          single = { abs: safePath.text, content: safeSingle.text };
        }
      } finally {
        await session.close(opened.id).catch(() => {});
      }
      candidates = single === null ? [] : [{ rel: '', abs: target }];
    } else {
      const boundary = await assertBaseMapped(session, target, t, args.path);
      if (boundary !== undefined) return boundary;
      const raw = [];
      // 目录遍历传入围栏（design §3.4「路径」段）：遍历内目录的终句柄观测命中或观测
      // 失败即跳过不枚举（计数随 walkResult.skippedFenced 透出）。
      const walkResult = await walkBound(session, target, WALK_MAX_DIRS, (child, entry) => {
        if (signal?.aborted === true) return false;
        if (entry.isDirectory || entry.isReparsePoint) return true;
        if (raw.length >= GREP_MAX_RAW_CANDIDATES) {
          rawCapped = true;
          return false;
        }
        // 候选预扣（design §3.4/§3.6 批协议，与 fs 面同口径）：每收集一个候选预扣
        // fileCandidates 1，预扣被拒即停止收集（部分结果）；批毕按实际收集数结清。
        const grant = reserveBudget(ctx, 'fileCandidates', 1);
        if (grant.ok !== true) {
          candidatesBudgetHit = true;
          return false;
        }
        raw.push({ rel: child.slice(target.length).replace(/^\\+/u, '').split(sep).join('/'), abs: child });
        return true;
      }, ctx, targetFence);
      settleBudget(ctx, 'fileCandidates', raw.length);
      walkBudgetStopped = walkResult.budgetStopped === true;
      walkBudgetHit = walkResult.stopped && !rawCapped;
      walkSettleExceeded = walkResult.settleExceeded;
      fenceSkipped += walkResult.skippedFenced ?? 0;
      candidates = [];
      for (const file of raw) {
        if (signal?.aborted === true) break;
        const verdict = await deniedLiteral(file.abs);
        if (!verdict.denied) candidates.push({ rel: file.rel, abs: file.abs });
      }
    }
    if (signal?.aborted === true) return { text: t('tool.cancelled'), isError: true, denied: false };
    // 遍历中结清越界（枚举名字节实际超限）：整次调用按 exhausted 失败回喂，不回裁成
    // 成功页（design §3.4 反例矩阵，与 fs 面同口径）。
    if (walkSettleExceeded !== undefined) {
      return {
        text: t('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' })
          + t('tool.budgetSettleExceeded', {
            actual: walkSettleExceeded.used,
            limit: walkSettleExceeded.limit,
            unit: ctx.lang === 'en' ? 'bytes' : '字节',
          }),
        isError: true,
        denied: false,
        bindingCode: 'budget-scanned-bytes',
      };
    }
    // 会话式分发（与 fs 面同构）：init 携带候选与模式，工作者回 kept 计划；主线程逐 kept
    // 候选经绑定句柄读取并按回执逐文件发送（在飞窗口 1），命中满额即停发剩余候选。
    let hits = [];
    let skippedLong = 0;
    let sessionCapped = false;
    let patternRejected = false;
    {
      const sessionResult = await runRegexSession(
        {
          kind: 'grep-init',
          pattern: args.pattern,
          filterSource: filter !== undefined && !targetIsFile ? filter.source : undefined,
          candidates: candidates.map((item) => ({ rel: item.rel, abs: item.abs })),
          maxMatches,
          maxCandidates: GREP_MAX_CANDIDATES,
          maxLineChars: GREP_MAX_LINE_CHARS,
        },
        async (plan, exchange) => {
          sessionCapped = plan.capped;
          if (plan.compileFailed === true) {
            patternRejected = true;
            exchange.end();
            return;
          }
          if (single !== null) {
            // 单文件：绑定与读取已在会话前完成，直接作为唯一文件送匹配。
            await exchange.sendFile({ kind: 'grep-file', index: 0, abs: single.abs, content: single.content });
            exchange.end();
            return;
          }
          // kept 候选路径前置批量脱敏（与 fs 面同口径）：全部候选路径合并为一次批量作业，
          // 替代逐候选派发——隔离作业数回到基线量级；单条目失败仍按跳过计数处置。会话
          // 交换面随入参传入：批次与逐条目重发前核父会话存活（与 fs 面同守卫）。
          const pathEntries = [];
          for (const item of plan.kept) {
            const source = candidates[item.index];
            if (source?.abs !== undefined) pathEntries.push({ id: item.index, abs: source.abs });
          }
          const safePaths = await redactGrepPaths(pathEntries, ctx, signal, exchange);
          for (const item of plan.kept) {
            if (!exchange.isOpen()) return;
            // 到点守卫：单工具调用截止已过即停止新增候选工作（与 fs 面同口径）。
            if (Date.now() >= ctx.deadlineAt) return;
            const source = candidates[item.index];
            if (source === undefined) continue;
            let bound;
            try {
              bound = await session.openFile(source.abs);
            } catch (error) {
              if (error instanceof RestrictedReadError && error.code === 'reparse-refused') {
                skippedUnverified += 1; // reparse 终段不可核验：与 fs 面「无法核实」同口径计数。
                continue;
              }
              continue; // 打开失败（消失／权限）按跳过处理，不中断其余候选（沿用现状口径）。
            }
            if (bound.status === 'denied') continue; // 名称清单命中（常态不可达，两道判定同源）：静默剔除。
            // 目标级终句柄观测比对（design §3.4「路径」段）：观测值落在敏感根 NT 围栏内 →
            // 静默剔除（与名称清单命中同口径——grep 逐候选拒止不中断其余候选，不读取内容）；
            // 观测失败（无法证明候选不在敏感根内）→ 剔除并计入 skippedUnverified（模型可见
            // 的「无法核实」类别）与 fenceSkipped（审计行计数），不读取内容。
            // 观测失败保守拒止无条件执行（同 read/list 口径：围栏计算故障不放行，design §3.4）。
            if (!finalObservationPresent(bound.identity)) {
              skippedUnverified += 1;
              fenceSkipped += 1;
              await session.close(bound.id).catch(() => {});
              continue;
            }
            if (targetFence !== null && devicePathRejected(bound.identity.finalDevicePath, targetFence.ntFences)) {
              await session.close(bound.id).catch(() => {});
              continue;
            }
            // 终柄路径并列过通用敏感名清单（终柄敏感名）：观测最终路径命中敏感名 → 静默剔除
            // （与上文名称清单命中同口径——grep 逐候选拒止不中断其余候选，不读取内容）。
            if (sensitiveNameRejected(bound.identity?.finalDevicePath)) {
              await session.close(bound.id).catch(() => {});
              continue;
            }
            try {
              if (bound.sizeBytes > GREP_MAX_FILE_BYTES) {
                skippedLarge += 1;
                continue;
              }
              // 逐候选读取批协议（design §3.4/§3.6，与 fs 面同口径）：读取前按句柄尺寸
              // 预扣扫描字节，预扣被拒＝停止读取（部分结果＋说明项）；读毕按实际结清。
              const grant = reserveBudget(ctx, 'scannedBytes', bound.sizeBytes);
              if (grant.ok !== true) {
                readBudgetStop = true;
                break;
              }
              const content = (await readAllBound(session, bound.id)).toString('utf8');
              const settled = settleBudget(ctx, 'scannedBytes', Buffer.byteLength(content, 'utf8'));
              if (settled.ok !== true) {
                readSettleExceeded = settled;
                break;
              }
              // 送匹配前整文件脱敏（design §3.4，与 fs 面逐候选同口径）：整份脱敏失败→
              // 跳过计数并入尾部说明后继续，不外送原文、不中断其余候选。
              const safe = await redactGrepContent(content, ctx, state, signal);
              if (safe.ok !== true) {
                skippedRedaction += 1;
                continue;
              }
              // 命中前缀的路径同清单脱敏（前置批量作业的结果，与 fs 面同口径）：条目失败
              // 按跳过计数处置（不外送原路径，不中断其余候选）。
              const safeItemPath = safePaths.get(item.index);
              if (safeItemPath?.ok !== true) {
                skippedRedaction += 1;
                continue;
              }
              if (!exchange.isOpen()) return;
              const receipt = await exchange.sendFile({ kind: 'grep-file', index: item.index, abs: safeItemPath.text, content: safe.text });
              if (receipt !== undefined && receipt.hitsTotal >= maxMatches) break; // 满额停发（design §4.2）。
            } finally {
              await session.close(bound.id).catch(() => {});
            }
          }
          exchange.end();
        },
        ctx.toolTimeoutMs,
        signal,
        correlationOf(ctx, 'readonly-tool'),
      );
      if (sessionResult.ok !== true) {
        return sessionResult.kind === 'timeout'
          ? { text: t('tool.timeout', { ms: ctx.toolTimeoutMs }), isError: true, denied: false }
          : sessionResult.kind === 'cancelled'
            ? { text: t('tool.cancelled'), isError: true, denied: false }
            : { text: t('tool.workerFail', { error: sessionResult.message }), isError: true, denied: false };
      }
      hits = sessionResult.hits;
      skippedLong = sessionResult.skippedLong;
      if (patternRejected) {
        // 模式编译失败是模型参数错误，回喂稳定码错误文本（工作者不外带异常细节）。
        return { text: t('tool.regexFail', { error: 'E_GREP_PATTERN_COMPILE' }), isError: true, denied: false };
      }
    }
    // 逐候选读取中结清越界（间隙增长实际超限）：整次调用按 exhausted 失败回喂（design
    // §3.4 反例矩阵）；预扣被拒的读取停止是部分结果，经尾部说明与稳定码可观测。
    if (readSettleExceeded !== undefined) {
      return {
        text: t('tool.budgetExhausted', { item: 'evidence.maxScannedBytes' })
          + t('tool.budgetSettleExceeded', {
            actual: readSettleExceeded.used,
            limit: readSettleExceeded.limit,
            unit: ctx.lang === 'en' ? 'bytes' : '字节',
          }),
        isError: true,
        denied: false,
        bindingCode: 'budget-scanned-bytes',
      };
    }
    const suffix = grepSuffixOf(t, {
      hits,
      maxMatches,
      skippedLarge,
      skippedUnverified,
      skippedRedaction,
      skippedLong,
      sessionCapped,
      rawCapped,
      walkBudgetHit,
      readBudgetStop,
    });
    // 部分不完整的结构化计数（与 fs 面同口径）：各跳过族计数随结果透传
    //（>0 才记），审计行与摘要投影据此保留「部分候选未搜索」的状态。
    const skippedTotal = skippedLarge + skippedUnverified + skippedRedaction + skippedLong;
    return {
      text: `${hits.join('\n')}${suffix}`,
      isError: false,
      denied: false,
      // 命中行已取自整文件脱敏后的正文（design §3.4 送匹配前脱敏）：包装层不再重复脱敏。
      preRedacted: true,
      ...(skippedTotal > 0
        ? {
          skips: {
            ...(skippedLarge > 0 ? { large: skippedLarge } : {}),
            ...(skippedUnverified > 0 ? { unverified: skippedUnverified } : {}),
            ...(skippedRedaction > 0 ? { redaction: skippedRedaction } : {}),
            ...(skippedLong > 0 ? { long: skippedLong } : {}),
          },
          ...(skippedRedaction > 0 ? { redactionSkipped: skippedRedaction } : {}),
        }
        : {}),
      ...(walkBudgetStopped ? { bindingCode: 'budget-directories' } : {}),
      ...(candidatesBudgetHit ? { bindingCode: 'budget-file-candidates' } : {}),
      ...(readBudgetStop ? { bindingCode: 'budget-scanned-bytes' } : {}),
      ...(fenceSkipped > 0 ? { fenceSkip: fenceSkipped } : {}),
    };
  }

  return {
    /** 按当前语言取工具 Schema（实例回退基线；生产路径经门面按请求语言现取，不经本 getter）。 */
    get schemas() {
      return agentT(lang, 'tool.schemas');
    },
    run,
    /**
     * 查询请求内 local ref 记录表（`record_authorization_basis` 的
     * designated.localRef 校验面，只读）。记录表以请求绑定上下文对象为键（与整文件脱敏
     * 缓存同一 WeakMap 生命周期）——跨请求（另一 toolContext）或未签发的 token 查不到；
     * 未传上下文的直测路径查实例回退状态。superseded＝该对象已读到新内容代次，条目
     * 哈希不再与最新读取一致，校验按失效拒绝。contentSha1＝整读原文 SHA-1（固定读法，
     * 与宿主 change digest 同算法，§3.4 封存片段锚定的内容对应比对基准；条目签发时未随附
     * 则该字段缺席——比对按缺证拒绝）。
     * @param {object} [context] - 请求绑定上下文（`run` 的第 4 参；缺省查实例回退状态）。
     * @param {unknown} token - localRef token。
     * @returns {{face: string, identityKey: string, generation: string, rootPath: string,
     *   path: string, hash: string, contentSha1?: string, issuedAt: number, superseded: boolean} | undefined}
     *   记录表条目；未签发／跨请求／已淘汰为 undefined。
     */
    localRefInfoOf(context, token) {
      if (typeof token !== 'string' || token.length === 0) return undefined;
      const state = requestStateOf(context);
      const entry = state.localRefs.byToken.get(token);
      if (entry === undefined) return undefined;
      const { face, identityKey, generation, rootPath, path, hash, contentSha1, issuedAt, superseded } = entry;
      return {
        face,
        identityKey,
        generation,
        rootPath,
        path,
        hash,
        ...(typeof contentSha1 === 'string' && contentSha1.length > 0 ? { contentSha1 } : {}),
        issuedAt,
        superseded: superseded === true,
      };
    },
    /**
     * 枚举请求内 local ref 记录表（design §3.4 程序侧锚定的只读投影查询面）：
     * 返回全部条目（含 superseded——同对象读到新代次时旧条目按失效标记保留在表，
     * 程序侧锚定的哈希相等判定要求 superseded 条目同样参与比对）。只读、不淘汰、不
     * 钉住；锚定后的登记再核与钉住走既有 localRefInfoOf／reverifyLocalRef／pinLocalRef。
     * @param {object} [context] - 请求绑定上下文（`run` 的第 4 参；缺省查实例回退状态）。
     * @returns {{token: string, face: string, rootPath: string, path: string,
     *   contentSha1?: string, generation: string, superseded: boolean}[]} 记录表条目数组
     *   （contentSha1 在该面未按读后组键路径整读的防御形态下缺席）。
     */
    localRefListOf(context) {
      const state = requestStateOf(context);
      const out = [];
      for (const [token, entry] of state.localRefs.byToken) {
        out.push({
          token,
          face: entry.face,
          rootPath: entry.rootPath,
          path: entry.path,
          ...(typeof entry.contentSha1 === 'string' && entry.contentSha1.length > 0 ? { contentSha1: entry.contentSha1 } : {}),
          generation: entry.generation,
          superseded: entry.superseded === true,
        });
      }
      return out;
    },
    /**
     * 钉住一个已被依据登记引用的 local ref token（design §3.4「已被依据登记引用的 token
     * 从容量淘汰中钉住」）：由装配层在 record_authorization_basis 登记成功时对 designated
     * 引用的 token 调用；钉住条目不参与 LOCAL_REF_MAX 的 FIFO 淘汰（已成立指定不自我失效），
     * 结算点再核仍可命中。未签发／已淘汰的 token 钉不住（返回 false，调用方不据此改变判定）。
     * @param {object} [context] - 请求绑定上下文（`run` 的第 4 参；缺省查实例回退状态）。
     * @param {unknown} token - localRef token。
     * @returns {boolean} 是否确实钉住了在表条目。
     */
    pinLocalRef(context, token) {
      return pinLocalRefInState(requestStateOf(context), token);
    },
    /**
     * local ref 的引用时再核（design §3.2.1 designated 四查之 b／§3.4「对象绑定」）：
     * 重开目标句柄（经同一受限读绑定，绑定面）或重新打开（直测面）→ 比对对象身份
     * （文件 id／dev:ino）→ 重读整文件并比对 SHA-256 与登记代次；并复核获准根与
     * 敏感围栏仍满足（目标级按重开终句柄的终路径观测比对：观测值命中围栏＝
     * fence-rejected；终柄路径命中通用敏感名清单同样复用 fence-rejected（终柄敏感名，
     * 闭集码不新增）；观测失败按 reason `unavailable` 失败——无法证明终对象不在
     * 敏感根内＝再核面不可用，designated 再核合同「再核面不可用→失效/缺证拒绝」
     * 由此保持，该码在既有 reason 闭集内、结算侧显示面已逐码两语，不新造稳定码）。
     * 身份变化＝同名替换（新文件对象），哈希变化＝改写（含同尺寸改写）
     * ——两者都按失效拒绝；授权依据承担一次有界重读成本（requirements 3.1.5 允许前复核）。
     * 记录表查不到／查询面不可用返回 undefined（调用方按不可用拒绝，不静默通过）。
     * 再核整读与普通整读同协议（requirements 3.1.5 复核共用扫描预算）：
     * 按句柄已知整文件字节预扣 scannedBytes——余量不足即拒（reason `budget`，不开始
     * 读取＝缺必要再核，按未执行项如实记录）；读毕按实际字节结清，读取间隙文件增长
     * 越界按 reason `budget-exceeded` 失败（该次再核失败，不回裁）。预扣结清协议与
     * redactedWholeOf 同款，不保留「只计量不阻断」路径。
     * @param {object} [context] - 请求绑定上下文（`run` 的第 4 参；缺省查实例回退状态）。
     * @param {unknown} token - localRef token。
     * @returns {Promise<{ok: true, identityKey: string, generation: string}
     *   | {ok: false, reason: 'superseded' | 'identity-changed' | 'generation-changed'
     *   | 'root-changed' | 'fence-rejected' | 'unavailable' | 'limit' | 'budget'
     *   | 'budget-exceeded'} | undefined>}
     *   再核结果；token 未签发／跨请求为 undefined。
     */
    async reverifyLocalRef(context, token) {
      if (typeof token !== 'string' || token.length === 0) return undefined;
      const state = requestStateOf(context);
      const entry = state.localRefs.byToken.get(token);
      if (entry === undefined) return undefined;
      // 再核整读的计量上下文（requirements 3.1.5：有效性复核共用扫描预算）。
      const ctx = contextOf(context);
      if (entry.superseded === true) return { ok: false, reason: 'superseded' };
      if (entry.face === 'nt') {
        const session = context?.localEvidence;
        if (session === undefined || typeof session.openFile !== 'function' || typeof session.read !== 'function') {
          return { ok: false, reason: 'unavailable' };
        }
        let opened;
        try {
          opened = await session.openFile(entry.path);
        } catch {
          return { ok: false, reason: 'unavailable' };
        }
        try {
          // 获准根一致（同一路径此刻仍须映射到签发时的授权根）与敏感围栏复核（四查之 c）：
          // 根级按根集合判定；目标级经重开终句柄的终路径观测（identity.finalDevicePath）
          // 复检——观测值命中围栏＝fence-rejected，观测失败＝unavailable（再核面不可用，
          // 见方法头注；不回退根级观测值或字面比对）。
          try {
            const mapped = session.mapPath(entry.path);
            if (mapped.ok !== true || mapped.rootPath !== entry.rootPath) return { ok: false, reason: 'root-changed' };
          } catch {
            return { ok: false, reason: 'root-changed' };
          }
          const fence = await rootFenceOf(session, state);
          // 观测失败保守拒止无条件执行（同 read/list 口径：围栏计算故障不放行，design §3.4）。
          if (!finalObservationPresent(opened.identity)) return { ok: false, reason: 'unavailable' };
          if (fence !== null && devicePathRejected(opened.identity.finalDevicePath, fence.ntFences)) {
            return { ok: false, reason: 'fence-rejected' };
          }
          // 终柄路径并列过通用敏感名清单（终柄敏感名）：重开观测的最终路径命中敏感名 → 复用
          // 既有闭集码 fence-rejected（语义同为「终路径观测命中敏感围栏」，结算侧逐码两语
          // 已覆盖，不新造稳定码）。
          if (sensitiveNameRejected(opened.identity?.finalDevicePath)) {
            return { ok: false, reason: 'fence-rejected' };
          }
          // 对象身份比对：文件 id 键与登记代次身份不一致＝同名替换（新文件对象）。
          if (opened.fileIdentity?.key !== entry.identityKey) return { ok: false, reason: 'identity-changed' };
          if (opened.sizeBytes > READ_WHOLE_MAX_BYTES) return { ok: false, reason: 'limit' };
          // 再核整读按已知整文件字节预扣（与普通整读同协议）：余量不足即拒＝缺必要
          // 再核（未执行项），不开始读取。
          const grant = reserveBudget(ctx, 'scannedBytes', opened.sizeBytes);
          if (grant.ok !== true) return { ok: false, reason: 'budget' };
          let raw;
          try {
            raw = await readAllBound(session, opened.id);
          } catch (error) {
            settleBudget(ctx, 'scannedBytes', 0);
            throw error;
          }
          // 读毕按实际字节结清：读取间隙文件增长导致越界＝该次再核失败（不回裁）。
          const settled = settleBudget(ctx, 'scannedBytes', raw.length);
          if (settled.ok !== true) return { ok: false, reason: 'budget-exceeded' };
          // 读毕固定上限复检（与普通整读同口径）：增长越过 1MiB＝稳定失败，不回裁。
          if (raw.length > READ_WHOLE_MAX_BYTES) return { ok: false, reason: 'limit' };
          const generation = createHash('sha256').update(raw).digest('hex');
          if (generation !== entry.generation) return { ok: false, reason: 'generation-changed' };
          return { ok: true, identityKey: entry.identityKey, generation };
        } finally {
          await session.close(opened.id).catch(() => {});
        }
      }
      // 直测面（fs）：重开＋stat 比对 dev:ino＋重读哈希；不构成生产取证路径。
      let handle;
      try {
        handle = await open(entry.path, 'r');
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
      try {
        const info = await handle.stat();
        if (`${info.dev}:${info.ino}` !== entry.identityKey) return { ok: false, reason: 'identity-changed' };
        if (info.size > READ_WHOLE_MAX_BYTES) return { ok: false, reason: 'limit' };
        // 与绑定面同协议：按已知整文件字节预扣，余量不足即拒；读毕按实际字节结清。
        const grant = reserveBudget(ctx, 'scannedBytes', info.size);
        if (grant.ok !== true) return { ok: false, reason: 'budget' };
        let raw;
        try {
          raw = await handle.readFile();
        } catch (error) {
          settleBudget(ctx, 'scannedBytes', 0);
          throw error;
        }
        const settled = settleBudget(ctx, 'scannedBytes', raw.length);
        if (settled.ok !== true) return { ok: false, reason: 'budget-exceeded' };
        // 读毕固定上限复检（与绑定面同口径）：增长越过 1MiB＝稳定失败，不回裁。
        if (raw.length > READ_WHOLE_MAX_BYTES) return { ok: false, reason: 'limit' };
        const generation = createHash('sha256').update(raw).digest('hex');
        if (generation !== entry.generation) return { ok: false, reason: 'generation-changed' };
        return { ok: true, identityKey: entry.identityKey, generation };
      } finally {
        await handle.close().catch(() => {});
      }
    },
    /**
     * 切换相对路径的基准目录（实例回退基线；生产路径按请求快照传入，不经本 setter）。
     * @param {string} next - 新的基准目录。
     * @returns {void}
     */
    setRoot(next) {
      if (typeof next === 'string' && next.length > 0) rootDir = next;
    },
    /**
     * 切换模型侧文案语言（工具说明＋结果模板）；实例回退基线，生产路径按请求快照传入。
     * @param {string} next - 语言（AGENT_LANGS 之一）。
     * @returns {void}
     */
    setLang(next) {
      if (next === 'en' || next === 'zh') lang = next;
    },
    /**
     * 切换单工具超时；热改 setter＋实例回退基线（生产路径按请求快照传入）。
     * @param {number} next - 新的超时毫秒；有限非负数才生效（0＝立即超时，与 `reviewer.timeoutMs` 同语义）。
     * @returns {void}
     */
    setToolTimeoutMs(next) {
      if (Number.isFinite(next) && next >= 0) toolTimeoutMs = next;
    },
    /**
     * 切换脱敏清单；三路同口径的实例回退基线（生产路径按请求快照传入）。
     * @param {string[]} next - 新的模式数组；字符串数组才生效。
     * @returns {void}
     */
    setRedactPatterns(next) {
      if (Array.isArray(next) && next.every((item) => typeof item === 'string')) redactPatterns = next;
    },
  };
}

/**
 * 在隔离执行器的正则工作者线程执行一次性任务（design §3.5：全部工作者形任务并入统一
 * 队列——固定并发、容量预检、到点 `terminate()`、迟到结果丢弃）。glob 路径批次走本入口；
 * 失败封套带旧协议 `kind`（`timeout`／`cancelled`／`error`），调用方文案分选不变。
 * correlation 按请求键前缀化（design §3.6 隔离计量接线）：宿主装配的派发前检查按
 * 输入字节预扣 scannedBytes（到界／中止不再派发）、结算记录按实际输入结清。
 * @param {object} payload - 工作者任务（`workerData` 直传：glob 路径批次）。
 * @param {number} timeoutMs - 单工具时限（毫秒；调用点保证 >0，0 值不会进到本函数）。
 * @param {AbortSignal} [signal] - 请求取消信号。
 * @param {string} [correlation] - 隔离作业 correlation（`readonly-tool[:<请求键>]`）。
 * @returns {Promise<object>} 工作者结果（`{ok:true, …}`）或失败类别
 *   （`{ok:false, kind:'timeout'|'cancelled'|'error', message}`）。
 */
function runInRegexWorker(payload, timeoutMs, signal, correlation) {
  return runWorkerTask(payload, { budgetMs: timeoutMs, signal, meta: { correlation } });
}

/**
 * 正则工作者的 grep 会话（design §3.4）：init 携带候选与模式，工作者回 `grep-plan`
 * （kept＋capped；模式编译失败时 `compileFailed` 带稳定标记且无 kept）后驱动 supply 回调
 * ——主线程在回调里逐候选绑定读取并发送 `grep-file`，
 * 在飞窗口恒为 1；候选处理完由回调调用 `end()` 发 `grep-end`，工作者回传最终
 * `{ok:true, hits, skippedLong}`。经统一隔离执行器执行（时限覆盖整个会话：排队＋启动＋
 * 逐文件匹配＋复制），失败封套与一次性协议同形。
 * @param {object} init - `grep-init` 消息体（候选、模式、上限）。
 * @param {(plan: {kept: {rel: string, abs: string, index: number}[], capped: boolean, compileFailed: boolean},
 *   exchange: {isOpen: () => boolean,
 *     sendFile: (file: object) => Promise<{hitsTotal: number} | undefined>,
 *     end: () => void}) => Promise<void>} supply
 *   - 主线程内容供给回调（绑定读取与计数纪律所在；会话终态后再发送只会被静默丢弃）。
 * @param {number} timeoutMs - 单工具时限（毫秒；调用点保证 >0）。
 * @param {AbortSignal} [signal] - 请求取消信号。
 * @param {string} [correlation] - 隔离作业 correlation（`readonly-tool[:<请求键>]`，与一次性任务同路由）。
 * @returns {Promise<object>} 会话结果（`{ok:true, hits, skippedLong}`）或失败类别
 *   （`{ok:false, kind:'timeout'|'cancelled'|'error', message}`）。
 */
function runRegexSession(init, supply, timeoutMs, signal, correlation) {
  return runIsolationSession(init, supply, { budgetMs: timeoutMs, signal, meta: { correlation } });
}

/**
 * 给一次工具调用套上超时与取消。
 * @param {() => Promise<object>} task - 实际调用。
 * @param {number} timeoutMs - 超时毫秒；0＝立即超时（该次调用立即按超时返回失败说明，requirements §4.2）；负数或非有限数按 0 处理。
 * @param {AbortSignal} [signal] - 外部取消。
 * @returns {Promise<object>} 结果。
 */
function withTimeout(task, timeoutMs, signal, lang) {
  const textsLang = lang === 'en' ? 'en' : 'zh';
  const effectiveMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
  // 零值＝立即超时（requirements §4.2）：不发起 task——同步校验失败或亚毫秒完成的调用
  // 也不得赢得竞速；同时先查外部取消（已取消按取消语义返回）。
  if (effectiveMs <= 0) {
    if (signal?.aborted === true) return Promise.reject(new Error(agentT(textsLang, 'tool.cancelled')));
    return Promise.reject(new Error(fmt(agentT(textsLang, 'tool.timeout'), { ms: effectiveMs })));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(rejectPromise, new Error(agentT(textsLang, 'tool.cancelled')));
    const timer = setTimeout(
      () => finish(rejectPromise, new Error(fmt(agentT(textsLang, 'tool.timeout'), { ms: effectiveMs }))),
      effectiveMs,
    );
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted === true) finish(rejectPromise, new Error(agentT(textsLang, 'tool.cancelled')));
    task().then((value) => finish(resolvePromise, value), (error) => finish(rejectPromise, error));
  });
}

/**
 * 把任意异常转成一行文本。
 * @param {unknown} error - 捕获值。
 * @returns {string} 文本。
 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
