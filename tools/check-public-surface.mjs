#!/usr/bin/env node
/**
 * 公开范围边界检查器（常驻，进 CI）。
 *
 * 本检查器限定本公开仓的内容范围：机器配置、过程材料与验证产物不由本公开仓跟踪。
 * 判据三类：
 *
 *   结构  —— `.gitignore` 含 `.local/` 本机例外；没有跟踪文件落在
 *            `.local/` 下；配置加载器、示例和检查器以外的源码不得直接写 `.local/` 字面。
 *   指纹  —— 全部跟踪文本文件零命中本机指纹（开发根、用户目录、宿主安装目录、
 *            实例端口、服务名、主机名……）。
 *   引用  —— 全部跟踪文本文件零命中未随仓公开的内部引用（事实登记簿指针、
 *            事实/问题编号引用形态、退役需求编号（R 锚）、过程稿文件名、
 *            证据与临时区指针）。其中只在源码里才有意义的几条（未公开的过程稿文件名、
 *            未公开的问题编号、内部用例与审查编号、制作轮次编号、error 级黑话）按随包
 *            文件与全部代码文件检查，含随包的 `.md` 提示稿；短码与轮次编号只在注释里报，
 *            代码里同形的是错误码、编码字与变量名。
 *
 * 用法：
 *   node tools/check-public-surface.mjs              # 全绿退出 0，有违规退出 1
 *   node tools/check-public-surface.mjs --verbose    # 打印每条违规的全部命中
 *   其他参数（含 --package <目录>）退出 2：本检查器只检查源码仓库，没有解包目录模式。
 *
 * 单文件内容扫描上限 4 MiB：超限文件不做内容判据，但**不得静默跳过**——逐文件登记
 * `skipped-oversize` 并计入结果；内容未被检查不等于全绿，此时退出 2（覆盖缺口非零）。
 *
 * 契约：只读，不修改任何文件；无网络；不依赖除 git 之外的任何外部命令
 * （git 不可用时退化为遍历文件系统，见 trackedFiles）。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根（本文件位于 tools/ 下）。 */
export const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * 随包文档里列出的 ISS 编号。随包代码可以引用这些条目，未知编号仍是悬空引用。
 *
 * 按待检根现算，不随模块加载固定：`runCheck(其他目录)` 必须按那个目录的文档判断，
 * 否则会拿本仓的编号去豁免别的目录。
 * @param {string} root - 仓库根。
 * @returns {Set<string>} 文档里出现过的 ISS 编号。
 */
export function publicIssueIdsOf(root = ROOT) {
  const ids = new Set();
  for (const file of ['docs/issues.md', 'docs/requirements.md', 'docs/design.md', 'docs/verification.md', 'CHANGELOG.md', 'CHANGELOG.en.md', 'README.md', 'docs/user-reference.md']) {
    try {
      const text = readFileSync(join(root, file), 'utf8');
      for (const hit of text.matchAll(/\bISS-\d+\b/gu)) ids.add(hit[0]);
    } catch {
      /* 文档缺失时该文件不贡献可解析编号；其他文件继续。 */
    }
  }
  return ids;
}

/** 随包源码的路径范围（与 package.json 的 files 对齐）。 */
function isPackageSource(file) {
  return file.startsWith('lib/') || file.startsWith('policy/') || file.startsWith('assets/') || file === 'client.js' || /^typert\.[^/]+\.js$/u.test(file);
}

/**
 * 本机指纹。命中即违规——这些串只会出现在本机环境，公开范围出现必是漏网。
 *
 * 各类变体都要覆盖：反斜杠原形、转义形态（`D:\\P`）、正斜杠形态（`D:/P`）。
 * 漏一种变体即假阴性：只写 `D:\P` 会漏掉 `D:/P` 与 `D:\\P`。
 */
export const FINGERPRINTS = [
  { id: 'dev-root', label: '本机开发根', re: /D:[\\/]{1,4}P(?![A-Za-z0-9])/gu },
  { id: 'user-home', label: '本机用户目录', re: /C:[\\/]{1,4}Users[\\/]{1,4}user(?![A-Za-z0-9])/giu },
  { id: 'host-install-dir', label: '本机宿主安装目录', re: /dsh-service/gu },
  { id: 'codex-checkout', label: '本机 codex 检出', re: /codex-build/gu },
  { id: 'instance-verify', label: '验证实例端口', re: /(?<!\d)38114(?!\d)/gu },
  { id: 'instance-dev', label: '开发实例端口', re: /(?<!\d)38200(?!\d)/gu },
  { id: 'service-name', label: '本机服务名', re: /(?<![A-Za-z0-9-])dsh-web(?![A-Za-z0-9-])/gu },
  { id: 'deploy-script', label: '本机部署脚本', re: /deploy-38114/gu },
  // 主机名至少含一位数字：`DESKTOP-session` 这类普通英文组合不算指纹。
  { id: 'hostname', label: '本机主机名', re: /DESKTOP-(?=[A-Z0-9]*\d)[A-Z0-9]{4,}/giu },
];

/**
 * 未随仓公开的内部引用。公开范围必须自包含：所依赖的事实写在文档内部，不得把读者指向
 * 仓外的东西。**代码注释一并受检**——读者读 `lib/` 或 `client.js` 时同样解不开
 * 「事实编号」「问题编号」这类标记，它们和文档里的悬空引用是同一类毛病。
 * 退役编号体系（R 锚）同样解不开——现行锚点是 docs 的 § 章节号。
 */
export const INTERNAL_REFS = [
  { id: 'ledger-md', label: '事实登记簿指针', re: /facts\.md/gu },
  { id: 'codex-facts', label: 'codex 事实档指针', re: /codex-review-facts/gu },
  { id: 'fact-id', label: '事实编号引用', re: /\bF\d{1,3}(?:-\d+)?\b/gu },
  { id: 'question-id', label: '问题编号引用', re: /\bQ\d{1,3}\b/gu },
  { id: 'retired-req-id', label: '退役需求编号锚', re: /\bR\d{1,2}(?:-\d+)?[a-z]?\b/gu },
  {
    id: 'process-doc',
    label: '过程稿文件名',
    // 词边界必要：不加边界时 `re-review` 会命中英文普通动词形态 `re-reviews`
    // （client.js 帮助文案里的合法英文，非文件名引用）。边界同时要求
    // `acceptance-\d+` 取整段数字，避免单数字＋尾边界把多年份编号放过。
    re: /\b(?:impl-review|design-review|doc-review|re-review|impl-corrections|acceptance-\d+|handoff-dev|upgrade-0\.1\.7-discussion|terms-project)\b/gu,
  },
  { id: 'shots', label: '截图区指针', re: /docs[\\/]shots/gu },
  { id: 'evidence', label: '证据区指针', re: /docs[\\/]evidence/gu },
  { id: 'scratch', label: '临时工作区指针', re: /\.tmp[\\/]/gu },
  { id: 'deploy-log', label: '本机部署记录', re: /deploy-38114-r\d+/gu },
  // 代码注释同样受检（见本表上方说明）。这些形态按文件类型限定在源码内：
  // 公开问题清单与中英文变更记录本来就要引用 ISS 编号，文档里不是悬空引用。
  { id: 'alpha8-design-doc', label: '未公开的过程稿文件名', re: /\bdesign-alpha\d+-(?:guard|core|ui)\b/gu, codeOnly: true },
  // 问题编号：随包源码只能引用随包文档里列出的编号；带字母的变体（如 ISS-D9）不在公开清单的形态内。
  { id: 'issue-id-code', label: '随包代码里未公开的问题编号引用', re: /\bISS-[A-Z]*\d+\b/gu, codeOnly: true, packageOnly: true, publicIssueIds: true },
  // 用例与审查编号分两层。`G1-C1`、`G1-新-2` 这类形态只会是内部编号，在全部代码里都报；
  // 短码（`C123`、`E10`、`N4`、`T9`、`B-1`）与「盲审」「复审⑧」只在注释里报——同样的字母数字
  // 组合在代码里是合法的错误码、编码字与分组名（`"E10"`、`"C100"`、`"G1-0"`）。
  { id: 'case-id-code', label: '代码里的内部用例编号', re: /\bG\d+-C\d+\b|\bG\d+-新-\d+\b|§C\?/gu, codeOnly: true },
  {
    id: 'case-id-annotation',
    label: '代码注释里的内部用例、审查编号与审查轮次',
    re: /\b(?:[BENRTZ]-?\d{1,2}|G\d+(?!-(?:C\d+|新-\d+)\b)|(?<!G\d+-)C-?\d{1,3})\b|盲审|复审[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳\d]|§C\?/gu,
    codeOnly: true,
    annotation: true,
  },
  // 轮次编号同样分两层。紧跟章节号的双位数轮次（`§4.2 r11`）在全部代码里都报；其余 `r9`、
  // `r42` 只在注释里报——测试里的 rpcId（`r20`）、变量名与文件名不是轮次。
  { id: 'round-id-code', label: '代码里的批次或轮次编号', re: /(?:§\s*\d+(?:\.\d+)*\s+)r\d{2,}\b/gu, codeOnly: true },
  { id: 'round-id-annotation', label: '代码注释里的制作轮次编号', re: /(?<![A-Za-z0-9_.])r\d{1,3}(?![A-Za-z0-9_])/gu, codeOnly: true, annotation: true },
  // 术语表通用黑话表的 error 级整词；「验收口径」是复合词，不算。
  {
    id: 'jargon-error-code',
    label: '代码里的 error 级黑话',
    re: /赋能|抓手|打通|拉通|颗粒度|沉淀|落地|底层逻辑|心智负担|底座|中台|飞轮|叙事|张力|闭环|台账|铁律|兜底|跑通|卡点|链路|(?<!验)收口/gu,
    codeOnly: true,
  },
];

/**
 * 豁免清单。豁免是**逐文件具名**的，不按模式——模式豁免会悄悄放大到新文件上。
 *
 * `rules` 写明豁免哪些判据：`'all'` 是整文件不扫，数组是只跳过列出的判据、其余照常检查。
 * 能按判据豁免的不整文件豁免：样本文件只因为某一条判据必须承载禁用形态，没有理由连
 * 本机指纹也不查。
 *
 * `audit` 决定该文件是否进「发布前待办」段：判据自身按设计承载禁用形态（它的规则表就是
 * 那些正则源码），**不是**泄漏，故 `audit: false`。这个区分不是洁癖：把规则表与真泄漏
 * 混在一起报，真待办会被定义性噪声淹掉。
 */
export const EXEMPT = new Map([
  ['tools/check-public-surface.mjs', { reason: '判据自身必然承载禁用形态（规则表即正则源码）', rules: 'all', audit: false }],
  // 文本防回潮测试必须保存 error 级黑话才能测试别处是否出现；只豁免这一条判据。
  ['test/text-hygiene.test.mjs', { reason: 'error 级黑话词表即测试样本，不是公开文案', rules: ['jargon-error-code'], audit: false }],
]);

/** 允许出现 `.local/` 字面的源码：配置加载器、其示例、判据自身与判据单测（样本必然承载禁用形态）。 */
export const LOCAL_LITERAL_ALLOWED = new Set([
  'tools/local-config.mjs',
  'tools/local-config.example.mjs',
  'tools/check-public-surface.mjs',
  'test/check-public-surface.test.mjs',
]);

/** 按扩展名判定为源码——`.local/` 字面检查只施加在源码上（文档需要描述这条规则）。 */
const CODE_EXT = /\.(?:mjs|cjs|js|ts|mts|cts|ya?ml|ps1|sh|json)$/iu;

/** 单文件扫描上限（字节）。超过只做路径级判据，不做内容判据；超限事实显式登记。 */
export const MAX_SCAN_BYTES = 4 * 1024 * 1024;

/** 注释语法：`c` 是 C 家族（行注释与块注释），`powershell` 是 `<# #>` 与 `#`，`hash` 是 `#`；`none` 没有注释。 */
function commentStyleOf(file) {
  if (/\.(?:js|mjs|cjs|ts|mts|cts)$/iu.test(file)) return 'c';
  if (/\.ps1$/iu.test(file)) return 'powershell';
  if (/\.(?:ya?ml|sh)$/iu.test(file)) return 'hash';
  return 'none';
}

/**
 * 只保留注释的文本视图：非注释字符换成空格，行数与列号不变，注释里的判据照常报位置。
 *
 * 字符串字面量里的 `//`、`#` 不算注释起点；块注释与反引号模板字符串跨行延续。正则字面量
 * 不单独识别——里面有引号的那一行，其后的注释会被当成字符串而不进视图；这种行只会少报，
 * 不会把代码误当注释。
 * @param {string} text - 原始文本。
 * @param {string} file - 相对路径（决定注释语法）。
 * @returns {string} 只含注释的文本；没有注释语法的文件返回空串。
 */
function commentView(text, file) {
  const style = commentStyleOf(file);
  if (style === 'none') return '';
  const cStyle = style === 'c';
  const psStyle = style === 'powershell';
  const out = [];
  let block = false;
  let template = false;
  for (const line of text.split(/\r?\n/)) {
    const kept = new Array(line.length).fill(' ');
    let index = 0;
    while (index < line.length) {
      const ch = line[index];
      const next = line[index + 1];
      if (block) {
        if ((cStyle && ch === '*' && next === '/') || (psStyle && ch === '#' && next === '>')) {
          block = false;
          index += 2;
        } else {
          kept[index] = ch;
          index += 1;
        }
        continue;
      }
      if (cStyle && template) {
        if (ch === '\\') index += 2;
        else {
          if (ch === '`') template = false;
          index += 1;
        }
        continue;
      }
      if (cStyle && (ch === "'" || ch === '"')) {
        index += 1;
        while (index < line.length && line[index] !== ch) index += line[index] === '\\' ? 2 : 1;
        index += 1;
        continue;
      }
      if (cStyle && (ch === '/' && next === '/')) {
        for (let at = index; at < line.length; at += 1) kept[at] = line[at];
        break;
      }
      if (cStyle && (ch === '/' && next === '*')) {
        block = true;
        index += 2;
        continue;
      }
      if (psStyle && ch === '<' && next === '#') {
        block = true;
        index += 2;
        continue;
      }
      if (!cStyle && ch === '#' && (index === 0 || /\s/u.test(line[index - 1]))) {
        for (let at = index; at < line.length; at += 1) kept[at] = line[at];
        break;
      }
      if (cStyle && ch === '`') template = true;
      index += 1;
    }
    out.push(kept.join(''));
  }
  return out.join('\n');
}

/** 一条判据在某个文件上是否生效：源码判据覆盖全部代码文件与随包文件（含随包的 `.md` 提示稿）。 */
function ruleAppliesTo(rule, file) {
  if (rule.codeOnly === true && !CODE_EXT.test(file) && !isPackageSource(file)) return false;
  if (rule.packageOnly === true && !isPackageSource(file)) return false;
  return true;
}

/**
 * 列出应当受检的文件（仓库相对路径，正斜杠）。
 *
 * 首选 `git ls-files`——它以「公开层（git 跟踪）」为准，正是本检查器的判据对象。
 * 本机 git 可能因目录属主与当前用户不一致而拒绝工作（`dubious ownership`），
 * 故失败时退一步带 `safe.directory=*` 重试（只影响这次只读列举）。
 * 两者都不可用时遍历文件系统（排除 .git/node_modules/.tmp 与 `.local*`）。
 *
 * **toplevel 必须核对**：root 嵌在另一个 Git 仓库里时（仓内导出副本、临时根落在
 * 受跟踪目录内），`git ls-files` 仍会成功——但列出的是**外仓**的文件清单，与 root
 * 无关；按那份清单扫描会让判据静默失效（合成反例在此形态下未检出样本）。只有
 * `rev-parse --show-toplevel` 恰等于 root 时才采信 git 清单，否则按 git 不可用
 * 处置、走文件系统遍历——回退语义仍经 `source` 报出，读数含义可核查。
 *
 * **用哪条路径必须报出来**：两条路径的集合不完全相同（遍历会把「未跟踪且未被忽略」
 * 的文件也算进来），读数含义随之不同。受限沙箱里 spawn git 可能被拦（EPERM），
 * 此时走的就是遍历回退——不报出来的话，「按公开层扫」这句话就无从核查。
 * @param {string} root - 仓库根。
 * @returns {{files: string[], source: string}} 相对路径列表与枚举路径说明。
 */
export function enumerateTracked(root = ROOT) {
  const parse = (buffer) => buffer.toString('utf8').split('\0').filter((s) => s.length > 0)
    .map((s) => s.split(sep).join('/'));
  const git = (args) => execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  /** Windows 路径大小写不敏感：同一目录的大小写变体按等值折叠后比较（subst 等盘符别名
   *  仍不相等——保守回退遍历，检查面只增不减）；其余平台按字面严格相等。 */
  const sameResolvedPath = (a, b) =>
    (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  /** 带配置前缀跑 ls-files，并核对解析出的 toplevel 是否恰为 root。 */
  const gitList = (config) => {
    const files = parse(git([...config, 'ls-files', '-z']));
    let toplevel = '';
    try {
      toplevel = git([...config, 'rev-parse', '--show-toplevel']).toString('utf8').trim();
    } catch {
      toplevel = '';
    }
    return { files, owned: toplevel.length > 0 && sameResolvedPath(resolve(toplevel), resolve(root)) };
  };
  try {
    const { files, owned } = gitList([]);
    if (owned) return { files, source: 'git ls-files（公开层）' };
  } catch {
    /* 落入 safe.directory 重试 */
  }
  try {
    const { files, owned } = gitList(['-c', 'safe.directory=*']);
    if (owned) return { files, source: 'git ls-files -c safe.directory=*（公开层）' };
  } catch {
    /* 落入文件系统遍历 */
  }
  return { files: walk(root).sort(), source: '文件系统遍历（git 不可用或 toplevel 不等于待检根；含未跟踪但未被忽略的文件）' };
}

/**
 * 受检文件列表。
 * @param {string} [root] - 仓库根。
 * @returns {string[]} 相对路径列表。
 */
export function trackedFiles(root = ROOT) {
  return enumerateTracked(root).files;
}

/**
 * 遍历目录（enumerateTracked 的回退路径）。
 *
 * 跳过 `.local` **及其一切变体**（`.local.bak` 之类）：本机侧是唯一例外目录，
 * 它的临时改名不该把整片本机内容灌进受检范围。
 */
function walk(root, dir = root, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if ((entry.isDirectory() && (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.local'))) || SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(root, full, out);
    else if (entry.isFile()) out.push(relative(root, full).split(sep).join('/'));
  }
  return out;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.tmp', '.worktrees']);

/**
 * 读文本文件；二进制或过大时返回 undefined。
 * @param {string} full - 绝对路径。
 * @returns {string|undefined} 文本内容。
 */
function readText(full) {
  try {
    const stat = statSync(full);
    if (!stat.isFile() || stat.size > MAX_SCAN_BYTES) return undefined;
    const buffer = readFileSync(full);
    if (buffer.includes(0)) return undefined;
    return buffer.toString('utf8');
  } catch {
    return undefined;
  }
}

/**
 * 归一化锁文件的 integrity 哈希值：把 `"integrity": "sha512-…"` 的值替换为固定占位。
 *
 * integrity 值是 npm 按包内容算出的 base64 生成数据，不是人写的引用文本；其中完全可能
 * 撞出判据形态（实测 `sha512-R75r+…` 因连字符制造词边界而命中退役需求编号锚，五位数
 * 端口形态同理可撞）。这类命中是噪声——不归一的话，公开范围检查会随依赖重锁撞上
 * 不可预知的哈希形态而变红，红了也没法处置（哈希改不了）。归一化只动 integrity 值
 * 本身（限定同行，不跨换行），同文件其余内容照常受检，「integrity 行之外照报」由
 * 变异用例钉住。
 * @param {string} text - 原始文本。
 * @returns {string} 归一化后的文本（合法输入下行数与行号不变；值内换行的病态输入不承诺）。
 */
function normalizeIntegrity(text) {
  return text.replace(/("integrity"[^\S\r\n]*:[^\S\r\n]*")[^"\r\n]*(")/gu, '$1sha512-<normalized>$2');
}

/**
 * 扫描一段文本，返回命中的违规。
 *
 * 导出以便变异用例直接调用（见 test/public-surface.test.mjs）：种下指纹或内部引用，
 * 本函数必须报出来——「检查器恒绿」与「公开范围干净」是两件事，必须能区分。
 * @param {string} text - 待扫文本。
 * @param {object} [options] - 选项。
 * @param {string} [options.file] - 相对路径（写进违规记录，也决定哪些判据生效、按哪种注释语法取注释）。
 * @param {boolean} [options.skipReferences] - 跳过内部引用判据（结构检查用）。
 * @param {Set<string>} [options.publicIssueIds] - 随包文档列出的 ISS 编号；缺省按本仓文档取。
 * @param {string[]} [options.skipRules] - 本次跳过的判据（逐文件的按判据豁免）。
 * @returns {Array<{rule: string, label: string, file: string, line: number, column: number, match: string}>} 违规列表。
 */
export function scanText(text, options = {}) {
  const file = options.file ?? '<text>';
  const violations = [];
  const lines = text.split(/\r?\n/);
  // 只在注释里报的判据看注释视图：代码里的同形字符串、错误码与变量名不受这条判据约束。
  const annotationLines = commentView(text, file).split('\n');
  const publicIssueIds = options.publicIssueIds ?? publicIssueIdsOf(ROOT);
  const rules = [...FINGERPRINTS, ...(options.skipReferences === true ? [] : INTERNAL_REFS)];
  for (const rule of rules) {
    if (options.skipRules?.includes(rule.id)) continue;
    if (!ruleAppliesTo(rule, file)) continue;
    const target = rule.annotation === true ? annotationLines : lines;
    for (let index = 0; index < target.length; index++) {
      const re = new RegExp(rule.re.source, rule.re.flags);
      let hit;
      while ((hit = re.exec(target[index])) !== null) {
        if (rule.publicIssueIds === true && publicIssueIds.has(hit[0])) continue;
        violations.push({
          rule: rule.id,
          label: rule.label,
          file,
          line: index + 1,
          column: hit.index + 1,
          match: hit[0].slice(0, 60),
        });
        if (hit.index === re.lastIndex) re.lastIndex++;
      }
    }
  }
  return violations;
}

/**
 * 结构判据：查 .gitignore 的 `.local/` 例外、跟踪文件不落本机侧，并扫源码里的 `.local/`
 * 字面使用；不做指纹/引用扫描。
 * @param {string} root - 仓库根。
 * @param {string[]} files - 跟踪文件列表。
 * @returns {Array<{rule: string, label: string, file: string, line: number, column: number, match: string}>} 违规列表。
 */
export function checkStructure(root, files) {
  const violations = [];
  const push = (label, file, match) => violations.push({
    rule: 'structure', label, file, line: 0, column: 0, match,
  });

  let gitignore;
  try {
    gitignore = readFileSync(join(root, '.gitignore'), 'utf8');
  } catch {
    gitignore = undefined;
  }
  if (gitignore === undefined) {
    push('缺少 .gitignore', '.gitignore', '');
  } else if (!gitignore.split(/\r?\n/).some((line) => line.trim() === '.local/')) {
    push('.gitignore 缺少 .local/ 这一条本机例外', '.gitignore', '');
  }

  for (const file of files) {
    if (file.startsWith('.local/') || file.startsWith('.worktrees/')) push('跟踪文件落进本机侧', file, '');
    if (!CODE_EXT.test(file) || LOCAL_LITERAL_ALLOWED.has(file)) continue;
    const text = readText(join(root, file));
    if (text === undefined) continue;
    for (const line of text.split(/\r?\n/)) {
      // `.local/` 字面只按「相对路径起点」认定：前一个是 `~`／`/`／反斜杠／其余路径字符
      // （词、点、连字符）的属于更长路径——Unix 用户数据标准位置 `~/.local/share/…`、
      // `/home/u/.local/…` 与 `$HOME/.local/…` 都是合法用户路径，不是本仓内仓引用。XDG 用户
      // 数据相对形态 `.local/share/<普通段>`（含测试夹具构造的相对路径）整体豁免，且仅当
      // `share/` 之后的路径段全部是普通名称（无 `..` 穿越、无空段）——带穿越段的写法
      // （如 `.local/share/../docs/…`）不是用户数据形态，仍按仓库内部引用拦截。本仓内仓
      // 目录结构没有 share/ 子树，豁免不产生真实泄漏面；仓库相对引用（行首、空白、引号、
      // 括号后直接 `.local/`）仍全量拦截。
      const residual = line.replace(
        /(^|[\s"'(=,])\.local\/share\/([^\s"'`)\]]*)/gu,
        (match, lead, rest) =>
          rest.length === 0 || rest.split('/').every((segment) => /^(?!\.\.?$)[\w.@+-]+$/u.test(segment))
            ? lead
            : match,
      );
      if (/(^|[^\w./\\~\-])\.local\//.test(residual)) {
        push('源码直接写 .local/ 字面（应经 tools/local-config.mjs 取配置）', file, line.trim().slice(0, 60));
        break;
      }
    }
  }
  return violations;
}

/**
 * 单文件大小（字节）；不可 stat 或不是普通文件为 undefined。
 * @param {string} full - 绝对路径。
 * @returns {number|undefined} 字节数。
 */
function fileSizeOf(full) {
  try {
    const stat = statSync(full);
    return stat.isFile() ? stat.size : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 全量检查。
 *
 * 超过单文件上限的文本逐文件登记 `skipped-oversize`（含实际字节数与上限）：内容判据
 * 没有覆盖这些文件，读数与退出码都不得把「未扫」表现为「已扫且无违规」。
 * @param {string} [root] - 仓库根。
 * @returns {{files: number, scanned: number, skipped: object[], violations: object[], source: string}} 结果。
 */
export function runCheck(root = ROOT) {
  const { files, source } = enumerateTracked(root);
  const violations = checkStructure(root, files);
  // 可引用的公开问题编号按待检根的文档现算，不沿用本仓的清单。
  const publicIssueIds = publicIssueIdsOf(root);
  const skipped = [];
  let scanned = 0;
  for (const file of files) {
    const exempt = EXEMPT.get(file);
    if (exempt?.rules === 'all') continue;
    const full = join(root, file);
    const size = fileSizeOf(full);
    if (size !== undefined && size > MAX_SCAN_BYTES) {
      skipped.push({ file, reason: 'skipped-oversize', bytes: size, limit: MAX_SCAN_BYTES });
      continue;
    }
    const text = readText(full);
    if (text === undefined) continue;
    scanned++;
    violations.push(...scanText(normalizeIntegrity(text), {
      file,
      publicIssueIds,
      skipRules: Array.isArray(exempt?.rules) ? exempt.rules : undefined,
    }));
  }
  return { files: files.length, scanned, skipped, source, violations };
}

/**
 * 检查结果的退出码：有违规 1；无违规但有超限未扫 2（覆盖缺口不得以 0 静默）；全绿 0。
 * 两者同时在场时按已确认的违规退出 1（覆盖缺口另在读数段落列明）。
 * @param {{violations?: object[], skipped?: object[]}} result - `runCheck` 结果。
 * @returns {0|1|2} 退出码。
 */
export function exitCodeOf(result) {
  if (Array.isArray(result?.violations) && result.violations.length > 0) return 1;
  if (Array.isArray(result?.skipped) && result.skipped.length > 0) return 2;
  return 0;
}

/**
 * 豁免件的「发布前待办」审计。
 *
 * 豁免的本意是让判据对准**发布范围**（临时工单在完工前合法地躺在仓里，不该让整条判据变红）。
 * 但豁免有个危险副作用：豁免文件若仍被 git 跟踪会随仓发布；故豁免文件每次运行报出命中数，
 * 与主判据分开陈述。
 * @param {string} root - 仓库根。
 * @returns {Array<{file: string, reason: string, hits: number}>} 待办列表。
 */
export function auditExempt(root = ROOT) {
  const pending = [];
  for (const [file, entry] of EXEMPT) {
    if (entry.audit !== true) continue;
    const text = readText(join(root, file));
    if (text === undefined) continue;
    const hits = scanText(normalizeIntegrity(text), { file }).length;
    if (hits > 0) pending.push({ file, reason: entry.reason, hits });
  }
  return pending;
}

/** CLI 入口支持的参数与退出码说明（未知参数时随错误一并打印）。 */
const USAGE = [
  '用法：',
  '  node tools/check-public-surface.mjs              # 全绿退出 0，有违规退出 1',
  '  node tools/check-public-surface.mjs --verbose    # 打印每条违规的全部命中',
  '未知参数退出 2：本检查器只检查源码仓库，没有解包目录模式；包内容检查用 node tools/check-docs.mjs --package <目录>。',
].join('\n');

/**
 * 解析命令行参数（与 process.argv 同形：argv[0] 为 node，argv[1] 为脚本路径）。
 * 只认 `--verbose`，其余一律报错。本检查器的三类判据都面向源码仓库（跟踪文件、`.gitignore`、
 * 本机指纹与内部引用），没有「解包目录」模式；静默忽略未知参数会让调用方以为包已检查，
 * 实际检查的是仓库且退出 0，所以未知参数必须显式拒绝，且在扫描前拒绝。
 * @param {string[]} argv - 命令行参数。
 * @returns {{verbose: boolean, error?: string}} `verbose` 为是否打印全部命中；`error` 在场时为应报告的错误。
 */
export function parseCliArgs(argv) {
  const args = argv.slice(2);
  const unknown = args.filter((arg) => arg !== '--verbose');
  if (unknown.length > 0) {
    return { verbose: false, error: `未知参数：${unknown.map((arg) => JSON.stringify(arg)).join(' ')}` };
  }
  return { verbose: args.includes('--verbose') };
}

/** CLI 入口。 */
export function main(argv = process.argv) {
  const parsed = parseCliArgs(argv);
  if (parsed.error !== undefined) {
    console.error(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  const verbose = parsed.verbose;
  const result = runCheck(ROOT);
  const pending = auditExempt(ROOT);
  const byRule = new Map();
  for (const violation of result.violations) {
    const key = `${violation.rule}\u0000${violation.label}`;
    if (!byRule.has(key)) byRule.set(key, []);
    byRule.get(key).push(violation);
  }

  console.log(`公开范围边界检查：受检文件 ${result.files} 个（扫描内容 ${result.scanned} 个，超限未扫 ${result.skipped.length} 个），豁免 ${EXEMPT.size} 个`);
  console.log(`文件枚举：${result.source}`);
  for (const [file, entry] of EXEMPT) {
    const scope = Array.isArray(entry.rules) ? `（只豁免：${entry.rules.join('、')}）` : '（整文件）';
    console.log(`  豁免：${file} ${scope} —— ${entry.reason}`);
  }
  if (result.violations.length === 0 && result.skipped.length === 0) {
    console.log('全绿：结构判据通过；本机指纹零命中；内部引用零命中。');
  } else if (result.violations.length > 0) {
    console.log(`违规 ${result.violations.length} 处，分布在 ${byRule.size} 条判据上：\n`);
    for (const [key, hits] of [...byRule].sort((a, b) => b[1].length - a[1].length)) {
      const [rule, label] = key.split('\u0000');
      console.log(`[${rule}] ${label} —— ${hits.length} 处`);
      for (const hit of verbose ? hits : hits.slice(0, 5)) {
        const where = hit.line > 0 ? `${hit.file}:${hit.line}:${hit.column}` : hit.file;
        console.log(`    ${where}  ${hit.match}`);
      }
      if (!verbose && hits.length > 5) console.log(`    …另有 ${hits.length - 5} 处（--verbose 看全）`);
    }
  }
  // 超限未扫是覆盖缺口：内容判据没有检查这些文件，不能与「已扫且干净」混为一谈。
  if (result.skipped.length > 0) {
    console.log(`\n⚠ 未扫描内容：${result.skipped.length} 个文件超过单文件上限 ${MAX_SCAN_BYTES} 字节（skipped-oversize）——其内容未经本检查：`);
    for (const item of result.skipped) {
      console.log(`  ${item.file}：${item.bytes} 字节（上限 ${item.limit}）`);
    }
  }

  // 发布前待办：豁免件仍在公开层里就一定会随仓发布。这一段的读数**不参与退出码**——
  // 它说的是另一件事（发布范围之外还躺着什么），混进主判据会让「发布范围干净」这句话失焦。
  if (pending.length > 0) {
    console.log('\n⚠ 发布前待办：以下豁免件仍在公开层内，发布时会随仓一起公开——');
    for (const item of pending) {
      console.log(`  ${item.file}：${item.hits} 处命中（豁免理由：${item.reason}）`);
    }
    console.log('  处置：发布前先判断材料去留并核验所属仓；需保留的当前内容先核实已留痕，再移出本公开仓或删除，最后重跑本检查确认本段消失。');
  }
  return exitCodeOf(result);
}

// 相对路径比较（不经 URL 拼接）：Windows 上 `file://D:/…` 会被解析成 host 段，
// 与 import.meta.url 的 `file:///D:/…` 不相等，直接跑会静默什么都不做。
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
