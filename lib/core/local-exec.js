/**
 * 受监督的固定本地命令执行（design §5.1、§5.2、§5.3）。
 *
 * 调查工具只通过本模块启动固定命令：不经 shell、绝对路径启动、输出有上限、参数由调用方从闭集
 * 构造。取消或到点时按进程树停止并核对退出：POSIX 使用进程组信号并以 `kill(-pgid, 0)` 探测，子进程先退出
 * 而同组后代仍在时继续发送 SIGKILL，探测确认无存活才记为无残留。Windows 先取一次只读元数据快照取得
 * 根进程的核对值；结束进程树由同一脚本内的 P/Invoke 完成：先按句柄核对根进程创建时间，再枚举后代、
 * 逐个打开句柄并核对创建时间与父链，只用已核对的句柄终止，终止后重新枚举并报告 remaining（ISS-629）。
 * 根进程已退出、创建时间不一致（PID 已复用）、Add-Type 不可用或任一候选无法核对时，不按旧进程号
 * 结束任何进程，只结束自己持有的子进程并如实报告未确认。
 * 未确认退出时不无限等待，返回有界的 `residualWait`（带可继续调用的 `recheck`）供运行时在复核窗口内
 * 继续占位与再核；停止路径自身也只用有界命令，且不再递归做树核对。复核窗口耗尽后仍存活的项由运行时计入
 * 未知残留，并按共享调度器的退避节奏继续调用同一 `recheck`（只用 `probePids`／进程组探测，不启动子进程）；
 * 追踪时长只调整复核频率，缺证或未确认的项保留占用，不因时间经过释放。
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
  // 核对并结束进程树的一次固定脚本：首次 Add-Type 编译 P/Invoke 声明比普通快照慢，单独给这一段上限；
  // 实际仍不超过剩余总时限（`remainingOf()`）。
  verifyKillMs: 2500,
  directExitMs: 700,
  forceExitMs: 800,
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

/**
 * 未确认模型流残留的完整记录上限（design §7.4）：超出的只累计溢出计数与最早时间，不阻断审批。
 */
export const UNCONFIRMED_STREAM_MAX = 4;

/**
 * 路由未确认在途数熔断阈值（design §7.4）：同一路由达到该值即暂停向它发起新审查；默认 2，单条不触发。
 */
export const STREAM_SUSPEND_THRESHOLD = 2;

/** 辅助命令（元数据快照、核对并结束进程树）自身的输出上限与时限下限。 */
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
function snapshotScript() {
  return `$ErrorActionPreference = 'Stop'
Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object {
  [pscustomobject]@{
    pid = $_.ProcessId
    parentPid = $_.ParentProcessId
    startedAt = $(if ($null -ne $_.CreationDate) { $_.CreationDate.ToString('o') } else { $null })
  } | ConvertTo-Json -Compress
}`;
}

/**
 * Windows 结束进程树的 P/Invoke 实现（ISS-629）：全程按进程句柄操作，不再先核对再按数字进程号交给
 * `taskkill /T`。根进程先按停止前快照的创建时间核对；后代由 Toolhelp32 快照按父链枚举，对每个候选
 * 打开句柄、读取创建时间并核对父链，只终止已核对的句柄。持有句柄期间 PID 不会被复用；创建时间
 * 晚于快照时点、取不到创建时间或父链断裂的候选一律不终止并计入未确认。终止后重新枚举剩余进程。
 */
const TREE_KILL_CSHARP = [
  'using System;',
  'using System.Collections.Generic;',
  'using System.Globalization;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  '',
  'public static class DsafmProcessTree',
  '{',
  '    [StructLayout(LayoutKind.Sequential)]',
  '    private struct FileTime',
  '    {',
  '        public uint Low;',
  '        public uint High;',
  '        public long Value { get { return ((long)High << 32) | Low; } }',
  '    }',
  '',
  '    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  '    private struct ProcessEntry',
  '    {',
  '        public uint Size;',
  '        public uint Usage;',
  '        public uint ProcessId;',
  '        public IntPtr DefaultHeapId;',
  '        public uint ModuleId;',
  '        public uint Threads;',
  '        public uint ParentProcessId;',
  '        public int PriorityBase;',
  '        public uint Flags;',
  '        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]',
  '        public string ExeFile;',
  '    }',
  '',
  '    private sealed class Verified',
  '    {',
  '        public uint Pid;',
  '        public IntPtr Handle;',
  '        public long CreatedLocalTicks;',
  '    }',
  '',
  '    [DllImport("kernel32.dll", SetLastError = true)]',
  '    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);',
  '',
  '    [DllImport("kernel32.dll", SetLastError = true)]',
  '    private static extern bool GetProcessTimes(IntPtr handle, out FileTime creation, out FileTime exit, out FileTime kernel, out FileTime user);',
  '',
  '    [DllImport("kernel32.dll", SetLastError = true)]',
  '    private static extern bool TerminateProcess(IntPtr handle, uint exitCode);',
  '',
  '    [DllImport("kernel32.dll", SetLastError = true)]',
  '    private static extern bool CloseHandle(IntPtr handle);',
  '',
  '    [DllImport("kernel32.dll", SetLastError = true)]',
  '    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);',
  '',
  '    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
  '    private static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);',
  '',
  '    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
  '    private static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);',
  '',
  '    [DllImport("kernel32.dll", SetLastError = true)]',
  '    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);',
  '',
  '    [DllImport("kernel32.dll", SetLastError = true)]',
  '    private static extern bool GetExitCodeProcess(IntPtr handle, out uint exitCode);',
  '',
  '    private const uint AccessMask = 0x0001u | 0x1000u | 0x00100000u;',
  '    private const uint SnapshotProcesses = 0x00000002u;',
  '    private const uint StillActive = 259u;',
  '    private const int ErrorInvalidParameter = 87;',
  '    private const int ErrorAccessDenied = 5;',
  '    private static readonly IntPtr InvalidHandle = new IntPtr(-1);',
  '',
  '    public static string Run(uint rootPid, string expectedStartedAt)',
  '    {',
  '        long expectedLocalTicks;',
  '        if (!TryParseExpected(expectedStartedAt, out expectedLocalTicks))',
  '        {',
  '            return @"{""state"":""unconfirmed"",""reason"":""expected-unparsable""}";',
  '        }',
  '        long snapshotUtc = DateTime.UtcNow.ToFileTimeUtc();',
  '        Dictionary<uint, uint> parents = TakeSnapshot();',
  '        if (parents == null)',
  '        {',
  '            return @"{""state"":""unconfirmed"",""reason"":""snapshot-failed""}";',
  '        }',
  '        IntPtr rootHandle = OpenProcess(AccessMask, false, rootPid);',
  '        if (rootHandle == IntPtr.Zero)',
  '        {',
  '            if (Marshal.GetLastWin32Error() == ErrorInvalidParameter)',
  '            {',
  '                return @"{""state"":""gone""}";',
  '            }',
  '            return @"{""state"":""unconfirmed"",""reason"":""root-open-failed""}";',
  '        }',
  '        long rootCreatedUtc;',
  '        if (!GetCreatedUtc(rootHandle, out rootCreatedUtc))',
  '        {',
  '            CloseHandle(rootHandle);',
  '            return @"{""state"":""unconfirmed"",""reason"":""root-time-unreadable""}";',
  '        }',
  '        long rootLocalTicks = LocalTicksOf(rootCreatedUtc);',
  '        if (!SameMicrosecond(rootLocalTicks, expectedLocalTicks))',
  '        {',
  '            CloseHandle(rootHandle);',
  '            return @"{""state"":""reused""}";',
  '        }',
  '        List<Verified> verified = new List<Verified>();',
  '        Verified root = new Verified();',
  '        root.Pid = rootPid;',
  '        root.Handle = rootHandle;',
  '        root.CreatedLocalTicks = rootLocalTicks;',
  '        verified.Add(root);',
  '        int reused = 0;',
  '        int unconfirmed = 0;',
  '        int accessDenied = 0;',
  '        List<uint> unconfirmedPids = new List<uint>();',
  '        List<uint> untrackedPids = new List<uint>();',
  '        HashSet<uint> reusedPids = new HashSet<uint>();',
  '        List<uint> queue = new List<uint>();',
  '        queue.Add(rootPid);',
  '        HashSet<uint> seen = new HashSet<uint>();',
  '        seen.Add(rootPid);',
  '        int head = 0;',
  '        while (head < queue.Count)',
  '        {',
  '            uint parentPid = queue[head];',
  '            head++;',
  '            long parentCreated = CreatedLocalOf(verified, parentPid);',
  '            foreach (uint childPid in ChildrenOf(parents, parentPid))',
  '            {',
  '                if (!seen.Add(childPid)) continue;',
  '                IntPtr childHandle = OpenProcess(AccessMask, false, childPid);',
  '                if (childHandle == IntPtr.Zero)',
  '                {',
  '                    int openError = Marshal.GetLastWin32Error();',
  '                    if (openError == ErrorAccessDenied)',
  '                    {',
  '                        accessDenied++;',
  '                        unconfirmedPids.Add(childPid);',
  '                    }',
  '                    else if (openError != ErrorInvalidParameter)',
  '                    {',
  '                        unconfirmed++;',
  '                        unconfirmedPids.Add(childPid);',
  '                    }',
  '                    continue;',
  '                }',
  '                long childCreatedUtc;',
  '                if (!GetCreatedUtc(childHandle, out childCreatedUtc))',
  '                {',
  '                    unconfirmed++;',
  '                    unconfirmedPids.Add(childPid);',
  '                    CloseHandle(childHandle);',
  '                    continue;',
  '                }',
  '                if (childCreatedUtc >= snapshotUtc)',
  '                {',
  '                    reused++;',
  '                    reusedPids.Add(childPid);',
  '                    CloseHandle(childHandle);',
  '                    continue;',
  '                }',
  '                long childLocalTicks = LocalTicksOf(childCreatedUtc);',
  '                if (childLocalTicks < parentCreated)',
  '                {',
  '                    unconfirmed++;',
  '                    unconfirmedPids.Add(childPid);',
  '                    CloseHandle(childHandle);',
  '                    continue;',
  '                }',
  '                Verified item = new Verified();',
  '                item.Pid = childPid;',
  '                item.Handle = childHandle;',
  '                item.CreatedLocalTicks = childLocalTicks;',
  '                verified.Add(item);',
  '                queue.Add(childPid);',
  '            }',
  '        }',
  '        int killed = 0;',
  '        int terminateFailed = 0;',
  '        foreach (Verified item in verified)',
  '        {',
  '            if (TerminateProcess(item.Handle, 1u)) killed++;',
  '            else terminateFailed++;',
  '        }',
  '        long deadline = DateTime.UtcNow.Ticks + 1500L * TimeSpan.TicksPerMillisecond;',
  '        List<uint> remaining = new List<uint>();',
  '        foreach (Verified item in verified)',
  '        {',
  '            long left = (deadline - DateTime.UtcNow.Ticks) / TimeSpan.TicksPerMillisecond;',
  '            if (left < 0) left = 0;',
  '            WaitForSingleObject(item.Handle, (uint)left);',
  '            uint exitCode;',
  '            if (!GetExitCodeProcess(item.Handle, out exitCode) || exitCode == StillActive)',
  '            {',
  '                remaining.Add(item.Pid);',
  '            }',
  '        }',
  '        foreach (Verified item in verified) CloseHandle(item.Handle);',
  '        remaining.AddRange(unconfirmedPids);',
  '        bool recheckOk;',
  '        int untracked = CountUntracked(rootPid, verified, remaining, reusedPids, unconfirmedPids, untrackedPids, out recheckOk);',
  '        bool allConfirmed = remaining.Count == 0 && terminateFailed == 0 && reused == 0 && unconfirmed == 0 && accessDenied == 0 && untracked == 0 && recheckOk;',
  '        StringBuilder json = new StringBuilder();',
  '        json.Append(@"{""state"":""");',
  '        json.Append(allConfirmed ? "killed" : "partial");',
  '        json.Append(@""",""killed"":");',
  '        json.Append(killed.ToString(CultureInfo.InvariantCulture));',
  '        json.Append(@",""terminateFailed"":");',
  '        json.Append(terminateFailed.ToString(CultureInfo.InvariantCulture));',
  '        json.Append(@",""verified"":");',
  '        json.Append(verified.Count.ToString(CultureInfo.InvariantCulture));',
  '        json.Append(@",""reused"":");',
  '        json.Append(reused.ToString(CultureInfo.InvariantCulture));',
  '        json.Append(@",""unconfirmed"":");',
  '        json.Append(unconfirmed.ToString(CultureInfo.InvariantCulture));',
  '        json.Append(@",""untracked"":");',
  '        json.Append(untracked.ToString(CultureInfo.InvariantCulture));',
  '        json.Append(@",""accessDenied"":");',
  '        json.Append(accessDenied.ToString(CultureInfo.InvariantCulture));',
  '        json.Append(@",""recheck"":");',
  '        json.Append(recheckOk ? "true" : "false");',
  '        json.Append(@",""untrackedPids"":[");',
  '        for (int index = 0; index < untrackedPids.Count; index++)',
  '        {',
  '            if (index > 0) json.Append(",");',
  '            json.Append(untrackedPids[index].ToString(CultureInfo.InvariantCulture));',
  '        }',
  '        json.Append(@"],""unconfirmedPids"":[");',
  '        for (int index = 0; index < unconfirmedPids.Count; index++)',
  '        {',
  '            if (index > 0) json.Append(",");',
  '            json.Append(unconfirmedPids[index].ToString(CultureInfo.InvariantCulture));',
  '        }',
  '        json.Append(@"],""remaining"":");',
  '        json.Append(remaining.Count.ToString(CultureInfo.InvariantCulture));',
  '        json.Append(@",""remainingPids"":[");',
  '        for (int index = 0; index < remaining.Count; index++)',
  '        {',
  '            if (index > 0) json.Append(",");',
  '            json.Append(remaining[index].ToString(CultureInfo.InvariantCulture));',
  '        }',
  '        json.Append("]}");',
  '        return json.ToString();',
  '    }',
  '',
  '    private static int CountUntracked(uint rootPid, List<Verified> verified, List<uint> remaining, HashSet<uint> reusedPids, List<uint> unconfirmedPids, List<uint> untrackedPids, out bool recheckOk)',
  '    {',
  '        recheckOk = false;',
  '        Dictionary<uint, uint> after = TakeSnapshot();',
  '        if (after == null)',
  '        {',
  '            return 0;',
  '        }',
  '        recheckOk = true;',
  '        HashSet<uint> verifiedPids = new HashSet<uint>();',
  '        foreach (Verified item in verified) verifiedPids.Add(item.Pid);',
  '        int untracked = 0;',
  '        HashSet<uint> seen = new HashSet<uint>();',
  '        List<uint> queue = new List<uint>();',
  '        queue.Add(rootPid);',
  '        seen.Add(rootPid);',
  '        int head = 0;',
  '        while (head < queue.Count)',
  '        {',
  '            uint parentPid = queue[head];',
  '            head++;',
  '            foreach (uint childPid in ChildrenOf(after, parentPid))',
  '            {',
  '                if (!seen.Add(childPid)) continue;',
  '                if (reusedPids.Contains(childPid)) continue;',
  '                if (!verifiedPids.Contains(childPid))',
  '                {',
  '                    if (!unconfirmedPids.Contains(childPid))',
  '                    {',
  '                        untracked++;',
  '                        remaining.Add(childPid);',
  '                        untrackedPids.Add(childPid);',
  '                    }',
  '                }',
  '                queue.Add(childPid);',
  '            }',
  '        }',
  '        return untracked;',
  '    }',
  '',
  '    private static Dictionary<uint, uint> TakeSnapshot()',
  '    {',
  '        IntPtr snapshot = CreateToolhelp32Snapshot(SnapshotProcesses, 0u);',
  '        if (snapshot == InvalidHandle) return null;',
  '        Dictionary<uint, uint> parents = new Dictionary<uint, uint>();',
  '        try',
  '        {',
  '            ProcessEntry entry = new ProcessEntry();',
  '            entry.Size = (uint)Marshal.SizeOf(typeof(ProcessEntry));',
  '            if (Process32FirstW(snapshot, ref entry))',
  '            {',
  '                do',
  '                {',
  '                    parents[entry.ProcessId] = entry.ParentProcessId;',
  '                }',
  '                while (Process32NextW(snapshot, ref entry));',
  '            }',
  '        }',
  '        finally',
  '        {',
  '            CloseHandle(snapshot);',
  '        }',
  '        return parents;',
  '    }',
  '',
  '    private static List<uint> ChildrenOf(Dictionary<uint, uint> parents, uint parentPid)',
  '    {',
  '        List<uint> children = new List<uint>();',
  '        foreach (KeyValuePair<uint, uint> pair in parents)',
  '        {',
  '            if (pair.Value == parentPid) children.Add(pair.Key);',
  '        }',
  '        return children;',
  '    }',
  '',
  '    private static bool GetCreatedUtc(IntPtr handle, out long createdUtc)',
  '    {',
  '        FileTime creation;',
  '        FileTime exit;',
  '        FileTime kernel;',
  '        FileTime user;',
  '        createdUtc = 0;',
  '        if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user)) return false;',
  '        createdUtc = creation.Value;',
  '        return true;',
  '    }',
  '',
  '    private static long LocalTicksOf(long createdUtc)',
  '    {',
  '        try',
  '        {',
  '            return DateTime.FromFileTimeUtc(createdUtc).ToLocalTime().Ticks;',
  '        }',
  '        catch (ArgumentOutOfRangeException)',
  '        {',
  '            return -1;',
  '        }',
  '    }',
  '',
  '    private static long CreatedLocalOf(List<Verified> verified, uint pid)',
  '    {',
  '        foreach (Verified item in verified)',
  '        {',
  '            if (item.Pid == pid) return item.CreatedLocalTicks;',
  '        }',
  '        return 0;',
  '    }',
  '',
  '    private static bool TryParseExpected(string text, out long localTicks)',
  '    {',
  '        localTicks = 0;',
  '        DateTime parsed;',
  '        if (!DateTime.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out parsed)) return false;',
  '        DateTime local;',
  '        if (parsed.Kind == DateTimeKind.Utc) local = parsed.ToLocalTime();',
  '        else if (parsed.Kind == DateTimeKind.Local) local = parsed;',
  '        else local = DateTime.SpecifyKind(parsed, DateTimeKind.Local);',
  '        localTicks = local.Ticks;',
  '        return true;',
  '    }',
  '',
  '    private static bool SameMicrosecond(long left, long right)',
  '    {',
  '        return left - (left % 10L) == right - (right % 10L);',
  '    }',
  '}',
].join('\n');

/**
 * Windows 结束进程树的固定脚本（ISS-629）：先按停止前快照的创建时间核对根进程，再在同一个脚本里
 * 按父链枚举后代、逐个核对句柄创建时间后终止，并输出固定 JSON 结果。Add-Type 或受限语言模式
 * 不可用时输出 `degraded`，调用方只结束自己持有的子进程并把后代记为未确认，不退回未核对的 taskkill。
 * @param {number} pid
 * @param {string} expectedStartedAt - 停止前快照里根进程的启动时间。
 */
export function verifiedTreeKillScript(pid, expectedStartedAt) {
  if (!Number.isInteger(pid) || pid < 0 || pid > 0xffffffff) throw new Error('pid must be a non-negative integer');
  if (typeof expectedStartedAt !== 'string' || expectedStartedAt.length === 0) throw new Error('expectedStartedAt must be a non-empty string');
  const expected = expectedStartedAt.replaceAll("'", "''");
  return `$ErrorActionPreference = 'Stop'
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
  [Console]::Out.WriteLine('{"state":"degraded","reason":"constrained-language"}')
  exit 0
}
$result = '{"state":"degraded","reason":"unexpected"}'
try {
  Add-Type -TypeDefinition @'
${TREE_KILL_CSHARP}
'@
  $result = [DsafmProcessTree]::Run([uint32]${pid}, '${expected}')
} catch {
  $result = '{"state":"degraded","reason":"add-type-or-invoke-failed"}'
}
[Console]::Out.WriteLine($result)`;
}

const TREE_KILL_STATES = new Set(['gone', 'reused', 'killed', 'partial', 'unconfirmed', 'degraded']);

/**
 * 核对脚本的输出：`gone`（根进程已退出）、`reused`（创建时间不一致，未结束任何进程）、
 * `killed`（已核对的进程全部确认退出）、`partial`（仍有未确认退出或未跟踪的进程）、
 * `unconfirmed`／`degraded`（无法核对，未按旧进程号结束任何进程）。只接受固定状态与计数字段。
 */
export function parseTreeKillResult(stdout) {
  for (const line of typeof stdout === 'string' ? stdout.split(/\r?\n/u) : []) {
    const text = line.trim();
    if (text.length === 0) continue;
    try {
      const item = JSON.parse(text);
      if (item === null || typeof item !== 'object' || Array.isArray(item) || !TREE_KILL_STATES.has(item.state)) continue;
      const outcome = { state: item.state };
      for (const key of ['killed', 'terminateFailed', 'verified', 'reused', 'unconfirmed', 'untracked', 'accessDenied', 'remaining']) {
        if (Number.isInteger(item[key]) && item[key] >= 0) outcome[key] = item[key];
      }
      if (item.recheck === false) outcome.recheck = false;
      if (item.untrackedUnknown === true) outcome.recheck = false;
      for (const key of ['remainingPids', 'untrackedPids', 'unconfirmedPids']) {
        if (!Array.isArray(item[key])) continue;
        const pids = item[key].filter((value) => Number.isInteger(value) && value > 0);
        if (pids.length > 0) outcome[key] = pids;
      }
      if (typeof item.reason === 'string' && item.reason.length > 0) outcome.reason = item.reason;
      if (Number.isInteger(item.exitCode)) outcome.exitCode = item.exitCode;
      return outcome;
    } catch { /* 非 JSON 行忽略 */ }
  }
  return undefined;
}

/**
 * 把核对脚本的结局映射到停止摘要的兼容字段（ISS-629）：`method` 区分按句柄核对结束
 * （`verified-handle-tree`）与只结束自己持有的子进程（`direct-kill`）；`descendants` 取
 * `none-observed`／`exited`／`unconfirmed`；`pids` 只放未确认退出、可继续探测的进程号。
 * 无法核对、根进程已退出或已复用一律按未确认报告，不写成已清理。
 * @param {object|undefined} outcome - `parseTreeKillResult` 的结果。
 * @param {readonly number[]} [preDescendantPids] - 停止前快照里归属到本调查的后代进程号。
 */
export function treeKillOutcomeOf(outcome, preDescendantPids = []) {
  const known = Array.isArray(preDescendantPids) ? preDescendantPids.filter((pid) => Number.isInteger(pid) && pid > 0) : [];
  const fallback = known.length > 0 ? { pids: known } : {};
  if (outcome === undefined || outcome === null || typeof outcome !== 'object') {
    return { method: 'direct-kill', descendants: 'unconfirmed', outcome: 'unverified', ...fallback };
  }
  if (outcome.state === 'gone') return { method: 'direct-kill', descendants: 'unconfirmed', outcome: 'root-exited', ...fallback };
  if (outcome.state === 'reused') return { method: 'direct-kill', descendants: 'unconfirmed', outcome: 'pid-reused', ...fallback };
  if (outcome.state === 'unconfirmed' || outcome.state === 'degraded') {
    return {
      method: 'direct-kill',
      descendants: 'unconfirmed',
      outcome: outcome.reason === 'root-open-failed' ? 'permission-denied' : 'unverified',
      ...fallback,
    };
  }
  if (outcome.state === 'killed' || outcome.state === 'partial') {
    const valid = (list) => (Array.isArray(list) ? list : []).filter((pid) => Number.isInteger(pid) && pid > 0);
    const remaining = Number.isInteger(outcome.remaining) ? outcome.remaining : 0;
    const remainingPids = valid(outcome.remainingPids);
    const untrackedPids = valid(outcome.untrackedPids);
    const unconfirmedPids = valid(outcome.unconfirmedPids);
    // 防御性复核：脚本的 killed 本应已满足这些计数为零；JS 不单凭 state 字样下结论（ISS-629）。
    const allGone = outcome.state === 'killed' && remaining === 0 && outcome.recheck !== false
      && !(outcome.unconfirmed > 0) && !(outcome.accessDenied > 0) && !(outcome.terminateFailed > 0)
      && !(outcome.untracked > 0) && !(outcome.reused > 0)
      && untrackedPids.length === 0 && unconfirmedPids.length === 0;
    if (allGone) {
      const sawDescendant = known.length > 0 || (Number.isInteger(outcome.verified) && outcome.verified > 1);
      return { method: 'verified-handle-tree', descendants: sawDescendant ? 'exited' : 'none-observed', outcome: 'exited' };
    }
    const pids = [...new Set([...remainingPids, ...untrackedPids, ...unconfirmedPids])];
    const reason = outcome.accessDenied > 0 ? 'permission-denied'
      : outcome.recheck === false ? 'recheck-failed'
        : outcome.reused > 0 ? 'pid-reused'
          : untrackedPids.length > 0 ? 'untracked-descendant'
            : unconfirmedPids.length > 0 || outcome.unconfirmed > 0 ? 'identity-unverified' : 'still-running';
    return { method: 'verified-handle-tree', descendants: 'unconfirmed', outcome: reason, ...(pids.length > 0 ? { pids } : {}) };
  }
  return { method: 'direct-kill', descendants: 'unconfirmed', outcome: 'unverified', ...fallback };
}

/** POSIX 向进程组补发 SIGKILL 后的有界探测：`gone` 即整组已退出；到上限仍存在返回 `alive`。 */
async function probeGroupUntilGone(pgid, killImpl, maxMs, pollMs) {
  const startedAt = Date.now();
  for (;;) {
    if (groupProbe(pgid, killImpl) === 'gone') return 'gone';
    const remaining = maxMs - (Date.now() - startedAt);
    if (remaining <= 0) return 'alive';
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(1, Math.min(pollMs, remaining)));
      timer.unref?.();
    });
  }
}

/**
 * 建立未确认退出的再核 Promise：有界轮询，实际消失返回 `exited-late`，到上限仍能确认存活返回
 * `residual`，没有可核证据（空集合、身份无法核实、探测报错）返回 `unconfirmed`，并附可继续调用的
 * `recheck`（design §7.4：之后由共享调度器退避复核，不反复启动调查命令）。缺证不当作已退出。
 */
function createResidualWait({ platform, pgid, pids, budgets, killImpl = process.kill, now = Date.now }) {
  const entry = { platform, pgid, pids, startedAt: now(), status: 'pending' };
  residualRegistry.add(entry);
  const probe = () => {
    if (platform === 'win32') return probePids(pids, killImpl);
    if (!Number.isInteger(pgid)) return 'empty';
    try {
      killImpl(-pgid, 0);
      return 'alive';
    } catch (error) {
      const code = reasonOf(error);
      if (code === 'ESRCH') return 'gone';
      if (code === 'EPERM') return 'alive';
      return 'unknown';
    }
  };
  const recheck = () => {
    const startedAt = entry.startedAt;
    const state = probe();
    const waitedMs = Math.max(0, now() - startedAt);
    if (state === 'gone') return { status: 'exited-late', waitedMs };
    if (state === 'alive') return { status: 'residual', waitedMs };
    return { status: 'unconfirmed', waitedMs };
  };
  const wait = new Promise((resolve) => {
    const startedAt = entry.startedAt;
    const finish = (status) => {
      if (entry.status !== 'pending') return;
      entry.status = status;
      residualRegistry.delete(entry);
      resolve({ status, waitedMs: Math.max(0, now() - startedAt), recheck });
    };
    const check = () => {
      const state = probe();
      if (state === 'gone') {
        finish('exited-late');
        return;
      }
      if (now() - startedAt >= budgets.residualMaxMs) {
        // 到上限时能确认仍存活归 residual；缺证只归 unconfirmed，两者都保留占用（由运行时处理）。
        finish(state === 'alive' ? 'residual' : 'unconfirmed');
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
 * @param {Function} [input.onInvestigationStart] - 发起子进程前登记调查占用，返回幂等的结束函数。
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
    onInvestigationStart,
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
    const endInvestigation = typeof onInvestigationStart === 'function' ? onInvestigationStart() : undefined;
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
      endInvestigation?.();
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
      endInvestigation?.();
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
        // 停止核对的结局（design §4.5 `stop.outcome`）：只有实际做过核对或确认了根进程已退出时才有值，
        // 直接结束与 POSIX 进程组停止不产生这个字段。
        let outcome;
        if (stopMode === 'direct') {
          method = 'direct-kill';
          try { child.kill?.('SIGTERM'); } catch { /* 忽略 */ }
          if (await waitForExit(child, Math.min(budgets.directExitMs, remainingOf())) !== true) {
            try { child.kill?.('SIGKILL'); } catch { /* 忽略 */ }
            await waitForExit(child, Math.min(budgets.forceExitMs, remainingOf()));
          }
          direct = child?.[EXIT] !== undefined ? 'exited' : 'unconfirmed';
        } else if (windows) {
          // Node 仍持有子进程句柄（exit 尚未到达）时进程号不会被复用，停止前快照里同号进程的启动时间
          // 就是本调查子进程的；exit 已到达后快照里的同号进程是别的进程，树无法归属（ISS-629）。
          const rootOpenBefore = child?.[EXIT] === undefined;
          const pre = await runAuxCommand({
            command: windowsPowerShellPath(),
            args: ['-NoProfile', '-NonInteractive', '-Command', snapshotScript()],
            timeoutMs: Math.min(budgets.snapshotMs, remainingOf()),
            spawnImpl,
            onSpawn,
          });
          const rootOpenAfter = child?.[EXIT] === undefined;
          let preDesc;
          let rootStartedAt;
          if (pre.spawnError !== undefined || pre.timedOut === true || pre.code !== 0) {
            descendants = 'unconfirmed';
            outcome = 'unverified';
          } else {
            const rows = parseProcessSnapshot(pre.stdout);
            const rootRow = rows.find((row) => row.pid === child.pid);
            if (!rootOpenAfter && rootRow !== undefined) {
              // 子进程已退出而快照里仍有同号进程：进程号已被复用，它的后代不是本调查的，不能归属。
              // 快照期间退出（快照前后句柄由开变关）也不结束进程树：rootStartedAt 为空，只结束自己持有的子进程，
              // 残留进入复核窗口（design §4.5）。
              descendants = 'unconfirmed';
              outcome = 'pid-reused';
            } else {
              preDesc = descendantsOf(child.pid, rows);
              descendants = preDesc.length === 0 ? 'none-observed' : 'unconfirmed';
              if (rootOpenBefore && rootOpenAfter && rootRow?.startedAt) rootStartedAt = rootRow.startedAt;
              // 快照时根进程句柄已关闭：没有可核对的根，后面的进程树核对不会运行，结局按根进程已退出如实记下。
              if (!rootOpenAfter) outcome = 'root-exited';
            }
          }
          if (child?.[EXIT] === undefined && rootStartedAt !== undefined) {
            // 结束进程树：同一脚本内先按句柄核对根进程创建时间，再枚举后代、逐个核对后只用已核对的句柄
            // 终止；进程已退出、创建时间不同、后代父链断裂或 Add-Type 不可用时不按旧进程号结束任何进程，
            // 只结束自己持有的子进程，并把结局如实映射为未确认（ISS-629）。
            const kill = await runAuxCommand({
              command: windowsPowerShellPath(),
              args: ['-NoProfile', '-NonInteractive', '-Command', verifiedTreeKillScript(child.pid, rootStartedAt)],
              timeoutMs: Math.min(budgets.verifyKillMs, remainingOf()),
              spawnImpl,
              onSpawn,
            });
            const killResult = kill.spawnError === undefined && kill.timedOut !== true && kill.code === 0
              ? parseTreeKillResult(kill.stdout)
              : undefined;
            const mapped = treeKillOutcomeOf(killResult, (preDesc ?? []).map((item) => item.pid));
            method = mapped.method;
            descendants = mapped.descendants;
            outcome = mapped.outcome;
            if (mapped.pids !== undefined) pids = mapped.pids;
          } else {
            method = 'direct-kill';
          }
          // 未按句柄核对结束、或核对的脚本没能确认根进程退出时，只用 Node 持有的子进程句柄补一次；
          // 不按旧进程号结束进程树。
          if (method !== 'verified-handle-tree' || child?.[EXIT] === undefined) {
            try { child.kill?.('SIGKILL'); } catch { /* 忽略 */ }
          }
          if (await waitForExit(child, Math.min(budgets.directExitMs, remainingOf())) !== true) {
            try { child.kill?.('SIGKILL'); } catch { /* 忽略 */ }
            await waitForExit(child, Math.min(budgets.forceExitMs, remainingOf()));
          }
          direct = child?.[EXIT] !== undefined ? 'exited' : 'unconfirmed';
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
          // 子进程先退出不等于整组已退出（ISS-629）：同组后代仍在运行时继续发送 SIGKILL，并以 kill(-pgid, 0)
          // 有界探测，确认无存活才记为无残留；探测仍存在就如实记为未确认，交给复核窗口。
          let groupState = groupProbe(pgid, killImpl);
          if (groupState === 'alive') {
            sendGroupSignal(pgid, 'SIGKILL', killImpl);
            groupState = await probeGroupUntilGone(pgid, killImpl, Math.min(budgets.forceExitMs, remainingOf()), budgets.residualPollMs);
          }
          descendants = groupState === 'gone' ? 'none-observed' : 'unconfirmed';
          if (descendants === 'unconfirmed') pids = [pgid];
        }
        const waitedMs = Math.max(0, Date.now() - stopStartedAt);
        const stop = {
          reason,
          direct,
          ...(typeof exitInfo.code === 'number' ? { exitCode: exitInfo.code } : {}),
          descendants,
          method,
          ...(typeof outcome === 'string' ? { outcome } : {}),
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
