// lib/core/restricted-sources.js — 受控调查的受限来源路径表。
// 只跳过宿主会话日志目录与插件自身记录目录（需求 §3.2、§1.2.1）；其余读写边界以 DSH 宿主实际权限为准。
// 来源表由装配方按本次部署注入；本模块只做路径字符串比较，不访问目标，不解析链接。

import path from 'node:path';

/** 受限来源类别闭集：宿主会话日志目录与插件自身记录目录。 */
export const RESTRICTED_SOURCE_KINDS = Object.freeze([
  'session-storage',
  'plugin-private',
]);

function pathModuleOf(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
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
 * 规范化注入的受限来源条目。只保留闭集内类别；相对根没有可比较的实际位置，忽略。
 * @returns {{entries: object[]}}
 */
function normalizeEntries(rawEntries, platform) {
  const module = pathModuleOf(platform);
  const entries = [];
  for (const raw of Array.isArray(rawEntries) ? rawEntries : []) {
    if (raw === null || raw === undefined) continue;
    if (typeof raw.kind !== 'string' || !RESTRICTED_SOURCE_KINDS.includes(raw.kind)) continue;
    const rootsRaw = raw.roots ?? raw.paths ?? (typeof raw.root === 'string' ? [raw.root] : raw.root);
    const roots = (Array.isArray(rootsRaw) ? rootsRaw : [rootsRaw])
      .filter((item) => typeof item === 'string' && item.length > 0 && module.isAbsolute(item))
      .map((item) => module.resolve(item));
    if (roots.length === 0) continue;
    entries.push({
      kind: raw.kind,
      state: 'restricted',
      roots: uniqueStrings(roots),
      ...(typeof raw.reason === 'string' && raw.reason.length > 0 ? { reason: raw.reason } : {}),
    });
  }
  return { entries };
}

/**
 * 建立受限来源路径表。
 * @param {object} [input]
 * @param {string} [input.platform]
 * @param {object[]} [input.entries] - `{kind: 'session-storage'|'plugin-private', roots: string[], reason?}`。
 * @returns {{platform: string, entries: readonly object[], configured: boolean, configuredKinds: readonly string[], check: Function}}
 */
export function createRestrictedSources(input = {}) {
  const platform = input.platform ?? process.platform;
  const normalized = normalizeEntries(input.entries, platform);
  const entries = normalized.entries;
  const configuredKinds = uniqueStrings(entries.map((entry) => entry.kind));
  const configured = configuredKinds.length > 0;
  /** 按最长匹配根决定类别。 */
  function check(absolute) {
    if (typeof absolute !== 'string' || absolute.length === 0) return { status: 'unrestricted' };
    let best;
    for (const entry of entries) {
      for (const root of entry.roots) {
        if (!isWithinRoot(absolute, root, platform)) continue;
        if (best === undefined || comparable(root, platform).length > comparable(best.root, platform).length) {
          best = { status: 'restricted', kind: entry.kind, root, ...(entry.reason === undefined ? {} : { reason: entry.reason }) };
        }
      }
    }
    return best ?? { status: 'unrestricted' };
  }
  return {
    platform,
    entries: Object.freeze(entries.map((entry) => Object.freeze({ ...entry, roots: Object.freeze(entry.roots) }))),
    configured,
    configuredKinds: Object.freeze(configuredKinds),
    check,
  };
}

/** 把受限判断转成稳定错误码：受限来源返回 `SOURCE_RESTRICTED`，其余 undefined。 */
export function restrictedSourceCode(status) {
  return status === 'restricted' ? 'SOURCE_RESTRICTED' : undefined;
}

export default createRestrictedSources;
