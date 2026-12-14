/**
 * 本地盘符类型表（design §4.2；ISS-627）。
 *
 * 只查询本机 `Win32_LogicalDisk` 的 `DeviceID`/`DriveType`，不读映射目标或 `ProviderName`，
 * 因此不会因查询本身联系服务器。每次审查至多查询一次，成功、失败与不可用都缓存；查询不可用时
 * 调用方保守拒绝盘符路径，不退回“默认认为本地”。查询同时受本次审批的取消信号与剩余时间约束（ISS-644），
 * 取消或到点后不再发起新查询、也不把这类中止计入持续故障。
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
 * 结算已登记的残留等待。查询在到点/取消后仍正常完成（`code===0`，没有取消、超时或启动错误）时，
 * 进程已经退出，不能再记成 `unconfirmed`（ISS-644 的竞态）；已确认停止成功也记 `exited-late`，
 * 其余交给复核窗口再核。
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

/**
 * 建立本次审查的盘符表。
 *
 * 查询随本次审批走（ISS-644）：`signal` 是本次审查的复合取消信号，`remaining` 给出本次审查的剩余毫秒。
 * 已取消或已到期时 `lookup` 不再发起查询，直接返回 `{class:'unknown', source:'aborted'}`，`state.status` 记
 * `cancelled`／`aborted`（不计入持续故障）；查询进行中被取消或到点时把 `signal` 交给固定命令，超时收紧到剩余时间，
 * 并把“停止核对尚未完成”的残留登记经 `onResidual` 立即交给运行时（不等停止流程结束），供记录与诊断看出。
 *
 * @param {object} [input]
 * @param {string} [input.platform] - 测试注入；默认 `process.platform`。
 * @param {Function} [input.spawnImpl] - 测试注入；默认 `child_process.spawn`。
 * @param {Function} [input.exists] - 测试注入的 PowerShell 存在性检查；默认 `fs.existsSync`。
 * @param {number} [input.timeoutMs]
 * @param {AbortSignal} [input.signal] - 本次审批的取消信号；已取消时不发起查询，查询进行中交给固定命令。
 * @param {() => number} [input.remaining] - 本次审批剩余毫秒；`<= 0` 即已到期，不发起查询、收紧查询时限。
 * @param {Function} [input.onResidual] - 查询被取消/到点后未确认退出时收到 `(stop, wait)`；取消时也会先登记一个
 *   在停止流程结束后结算的等待，供审查记录与诊断看到真实的残留。
 * @param {object} [input.stopBudgets] - 测试可缩短停止等待。
 */
export function createDriveTypes(input = {}) {
  const platform = input.platform ?? process.platform;
  const spawnImpl = input.spawnImpl;
  const exists = input.exists ?? existsSync;
  const timeoutMs = input.timeoutMs ?? DRIVE_TYPES_TIMEOUT_MS;
  const signal = input.signal;
  const remaining = typeof input.remaining === 'function' ? input.remaining : () => Number.POSITIVE_INFINITY;
  const env = { ...process.env, PSModulePath: path.win32.join(systemRootOf(), 'system32', 'WindowsPowerShell', 'v1.0', 'Modules') };
  const state = { queries: 0, cacheHits: 0, status: 'unqueried' };
  let queried = false;
  let pending;
  let table;
  let failed = false;
  let querySettled = false;
  let queryStarted = false;
  let queryResult;
  /** 取消/到点后的残留登记通道：只建立一次；查询停止流程结束时结算。 */
  let residualChannel;

  /** 本次审批已取消或已到期时返回停止类别，否则 undefined。 */
  const stopState = () => {
    if (signal?.aborted === true) return 'cancelled';
    if (remaining() <= 0) return 'aborted';
    return undefined;
  };

  function channelOf() {
    if (residualChannel !== undefined) return residualChannel;
    let resolve;
    const promise = new Promise((settle) => { resolve = settle; });
    residualChannel = { reported: false, resolve, promise };
    return residualChannel;
  }

  /**
   * 查询进行中被取消或到点时，立即登记一个残留等待（ISS-644）：停止核对尚未完成，如实按未确认退出登记，
   * 等固定命令返回后由 `releaseChannel` 结算为 exited-late／unconfirmed。这样审查终态能带上这条残留，
   * 运行时的复核窗口与诊断看得见它，而不是把查询扔在后台。
   */
  function reportPendingResidual(reason) {
    if (typeof input.onResidual !== 'function') return;
    const channel = channelOf();
    if (channel.reported === true) return;
    channel.reported = true;
    input.onResidual({ reason, method: 'pending-stop', direct: 'unconfirmed', descendants: 'unconfirmed' }, channel.promise);
    // 查询可能在登记之后、lookup 返回之前已经结束；此时没有后续 releaseChannel 可等，立即结算，不能让等待悬空。
    if (querySettled === true) channel.resolve(residualOutcomeOf(queryResult));
  }

  /** 停止流程有结局后结算已登记的残留等待；已确认停止成功按 exited-late，否则交给再核。 */
  function releaseChannel(result) {
    const channel = residualChannel;
    if (channel === undefined || channel.reported !== true) return;
    if (result?.residualWait !== undefined) {
      Promise.resolve(result.residualWait).then(
        (outcome) => channel.resolve(outcome ?? { status: 'unconfirmed', waitedMs: 0 }),
        (error) => channel.resolve({ status: 'unconfirmed', waitedMs: 0, error: String(error?.message ?? error) }),
      );
      return;
    }
    channel.resolve(residualOutcomeOf(result));
  }

  async function queryAll() {
    queried = true;
    try {
      const command = windowsPowerShellPath();
      if (platform !== 'win32' || exists(command) !== true) {
        state.status = 'unavailable';
        failed = true;
        return;
      }
      const limit = remaining();
      if (Number.isFinite(limit) && limit <= 0) {
        // 到点时不再发起查询（ISS-644）：这不是查询失败，不进入持续故障计数。
        state.status = 'aborted';
        failed = true;
        return;
      }
      state.queries += 1;
      // 查询时限收紧到本次审批剩余时间；取消信号交给固定命令，由其按既有停止核对收尾。
      const tightened = Number.isFinite(limit) && limit < timeoutMs;
      const effectiveTimeout = Number.isFinite(limit) ? Math.max(1, Math.min(timeoutMs, Math.floor(limit))) : timeoutMs;
      const result = await runFixedCommand({
        command,
        args: ['-NoProfile', '-NonInteractive', '-Command', DRIVE_TYPES_SCRIPT],
        env,
        timeoutMs: effectiveTimeout,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        platform,
        ...(signal === undefined ? {} : { signal }),
        ...(spawnImpl === undefined ? {} : { spawnImpl }),
        ...(input.stopBudgets === undefined ? {} : { stopBudgets: input.stopBudgets }),
        onSpawn: (child) => {
          // 真实 spawn 失败时 Node 先返回 ChildProcess、随后异步发 error，此时 pid 未赋值；不能只凭 onSpawn 判为已启动。
          if (child?.pid !== undefined) { queryStarted = true; return; }
          child?.once?.('spawn', () => { queryStarted = true; });
        },
      });
      queryResult = result;
      releaseChannel(result);
      // 取消时已经登记过等待的，不再重复登记；查询自身超时时仍按原方式上报残留。
      if (result.residualWait !== undefined && residualChannel?.reported !== true) input.onResidual?.(result.stop, result.residualWait);
      if (result.cancelled === true || result.timedOut === true || result.spawnError !== undefined
        || result.truncated === true || result.code !== 0) {
        // 随本次审批取消/到点（含收紧后的时限）不算盘符查询自身失败，state 记 cancelled／aborted，不计持续故障。
        state.status = result.cancelled === true ? 'cancelled'
          : result.timedOut === true ? (tightened ? 'aborted' : 'timeout')
            : result.spawnError !== undefined ? 'spawn-failed' : result.truncated === true ? 'truncated' : 'query-failed';
        failed = true;
        return;
      }
      try {
        table = parseDriveTable(result.stdout);
        // 没有任何有效盘符条目时不能当成成功：Windows 主机至少有系统盘，空表更可能是查询返回了空结果
        // 或字段形态变化。若当成成功，后续每个盘符都“查不到”，而设置页的持续故障提示永远不出现（ISS-645）。
        if (table.size === 0) {
          state.status = 'empty-table';
          failed = true;
        } else {
          state.status = 'ok';
        }
      } catch {
        state.status = 'unparsable';
        failed = true;
      }
    } finally {
      querySettled = true;
    }
  }

  /** 等待查询结束，但取消或到点时立即返回（不阻塞审批结算）。 */
  const ABORTED = Symbol('drive-types-aborted');
  function waitOrAbort(promise) {
    const immediate = stopState();
    if (immediate !== undefined) return Promise.resolve(ABORTED);
    return new Promise((resolve) => {
      let done = false;
      let timer;
      const finish = (value) => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        resolve(value);
      };
      const onAbort = () => finish(ABORTED);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const limit = remaining();
      if (Number.isFinite(limit)) {
        timer = setTimeout(() => finish(ABORTED), Math.max(0, limit));
        timer.unref?.();
      }
      promise.then((value) => finish(value), (error) => finish({ failed: true, error }));
    });
  }

  /**
   * @param {string} letter - 单个盘符字母（大小写不敏感）。
   * @returns {Promise<{class: 'local'|'network'|'unknown', source: 'platform'|'query'|'cache'|'unavailable'|'aborted'}>}
   */
  async function lookup(letter) {
    if (platform !== 'win32') return { class: 'local', source: 'platform' };
    const key = typeof letter === 'string' && letter.length > 0 ? letter[0].toUpperCase() : '';
    // 已取消或已到期：不再发起查询，也不把这种情况记成盘符查询失败（ISS-644）。
    const before = stopState();
    if (before !== undefined) {
      state.status = before === 'cancelled' ? 'cancelled' : 'aborted';
      return { class: 'unknown', source: 'aborted' };
    }
    const first = queried !== true;
    if (queried !== true) {
      if (pending === undefined) pending = queryAll();
      const outcome = await waitOrAbort(pending);
      if (outcome === ABORTED) {
        const reason = stopState() ?? 'cancelled';
        state.status = reason === 'cancelled' ? 'cancelled' : 'aborted';
        // 只有子进程真正启动过才登记残留；查询未启动（提前返回或 spawn 失败）时没有需要核对的进程/停止流程。
        if (queryStarted === true) reportPendingResidual(reason === 'cancelled' ? 'cancelled' : 'timeout');
        return { class: 'unknown', source: 'aborted' };
      }
      if (outcome?.failed === true) return { class: 'unknown', source: 'unavailable' };
    } else {
      state.cacheHits += 1;
    }
    const after = stopState();
    if (after !== undefined) return { class: 'unknown', source: 'aborted' };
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
  'empty-table': 'bad-result',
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
 * 类别。本次没有查询（`unqueried`，例如共享盘读取开启）或查询随审查取消/到点而中止（`cancelled`、`aborted`）都不说明
 * 查询本身有问题，不计。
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
