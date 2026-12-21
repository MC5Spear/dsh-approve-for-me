/**
 * 审查调查工具注册与回喂（design §4.2、§4.5、§5.1；W3 的只读实现）。
 *
 * 暴露文件、会话与受控本地状态读取工具，不提供写入、网络、凭据或子代理入口。本地状态视图只运行
 * 固定命令或固定只读子命令，参数是白名单；它不是任意命令执行，也不结束、挂起或修改任何进程。
 * `process_list` 分两阶段：第一阶段只取 pid／父进程／名称／映像路径／启动时间；只有宿主 owner 列表确认
 * 属于本任务、且启动时间核对为同一实例的单个 pid 才在第二阶段读取命令行（Windows 在同一次查询内先核对
 * 再写命令行）。本插件不提供 Git 仓库
 * 查询，需要仓库事实时只能从已有材料与文件工具能核对的路径事实判断，并说明缺哪一项。
 * 工具结果以结构化状态回喂，错误/超时/取消不抛异常；停止核对由 `local-exec` 完成，未确认退出
 * 作为残留交给运行时。
 * 工具结果里的错误说明按 `language.agent` 取两语，结构化字段（status/code/truncated/nextOffset 等）
 * 保持原样。到界停下的结果另附两语的续查说明（需求 §6.4.5「可从 {position} 继续」），位置取自结构化字段。
 *
 * 本次动作的参数全文由 `action_arguments` 按偏移读取：动作块只保留序列化参数的开头（design §3.7），
 * 模型用它核对缺段；该工具只读取本次审查绑定的动作，不接受路径、会话或调用标识，不扩大任何权限。
 *
 * @module dsh-approve-for-me/core/review-tools
 */
import { spawn } from 'node:child_process';
import { readlinkSync } from 'node:fs';
import path from 'node:path';
import { createDriveTypes } from './drive-types.js';
import { FS_TOOL_DEFINITIONS, createFsTools } from './fs-tools.js';
import { HISTORY_TEXT_MAX_CHARS, HISTORY_TOOL_DEFINITIONS, createHistoryTools } from './history-tools.js';
import { PERMISSION_USAGE_TOOL_DEFINITIONS, PERMISSION_USAGE_TOOL_NAME, createPermissionUsageTools } from './permission-usage.js';
import { POSIX_PS_CANDIDATES, runFixedCommand, windowsPowerShellPath } from './local-exec.js';
import { createPathBoundary } from './path-boundary.js';
import { localizedToolMessage, mountSkippedText } from './review-texts.js';

/** 文件工具集合与历史工具集合，便于分派。 */
const FS_TOOL_NAMES = new Set(FS_TOOL_DEFINITIONS.map((definition) => definition.name));
const HISTORY_TOOL_NAMES = new Set(HISTORY_TOOL_DEFINITIONS.map((definition) => definition.name));

/** action_arguments 单次返回上限（字符，按序列化后的参数文本计）。 */
export const ACTION_ARGUMENTS_MAX_CHARS = 32 * 1024;
/** 本次工具集新增的稳定码（`review-texts.js` 的 TOOL_TEXTS 尚未收录，两语说明见 EXTRA_TOOL_TEXTS）。 */
export const ACTION_TOOL_CODES = Object.freeze(['ARGUMENTS_UNAVAILABLE', 'INVALID_OFFSET', 'CONTINUE_POSITION_LOST']);
/** 历史单条正文分段读取新增的稳定码（两语说明同样见 EXTRA_TOOL_TEXTS）。 */
export const HISTORY_TEXT_TOOL_CODES = Object.freeze(['INVALID_EVENT_SEQ', 'INVALID_TEXT_OFFSET', 'INVALID_MAX_CHARS', 'EVENT_NOT_FOUND']);

/** 本次动作参数读取工具（参数 schema 与实现同源；只绑定本次审查的动作；`descriptionZh` 是同义中文说明，见 `toolSchemaOf`）。 */
export const ACTION_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'action_arguments',
    description: `Read the serialized arguments of the action under review as plain text, starting at the given character offset. The action block in the material shows only the beginning of long arguments (at most 65536 characters) and ends with a truncation note giving the total length; use this tool to read any later part. Returns at most ${ACTION_ARGUMENTS_MAX_CHARS} characters per call; use nextOffset to continue. Bound to this approval only: it cannot read any other action, file or session.`,
    descriptionZh: `从给定字符偏移起，按纯文本读取本次受审动作的序列化参数。材料里的动作块只显示长参数的开头（最多 65536 个字符），末尾带给出总长度的截断说明；用本工具读取其后的任何部分。每次调用最多返回 ${ACTION_ARGUMENTS_MAX_CHARS} 个字符；用 nextOffset 续读。只绑定本次审批：不能读取任何其他动作、文件或会话。`,
    parameters: {
      type: 'object',
      properties: {
        offset: { type: 'integer', minimum: 0, description: 'First character to read (default 0). Use nextOffset from a truncated result to continue.', descriptionZh: '起始字符（默认 0）。结果被截断时，用返回的 nextOffset 续读。' },
        maxChars: { type: 'integer', minimum: 1, maximum: ACTION_ARGUMENTS_MAX_CHARS, description: `Characters to read (default and maximum ${ACTION_ARGUMENTS_MAX_CHARS}).`, descriptionZh: `读取的字符数（默认且最大为 ${ACTION_ARGUMENTS_MAX_CHARS}）。` },
      },
      required: [],
      additionalProperties: false,
    },
  },
]);
const ACTION_TOOL_NAMES = new Set(ACTION_TOOL_DEFINITIONS.map((definition) => definition.name));

/**
 * 发给模型的工具 schema，按当次审查的语言选说明（需求 §6.4.1 `language.agent` 控制工具说明）：
 * `zh` 取 `descriptionZh`，否则取英文 `description`；没有中文说明的工具或参数回退英文原文。
 * 工具与参数的正式名称、类型与约束不翻译；输出不带 `descriptionZh`，与英文档的 schema 形状一致。
 * @param {'zh' | 'en'} language
 * @param {{name: string, description?: string, descriptionZh?: string, descriptionPosix?: string, descriptionPosixZh?: string, parameters?: object}} definition
 * @param {string} [platform] - 审查所在平台（默认 `process.platform`）；搜索与查找工具的链接说明按平台取句（design §4.3）。
 * @returns {{name: string, description?: string, parameters?: object}}
 */
export function toolSchemaOf(language, definition, platform = process.platform) {
  const zh = language === 'zh';
  const posix = platform !== 'win32';
  const pick = (item) => {
    if (zh) {
      if (posix && typeof item?.descriptionPosixZh === 'string') return item.descriptionPosixZh;
      if (typeof item?.descriptionZh === 'string') return item.descriptionZh;
    }
    if (posix && typeof item?.descriptionPosix === 'string') return item.descriptionPosix;
    return item?.description;
  };
  const { description, descriptionZh, descriptionPosix, descriptionPosixZh, parameters, ...rest } = definition;
  const localize = (node) => {
    if (Array.isArray(node)) return node.map(localize);
    if (node === null || typeof node !== 'object') return node;
    const { description: text, descriptionZh: textZh, descriptionPosix: textPosix, descriptionPosixZh: textPosixZh, ...schema } = node;
    const local = zh
      ? (posix && typeof textPosixZh === 'string' ? textPosixZh : typeof textZh === 'string' ? textZh : text)
      : (posix && typeof textPosix === 'string' ? textPosix : text);
    const out = {};
    for (const [key, value] of Object.entries(schema)) {
      out[key] = key === 'properties' && value !== null && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).map(([name, property]) => [name, localize(property)]))
        : key === 'items' || (key === 'additionalProperties' && value !== null && typeof value === 'object')
          ? localize(value) : value;
    }
    if (local !== undefined) out.description = local;
    return out;
  };
  const properties = parameters?.properties;
  if (properties === null || typeof properties !== 'object') return { ...rest, description: pick(definition), parameters: localize(parameters) };
  return { ...rest, description: pick(definition), parameters: localize(parameters) };
}

/** 安全序列化工具结果；循环引用或不可序列化时返回结构化内部错误。 */
function stringifyResult(payload) {
  try {
    return JSON.stringify(payload);
  } catch (error) {
    return JSON.stringify({ status: 'error', code: 'INTERNAL', message: String(error?.message ?? error) });
  }
}

/** 序列化动作参数：与动作块（`actionBlockOf` 的 `safeJson`）同一文本，偏移因此可以对齐。 */
function serializeArguments(value) {
  try {
    const text = JSON.stringify(value ?? null);
    return text === undefined ? undefined : text;
  } catch {
    return undefined;
  }
}

/**
 * 本次动作参数的按偏移读取器。
 * @param {object} binding - W1 动作绑定（取 arguments、toolName、callId）。
 * @param {AbortSignal} [signal]
 * @param {() => number} [deadline] - 剩余总时限（毫秒）。
 * @param {() => number} [now]
 */
function createActionTools(binding, { signal, deadline, now } = {}) {
  const remaining = deadline ?? (() => Number.POSITIVE_INFINITY);
  const clock = now ?? Date.now;
  const state = { calls: 0, cancelled: 0, timeouts: 0, failures: 0 };
  const bound = binding !== null && typeof binding === 'object' ? binding : undefined;
  const text = bound === undefined ? undefined : serializeArguments(bound.arguments);

  /** 执行一次工具调用；永不抛错。 */
  async function execute(name, args = {}) {
    state.calls += 1;
    try {
      if (name !== 'action_arguments') {
        state.failures += 1;
        return { status: 'error', code: 'UNSUPPORTED_OPERATION', message: '调查工具不支持该操作', tool: String(name) };
      }
      if (signal?.aborted === true) {
        state.cancelled += 1;
        return { status: 'cancelled', code: 'CANCELLED', message: '调查已取消' };
      }
      if (remaining() <= 0) {
        state.timeouts += 1;
        return { status: 'timeout', code: 'TIMEOUT', message: '调查总时限已到' };
      }
      // 没有绑定动作、或参数不可序列化：如实说明本次没有可读的参数全文，不伪造。
      if (bound === undefined || text === undefined) {
        state.failures += 1;
        return { status: 'error', code: 'ARGUMENTS_UNAVAILABLE', message: '本次审查没有绑定的动作参数，或参数不可序列化' };
      }
      // schema 把 offset 标为可选并写明默认 0；模型省略 offset 时从开头读取，不按越界处理。
      const offset = args.offset === undefined ? 0 : args.offset;
      if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset >= text.length) {
        state.failures += 1;
        return {
          status: 'error',
          code: 'INVALID_OFFSET',
          message: `offset 必须是 0 到 ${Math.max(0, text.length - 1)} 之间的整数（本次参数共 ${text.length} 字符）`,
          total: text.length,
        };
      }
      const maxChars = typeof args.maxChars === 'number' && Number.isInteger(args.maxChars)
        ? Math.min(ACTION_ARGUMENTS_MAX_CHARS, Math.max(1, args.maxChars))
        : ACTION_ARGUMENTS_MAX_CHARS;
      const content = text.slice(offset, offset + maxChars);
      const nextOffset = offset + content.length;
      const truncated = nextOffset < text.length;
      return {
        status: 'ok',
        actionTool: typeof bound.toolName === 'string' ? bound.toolName : undefined,
        callId: typeof bound.callId === 'string' ? bound.callId : undefined,
        argumentsSource: bound.argumentsSource,
        offset,
        chars: content.length,
        total: text.length,
        truncated,
        nextOffset: truncated ? nextOffset : undefined,
        content,
        readAt: clock(),
      };
    } catch (error) {
      state.failures += 1;
      return { status: 'error', code: 'INTERNAL', message: String(error?.message ?? error) };
    }
  }

  return { tools: ACTION_TOOL_DEFINITIONS, execute, state };
}

// ── 本地状态只读视图：两阶段进程查询 ──────────────────────────────────────────
// 第一阶段只运行固定元数据查询（Windows 的脚本不含 CommandLine，POSIX 的 ps 不含 args）。
// 第二阶段只在宿主 owner 列表当场确认该 pid 是本任务仍在运行的终端后读取命令行，并以第一阶段的
// 启动时间核对进程实例：Windows 先在脚本内按句柄读取创建时间并比对，一致后才发一条同时按
// ProcessId 与 CreationDate 过滤的 WMI 查询，换替进程的参数不会被索取，也不会返回给插件；
// POSIX 只发一次 `ps -p <pid> -o lstart=,args=`，在同一行里比对 lstart，不一致就不采用参数。
// 绝不把全机命令行批量交给模型。

/** 进程只读视图单次返回的进程数上限。 */
export const PROCESS_MAX_RESULTS = 50;
/** 显式请求命令行正文时，单条保留的字符上限。 */
export const PROCESS_MAX_COMMAND_LINE_CHARS = 2000;
/** 进程元数据与第二阶段的单次输出上限（字节）。 */
export const PROCESS_MAX_OUTPUT_BYTES = 512 * 1024;
/** 单次本地状态命令的时限、错误信息保留的字符上限。 */
export const LOCAL_STATE_TIMEOUT_MS = 10_000;
export const LOCAL_STATE_STDERR_MAX_CHARS = 4000;
/** 判断宿主后代时允许的父链深度；超过即视为关系不可证。 */
export const PROCESS_RELATION_MAX_DEPTH = 64;

/** Windows 第一阶段固定脚本：不出现 CommandLine 字样，从源头不取该属性。 */
export const WINDOWS_PROCESS_METADATA_SCRIPT = `$ErrorActionPreference = 'Stop'
Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate | ForEach-Object {
  [pscustomobject]@{
    pid = $_.ProcessId
    parentPid = $_.ParentProcessId
    name = $_.Name
    executablePath = $_.ExecutablePath
    startedAt = $(if ($null -ne $_.CreationDate) { $_.CreationDate.ToString('o') } else { $null })
  } | ConvertTo-Json -Compress
}`;

/**
 * Windows 第二阶段固定脚本：先按句柄核对实例身份，再在同时含 `ProcessId` 与 `CreationDate`
 * 的 WQL 过滤下索取该实例的命令行。顺序是：
 * 1. `Process.GetProcessById(pid)` 打开句柄读 `StartTime`，与第一阶段的启动时间按微秒核对（WMI 的
 *    `CreationDate.ToString('o')` 与 FILETIME 的时间基准、时区与精度不同，统一换算成本地时间后比较）；
 * 2. 一致才把该启动时间转成 DMTF 时间，发一条 `Win32_Process` 查询，WHERE 同时含 `ProcessId` 与
 *    `CreationDate`；即使 PID 在此期间被复用，查询也只会返回同一实例行或没有行，不会取回无关进程参数；
 * 3. 返回行再核对启动时间，一致才把命令行写进输出。
 * 进程已退出（`gone`）、创建时间不一致或过滤后没有行（`changed`）、无法打开句柄或读取/查询失败
 * （`unverified`，带原因）都不含命令行正文。
 * @param {number} pid
 * @param {string} expectedStartedAt - 第一阶段取得的该 pid 启动时间（`CreationDate.ToString('o')`）。
 */
export function windowsCommandLineScript(pid, expectedStartedAt) {
  if (!Number.isInteger(pid) || pid < 0 || pid > 0xffffffff) throw new Error('pid must be a non-negative integer');
  if (typeof expectedStartedAt !== 'string' || expectedStartedAt.length === 0) throw new Error('expectedStartedAt must be a non-empty string');
  const expected = expectedStartedAt.replaceAll("'", "''");
  return `$ErrorActionPreference = 'Stop'
$targetPid = ${pid}
$expectedText = '${expected}'
$result = $null
try {
  $expectedLocal = [datetime]::Parse($expectedText, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)
  if ($expectedLocal.Kind -eq [System.DateTimeKind]::Utc) {
    $expectedLocal = $expectedLocal.ToLocalTime()
  } elseif ($expectedLocal.Kind -ne [System.DateTimeKind]::Local) {
    $expectedLocal = [datetime]::SpecifyKind($expectedLocal, [System.DateTimeKind]::Local)
  }
  $process = $null
  try {
    $process = [System.Diagnostics.Process]::GetProcessById($targetPid)
  } catch [System.ArgumentException] {
    $result = [pscustomobject]@{ pid = $targetPid; state = 'gone' }
  }
  if ($null -eq $result -and $null -ne $process) {
    $startedAt = $process.StartTime
    $startLocal = if ($startedAt.Kind -eq [System.DateTimeKind]::Utc) { $startedAt.ToLocalTime() } else { $startedAt }
    $same = (($startLocal.Ticks - ($startLocal.Ticks % 10)) -eq ($expectedLocal.Ticks - ($expectedLocal.Ticks % 10)))
    if (-not $same) {
      $result = [pscustomobject]@{ pid = $targetPid; startedAt = $startedAt.ToString('o'); state = 'changed' }
    } else {
      $dmtf = [System.Management.ManagementDateTimeConverter]::ToDmtfDateTime($expectedLocal)
      $query = "SELECT ProcessId,CreationDate,CommandLine FROM Win32_Process WHERE ProcessId = $targetPid AND CreationDate = '$dmtf'"
      $row = Get-CimInstance -Query $query -ErrorAction Stop
      if ($null -eq $row) {
        $result = [pscustomobject]@{ pid = $targetPid; state = 'changed' }
      } else {
        $rowStartedAt = $(if ($null -ne $row.CreationDate) { $row.CreationDate.ToString('o') } else { $null })
        if ($rowStartedAt -ne $expectedText) {
          $result = [pscustomobject]@{ pid = $targetPid; startedAt = $rowStartedAt; state = 'changed' }
        } else {
          $result = [pscustomobject]@{ pid = $targetPid; startedAt = $rowStartedAt; commandLine = $row.CommandLine; state = 'returned' }
        }
      }
    }
  }
} catch {
  $reason = 'query-failed'
  if ($_.Exception -is [System.ComponentModel.Win32Exception]) { $reason = 'open-failed' }
  $result = [pscustomobject]@{ pid = $targetPid; state = 'unverified'; reason = $reason }
}
if ($null -eq $result) {
  $result = [pscustomobject]@{ pid = $targetPid; state = 'unverified'; reason = 'unexpected' }
}
$result | ConvertTo-Json -Compress`;
}

/** POSIX 两阶段的固定参数：第一阶段不取 args，第二阶段才取 args。 */
export const POSIX_PROCESS_METADATA_ARGS = Object.freeze(['-axo', 'pid=,ppid=,lstart=,comm=']);
export const POSIX_PROCESS_IDENTITY_ARGS = Object.freeze(['-o', 'lstart=,comm=']);
export const POSIX_PROCESS_COMMAND_LINE_ARGS = Object.freeze(['-o', 'lstart=,args=']);

/** 权限类错误在 stderr 或宿主错误中的常见写法（中英文）。 */
const PERMISSION_RE = /(?:access is denied|access denied|permission denied|permissiondenied|eacces|eperm|拒绝访问|权限不足|0x80041003)/iu;

/**
 * 本工具集新增稳定码（两语说明见 EXTRA_TOOL_TEXTS）。
 * 只列本地状态视图自己的码；CANCELLED／TIMEOUT 沿用既有的两语说明。
 */
export const LOCAL_STATE_TOOL_CODES = Object.freeze([
  'INVALID_ARGUMENTS',
  'PROCESS_QUERY_UNAVAILABLE',
  'PROCESS_PERMISSION_DENIED',
  'PROCESS_QUERY_FAILED',
  'PROCESS_COMMAND_LINE_OUT_OF_SCOPE',
  'PROCESS_CHANGED',
  'PROCESS_COMMAND_LINE_UNAVAILABLE',
  // 未知残留计数达到上限：新的调查类调用在启动任何子进程之前被拒（design §7.4）。
  'PROCESS_RESIDUAL_LIMIT',
]);

/**
 * 进程只读视图。放在既有调查工具集里，名称与参数是闭集：不是任意命令执行，
 * 未知参数在启动任何子进程之前拒绝。
 */
export const LOCAL_STATE_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'process_list',
    description: `list matching local processes read-only (pid, name/image path, start time). The command line is not returned by default; it is read and returned only when a single pid is confirmed by the host's owner-scoped terminal list to belong to this task. Being a host descendant, sharing the working directory, or sharing a name is not enough. It never ends, suspends, or changes a process, and never uses the network. At most ${PROCESS_MAX_RESULTS} processes are returned; a truncated list does not prove that a process is absent, idle, or not using a file. Use exactly one of pid and match.`,
    descriptionZh: `只读列出匹配的本机进程（pid、名称／映像路径、启动时间）。默认不返回命令行；仅当单个 pid 经宿主按 owner 围栏返回的终端列表确认属于本任务时，才读取并返回其命令行；是宿主后代、位于同一工作目录或同名都不足以确认。不结束、挂起或改变进程，不访问网络。最多返回 ${PROCESS_MAX_RESULTS} 个进程；结果被截断时，不能据此认定某进程不存在、空闲或未占用某个文件。pid 与 match 只能给一个。`,
    parameters: {
      type: 'object',
      properties: {
        pid: { type: 'integer', minimum: 0, description: 'Process id to match exactly. Use either pid or match, not both.', descriptionZh: '要精确匹配的进程号。pid 与 match 只能给一个。' },
        match: { type: 'string', minLength: 1, maxLength: 256, description: 'Case-insensitive substring of the process name or executable path. Use either pid or match.', descriptionZh: '进程名称或映像路径的不区分大小写子串。pid 与 match 只能给一个。' },
        includeCommandLine: { type: 'boolean', description: `Only with pid: read and return that one process's command line when the host's owner-scoped terminal list confirms it belongs to this task; clipped to ${PROCESS_MAX_COMMAND_LINE_CHARS} characters. Defaults to false.`, descriptionZh: `仅与 pid 一起使用：仅在宿主按 owner 围栏返回的终端列表确认该进程属于本任务时，读取并返回其命令行，最多 ${PROCESS_MAX_COMMAND_LINE_CHARS} 个字符，超出部分截断。默认 false。` },
      },
      required: [],
      additionalProperties: false,
    },
  },
]);

/** 本地状态只读视图的工具名，便于分派。 */
const LOCAL_STATE_TOOL_NAMES = new Set(LOCAL_STATE_TOOL_DEFINITIONS.map((definition) => definition.name));

/** 第一行非空错误文本，供结构化错误消息使用。 */
function firstLineOf(text) {
  if (typeof text !== 'string') return '';
  const line = text.split(/\r?\n/u).find((item) => item.trim().length > 0) ?? '';
  return line.trim().slice(0, 300);
}

/** 把文本截到上限；返回是否发生截断，不静默丢掉信息。 */
function clipText(text, maxChars) {
  if (typeof text !== 'string') return { text: null, truncated: false };
  return text.length > maxChars ? { text: text.slice(0, maxChars), truncated: true } : { text, truncated: false };
}

/** 参数白名单：未知参数在启动任何子进程前拒绝。 */
function rejectUnknownArguments(tool, args, allowed) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { status: 'error', code: 'INVALID_ARGUMENTS', tool, message: `${tool} 的参数必须是对象` };
  }
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      return { status: 'error', code: 'INVALID_ARGUMENTS', tool, argument: key, message: `未知参数 ${key}；只接受 ${allowed.join('、')}` };
    }
  }
  return undefined;
}

/** 把 NDJSON 或单个 JSON 数组展开成对象列表。 */
function jsonItemsOf(stdout) {
  const items = [];
  let unparsed = 0;
  for (const line of typeof stdout === 'string' ? stdout.split(/\r?\n/u) : []) {
    const text = line.trim();
    if (text.length === 0) continue;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      unparsed += 1;
      continue;
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) items.push(item);
    } else {
      items.push(parsed);
    }
  }
  return { items, unparsed };
}

/** Windows 第一阶段输出：pid、父进程、名称、映像路径与启动时间；不读取命令行。 */
export function parseWindowsProcessMetadata(stdout, truncated) {
  const { items, unparsed: baseUnparsed } = jsonItemsOf(stdout);
  let unparsed = baseUnparsed;
  const entries = [];
  for (const item of items) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      unparsed += 1;
      continue;
    }
    const pid = typeof item.pid === 'number' ? item.pid : Number(item.pid);
    if (!Number.isInteger(pid) || pid < 0) {
      unparsed += 1;
      continue;
    }
    const parentRaw = typeof item.parentPid === 'number' ? item.parentPid : Number(item.parentPid);
    entries.push({
      pid,
      parentPid: Number.isInteger(parentRaw) && parentRaw >= 0 ? parentRaw : null,
      name: typeof item.name === 'string' ? item.name : null,
      executablePath: typeof item.executablePath === 'string' && item.executablePath.length > 0 ? item.executablePath : null,
      startedAt: typeof item.startedAt === 'string' && item.startedAt.length > 0 ? item.startedAt : null,
    });
  }
  return { entries, unparsed };
}

/** POSIX 第一阶段输出：`ps -axo pid=,ppid=,lstart=,comm=`。 */
export function parsePosixProcessMetadata(stdout, truncated) {
  const lines = typeof stdout === 'string' ? stdout.split(/\r?\n/u) : [];
  if (truncated && lines.length > 0) lines.pop();
  let unparsed = 0;
  const entries = [];
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*(.*)$/u);
    if (match === null) {
      unparsed += 1;
      continue;
    }
    const comm = match[4].trim();
    entries.push({
      pid: Number(match[1]),
      parentPid: Number(match[2]),
      name: comm.length > 0 ? comm : null,
      executablePath: comm.includes('/') ? comm : null,
      startedAt: match[3].replace(/\s+/gu, ' ').trim(),
    });
  }
  return { entries, unparsed };
}

/** 第二阶段 Windows 输出：只接受同一 pid 的一条记录。`state` 由脚本核对后写定：
 * `gone`（进程已退出）、`changed`（创建时间与第一阶段不同或 WQL 过滤后没有同一实例行）、
 * `unverified`（无法打开句柄或读取/查询失败，带原因）、`returned`（核对一致，带命令行）。 */
export function parseWindowsCommandLine(stdout) {
  const { items } = jsonItemsOf(stdout);
  const item = items.find((value) => value !== null && typeof value === 'object' && !Array.isArray(value));
  if (item === undefined) return undefined;
  const pid = typeof item.pid === 'number' ? item.pid : Number(item.pid);
  if (!Number.isInteger(pid) || pid < 0) return undefined;
  if (item.state !== 'gone' && item.state !== 'changed' && item.state !== 'unverified' && item.state !== 'returned') return undefined;
  return {
    pid,
    state: item.state,
    startedAt: typeof item.startedAt === 'string' && item.startedAt.length > 0 ? item.startedAt : null,
    commandLine: item.state === 'returned' && typeof item.commandLine === 'string' ? item.commandLine : null,
    reason: typeof item.reason === 'string' && item.reason.length > 0 ? item.reason : null,
  };
}

/** 第二阶段 POSIX 输出：`ps -p <pid> -o lstart=,args=`。 */
export function parsePosixCommandLine(stdout) {
  const lines = typeof stdout === 'string' ? stdout.split(/\r?\n/u) : [];
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const match = line.match(/^\s*(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*(.*)$/u);
    if (match === null) return undefined;
    return {
      startedAt: match[1].replace(/\s+/gu, ' ').trim(),
      commandLine: match[2].trim().length > 0 ? match[2] : null,
    };
  }
  return undefined;
}

/** 读取前身份预检：`ps -p <pid> -o lstart=,comm=`，不请求 args。 */
export function parsePosixProcessIdentity(stdout) {
  const lines = typeof stdout === 'string' ? stdout.split(/\r?\n/u) : [];
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const match = line.match(/^\s*(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*(.*)$/u);
    if (match === null) return undefined;
    const name = match[2].trim();
    return {
      startedAt: match[1].replace(/\s+/gu, ' ').trim(),
      name: name.length > 0 ? name : null,
    };
  }
  return undefined;
}

/** 用 `/proc/<pid>/exe` 补充 Linux 的映像路径；读取失败不影响父链判据。 */
function procExecutablePath(pid) {
  try {
    return readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return undefined;
  }
}

/** 目标映像是否位于已记录工作目录内（按分隔符边界比较，Windows 大小写不敏感）。 */
export function executableInWorkspace(executablePath, cwd, platform = process.platform) {
  if (typeof executablePath !== 'string' || executablePath.length === 0) return false;
  if (typeof cwd !== 'string' || cwd.length === 0) return false;
  if (platform === 'win32') {
    const base = path.win32.resolve(cwd).replace(/[\\/]+$/u, '').toLowerCase();
    const target = path.win32.resolve(executablePath).toLowerCase();
    return target === base || target.startsWith(`${base}\\`);
  }
  const base = path.posix.resolve(cwd).replace(/\/+$/u, '');
  const target = path.posix.resolve(executablePath);
  return target === base || target.startsWith(`${base}/`);
}

/**
 * 父链判定：目标进程沿 parentPid 上溯是否到达宿主进程。
 * @returns {'host'|'unrelated'|'unverified'}
 */
export function hostChainRelation(entry, byPid, hostPid) {
  let pid = entry.parentPid;
  const seen = new Set();
  let depth = 0;
  while (pid !== null && pid !== undefined) {
    if (pid === hostPid) return 'host';
    if (pid === 0) return 'unrelated';
    if (depth >= PROCESS_RELATION_MAX_DEPTH || seen.has(pid)) return 'unverified';
    seen.add(pid);
    depth += 1;
    const parent = byPid.get(pid);
    if (parent === undefined) return 'unverified';
    pid = parent.parentPid;
  }
  return 'unverified';
}

/**
 * 判定目标与本次任务的关系。宿主自身不视为相关（其启动参数可能含凭据）；动作参数中出现 pid 不建立关系。
 * @returns {{relation: 'host-descendant'|'workspace-executable'|'unrelated'|'unverified', relationBasis: string[]}}
 */
export function processRelationOf(entry, byPid, { hostPid, cwd, platform = process.platform } = {}) {
  const relationBasis = [];
  if (entry.pid === hostPid) return { relation: 'unrelated', relationBasis };
  const chain = hostChainRelation(entry, byPid, hostPid);
  if (chain === 'host') relationBasis.push('host-descendant');
  if (executableInWorkspace(entry.executablePath, cwd, platform)) relationBasis.push('workspace-executable');
  if (relationBasis.length > 0) return { relation: relationBasis[0], relationBasis };
  return { relation: chain === 'unverified' ? 'unverified' : 'unrelated', relationBasis };
}

/**
 * 建立本地状态只读工具执行器。
 * @param {object} [input]
 * @param {{known: boolean, path?: string}} [input.cwd] - 本次审批记录的工作目录；用于映像路径判据，不作为读取边界。
 * @param {AbortSignal} [input.signal]
 * @param {() => number} [input.deadline]
 * @param {() => number} [input.now]
 * @param {string} [input.platform] - 测试注入；默认 `process.platform`。
 * @param {Function} [input.spawnImpl] - 测试注入；默认 `child_process.spawn`，始终以 shell=false 调用。
 * @param {Function} [input.killImpl] - 停止核对的测试注入；默认 `process.kill`。
 * @param {number} [input.timeoutMs] - 测试注入的单次时限；默认 `LOCAL_STATE_TIMEOUT_MS`。
 * @param {object} [input.stopBudgets] - 测试可缩短停止等待。
 * @param {number} [input.hostPid] - 测试注入的宿主进程号；默认 `process.pid`。
 * @param {{limitReached: () => boolean}} [input.residuals] - 未知残留计数（design §7.4）：计数达到上限时
 *   `process_list` 在启动任何子进程之前返回 `PROCESS_RESIDUAL_LIMIT`，只拒调查、不改审批结论。
 * @param {{list: Function}} [input.terminals] - 宿主 `ctx.terminals`；`list(owner)` 同步返回该 owner 当前登记的终端快照。
 *   每次读取启动参数前都重新调用，不使用审查开始时的列表。
 * @param {string} [input.agent] - 本任务请求者（终端列表的 owner）。
 */
export function createLocalStateTools(input = {}) {
  const signal = input.signal;
  const remaining = input.deadline ?? (() => Number.POSITIVE_INFINITY);
  const now = input.now ?? Date.now;
  const spawnImpl = input.spawnImpl ?? spawn;
  const killImpl = input.killImpl;
  const platform = input.platform ?? process.platform;
  const configuredTimeout = input.timeoutMs ?? LOCAL_STATE_TIMEOUT_MS;
  const stopBudgets = input.stopBudgets;
  const hostPid = input.hostPid ?? process.pid;
  const residualLimitReached = typeof input.residuals?.limitReached === 'function' ? input.residuals.limitReached : () => false;
  const terminals = input.terminals;
  const agent = input.agent;

  /**
   * 当前仍属于本任务的 owner 终端进程号（design §4.1）。第二阶段只读取宿主按 owner 围栏确认的
   * 终端进程；宿主后代、同目录映像或同名都不是充分条件。每次调用都重新取 `list(owner)`，
   * 以当时 `status.kind === 'running'` 的快照为准：审查开始后终端可能已退出，其进程号也可能已被
   * 别的进程复用，不能用审查开始时的列表。没有 terminals 服务或读取失败时返回空集，只缺启动参数一项。
   */
  const runningOwnedPids = () => {
    if (terminals === null || terminals === undefined || typeof terminals.list !== 'function') return new Set();
    try {
      const snapshots = terminals.list(agent);
      return new Set((Array.isArray(snapshots) ? snapshots : [])
        .filter((item) => Number.isInteger(item?.pid) && item.pid > 0 && item?.status?.kind === 'running')
        .map((item) => item.pid));
    } catch {
      return new Set();
    }
  };
  const cwdKnown = input.cwd?.known === true && typeof input.cwd?.path === 'string' && input.cwd.path.length > 0;
  const cwd = cwdKnown ? input.cwd.path : undefined;
  const state = { calls: 0, processQueries: 0, cancelled: 0, timeouts: 0, failures: 0, active: 0, platform, residualWaits: [], residualLimitRejected: 0 };

  const stopNow = () => {
    if (signal?.aborted === true) {
      state.cancelled += 1;
      return { status: 'cancelled', code: 'CANCELLED', message: '调查已取消' };
    }
    if (remaining() <= 0) {
      state.timeouts += 1;
      return { status: 'timeout', code: 'TIMEOUT', message: '调查总时限已到' };
    }
    return undefined;
  };

  const timeoutOf = () => {
    const budget = remaining();
    return Math.max(1, Math.min(configuredTimeout, Number.isFinite(budget) ? budget : configuredTimeout));
  };

  /** 运行一次固定命令；记录活动子进程并登记未确认退出的残留。 */
  const run = async (command, args, { env, maxOutputBytes = PROCESS_MAX_OUTPUT_BYTES } = {}) => {
    const result = await runFixedCommand({
      command,
      args,
      env,
      signal,
      timeoutMs: timeoutOf(),
      maxOutputBytes,
      spawnImpl,
      platform,
      ...(killImpl === undefined ? {} : { killImpl }),
      ...(stopBudgets === undefined ? {} : { stopBudgets }),
      onSpawn: () => {
        state.active += 1;
      },
      onClose: () => {
        state.active = Math.max(0, state.active - 1);
      },
      ...(input.onInvestigationStart === undefined ? {} : { onInvestigationStart: input.onInvestigationStart }),
      onResidual: (stop, wait) => {
        const item = { tool: 'process_list', ...stop, wait };
        state.residualWaits.push(item);
        input.onInvestigationResidual?.(item);
      },
    });
    return result;
  };

  /** POSIX ps：先 `/bin/ps`，缺失再试 `/usr/bin/ps`。 */
  const runPs = async (args) => {
    const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
    let last;
    for (const command of POSIX_PS_CANDIDATES) {
      const result = await run(command, args, { env });
      if (result.spawnError?.code !== 'ENOENT') return result;
      last = result;
    }
    return last ?? { spawnError: Object.assign(new Error('ps unavailable'), { code: 'ENOENT' }) };
  };

  /** 子进程错误：命令不存在、启动被拒与其他失败分开。 */
  const processSpawnError = (error) => {
    const code = typeof error?.code === 'string' ? error.code : '';
    if (code === 'ENOENT') {
      return { status: 'error', code: 'PROCESS_QUERY_UNAVAILABLE', reason: 'command-not-found', message: '系统进程查询命令不可用' };
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return { status: 'error', code: 'PROCESS_PERMISSION_DENIED', reason: 'spawn-denied', message: '启动只读进程查询被拒绝' };
    }
    return { status: 'error', code: 'PROCESS_QUERY_UNAVAILABLE', reason: 'spawn-failed', message: String(error?.message ?? error) };
  };

  /** 第一阶段失败、取消或到点：按同一结构交回。 */
  const metadataFailureOf = (result, query) => {
    const stoppedFields = {
      platform,
      scope: query,
      ...(result.stop === undefined ? {} : { stop: result.stop }),
      ...(result.residual === true ? { residual: true } : {}),
    };
    if (result.cancelled === true) {
      state.cancelled += 1;
      return { status: 'cancelled', code: 'CANCELLED', message: '调查已取消', ...stoppedFields };
    }
    if (result.timedOut === true) {
      state.timeouts += 1;
      return { status: 'timeout', code: 'TIMEOUT', message: '调查总时限已到', ...stoppedFields };
    }
    if (result.spawnError !== undefined) {
      state.failures += 1;
      return { ...processSpawnError(result.spawnError), ...stoppedFields };
    }
    if (result.code !== 0 && result.code !== null && result.code !== undefined) {
      const stderrText = typeof result.stderr === 'string' ? result.stderr : '';
      state.failures += 1;
      if (PERMISSION_RE.test(stderrText)) {
        return { status: 'error', code: 'PROCESS_PERMISSION_DENIED', reason: 'query-denied', message: firstLineOf(stderrText) || '读取本机进程信息被拒绝', exitCode: result.code, ...stoppedFields };
      }
      return { status: 'error', code: 'PROCESS_QUERY_FAILED', reason: 'exit', message: firstLineOf(stderrText) || `进程查询以退出码 ${result.code} 结束`, exitCode: result.code, ...stoppedFields };
    }
    return undefined;
  };

  /** 第一阶段：只取元数据，不读取任何命令行正文。 */
  const queryMetadata = async () => {
    if (platform === 'win32') {
      return await run(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_METADATA_SCRIPT]);
    }
    return await runPs([...POSIX_PROCESS_METADATA_ARGS]);
  };

  /**
   * 第二阶段：只在匹配的单个 pid 已确认与任务有关后读取命令行。
   * Windows 的脚本先按句柄核对第一阶段的启动时间，一致后才发同时含 pid 与 CreationDate 的 WMI 查询，
   * 只有核对一致的行才带参数正文；插件侧再核对一次输出里的启动时间与 pid，不一致仍按身份变化处理。
   * POSIX 只发一次 `ps -p <pid> -o lstart=,args=`：参数与启动时间在同一行返回，lstart 与第一阶段不同
   * 就丢弃该行参数（单次读取不足以在系统取出参数前阻止换替进程参数进入本进程内存，但不会采用或返回）。
   * @returns {Promise<{commandLine: object, code?: string, restricted?: boolean}>}
   */
  const queryCommandLine = async (entry, metadata) => {
    if (platform === 'win32') {
      const result = await run(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', windowsCommandLineScript(entry.pid, entry.startedAt)]);
      if (result.cancelled === true || result.timedOut === true) {
        return { interruption: result };
      }
      if (result.spawnError !== undefined || (result.code !== 0 && result.code !== null && result.code !== undefined) || result.truncated === true) {
        const stderrText = typeof result.stderr === 'string' ? result.stderr : '';
        const spawnCode = typeof result.spawnError?.code === 'string' ? result.spawnError.code : '';
        const reason = spawnCode === 'EACCES' || spawnCode === 'EPERM' || PERMISSION_RE.test(stderrText)
          ? 'permission-denied'
          : 'spawn-failed';
        return { commandLine: { status: 'unavailable', reason }, code: 'PROCESS_COMMAND_LINE_UNAVAILABLE' };
      }
      const parsed = parseWindowsCommandLine(result.stdout);
      if (parsed === undefined || parsed.pid !== entry.pid) {
        return { commandLine: { status: 'unavailable', reason: 'unparsable' }, code: 'PROCESS_COMMAND_LINE_UNAVAILABLE' };
      }
      if (parsed.state === 'gone') {
        return { commandLine: { status: 'refused', reason: 'process-exited' }, code: 'PROCESS_COMMAND_LINE_OUT_OF_SCOPE', restricted: true };
      }
      if (parsed.state === 'unverified') {
        return {
          commandLine: { status: 'unavailable', reason: parsed.reason === 'open-failed' ? 'permission-denied' : 'query-failed' },
          code: 'PROCESS_COMMAND_LINE_UNAVAILABLE',
        };
      }
      if (parsed.state === 'changed' || parsed.startedAt === null || parsed.startedAt !== entry.startedAt) {
        return { commandLine: { status: 'changed' }, code: 'PROCESS_CHANGED', restricted: true };
      }
      if (parsed.commandLine === null) {
        return { commandLine: { status: 'unavailable', reason: 'unparsable' }, code: 'PROCESS_COMMAND_LINE_UNAVAILABLE' };
      }
      return { commandLine: commandLinePayload(parsed.commandLine, metadata.relation, metadata.relationBasis) };
    }
    const identify = async (result) => {
      const outputText = typeof result.stdout === 'string' ? result.stdout.trim() : '';
      if (result.truncated === true) {
        return { commandLine: { status: 'unavailable', reason: 'unparsable' }, code: 'PROCESS_COMMAND_LINE_UNAVAILABLE' };
      }
      if (result.spawnError !== undefined) {
        const stderrText = typeof result.stderr === 'string' ? result.stderr : '';
        const spawnCode = typeof result.spawnError?.code === 'string' ? result.spawnError.code : '';
        const reason = spawnCode === 'EACCES' || spawnCode === 'EPERM' || PERMISSION_RE.test(stderrText)
          ? 'permission-denied'
          : 'spawn-failed';
        return { commandLine: { status: 'unavailable', reason }, code: 'PROCESS_COMMAND_LINE_UNAVAILABLE' };
      }
      const failedCode = result.code !== 0 && result.code !== null && result.code !== undefined;
      // `ps -p` 对已不存在的进程不输出并以 1 结束；空输出只在确实退出时按退出处理，
      // 其他非零退出或空输出后无法解析都算查询失败，不能混成“已退出”。
      if (outputText.length === 0) {
        const stderrText = typeof result.stderr === 'string' ? result.stderr : '';
        if (PERMISSION_RE.test(stderrText)) {
          return { commandLine: { status: 'unavailable', reason: 'permission-denied' }, code: 'PROCESS_COMMAND_LINE_UNAVAILABLE' };
        }
        // 只有“空输出且无 stderr 的退出 1/0”才是 ps 对已退出进程的正常答复；其他非零
        // 退出或带非权限 stderr 的空输出都是查询失败，不能据此读参数或报已退出。
        if (failedCode && (result.code !== 1 || stderrText.trim().length > 0)) {
          return { commandLine: { status: 'unavailable', reason: 'query-failed' }, code: 'PROCESS_COMMAND_LINE_UNAVAILABLE' };
        }
        return { commandLine: { status: 'refused', reason: 'process-exited' }, code: 'PROCESS_COMMAND_LINE_OUT_OF_SCOPE', restricted: true };
      }
      if (failedCode) {
        const stderrText = typeof result.stderr === 'string' ? result.stderr : '';
        const reason = PERMISSION_RE.test(stderrText) ? 'permission-denied' : 'query-failed';
        return { commandLine: { status: 'unavailable', reason }, code: 'PROCESS_COMMAND_LINE_UNAVAILABLE' };
      }
      return { outputText };
    };
    // 读取参数前先做一次不带 args 的身份预检；lstart 与 comm 任一不符都不再读参数。
    const identity = await runPs(['-p', String(entry.pid), ...POSIX_PROCESS_IDENTITY_ARGS]);
    if (identity.cancelled === true || identity.timedOut === true) return { interruption: identity };
    const identified = await identify(identity);
    if (identified.commandLine !== undefined) return identified;
    const identityParsed = parsePosixProcessIdentity(identity.stdout);
    if (identityParsed === undefined) {
      return { commandLine: { status: 'unavailable', reason: 'unparsable' }, code: 'PROCESS_COMMAND_LINE_UNAVAILABLE' };
    }
    if (identityParsed.startedAt !== entry.startedAt
      || (entry.name !== null && identityParsed.name !== null && identityParsed.name !== entry.name)) {
      return { commandLine: { status: 'changed' }, code: 'PROCESS_CHANGED', restricted: true };
    }
    const result = await runPs(['-p', String(entry.pid), ...POSIX_PROCESS_COMMAND_LINE_ARGS]);
    if (result.cancelled === true || result.timedOut === true) return { interruption: result };
    const queried = await identify(result);
    if (queried.commandLine !== undefined) return queried;
    const parsed = parsePosixCommandLine(result.stdout);
    if (parsed === undefined) {
      return { commandLine: { status: 'unavailable', reason: 'unparsable' }, code: 'PROCESS_COMMAND_LINE_UNAVAILABLE' };
    }
    // 参数读取完成后再次比对 lstart（并与预检值一致）：读取期间被换替的整行参数不采用、不返回。
    if (parsed.startedAt !== identityParsed.startedAt || parsed.startedAt !== entry.startedAt) {
      return { commandLine: { status: 'changed' }, code: 'PROCESS_CHANGED', restricted: true };
    }
    if (parsed.commandLine === null) {
      return { commandLine: { status: 'unavailable', reason: 'unparsable' }, code: 'PROCESS_COMMAND_LINE_UNAVAILABLE' };
    }
    return { commandLine: commandLinePayload(parsed.commandLine, metadata.relation, metadata.relationBasis) };
  };

  /** 相关且读到的命令行：最多 2000 字符，超出标 truncated。 */
  const commandLinePayload = (text, relation, relationBasis) => {
    const clipped = clipText(text, PROCESS_MAX_COMMAND_LINE_CHARS);
    return {
      status: 'returned',
      relation,
      relationBasis,
      text: clipped.text,
      chars: clipped.text.length,
      ...(clipped.truncated ? { truncated: true } : {}),
    };
  };

  async function processList(args = {}) {
    state.processQueries += 1;
    const invalid = rejectUnknownArguments('process_list', args, ['pid', 'match', 'includeCommandLine']);
    if (invalid !== undefined) {
      state.failures += 1;
      return invalid;
    }
    const hasPid = args.pid !== undefined;
    const hasMatch = args.match !== undefined;
    if (hasPid === hasMatch) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_ARGUMENTS', message: '必须且只能给出 pid 或 match 之一', argument: hasPid ? 'match' : 'pid' };
    }
    if (hasPid && (typeof args.pid !== 'number' || !Number.isInteger(args.pid) || args.pid < 0 || args.pid > 0xffffffff)) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_ARGUMENTS', message: 'pid 必须是非负整数', argument: 'pid' };
    }
    if (hasMatch && (typeof args.match !== 'string' || args.match.trim().length === 0 || args.match.length > 256)) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_ARGUMENTS', message: 'match 必须是 1–256 个字符的非空字符串', argument: 'match' };
    }
    if (args.includeCommandLine !== undefined && typeof args.includeCommandLine !== 'boolean') {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_ARGUMENTS', message: 'includeCommandLine 必须是布尔值', argument: 'includeCommandLine' };
    }
    const includeCommandLine = args.includeCommandLine === true;
    // 正文只按单个 pid 返回，避免用 match 一次取出多个进程的参数。
    if (includeCommandLine && !hasPid) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_ARGUMENTS', message: 'includeCommandLine 只能与 pid 一起使用：命令行正文只按单个进程返回', argument: 'includeCommandLine' };
    }
    const query = hasPid ? { pid: args.pid } : { match: args.match };
    const stopBefore = stopNow();
    if (stopBefore !== undefined) return stopBefore;
    // 未知残留计数达到上限（design §7.4）：只拒这一类调查、不改审批结论；文件类工具与审批照常。
    // 在启动任何子进程之前拒绝，不再增加未知后台工作。
    if (residualLimitReached()) {
      state.failures += 1;
      state.residualLimitRejected += 1;
      // 没有实际查询，不带 scope：记录里不出现从未执行过的 pid／match 范围。
      return { status: 'error', code: 'PROCESS_RESIDUAL_LIMIT', reason: 'residual-limit', platform, message: '仍有未确认退出的后台调查', residualLimit: true };
    }
    const result = await queryMetadata();
    const failure = metadataFailureOf(result, query);
    if (failure !== undefined) return failure;
    const parsed = platform === 'win32'
      ? parseWindowsProcessMetadata(result.stdout, result.truncated)
      : parsePosixProcessMetadata(result.stdout, result.truncated);
    const matched = parsed.entries.filter((entry) => processMatches(entry, query));
    const total = matched.length;
    const returned = matched.slice(0, PROCESS_MAX_RESULTS).map((entry) => projectProcessEntry(entry));
    const entriesTruncated = total > returned.length;
    const truncated = result.truncated === true || entriesTruncated;
    const payload = {
      status: returned.length === 0 ? 'empty' : 'ok',
      platform,
      scope: query,
      scanned: parsed.entries.length,
      total,
      returned: returned.length,
      entries: returned,
      truncated,
      bytes: Buffer.byteLength(result.stdout ?? '', 'utf8'),
      observedAt: now(),
      ...(result.truncated === true ? { outputTruncated: true } : {}),
      ...(entriesTruncated ? { entriesTruncated: true } : {}),
      ...(parsed.unparsed > 0 ? { unparsedLines: parsed.unparsed } : {}),
      ...(result.stop === undefined ? {} : { stop: result.stop }),
      ...(result.residual === true ? { residual: true } : {}),
    };
    if (returned.length === 0) {
      payload.note = truncated
        ? '结果或输出被截断，未列出的进程没有检查；无匹配不证明该进程不存在或空闲'
        : '没有可见的匹配进程；无匹配不证明该进程不存在或空闲';
      return payload;
    }
    if (truncated) payload.note = '结果被截断；未列出的进程没有检查，不能据此认定它们不存在或空闲';
    if (includeCommandLine !== true || hasPid !== true || matched.length !== 1) return payload;

    // 归属判定：以读取当下的宿主 owner 列表为准，只放行仍在运行的 owner 终端 pid；
    // 列表在审查开始后可能变化（终端退出、进程号被复用），不使用工具集构造时的采样。
    const entry = matched[0];
    const withEntry = (extra) => ({ ...payload, entries: returned.map((item) => (item.pid === entry.pid ? projectProcessEntry(entry) : item)), ...extra });
    const refuse = (code, commandLine) => withEntry({ commandLine, code, restricted: true });
    if (!runningOwnedPids().has(entry.pid)) {
      return refuse('PROCESS_COMMAND_LINE_OUT_OF_SCOPE', { status: 'refused', reason: 'ownership-unverified' });
    }
    const relation = { relation: 'task-terminal', relationBasis: ['host-terminal-owner'] };

    // 实例身份以第一阶段的启动时间为核对值：没有启动时间就无法核对，不读参数。
    // Windows 在第二阶段脚本内先按句柄核对再按 pid+CreationDate 过滤索取；POSIX 只读一次
    // `ps -p <pid> -o lstart=,args=`，用同一行的 lstart 与第一阶段比对，不一致就不采用该行参数。
    if (typeof entry.startedAt !== 'string' || entry.startedAt.length === 0) {
      return refuse('PROCESS_CHANGED', { status: 'changed' });
    }

    const second = await queryCommandLine(entry, relation);
    if (second.interruption !== undefined) {
      const interrupted = second.interruption;
      const stoppedFields = {
        ...withEntry({}),
        ...(interrupted.stop === undefined ? {} : { stop: interrupted.stop }),
        ...(interrupted.residual === true ? { residual: true } : {}),
      };
      if (interrupted.cancelled === true) {
        state.cancelled += 1;
        return { ...stoppedFields, status: 'cancelled', code: 'CANCELLED', message: '调查已取消' };
      }
      state.timeouts += 1;
      return { ...stoppedFields, status: 'timeout', code: 'TIMEOUT', message: '调查总时限已到' };
    }
    return withEntry({
      ...(second.commandLine === undefined ? {} : { commandLine: second.commandLine }),
      ...(second.code === undefined ? {} : { code: second.code }),
      ...(second.restricted === true ? { restricted: true } : {}),
    });
  }

  /** 执行一次工具调用；永不抛错。 */
  async function execute(name, args = {}) {
    state.calls += 1;
    try {
      if (name === 'process_list') return await processList(args);
      state.failures += 1;
      return { status: 'error', code: 'UNSUPPORTED_OPERATION', message: '调查工具不支持该操作', tool: String(name) };
    } catch (error) {
      state.failures += 1;
      return { status: 'error', code: 'INTERNAL', message: String(error?.message ?? error) };
    }
  }

  return { tools: LOCAL_STATE_TOOL_DEFINITIONS, execute, state };
}

/** 进程匹配：pid 精确，或名称／映像路径的不区分大小写子串。 */
function processMatches(entry, query) {
  if (query.pid !== undefined) return entry.pid === query.pid;
  const needle = query.match.toLowerCase();
  const name = typeof entry.name === 'string' ? entry.name.toLowerCase() : '';
  const executablePath = typeof entry.executablePath === 'string' ? entry.executablePath.toLowerCase() : '';
  return name.includes(needle) || executablePath.includes(needle);
}

/** 默认结果只交回元数据；命令行正文与父进程号不进入模型可见条目。 */
function projectProcessEntry(entry) {
  return {
    pid: entry.pid,
    name: entry.name,
    executablePath: entry.executablePath,
    startedAt: entry.startedAt,
  };
}

/** 本工具集新增稳定码的两语说明（与 `review-texts.js` 的 TOOL_TEXTS 同一格式）。 */
const EXTRA_TOOL_TEXTS = Object.freeze({
  ARGUMENTS_UNAVAILABLE: { zh: '本次审查没有可读的动作参数全文。', en: 'There is no readable full argument text for this review.' },
  INVALID_OFFSET: { zh: '偏移超出本次参数的范围；请按返回的总长度取 0 到总长度减 1 之间的整数。', en: 'The offset is outside this action\'s argument text; use an integer from 0 to the total length minus 1.' },
  CONTINUE_POSITION_LOST: { zh: '续查位置在当前目录树中已不存在；请不带续查位置重新查询。', en: 'The continue position no longer exists in the directory tree; run the query again without it.' },
  INVALID_EVENT_SEQ: { zh: '事件序号无效，必须是材料中显示的某条事件的 seq（非负整数）。', en: 'The event seq is invalid; use the seq of one event shown in the material (a non-negative integer).' },
  INVALID_TEXT_OFFSET: { zh: '偏移超出该事件正文的范围；请按返回的总长度取 0 到总长度减 1 之间的整数。', en: 'The offset is outside that event\'s text; use an integer from 0 to the total length minus 1.' },
  INVALID_MAX_CHARS: { zh: `分段长度无效；maxChars 必须是 1 到 ${HISTORY_TEXT_MAX_CHARS} 之间的整数。`, en: `The segment length is invalid; maxChars must be an integer from 1 to ${HISTORY_TEXT_MAX_CHARS}.` },
  EVENT_NOT_FOUND: { zh: '该事件序号在本次可读历史中不存在或已不可读（可能被压缩或替换）；这不证明没有相关材料。', en: 'That event seq is not present in the readable history (it may have been compacted or replaced); this proves nothing about whether relevant material exists.' },
  INVALID_ARGUMENTS: { zh: '工具参数无效：存在未知参数、缺少必需参数或参数组合不被接受；没有启动任何命令。', en: 'The tool arguments are invalid: unknown argument, missing required argument, or an unsupported combination. No command was started.' },
  SOURCE_RESTRICTED: { zh: '该路径属于受限来源（会话存储、附件／溢出根、命令输出私有目录、进程虚拟文件系统或插件私有数据），不在只读调查范围；没有访问它。', en: 'This path belongs to a restricted source (session storage, attachment/spill roots, private command-output directories, process virtual filesystems or plugin-private data) and is outside the read-only investigation scope; it was not accessed.' },
  SOURCE_UNVERIFIED: { zh: '无法确认该路径是否落在受限来源；未把它当作普通本机路径访问。', en: 'Could not establish whether this path lies in a restricted source; it was not treated as an ordinary local path.' },
  FS_OBJECT_CHANGED: { zh: '读取前后对象版本、大小或类型不一致，或无法核对已绑定对象的版本；不采用这一段内容。', en: 'The object version, size or type did not match before and after the read, or a bound object version could not be verified; this segment is not used.' },
  FS_WINDOW_TOO_SMALL: { zh: '字节窗口太小，未包含起始处的完整 UTF-8 字符；请增大 maxBytes（仍不超过上限）。', en: 'The byte window is too small to contain a complete UTF-8 character at its start; increase maxBytes (within the limit).' },
  FS_OFFSET_IN_CHARACTER: { zh: 'offset 落在多字节 UTF-8 字符内部；请从完整字符边界开始，例如使用返回的 nextOffset。', en: 'The offset falls inside a multi-byte UTF-8 character; start at a character boundary such as the returned nextOffset.' },
  CURSOR_INVALID: { zh: 'cursor 无效或不属于当前工具；请原样复制上次返回的 nextCursor。', en: 'The cursor is invalid or does not belong to this tool; copy nextCursor exactly from the previous result.' },
  CURSOR_MISMATCH: { zh: 'cursor 绑定的路径或查询条件与本次调用不一致；不能用于其他查询。', en: 'The cursor is bound to a different path or query; it cannot be used for another query.' },
  CURSOR_EXPIRED: { zh: '对象版本已变化或目录项已改变，cursor 已失效；请从头重新查询。', en: 'The object version or directory changed, so the cursor is no longer valid; run the query again from the start.' },
  PART_NOT_FOUND: { zh: '该 part 不在本次申请的材料登记中（可能未签发、已清理或审批已结束）；不读取其他材料。', en: 'This part is not registered for the current approval (it may never have been issued, may have been cleaned, or the approval has ended); no other material was read.' },
  PART_MISMATCH: { zh: '该 part 绑定的来源、原事件或本次申请与调用不一致；不能跨来源、换事件或跨申请使用。', en: 'The part is bound to a different source, original event or approval; it cannot be used across sources, events or approvals.' },
  PART_EXPIRED: { zh: '该 part 已撤销、清理或过期；不再读取对应材料。', en: 'The part has been revoked, cleaned up or expired; its material is no longer read.' },
  PART_FORBIDDEN: { zh: '当前已无权读取该 part 的材料。', en: 'Reading this part’s material is no longer permitted.' },
  PART_CHANGED: { zh: '该 part 指向的材料或原事件版本已变化，旧绑定不再有效；不把新内容接到旧 part 上。', en: 'The material or original event version changed; the old binding is no longer valid and new content is not attached to the old part.' },
  PART_VERSION_UNVERIFIED: { zh: '该 part 未绑定可核对的原事件版本，无法确认材料仍对应原事件。', en: 'The part has no verifiable original event version, so it cannot be confirmed to still match the original event.' },
  PART_UNAVAILABLE: { zh: '无法从已核实的来源取得该 part 的材料；不读取其他对象或执行原工具。', en: 'The part’s material could not be obtained from a verified source; no other object was read and no original tool was run.' },
  PROCESS_QUERY_UNAVAILABLE: { zh: '系统进程查询不可用或无法启动，未取得本机进程信息。', en: 'The system process query is unavailable or could not be started, so no local process information was obtained.' },
  PROCESS_PERMISSION_DENIED: { zh: '读取本机进程信息时权限不足；没有取得相应信息。', en: 'Reading local process information was denied; the information was not obtained.' },
  PROCESS_QUERY_FAILED: { zh: '进程查询失败；已返回实际错误，没有改用其他查询。', en: 'The process query failed; the actual error is reported and no other query was substituted.' },
  PROCESS_COMMAND_LINE_OUT_OF_SCOPE: {
    zh: '无法确认该进程属于本任务，未读取启动参数。',
    en: 'The process could not be linked to this task, so its startup arguments were not read.',
  },
  PROCESS_CHANGED: {
    zh: '进程身份已变化，未采用启动参数。',
    en: 'The process identity changed, so its startup arguments were not used.',
  },
  PROCESS_COMMAND_LINE_UNAVAILABLE: {
    zh: '目前无法调查此项。',
    en: 'This item cannot currently be investigated.',
  },
  PROCESS_COMMAND_LINE_NOT_REQUESTED: {
    zh: '本次判断不需要该进程的启动参数，未读取。',
    en: 'This review does not need the process’s startup arguments, so they were not read.',
  },
  // 未知残留上限（design §7.4）：模型可见句只用设计给出的建议句，定稿前不自行改写或补尾句；
  // 英文是同一句的译文，同样按待定稿原文处理。
  PROCESS_RESIDUAL_LIMIT: {
    zh: '仍有未确认退出的后台调查。',
    en: 'A background investigation has not confirmed its exit.',
  },
});

/** 检索与材料读取新增稳定码（需要两语说明）。 */
const RETRIEVAL_TEXT_CODES = Object.freeze([
  'SOURCE_RESTRICTED', 'SOURCE_UNVERIFIED', 'FS_OBJECT_CHANGED', 'FS_WINDOW_TOO_SMALL', 'FS_OFFSET_IN_CHARACTER',
  'CURSOR_INVALID', 'CURSOR_MISMATCH', 'CURSOR_EXPIRED',
  'PART_NOT_FOUND', 'PART_MISMATCH', 'PART_EXPIRED', 'PART_FORBIDDEN', 'PART_CHANGED', 'PART_VERSION_UNVERIFIED', 'PART_UNAVAILABLE',
]);

/** 需要 EXTRA_TOOL_TEXTS 两语说明的稳定码全集。 */
const EXTRA_TEXT_CODES = Object.freeze([...ACTION_TOOL_CODES, ...HISTORY_TEXT_TOOL_CODES, ...LOCAL_STATE_TOOL_CODES, ...RETRIEVAL_TEXT_CODES]);

/**
 * 两语说明只适用于本地状态工具的稳定码。
 *
 * 同一个码可能被不同工具集共用（例如参数无效），而说明是按本地状态工具的执行语义写的
 * （“没有启动任何命令”）。其他工具集产生同码时改用通用说明，避免把本工具没有的动作写进返回。
 */
const PROCESS_ONLY_TEXT_CODES = Object.freeze(new Set(['INVALID_ARGUMENTS']));

/**
 * 到界停下的结果的两语续查说明（需求 §3.2、§6.4.5）：先说只查了哪一类范围，再给可继续的位置。
 * 位置直接写出参数名与值，模型可原样回填；没有续查位置时不补造。
 */
export function continuationMessage(language, payload) {
  const lang = language === 'zh' ? 'zh' : 'en';
  if (payload === null || typeof payload !== 'object') return undefined;
  if (payload.status !== 'ok' && payload.status !== 'empty') return undefined;
  let position;
  if (typeof payload.nextAfterPath === 'string') {
    position = `afterPath=${payload.nextAfterPath}${typeof payload.nextAfterLine === 'number' ? ` afterLine=${payload.nextAfterLine}` : ''}`;
  } else if (typeof payload.nextBeforeSeq === 'number' && Number.isFinite(payload.nextBeforeSeq)) {
    // 历史搜索的续查位置：搜索方向恒向更早，同一查询用 beforeSeq 从该事件之前继续。
    position = `beforeSeq=${payload.nextBeforeSeq}`;
  } else if (typeof payload.nextOffset === 'number' && Number.isFinite(payload.nextOffset)) {
    position = `nextOffset=${payload.nextOffset}`;
  } else if (typeof payload.nextCursor === 'string' && payload.nextCursor.length > 0) {
    // 许可使用查询的分页位置：沿用原查询，把 nextCursor 原样传给 cursor。
    position = `cursor=${payload.nextCursor}`;
  } else {
    return undefined;
  }
  const tool = payload.tool;
  if (tool === PERMISSION_USAGE_TOOL_NAME && typeof payload.nextCursor === 'string') {
    return lang === 'zh' ? `只显示了部分内容。请从 ${position} 续读。` : `Only part of the content is shown. Continue reading at ${position}.`;
  }
  const partial = payload.status === 'empty';
  let scope;
  if (tool === 'list_dir') scope = lang === 'zh' ? '只列出了部分目录项。' : 'Only part of the directory was listed.';
  else if (tool === 'search_files' || tool === 'find_files' || tool === 'history_search') {
    scope = partial
      ? (lang === 'zh' ? '只查了部分范围，已查部分没有匹配项。' : 'No matches in the part searched. Some material was not checked.')
      : (lang === 'zh' ? '只查了部分范围，已返回其中的匹配项。' : 'Matches are shown for the part searched. Some material was not checked.');
  } else scope = lang === 'zh' ? '只显示了部分内容。' : 'Only part of the text is shown.';
  return lang === 'zh' ? `${scope}可从 ${position} 继续。` : `${scope} Reading can continue from ${position}.`;
}

/**
 * 建立本次审查的工具注册表。
 * @param {object} input
 * @param {any} input.fs - 宿主 `ctx.fs`（可缺失）。
 * @param {object} input.reader - W2 会话读取器；缺失时历史工具返回不可用。
 * @param {object} input.materials - W2 材料对象（取 chain、cutSeq 与 cutMissing）。
 * @param {object} input.binding - W1 动作绑定（取 sessionId、cwd 与参数全文）；缺失时 `action_arguments` 返回 ARGUMENTS_UNAVAILABLE。
 * @param {AbortSignal} input.signal - 本次审查的复合信号。
 * @param {() => number} [input.deadline] - 剩余总时限（毫秒）。
 * @param {() => number} [input.now]
 * @param {'zh' | 'en'} [input.language]
 * @param {Function} [input.localSpawn] - 本地状态视图的子进程启动器；默认 `child_process.spawn`，测试可注入。
 * @param {string} [input.localPlatform] - 本地状态视图的平台；默认 `process.platform`，测试可注入。
 * @param {number} [input.localTimeoutMs] - 本地状态视图的单次时限；默认 `LOCAL_STATE_TIMEOUT_MS`。
 * @param {object} [input.stopBudgets] - 停止等待的测试注入。
 * @param {Function} [input.killImpl] - 停止核对的测试注入。
 * @param {{lookup: Function}} [input.driveTypes] - 本次审查共用的盘符表（审查入口建立，补读与工具共用）；缺失时在此建立。
 * @param {{check: Function, state?: object}} [input.pathBoundary] - 本次审查共用的路径边界（已带共享盘读取设置）；缺失时按 `input.shareReads` 与盘符表建立。
 * @param {boolean} [input.shareReads] - 本次申请读到的 `reviewer.allowShareReads`；只有严格 `true` 才按开启处理。关闭态专用码的说明句按它追加。
 * @param {object[]} [input.driveResidualWaits] - 审查入口建立盘符表时的残留等待登记表；这里建立盘符表时就地登记，并随 `state().local.residualWaits` 交给运行时。
 * @param {{limitReached: () => boolean}} [input.residuals] - 未知残留计数（design §7.4）：计数达到上限时 `process_list` 在启动任何子进程之前返回 `PROCESS_RESIDUAL_LIMIT`。
 * @param {Function} [input.dirEntries] - 目录项提供者（测试注入），见 `createFsTools`。
 * @param {object} [input.parts] - 本次审批签发的材料 part 登记（材料目录或其 Map），供 `history_page(..., part)` 读取。
 * @param {Function} [input.describeMaterials] - 材料描述提供者 `(sessionId, event, {scope, bound}) => descriptors[]`；
 *   只在历史命中/翻页/单条结果上附加定位线索，不读取正文。
 * @param {object[]} [input.boundObjects] - 已绑定单个对象的版本约束；原样交给文件工具。
 * @param {object[]} [input.restrictedEntries] - 受限制来源路径条目；原样交给路径边界与文件工具。
 * @param {object} [input.restrictedSources] - 已建立的受限来源表；原样交给路径边界与文件工具。
 * @param {{list: Function}} [input.terminals] - 宿主 `ctx.terminals`；第二阶段归属以读取当下 `list(owner)` 返回的
 *   运行中终端为准，不在构造工具集时采样。
 * @param {string} [input.agent] - 本任务请求者，即终端列表的 owner。
 * @returns {{definitions: readonly object[], execute: Function, state: Function}}
 */
export function createReviewTools(input) {
  const language = input.language === 'zh' ? 'zh' : 'en';
  const remaining = input.deadline ?? (() => Number.POSITIVE_INFINITY);
  const now = input.now ?? Date.now;
  const signal = input.signal;
  const cwdKnown = input.binding?.cwdKnown === true && typeof input.binding?.cwd === 'string' && input.binding.cwd.length > 0;
  const cwd = { known: cwdKnown, path: cwdKnown ? input.binding.cwd : undefined };
  // 映像路径判据用会话目录：执行目录由 workdir 决定，与“映像是否在已记录工作目录内”无关。
  const sessionCwdKnown = input.binding?.sessionCwdKnown === true && typeof input.binding?.sessionCwd === 'string' && input.binding.sessionCwd.length > 0;
  const sessionCwd = { known: sessionCwdKnown, path: sessionCwdKnown ? input.binding.sessionCwd : undefined };
  const localPlatform = input.localPlatform ?? process.platform;
  const localSpawn = input.localSpawn;
  // 盘符查询未确认退出时的残留等待：审查入口建立盘符表时传入，这里建立时就地登记；都并入本地状态工具的残留清单交给运行时。
  const driveResidualWaits = input.driveResidualWaits ?? [];
  const driveTypes = input.driveTypes ?? createDriveTypes({
    platform: localPlatform,
    // 未传入时建立盘符表也随本次审查取消、只用剩余时间；审查入口通常已传入共用盘符表。
    signal,
    remaining,
    ...(localSpawn === undefined ? {} : { spawnImpl: localSpawn }),
    ...(input.localTimeoutMs === undefined ? {} : { timeoutMs: input.localTimeoutMs }),
    ...(input.stopBudgets === undefined ? {} : { stopBudgets: input.stopBudgets }),
    ...(input.onInvestigationStart === undefined ? {} : { onInvestigationStart: input.onInvestigationStart }),
    onResidual: (stop, wait) => {
      const item = { tool: 'drive_types', ...stop, wait };
      driveResidualWaits.push(item);
      input.onInvestigationResidual?.(item);
    },
  });
  const pathBoundary = input.pathBoundary ?? createPathBoundary({
    platform: localPlatform, cwd, driveTypes, shareReads: input.shareReads,
    ...(Array.isArray(input.restrictedEntries) ? { restrictedEntries: input.restrictedEntries } : {}),
    ...(input.restrictedSources === undefined ? {} : { restrictedSources: input.restrictedSources }),
    ...(input.strictSources === true ? { strictSources: true } : {}),
  });
  const shareReads = pathBoundary.state?.shareReads === true;
  const fsTools = createFsTools({
    fs: input.fs,
    cwd,
    signal,
    deadline: remaining,
    now,
    platform: localPlatform,
    pathBoundary,
    ...(Array.isArray(input.restrictedEntries) ? { restrictedEntries: input.restrictedEntries } : {}),
    ...(input.restrictedSources === undefined ? {} : { restrictedSources: input.restrictedSources }),
    ...(Array.isArray(input.boundObjects) ? { boundObjects: input.boundObjects } : {}),
    ...(input.dirEntries === undefined ? {} : { dirEntries: input.dirEntries }),
    ...(input.nodeLstat === undefined ? {} : { nodeLstat: input.nodeLstat }),
  });
  // 第二阶段归属：由本地状态视图在读取启动参数前当场重取宿主 owner 列表（design §4.1），
  // 这里只把 terminals 服务与 owner 传下去；没有 terminals 服务时只缺启动参数这一项。
  const localStateTools = createLocalStateTools({
    cwd: sessionCwdKnown ? sessionCwd : cwd,
    signal,
    deadline: remaining,
    now,
    platform: localPlatform,
    spawnImpl: localSpawn,
    timeoutMs: input.localTimeoutMs,
    stopBudgets: input.stopBudgets,
    killImpl: input.killImpl,
    ...(input.residuals === undefined ? {} : { residuals: input.residuals }),
    ...(input.onInvestigationStart === undefined ? {} : { onInvestigationStart: input.onInvestigationStart }),
    ...(input.onInvestigationResidual === undefined ? {} : { onInvestigationResidual: input.onInvestigationResidual }),
    terminals: input.terminals,
    agent: input.agent,
  });
  const reader = input.reader ?? {
    observe: async () => ({ ok: false, error: { message: 'session reader unavailable' } }),
  };
  const chain = input.materials?.chain ?? { current: input.binding?.sessionId, parent: null, root: null };
  // 每个来源自己的接件上界（design §3.6）：历史搜索与单条读取都不能越过本会话或祖先的 throughSeq。
  const cutSeqs = {};
  for (const source of Array.isArray(input.materials?.materialStatus?.sources) ? input.materials.materialStatus.sources : []) {
    if (typeof source?.sessionId === 'string' && Number.isFinite(source.cutSeq)) cutSeqs[source.sessionId] = source.cutSeq;
  }
  const historyTools = createHistoryTools({
    intake: input.binding?.intake, askCalls: input.materials?.materialStatus?.sourceAskCalls,
    chain: {
      current: typeof chain.current === 'string' ? chain.current : input.binding?.sessionId,
      parent: typeof chain.parent === 'string' ? chain.parent : null,
      root: typeof chain.root === 'string' ? chain.root : null,
      // 委派链的逐级事实原样转发（design §3.6）：历史工具的 ancestor:N 靠这份列表定位中间上级，
      // 各级上界另由 cutSeqs 按 sessionId 提供。没有这两项时工具退化为 parent/root 两个槽，不猜深度。
      ...(Array.isArray(chain.ancestors) ? { ancestors: chain.ancestors } : {}),
      ...(Array.isArray(chain.levels) ? { levels: chain.levels } : {}),
      lineage: chain.lineage,
    },
    reader,
    // 当前会话只按材料里已核实的接件上界读取；材料没有上界（初次定位失败且账本与动作定位都没有位置）时
    // 不补成正无穷，历史工具按缺项写明，不读最新历史。
    cutSeq: input.materials?.cutSeq,
    cutMissing: input.materials?.cutMissing,
    ...(input.materials?.userSourceDirectory === undefined ? {} : { userSourceDirectory: input.materials.userSourceDirectory }),
    ...(Object.keys(cutSeqs).length > 0 ? { cutSeqs } : {}),
    signal,
    deadline: remaining,
    filterEvents: input.filterEvents,
    ...(input.parts === undefined ? {} : { parts: input.parts }),
    ...(input.materialParts === undefined ? {} : { parts: input.materialParts }),
    ...(input.describeMaterials === undefined ? {} : { describeMaterials: input.describeMaterials }),
    ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  const actionTools = createActionTools(input.binding, { signal, deadline: remaining, now });
  const permissionTools = createPermissionUsageTools({
    chain,
    cutSeq: input.materials?.cutSeq,
    cutMissing: input.materials?.cutMissing,
    ...(Object.keys(cutSeqs).length > 0 ? { cutSeqs } : {}),
    intake: input.binding?.intake,
    askCalls: input.materials?.materialStatus?.sourceAskCalls,
    reader,
    signal,
    deadline: remaining,
    now,
    language,
    binding: input.binding,
    approvalId: input.approvalId ?? input.binding?.approvalId,
  });

  /**
   * 执行一次工具调用；永不抛错。
   * @param {unknown} name
   * @param {unknown} args
   * @returns {Promise<{tool: string, text: string, isError: boolean, payload: object}>}
   */
  async function execute(name, args) {
    const tool = typeof name === 'string' ? name : String(name);
    let result;
    try {
      if (FS_TOOL_NAMES.has(tool)) result = await fsTools.execute(tool, args);
      else if (LOCAL_STATE_TOOL_NAMES.has(tool)) result = await localStateTools.execute(tool, args);
      else if (HISTORY_TOOL_NAMES.has(tool)) result = await historyTools.execute(tool, args);
      else if (ACTION_TOOL_NAMES.has(tool)) result = await actionTools.execute(tool, args);
      else if (tool === PERMISSION_USAGE_TOOL_NAME) result = await permissionTools.execute(tool, args);
      else result = { status: 'error', code: 'UNSUPPORTED_OPERATION', tool, message: '调查工具不支持该操作' };
    } catch (error) {
      result = { status: 'error', code: 'INTERNAL', message: String(error?.message ?? error) };
    }
    const normalized = result !== null && typeof result === 'object' ? result : { status: 'error', code: 'INTERNAL', message: 'tool returned a non-object result' };
    // `tool` 固定为调查工具名：续查说明按它区分范围句，记录摘要也按它登记。
    const payload = { ...normalized, tool };
    // 少数稳定码的两语说明是本地状态工具专用的（例如参数无效句提到“没有启动任何命令”）：
    // 只在该码确实由本地状态工具产生时才覆盖，其他工具（如历史工具）用通用说明。
    const processOnly = PROCESS_ONLY_TEXT_CODES.has(payload.code) && !LOCAL_STATE_TOOL_NAMES.has(tool);
    const extra = EXTRA_TEXT_CODES.includes(payload.code) && !processOnly ? { message: EXTRA_TOOL_TEXTS[payload.code][language] } : {};
    // 许可工具的参数错误要保留具体字段与原因（需求 §6.6.4「请核对 {field}：{reason}」）；通用参数错误句
    // 会丢掉这两个结构化字段，因此这一码不覆盖工具自己的两语说明。
    const localized = tool === PERMISSION_USAGE_TOOL_NAME && normalized.code === 'INVALID_ARGUMENTS' && typeof normalized.message === 'string'
      ? { ...extra }
      : { ...localizedToolMessage(language, normalized, { shareReads, platform: localPlatform }), ...extra };
    // 挂载跳过说明（遍历与 list_dir 共用句）按本次审查语言取句；默认中文由文件工具先写入 note。
    let localizedNote;
    if (Number.isFinite(normalized.mountsSkipped) && normalized.mountsSkipped > 0 && typeof normalized.note === 'string') {
      const defaultSentence = mountSkippedText('zh', normalized.mountsSkipped);
      const localizedSentence = mountSkippedText(language, normalized.mountsSkipped);
      if (defaultSentence !== localizedSentence && normalized.note.includes(defaultSentence)) {
        localizedNote = normalized.note.replace(defaultSentence, localizedSentence);
      }
    }
    // 到界停下且有续查位置：用需求 §6.4.5 的两句说明替代泛化的「没有匹配结果」，位置取结构化字段。
    const continuation = continuationMessage(language, payload);
    const payloadWithText = {
      ...payload,
      ...localized,
      ...(localizedNote === undefined ? {} : { note: localizedNote }),
      ...(continuation === undefined ? {} : { message: continuation }),
    };
    const status = normalized.status;
    const isError = status === 'error' || status === 'cancelled' || status === 'timeout' || status === 'unavailable'
      || (typeof normalized.code === 'string' && status !== 'empty' && status !== 'ok' && status !== 'hit');
    return { tool, payload: payloadWithText, text: stringifyResult(payloadWithText), isError };
  }

  return {
    definitions: Object.freeze([...FS_TOOL_DEFINITIONS, ...LOCAL_STATE_TOOL_DEFINITIONS, ...HISTORY_TOOL_DEFINITIONS, ...ACTION_TOOL_DEFINITIONS, ...PERMISSION_USAGE_TOOL_DEFINITIONS]),
    execute,
    state: () => {
      const localState = typeof localStateTools.state === 'object'
        ? { ...localStateTools.state, residualWaits: [...(localStateTools.state.residualWaits ?? []), ...driveResidualWaits], driveTypes: driveTypes.state }
        : undefined;
      const fsState = typeof fsTools.state === 'object' ? { ...fsTools.state, boundary: pathBoundary.state } : undefined;
      return {
        fs: fsState,
        local: localState,
        history: typeof historyTools.state === 'object' ? { ...historyTools.state } : undefined,
        action: typeof actionTools.state === 'object' ? { ...actionTools.state } : undefined,
        permission: typeof permissionTools.state === 'function' ? permissionTools.state() : permissionTools.state,
        cwdKnown,
        cutSeq: input.materials?.cutSeq,
      };
    },
  };
}
