/**
 * 本地盘符类型缓存与挂载分类。
 *
 * Windows：首次遇到某盘符时只查询该盘符的 `DriveType`（不读映射目标或 `ProviderName`，因此不会因查询本身联系服务器），
 * 成功结果（`local` / `network`）缓存到进程结束；查询失败不缓存、不记为共享盘，调用方本次按 `PATH_DRIVE_UNVERIFIED`
 * 跳过并告知模型，下次再查。没有轮询、定时器或健康告警。
 *
 * 非 Windows：按本地挂载表判断挂载类别（`network` / `local` / `unknown`），不触达目标路径。
 *
 * @module dsh-approve-for-me/core/drive-types
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { runFixedCommand, systemRootOf, windowsPowerShellPath } from './local-exec.js';

/** 单次盘符查询上限（毫秒）。 */
export const DRIVE_TYPES_TIMEOUT_MS = 3000;
const MAX_OUTPUT_BYTES = 64 * 1024;

/** 单盘符固定只读脚本；`letter` 只允许 A–Z。 */
export function driveQueryScript(letter) {
  const key = /^[A-Za-z]$/u.test(letter) ? letter.toUpperCase() : 'C';
  return `$ErrorActionPreference = 'Stop'\nGet-CimInstance Win32_LogicalDisk -Filter "DeviceID='${key}:'" -Property DeviceID,DriveType | Select-Object DeviceID,DriveType | ConvertTo-Json -Compress`;
}

/** DriveType：2 可移动、3 固定、5 光盘、6 RAM 盘视为本地；4 网络；0/缺失为未知。 */
export function driveClassOfType(value) {
  const type = typeof value === 'number' ? value : Number(value);
  if (type === 2 || type === 3 || type === 5 || type === 6) return 'local';
  if (type === 4) return 'network';
  return 'unknown';
}

/**
 * 解析单盘符查询的 JSON 输出（单盘时 PowerShell 返回对象）。无法解析或没有有效条目时返回空表。
 * @param {string} stdout
 * @returns {Map<string, 'local'|'network'|'unknown'>}
 */
export function parseDriveTable(stdout) {
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  const table = new Map();
  if (text.length === 0) return table;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return table;
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const deviceId = typeof item.DeviceID === 'string' ? item.DeviceID.trim() : '';
    if (!/^[a-zA-Z]:$/u.test(deviceId)) continue;
    table.set(deviceId[0].toUpperCase(), driveClassOfType(item.DriveType));
  }
  return table;
}

/**
 * 结算已登记的残留等待：查询在到点/取消后仍正常完成（`code===0`，没有取消、超时或启动错误）时，
 * 进程已经退出，不能再记成 `unconfirmed`（竞态）；其余交给复核窗口再核。
 * @param {object | undefined} result - 固定命令返回。
 * @returns {{status: 'exited-late'|'unconfirmed', waitedMs: number}}
 */
export function residualOutcomeOf(result) {
  if (result !== undefined && result !== null && result.stop === undefined && result.cancelled !== true
    && result.timedOut !== true && result.spawnError === undefined && result.code === 0) {
    return { status: 'exited-late', waitedMs: 0 };
  }
  const stop = result?.stop ?? {};
  const exited = stop.direct === 'exited' && stop.descendants !== 'unconfirmed';
  return { status: exited ? 'exited-late' : 'unconfirmed', waitedMs: Number.isFinite(stop.waitedMs) ? stop.waitedMs : 0 };
}

/** 已知网络文件系统类型：只有闭集内才判为 network。 */
const NETWORK_MOUNT_TYPES = new Set(['nfs', 'nfs4', 'cifs', 'smbfs', 'smb3', '9p', 'fuse.sshfs', 'sshfs']);
/** 已知本地文件系统类型：裸 `fuse` 可能本地也可能远程，按 unknown。 */
const LOCAL_MOUNT_TYPES = new Set([
  'ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'tmpfs', 'overlay', 'zfs', 'f2fs', 'vfat', 'exfat', 'ntfs', 'ntfs3', 'fuseblk',
  'apfs', 'hfs', 'hfsplus', 'ufs',
]);

/**
 * 挂载类型归类：闭集外（含裸 `fuse`）一律 `unknown`；macOS 的 autofs `/net`、`/home`
 * 是触发式网络挂载，按 `network`。
 * @param {unknown} fstype
 * @param {{platform?: string, mountPoint?: string}} [options]
 * @returns {'local'|'network'|'unknown'}
 */
export function mountClassOfType(fstype, { platform = process.platform, mountPoint } = {}) {
  const type = typeof fstype === 'string' ? fstype.trim().toLowerCase() : '';
  if (NETWORK_MOUNT_TYPES.has(type)) return 'network';
  if (type === 'autofs' && platform === 'darwin' && typeof mountPoint === 'string'
    && (mountPoint === '/net' || mountPoint.startsWith('/net/') || mountPoint === '/home' || mountPoint.startsWith('/home/'))) {
    return 'network';
  }
  if (LOCAL_MOUNT_TYPES.has(type)) return 'local';
  return 'unknown';
}

/** 反转义 Linux mountinfo 挂载点里的八进制写法（空格、制表符、换行、反斜杠）。 */
export function unescapeMountPoint(text) {
  return typeof text === 'string' ? text.replace(/\\(040|011|012|134)/gu, (_, code) => String.fromCharCode(Number.parseInt(code, 8))) : '';
}

/**
 * 解析 Linux `/proc/self/mountinfo`：第 5 字段为挂载点，分隔符 `-` 之后第一项为 fstype。
 * @param {string} text
 * @returns {Map<string, string>} 挂载点 → fstype。
 */
export function parseMountInfo(text) {
  const table = new Map();
  for (const line of String(text ?? '').split('\n')) {
    if (line.trim().length === 0) continue;
    const fields = line.trim().split(/\s+/u);
    if (fields.length < 6) continue;
    const separator = fields.indexOf('-', 6);
    if (separator < 0 || separator + 1 >= fields.length) continue;
    const mountPoint = path.posix.normalize(unescapeMountPoint(fields[4]));
    const fstype = fields[separator + 1].trim().toLowerCase();
    if (fstype.length > 0) table.set(mountPoint.length > 1 ? mountPoint.replace(/\/+$/u, '') : '/', fstype);
  }
  return table;
}

/**
 * 解析 macOS `/sbin/mount` 输出：每行 `<设备> on <挂载点> (<类型>, <选项>…)`。
 * 设备名与挂载点都可能含 ` on `：先按行尾最后一个 ` (` 与末尾 `)` 切出前缀和类型，
 * 再枚举前缀中每个 ` on ` 位置，只保留设备名非空、挂载点以 `/` 开头的候选。
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseMacMountOutput(text) {
  const table = new Map();
  const normalizeMountPoint = (mountPoint) => (mountPoint.length > 1 ? mountPoint.replace(/\/+$/u, '') : '/');
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trimEnd();
    if (line.length === 0) continue;
    const open = line.lastIndexOf(' (');
    if (open <= 0 || !line.endsWith(')')) throw new Error('mount line has no "(type)" tail');
    const inside = line.slice(open + 2, -1);
    const fstype = inside.split(',', 1)[0].trim().toLowerCase();
    if (fstype.length === 0) throw new Error('mount line has no filesystem type');
    const prefix = line.slice(0, open);
    const candidates = [];
    let from = 0;
    while (from < prefix.length) {
      const on = prefix.indexOf(' on ', from);
      if (on < 0) break;
      const device = prefix.slice(0, on);
      const mountPoint = prefix.slice(on + 4);
      if (device.length > 0 && mountPoint.length > 0 && mountPoint.startsWith('/')) {
        candidates.push(normalizeMountPoint(mountPoint));
      }
      from = on + 1;
    }
    if (candidates.length === 0) throw new Error('mount line has no absolute mount point candidate');
    if (candidates.length === 1) {
      table.set(candidates[0], fstype);
    } else {
      for (const mountPoint of candidates) {
        if (!table.has(mountPoint)) table.set(mountPoint, fstype);
      }
    }
  }
  if (!table.has('/')) throw new Error('mount table has no root mount point');
  return table;
}

/**
 * 按路径段取最长匹配的挂载点；`/mnt` 不匹配 `/mnt2`。没有匹配时退回根挂载点（若有）。
 * @param {Map<string, string>} table
 * @param {string} absolute
 * @returns {{mountPoint: string, fstype: string} | undefined}
 */
export function mountEntryFor(table, absolute) {
  if (!(table instanceof Map) || typeof absolute !== 'string' || !absolute.startsWith('/')) return undefined;
  const target = absolute.length > 1 ? absolute.replace(/\/+$/u, '') : '/';
  let best;
  for (const [rawMountPoint, fstype] of table) {
    if (typeof rawMountPoint !== 'string' || typeof fstype !== 'string') continue;
    const mountPoint = rawMountPoint.length > 1 ? rawMountPoint.replace(/\/+$/u, '') : '/';
    const matches = mountPoint === '/' ? target.startsWith('/') : target === mountPoint || target.startsWith(`${mountPoint}/`);
    if (!matches) continue;
    if (best === undefined || mountPoint.length > best.mountPoint.length) best = { mountPoint, fstype };
  }
  if (best === undefined && table.has('/')) best = { mountPoint: '/', fstype: table.get('/') };
  return best;
}

/** 进程级成功盘符缓存：盘符 → `local`/`network`；查询失败绝不写入。 */
const PROCESS_DRIVE_CACHE = new Map();

/**
 * 建立盘符查询与挂载分类器。
 *
 * 盘符缓存只保存成功结果（`local` / `network`）；失败（超时、启动失败、非零退出、截断、不可解析或未知类型）
 * 不缓存、不记为共享盘，本次返回 `unknown`，下次调用重新查询。默认缓存跨审查共享直至进程结束；
 * 测试可传 `cache` 使用独立 Map。
 *
 * @param {object} [input]
 * @param {string} [input.platform]
 * @param {Function} [input.spawnImpl]
 * @param {Function} [input.exists]
 * @param {number} [input.timeoutMs]
 * @param {AbortSignal} [input.signal]
 * @param {() => number} [input.remaining]
 * @param {Map<string, 'local'|'network'>} [input.cache]
 * @param {object} [input.stopBudgets]
 * @param {Function} [input.onInvestigationStart]
 * @param {(stop: object, wait?: Promise) => void} [input.onResidual]
 * @param {string | Function} [input.mountInfo]
 * @param {string} [input.mountCommand]
 */
export function createDriveLetterCache(input = {}) {
  const platform = input.platform ?? process.platform;
  const spawnImpl = input.spawnImpl;
  const exists = input.exists ?? existsSync;
  const timeoutMs = input.timeoutMs ?? DRIVE_TYPES_TIMEOUT_MS;
  const signal = input.signal;
  const remaining = typeof input.remaining === 'function' ? input.remaining : () => Number.POSITIVE_INFINITY;
  const cache = input.cache instanceof Map ? input.cache : PROCESS_DRIVE_CACHE;
  const state = { queries: 0, cacheHits: 0, status: 'unqueried' };
  const mountState = { queries: 0, cacheHits: 0, status: 'unqueried' };
  const env = { ...process.env, PSModulePath: path.win32.join(systemRootOf(), 'system32', 'WindowsPowerShell', 'v1.0', 'Modules') };
  const pending = new Map();
  let mountQueried = false;
  let mountPending;
  let mountTable;
  let mountFailed = false;
  let mountQuerySettled = false;

  const stopState = () => {
    if (signal?.aborted === true) return 'cancelled';
    if (remaining() <= 0) return 'aborted';
    return undefined;
  };

  async function queryMount() {
    mountQueried = true;
    try {
      const limit = remaining();
      if (Number.isFinite(limit) && limit <= 0) {
        mountState.status = 'aborted';
        mountFailed = true;
        return;
      }
      if (platform === 'linux') {
        mountState.queries += 1;
        try {
          const text = typeof input.mountInfo === 'function'
            ? input.mountInfo()
            : (typeof input.mountInfo === 'string' ? input.mountInfo : readFileSync('/proc/self/mountinfo', 'utf8'));
          const parsed = parseMountInfo(String(text ?? ''));
          if (parsed.size === 0) {
            mountState.status = 'empty-table';
            mountFailed = true;
          } else {
            mountTable = parsed;
            mountState.status = 'ok';
          }
        } catch {
          mountState.status = 'unavailable';
          mountFailed = true;
        }
        return;
      }
      if (platform !== 'darwin') {
        mountState.status = 'unavailable';
        mountFailed = true;
        return;
      }
      const command = input.mountCommand ?? '/sbin/mount';
      if (exists(command) !== true) {
        mountState.status = 'unavailable';
        mountFailed = true;
        return;
      }
      mountState.queries += 1;
      const tightened = Number.isFinite(limit) && limit < timeoutMs;
      const effectiveTimeout = Number.isFinite(limit) ? Math.max(1, Math.min(timeoutMs, Math.floor(limit))) : timeoutMs;
      const result = await runFixedCommand({
        command,
        args: [],
        env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
        timeoutMs: effectiveTimeout,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        platform,
        ...(signal === undefined ? {} : { signal }),
        ...(spawnImpl === undefined ? {} : { spawnImpl }),
        ...(input.stopBudgets === undefined ? {} : { stopBudgets: input.stopBudgets }),
        ...(input.onInvestigationStart === undefined ? {} : { onInvestigationStart: input.onInvestigationStart }),
      });
      if (result.residualWait !== undefined) input.onResidual?.(result.stop, result.residualWait);
      if (result.cancelled === true || result.timedOut === true || result.spawnError !== undefined
        || result.truncated === true || result.code !== 0) {
        mountState.status = result.cancelled === true ? 'cancelled'
          : result.timedOut === true ? (tightened ? 'aborted' : 'timeout')
            : result.spawnError !== undefined ? 'spawn-failed' : result.truncated === true ? 'truncated' : 'query-failed';
        mountFailed = true;
        return;
      }
      try {
        const parsed = parseMacMountOutput(result.stdout);
        if (parsed.size === 0) {
          mountState.status = 'empty-table';
          mountFailed = true;
        } else {
          mountTable = parsed;
          mountState.status = 'ok';
        }
      } catch {
        mountState.status = 'unparsable';
        mountFailed = true;
      }
    } finally {
      mountQuerySettled = true;
    }
  }

  /**
   * 按 POSIX 绝对路径的挂载类别：`network`／`local`／`unknown`。Linux/macOS 每个实例至多读一次挂载表；
   * 取消或到点后不再发起，返回 `unknown`。
   * @param {string} absolute
   * @returns {Promise<{class: 'local'|'network'|'unknown', source: string, mountPoint?: string, fstype?: string}>}
   */
  async function mountLookup(absolute) {
    if (platform === 'win32') return { class: 'local', source: 'platform' };
    const before = stopState();
    if (before !== undefined) {
      mountState.status = before === 'cancelled' ? 'cancelled' : 'aborted';
      mountFailed = true;
      return { class: 'unknown', source: 'aborted' };
    }
    const fresh = mountQuerySettled !== true;
    if (fresh) {
      if (mountPending === undefined) mountPending = queryMount();
      await mountPending;
      const afterQuery = stopState();
      if (afterQuery !== undefined) {
        mountFailed = true;
        return { class: 'unknown', source: 'aborted' };
      }
      if (mountFailed === true) return { class: 'unknown', source: 'unavailable' };
    } else {
      mountState.cacheHits += 1;
    }
    const after = stopState();
    if (after !== undefined) {
      mountFailed = true;
      return { class: 'unknown', source: 'aborted' };
    }
    if (mountFailed === true || mountTable === undefined) return { class: 'unknown', source: 'unavailable' };
    const entry = mountEntryFor(mountTable, absolute);
    if (entry === undefined) return { class: 'unknown', source: 'unavailable' };
    return {
      class: mountClassOfType(entry.fstype, { platform, mountPoint: entry.mountPoint }),
      source: fresh ? 'mount-table' : 'cache',
      mountPoint: entry.mountPoint,
      fstype: entry.fstype,
    };
  }

  async function queryLetter(key) {
    state.queries += 1;
    const command = windowsPowerShellPath();
    if (platform !== 'win32' || exists(command) !== true) {
      state.status = 'unavailable';
      return { class: 'unknown', source: 'unavailable' };
    }
    const limit = remaining();
    if (Number.isFinite(limit) && limit <= 0) {
      state.status = 'aborted';
      return { class: 'unknown', source: 'aborted' };
    }
    const effectiveTimeout = Number.isFinite(limit) ? Math.max(1, Math.min(timeoutMs, Math.floor(limit))) : timeoutMs;
    let result;
    try {
      result = await runFixedCommand({
        command,
        args: ['-NoProfile', '-NonInteractive', '-Command', driveQueryScript(key)],
        env,
        timeoutMs: effectiveTimeout,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        platform,
        ...(signal === undefined ? {} : { signal }),
        ...(spawnImpl === undefined ? {} : { spawnImpl }),
        ...(input.stopBudgets === undefined ? {} : { stopBudgets: input.stopBudgets }),
        ...(input.onInvestigationStart === undefined ? {} : { onInvestigationStart: input.onInvestigationStart }),
      });
    } catch {
      state.status = 'query-failed';
      return { class: 'unknown', source: 'unavailable' };
    }
    if (result?.residualWait !== undefined) input.onResidual?.(result.stop, result.residualWait);
    if (result?.cancelled === true) {
      state.status = 'cancelled';
      return { class: 'unknown', source: 'aborted' };
    }
    if (result?.timedOut === true || result?.spawnError !== undefined || result?.truncated === true || result?.code !== 0) {
      state.status = 'query-failed';
      return { class: 'unknown', source: 'unavailable' };
    }
    const table = parseDriveTable(result?.stdout);
    const value = table.get(key);
    if (value !== 'local' && value !== 'network') {
      state.status = 'unknown';
      return { class: 'unknown', source: 'unavailable' };
    }
    cache.set(key, value);
    state.status = 'ok';
    return { class: value, source: 'query' };
  }

  /**
   * @param {string} letter - 单个盘符字母（大小写不敏感）。
   * @returns {Promise<{class: 'local'|'network'|'unknown', source: string}>}
   */
  async function lookup(letter) {
    if (platform !== 'win32') return { class: 'local', source: 'platform' };
    const key = typeof letter === 'string' && letter.length > 0 ? letter[0].toUpperCase() : '';
    if (cache.has(key)) {
      state.cacheHits += 1;
      const value = cache.get(key);
      return { class: value === 'network' ? 'network' : 'local', source: 'cache' };
    }
    const before = stopState();
    if (before !== undefined) {
      state.status = before === 'cancelled' ? 'cancelled' : 'aborted';
      return { class: 'unknown', source: 'aborted' };
    }
    // 同一实例内并发查同一盘符时共用一次查询；失败结果不进入缓存。
    let promise = pending.get(key);
    if (promise === undefined) {
      promise = queryLetter(key).finally(() => {
        pending.delete(key);
      });
      pending.set(key, promise);
    }
    const result = await promise;
    if (result.class === 'local' || result.class === 'network') return { class: result.class, source: result.source ?? 'query' };
    return { class: 'unknown', source: result.source ?? 'unavailable' };
  }

  return { lookup, state, mountLookup, mountState };
}

export default createDriveLetterCache;
