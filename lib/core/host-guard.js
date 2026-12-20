/**
 * 宿主守卫（design §11.1、INV-12）：核对包版本声明与运行中的宿主接口依赖。
 *
 * 守卫回答两个问题：
 * 1. 本包声明的准入集合是否自洽——`engines.dsh` 与七项宿主 peer 范围必须归一为同一组
 *    「`||` 连接的精确版本」，不以无上界范围或版本豁免代替逐版适配；
 * 2. 当前进程实际解析到的 `dsh-app-boot`、`dsh-llm`、`dsh-official-bundles`、`dsh-typert-protocol`、
 *    `dsh-user-approval`、`dsh-sandbox-policy`、`dsh-permission-presets` 是否同属一个目标 RC、
 *    同一棵依赖树，且在准入集合内。
 *
 * 混版或混树是无效环境：守卫失败时插件不注册应答者（design §2.10），调用方记录
 * 实际版本与来源。本模块不解析模块、不读配置，只接受注入的解析与文件读取函数，
 * 因此可在离线测试里用假树核对正反例。
 * @module dsh-approve-for-me/core/host-guard
 */
import { realpathSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GUARD_PACKAGES } from './constants.js';

/** 严格 semver 精确形：`X.Y.Z` 或 `X.Y.Z-预发布`，无前导 `v`、无范围操作符、无构建元数据。 */
const NUMERIC = '(?:0|[1-9]\\d*)';
const PRERELEASE_SEGMENT = `(?:${NUMERIC}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)`;
const EXACT_VERSION = new RegExp(`^${NUMERIC}\\.${NUMERIC}\\.${NUMERIC}(?:-${PRERELEASE_SEGMENT}(?:\\.${PRERELEASE_SEGMENT})*)?$`, 'u');

/**
 * 归一一处版本声明。
 * @param {unknown} declaration - 声明原文，须为 `||` 连接的精确版本字符串。
 * @param {string} label - 声明位置名，用于报错定位。
 * @returns {{ok: true, versions: string[]}} 去重后的成员（保持出现顺序）。
 * @returns {{ok: false, error: string}} 声明缺席或含非法段。
 */
export function normalizeDeclaration(declaration, label) {
  if (typeof declaration !== 'string') return { ok: false, error: `${label} 未声明任何版本` };
  const seen = new Set();
  for (const raw of declaration.split('||')) {
    const segment = raw.trim();
    if (!EXACT_VERSION.test(segment)) {
      return { ok: false, error: `${label} 含非精确版本段「${segment}」：准入声明只能用 || 连接的精确版本` };
    }
    seen.add(segment);
  }
  return { ok: true, versions: [...seen] };
}

/** 本包准入声明：engines.dsh 与七项宿主 peer，八处范围必须归一为同一集合。 */
const ADMISSION_SOURCES = Object.freeze([
  { key: 'engines.dsh', read: (pkg) => pkg?.engines?.dsh },
  { key: 'peerDependencies.@deepseek-ai/dsh-app-boot', read: (pkg) => pkg?.peerDependencies?.['@deepseek-ai/dsh-app-boot'] },
  { key: 'peerDependencies.@deepseek-ai/dsh-llm', read: (pkg) => pkg?.peerDependencies?.['@deepseek-ai/dsh-llm'] },
  { key: 'peerDependencies.@deepseek-ai/dsh-official-bundles', read: (pkg) => pkg?.peerDependencies?.['@deepseek-ai/dsh-official-bundles'] },
  { key: 'peerDependencies.@deepseek-ai/dsh-typert-protocol', read: (pkg) => pkg?.peerDependencies?.['@deepseek-ai/dsh-typert-protocol'] },
  { key: 'peerDependencies.@deepseek-ai/dsh-user-approval', read: (pkg) => pkg?.peerDependencies?.['@deepseek-ai/dsh-user-approval'] },
  { key: 'peerDependencies.@deepseek-ai/dsh-sandbox-policy', read: (pkg) => pkg?.peerDependencies?.['@deepseek-ai/dsh-sandbox-policy'] },
  { key: 'peerDependencies.@deepseek-ai/dsh-permission-presets', read: (pkg) => pkg?.peerDependencies?.['@deepseek-ai/dsh-permission-presets'] },
]);

/**
 * 从本包 package.json 取准入集合；六处声明（engines.dsh 与五项 peer）逐一归一后必须相等（不取并集——并集会遮蔽不一致）。
 * @param {object} pkg - 已解析的 package.json。
 * @returns {{ok: true, members: string[]} | {ok: false, errors: string[]}}
 */
export function admissionOf(pkg) {
  const sets = [];
  for (const source of ADMISSION_SOURCES) {
    const result = normalizeDeclaration(source.read(pkg), source.key);
    if (!result.ok) return { ok: false, errors: [result.error] };
    sets.push({ key: source.key, versions: result.versions });
  }
  const errors = [];
  for (let i = 1; i < sets.length; i += 1) {
    const a = sets[0];
    const b = sets[i];
    const onlyInA = a.versions.filter((v) => !b.versions.includes(v));
    const onlyInB = b.versions.filter((v) => !a.versions.includes(v));
    if (onlyInA.length > 0 || onlyInB.length > 0) {
      const diff = [...onlyInA.map((v) => `仅 ${a.key} 有 ${v}`), ...onlyInB.map((v) => `仅 ${b.key} 有 ${v}`)].join('、');
      errors.push(`${a.key} 与 ${b.key} 归一后的准入集合不一致：${diff}`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, members: [...new Set(sets[0].versions)].sort() };
}

/**
 * 从解析结果 URL 定位包目录：取最后一个 `node_modules/@deepseek-ai/<name>/` 段。
 * 解析结果可能指向包内任意文件（`lib/index.js`、`lib/types/index.js` 等），因此按段定位而不是
 * 逐级向上找 package.json——后者在 pnpm 的 `.pnpm` 布局里会误命中外层的无关 manifest。
 * @param {string} resolvedUrl - 模块解析器返回的 URL。
 * @param {string} packageName - 形如 `@deepseek-ai/dsh-llm`。
 * @returns {{packageDir: string, treeDir: string} | undefined} 包目录与其所在 `node_modules` 目录；定位不到返回 `undefined`。
 */
export function locatePackage(resolvedUrl, packageName) {
  if (typeof resolvedUrl !== 'string' || resolvedUrl.length === 0) return undefined;
  const marker = new RegExp(`(?:^|[\\\\/])node_modules[\\\\/]${packageName.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}[\\\\/]`, 'u').exec(resolvedUrl);
  if (marker === null) return undefined;
  const packageDir = resolvedUrl.slice(0, marker.index + marker[0].length - 1);
  const modulesEnd = resolvedUrl.indexOf('node_modules', marker.index) + 'node_modules'.length;
  return { packageDir, treeDir: resolvedUrl.slice(0, modulesEnd) };
}

/**
 * 由包目录的**物理路径**推导所属依赖树根（design §11.1「同一棵依赖树」）。
 * - 常规布局 `<root>/node_modules/@scope/<pkg>` → `<root>`；
 * - pnpm 布局 `<root>/node_modules/.pnpm/<pkg>@<ver>/node_modules/@scope/<pkg>` → `<root>/node_modules`
 *   （各包的符号链接展开后都落在同一个 `.pnpm` 下，不会误判混树）。
 * 取物理路径后比较：两个发布目录各自用符号链接指向不同的真实树时，仍能分辨混树。
 * @param {string} packageDir - 已展开符号链接的包目录（file URL 或绝对路径）。
 * @returns {string} 树根标识；定位不到 `node_modules` 时返回原路径。
 */
export function treeRootOf(packageDir) {
  if (typeof packageDir !== 'string' || packageDir.length === 0) return String(packageDir);
  const normalized = packageDir.replace(/\\/gu, '/').replace(/\/$/u, '');
  const marker = '/node_modules/';
  const index = normalized.lastIndexOf(marker);
  if (index < 0) return normalized;
  const modulesDir = normalized.slice(0, index + marker.length - 1);
  const pnpmIndex = modulesDir.lastIndexOf('/.pnpm/');
  if (pnpmIndex >= 0) return modulesDir.slice(0, pnpmIndex);
  return modulesDir.slice(0, -'/node_modules'.length);
}

/**
 * 执行守卫。
 * @param {object} options
 * @param {object} options.pkg - 本包 package.json（已解析）。
 * @param {(specifier: string) => string} options.resolve - 模块解析函数（如 `import.meta.resolve`）。
 * @param {(packageDir: string) => object} options.readManifest - 读取包目录下的 package.json。
 * @param {(path: string) => string} [options.realpath] - 取物理路径（展开符号链接），用于同树比较；缺省原样返回。
 * @param {string} [options.installAnchor] - 运行中的宿主 `@deepseek-ai/dsh` 的 package.json 绝对路径或 file URL
 *   （来自 `profileContext.installAnchor`）；缺席、不可读或与同树 peer 版本/依赖树不一致时拒绝。
 * @returns {{ok: true, members: string[], packages: Array<{name: string, version: string, tree: string, real: string}>,
 *   host: {name: string, version: string, tree: string, real: string}} |
 *   {ok: false, reason: string, members?: string[], packages?: Array<object>}}
 */
export function checkHostTree({ pkg, resolve, readManifest, realpath = (p) => p, installAnchor } = {}) {
  const admission = admissionOf(pkg);
  if (!admission.ok) return { ok: false, reason: `准入声明不可解析：${admission.errors.join('；')}` };
  const members = admission.members;
  const packages = [];
  for (const name of GUARD_PACKAGES) {
    let resolved;
    try {
      resolved = resolve(name);
    } catch (error) {
      return { ok: false, reason: `${name} 无法解析：${String(error?.message ?? error)}`, members, packages };
    }
    const located = locatePackage(resolved, name);
    if (located === undefined) {
      return { ok: false, reason: `${name} 解析结果不在 node_modules/${name}/ 下：${resolved}`, members, packages };
    }
    let real;
    try {
      real = realpath(located.packageDir);
    } catch {
      real = located.packageDir;
    }
    let manifest;
    try {
      manifest = readManifest(real);
    } catch (error) {
      return { ok: false, reason: `${name} 的 package.json 不可读：${String(error?.message ?? error)}`, members, packages };
    }
    if (manifest?.name !== name) {
      return { ok: false, reason: `${name} 解析到的包名为 ${String(manifest?.name)}（来源 ${real}）`, members, packages };
    }
    packages.push({ name, version: String(manifest.version), tree: treeRootOf(real), real, resolved });
  }
  const first = packages[0];
  for (const entry of packages) {
    if (!members.includes(entry.version)) {
      return { ok: false, reason: `${entry.name} 实体版本 ${entry.version} 不在准入集合 [${members.join('、')}] 内（来源 ${entry.resolved}）`, members, packages };
    }
    if (entry.version !== first.version) {
      return { ok: false, reason: `混版：${first.name}=${first.version}、${entry.name}=${entry.version}（须来自同一目标 RC）`, members, packages };
    }
    if (entry.tree !== first.tree) {
      return { ok: false, reason: `混树：${first.name} 与 ${entry.name} 解析自不同依赖树（${first.tree} ≠ ${entry.tree}）`, members, packages };
    }
  }
  // 运行宿主本身也须在同一目标 RC、同一依赖树内，不能让另一棵内部自洽的宿主树冒充。
  if (typeof installAnchor !== 'string' || installAnchor.length === 0) {
    return { ok: false, reason: '无法取得运行中的宿主安装清单路径（profileContext.installAnchor），不接管审批', members, packages };
  }
  let anchorPath;
  try {
    anchorPath = installAnchor.startsWith('file:') ? fileURLToPath(installAnchor) : installAnchor;
  } catch (error) {
    return { ok: false, reason: `运行中的宿主安装路径不可解析：${String(error?.message ?? error)}`, members, packages };
  }
  const hostDir = dirname(anchorPath);
  let hostReal;
  try {
    hostReal = realpath(hostDir);
  } catch {
    hostReal = hostDir;
  }
  let hostManifest;
  try {
    hostManifest = readManifest(hostReal);
  } catch (error) {
    return { ok: false, reason: `运行中的宿主 package.json 不可读：${String(error?.message ?? error)}`, members, packages };
  }
  if (hostManifest?.name !== '@deepseek-ai/dsh') {
    return { ok: false, reason: `运行中的宿主包名为 ${String(hostManifest?.name)}（来源 ${hostReal}），不是 @deepseek-ai/dsh`, members, packages };
  }
  const host = {
    name: hostManifest.name,
    version: String(hostManifest.version),
    tree: treeRootOf(hostReal),
    real: hostReal,
  };
  if (!members.includes(host.version)) {
    return { ok: false, reason: `运行中的宿主 ${host.name} 版本 ${host.version} 不在准入集合 [${members.join('、')}] 内（来源 ${anchorPath}）`, members, packages };
  }
  if (host.version !== first.version) {
    return { ok: false, reason: `混版：运行中的宿主 ${host.name}=${host.version} 与宿主接口 ${first.name}=${first.version} 不一致（须来自同一目标 RC）`, members, packages };
  }
  if (host.tree !== first.tree) {
    return { ok: false, reason: `混树：运行中的宿主 ${host.name} 与宿主接口 ${first.name} 解析自不同依赖树（${host.tree} ≠ ${first.tree}）`, members, packages };
  }
  return { ok: true, members, packages, host };
}

/**
 * 供 Node 运行时使用的默认读取函数：按 file URL 或绝对路径（含 Windows 反斜杠路径）读包目录下的 package.json。
 * @param {string} packageDir - 包目录（file URL 或绝对路径）。
 * @returns {object} 解析后的 manifest。
 */
export function readManifestFromUrl(packageDir) {
  const base = packageDir.endsWith('/') || packageDir.endsWith('\\') ? packageDir : `${packageDir}/`;
  const url = base.startsWith('file:') ? new URL('package.json', base) : new URL('package.json', pathToFileURL(base));
  return JSON.parse(readFileSync(url, 'utf8'));
}

/**
 * 默认物理路径函数：展开符号链接后返回普通路径，使同树比较不受 pnpm 符号链接布局影响。
 * 取不到物理路径时退回路径原样；不同格式的退回值可能把同树误判为混树，方向是不会放行无效环境。
 * @param {string} path - file URL 或绝对路径。
 * @returns {string} 物理路径。
 */
export function defaultRealpath(path) {
  const plain = path.startsWith('file:') ? fileURLToPath(path) : path;
  try {
    return realpathSync(plain);
  } catch {
    return plain;
  }
}
