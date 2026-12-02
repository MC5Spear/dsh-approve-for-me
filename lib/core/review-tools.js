/**
 * 审查调查工具注册与回喂（design §4.2、§4.5、§5.1；W3 的只读实现）。
 *
 * 暴露文件、会话与受控本地状态读取工具，不提供写入、网络、凭据或子代理入口。进程视图
 * （`process_list`）只运行固定命令，参数是白名单；它不是任意命令执行，也不结束、挂起或修改任何
 * 进程。工具结果以结构化状态回喂，错误/超时/取消不抛异常；
 * 模型要求未提供的操作时返回明确的不支持状态，而不是执行或伪造结果。
 * 工具结果里的错误说明按 `language.agent` 取两语，结构化字段（status/code/truncated/nextOffset 等）
 * 保持原样。到界停下的结果另附两语的续查说明（需求 §6.4.5「可从 {position} 继续」），位置取自结构化字段。
 *
 * 本次动作的参数全文由 `action_arguments` 按偏移读取：动作块只保留序列化参数的开头（design §3.7），
 * 模型用它核对缺段；该工具只读取本次审查绑定的动作，不接受路径、会话或调用标识，不扩大任何权限。
 *
 * @module dsh-approve-for-me/core/review-tools
 */
import { spawn } from 'node:child_process';
import { FS_TOOL_DEFINITIONS, createFsTools } from './fs-tools.js';
import { HISTORY_TEXT_MAX_CHARS, HISTORY_TOOL_DEFINITIONS, createHistoryTools } from './history-tools.js';
import { localizedToolMessage } from './review-texts.js';

/** 文件工具集合与历史工具集合，便于分派。 */
const FS_TOOL_NAMES = new Set(FS_TOOL_DEFINITIONS.map((definition) => definition.name));
const HISTORY_TOOL_NAMES = new Set(HISTORY_TOOL_DEFINITIONS.map((definition) => definition.name));

/** action_arguments 单次返回上限（字符，按序列化后的参数文本计）。 */
export const ACTION_ARGUMENTS_MAX_CHARS = 32 * 1024;
/** 本次工具集新增的稳定码（`review-texts.js` 的 TOOL_TEXTS 尚未收录，两语说明见 EXTRA_TOOL_TEXTS）。 */
export const ACTION_TOOL_CODES = Object.freeze(['ARGUMENTS_UNAVAILABLE', 'INVALID_OFFSET', 'CONTINUE_POSITION_LOST']);
/** 历史单条正文分段读取新增的稳定码（ISS-619；两语说明同样见 EXTRA_TOOL_TEXTS）。 */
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
 * 发给模型的工具 schema，按当次审查的语言选说明（ISS-513；需求 §6.4.1 `language.agent` 控制工具说明）：
 * `zh` 取 `descriptionZh`，否则取英文 `description`；没有中文说明的工具或参数回退英文原文。
 * 工具与参数的正式名称、类型与约束不翻译；输出不带 `descriptionZh`，与英文档的 schema 形状一致。
 * @param {'zh' | 'en'} language
 * @param {{name: string, description?: string, descriptionZh?: string, parameters?: object}} definition
 * @returns {{name: string, description?: string, parameters?: object}}
 */
export function toolSchemaOf(language, definition) {
  const zh = language === 'zh';
  const pick = (item) => (zh && typeof item?.descriptionZh === 'string' ? item.descriptionZh : item?.description);
  const { description, descriptionZh, parameters, ...rest } = definition;
  const properties = parameters?.properties;
  if (properties === null || typeof properties !== 'object') return { ...rest, description: pick(definition), parameters };
  const localized = Object.fromEntries(Object.entries(properties).map(([name, property]) => {
    const { description: text, descriptionZh: textZh, ...schema } = property;
    return [name, { ...schema, description: zh && typeof textZh === 'string' ? textZh : text }];
  }));
  return { ...rest, description: pick(definition), parameters: { ...parameters, properties: localized } };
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

// ── 本地状态只读视图（D4）：进程 ─────────────────────────────────────────
// 工具只运行固定命令：模型给的是白名单参数（pid／match），不是命令文本。
// 子进程不经过 shell；输出有上限，取消继承本次审查信号，超时会结束子进程；失败按原因分开报告。
// 进程查询只取 pid、名称、映像路径与启动时间，不读取也不返回命令行（ISS-626）：原始参数可能带出
// 无关进程的秘密，而本视图不核验进程与本任务的关系。

/** 进程只读视图单次返回的进程数上限。 */
export const PROCESS_MAX_RESULTS = 50;
/** 进程视图的单次输出上限（字节）。 */
export const PROCESS_MAX_OUTPUT_BYTES = 512 * 1024;
/** 单次本地状态命令的时限、取消后的终止宽限，以及错误信息保留的字符上限。 */
export const LOCAL_STATE_TIMEOUT_MS = 10_000;
export const LOCAL_STATE_KILL_GRACE_MS = 1_000;
export const LOCAL_STATE_STDERR_MAX_CHARS = 4000;

/**
 * Windows 进程查询脚本：固定文本，不含模型或动作提供的值；匹配在 JS 端完成。
 * 用 WQL 只选 pid、名称、映像路径与启动时间四列，CommandLine 列不进入查询结果。
 */
const WINDOWS_PROCESS_SCRIPT = `$ErrorActionPreference = 'Stop'
Get-CimInstance -Query 'SELECT ProcessId,Name,ExecutablePath,CreationDate FROM Win32_Process' | ForEach-Object {
  [pscustomobject]@{
    pid = $_.ProcessId
    name = $_.Name
    executablePath = $_.ExecutablePath
    startedAt = $(if ($null -ne $_.CreationDate) { $_.CreationDate.ToString('o') } else { $null })
  } | ConvertTo-Json -Compress
}`;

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
]);

/**
 * 进程只读视图（D4）。放在既有调查工具集里，名称与参数是闭集：
 * 不是任意命令执行，未知参数在启动任何子进程之前拒绝。
 */
export const LOCAL_STATE_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'process_list',
    description: `Read-only view of local processes. List processes matching one pid, or a case-insensitive substring of the process name or executable path (match). Returns pid, name, executable path and start time. The command line of any process is neither read nor returned. It never ends, suspends, injects into or otherwise changes a process, and never uses the network. At most ${PROCESS_MAX_RESULTS} processes are returned; a truncated list does not prove that a process is absent, idle, or not using a file. Use exactly one of pid and match.`,
    descriptionZh: `本机进程的只读视图。按一个 pid，或按进程名称／映像路径的不区分大小写子串（match）列出进程，返回 pid、名称、映像路径与启动时间；不读取也不返回任何进程的命令行。不结束、挂起、注入或以其他方式改变任何进程，也不访问网络。最多返回 ${PROCESS_MAX_RESULTS} 个进程；结果被截断时，不能据此认定某进程不存在、空闲或未占用某个文件。pid 与 match 只能给一个。`,
    parameters: {
      type: 'object',
      properties: {
        pid: { type: 'integer', minimum: 0, description: 'Process id to match exactly. Use either pid or match, not both.', descriptionZh: '要精确匹配的进程号。pid 与 match 只能给一个。' },
        match: { type: 'string', minLength: 1, maxLength: 256, description: 'Case-insensitive substring of the process name or executable path. Use either pid or match.', descriptionZh: '进程名称或映像路径的不区分大小写子串。pid 与 match 只能给一个。' },
      },
      required: [],
      additionalProperties: false,
    },
  },
]);

/** 本地状态只读视图（进程）的工具名，便于分派。 */
const LOCAL_STATE_TOOL_NAMES = new Set(LOCAL_STATE_TOOL_DEFINITIONS.map((definition) => definition.name));

/** 第一行非空错误文本，供结构化错误消息使用。 */
function firstLineOf(text) {
  if (typeof text !== 'string') return '';
  const line = text.split(/\r?\n/u).find((item) => item.trim().length > 0) ?? '';
  return line.trim().slice(0, 300);
}

/**
 * 运行一次固定子进程：不经 shell、限制输出、按信号取消并按总时限结束。
 * `spawnImpl` 只是测试注入点；生产默认使用 `child_process.spawn`。
 * @returns {Promise<object>} `{code, stdout, stderr, truncated, cancelled, timedOut, spawnError, abandoned}` 的子集。
 */
function runLocalCommand(command, args, options = {}) {
  const {
    signal,
    timeoutMs = LOCAL_STATE_TIMEOUT_MS,
    maxOutputBytes = PROCESS_MAX_OUTPUT_BYTES,
    cwd,
    env,
    spawnImpl = spawn,
    killGraceMs = LOCAL_STATE_KILL_GRACE_MS,
    onSpawn,
    onClose,
  } = options;
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve({ cancelled: true });
      return;
    }
    let child;
    try {
      child = spawnImpl(command, args, { shell: false, windowsHide: true, cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ spawnError: error });
      return;
    }
    onSpawn?.(child);
    let closed = false;
    let settled = false;
    let stdout = '';
    let stderr = '';
    let outputBytes = 0;
    let truncated = false;
    let cancelled = false;
    let timedOut = false;
    let timer;
    let killTimer;
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ...result, stdout, stderr: stderr.slice(0, LOCAL_STATE_STDERR_MAX_CHARS), truncated, cancelled, timedOut });
    };
    const onChildClose = (code) => {
      if (closed) return;
      closed = true;
      onClose?.(child);
      if (!settled) finish({ code });
      else cleanup();
    };
    const stop = (reason) => {
      if (settled) return;
      if (reason === 'cancelled') cancelled = true;
      else if (reason === 'timeout') timedOut = true;
      try {
        child.kill?.();
      } catch {
        // 结束子进程失败不改变工具状态；继续等待 close 或按宽限交回残留。
      }
      if (killTimer === undefined) {
        killTimer = setTimeout(() => {
          try {
            child.kill?.('SIGKILL');
          } catch {
            // 同上。
          }
          finish({ abandoned: true });
        }, killGraceMs);
      }
    };
    const onAbort = () => stop('cancelled');
    signal?.addEventListener?.('abort', onAbort, { once: true });
    timer = setTimeout(() => stop('timeout'), Math.max(1, timeoutMs));
    if (typeof child.stdout?.setEncoding === 'function') child.stdout.setEncoding('utf8');
    if (typeof child.stderr?.setEncoding === 'function') child.stderr.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      outputBytes += Buffer.byteLength(text, 'utf8');
      if (outputBytes > maxOutputBytes) {
        truncated = true;
        stop('truncated');
        return;
      }
      stdout += text;
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length >= LOCAL_STATE_STDERR_MAX_CHARS) return;
      stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    });
    child.on('error', (error) => {
      finish({ spawnError: error });
      if (!closed) {
        closed = true;
        onClose?.(child);
      }
    });
    child.on('close', (code) => onChildClose(code));
  });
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

/** Windows 的 NDJSON 进程输出。截断时丢掉末尾不完整的一行；单行解析失败逐行计数。 */
function parseWindowsProcessOutput(stdout, truncated) {
  const lines = typeof stdout === 'string' ? stdout.split(/\r?\n/u) : [];
  if (truncated && lines.length > 0) lines.pop();
  let unparsed = 0;
  const entries = [];
  for (const line of lines) {
    const text = line.trim();
    if (text.length === 0) continue;
    let item;
    try {
      item = JSON.parse(text);
    } catch {
      unparsed += 1;
      continue;
    }
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      unparsed += 1;
      continue;
    }
    const pid = typeof item.pid === 'number' && Number.isInteger(item.pid) ? item.pid : Number(item.pid);
    if (!Number.isInteger(pid) || pid < 0) {
      unparsed += 1;
      continue;
    }
    entries.push({
      pid,
      name: typeof item.name === 'string' ? item.name : null,
      executablePath: typeof item.executablePath === 'string' ? item.executablePath : null,
      startedAt: typeof item.startedAt === 'string' ? item.startedAt : null,
    });
  }
  return { entries, unparsed };
}

/**
 * POSIX `ps -axo pid=,lstart=,comm=` 的进程输出。comm 只含命令名或映像路径，不含参数：
 * 带斜杠的是映像路径（如 macOS），名称取其末段；不带斜杠的只是命令名（如 Linux），映像路径未知，
 * 保持 null 而不把命令名伪称路径；方括号的是内核线程。
 */
function parsePosixProcessOutput(stdout, truncated) {
  const lines = typeof stdout === 'string' ? stdout.split(/\r?\n/u) : [];
  if (truncated && lines.length > 0) lines.pop();
  let unparsed = 0;
  const entries = [];
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const match = line.match(/^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*(.*)$/u);
    if (match === null) {
      unparsed += 1;
      continue;
    }
    const comm = match[3].trim();
    let name = null;
    let executablePath = null;
    if (comm.length > 0 && comm.startsWith('[') && comm.endsWith(']')) {
      name = comm;
    } else if (comm.length > 0) {
      if (comm.includes('/')) executablePath = comm;
      name = comm.replace(/\\/gu, '/').split('/').pop() || comm;
    }
    entries.push({
      pid: Number(match[1]),
      name,
      executablePath,
      startedAt: match[2].replace(/\s+/gu, ' ').trim(),
    });
  }
  return { entries, unparsed };
}

/** 进程匹配：pid 精确，或名称／映像路径的不区分大小写子串。 */
function processMatches(entry, query) {
  if (query.pid !== undefined) return entry.pid === query.pid;
  const needle = query.match.toLowerCase();
  const name = typeof entry.name === 'string' ? entry.name.toLowerCase() : '';
  const executablePath = typeof entry.executablePath === 'string' ? entry.executablePath.toLowerCase() : '';
  return name.includes(needle) || executablePath.includes(needle);
}

/**
 * 建立本地状态只读工具执行器。
 * @param {object} [input]
 * @param {AbortSignal} [input.signal] - 本次审查的取消信号。
 * @param {() => number} [input.deadline] - 剩余总时限（毫秒）。
 * @param {() => number} [input.now]
 * @param {string} [input.platform] - 测试注入；默认 `process.platform`。
 * @param {Function} [input.spawnImpl] - 测试注入；默认 `child_process.spawn`，始终以 shell=false 调用。
 * @param {number} [input.timeoutMs] - 测试注入的单次时限；默认 `LOCAL_STATE_TIMEOUT_MS`。
 */
export function createLocalStateTools(input = {}) {
  const signal = input.signal;
  const remaining = input.deadline ?? (() => Number.POSITIVE_INFINITY);
  const now = input.now ?? Date.now;
  const spawnImpl = input.spawnImpl ?? spawn;
  const platform = input.platform ?? process.platform;
  const configuredTimeout = input.timeoutMs ?? LOCAL_STATE_TIMEOUT_MS;
  const state = { calls: 0, processQueries: 0, cancelled: 0, timeouts: 0, failures: 0, active: 0 };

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

  const spawnOptions = () => ({
    signal,
    timeoutMs: timeoutOf(),
    spawnImpl,
    onSpawn: () => {
      state.active += 1;
    },
    onClose: () => {
      state.active = Math.max(0, state.active - 1);
    },
  });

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

  async function processList(args = {}) {
    state.processQueries += 1;
    const invalid = rejectUnknownArguments('process_list', args, ['pid', 'match']);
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
    const query = hasPid ? { pid: args.pid } : { match: args.match };
    const stopBefore = stopNow();
    if (stopBefore !== undefined) return stopBefore;
    const windows = platform === 'win32';
    const command = windows ? 'powershell.exe' : 'ps';
    // 两平台的查询都只带命令名或映像路径，不带参数：不采集任何进程的原始命令行。
    const commandArgs = windows
      ? ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_SCRIPT]
      : ['-axo', 'pid=,lstart=,comm='];
    const result = await runLocalCommand(command, commandArgs, {
      ...spawnOptions(),
      maxOutputBytes: PROCESS_MAX_OUTPUT_BYTES,
      env: windows ? undefined : { ...process.env, LC_ALL: 'C', LANG: 'C' },
    });
    if (result.cancelled === true) {
      state.cancelled += 1;
      return { status: 'cancelled', code: 'CANCELLED', message: '调查已取消', platform, scope: query, ...(result.abandoned === true ? { residual: true } : {}) };
    }
    if (result.timedOut === true) {
      state.timeouts += 1;
      return { status: 'timeout', code: 'TIMEOUT', message: '调查总时限已到', platform, scope: query, ...(result.abandoned === true ? { residual: true } : {}) };
    }
    if (result.spawnError !== undefined) {
      state.failures += 1;
      return { ...processSpawnError(result.spawnError), platform, scope: query };
    }
    if (result.code !== 0 && result.code !== null && result.code !== undefined) {
      const stderrText = typeof result.stderr === 'string' ? result.stderr : '';
      if (PERMISSION_RE.test(stderrText)) {
        state.failures += 1;
        return { status: 'error', code: 'PROCESS_PERMISSION_DENIED', reason: 'query-denied', message: firstLineOf(stderrText) || '读取本机进程信息被拒绝', platform, scope: query, exitCode: result.code };
      }
      state.failures += 1;
      return { status: 'error', code: 'PROCESS_QUERY_FAILED', reason: 'exit', message: firstLineOf(stderrText) || `进程查询以退出码 ${result.code} 结束`, platform, scope: query, exitCode: result.code };
    }
    const parsed = windows ? parseWindowsProcessOutput(result.stdout, result.truncated) : parsePosixProcessOutput(result.stdout, result.truncated);
    const matched = parsed.entries.filter((entry) => processMatches(entry, query));
    const total = matched.length;
    const returned = matched.slice(0, PROCESS_MAX_RESULTS);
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
      ...(result.abandoned === true ? { residual: true } : {}),
    };
    if (returned.length === 0) {
      payload.note = truncated
        ? '结果或输出被截断，未列出的进程没有检查；无匹配不证明该进程不存在或空闲'
        : '没有可见的匹配进程；无匹配不证明该进程不存在或空闲';
    } else if (truncated) {
      payload.note = '结果被截断；未列出的进程没有检查，不能据此认定它们不存在或空闲';
    }
    return payload;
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
  PROCESS_QUERY_UNAVAILABLE: { zh: '系统进程查询不可用或无法启动，未取得本机进程信息。', en: 'The system process query is unavailable or could not be started, so no local process information was obtained.' },
  PROCESS_PERMISSION_DENIED: { zh: '读取本机进程信息时权限不足；没有取得相应信息。', en: 'Reading local process information was denied; the information was not obtained.' },
  PROCESS_QUERY_FAILED: { zh: '进程查询失败；已返回实际错误，没有改用其他查询。', en: 'The process query failed; the actual error is reported and no other query was substituted.' },
});

/** 需要 EXTRA_TOOL_TEXTS 两语说明的稳定码全集。 */
const EXTRA_TEXT_CODES = Object.freeze([...ACTION_TOOL_CODES, ...HISTORY_TEXT_TOOL_CODES, ...LOCAL_STATE_TOOL_CODES]);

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
  } else {
    return undefined;
  }
  const tool = payload.tool;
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
 * @param {object} input.materials - W2 材料对象（取 chain 与 cutSeq）。
 * @param {object} input.binding - W1 动作绑定（取 sessionId、cwd 与参数全文）；缺失时 `action_arguments` 返回 ARGUMENTS_UNAVAILABLE。
 * @param {AbortSignal} input.signal - 本次审查的复合信号。
 * @param {() => number} [input.deadline] - 剩余总时限（毫秒）。
 * @param {() => number} [input.now]
 * @param {'zh' | 'en'} [input.language]
 * @param {Function} [input.localSpawn] - 本地状态视图的子进程启动器；默认 `child_process.spawn`，测试可注入。
 * @param {string} [input.localPlatform] - 本地状态视图的平台；默认 `process.platform`，测试可注入。
 * @param {number} [input.localTimeoutMs] - 本地状态视图的单次时限；默认 `LOCAL_STATE_TIMEOUT_MS`。
 * @returns {{definitions: readonly object[], execute: Function, state: Function}}
 */
export function createReviewTools(input) {
  const language = input.language === 'zh' ? 'zh' : 'en';
  const remaining = input.deadline ?? (() => Number.POSITIVE_INFINITY);
  const now = input.now ?? Date.now;
  const signal = input.signal;
  const cwdKnown = input.binding?.cwdKnown === true && typeof input.binding?.cwd === 'string' && input.binding.cwd.length > 0;
  const fsTools = createFsTools({
    fs: input.fs,
    cwd: { known: cwdKnown, path: cwdKnown ? input.binding.cwd : undefined },
    signal,
    deadline: remaining,
    now,
  });
  const localStateTools = createLocalStateTools({
    signal,
    deadline: remaining,
    now,
    platform: input.localPlatform,
    spawnImpl: input.localSpawn,
    timeoutMs: input.localTimeoutMs,
  });
  const reader = input.reader ?? {
    observe: async () => ({ ok: false, error: { message: 'session reader unavailable' } }),
  };
  const chain = input.materials?.chain ?? { current: input.binding?.sessionId, parent: null, root: null };
  const historyTools = createHistoryTools({
    chain: {
      current: typeof chain.current === 'string' ? chain.current : input.binding?.sessionId,
      parent: typeof chain.parent === 'string' ? chain.parent : null,
      root: typeof chain.root === 'string' ? chain.root : null,
    },
    reader,
    cutSeq: typeof input.materials?.cutSeq === 'number' ? input.materials.cutSeq : Number.POSITIVE_INFINITY,
    signal,
    deadline: remaining,
    filterEvents: input.filterEvents,
  });
  const actionTools = createActionTools(input.binding, { signal, deadline: remaining, now });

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
      else result = { status: 'error', code: 'UNSUPPORTED_OPERATION', tool, message: '调查工具不支持该操作' };
    } catch (error) {
      result = { status: 'error', code: 'INTERNAL', message: String(error?.message ?? error) };
    }
    const normalized = result !== null && typeof result === 'object' ? result : { status: 'error', code: 'INTERNAL', message: 'tool returned a non-object result' };
    // `tool` 固定为调查工具名：续查说明按它区分范围句，记录摘要也按它登记。
    const payload = { ...normalized, tool };
    const extra = EXTRA_TEXT_CODES.includes(payload.code) ? { message: EXTRA_TOOL_TEXTS[payload.code][language] } : {};
    const localized = { ...localizedToolMessage(language, normalized), ...extra };
    // 到界停下且有续查位置：用需求 §6.4.5 的两句说明替代泛化的「没有匹配结果」，位置取结构化字段。
    const continuation = continuationMessage(language, payload);
    const payloadWithText = continuation === undefined ? { ...payload, ...localized } : { ...payload, ...localized, message: continuation };
    const status = normalized.status;
    const isError = status === 'error' || status === 'cancelled' || status === 'timeout' || status === 'unavailable'
      || (typeof normalized.code === 'string' && status !== 'empty' && status !== 'ok' && status !== 'hit');
    return { tool, payload: payloadWithText, text: stringifyResult(payloadWithText), isError };
  }

  return {
    definitions: Object.freeze([...FS_TOOL_DEFINITIONS, ...LOCAL_STATE_TOOL_DEFINITIONS, ...HISTORY_TOOL_DEFINITIONS, ...ACTION_TOOL_DEFINITIONS]),
    execute,
    state: () => ({
      fs: typeof fsTools.state === 'object' ? { ...fsTools.state } : undefined,
      local: typeof localStateTools.state === 'object' ? { ...localStateTools.state } : undefined,
      history: typeof historyTools.state === 'object' ? { ...historyTools.state } : undefined,
      action: typeof actionTools.state === 'object' ? { ...actionTools.state } : undefined,
      cwdKnown,
      cutSeq: input.materials?.cutSeq,
    }),
  };
}
