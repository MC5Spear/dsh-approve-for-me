/**
 * 本地盘符类型表（design §4.2；ISS-627）。
 *
 * 只查询本机 `Win32_LogicalDisk` 的 `DeviceID`/`DriveType`，不读映射目标或 `ProviderName`，
 * 因此不会因查询本身联系服务器。每次审查至多查询一次，成功、失败与不可用都缓存；查询不可用时
 * 调用方保守拒绝盘符路径，不退回“默认认为本地”。
 *
 * @module dsh-approve-for-me/core/drive-types
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { runFixedCommand, systemRootOf, windowsPowerShellPath } from './local-exec.js';

/** 单次盘符查询上限（毫秒）。 */
export const DRIVE_TYPES_TIMEOUT_MS = 3000;
const MAX_OUTPUT_BYTES = 64 * 1024;

/** `Win32_LogicalDisk` 的固定只读脚本；不读取 ProviderName 或映射目标。 */
export const DRIVE_TYPES_SCRIPT = `$ErrorActionPreference = 'Stop'
Get-CimInstance Win32_LogicalDisk -Property DeviceID,DriveType | Select-Object DeviceID,DriveType | ConvertTo-Json -Compress`;

/** DriveType：2 可移动、3 固定、5 光盘、6 RAM 盘视为本地；4 网络；0/缺失为未知。 */
export function driveClassOfType(value) {
  const type = typeof value === 'number' ? value : Number(value);
  if (type === 2 || type === 3 || type === 5 || type === 6) return 'local';
  if (type === 4) return 'network';
  return 'unknown';
}

/**
 * 解析固定脚本的 JSON 输出。单盘时 PowerShell 返回对象，多盘时返回数组。
 * 无法解析时抛错，由调用方记为不可用（保守拒绝）。
 * @param {string} stdout
 * @returns {Map<string, 'local'|'network'|'unknown'>}
 */
export function parseDriveTable(stdout) {
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  const table = new Map();
  if (text.length === 0) return table;
  const parsed = JSON.parse(text);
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
 * 建立本次审查的盘符表。
 * @param {object} [input]
 * @param {string} [input.platform] - 测试注入；默认 `process.platform`。
 * @param {Function} [input.spawnImpl] - 测试注入；默认 `child_process.spawn`。
 * @param {Function} [input.exists] - 测试注入的 PowerShell 存在性检查；默认 `fs.existsSync`。
 * @param {number} [input.timeoutMs]
 * @param {Function} [input.onResidual] - 查询被取消/到点后未确认退出时收到 `(stop, wait)`。
 * @param {object} [input.stopBudgets] - 测试可缩短停止等待。
 */
export function createDriveTypes(input = {}) {
  const platform = input.platform ?? process.platform;
  const spawnImpl = input.spawnImpl;
  const exists = input.exists ?? existsSync;
  const timeoutMs = input.timeoutMs ?? DRIVE_TYPES_TIMEOUT_MS;
  const env = { ...process.env, PSModulePath: path.win32.join(systemRootOf(), 'system32', 'WindowsPowerShell', 'v1.0', 'Modules') };
  const state = { queries: 0, cacheHits: 0, status: 'unqueried' };
  let queried = false;
  let pending;
  let table;
  let failed = false;

  async function queryAll() {
    queried = true;
    const command = windowsPowerShellPath();
    if (platform !== 'win32' || exists(command) !== true) {
      state.status = 'unavailable';
      failed = true;
      return;
    }
    state.queries += 1;
    const result = await runFixedCommand({
      command,
      args: ['-NoProfile', '-NonInteractive', '-Command', DRIVE_TYPES_SCRIPT],
      env,
      timeoutMs,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      platform,
      ...(spawnImpl === undefined ? {} : { spawnImpl }),
      ...(input.stopBudgets === undefined ? {} : { stopBudgets: input.stopBudgets }),
    });
    if (result.residualWait !== undefined) input.onResidual?.(result.stop, result.residualWait);
    if (result.cancelled === true || result.timedOut === true || result.spawnError !== undefined
      || result.truncated === true || result.code !== 0) {
      state.status = result.cancelled === true ? 'cancelled' : result.timedOut === true ? 'timeout'
        : result.spawnError !== undefined ? 'spawn-failed' : result.truncated === true ? 'truncated' : 'query-failed';
      failed = true;
      return;
    }
    try {
      table = parseDriveTable(result.stdout);
      state.status = 'ok';
    } catch {
      state.status = 'unparsable';
      failed = true;
    }
  }

  /**
   * @param {string} letter - 单个盘符字母（大小写不敏感）。
   * @returns {Promise<{class: 'local'|'network'|'unknown', source: 'platform'|'query'|'cache'|'unavailable'}>}
   */
  async function lookup(letter) {
    if (platform !== 'win32') return { class: 'local', source: 'platform' };
    const key = typeof letter === 'string' && letter.length > 0 ? letter[0].toUpperCase() : '';
    const first = queried !== true;
    if (queried !== true) {
      if (pending === undefined) pending = queryAll();
      await pending;
    } else {
      state.cacheHits += 1;
    }
    if (failed === true || table === undefined) return { class: 'unknown', source: 'unavailable' };
    return { class: table.get(key) ?? 'unknown', source: first ? 'query' : 'cache' };
  }

  return { lookup, state };
}

/**
 * 判定“盘符类型查询持续不可用”所需的连续失败次数（design §10.2“盘符类型查询不可用的提示”）：每次审查至多一次
 * 盘符查询，连续两次审查的查询都没有成功才算持续不可用，避免一次偶发超时就提示用户；一次成功即清零。
 */
export const DRIVE_TYPES_PERSISTENT_FAILURES = 2;

/** 盘符表查询的失败结局归并为用户看得懂的三类原因。 */
const REASON_OF_STATUS = Object.freeze({
  unavailable: 'start-failed',
  'spawn-failed': 'start-failed',
  timeout: 'timeout',
  truncated: 'bad-result',
  'query-failed': 'bad-result',
  unparsable: 'bad-result',
});

/**
 * 生成一份“没有失败记录”的健康快照：服务没有建立记录器时（单元测试的最小服务）用它下发，客户端行为一致。
 * @param {number} [timeoutMs] - 盘符查询时限。
 * @returns {{unavailable: boolean, failures: number, reason: string | null, timeoutMs: number}}
 */
export function healthyDriveTypesSnapshot(timeoutMs = DRIVE_TYPES_TIMEOUT_MS) {
  return { unavailable: false, failures: 0, reason: null, timeoutMs };
}

/**
 * 盘符类型查询的健康记录（design §10.2“盘符类型查询不可用的提示”）：每个插件实例一份，跨审查累计。
 * `record` 在每次审查结束时收到该次盘符表的 `state`：查询成功则连续失败清零；查询失败的结局累加并记下最近一次的原因
 * 类别。本次没有查询（`unqueried`，例如共享盘读取开启）或查询随审查取消而中止（`cancelled`）都不说明查询本身有问题，不计。
 * `snapshot` 供 `getState` 下发给设置页；查询恢复后下一次成功即清零，设置页的提示随之消失。
 * @param {number} [timeoutMs] - 实际使用的查询时限，随快照下发（提示里写明时限）。
 */
export function createDriveTypesHealth(timeoutMs = DRIVE_TYPES_TIMEOUT_MS) {
  const state = { consecutiveFailures: 0, reason: null };

  /**
   * @param {{status?: string}} [tableState] - 本次审查盘符表的 `state`。
   * @returns {boolean} 是否记入了一次有效结局。
   */
  function record(tableState) {
    const status = typeof tableState?.status === 'string' ? tableState.status : 'unqueried';
    if (status === 'ok') {
      state.consecutiveFailures = 0;
      state.reason = null;
      return true;
    }
    const reason = REASON_OF_STATUS[status];
    if (reason === undefined) return false;
    state.consecutiveFailures += 1;
    state.reason = reason;
    return true;
  }

  function snapshot() {
    return {
      unavailable: state.consecutiveFailures >= DRIVE_TYPES_PERSISTENT_FAILURES,
      failures: state.consecutiveFailures,
      reason: state.reason,
      timeoutMs,
    };
  }

  return { record, snapshot };
}

export default createDriveTypes;
