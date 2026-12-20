// lib/core/restricted-sources.js — 受控调查的受限来源路径表（design §4.2、§4.4）。
// 会话存储、附件/溢出根、命令输出私有目录、进程虚拟文件系统与插件私有数据不属于本机可读调查范围。
// 来源表由装配方按本次部署注入；本模块只做路径字符串比较，不访问目标，不解析链接。
// 未确认是否落在受限来源时返回 unknown，调用方按未核实来源跳过，不当作普通本机路径读取。

import path from 'node:path';

/** 受限来源类别闭集。 */
export const RESTRICTED_SOURCE_KINDS = Object.freeze([
  'session-storage',
  'attachment-store',
  'spill-store',
  'command-output',
  'process-vfs',
  'plugin-private',
  'source-index',
]);

/** 平台默认就已知的进程虚拟文件系统根；其余部署相关根由装配方注入。 */
const DEFAULT_ENTRIES = Object.freeze({
  posix: Object.freeze([Object.freeze({ kind: 'process-vfs', roots: Object.freeze(['/proc']), state: 'restricted' })]),
  win32: Object.freeze([]),
});

function pathModuleOf(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** 路径比较形式：消去 `.`/`..`，Windows 统一分隔符并忽略大小写。 */
function comparable(value, platform) {
  const module = pathModuleOf(platform);
  const resolved = module.resolve(value);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** target 是否等于 root 或位于 root 之下（按路径段边界，不按字符串前缀）。 */
export function isWithinRoot(target, root, platform = process.platform) {
  if (typeof target !== 'string' || typeof root !== 'string' || target.length === 0 || root.length === 0) return false;
  const module = pathModuleOf(platform);
  if (!module.isAbsolute(target) || !module.isAbsolute(root)) return false;
  const candidate = comparable(target, platform);
  const base = comparable(root, platform);
  const separator = platform === 'win32' ? '\\' : '/';
  const rootLike = base === separator || /^[a-z]:\\$/u.test(base);
  if (rootLike) return candidate.startsWith(base);
  const trimmed = base.replace(/[\\/]+$/u, '');
  return candidate === trimmed || candidate.startsWith(`${trimmed}${separator}`);
}

/**
 * 规范化注入的受限来源条目。条目可给出 `roots`（或 `paths`/`root`）与状态：
 * `restricted`（默认）或 `unknown`；类别不在闭集内时保留为 `unknown`，不丢成未受限。
 */
function normalizeEntries(rawEntries, platform) {
  const module = pathModuleOf(platform);
  const entries = [];
  for (const raw of Array.isArray(rawEntries) ? rawEntries : []) {
    if (raw === null || raw === undefined) continue;
    const rootsRaw = raw.roots ?? raw.paths ?? (typeof raw.root === 'string' ? [raw.root] : raw.root);
    const roots = (Array.isArray(rootsRaw) ? rootsRaw : [rootsRaw])
      .filter((item) => typeof item === 'string' && item.length > 0 && module.isAbsolute(item))
      .map((item) => module.resolve(item));
    if (roots.length === 0) continue;
    const kindKnown = typeof raw.kind === 'string' && RESTRICTED_SOURCE_KINDS.includes(raw.kind) && raw.unverified !== true;
    const state = raw.state === 'unknown' || raw.unverified === true || !kindKnown ? 'unknown' : 'restricted';
    entries.push({
      kind: kindKnown ? raw.kind : (typeof raw.kind === 'string' ? raw.kind : 'unknown'),
      state,
      roots,
      ...(typeof raw.reason === 'string' && raw.reason.length > 0 ? { reason: raw.reason } : {}),
    });
  }
  return entries;
}

/**
 * 建立受限来源路径表。
 * @param {object} [input]
 * @param {string} [input.platform]
 * @param {object[]} [input.entries] - `{kind, roots: string[], state?: 'restricted'|'unknown', reason?}`；也可用 `paths`/`root`。
 * @param {boolean} [input.defaults] - 是否并入平台默认根（POSIX 的 /proc）；默认 true。
 */
export function createRestrictedSources(input = {}) {
  const platform = input.platform ?? process.platform;
  const entries = [
    ...(input.defaults === false ? [] : DEFAULT_ENTRIES[platform === 'win32' ? 'win32' : 'posix']),
    ...normalizeEntries(input.entries, platform),
  ];
  /** 按最长匹配根决定类别；unknown 优先于不受限，同类按注入顺序。 */
  function check(absolute) {
    if (typeof absolute !== 'string' || absolute.length === 0) return { status: 'unrestricted' };
    let best;
    let bestLength = -1;
    for (const entry of entries) {
      for (const root of entry.roots) {
        if (!isWithinRoot(absolute, root, platform)) continue;
        const length = comparable(root, platform).length;
        if (length > bestLength || (length === bestLength && entry.state === 'unknown' && best?.status === 'restricted')) {
          best = { status: entry.state, kind: entry.kind, root, ...(entry.reason === undefined ? {} : { reason: entry.reason }) };
          bestLength = length;
        }
      }
    }
    return best ?? { status: 'unrestricted' };
  }
  return {
    platform,
    entries: Object.freeze(entries.map((entry) => Object.freeze({ ...entry, roots: Object.freeze(entry.roots) }))),
    check,
  };
}

/** 把不受限判断转成稳定错误码：受限来源直接拒绝；来源范围不明按未核实拒绝。 */
export function restrictedSourceCode(status) {
  if (status === 'restricted') return 'SOURCE_RESTRICTED';
  if (status === 'unknown') return 'SOURCE_UNVERIFIED';
  return undefined;
}

export default createRestrictedSources;
