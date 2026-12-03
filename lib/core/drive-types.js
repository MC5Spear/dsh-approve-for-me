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

export default createDriveTypes;
