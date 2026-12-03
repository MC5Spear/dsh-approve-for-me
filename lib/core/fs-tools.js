// lib/core/fs-tools.js — 受控只读调查（design §4）：只暴露宿主 `ctx.fs` 的读取方法，不提供 shell、写入、进程、网络或委派。
// 越权由宿主文件权限阻止；插件不建目录授权清单，也不按文件名/目录名/扩展名推测敏感性。
// Windows 上先按语法与本地盘符表分类路径，拒绝可能联系远端的形态后才调用 `ctx.fs`（ISS-627）；
// 分类通过后再做一次不跟随最终段的 lstat，最终项为符号链接时不再让 `resolve` 跟随到网络目标。
// 遍历在每次目录迭代、每个文件读取、每命中一条后检查取消与剩余总时限；到点即停并交回状态。
// 到界停下时交回可复现的续查位置（需求 §3.2）：目录按名称序号、搜索按最后处理的文件与行；
// 续查沿用同一棵树的稳定遍历顺序，只跳过上次已查的条目，不重复读取。

import path from 'node:path';
import { createDriveTypes } from './drive-types.js';
import { createPathBoundary } from './path-boundary.js';
import { errorOf, aborted } from './session-read.js';

/**
 * Windows 祖先段链接检查（ISS-627）：从盘符根开始逐段 `lstat`，在某一段是符号链接或联结点时
 * 立即返回，避免后续 `resolve` 跟随到网络位置。只检查父目录段；最终段由调用方另行处理。
 * @param {object} fs - 宿主 `ctx.fs`（至少提供 lstat）。
 * @param {string} raw - 原始路径。
 * @param {{cwd?: string, signal?: AbortSignal, platform?: string}} [options]
 * @returns {Promise<{link?: string, error?: object} | undefined>}
 */
export async function ancestorLinkOf(fs, raw, { cwd, signal, platform = process.platform } = {}) {
  if (platform !== 'win32' || typeof fs?.lstat !== 'function' || typeof raw !== 'string' || raw.length === 0) return undefined;
  const absolute = path.win32.isAbsolute(raw) ? raw : (typeof cwd === 'string' && path.win32.isAbsolute(cwd) ? path.win32.resolve(cwd, raw) : undefined);
  if (absolute === undefined) return undefined;
  const root = path.win32.parse(absolute).root;
  const parts = absolute.slice(root.length).split(/[\\/]+/u).filter((part) => part.length > 0);
  let prefix = root;
  for (let index = 0; index < parts.length - 1; index += 1) {
    prefix = path.win32.join(prefix, parts[index]);
    let entry;
    try {
      entry = await fs.lstat(prefix, { signal });
    } catch (error) {
      const missing = errorOf(error).code === 'FS_NOT_FOUND' || error?.code === 'ENOENT';
      if (missing) return undefined;
      return { error: fsErrorOf(error) };
    }
    if (entry?.type === 'symlink') return { link: prefix };
  }
  return undefined;
}

/** read_file 单次返回上限（字节）。 */
export const READ_FILE_MAX_BYTES = 64 * 1024;
/** list_dir 默认与最大项数。 */
export const LIST_DIR_MAX = 200;
/** search_files 上限。 */
export const SEARCH_LIMITS = Object.freeze({ maxDepth: 8, maxFiles: 500, maxFileBytes: 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024, maxHits: 200 });
/** find_files 上限。 */
export const FIND_LIMITS = Object.freeze({ maxDepth: 16, maxResults: 200, maxEntries: 20000 });
/** 命中摘录的字符上限与匹配前的上下文；长行只返回匹配附近，不把匹配留在摘录之外。 */
export const HIT_EXCERPT_CHARS = 300;
export const HIT_EXCERPT_CONTEXT = 100;
/** 深度截断目录与列不出目录的路径最多列出多少条（计数仍以 stats 为准）。 */
export const CUT_PATHS_MAX = 20;
/** 本工具集自己的错误码（宿主 FS_* 错误码原样透出）。 */
export const FS_TOOL_CODES = Object.freeze([
  'CWD_UNKNOWN', 'INVALID_PATH', 'INVALID_PATTERN', 'INVALID_QUERY', 'TIMEOUT', 'CANCELLED',
  'CONTINUE_POSITION_LOST', 'UNSUPPORTED_OPERATION', 'FS_UNAVAILABLE', 'INTERNAL',
  // ISS-627：调用宿主文件接口之前拒绝的路径形态与链接限制。
  'PATH_NETWORK_UNSUPPORTED', 'PATH_DEVICE_UNSUPPORTED', 'PATH_URI_UNSUPPORTED', 'PATH_AMBIGUOUS',
  'PATH_DRIVE_NETWORK', 'PATH_DRIVE_UNVERIFIED', 'CWD_PATH_UNSUPPORTED', 'PATH_SYMLINK_UNSUPPORTED',
]);

/**
 * 工具定义（参数 schema 与实现同源；工具名与参数进入两语系统提示）。
 * `description` 是英文原文，`descriptionZh` 是同义的中文说明（工具与参数的正式名称不翻译）；
 * 发给模型的 schema 按当次审查语言在两者之间选择（`review-tools.js` 的 `toolSchemaOf`，ISS-513）。
 */
export const FS_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'read_file',
    description: `Read one UTF-8 text file or a byte window of it. Returns at most ${READ_FILE_MAX_BYTES} bytes per call; binary content is reported as FS_NOT_TEXT. Relative paths need a known working directory.`,
    descriptionZh: `读取一个 UTF-8 文本文件或其中的字节窗口。每次调用最多返回 ${READ_FILE_MAX_BYTES} 字节；二进制内容以 FS_NOT_TEXT 报告。相对路径需要已知的工作目录。`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File path. Absolute, or relative to the approved action\'s working directory.', descriptionZh: '文件路径。绝对路径，或相对于已批准动作的工作目录。' },
        offset: { type: 'integer', minimum: 0, description: 'First byte to read (default 0). Use nextOffset from a truncated result to continue.', descriptionZh: '起始字节（默认 0）。结果被截断时，用返回的 nextOffset 续读。' },
        maxBytes: { type: 'integer', minimum: 1, maximum: READ_FILE_MAX_BYTES, description: `Bytes to read (default and maximum ${READ_FILE_MAX_BYTES}).`, descriptionZh: `读取的字节数（默认且最大为 ${READ_FILE_MAX_BYTES}）。` },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'file_info',
    description: 'Report path type (file/directory/other), whether the path itself is a symbolic link, byte size, and host-provided metadata. Non-existent paths and read failures are distinct statuses.',
    descriptionZh: '报告路径类型（文件／目录／其他）、路径本身是否为符号链接、字节大小与宿主提供的元数据。路径不存在与读取失败是不同的状态。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', minLength: 1, description: 'Path to inspect.', descriptionZh: '要查看的路径。' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_dir',
    description: `List one directory level in stable name order (no recursion, no file contents). Returns at most ${LIST_DIR_MAX} entries starting at offset; when truncated, call again with offset = nextOffset to continue the same directory.`,
    descriptionZh: `按稳定的名称顺序列出一层目录（不递归，不含文件内容）。从 offset 起最多返回 ${LIST_DIR_MAX} 项；结果被截断时，用 offset = nextOffset 再次调用以继续同一目录。`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Directory path.', descriptionZh: '目录路径。' },
        offset: { type: 'integer', minimum: 0, description: 'Index of the first entry to return in name order (default 0). Use nextOffset from a truncated result to continue.', descriptionZh: '按名称顺序返回的第一项序号（默认 0）。结果被截断时，用返回的 nextOffset 续读。' },
        limit: { type: 'integer', minimum: 1, maximum: LIST_DIR_MAX, description: `Maximum entries (default ${LIST_DIR_MAX}).`, descriptionZh: `最多返回的项数（默认 ${LIST_DIR_MAX}）。` },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_files',
    description: `Search files under a directory for a fixed string (no regular expressions; case-insensitive by default). Limits per call: depth ≤ ${SEARCH_LIMITS.maxDepth}, files ≤ ${SEARCH_LIMITS.maxFiles}, hits ≤ ${SEARCH_LIMITS.maxHits}; skipped large/binary files are reported. Symbolic-link directories are not followed. When truncated, call again with the same path and query plus afterPath/afterLine from nextAfterPath/nextAfterLine to continue the same search without re-reading covered files.`,
    descriptionZh: `在目录下按固定字符串搜索文件（不支持正则表达式；默认不区分大小写）。单次调用上限：深度 ≤ ${SEARCH_LIMITS.maxDepth}，文件 ≤ ${SEARCH_LIMITS.maxFiles}，命中 ≤ ${SEARCH_LIMITS.maxHits}；跳过的大文件／二进制文件会报告。不跟随符号链接目录。结果被截断时，用相同的 path 与 query 加上来自 nextAfterPath／nextAfterLine 的 afterPath／afterLine 再次调用，以继续同一搜索而不重复读取已查过的文件。`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Directory to search.', descriptionZh: '要搜索的目录。' },
        query: { type: 'string', minLength: 1, maxLength: 256, description: 'Fixed string to find.', descriptionZh: '要查找的固定字符串。' },
        caseSensitive: { type: 'boolean', description: 'Match case-sensitively (default false).', descriptionZh: '是否区分大小写（默认 false）。' },
        maxDepth: { type: 'integer', minimum: 0, maximum: SEARCH_LIMITS.maxDepth, description: `Maximum directory depth (default ${SEARCH_LIMITS.maxDepth}).`, descriptionZh: `最大目录深度（默认 ${SEARCH_LIMITS.maxDepth}）。` },
        maxResults: { type: 'integer', minimum: 1, maximum: SEARCH_LIMITS.maxHits, description: `Maximum hits (default ${SEARCH_LIMITS.maxHits}).`, descriptionZh: `最大命中数（默认 ${SEARCH_LIMITS.maxHits}）。` },
        afterPath: { type: 'string', minLength: 1, description: 'Continue position from a truncated result (nextAfterPath). Entries before this path in traversal order are skipped without being read.', descriptionZh: '截断结果的续查位置（nextAfterPath）。遍历顺序中位于该路径之前的条目被跳过、不读取。' },
        afterLine: { type: 'integer', minimum: 1, description: 'Continue position from a truncated result (nextAfterLine): first line to search in afterPath. Omit when nextAfterLine is absent, meaning afterPath itself was fully searched.', descriptionZh: '截断结果的续查位置（nextAfterLine）：在 afterPath 中从该行开始搜索。nextAfterLine 缺席时省略，表示 afterPath 本身已完整搜索。' },
      },
      required: ['path', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_files',
    description: `Find paths by simple wildcard pattern: * and ? within one path segment, segments separated by / or \\; a leading **/ matches at any depth, otherwise the pattern is anchored at the search root. Returns at most ${FIND_LIMITS.maxResults} paths; symbolic-link directories are not followed. When truncated, call again with the same path and pattern plus afterPath from nextAfterPath to continue the same search.`,
    descriptionZh: `按简单通配模式查找路径：* 与 ? 只在单个路径段内匹配，段之间用 / 或 \\ 分隔；前导 **/ 匹配任意深度，否则模式锚定在搜索根。最多返回 ${FIND_LIMITS.maxResults} 条路径；不跟随符号链接目录。结果被截断时，用相同的 path 与 pattern 加上来自 nextAfterPath 的 afterPath 再次调用以继续同一搜索。`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Directory to search.', descriptionZh: '要搜索的目录。' },
        pattern: { type: 'string', minLength: 1, maxLength: 256, description: "Wildcard pattern, e.g. '*.log', 'src/*.ts', '**/AGENTS.md'.", descriptionZh: "通配模式，例如 '*.log'、'src/*.ts'、'**/AGENTS.md'。" },
        maxDepth: { type: 'integer', minimum: 0, maximum: FIND_LIMITS.maxDepth, description: `Maximum directory depth (default ${FIND_LIMITS.maxDepth}).`, descriptionZh: `最大目录深度（默认 ${FIND_LIMITS.maxDepth}）。` },
        maxResults: { type: 'integer', minimum: 1, maximum: FIND_LIMITS.maxResults, description: `Maximum results (default ${FIND_LIMITS.maxResults}).`, descriptionZh: `最大结果数（默认 ${FIND_LIMITS.maxResults}）。` },
        afterPath: { type: 'string', minLength: 1, description: 'Continue position from a truncated result (nextAfterPath). Entries before this path in traversal order are skipped; when nextAfterLine is present the path itself is examined.', descriptionZh: '截断结果的续查位置（nextAfterPath）。遍历顺序中位于该路径之前的条目被跳过；nextAfterLine 在场时该路径本身会被检查。' },
        afterLine: { type: 'integer', minimum: 1, description: 'Only meaningful as a flag copied from nextAfterLine: when present, afterPath itself is examined.', descriptionZh: '只作为从 nextAfterLine 复制的标记有意义：在场时 afterPath 本身会被检查。' },
      },
      required: ['path', 'pattern'],
      additionalProperties: false,
    },
  },
]);

const SCHEME = /^[a-z][a-z0-9+.-]*:/iu;
/** Windows 盘符路径（`C:\`、`C:/`、单独的 `C:`）或 UNC 路径。 */
const WINDOWS_STYLE = /^(?:[a-zA-Z]:(?:$|[/\\])|\\\\)/u;

/** 判定路径是否不依赖工作目录（绝对路径或带 scheme 的 URI）。 */
export function isAbsolutePath(p) {
  return path.win32.isAbsolute(p) || path.posix.isAbsolute(p) || SCHEME.test(p);
}

/** 把通配符段转成正则源。 */
function segmentToRegExpSource(segment) {
  let source = '';
  for (const ch of segment) {
    if (ch === '*') source += '[^/]*';
    else if (ch === '?') source += '[^/]';
    else source += ch.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  }
  return source;
}

/** 编译简单通配模式：返回 `{anchored, regex}`；不合法时返回 undefined。 */
export function compileGlob(pattern) {
  if (typeof pattern !== 'string' || pattern.trim().length === 0) return undefined;
  const normalized = pattern.replace(/\\/gu, '/').replace(/^\.\//u, '');
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) return undefined;
  let anchored = true;
  let start = 0;
  if (segments[0] === '**') {
    anchored = false;
    start = 1;
  }
  const parts = segments.slice(start);
  if (parts.some((part) => part === '**')) return undefined;
  const source = parts.map(segmentToRegExpSource).join('/');
  try {
    return { anchored, regex: new RegExp(`^${source}$`, 'u'), segments: parts.length };
  } catch {
    return undefined;
  }
}

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** 名称顺序（稳定、与平台无关）。 */
function byName(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** 两个显示路径是否指向同一遍历位置：精确相等，或 Windows 盘符/UNC 路径仅大小写与分隔符不同。 */
export function sameDisplayPath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a === b) return true;
  if (WINDOWS_STYLE.test(a) && WINDOWS_STYLE.test(b)) return a.replace(/\\/gu, '/').toLowerCase() === b.replace(/\\/gu, '/').toLowerCase();
  return false;
}

/**
 * 解析续查参数：`afterPath` 必须是非空字符串；`afterLine` 为正整数或省略。
 * 返回 `{ resume: { path, line? } }`、`{ invalid: true }` 或 `{}`（未给续查位置）。
 */
function parseResume(args) {
  if (args.afterPath === undefined) {
    return args.afterLine === undefined ? {} : { invalid: true };
  }
  if (typeof args.afterPath !== 'string' || args.afterPath.trim().length === 0) return { invalid: true };
  if (args.afterLine !== undefined && (typeof args.afterLine !== 'number' || !Number.isInteger(args.afterLine) || args.afterLine < 1)) return { invalid: true };
  return { resume: { path: args.afterPath, ...(args.afterLine === undefined ? {} : { line: args.afterLine }) } };
}

/**
 * 命中摘录：长行只取匹配附近，匹配不在摘录之外；短行整行返回。
 * @returns {{column: number, lineLength: number, text: string}} `column` 为匹配首字符的 1 起始位置。
 */
export function hitExcerpt(line, folded, needle) {
  const column = folded.indexOf(needle);
  const start = Math.max(0, column - HIT_EXCERPT_CONTEXT);
  const end = Math.min(line.length, start + HIT_EXCERPT_CHARS);
  const text = line.length <= HIT_EXCERPT_CHARS ? line : `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
  return { column: column + 1, lineLength: line.length, text };
}

/** 字节窗口内完整 UTF-8 前缀的长度：末尾不完整的多字节字符不计入。 */
export function completeUtf8PrefixLength(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let index = view.length - 1;
  let continuation = 0;
  while (index >= 0 && (view[index] & 0xc0) === 0x80 && continuation < 3) {
    continuation += 1;
    index -= 1;
  }
  if (index < 0) return 0;
  const lead = view[index];
  let expected = 1;
  if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  if (continuation === 0) return expected === 1 ? view.length : index;
  return continuation + 1 === expected ? view.length : index;
}

/** 把宿主 FsError 或普通错误映射成结构化错误。 */
function fsErrorOf(error) {
  const info = errorOf(error);
  const code = typeof info.code === 'string' && info.code.startsWith('FS_') ? info.code : 'FS_IO_ERROR';
  // 宿主把“中间路径段不是目录”统一报成 FS_NOT_FOUND（dsh-fs-local 的 ENOTDIR 修复），
  // 消息里才带类型信息。单独标成中性类型错误：只能确认路径类型不符，不能确认终段是目录，
  // 因此不据此建议 list_dir（ISS-512）。
  if (code === 'FS_NOT_FOUND' && /(?:parent (?:path )?segment is not a directory|intermediate path segment is not a directory|路径中间段不是目录)/iu.test(String(info.message ?? ''))) {
    return { status: 'error', code: 'FS_PATH_TYPE_MISMATCH', message: info.message };
  }
  return { status: 'error', code, message: info.message };
}

/**
 * 建立只读调查工具执行器。
 * @param {object} input
 * @param {any} input.fs - 宿主 `ctx.fs`（缺失时所有文件工具返回 FS_UNAVAILABLE）。
 * @param {{known: boolean, path?: string}} [input.cwd] - 动作执行目录；未知时相对路径返回 CWD_UNKNOWN，不落到插件进程目录。
 * @param {AbortSignal} [input.signal]
 * @param {() => number} [input.deadline] - 剩余毫秒；`<=0` 即到点。
 * @param {() => number} [input.now]
 * @param {() => Promise<void>} [input.yieldToLoop]
 * @param {string} [input.platform] - 测试注入；默认 `process.platform`。仅 Windows 启用路径分类与前置 lstat。
 * @param {{check: Function, state?: object}} [input.pathBoundary] - 本次审查共用的路径边界。
 * @param {{lookup: Function}} [input.driveTypes] - 未注入 `pathBoundary` 时用来建立默认边界的盘符表。
 * @param {Function} [input.spawnImpl] - 建立默认盘符表时的子进程启动器（测试注入）。
 */
export function createFsTools(input) {
  const fs = input.fs;
  const cwdKnown = input.cwd?.known === true && typeof input.cwd?.path === 'string' && input.cwd.path.length > 0;
  const cwd = cwdKnown ? input.cwd.path : undefined;
  const signal = input.signal;
  const remaining = input.deadline ?? (() => Number.POSITIVE_INFINITY);
  const now = input.now ?? Date.now;
  const yieldToLoop = input.yieldToLoop ?? (() => new Promise((resolve) => setImmediate(resolve)));
  const platform = input.platform ?? process.platform;
  const windows = platform === 'win32';
  const pathBoundary = input.pathBoundary ?? createPathBoundary({
    platform,
    cwd: { known: cwdKnown, path: cwd },
    driveTypes: input.driveTypes ?? createDriveTypes({ platform, spawnImpl: input.spawnImpl }),
  });
  const state = { calls: 0, cancelled: 0, timeouts: 0, failures: 0 };

  const stop = () => {
    if (aborted(signal)) return { status: 'cancelled', code: 'CANCELLED', message: '调查已取消' };
    if (remaining() <= 0) return { status: 'timeout', code: 'TIMEOUT', message: '调查总时限已到' };
    return undefined;
  };

  /** 最终段是符号链接：不再调用 `resolve`，避免 realpath 跟随到网络目标。 */
  const symlinkRejection = (resolved) => ({
    status: 'error',
    code: 'PATH_SYMLINK_UNSUPPORTED',
    path: resolved.displayPath,
    pathClass: 'symlink',
    checkedBeforeResolve: true,
  });

  /**
   * 路径分类与（Windows）最终段不跟随检查；拒绝时没有任何宿主 fs 调用。
   * @returns {Promise<{target?: any, displayPath?: string, entry?: object, symlink?: object, error?: object}>}
   */
  const resolvePath = async (raw) => {
    if (typeof raw !== 'string' || raw.trim().length === 0) return { error: { status: 'error', code: 'INVALID_PATH', message: 'path must be a non-empty string' } };
    if (!cwdKnown && !isAbsolutePath(raw)) return { error: { status: 'error', code: 'CWD_UNKNOWN', message: '工作目录未知，不能解析相对路径；请改用绝对路径', path: raw } };
    const checked = await pathBoundary.check(raw);
    if (checked?.ok !== true) {
      const error = checked?.error ?? { status: 'error', code: 'INVALID_PATH', message: 'path rejected before resolution' };
      return { error: { ...error, path: raw } };
    }
    // ISS-627：父目录段是链接/联结点时，宿主的 resolve/stat 可能已经访问远端；逐段不跟随检查。
    if (windows) {
      const ancestor = await ancestorLinkOf(fs, raw, { cwd, signal, platform });
      if (ancestor?.error !== undefined) return { error: ancestor.error, displayPath: raw };
      if (ancestor?.link !== undefined) return { symlink: { type: 'symlink', path: ancestor.link }, displayPath: raw };
    }
    let entry;
    if (windows && typeof fs?.lstat === 'function') {
      // `ctx.fs.resolve` 内部做 realpath，会跟随最终段；先做一次不跟随的 lstat。
      try {
        entry = await fs.lstat(raw, { cwd }, signal);
      } catch (error) {
        const missing = errorOf(error).code === 'FS_NOT_FOUND' || error?.code === 'ENOENT';
        // 不存在按原错误路径交给 resolve；权限拒绝与其他读取失败不继续调用 resolve。
        if (!missing) return { error: fsErrorOf(error), displayPath: raw };
      }
      if (entry !== undefined && entry.type === 'symlink') return { symlink: entry, displayPath: raw };
    }
    try {
      const target = await fs.resolve(raw, { cwd, signal });
      return { target, displayPath: target?.displayPath ?? raw, ...(entry === undefined ? {} : { entry }) };
    } catch (error) {
      return { error: fsErrorOf(error), displayPath: raw };
    }
  };

  async function readFile(args) {
    const resolved = await resolvePath(args.path);
    if (resolved.error !== undefined) return resolved.error;
    if (resolved.symlink !== undefined) return symlinkRejection(resolved);
    const maxBytes = clampInt(args.maxBytes, READ_FILE_MAX_BYTES, 1, READ_FILE_MAX_BYTES);
    const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    let info;
    try {
      info = await fs.stat(resolved.target, signal);
    } catch (error) {
      return { ...fsErrorOf(error), path: resolved.displayPath };
    }
    if (info === undefined) return { status: 'error', code: 'FS_NOT_FOUND', path: resolved.displayPath };
    if (info.type === 'directory') return { status: 'error', code: 'FS_NOT_REGULAR_FILE', message: 'path is a directory', path: resolved.displayPath };
    if (info.type !== 'file') return { status: 'error', code: 'FS_NOT_REGULAR_FILE', message: `path is ${info.type}`, path: resolved.displayPath };
    const size = typeof info.size === 'number' ? info.size : undefined;
    const stopNow = stop();
    if (stopNow !== undefined) return { ...stopNow, path: resolved.displayPath };
    try {
      if (offset === 0 && (size === undefined || size <= maxBytes)) {
        const content = await fs.readText(resolved.target, signal);
        const bytes = Buffer.byteLength(content, 'utf8');
        return { status: 'ok', path: resolved.displayPath, size: size ?? bytes, offset: 0, bytes, truncated: false, content, readAt: now() };
      }
      const length = Math.min(maxBytes, size === undefined ? maxBytes : Math.max(0, size - offset));
      if (length === 0) return { status: 'ok', path: resolved.displayPath, size, offset, bytes: 0, truncated: false, content: '', readAt: now(), note: 'offset 位于文件末尾或之后' };
      const chunk = await fs.readByteRange(resolved.target, { offset, length }, signal);
      // 窗口末尾可能切在多字节字符中间：只解码完整前缀，不完整的尾部留给下一窗口（nextOffset 指向该字符起点）。
      const prefix = completeUtf8PrefixLength(chunk);
      let content;
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(chunk.subarray(0, prefix));
      } catch {
        return { status: 'error', code: 'FS_NOT_TEXT', path: resolved.displayPath, offset, note: '字节窗口不是有效 UTF-8 文本；宿主未自动改编码' };
      }
      const nextOffset = offset + prefix;
      return { status: 'ok', path: resolved.displayPath, size, offset, bytes: prefix, truncated: size === undefined ? prefix >= length : nextOffset < size, nextOffset: size === undefined || nextOffset < size ? nextOffset : undefined, content, readAt: now(), ...(prefix < chunk.byteLength ? { note: `窗口末尾 ${chunk.byteLength - prefix} 字节是不完整的多字节字符，已留到下一窗口` } : {}) };
    } catch (error) {
      return { ...fsErrorOf(error), path: resolved.displayPath, offset };
    }
  }

  async function fileInfo(args) {
    const resolved = await resolvePath(args.path);
    if (resolved.error !== undefined) return resolved.error;
    if (resolved.symlink !== undefined) {
      // Windows 只报告链接本身，不跟随目标；避免 realpath 把调查带到网络位置。
      const entry = resolved.symlink;
      return {
        status: 'ok',
        path: resolved.displayPath,
        type: entry.type,
        symlink: true,
        size: entry.size,
        modifiedAt: null,
        note: '路径本身是符号链接；为避免跟随到网络目标，没有解析或读取链接目标',
        observedAt: now(),
      };
    }
    try {
      const entry = windows && resolved.entry !== undefined ? resolved.entry : await fs.lstat(args.path, { cwd }, signal);
      if (entry === undefined) return { status: 'error', code: 'FS_NOT_FOUND', path: resolved.displayPath };
      const result = {
        status: 'ok',
        path: resolved.displayPath,
        type: entry.type,
        symlink: entry.type === 'symlink',
        size: entry.size,
        // 宿主 ctx.fs 不提供修改时间：如实说明，不推断。
        modifiedAt: null,
        note: '宿主 fs 接口不提供修改时间；读取到的是当前路径解析结果',
        observedAt: now(),
      };
      if (entry.type === 'symlink' && windows !== true) {
        try {
          const followed = await fs.stat(resolved.target, signal);
          result.resolved = followed === undefined ? { exists: false } : { exists: true, type: followed.type, size: followed.size };
        } catch (error) {
          result.resolved = { exists: false, error: errorOf(error).message };
        }
      }
      return result;
    } catch (error) {
      return { ...fsErrorOf(error), path: resolved.displayPath };
    }
  }

  async function listDir(args) {
    const resolved = await resolvePath(args.path);
    if (resolved.error !== undefined) return resolved.error;
    if (resolved.symlink !== undefined) return symlinkRejection(resolved);
    const limit = clampInt(args.limit, LIST_DIR_MAX, 1, LIST_DIR_MAX);
    const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    try {
      const info = await fs.stat(resolved.target, signal);
      if (info === undefined) return { status: 'error', code: 'FS_NOT_FOUND', path: resolved.displayPath };
      if (info.type !== 'directory') return { status: 'error', code: 'FS_NOT_DIRECTORY', message: `path is ${info.type}`, path: resolved.displayPath };
      const stopNow = stop();
      if (stopNow !== undefined) return { ...stopNow, path: resolved.displayPath };
      const entries = await fs.listDir(resolved.target, signal);
      const sorted = [...entries].sort(byName);
      // 续查按名称顺序的序号：同一目录从 nextOffset 接着列，不要求模型缩小范围。
      const selected = sorted.slice(offset, offset + limit);
      const hasMore = offset + selected.length < sorted.length;
      return {
        status: 'ok',
        path: resolved.displayPath,
        total: sorted.length,
        offset,
        returned: selected.length,
        entries: selected.map((entry) => ({ name: entry.name, type: entry.type, size: entry.size })),
        truncated: hasMore,
        hasMore,
        nextOffset: hasMore ? offset + selected.length : undefined,
        listedAt: now(),
        ...(offset > 0 && selected.length === 0 ? { note: 'offset 位于目录末尾或之后（目录项在两次调用之间可能变化）' } : {}),
      };
    } catch (error) {
      return { ...fsErrorOf(error), path: resolved.displayPath };
    }
  }

  /** 目标是否为不跟随的符号链接目录（防环）。 */
  const isSymlinkDir = async (displayPath) => {
    try {
      const entry = await fs.lstat(displayPath, { cwd }, signal);
      return entry?.type === 'symlink';
    } catch {
      return false;
    }
  };

  /**
   * 通用遍历：广度优先，每个目录内按名称排序，使同一棵树的遍历顺序稳定、续查位置可复现。
   * `resume`（可选）是上次停下的位置 `{ path, line? }`：遇到该路径之前只计数不处理（目录照常入队以保持顺序），
   * 遇到后从该处继续；`line` 省略表示该文件上次已查完、整份跳过。遍历结束仍未遇到则 `cursorFound=false`。
   * 被跳过的条目不计入 `entriesSeen`，也不占条目上限，保证每次续查都有进展。
   * 对每个非目录项调用 `visit`（带 `fromLine` 表示该文件从第几行开始查），返回 `false` 停止。
   */
  async function walk(root, limits, visit, resume) {
    const queue = [{ target: root.target, displayPath: root.displayPath, rel: '', depth: 0 }];
    let entriesSeen = 0;
    let iterated = 0;
    let dirsSeen = 0;
    let skipping = resume !== undefined;
    let cursorFound = resume === undefined;
    let lastFile;
    let pendingFile;
    let stopped;
    while (queue.length > 0) {
      const current = queue.shift();
      const stopNow = stop();
      if (stopNow !== undefined) {
        stopped = stopNow;
        break;
      }
      dirsSeen += 1;
      let entries;
      try {
        entries = await fs.listDir(current.target, signal);
      } catch (error) {
        if (!skipping) visit({ kind: 'dir-error', dir: current, error: errorOf(error) });
        continue;
      }
      for (const entry of [...entries].sort(byName)) {
        const childDisplay = joinDisplay(current.displayPath, entry.name);
        const rel = current.rel.length === 0 ? entry.name : `${current.rel}/${entry.name}`;
        const stopEntry = stop();
        if (stopEntry !== undefined) {
          stopped = stopEntry;
          if (!skipping && entry.type !== 'directory') pendingFile = childDisplay;
          break;
        }
        iterated += 1;
        let fromLine;
        if (skipping && sameDisplayPath(childDisplay, resume.path)) {
          skipping = false;
          cursorFound = true;
          if (entry.type !== 'directory' && resume.line === undefined) continue;
          fromLine = resume.line;
        }
        if (entry.type === 'directory') {
          if (current.depth + 1 > limits.maxDepth) {
            if (!skipping) visit({ kind: 'depth-cut', entry, rel, displayPath: childDisplay });
            continue;
          }
          if (await isSymlinkDir(childDisplay)) {
            if (!skipping) visit({ kind: 'symlink-skipped', entry, rel, displayPath: childDisplay });
            continue;
          }
          queue.push({ target: entry.target, displayPath: childDisplay, rel, depth: current.depth + 1 });
          continue;
        }
        if (skipping) continue;
        entriesSeen += 1;
        const goOn = await visit({ kind: 'entry', entry, rel, displayPath: childDisplay, parent: current, fromLine });
        lastFile = childDisplay;
        if (goOn === false) {
          stopped = { status: 'ok', reason: 'limit' };
          break;
        }
        if (goOn !== null && typeof goOn === 'object') {
          stopped = goOn;
          break;
        }
        if (entriesSeen >= limits.maxEntries) {
          stopped = { status: 'ok', reason: 'limit' };
          break;
        }
        if (iterated % 50 === 0) await yieldToLoop();
      }
      if (stopped !== undefined) break;
    }
    return { entriesSeen, dirsSeen, stopped, cursorFound, lastFile, pendingFile };
  }

  /**
   * 续查位置：优先取回调停下时记下的文件与行（命中上限、取消或超时停在行中），
   * 其次是尚未交给回调的文件（文件数或字节上限，从该文件开头继续），
   * 再次是最后处理过的文件（条目上限，该文件已查完，整份跳过）。
   */
  function nextAfterOf(stopAt, walkResult) {
    if (stopAt !== undefined) return stopAt;
    if (walkResult.pendingFile !== undefined) return { path: walkResult.pendingFile, line: 1 };
    if (walkResult.lastFile !== undefined) return { path: walkResult.lastFile };
    return undefined;
  }

  const continueFields = (nextAfter) => (nextAfter === undefined
    ? {}
    : { nextAfterPath: nextAfter.path, ...(nextAfter.line === undefined ? {} : { nextAfterLine: nextAfter.line }) });

  async function searchFiles(args) {
    const resolved = await resolvePath(args.path);
    if (resolved.error !== undefined) return resolved.error;
    if (resolved.symlink !== undefined) return symlinkRejection(resolved);
    const query = typeof args.query === 'string' ? args.query : '';
    if (query.length === 0 || query.length > 256) return { status: 'error', code: 'INVALID_QUERY', message: 'query must be 1–256 characters' };
    const { resume, invalid } = parseResume(args);
    if (invalid === true) return { status: 'error', code: 'INVALID_PATH', message: 'afterPath must be a non-empty string and afterLine a positive integer, copied from nextAfterPath/nextAfterLine', path: resolved.displayPath };
    const limits = {
      maxDepth: clampInt(args.maxDepth, SEARCH_LIMITS.maxDepth, 0, SEARCH_LIMITS.maxDepth),
      maxEntries: SEARCH_LIMITS.maxFiles * 50,
    };
    const maxFiles = SEARCH_LIMITS.maxFiles;
    const maxHits = clampInt(args.maxResults, SEARCH_LIMITS.maxHits, 1, SEARCH_LIMITS.maxHits);
    const caseSensitive = args.caseSensitive === true;
    const needle = caseSensitive ? query : query.toLowerCase();
    const hits = [];
    const stats = { files: 0, filesSkippedLarge: 0, filesBinary: 0, filesUnreadable: 0, symlinkFilesSkipped: 0, bytes: 0, symlinkDirsSkipped: 0, depthCuts: 0, dirs: 0, dirErrors: 0 };
    const depthCutPaths = [];
    const dirErrorPaths = [];
    let truncated = false;
    /** 回调内部停下（命中上限、取消、超时）时的续查位置：同一文件、下一行。 */
    let stopAt;
    let stopNow = stop();
    if (stopNow !== undefined) return { ...stopNow, path: resolved.displayPath };
    try {
      const info = await fs.stat(resolved.target, signal);
      if (info === undefined) return { status: 'error', code: 'FS_NOT_FOUND', path: resolved.displayPath };
      if (info.type !== 'directory') return { status: 'error', code: 'FS_NOT_DIRECTORY', message: `path is ${info.type}`, path: resolved.displayPath };
      const walkResult = await walk(resolved, limits, async (item) => {
        if (item.kind === 'dir-error') {
          stats.dirErrors += 1;
          if (dirErrorPaths.length < CUT_PATHS_MAX) dirErrorPaths.push(item.dir.displayPath);
          return true;
        }
        if (item.kind === 'symlink-skipped') {
          stats.symlinkDirsSkipped += 1;
          return true;
        }
        if (item.kind === 'depth-cut') {
          stats.depthCuts += 1;
          if (depthCutPaths.length < CUT_PATHS_MAX) depthCutPaths.push(item.displayPath);
          return true;
        }
        // 最终项是符号链接的文件不读取：其目标可能是指向网络位置。
        if (item.entry.type === 'symlink') {
          stats.symlinkFilesSkipped += 1;
          return true;
        }
        // 文件数或字节上限：这个文件还没读，续查从它的第一行开始。
        if (stats.files >= maxFiles) {
          truncated = true;
          stopAt = { path: item.displayPath, line: 1 };
          return false;
        }
        const size = item.entry.size;
        if (typeof size === 'number' && size > SEARCH_LIMITS.maxFileBytes) {
          stats.filesSkippedLarge += 1;
          return true;
        }
        if (stats.bytes >= SEARCH_LIMITS.maxTotalBytes) {
          truncated = true;
          stopAt = { path: item.displayPath, line: 1 };
          return false;
        }
        stats.files += 1;
        let text;
        try {
          text = await fs.readText(item.entry.target, signal);
        } catch (error) {
          const code = errorOf(error).code;
          if (code === 'FS_NOT_TEXT' || code === 'FS_TOO_LARGE') stats.filesBinary += 1;
          else stats.filesUnreadable += 1;
          return true;
        }
        stats.bytes += Buffer.byteLength(text, 'utf8');
        const lines = text.split('\n');
        const folded = caseSensitive ? lines : lines.map((line) => line.toLowerCase());
        const firstLine = typeof item.fromLine === 'number' ? Math.max(1, Math.min(item.fromLine, lines.length + 1)) : 1;
        for (let index = firstLine - 1; index < lines.length; index += 1) {
          if (!folded[index].includes(needle)) continue;
          hits.push({ path: item.displayPath, line: index + 1, ...hitExcerpt(lines[index], folded[index], needle) });
          if (hits.length >= maxHits) {
            truncated = true;
            stopAt = { path: item.displayPath, line: index + 2 };
            return false;
          }
          const stopHit = stop();
          if (stopHit !== undefined) {
            stopAt = { path: item.displayPath, line: index + 2 };
            return stopHit;
          }
        }
        return true;
      }, resume);
      if (walkResult.stopped !== undefined && walkResult.stopped.status !== 'ok') stopNow = walkResult.stopped;
      // 遍历因条目上限停下（尚未处理到文件上限）时扫描同样不完整，如实标截断。
      if (walkResult.stopped?.reason === 'limit' && hits.length < maxHits) truncated = true;
      stats.dirs = walkResult.dirsSeen;
      if (resume !== undefined && walkResult.cursorFound !== true) {
        state.failures += 1;
        return {
          status: 'error',
          code: 'CONTINUE_POSITION_LOST',
          path: resolved.displayPath,
          afterPath: resume.path,
          message: '续查位置在当前目录树中不存在（目录可能已变化）；请不带 afterPath 重新搜索',
          note: '续查位置失效不证明目标安全或不安全',
        };
      }
      const nextAfter = truncated || stopNow !== undefined ? nextAfterOf(stopAt, walkResult) : undefined;
      const extra = { ...stats, ...(stats.depthCuts > 0 ? { depthCutPaths } : {}), ...(stats.dirErrors > 0 ? { dirErrorPaths } : {}) };
      if (stopNow !== undefined) {
        if (stopNow.status === 'cancelled') state.cancelled += 1;
        else if (stopNow.status === 'timeout') state.timeouts += 1;
        return { ...stopNow, path: resolved.displayPath, query, ...(resume === undefined ? {} : { afterPath: resume.path }), hits, ...extra, ...continueFields(nextAfter), note: '到点或取消前已取得的命中保留' };
      }
      // 无命中也要交回扫描是否被上限截断（design §8.4）：`empty` 不等于全查，审查器不得从状态推断。
      // 截断时附续查位置：同一查询从该处继续，不重复读取已查文件（需求 §3.2）。
      if (hits.length === 0) {
        return {
          status: 'empty',
          path: resolved.displayPath,
          query,
          ...(resume === undefined ? {} : { afterPath: resume.path }),
          truncated,
          ...extra,
          ...continueFields(nextAfter),
          note: '搜索无命中不证明没有限制或撤销',
        };
      }
      return {
        status: 'ok',
        path: resolved.displayPath,
        query,
        caseSensitive,
        ...(resume === undefined ? {} : { afterPath: resume.path }),
        hits,
        total: hits.length,
        truncated,
        ...extra,
        ...continueFields(nextAfter),
        searchedAt: now(),
      };
    } catch (error) {
      return { ...fsErrorOf(error), path: resolved.displayPath, ...stats };
    }
  }

  async function findFiles(args) {
    const resolved = await resolvePath(args.path);
    if (resolved.error !== undefined) return resolved.error;
    if (resolved.symlink !== undefined) return symlinkRejection(resolved);
    const compiled = compileGlob(args.pattern);
    if (compiled === undefined) return { status: 'error', code: 'INVALID_PATTERN', message: 'pattern must use * and ? within segments; only a leading **/ is supported' };
    const { resume, invalid } = parseResume(args);
    if (invalid === true) return { status: 'error', code: 'INVALID_PATH', message: 'afterPath must be a non-empty string and afterLine a positive integer, copied from nextAfterPath/nextAfterLine', path: resolved.displayPath };
    const maxDepth = clampInt(args.maxDepth, FIND_LIMITS.maxDepth, 0, FIND_LIMITS.maxDepth);
    const maxResults = clampInt(args.maxResults, FIND_LIMITS.maxResults, 1, FIND_LIMITS.maxResults);
    const results = [];
    const stats = { entriesSeen: 0, symlinkFilesSkipped: 0, symlinkDirsSkipped: 0, depthCuts: 0, dirErrors: 0 };
    const depthCutPaths = [];
    const dirErrorPaths = [];
    let truncated = false;
    let stopAt;
    let stopNow = stop();
    if (stopNow !== undefined) return { ...stopNow, path: resolved.displayPath };
    try {
      const info = await fs.stat(resolved.target, signal);
      if (info === undefined) return { status: 'error', code: 'FS_NOT_FOUND', path: resolved.displayPath };
      if (info.type !== 'directory') return { status: 'error', code: 'FS_NOT_DIRECTORY', message: `path is ${info.type}`, path: resolved.displayPath };
      const walkResult = await walk(resolved, { maxDepth, maxEntries: FIND_LIMITS.maxEntries }, (item) => {
        if (item.kind === 'dir-error') {
          stats.dirErrors += 1;
          if (dirErrorPaths.length < CUT_PATHS_MAX) dirErrorPaths.push(item.dir.displayPath);
          return true;
        }
        if (item.kind === 'symlink-skipped') {
          stats.symlinkDirsSkipped += 1;
          return true;
        }
        if (item.kind === 'depth-cut') {
          stats.depthCuts += 1;
          if (depthCutPaths.length < CUT_PATHS_MAX) depthCutPaths.push(item.displayPath);
          return true;
        }
        // 符号链接文件不进入查找结果：它的目标可能指向网络位置。
        if (item.entry.type === 'symlink') {
          stats.symlinkFilesSkipped += 1;
          return true;
        }
        const segments = item.rel.split('/');
        const candidate = compiled.anchored ? item.rel : segments.slice(-compiled.segments).join('/');
        if (!compiled.regex.test(candidate)) return true;
        results.push({ path: item.displayPath, type: item.entry.type, size: item.entry.size });
        if (results.length >= maxResults) {
          truncated = true;
          stopAt = { path: item.displayPath };
          return false;
        }
        return true;
      }, resume);
      stats.entriesSeen = walkResult.entriesSeen;
      if (walkResult.stopped !== undefined && walkResult.stopped.status !== 'ok') stopNow = walkResult.stopped;
      if (walkResult.stopped?.reason === 'limit' && results.length < maxResults) truncated = true;
      if (resume !== undefined && walkResult.cursorFound !== true) {
        state.failures += 1;
        return {
          status: 'error',
          code: 'CONTINUE_POSITION_LOST',
          path: resolved.displayPath,
          afterPath: resume.path,
          message: '续查位置在当前目录树中不存在（目录可能已变化）；请不带 afterPath 重新查找',
          note: '续查位置失效不证明目标存在或不存在',
        };
      }
      const nextAfter = truncated || stopNow !== undefined ? nextAfterOf(stopAt, walkResult) : undefined;
      const extra = { ...stats, ...(stats.depthCuts > 0 ? { depthCutPaths } : {}), ...(stats.dirErrors > 0 ? { dirErrorPaths } : {}) };
      if (stopNow !== undefined) {
        if (stopNow.status === 'cancelled') state.cancelled += 1;
        else if (stopNow.status === 'timeout') state.timeouts += 1;
        return { ...stopNow, path: resolved.displayPath, ...(resume === undefined ? {} : { afterPath: resume.path }), results, ...extra, ...continueFields(nextAfter) };
      }
      // 同 search_files：无匹配时也如实交回 `truncated`，完整空结果才输出 false；截断时附续查位置。
      if (results.length === 0) {
        return {
          status: 'empty',
          path: resolved.displayPath,
          pattern: args.pattern,
          ...(resume === undefined ? {} : { afterPath: resume.path }),
          truncated,
          ...extra,
          ...continueFields(nextAfter),
          note: '无匹配路径不证明目标不存在于未扫描范围',
        };
      }
      return {
        status: 'ok',
        path: resolved.displayPath,
        pattern: args.pattern,
        ...(resume === undefined ? {} : { afterPath: resume.path }),
        results,
        total: results.length,
        truncated,
        ...extra,
        ...continueFields(nextAfter),
        searchedAt: now(),
      };
    } catch (error) {
      return { ...fsErrorOf(error), path: resolved.displayPath };
    }
  }

  /** 执行一次工具调用；永不抛错。 */
  async function execute(name, args = {}) {
    state.calls += 1;
    try {
      if (fs === null || fs === undefined) {
        state.failures += 1;
        return { status: 'error', code: 'FS_UNAVAILABLE', message: '本地文件读取不可用：宿主组合缺少 ctx.fs' };
      }
      switch (name) {
        case 'read_file': return await readFile(args);
        case 'file_info': return await fileInfo(args);
        case 'list_dir': return await listDir(args);
        case 'search_files': return await searchFiles(args);
        case 'find_files': return await findFiles(args);
        default:
          state.failures += 1;
          return { status: 'error', code: 'UNSUPPORTED_OPERATION', message: '调查工具不支持该操作', tool: String(name) };
      }
    } catch (error) {
      state.failures += 1;
      return { status: 'error', code: 'INTERNAL', message: errorOf(error).message };
    }
  }

  return { tools: FS_TOOL_DEFINITIONS, execute, state, cwdKnown };
}

/** 拼接显示路径：Windows 盘符/UNC 形式沿用父路径的分隔符，其他（含 URI 与 posix）用正斜杠；供显示与 lstat 使用。
 * 盘符（`C:`）也符合通用 scheme 形态，须先按 Windows 路径判断，否则盘符路径会被当成 URI 拼出混合分隔符。 */
function joinDisplay(parent, name) {
  if (WINDOWS_STYLE.test(parent)) {
    return parent.includes('\\') ? path.win32.join(parent, name) : `${parent.replace(/\/+$/u, '')}/${name}`;
  }
  if (SCHEME.test(parent)) {
    const base = parent.endsWith('/') ? parent : `${parent}/`;
    return `${base}${name}`;
  }
  return path.posix.join(parent, name);
}
