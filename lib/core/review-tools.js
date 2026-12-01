/**
 * 审查调查工具注册与回喂（design §4.2、§4.5、§5.1；W3 的只读实现）。
 *
 * 暴露文件、会话与受控本地状态读取工具，不提供写入、网络、凭据或子代理入口。进程与 Git 视图
 * （`process_list`／`git_query`）只运行固定命令或固定只读子命令，参数是白名单；它们不是任意命令
 * 执行，也不结束、挂起或修改任何进程或仓库。工具结果以结构化状态回喂，错误/超时/取消不抛异常；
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
import { statSync } from 'node:fs';
import path from 'node:path';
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

// ── 本地状态只读视图（D4）：进程与 Git 索引 ─────────────────────────────
// 两个工具都只运行固定命令：模型给的是白名单参数（pid／match、query／pathspec），不是命令文本。
// 子进程不经过 shell；输出有上限，取消继承本次审查信号，超时会结束子进程；失败按原因分开报告。
// process_list 默认只返回命令行是否可读；正文仅在显式请求单个 pid 时带出，供核对恢复点占用。
// Git 查询额外固定 `--no-optional-locks`、`GIT_OPTIONAL_LOCKS=0` 与 `GIT_TERMINAL_PROMPT=0`，
// 只允许 status／rev-parse／ls-files／log 四种只读查询；status 与 ls-files 限于已记录的工作目录，
// rev-parse 与 log 描述整个仓库。

/** 进程只读视图单次返回的进程数上限。 */
export const PROCESS_MAX_RESULTS = 50;
/** 显式请求命令行正文时，单条保留的字符上限。 */
export const PROCESS_MAX_COMMAND_LINE_CHARS = 2000;
/** 进程与 Git 视图的单次输出上限（字节）。 */
export const PROCESS_MAX_OUTPUT_BYTES = 512 * 1024;
export const GIT_MAX_OUTPUT_BYTES = 256 * 1024;
/** git status 单次返回的变更条目上限。 */
export const GIT_MAX_STATUS_RESULTS = 200;
/** git ls-files 单次返回的索引条目上限。 */
export const GIT_MAX_LS_FILES_RESULTS = 2000;
/** 单次本地状态命令的时限、取消后的终止宽限，以及错误信息保留的字符上限。 */
export const LOCAL_STATE_TIMEOUT_MS = 10_000;
export const LOCAL_STATE_KILL_GRACE_MS = 1_000;
export const LOCAL_STATE_STDERR_MAX_CHARS = 4000;

/** Windows 进程查询脚本：固定文本，不含模型或动作提供的值；匹配在 JS 端完成。 */
const WINDOWS_PROCESS_SCRIPT = `$ErrorActionPreference = 'Stop'
Get-CimInstance Win32_Process | ForEach-Object {
  [pscustomobject]@{
    pid = $_.ProcessId
    name = $_.Name
    executablePath = $_.ExecutablePath
    startedAt = $(if ($null -ne $_.CreationDate) { $_.CreationDate.ToString('o') } else { $null })
    commandLineReadable = ($null -ne $_.CommandLine -and $_.CommandLine.Length -gt 0)
    commandLine = $_.CommandLine
  } | ConvertTo-Json -Compress
}`;

/**
 * 固定的只读 Git 查询表；query 只能落到这些子命令，不接受任意参数。
 * status 固定以 `.` 为 pathspec，把结果限定在已记录的工作目录内；log 的最近提交是全仓元数据，
 * 无法按子树限定，工具说明里如实写明范围。
 */
const GIT_QUERIES = Object.freeze({
  status: Object.freeze(['status', '--porcelain=v1', '-z', '--', '.']),
  'rev-parse': Object.freeze(['rev-parse', '--show-toplevel']),
  'ls-files': Object.freeze(['ls-files', '-s', '--']),
  log: Object.freeze(['log', '-1', '--format=%H%x00%ct%x00%s']),
});

/** 权限类错误在 stderr 或宿主错误中的常见写法（中英文）。 */
const PERMISSION_RE = /(?:access is denied|access denied|permission denied|permissiondenied|eacces|eperm|拒绝访问|权限不足|0x80041003)/iu;

/**
 * 本工具集新增稳定码（两语说明见 EXTRA_TOOL_TEXTS）。
 * 只列本地状态视图自己的码；CANCELLED／TIMEOUT 沿用既有的两语说明。
 */
export const LOCAL_STATE_TOOL_CODES = Object.freeze([
  'INVALID_ARGUMENTS',
  'UNSUPPORTED_QUERY',
  'INVALID_REPOSITORY_PATH',
  'GIT_CWD_UNKNOWN',
  'GIT_CWD_UNAVAILABLE',
  'GIT_NOT_REPOSITORY',
  'GIT_UNAVAILABLE',
  'GIT_PERMISSION_DENIED',
  'GIT_QUERY_FAILED',
  'PROCESS_QUERY_UNAVAILABLE',
  'PROCESS_PERMISSION_DENIED',
  'PROCESS_QUERY_FAILED',
]);

/**
 * 进程只读视图与 Git 只读视图（D4）。放在既有调查工具集里，名称与参数是闭集：
 * 不是任意命令执行，未知参数在启动任何子进程之前拒绝。
 */
export const LOCAL_STATE_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'process_list',
    description: `Read-only view of local processes. List processes matching one pid, or a case-insensitive substring of the process name or executable path (match). Returns pid, name, executable path, start time and whether the command line is readable; the command-line text itself is not returned by default. To check whether a recovery point is still used by the training process, set includeCommandLine with pid: that returns the command line of that one process, clipped to ${PROCESS_MAX_COMMAND_LINE_CHARS} characters. It never ends, suspends, injects into or otherwise changes a process, and never uses the network. At most ${PROCESS_MAX_RESULTS} processes are returned; a truncated list does not prove that a process is absent, idle, or not using a file. Use exactly one of pid and match.`,
    descriptionZh: `本机进程的只读视图。按一个 pid，或按进程名称／映像路径的不区分大小写子串（match）列出进程，返回 pid、名称、映像路径、启动时间以及命令行是否可读；默认不返回命令行正文。要核对恢复点是否仍被训练进程使用，可在给出 pid 时把 includeCommandLine 设为 true：只返回该进程的命令行，截到 ${PROCESS_MAX_COMMAND_LINE_CHARS} 个字符。不结束、挂起、注入或以其他方式改变任何进程，也不访问网络。最多返回 ${PROCESS_MAX_RESULTS} 个进程；结果被截断时，不能据此认定某进程不存在、空闲或未占用某个文件。pid 与 match 只能给一个。`,
    parameters: {
      type: 'object',
      properties: {
        pid: { type: 'integer', minimum: 0, description: 'Process id to match exactly. Use either pid or match, not both.', descriptionZh: '要精确匹配的进程号。pid 与 match 只能给一个。' },
        match: { type: 'string', minLength: 1, maxLength: 256, description: 'Case-insensitive substring of the process name or executable path. Use either pid or match.', descriptionZh: '进程名称或映像路径的不区分大小写子串。pid 与 match 只能给一个。' },
        includeCommandLine: { type: 'boolean', description: `Only with pid: include the command-line text of that one process, clipped to ${PROCESS_MAX_COMMAND_LINE_CHARS} characters. Defaults to false. Use it only to check whether a recovery point is still used by the training process.`, descriptionZh: `仅与 pid 一起使用：返回该进程的命令行正文，最多 ${PROCESS_MAX_COMMAND_LINE_CHARS} 个字符，超出部分截断。默认 false。只在需要核对恢复点是否仍被训练进程使用时给出。` },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'git_query',
    description: `Read-only Git view inside the repository at this approval's recorded working directory. query is one of: status (git status --porcelain=v1 -z -- ., changes under the recorded working directory only), rev-parse (repository root and HEAD), ls-files (git ls-files -s -- with an optional relative pathspec, limited to the recorded working directory), log (the latest commit of the whole repository). Only these fixed read-only queries run; write subcommands, remote operations and the network are not available, and the command never prompts for credentials. rev-parse and log describe the whole repository; status and ls-files stay inside the recorded working directory.`,
    descriptionZh: `在本次审批已记录工作目录所属仓库内执行的只读 Git 视图。query 取以下之一：status（git status --porcelain=v1 -z -- .，只含已记录工作目录内的变更）、rev-parse（仓库根与 HEAD）、ls-files（git ls-files -s --，可带仓库内相对路径，限于已记录工作目录）、log（整个仓库的最近一次提交）。只运行这些固定的只读查询；不提供写子命令、远端操作或网络，也不会提示输入凭据。rev-parse 与 log 描述整个仓库；status 与 ls-files 限于已记录的工作目录。`,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', enum: ['status', 'rev-parse', 'ls-files', 'log'], description: 'Which fixed read-only Git query to run.', descriptionZh: '要运行哪一种固定的只读 Git 查询。' },
        pathspec: { type: 'string', minLength: 1, maxLength: 256, description: 'Only for ls-files: a relative path inside the recorded working directory. Absolute paths, "..", a leading "-" and pathspec magic are rejected.', descriptionZh: '仅用于 ls-files：已记录工作目录内的相对路径。绝对路径、含“..”、以“-”开头及路径魔术会被拒绝。' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
]);

/** 本地状态只读视图（进程与 Git 索引）的工具名，便于分派。 */
const LOCAL_STATE_TOOL_NAMES = new Set(LOCAL_STATE_TOOL_DEFINITIONS.map((definition) => definition.name));

/** 本地状态命令的固定运行环境：禁止凭据提示与可选锁，固定输出语言；清掉可把仓库指到别处的 Git 环境变量。 */
function gitEnvironment() {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    LC_ALL: 'C',
    LANG: 'C',
  };
  // 这些变量会把 git 的仓库、工作树、索引、配置或远端指向已记录目录之外，或触发凭据提示；
  // 工具只查已记录工作目录所属仓库，因此一律清掉，不接受调用方继承的值。
  for (const key of Object.keys(env)) {
    if (key === 'GIT_DIR'
      || key === 'GIT_WORK_TREE'
      || key === 'GIT_INDEX_FILE'
      || key === 'GIT_OBJECT_DIRECTORY'
      || key === 'GIT_ALTERNATE_OBJECT_DIRECTORIES'
      || key === 'GIT_COMMON_DIR'
      || key === 'GIT_NAMESPACE'
      || key === 'GIT_CEILING_DIRECTORIES'
      || key === 'GIT_CONFIG'
      || key === 'GIT_CONFIG_COUNT'
      || key === 'GIT_CONFIG_PARAMETERS'
      || key === 'GIT_SSH'
      || key === 'GIT_SSH_COMMAND'
      || key === 'GIT_ASKPASS'
      || key === 'SSH_ASKPASS'
      || key.startsWith('GIT_CONFIG_KEY_')
      || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
  }
  return env;
}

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

/**
 * 运行一次固定子进程：不经 shell、限制输出、按信号取消并按总时限结束。
 * `spawnImpl` 只是测试注入点；生产默认使用 `child_process.spawn`。
 * @returns {Promise<object>} `{code, stdout, stderr, truncated, cancelled, timedOut, spawnError, abandoned}` 的子集。
 */
function runLocalCommand(command, args, options = {}) {
  const {
    signal,
    timeoutMs = LOCAL_STATE_TIMEOUT_MS,
    maxOutputBytes = GIT_MAX_OUTPUT_BYTES,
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
    const commandLine = typeof item.commandLine === 'string' && item.commandLine.length > 0 ? item.commandLine : null;
    const clipped = clipText(commandLine, PROCESS_MAX_COMMAND_LINE_CHARS);
    entries.push({
      pid,
      name: typeof item.name === 'string' ? item.name : null,
      executablePath: typeof item.executablePath === 'string' ? item.executablePath : null,
      startedAt: typeof item.startedAt === 'string' ? item.startedAt : null,
      commandLineReadable: commandLine !== null,
      commandLine: clipped.text,
      ...(clipped.truncated ? { commandLineTruncated: true } : {}),
    });
  }
  return { entries, unparsed };
}

/** POSIX `ps -axo pid=,lstart=,args=` 的进程输出。 */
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
    const argsText = match[3].trim();
    let name = null;
    let executablePath = null;
    if (argsText.length > 0 && argsText.startsWith('[') && argsText.endsWith(']')) {
      name = argsText;
    } else if (argsText.length > 0) {
      const first = argsText.split(/\s+/u)[0];
      executablePath = first;
      name = first.replace(/\\/gu, '/').split('/').pop() || first;
    }
    const clipped = clipText(argsText, PROCESS_MAX_COMMAND_LINE_CHARS);
    entries.push({
      pid: Number(match[1]),
      name,
      executablePath,
      startedAt: match[2].replace(/\s+/gu, ' ').trim(),
      commandLineReadable: argsText.length > 0,
      commandLine: argsText.length > 0 ? clipped.text : null,
      ...(clipped.truncated ? { commandLineTruncated: true } : {}),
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
 * 默认不把命令行正文带出工具，只保留是否可读；显式请求单个 pid 时才附正文与截断标记。
 * 解析阶段仍保留正文，是为了按请求返回并判断是否可读，不进入默认结果。
 */
function projectProcessEntry(entry, includeCommandLine) {
  const { commandLine, commandLineTruncated, ...rest } = entry;
  if (!includeCommandLine) return rest;
  return { ...rest, commandLine, ...(commandLineTruncated === true ? { commandLineTruncated: true } : {}) };
}

/** 路径必须在已记录的工作目录内：拒绝绝对路径、盘符、`..`、选项前缀与 pathspec 魔术。 */
function validateRepositoryPath(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > 256) return undefined;
  if (raw.includes('\0') || /[\r\n]/u.test(raw)) return undefined;
  if (raw.startsWith('-')) return undefined;
  if (path.win32.isAbsolute(raw) || path.posix.isAbsolute(raw) || /^[a-zA-Z]:/u.test(raw)) return undefined;
  const normalized = raw.replace(/\\/gu, '/');
  if (normalized.split('/').some((segment) => segment === '..')) return undefined;
  // `:` 开启 pathspec 魔术（如 :(top)），会改变范围；本工具只接受普通相对路径。
  if (normalized.includes(':')) return undefined;
  return normalized;
}

/** `git status --porcelain=v1 -z`：重命名／复制条目带原路径。 */
function parseGitStatus(stdout, outputTruncated) {
  const fields = typeof stdout === 'string' ? stdout.split('\0') : [];
  if (outputTruncated && fields.length > 0 && fields.at(-1) !== '') fields.pop();
  let total = 0;
  const entries = [];
  for (let index = 0; index < fields.length; index += 1) {
    const record = fields[index];
    if (record.length < 4) continue;
    const entry = { status: record.slice(0, 2), path: record.slice(3) };
    if (entry.status[0] === 'R' || entry.status[0] === 'C') {
      const original = fields[index + 1];
      if (original !== undefined && original.length > 0) {
        entry.originalPath = original;
        index += 1;
      }
    }
    total += 1;
    if (entries.length < GIT_MAX_STATUS_RESULTS) entries.push(entry);
  }
  return { entries, total, returned: entries.length, truncated: total > entries.length };
}

/** `git ls-files -s --`：`<mode> <object> <stage>\t<path>`。 */
function parseGitLsFiles(stdout, outputTruncated) {
  const lines = typeof stdout === 'string' ? stdout.split('\n') : [];
  if (outputTruncated && lines.length > 0) lines.pop();
  let total = 0;
  const entries = [];
  for (const line of lines) {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (clean.length === 0) continue;
    const tab = clean.indexOf('\t');
    if (tab < 0) continue;
    const meta = clean.slice(0, tab).split(' ');
    if (meta.length < 3) continue;
    total += 1;
    if (entries.length < GIT_MAX_LS_FILES_RESULTS) {
      entries.push({ mode: meta[0], objectId: meta[1], stage: Number(meta[2]), path: clean.slice(tab + 1) });
    }
  }
  return { entries, total, returned: entries.length, truncated: total > entries.length };
}

/**
 * 建立本地状态只读工具执行器。
 * @param {object} [input]
 * @param {{known: boolean, path?: string}} [input.cwd] - 本次审批记录的工作目录。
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
  const cwdKnown = input.cwd?.known === true && typeof input.cwd?.path === 'string' && input.cwd.path.length > 0;
  const cwd = cwdKnown ? input.cwd.path : undefined;
  const state = { calls: 0, processQueries: 0, gitQueries: 0, cancelled: 0, timeouts: 0, failures: 0, active: 0 };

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
    // 正文只在核对单个进程时返回，避免用 match 一次取出多个进程的参数。
    if (includeCommandLine && !hasPid) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_ARGUMENTS', message: 'includeCommandLine 只能与 pid 一起使用：命令行正文只按单个进程返回', argument: 'includeCommandLine' };
    }
    const query = hasPid ? { pid: args.pid } : { match: args.match };
    const stopBefore = stopNow();
    if (stopBefore !== undefined) return stopBefore;
    const windows = platform === 'win32';
    const command = windows ? 'powershell.exe' : 'ps';
    const commandArgs = windows
      ? ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_SCRIPT]
      : ['-axo', 'pid=,lstart=,args='];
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
    const returned = matched.slice(0, PROCESS_MAX_RESULTS).map((entry) => projectProcessEntry(entry, includeCommandLine));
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

  /** Git 子进程错误：找不到仓库、命令不存在、权限不足与其他失败分开。 */
  const gitFailureOf = (result) => {
    if (result.cancelled === true) {
      state.cancelled += 1;
      return { status: 'cancelled', code: 'CANCELLED', message: '调查已取消', ...(result.abandoned === true ? { residual: true } : {}) };
    }
    if (result.timedOut === true) {
      state.timeouts += 1;
      return { status: 'timeout', code: 'TIMEOUT', message: '调查总时限已到', ...(result.abandoned === true ? { residual: true } : {}) };
    }
    if (result.spawnError !== undefined) {
      const code = typeof result.spawnError.code === 'string' ? result.spawnError.code : '';
      if (code === 'ENOENT') return { status: 'error', code: 'GIT_UNAVAILABLE', reason: 'command-not-found', message: 'git 命令不可用' };
      if (code === 'EACCES' || code === 'EPERM') return { status: 'error', code: 'GIT_PERMISSION_DENIED', reason: 'spawn-denied', message: '启动 git 查询被拒绝' };
      return { status: 'error', code: 'GIT_UNAVAILABLE', reason: 'spawn-failed', message: String(result.spawnError.message ?? result.spawnError) };
    }
    if (result.code !== 0 && result.code !== null && result.code !== undefined) {
      const stderrText = typeof result.stderr === 'string' ? result.stderr : '';
      if (/not a git repository|not a git repo/iu.test(stderrText)) {
        return { status: 'error', code: 'GIT_NOT_REPOSITORY', exitCode: result.code, message: firstLineOf(stderrText) || '已记录的工作目录不在 Git 仓库内' };
      }
      if (PERMISSION_RE.test(stderrText)) {
        return { status: 'error', code: 'GIT_PERMISSION_DENIED', exitCode: result.code, message: firstLineOf(stderrText) || '读取仓库被拒绝' };
      }
      return { status: 'error', code: 'GIT_QUERY_FAILED', exitCode: result.code, message: firstLineOf(stderrText) || `git 以退出码 ${result.code} 结束` };
    }
    return undefined;
  };

  const runGit = (gitArgs) => runLocalCommand('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', ...gitArgs], {
    ...spawnOptions(),
    maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
    cwd,
    env: gitEnvironment(),
  });

  /** 已记录目录必须仍然存在且可访问；这只用于如实区分错误，不作为读取边界。 */
  const checkRepositoryCwd = () => {
    try {
      const info = statSync(cwd);
      if (!info.isDirectory()) return { status: 'error', code: 'GIT_CWD_UNAVAILABLE', message: '已记录的工作目录不是目录' };
      return undefined;
    } catch (error) {
      if (error?.code === 'EACCES' || error?.code === 'EPERM') return { status: 'error', code: 'GIT_PERMISSION_DENIED', message: '无法访问已记录的工作目录' };
      return { status: 'error', code: 'GIT_CWD_UNAVAILABLE', message: '已记录的工作目录不存在或不可访问' };
    }
  };

  async function gitQuery(args = {}) {
    state.gitQueries += 1;
    const invalid = rejectUnknownArguments('git_query', args, ['query', 'pathspec']);
    if (invalid !== undefined) {
      state.failures += 1;
      return invalid;
    }
    if (typeof args.query !== 'string') {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_ARGUMENTS', message: 'query 必须是 status、rev-parse、ls-files 或 log', argument: 'query' };
    }
    if (GIT_QUERIES[args.query] === undefined) {
      state.failures += 1;
      return { status: 'error', code: 'UNSUPPORTED_QUERY', query: args.query, supported: Object.keys(GIT_QUERIES), message: `不支持的 Git 查询 ${args.query}；只允许 status、rev-parse、ls-files、log` };
    }
    if (args.pathspec !== undefined && args.query !== 'ls-files') {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_ARGUMENTS', message: 'pathspec 只用于 ls-files', argument: 'pathspec' };
    }
    let pathspec;
    if (args.pathspec !== undefined) {
      pathspec = validateRepositoryPath(args.pathspec);
      if (pathspec === undefined) {
        state.failures += 1;
        return { status: 'error', code: 'INVALID_REPOSITORY_PATH', pathspec: String(args.pathspec), message: 'pathspec 必须是已记录工作目录内的相对路径；不能是绝对路径、含“..”、以“-”开头或使用路径魔术' };
      }
    }
    if (!cwdKnown) {
      state.failures += 1;
      return { status: 'error', code: 'GIT_CWD_UNKNOWN', message: '本次审批没有已核实的工作目录，无法确定仓库' };
    }
    const cwdError = checkRepositoryCwd();
    if (cwdError !== undefined) {
      state.failures += 1;
      return cwdError;
    }
    const stopBefore = stopNow();
    if (stopBefore !== undefined) return stopBefore;
    const scope = { query: args.query, ...(pathspec === undefined ? {} : { pathspec }) };
    const failureWithScope = (failure) => ({ ...failure, scope });

    if (args.query === 'status') {
      const result = await runGit([...GIT_QUERIES.status]);
      const failure = gitFailureOf(result);
      if (failure !== undefined) return failureWithScope(failure);
      const parsed = parseGitStatus(result.stdout, result.truncated);
      const truncated = result.truncated === true || parsed.truncated;
      return {
        status: parsed.total === 0 ? 'empty' : 'ok',
        scope,
        total: parsed.total,
        returned: parsed.returned,
        entries: parsed.entries,
        truncated,
        bytes: Buffer.byteLength(result.stdout ?? '', 'utf8'),
        observedAt: now(),
        ...(result.truncated === true ? { outputTruncated: true } : {}),
        ...(result.abandoned === true ? { residual: true } : {}),
        ...(parsed.total === 0 ? { note: '已记录工作目录内没有已跟踪或未跟踪的变更；这不证明目录为空或没有其他风险' } : {}),
      };
    }

    if (args.query === 'ls-files') {
      const result = await runGit([...GIT_QUERIES['ls-files'], ...(pathspec === undefined ? [] : [pathspec])]);
      const failure = gitFailureOf(result);
      if (failure !== undefined) return failureWithScope(failure);
      const parsed = parseGitLsFiles(result.stdout, result.truncated);
      const truncated = result.truncated === true || parsed.truncated;
      return {
        status: parsed.total === 0 ? 'empty' : 'ok',
        scope,
        total: parsed.total,
        returned: parsed.returned,
        entries: parsed.entries,
        truncated,
        bytes: Buffer.byteLength(result.stdout ?? '', 'utf8'),
        observedAt: now(),
        ...(result.truncated === true ? { outputTruncated: true } : {}),
        ...(result.abandoned === true ? { residual: true } : {}),
        ...(parsed.total === 0 ? { note: '索引中没有匹配的已跟踪文件；未跟踪文件不在索引中，空结果不证明路径不存在' } : {}),
      };
    }

    if (args.query === 'log') {
      const result = await runGit([...GIT_QUERIES.log]);
      const failure = gitFailureOf(result);
      if (failure !== undefined) {
        if (result.code !== 0 && /does not have any commits yet|bad default revision|unknown revision/iu.test(result.stderr ?? '')) {
          return { status: 'empty', scope, total: 0, returned: 0, entries: [], truncated: false, bytes: 0, observedAt: now(), note: '仓库尚无提交' };
        }
        return failureWithScope(failure);
      }
      const fields = typeof result.stdout === 'string' ? result.stdout.split('\0') : [];
      const commit = typeof fields[0] === 'string' && fields[0].trim().length > 0 ? fields[0].trim() : null;
      const committedSeconds = Number(fields[1]);
      const subject = typeof fields[2] === 'string' ? fields[2] : null;
      return {
        status: commit === null ? 'empty' : 'ok',
        scope,
        total: commit === null ? 0 : 1,
        returned: commit === null ? 0 : 1,
        entries: commit === null ? [] : [{ commit, ...(Number.isFinite(committedSeconds) && committedSeconds > 0 ? { committedAt: new Date(committedSeconds * 1000).toISOString() } : {}), subject }],
        truncated: result.truncated === true,
        bytes: Buffer.byteLength(result.stdout ?? '', 'utf8'),
        observedAt: now(),
        ...(result.truncated === true ? { outputTruncated: true } : {}),
        ...(result.abandoned === true ? { residual: true } : {}),
        ...(commit === null ? { note: '仓库尚无提交或最近提交不可读' } : {}),
      };
    }

    // rev-parse：仓库根与 HEAD 分两次固定查询；空仓库的 HEAD 不可读时如实报告，不失败。
    const rootResult = await runGit([...GIT_QUERIES['rev-parse']]);
    const rootFailure = gitFailureOf(rootResult);
    if (rootFailure !== undefined) return failureWithScope(rootFailure);
    const root = typeof rootResult.stdout === 'string' ? rootResult.stdout.trim() : '';
    if (root.length === 0) {
      state.failures += 1;
      return { status: 'error', code: 'GIT_QUERY_FAILED', scope, message: 'git rev-parse 未返回仓库根' };
    }
    const headResult = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (headResult.cancelled === true || headResult.timedOut === true || headResult.spawnError !== undefined) {
      const headFailure = gitFailureOf(headResult);
      if (headFailure !== undefined) return { ...failureWithScope(headFailure), root };
    }
    const headStderr = typeof headResult.stderr === 'string' ? headResult.stderr : '';
    if (PERMISSION_RE.test(headStderr)) {
      state.failures += 1;
      return { status: 'error', code: 'GIT_PERMISSION_DENIED', scope, root, message: firstLineOf(headStderr) || '读取 HEAD 被拒绝' };
    }
    const head = headResult.code === 0 && typeof headResult.stdout === 'string' && headResult.stdout.trim().length > 0 ? headResult.stdout.trim() : null;
    return {
      status: 'ok',
      scope,
      root,
      head,
      headReadable: head !== null,
      total: 1,
      returned: 1,
      entries: [{ root, head }],
      truncated: rootResult.truncated === true || headResult.truncated === true,
      bytes: Buffer.byteLength(rootResult.stdout ?? '', 'utf8') + Buffer.byteLength(headResult.stdout ?? '', 'utf8'),
      observedAt: now(),
      ...(rootResult.truncated === true || headResult.truncated === true ? { outputTruncated: true } : {}),
      ...(head === null ? { note: 'HEAD 不可读（可能是尚无提交的仓库）' } : {}),
    };
  }

  /** 执行一次工具调用；永不抛错。 */
  async function execute(name, args = {}) {
    state.calls += 1;
    try {
      if (name === 'process_list') return await processList(args);
      if (name === 'git_query') return await gitQuery(args);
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
  UNSUPPORTED_QUERY: { zh: '只支持 status、rev-parse、ls-files、log 四种只读 Git 查询；没有启动其他子命令。', en: 'Only the four read-only Git queries status, rev-parse, ls-files and log are supported; no other subcommand was started.' },
  INVALID_REPOSITORY_PATH: { zh: '仓库内路径无效：必须是已记录工作目录内的相对路径，不能是绝对路径、含“..”、以“-”开头或使用路径魔术。', en: 'The repository path is invalid: it must be a relative path inside the recorded working directory, not absolute, not containing "..", not starting with "-", and not using pathspec magic.' },
  GIT_CWD_UNKNOWN: { zh: '本次审批没有已核实的工作目录，无法确定仓库。', en: 'This approval has no verified working directory, so the repository cannot be determined.' },
  GIT_CWD_UNAVAILABLE: { zh: '已记录的工作目录不存在、不是目录或不可访问，无法在其中查询仓库。', en: 'The recorded working directory does not exist, is not a directory, or is inaccessible, so no repository query was made.' },
  GIT_NOT_REPOSITORY: { zh: '已记录的工作目录不在 Git 仓库内；这不证明该目录没有风险。', en: 'The recorded working directory is not inside a Git repository; this proves nothing about the directory\'s risk.' },
  GIT_UNAVAILABLE: { zh: 'Git 命令不可用或无法启动，无法执行只读仓库查询。', en: 'Git is unavailable or could not be started, so no read-only repository query ran.' },
  GIT_PERMISSION_DENIED: { zh: '读取仓库或其元数据时权限不足；没有取得相应信息。', en: 'Reading the repository or its metadata was denied; the information was not obtained.' },
  GIT_QUERY_FAILED: { zh: '只读 Git 查询失败；已返回实际错误，未改用其他命令。', en: 'The read-only Git query failed; the actual error is reported and no other command was substituted.' },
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
    cwd: { known: cwdKnown, path: cwdKnown ? input.binding.cwd : undefined },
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
