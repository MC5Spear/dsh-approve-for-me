/**
 * 受监督的固定本地命令执行（design §5.1、§5.2、§5.3；ISS-629）。
 *
 * 调查工具只通过本模块启动固定命令：不经 shell、绝对路径启动、输出有上限、参数由调用方从闭集
 * 构造。取消或到点时按进程树停止并核对退出：POSIX 使用进程组信号并以 `kill(-pgid, 0)` 探测；
 * Windows 使用 `taskkill /T /F`，前后各取一次只读元数据快照，按 pid 与启动时间核对后代。
 * 未确认退出时不无限等待，返回有界的 `residualWait` 供运行时在复核窗口内继续占位与再核；停止路径自身
 * 也只用有界命令，且不再递归做树核对。复核窗口耗尽后仍存活的项由运行时计入未知残留，
 * 后续只在每笔新审批取得运行位时用 `probePids` 探测一次（不启动子进程），到追踪时限为止。
 *
 * @module dsh-approve-for-me/core/local-exec
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

/**
 * 停止流程各阶段上限（design §5.2）。
 * `residualPollMs`／`residualMaxMs` 同时是结算后调查残留的复核窗口：最多再核约 20 次、5 秒；
 * `residualTrackMs` 是复核窗口耗尽后的追踪时限——期限内每笔新审批取得运行位时探测一次残留 PID，
 * 到期仍不能确认退出就放弃追踪（design §7.4）。
 */
export const defaultStopBudgets = Object.freeze({
  snapshotMs: 1200,
  directExitMs: 700,
  forceExitMs: 800,
  postSnapshotMs: 1200,
  totalMs: 4000,
  residualPollMs: 250,
  residualMaxMs: 5000,
  residualTrackMs: 300000,
});

/**
 * 未知残留计数的上限（design §7.4）：复核窗口耗尽后仍未确认退出的调查项最多保留 4 个在计数里，
 * 达到上限时新的 `process_list` 被拒；只停新的调查，不改任何审批结论。与默认全局执行位 2 相当。
 */
export const UNCONFIRMED_RESIDUAL_MAX = 4;

/** 辅助命令（快照、taskkill）自身的输出上限与时限下限。 */
const AUX_MAX_OUTPUT_BYTES = 512 * 1024;
const AUX_MIN_TIMEOUT_MS = 50;
const STDERR_MAX_CHARS = 4000;

const EXIT = Symbol('dsh-fixed-exit');

/** 系统目录：只从环境取根，不依赖 PATH；缺失时用 Windows 常见默认值。 */
export function systemRootOf(env = process.env) {
  const root = typeof env?.SystemRoot === 'string' && env.SystemRoot.length > 0
    ? env.SystemRoot
    : typeof env?.windir === 'string' && env.windir.length > 0 ? env.windir : 'C:\\Windows';
  return root;
}

/** Windows PowerShell 的绝对路径（缺失时由调用方报告不可用，不回退 PATH）。 */
export function windowsPowerShellPath(env = process.env) {
  return path.win32.join(systemRootOf(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Windows taskkill 的绝对路径。 */
export function windowsTaskkillPath(env = process.env) {
  return path.win32.join(systemRootOf(env), 'System32', 'taskkill.exe');
}

/** POSIX ps 的绝对候选路径：先 `/bin/ps`，缺失再试 `/usr/bin/ps`。 */
export const POSIX_PS_CANDIDATES = Object.freeze(['/bin/ps', '/usr/bin/ps']);

/** 停止后的残留再核登记：只记录尚未确认退出的进程组或 pid 集合。 */
export const residualRegistry = Object.freeze({
  entries: new Set(),
  add(entry) {
    this.entries.add(entry);
    return entry;
  },
  delete(entry) {
    this.entries.delete(entry);
  },
  list() {
    return [...this.entries];
  },
  /** 只读再核当前登记：返回每项是否仍可确认存在，供诊断与测试使用。 */
  checkAll(killImpl = process.kill) {
    return this.list().map((entry) => ({
      ...entry,
      alive: entry.platform === 'win32'
        ? (Array.isArray(entry.pids) ? entry.pids.some((pid) => isAliveWith(killImpl, pid)) : undefined)
        : groupProbe(entry.pgid, killImpl) !== 'gone',
    }));
  },
});

function textOf(chunk) {
  return typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
}

/** 把错误压成稳定原因；只用于本地判断，不作为模型可见结论文本。 */
function reasonOf(error) {
  return typeof error?.code === 'string' ? error.code : String(error?.message ?? error);
}

function isAliveWith(killImpl, pid) {
  try {
    killImpl(pid, 0);
    return true;
  } catch (error) {
    // EPERM 表示存在但无权发送信号：不能据此认定已退出。
    return reasonOf(error) !== 'ESRCH';
  }
}

/** POSIX 进程组探测：`gone` 只来自 ESRCH；成功或 EPERM 都按仍存在处理。 */
export function groupProbe(pgid, killImpl = process.kill) {
  try {
    killImpl(-pgid, 0);
    return 'alive';
  } catch (error) {
    return reasonOf(error) === 'ESRCH' ? 'gone' : 'alive';
  }
}

/**
 * 未知残留的存活探测（design §7.4）：只用 Node `process.kill(pid, 0)`，不启动任何子进程
 * （不调用 CIM／PowerShell／ps），也不比对启动时间——Node 核心没有读取其他进程启动时间的接口。
 *
 * 判读：不抛错即进程存在；`ESRCH` 即不存在；Windows 上 `EPERM` 表示进程存在但无权限发信号，
 * 按存在处理；其他错误（含取不到探测结果）按无法核实处理，既不按存活也不按退出。
 * 单个 PID 只按 PID 探测，会被 PID 复用误导（原进程退出后系统把同一 PID 分给新进程）；
 * 这由调用方的追踪时限截止，不在探测层另加识别手段。
 *
 * @param {readonly number[]} pids - 要探测的 PID 集合；空集合返回 `'empty'`，不参与“全部消失”判定。
 * @param {Function} [killImpl] - 测试注入；默认 `process.kill`。
 * @returns {'alive'|'gone'|'unknown'|'empty'} `alive`＝至少一个存在；`gone`＝全部不存在；
 *   `unknown`＝有探测报错且没有任何一个确认存在；`empty`＝没有可核的 PID 集合。
 */
export function probePids(pids, killImpl = process.kill) {
  const list = Array.isArray(pids) ? pids.filter((pid) => Number.isInteger(pid) && pid > 0) : [];
  if (list.length === 0) return 'empty';
  let anyUnknown = false;
  for (const pid of list) {
    let code;
    try {
      killImpl(pid, 0);
      return 'alive';
    } catch (error) {
      code = reasonOf(error);
    }
    if (code === 'ESRCH') continue;
    // Windows 上 EPERM＝存在但无权限发信号；其他平台上同样保守按存在处理，不据此写成已退出。
    if (code === 'EPERM') return 'alive';
    anyUnknown = true;
  }
  return anyUnknown ? 'unknown' : 'gone';
}

function sendGroupSignal(pgid, signal, killImpl) {
  try {
    killImpl(-pgid, signal);
    return true;
  } catch (error) {
    return reasonOf(error) === 'ESRCH';
  }
}

/** 解析固定快照脚本的 NDJSON 输出：只接受整数 pid 与字符串启动时间。 */
export function parseProcessSnapshot(stdout) {
  const rows = [];
  for (const line of typeof stdout === 'string' ? stdout.split(/\r?\n/u) : []) {
    const text = line.trim();
    if (text.length === 0) continue;
    let item;
    try {
      item = JSON.parse(text);
    } catch {
      continue;
    }
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const pid = typeof item.pid === 'number' ? item.pid : Number(item.pid);
    if (!Number.isInteger(pid) || pid < 0) continue;
    const parentRaw = typeof item.parentPid === 'number' ? item.parentPid : Number(item.parentPid);
    rows.push({
      pid,
      parentPid: Number.isInteger(parentRaw) && parentRaw >= 0 ? parentRaw : null,
      startedAt: typeof item.startedAt === 'string' ? item.startedAt : null,
    });
  }
  return rows;
}

/** 按父链取出 rootPid 的传递后代（深度上限 64、检测环）。 */
export function descendantsOf(rootPid, rows) {
  const byParent = new Map();
  for (const row of rows) {
    if (!byParent.has(row.parentPid)) byParent.set(row.parentPid, []);
    byParent.get(row.parentPid).push(row);
  }
  const out = [];
  const seen = new Set();
  const queue = [rootPid];
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const child of byParent.get(parent) ?? []) {
      if (seen.has(child.pid) || child.pid === rootPid) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/** 停止后核对：同 pid 仍在且启动时间相同即视为未退出；启动时间不可比较时保守算未退出。 */
export function compareDescendants(pre, rows) {
  const post = new Map(rows.map((row) => [row.pid, row.startedAt]));
  const still = [];
  for (const item of pre) {
    if (!post.has(item.pid)) continue;
    const startedAt = post.get(item.pid);
    if (item.startedAt !== null && startedAt !== null && item.startedAt !== startedAt) continue;
    still.push(item.pid);
  }
  return still;
}

/** 等待子进程 `exit` 事件；超时返回 false，不拒绝。 */
function waitForExit(child, timeoutMs) {
  if (child?.[EXIT] !== undefined) return Promise.resolve(true);
  if (!(timeoutMs > 0)) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timer;
    let settled = false;
    const onExit = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    child?.once?.('exit', onExit);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child?.removeListener?.('exit', onExit);
      resolve(false);
    }, Math.max(1, timeoutMs));
    timer.unref?.();
  });
}

/**
 * 停止路径与盘符查询使用的有界辅助命令：只等待自身退出，超时直接结束，不做树核对。
 * @returns {Promise<{stdout?: string, code?: number|null, spawnError?: Error, timedOut?: boolean}>}
 */
function runAuxCommand({ command, args, env, timeoutMs, spawnImpl, onSpawn }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch (error) {
      resolve({ spawnError: error });
      return;
    }
    onSpawn?.(child);
    let stdout = '';
    let settled = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, stdout });
    };
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on?.('data', (chunk) => {
      if (settled) return;
      const text = textOf(chunk);
      if (Buffer.byteLength(stdout, 'utf8') + Buffer.byteLength(text, 'utf8') > AUX_MAX_OUTPUT_BYTES) {
        finish({ code: null, timedOut: false });
        try { child.kill?.('SIGKILL'); } catch { /* 忽略 */ }
        return;
      }
      stdout += text;
    });
    child.on?.('error', (error) => finish({ spawnError: error }));
    child.on?.('exit', (code) => finish({ code: typeof code === 'number' ? code : null }));
    child.on?.('close', (code) => finish({ code: typeof code === 'number' ? code : null }));
    timer = setTimeout(() => {
      try { child.kill?.('SIGKILL'); } catch { /* 忽略 */ }
      finish({ code: null, timedOut: true });
    }, Math.max(AUX_MIN_TIMEOUT_MS, timeoutMs));
    timer.unref?.();
  });
}

/** Windows 停止前后使用的只读元数据快照脚本：不含 CommandLine 字样。 */
function snapshotScript(rootPid) {
  return `$ErrorActionPreference = 'Stop'
Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object {
  [pscustomobject]@{
    pid = $_.ProcessId
    parentPid = $_.ParentProcessId
    startedAt = $(if ($null -ne $_.CreationDate) { $_.CreationDate.ToString('o') } else { $null })
  } | ConvertTo-Json -Compress
}`;
}

/** 建立未确认退出的再核 Promise：有界轮询，实际消失返回 exited-late，超过上限返回 unconfirmed。 */
function createResidualWait({ platform, pgid, pids, budgets, killImpl = process.kill, now = Date.now }) {
  const entry = { platform, pgid, pids, startedAt: now(), status: 'pending' };
  residualRegistry.add(entry);
  const wait = new Promise((resolve) => {
    const startedAt = entry.startedAt;
    const finish = (status) => {
      if (entry.status !== 'pending') return;
      entry.status = status;
      residualRegistry.delete(entry);
      resolve({ status, waitedMs: Math.max(0, now() - startedAt) });
    };
    const check = () => {
      const alive = platform === 'win32'
        ? (Array.isArray(pids) && pids.length > 0 ? pids.some((pid) => isAliveWith(killImpl, pid)) : false)
        : groupProbe(pgid, killImpl) !== 'gone';
      if (!alive) {
        finish('exited-late');
        return;
      }
      if (now() - startedAt >= budgets.residualMaxMs) {
        finish('unconfirmed');
        return;
      }
      const timer = setTimeout(check, budgets.residualPollMs);
      timer.unref?.();
    };
    check();
  });
  entry.wait = wait;
  return wait;
}

/**
 * 运行一次固定命令，并在取消/到点/输出超限时按进程树停止、核对退出。
 *
 * @param {object} input
 * @param {string} input.command - 固定命令的绝对路径或固定名。
 * @param {readonly string[]} [input.args]
 * @param {object} [input.env]
 * @param {string} [input.cwd]
 * @param {AbortSignal} [input.signal]
 * @param {number} [input.timeoutMs]
 * @param {number} [input.maxOutputBytes]
 * @param {Function} [input.spawnImpl] - 测试注入；默认 `child_process.spawn`。
 * @param {string} [input.platform] - 测试注入；默认 `process.platform`。
 * @param {Function} [input.killImpl] - 测试注入；默认 `process.kill`。
 * @param {Function} [input.onSpawn]
 * @param {Function} [input.onClose]
 * @param {Function} [input.onResidual] - 未确认退出时收到 `(stop, residualWait)`，供调用方登记；正文不进入模型可见结果。
 * @param {object} [input.stopBudgets] - 测试可缩短停止等待。
 * @param {'supervised'|'direct'} [input.stopMode] - 停止核对自身使用 `direct`，不再递归树核对。
 * @returns {Promise<object>} `{stdout, stderr, code, truncated, cancelled, timedOut, spawnError, stop, residual, residualWait}`
 */
export function runFixedCommand(input) {
  const {
    command,
    args = [],
    env,
    cwd,
    signal,
    timeoutMs = 10_000,
    maxOutputBytes = 512 * 1024,
    spawnImpl = spawn,
    platform = process.platform,
    killImpl = process.kill,
    onSpawn,
    onClose,
    stopBudgets = defaultStopBudgets,
    stopMode = 'supervised',
  } = input;
  const budgets = { ...defaultStopBudgets, ...stopBudgets };
  const windows = platform === 'win32';
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve({ cancelled: true });
      return;
    }
    let child;
    try {
      child = spawnImpl(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd,
        env,
        detached: !windows && stopMode !== 'direct',
      });
    } catch (error) {
      resolve({ spawnError: error });
      return;
    }
    onSpawn?.(child);
    let settled = false;
    let stopped = false;
    let closed = false;
    let stdout = '';
    let stderr = '';
    let outputBytes = 0;
    let truncated = false;
    let cancelled = false;
    let timedOut = false;
    let outputLimit = maxOutputBytes;
    let timer;
    const exitInfo = {};
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve({ ...result, stdout, stderr: stderr.slice(0, STDERR_MAX_CHARS), truncated, cancelled, timedOut });
    };
    const stopOf = (reason) => {
      if (settled || stopped) return;
      stopped = true;
      if (reason === 'cancelled') cancelled = true;
      else if (reason === 'timeout') timedOut = true;
      const stopStartedAt = Date.now();
      const remainingOf = () => Math.max(0, budgets.totalMs - (Date.now() - stopStartedAt));
      void (async () => {
        let direct = 'unconfirmed';
        let descendants = 'not-observed';
        let method = windows ? 'taskkill-tree' : 'group-kill';
        let pids;
        if (stopMode === 'direct') {
          method = 'direct-kill';
          try { child.kill?.('SIGTERM'); } catch { /* 忽略 */ }
          if (await waitForExit(child, Math.min(budgets.directExitMs, remainingOf())) !== true) {
            try { child.kill?.('SIGKILL'); } catch { /* 忽略 */ }
            await waitForExit(child, Math.min(budgets.forceExitMs, remainingOf()));
          }
          direct = child?.[EXIT] !== undefined ? 'exited' : 'unconfirmed';
        } else if (windows) {
          const pre = await runAuxCommand({
            command: windowsPowerShellPath(),
            args: ['-NoProfile', '-NonInteractive', '-Command', snapshotScript(child.pid)],
            timeoutMs: Math.min(budgets.snapshotMs, remainingOf()),
            spawnImpl,
            onSpawn,
          });
          let preDesc;
          if (pre.spawnError !== undefined || pre.timedOut === true || pre.code !== 0) {
            descendants = 'unconfirmed';
          } else {
            preDesc = descendantsOf(child.pid, parseProcessSnapshot(pre.stdout));
            descendants = preDesc.length === 0 ? 'none-observed' : 'unconfirmed';
          }
          const taskkill = await runAuxCommand({
            command: windowsTaskkillPath(),
            args: ['/PID', String(child.pid), '/T', '/F'],
            timeoutMs: Math.min(budgets.directExitMs, remainingOf()),
            spawnImpl,
            onSpawn,
          });
          if (taskkill.spawnError !== undefined) {
            method = 'direct-kill';
            try { child.kill?.('SIGKILL'); } catch { /* 忽略 */ }
            descendants = 'unconfirmed';
          }
          if (await waitForExit(child, Math.min(budgets.directExitMs, remainingOf())) !== true) {
            try { child.kill?.('SIGKILL'); } catch { /* 忽略 */ }
            await waitForExit(child, Math.min(budgets.forceExitMs, remainingOf()));
          }
          direct = child?.[EXIT] !== undefined ? 'exited' : 'unconfirmed';
          if (preDesc !== undefined && preDesc.length > 0 && method !== 'direct-kill') {
            const post = await runAuxCommand({
              command: windowsPowerShellPath(),
              args: ['-NoProfile', '-NonInteractive', '-Command', snapshotScript(child.pid)],
              timeoutMs: Math.min(budgets.postSnapshotMs, remainingOf()),
              spawnImpl,
              onSpawn,
            });
            if (post.spawnError !== undefined || post.timedOut === true || post.code !== 0) {
              descendants = 'unconfirmed';
              pids = preDesc.map((item) => item.pid);
            } else {
              const still = compareDescendants(preDesc, parseProcessSnapshot(post.stdout));
              descendants = still.length > 0 ? 'unconfirmed' : 'exited';
              if (still.length > 0) pids = still;
            }
          } else if (preDesc !== undefined && preDesc.length === 0) {
            descendants = 'none-observed';
          } else if (descendants !== 'unconfirmed') {
            descendants = 'unconfirmed';
          }
        } else {
          const pgid = child.pid;
          sendGroupSignal(pgid, 'SIGTERM', killImpl);
          if (await waitForExit(child, Math.min(budgets.directExitMs, remainingOf())) !== true) {
            sendGroupSignal(pgid, 'SIGKILL', killImpl);
            if (await waitForExit(child, Math.min(budgets.forceExitMs, remainingOf())) !== true) {
              try { child.kill?.('SIGKILL'); } catch { /* 忽略 */ }
              await waitForExit(child, Math.min(200, remainingOf()));
            }
          }
          direct = child?.[EXIT] !== undefined ? 'exited' : 'unconfirmed';
          descendants = groupProbe(pgid, killImpl) === 'gone' ? 'none-observed' : 'unconfirmed';
          if (descendants === 'unconfirmed') pids = [pgid];
        }
        const waitedMs = Math.max(0, Date.now() - stopStartedAt);
        const stop = {
          reason,
          direct,
          ...(typeof exitInfo.code === 'number' ? { exitCode: exitInfo.code } : {}),
          descendants,
          method,
          waitedMs,
          ...(Array.isArray(pids) ? { pids } : {}),
        };
        const residual = direct === 'unconfirmed' || descendants === 'unconfirmed';
        const result = {
          code: typeof exitInfo.code === 'number' ? exitInfo.code : null,
          stop,
        };
        if (residual === true && stopMode !== 'direct') {
          result.residual = true;
          // Windows 快照失败时没有可再核的 pid 集合：无法确认就保持未确认，不按“查不到”当作已退出。
          result.residualWait = windows && !Array.isArray(pids)
            ? Promise.resolve({ status: 'unconfirmed', waitedMs: 0 })
            : createResidualWait({
              platform,
              pgid: child.pid,
              pids: Array.isArray(pids) ? pids : direct === 'unconfirmed' ? [child.pid] : [],
              budgets,
              killImpl,
            });
          input.onResidual?.(stop, result.residualWait);
        }
        // 停止核对以 exit 为准；输出已取得多少就交回多少，不等待 close 无限拖延。
        finish(result);
      })().catch(() => finish({ code: null }));
    };
    const onAbort = () => stopOf('cancelled');
    signal?.addEventListener?.('abort', onAbort, { once: true });
    timer = setTimeout(() => stopOf('timeout'), Math.max(1, timeoutMs));
    timer.unref?.();
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on?.('data', (chunk) => {
      if (settled) return;
      const text = textOf(chunk);
      outputBytes += Buffer.byteLength(text, 'utf8');
      if (outputBytes > outputLimit) {
        truncated = true;
        stopOf('truncated');
        return;
      }
      stdout += text;
    });
    child.stderr?.on?.('data', (chunk) => {
      if (stderr.length >= STDERR_MAX_CHARS) return;
      stderr += textOf(chunk);
    });
    child.on?.('error', (error) => {
      if (settled) return;
      finish({ spawnError: error });
      if (closed !== true) {
        closed = true;
        onClose?.(child);
      }
    });
    child.on?.('exit', (code, exitSignal) => {
      child[EXIT] = { code, signal: exitSignal };
      if (typeof code === 'number') exitInfo.code = code;
      if (typeof exitSignal === 'string') exitInfo.signal = exitSignal;
    });
    child.on?.('close', (code) => {
      closed = true;
      onClose?.(child);
      if (settled || stopped) return;
      // 正常完成以 close 收尾输出；事件未给出退出码时保留 exit 事件记录的值。
      finish({ code: typeof code === 'number' ? code : typeof exitInfo.code === 'number' ? exitInfo.code : null });
    });
    // 输出上限是变量，便于调用方在测试中缩小；默认值与参数一致。
    outputLimit = maxOutputBytes;
  });
}

export default runFixedCommand;
