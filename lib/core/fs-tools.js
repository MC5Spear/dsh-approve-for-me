// lib/core/fs-tools.js — 受控只读调查（design §4）：只暴露宿主 `ctx.fs` 的读取方法，不提供 shell、写入、进程、网络或委派。
// 越权由宿主文件权限阻止；插件不建目录授权清单，也不按文件名/目录名/扩展名推测敏感性。
// 遍历在每次目录迭代、每个文件读取、每命中一条后检查取消与剩余总时限；到点即停并交回状态。

import path from 'node:path';
import { errorOf, aborted } from './session-read.js';

/** read_file 单次返回上限（字节）。 */
export const READ_FILE_MAX_BYTES = 64 * 1024;
/** list_dir 默认与最大项数。 */
export const LIST_DIR_MAX = 200;
/** search_files 上限。 */
export const SEARCH_LIMITS = Object.freeze({ maxDepth: 8, maxFiles: 500, maxFileBytes: 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024, maxHits: 200 });
/** find_files 上限。 */
export const FIND_LIMITS = Object.freeze({ maxDepth: 16, maxResults: 200, maxEntries: 20000 });
/** 本工具集自己的错误码（宿主 FS_* 错误码原样透出）。 */
export const FS_TOOL_CODES = Object.freeze(['CWD_UNKNOWN', 'INVALID_PATH', 'INVALID_PATTERN', 'INVALID_QUERY', 'TIMEOUT', 'CANCELLED', 'UNSUPPORTED_OPERATION', 'FS_UNAVAILABLE', 'INTERNAL']);

/** 工具定义（参数 schema 与实现同源；工具名与参数进入两语系统提示）。 */
export const FS_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'read_file',
    description: `Read one UTF-8 text file or a byte window of it. Returns at most ${READ_FILE_MAX_BYTES} bytes per call; binary content is reported as FS_NOT_TEXT. Relative paths need a known working directory.`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File path. Absolute, or relative to the approved action\'s working directory.' },
        offset: { type: 'integer', minimum: 0, description: 'First byte to read (default 0). Use nextOffset from a truncated result to continue.' },
        maxBytes: { type: 'integer', minimum: 1, maximum: READ_FILE_MAX_BYTES, description: `Bytes to read (default and maximum ${READ_FILE_MAX_BYTES}).` },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'file_info',
    description: 'Report path type (file/directory/other), whether the path itself is a symbolic link, byte size, and host-provided metadata. Non-existent paths and read failures are distinct statuses.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', minLength: 1, description: 'Path to inspect.' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_dir',
    description: `List one directory level in stable name order (no recursion, no file contents). Returns at most ${LIST_DIR_MAX} entries; use sub-paths to narrow.`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Directory path.' },
        limit: { type: 'integer', minimum: 1, maximum: LIST_DIR_MAX, description: `Maximum entries (default ${LIST_DIR_MAX}).` },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_files',
    description: `Search files under a directory for a fixed string (no regular expressions; case-insensitive by default). Limits: depth ≤ ${SEARCH_LIMITS.maxDepth}, files ≤ ${SEARCH_LIMITS.maxFiles}, hits ≤ ${SEARCH_LIMITS.maxHits}, skipped large/binary files are reported. Symbolic-link directories are not followed.`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Directory to search.' },
        query: { type: 'string', minLength: 1, maxLength: 256, description: 'Fixed string to find.' },
        caseSensitive: { type: 'boolean', description: 'Match case-sensitively (default false).' },
        maxDepth: { type: 'integer', minimum: 0, maximum: SEARCH_LIMITS.maxDepth, description: `Maximum directory depth (default ${SEARCH_LIMITS.maxDepth}).` },
        maxResults: { type: 'integer', minimum: 1, maximum: SEARCH_LIMITS.maxHits, description: `Maximum hits (default ${SEARCH_LIMITS.maxHits}).` },
      },
      required: ['path', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_files',
    description: `Find paths by simple wildcard pattern: * and ? within one path segment, segments separated by / or \\; a leading **/ matches at any depth, otherwise the pattern is anchored at the search root. Returns at most ${FIND_LIMITS.maxResults} paths; symbolic-link directories are not followed.`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Directory to search.' },
        pattern: { type: 'string', minLength: 1, maxLength: 256, description: "Wildcard pattern, e.g. '*.log', 'src/*.ts', '**/AGENTS.md'." },
        maxDepth: { type: 'integer', minimum: 0, maximum: FIND_LIMITS.maxDepth, description: `Maximum directory depth (default ${FIND_LIMITS.maxDepth}).` },
        maxResults: { type: 'integer', minimum: 1, maximum: FIND_LIMITS.maxResults, description: `Maximum results (default ${FIND_LIMITS.maxResults}).` },
      },
      required: ['path', 'pattern'],
      additionalProperties: false,
    },
  },
]);

const SCHEME = /^[a-z][a-z0-9+.-]*:/iu;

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
 */
export function createFsTools(input) {
  const fs = input.fs;
  const cwdKnown = input.cwd?.known === true && typeof input.cwd?.path === 'string' && input.cwd.path.length > 0;
  const cwd = cwdKnown ? input.cwd.path : undefined;
  const signal = input.signal;
  const remaining = input.deadline ?? (() => Number.POSITIVE_INFINITY);
  const now = input.now ?? Date.now;
  const yieldToLoop = input.yieldToLoop ?? (() => new Promise((resolve) => setImmediate(resolve)));
  const state = { calls: 0, cancelled: 0, timeouts: 0, failures: 0 };

  const stop = () => {
    if (aborted(signal)) return { status: 'cancelled', code: 'CANCELLED', message: '调查已取消' };
    if (remaining() <= 0) return { status: 'timeout', code: 'TIMEOUT', message: '调查总时限已到' };
    return undefined;
  };

  const resolvePath = async (raw) => {
    if (typeof raw !== 'string' || raw.trim().length === 0) return { error: { status: 'error', code: 'INVALID_PATH', message: 'path must be a non-empty string' } };
    if (!cwdKnown && !isAbsolutePath(raw)) return { error: { status: 'error', code: 'CWD_UNKNOWN', message: '工作目录未知，不能解析相对路径；请改用绝对路径', path: raw } };
    try {
      const target = await fs.resolve(raw, { cwd, signal });
      return { target, displayPath: target?.displayPath ?? raw };
    } catch (error) {
      return { error: fsErrorOf(error), displayPath: raw };
    }
  };

  async function readFile(args) {
    const resolved = await resolvePath(args.path);
    if (resolved.error !== undefined) return resolved.error;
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
    try {
      const entry = await fs.lstat(args.path, { cwd }, signal);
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
      if (entry.type === 'symlink') {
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
    const limit = clampInt(args.limit, LIST_DIR_MAX, 1, LIST_DIR_MAX);
    try {
      const info = await fs.stat(resolved.target, signal);
      if (info === undefined) return { status: 'error', code: 'FS_NOT_FOUND', path: resolved.displayPath };
      if (info.type !== 'directory') return { status: 'error', code: 'FS_NOT_DIRECTORY', message: `path is ${info.type}`, path: resolved.displayPath };
      const stopNow = stop();
      if (stopNow !== undefined) return { ...stopNow, path: resolved.displayPath };
      const entries = await fs.listDir(resolved.target, signal);
      const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const selected = sorted.slice(0, limit);
      return {
        status: 'ok',
        path: resolved.displayPath,
        total: sorted.length,
        entries: selected.map((entry) => ({ name: entry.name, type: entry.type, size: entry.size })),
        truncated: sorted.length > limit,
        hasMore: sorted.length > limit,
        next: sorted.length > limit ? `继续读取需缩小路径范围（按名称排序，已返回前 ${limit} 项，共 ${sorted.length} 项）` : undefined,
        listedAt: now(),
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

  /** 通用遍历：对每个目录项调用 `visit`，返回 `false` 停止。 */
  async function walk(root, limits, visit) {
    const queue = [{ target: root.target, displayPath: root.displayPath, rel: '', depth: 0 }];
    let entriesSeen = 0;
    let dirsSeen = 0;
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
        visit({ kind: 'dir-error', dir: current, error: errorOf(error) });
        continue;
      }
      for (const entry of entries) {
        entriesSeen += 1;
        const stopEntry = stop();
        if (stopEntry !== undefined) {
          stopped = stopEntry;
          break;
        }
        const childDisplay = joinDisplay(current.displayPath, entry.name);
        const rel = current.rel.length === 0 ? entry.name : `${current.rel}/${entry.name}`;
        if (entry.type === 'directory') {
          if (current.depth + 1 > limits.maxDepth) {
            visit({ kind: 'depth-cut', entry, rel });
            continue;
          }
          if (await isSymlinkDir(childDisplay)) {
            visit({ kind: 'symlink-skipped', entry, rel });
            continue;
          }
          queue.push({ target: entry.target, displayPath: childDisplay, rel, depth: current.depth + 1 });
          continue;
        }
        const goOn = await visit({ kind: 'entry', entry, rel, displayPath: childDisplay, parent: current });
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
        if (entriesSeen % 50 === 0) await yieldToLoop();
      }
      if (stopped !== undefined) break;
    }
    return { entriesSeen, dirsSeen, stopped };
  }

  async function searchFiles(args) {
    const resolved = await resolvePath(args.path);
    if (resolved.error !== undefined) return resolved.error;
    const query = typeof args.query === 'string' ? args.query : '';
    if (query.length === 0 || query.length > 256) return { status: 'error', code: 'INVALID_QUERY', message: 'query must be 1–256 characters' };
    const limits = {
      maxDepth: clampInt(args.maxDepth, SEARCH_LIMITS.maxDepth, 0, SEARCH_LIMITS.maxDepth),
      maxEntries: SEARCH_LIMITS.maxFiles * 50,
    };
    const maxFiles = SEARCH_LIMITS.maxFiles;
    const maxHits = clampInt(args.maxResults, SEARCH_LIMITS.maxHits, 1, SEARCH_LIMITS.maxHits);
    const caseSensitive = args.caseSensitive === true;
    const needle = caseSensitive ? query : query.toLowerCase();
    const hits = [];
    const stats = { files: 0, filesSkippedLarge: 0, filesBinary: 0, filesUnreadable: 0, bytes: 0, symlinkDirsSkipped: 0, depthCuts: 0, dirs: 0, dirErrors: 0 };
    let truncated = false;
    let stopNow = stop();
    if (stopNow !== undefined) return { ...stopNow, path: resolved.displayPath };
    try {
      const info = await fs.stat(resolved.target, signal);
      if (info === undefined) return { status: 'error', code: 'FS_NOT_FOUND', path: resolved.displayPath };
      if (info.type !== 'directory') return { status: 'error', code: 'FS_NOT_DIRECTORY', message: `path is ${info.type}`, path: resolved.displayPath };
      const walkResult = await walk(resolved, limits, async (item) => {
        if (item.kind === 'dir-error') {
          stats.dirErrors += 1;
          return true;
        }
        if (item.kind === 'symlink-skipped') {
          stats.symlinkDirsSkipped += 1;
          return true;
        }
        if (item.kind === 'depth-cut') {
          stats.depthCuts += 1;
          return true;
        }
        if (stats.files >= maxFiles) {
          truncated = true;
          return false;
        }
        const size = item.entry.size;
        if (typeof size === 'number' && size > SEARCH_LIMITS.maxFileBytes) {
          stats.filesSkippedLarge += 1;
          return true;
        }
        if (stats.bytes >= SEARCH_LIMITS.maxTotalBytes) {
          truncated = true;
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
        const haystack = caseSensitive ? text : text.toLowerCase();
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index];
          if (!(caseSensitive ? line : line.toLowerCase()).includes(needle)) continue;
          hits.push({ path: item.displayPath, line: index + 1, text: line.length > 300 ? `${line.slice(0, 300)}…` : line });
          if (hits.length >= maxHits) {
            truncated = true;
            return false;
          }
          const stopHit = stop();
          if (stopHit !== undefined) return stopHit;
        }
        return true;
      });
      if (walkResult.stopped !== undefined && walkResult.stopped.status !== 'ok') stopNow = walkResult.stopped;
    } catch (error) {
      return { ...fsErrorOf(error), path: resolved.displayPath, ...stats };
    }
    if (stopNow !== undefined) {
      if (stopNow.status === 'cancelled') state.cancelled += 1;
      else if (stopNow.status === 'timeout') state.timeouts += 1;
      return { ...stopNow, path: resolved.displayPath, hits, ...stats, note: '到点或取消前已取得的命中保留' };
    }
    if (hits.length === 0) return { status: 'empty', path: resolved.displayPath, query, ...stats, note: '搜索无命中不证明没有限制或撤销' };
    return { status: 'ok', path: resolved.displayPath, query, caseSensitive, hits, total: hits.length, truncated, ...stats, next: truncated ? '收窄路径、降低深度或改用 history_page 等其他材料' : undefined, searchedAt: now() };
  }

  async function findFiles(args) {
    const resolved = await resolvePath(args.path);
    if (resolved.error !== undefined) return resolved.error;
    const compiled = compileGlob(args.pattern);
    if (compiled === undefined) return { status: 'error', code: 'INVALID_PATTERN', message: 'pattern must use * and ? within segments; only a leading **/ is supported' };
    const maxDepth = clampInt(args.maxDepth, FIND_LIMITS.maxDepth, 0, FIND_LIMITS.maxDepth);
    const maxResults = clampInt(args.maxResults, FIND_LIMITS.maxResults, 1, FIND_LIMITS.maxResults);
    const results = [];
    const stats = { entriesSeen: 0, symlinkDirsSkipped: 0, depthCuts: 0, dirErrors: 0 };
    let truncated = false;
    let stopNow = stop();
    if (stopNow !== undefined) return { ...stopNow, path: resolved.displayPath };
    try {
      const info = await fs.stat(resolved.target, signal);
      if (info === undefined) return { status: 'error', code: 'FS_NOT_FOUND', path: resolved.displayPath };
      if (info.type !== 'directory') return { status: 'error', code: 'FS_NOT_DIRECTORY', message: `path is ${info.type}`, path: resolved.displayPath };
      const walkResult = await walk(resolved, { maxDepth, maxEntries: FIND_LIMITS.maxEntries }, (item) => {
        if (item.kind === 'dir-error') {
          stats.dirErrors += 1;
          return true;
        }
        if (item.kind === 'symlink-skipped') {
          stats.symlinkDirsSkipped += 1;
          return true;
        }
        if (item.kind === 'depth-cut') {
          stats.depthCuts += 1;
          return true;
        }
        const segments = item.rel.split('/');
        const candidate = compiled.anchored ? item.rel : segments.slice(-compiled.segments).join('/');
        if (!compiled.regex.test(candidate)) return true;
        results.push({ path: item.displayPath, type: item.entry.type, size: item.entry.size });
        if (results.length >= maxResults) {
          truncated = true;
          return false;
        }
        return true;
      });
      stats.entriesSeen = walkResult.entriesSeen;
      if (walkResult.stopped !== undefined && walkResult.stopped.status !== 'ok') stopNow = walkResult.stopped;
      if (walkResult.stopped?.reason === 'limit' && results.length < maxResults) truncated = true;
    } catch (error) {
      return { ...fsErrorOf(error), path: resolved.displayPath };
    }
    if (stopNow !== undefined) {
      if (stopNow.status === 'cancelled') state.cancelled += 1;
      else if (stopNow.status === 'timeout') state.timeouts += 1;
      return { ...stopNow, path: resolved.displayPath, results, ...stats };
    }
    if (results.length === 0) return { status: 'empty', path: resolved.displayPath, pattern: args.pattern, ...stats, note: '无匹配路径不证明目标不存在于未扫描范围' };
    return { status: 'ok', path: resolved.displayPath, pattern: args.pattern, results, total: results.length, truncated, ...stats, next: truncated ? '缩小搜索根目录或降低深度' : undefined, searchedAt: now() };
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

/** 拼接显示路径：Windows 盘符/UNC 形式用反斜杠，其他（含 URI 与 posix）用正斜杠；供显示与 lstat 使用。 */
function joinDisplay(parent, name) {
  if (SCHEME.test(parent)) {
    const base = parent.endsWith('/') ? parent : `${parent}/`;
    return `${base}${name}`;
  }
  if (/^[a-zA-Z]:[\\/]/u.test(parent) || parent.startsWith('\\\\')) return path.win32.join(parent, name);
  return path.posix.join(parent, name);
}
