// lib/core/fs-tools.js — 受控只读调查（design §4）：只暴露宿主 `ctx.fs` 的读取方法，不提供 shell、写入、进程、网络或委派。
// 越权由宿主文件权限阻止；插件不建目录授权清单，也不按文件名/目录名/扩展名推测敏感性。
// Windows 上先按 design §4.3 的第 1—5 步规范化、归一并按本次申请的共享盘读取设置核对形态与盘符（`path-boundary.js`），
// 再按目录项逐段识别链接并核对段名（第 6 步）；检查与宿主读取用同一个归一后的字符串，目录项里找不到的段不交给宿主。
// 两个平台的链接识别相同（符号链接与 Windows 目录联结点），命中时不让宿主 `resolve` 跟随到网络目标。
// 遍历在每次目录迭代、每个文件读取、每命中一条后检查取消与剩余总时限；到点即停并交回状态。
// 到界停下时交回可复现的续查位置（需求 §3.2）：目录按名称序号、搜索按最后处理的文件与行；
// 续查沿用同一棵树的稳定遍历顺序，只跳过上次已查的条目，不重复读取。
//
// 前提：本文件的链接识别假定 `ctx.fs` 操作的是本机文件系统（rc.5 的 `dsh-fs-local`）。只有这样，Node 侧
// `readdir`/`lstat` 核对的目录项与随后 `ctx.fs` 读取的才是同一个对象。宿主换成沙箱或远程文件服务时，
// Node 侧核对的是另一套文件系统，目录项结论不能约束 `ctx.fs` 随后的解析——那时须改为只依赖宿主接口识别
// 链接，并在记录中说明该宿主下的链接识别缺口，不得把两套文件系统的结果拼成一次核实。

import { promises as nodeFs } from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createDriveTypes } from './drive-types.js';
import { createPathBoundary, firstListFormOf, isShortNameShape, secondListFormOf } from './path-boundary.js';
import { mountSkippedText } from './review-texts.js';
import { errorOf, aborted } from './session-read.js';

export { isShortNameShape } from './path-boundary.js';

/**
 * 把父目录读取失败映射为插件直接返回的结构化错误（design §4.3 第 6 步：父目录不可列时该路径报错，不交给宿主）。
 * 稳定码沿用既有口径：父目录不存在按 `FS_NOT_FOUND`，已找到的段不是目录按 `FS_PATH_TYPE_MISMATCH`（中性类型错误，
 * 不建议列目录），权限拒绝按 `FS_PERMISSION_DENIED`，其余按 `FS_IO_ERROR`。`pathClass: 'parent-unlistable'`
 * 与 `parent`、`errno` 说明报错来自目录项阶段以及是哪一个父目录、系统给出的原因，用来区分“共享根不可列”与“共享不可达”。
 */
function nodeDirErrorOf(error, parent) {
  const info = errorOf(error);
  if (info.code === 'ENOENT') return { status: 'error', code: 'FS_NOT_FOUND', message: info.message };
  if (info.code === 'ENOTDIR') return { status: 'error', code: 'FS_PATH_TYPE_MISMATCH', message: `a parent path segment is not a directory: ${parent}` };
  const code = info.code === 'EACCES' || info.code === 'EPERM' ? 'FS_PERMISSION_DENIED' : 'FS_IO_ERROR';
  return { status: 'error', code, message: info.message, ...(code === 'FS_PERMISSION_DENIED' ? { permissionDenied: true } : {}) };
}

/** 从 `Dirent` 得出与宿主一致的类型：目录项类型未知时返回 undefined，由调用方用 `lstat` 补定。 */
function typeOfDirent(dirent) {
  if (dirent === null || typeof dirent !== 'object') return undefined;
  if (typeof dirent.isSymbolicLink === 'function' && dirent.isSymbolicLink()) return 'symlink';
  if (typeof dirent.isDirectory === 'function' && dirent.isDirectory()) return 'directory';
  if (typeof dirent.isFile === 'function' && dirent.isFile()) return 'file';
  // 所有类型方法都为假：文件系统没有给出目录项类型（如 `DT_UNKNOWN`），不能据此断定不是链接。
  if (['isBlockDevice', 'isCharacterDevice', 'isFIFO', 'isSocket'].every((method) => typeof dirent[method] !== 'function' || !dirent[method]())) return undefined;
  return 'other';
}

/**
 * 父目录不可列时的保守回退用的常量：逐段 lstat 成功时带上的可区分标记。
 */
export const LSTAT_PREFIXES_MARK = 'lstat-prefixes';
/** 父目录列不出、逐段 lstat 也无法核实时交给模型的说明：说清是“列不出、核不了”，不声称目标不可读。 */
export const PARENT_UNLISTABLE_MESSAGE = '无法列出上级目录，无法逐段核实；这不等于目标文件不可读。';

/** 两个 `lstat` 结果是否同形态：类型判定与（可比较时的）inode/设备号一致。用于回退返回前的最终再核。 */
function sameShapeOf(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  for (const method of ['isSymbolicLink', 'isDirectory', 'isFile', 'isBlockDevice', 'isCharacterDevice', 'isFIFO', 'isSocket']) {
    if (typeof a[method] === 'function' && typeof b[method] === 'function' && a[method]() !== b[method]()) return false;
  }
  if (Number.isFinite(a.ino) && Number.isFinite(b.ino) && a.ino !== b.ino) return false;
  if (Number.isFinite(a.dev) && Number.isFinite(b.dev) && a.dev !== b.dev) return false;
  return true;
}

/**
 * 按目录项逐段识别链接并核对段名（design §4.3 第 6 步），两个平台共用。绝对路径按段拆开，从根开始逐段在父目录的
 * 目录项里找同名项：`Dirent.isSymbolicLink()` 为真即链接，读取目录项不打开目标。不用 `lstat` 识别——早期 Node 的
 * `lstat` 会跟随目录联结点；Node 24 上 `lstat` 对目录联结点、目录符号链接、文件符号链接都不跟随、都报告为链接，
 * 但逐项再访问一次文件系统没有收益。目录项只说明“这一项是链接”，说明不了它指向目录还是文件。
 *
 * 父目录不可列（EACCES/EPERM）时按前缀逐段 `lstat` 做保守回退：不跟随链接、不调用宿主，任何一段是链接
 * 就按现有链接结果返回，ENOENT 按找不到处理，lstat 也 EACCES/EPERM 时返回 `FS_PERMISSION_DENIED` 并说明“列不出、
 * 核不了”不等于目标不可读。回退前各段仍先过第 4 步清单（尾随点或空格、保留设备名、8.3 短名形态），不绕过；
 * 成功返回前对最终目标再 `lstat` 一次，形态变化按 `FS_IO_ERROR`／`path-changed` 交回，不交给宿主。
 *
 * 传入的 `raw` 应是路径边界归一后的绝对路径（Windows 上 `pathBoundary.check` 的 `absolute`），这样目录项核对的与
 * 随后交给 `ctx.fs` 的是同一个字符串；POSIX 上相对路径按 `cwd` 解析。
 *
 * 返回值：
 * - `{ absolutePath }`：各段都在父目录目录项中找到且都不是链接。没有 `cwd` 时相对路径无法解析，返回 `undefined`。
 *   走 lstat 回退时另带 `verifiedBy: 'lstat-prefixes'` 与 `parentUnlistable: true`。
 * - `{ link }`：某一段（祖先段或最终段）是链接，`link.path` 为该段绝对路径，`link.final` 标明是否最终段。
 * - `{ error }`：段名属于第 4 步的两份清单而父目录可列且无同名项（`PATH_SEGMENT_UNVERIFIED`），或父目录不可列
 *   （`pathClass: 'parent-unlistable'`，带 `parent` 与 `errno`）；两者都不交给宿主。
 * - `{ notFound }`：目录项里找不到的普通段，由调用方按不存在返回，不交给宿主。
 * - `{ stop }`：取消或到点，立即返回（`status` 为 `cancelled`／`timeout`）；调用方不再读下一项、不交给宿主。
 * - 非错误结果都带 `absolutePath`，供后续目录项读取使用。
 *
 * @param {string} raw - 路径边界归一后的绝对路径（POSIX 上也可以是相对路径，按 `cwd` 解析）。
 * @param {{cwd?: string, platform?: string, dirEntries?: Function, lstat?: Function, signal?: AbortSignal, deadline?: () => number}} [options]
 * @param {Function} [options.dirEntries] - 目录项提供者 `(dir) => Promise<Dirent[]>`；默认 Node `fs.readdir(dir,{withFileTypes:true})`。
 * @param {Function} [options.lstat] - 回退使用的 `lstat` 替身 `(path) => Promise<Stats>`；默认 Node `fs.promises.lstat`。
 * @param {() => number} [options.deadline] - 剩余总时限（毫秒）；`<= 0` 即到点。缺省不按时间停止。
 */
export async function pathLinkOf(raw, { cwd, platform = process.platform, dirEntries = defaultDirEntries, lstat, signal, deadline } = {}) {
  const pathModule = platform === 'win32' ? path.win32 : path.posix;
  const windows = platform === 'win32';
  const absolute = pathModule.isAbsolute(raw) ? raw : (typeof cwd === 'string' && pathModule.isAbsolute(cwd) ? pathModule.resolve(cwd, raw) : undefined);
  if (absolute === undefined) return undefined;
  const root = pathModule.parse(absolute).root;
  const parts = absolute.slice(root.length).split(/[\\/]+/u).filter((part) => part.length > 0);
  // Windows 文件名默认不区分大小写：目录项 `Workspace` 与请求 `workspace` 是同一段，按小写比对。
  const sameName = (a, b) => (windows ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);
  const lstatOf = typeof lstat === 'function' ? lstat : (target) => nodeFs.lstat(target);
  const mark = { verifiedBy: LSTAT_PREFIXES_MARK, parentUnlistable: true };
  // 取消与到点在每次 await 之后、读下一项之前检查；到点或取消立即返回，不再读目录项、不交给宿主。
  const limitCheck = () => {
    if (aborted(signal)) return { status: 'cancelled', code: 'CANCELLED', message: '调查已取消' };
    if (typeof deadline === 'function' && deadline() <= 0) return { status: 'timeout', code: 'TIMEOUT', message: '调查总时限已到' };
    return undefined;
  };
  const segmentPathOf = (index) => pathModule.join(root, ...parts.slice(0, index + 1));
  const unverifiedOf = (index, pathClass) => ({
    error: { status: 'error', code: 'PATH_SEGMENT_UNVERIFIED', path: raw, segment: segmentPathOf(index), pathClass, checkedBeforeResolve: true },
    absolutePath: absolute,
  });
  const unlistableOf = (parent, lstatParent, errno) => ({
    error: {
      status: 'error',
      code: 'FS_PERMISSION_DENIED',
      path: raw,
      pathClass: 'parent-unlistable',
      parent,
      ...(lstatParent === undefined || lstatParent === parent ? {} : { lstatParent }),
      message: PARENT_UNLISTABLE_MESSAGE,
      permissionDenied: true,
      ...(errno === undefined ? {} : { errno }),
      checkedBeforeResolve: true,
    },
    absolutePath: absolute,
  });

  /**
   * 父目录不可列时的保守回退：各段先过第 4 步的两份清单（不绕过可被 Win32 改写的名字），
   * 再按前缀逐段 `lstat`。`lstat` 不跟随链接；命中链接按现有链接结果返回，ENOENT 按找不到，权限拒绝如实说明。
   */
  const fallbackByPrefixes = async (unlistableParent) => {
    for (let index = 0; index < parts.length; index += 1) {
      const name = parts[index];
      if (windows) {
        if (firstListFormOf(name) !== undefined) return unverifiedOf(index, 'segment-not-matched');
        const form = secondListFormOf(name);
        if (form === 'short-name') return unverifiedOf(index, 'short-name-unverified');
        if (form !== undefined) return unverifiedOf(index, 'segment-not-matched');
      } else if (isShortNameShape(name)) {
        return unverifiedOf(index, 'short-name-unverified');
      }
    }
    let current = root;
    let finalInfo;
    for (let index = 0; index < parts.length; index += 1) {
      const before = limitCheck();
      if (before !== undefined) return { stop: before, absolutePath: absolute };
      current = pathModule.join(current, parts[index]);
      let info;
      try {
        info = await lstatOf(current);
      } catch (error) {
        const reason = errorOf(error);
        if (reason.code === 'ENOENT') return { notFound: { segment: current }, absolutePath: absolute, ...mark };
        if (reason.code === 'EACCES' || reason.code === 'EPERM') return unlistableOf(unlistableParent, current, reason.code);
        return {
          error: { ...nodeDirErrorOf(error, current), path: raw, pathClass: 'parent-unlistable', parent: current, ...(reason.code === undefined ? {} : { errno: reason.code }), checkedBeforeResolve: true },
          absolutePath: absolute,
        };
      }
      const after = limitCheck();
      if (after !== undefined) return { stop: after, absolutePath: absolute };
      if (typeof info?.isSymbolicLink === 'function' && info.isSymbolicLink()) {
        return { link: { type: 'symlink', path: current, final: index === parts.length - 1 }, absolutePath: absolute, ...mark };
      }
      finalInfo = info;
    }
    // 返回前对最终目标再 lstat 一次：核对期间形态变化（换成链接、文件变目录等）就不交给宿主。
    let again;
    try {
      again = await lstatOf(current);
    } catch (error) {
      const reason = errorOf(error);
      if (reason.code === 'ENOENT') return { notFound: { segment: current }, absolutePath: absolute, ...mark };
      if (reason.code === 'EACCES' || reason.code === 'EPERM') return unlistableOf(unlistableParent, current, reason.code);
      return {
        error: { status: 'error', code: 'FS_IO_ERROR', path: raw, pathClass: 'path-changed', message: '无法再次核对最终目标的形态，未交给宿主', ...(reason.code === undefined ? {} : { errno: reason.code }), checkedBeforeResolve: true },
        absolutePath: absolute,
      };
    }
    if (finalInfo !== undefined && sameShapeOf(finalInfo, again) !== true) {
      return { error: { status: 'error', code: 'FS_IO_ERROR', path: raw, pathClass: 'path-changed', message: '路径在逐段核对期间形态发生变化，未交给宿主', checkedBeforeResolve: true }, absolutePath: absolute };
    }
    return { absolutePath: absolute, ...mark };
  };

  let prefix = root;
  for (let index = 0; index < parts.length; index += 1) {
    const before = limitCheck();
    if (before !== undefined) return { stop: before, absolutePath: absolute };
    const name = parts[index];
    const segment = pathModule.join(prefix, name);
    let entries;
    try {
      entries = await dirEntries(prefix);
    } catch (error) {
      if (aborted(signal)) return undefined;
      // 父目录不可列：先按前缀逐段 lstat 做保守回退，仍无法核实才报错、不交给宿主（design §4.3 第 6 步）。
      const errno = errorOf(error).code;
      if (errno === 'EACCES' || errno === 'EPERM') return fallbackByPrefixes(prefix);
      // 系统原因随错误带回，供回看时区分来源。
      return { error: { ...nodeDirErrorOf(error, prefix), path: raw, pathClass: 'parent-unlistable', parent: prefix, ...(errno === undefined ? {} : { errno }), checkedBeforeResolve: true }, absolutePath: absolute };
    }
    const afterDir = limitCheck();
    if (afterDir !== undefined) return { stop: afterDir, absolutePath: absolute };
    const entry = Array.isArray(entries) ? entries.find((item) => sameName(item?.name, name)) : undefined;
    if (entry === undefined) {
      // 父目录可列而无同名项：两份清单内的形态无法核实（可能是别名），按错误交回；普通名字按不存在交回，都不交给宿主。
      // 第一份清单（尾随点或空格、保留设备名）已在第 4 步返回，到不了这里；通配符与冒号的改写只存在于 Win32。
      const form = windows ? secondListFormOf(name) : (isShortNameShape(name) ? 'short-name' : undefined);
      if (form === 'short-name') {
        return { error: { status: 'error', code: 'PATH_SEGMENT_UNVERIFIED', path: raw, segment, pathClass: 'short-name-unverified', checkedBeforeResolve: true }, absolutePath: absolute };
      }
      if (form !== undefined) {
        return { error: { status: 'error', code: 'PATH_SEGMENT_UNVERIFIED', path: raw, segment, pathClass: 'segment-not-matched', checkedBeforeResolve: true }, absolutePath: absolute };
      }
      return { notFound: { segment }, absolutePath: absolute };
    }
    if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) {
      return { link: { type: 'symlink', path: segment, final: index === parts.length - 1 }, absolutePath: absolute };
    }
    prefix = segment;
  }
  return { absolutePath: absolute };
}

/** 默认目录项提供者：Node `fs.readdir`，只读目录项属性，不打开目标。 */
function defaultDirEntries(dir) {
  return nodeFs.readdir(dir, { withFileTypes: true });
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
  // 调用宿主文件接口之前拒绝的路径形态，以及目录项识别出的链接与无法核实的短名段。
  'PATH_NETWORK_UNSUPPORTED', 'PATH_DEVICE_UNSUPPORTED', 'PATH_URI_UNSUPPORTED', 'PATH_AMBIGUOUS',
  'PATH_DRIVE_NETWORK', 'PATH_DRIVE_UNVERIFIED', 'CWD_PATH_UNSUPPORTED', 'PATH_SYMLINK_UNSUPPORTED',
  'PATH_SEGMENT_UNVERIFIED',
  // 受限来源分流、对象版本、游标与严格 UTF-8 窗口。
  'SOURCE_RESTRICTED', 'SOURCE_UNVERIFIED', 'FS_OBJECT_CHANGED', 'FS_WINDOW_TOO_SMALL', 'FS_OFFSET_IN_CHARACTER',
  'INVALID_ARGUMENTS', 'CURSOR_INVALID', 'CURSOR_MISMATCH', 'CURSOR_EXPIRED',
]);

/**
 * 工具定义（参数 schema 与实现同源；工具名与参数进入两语系统提示）。
 * `description` 是英文原文，`descriptionZh` 是同义的中文说明（工具与参数的正式名称不翻译）；
 * 发给模型的 schema 按当次审查语言在两者之间选择（`review-tools.js` 的 `toolSchemaOf`）。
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
        cursor: { type: 'string', minLength: 1, description: 'Opaque continuation from nextCursor. Mutually exclusive with offset; bound to this path and directory object version. Replaying the same cursor returns the same page.', descriptionZh: '来自 nextCursor 的不透明续查位置。与 offset 互斥；绑定本次路径与目录对象版本。重复使用同一 cursor 返回同一页。' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_files',
    description: `Search files under a directory for a fixed string (no regular expressions; case-insensitive by default). Limits per call: depth ≤ ${SEARCH_LIMITS.maxDepth}, files ≤ ${SEARCH_LIMITS.maxFiles}, hits ≤ ${SEARCH_LIMITS.maxHits}; skipped large/binary files are reported. Symbolic links and directory junctions are not followed, and their targets are not read. When truncated, call again with the same path and query plus afterPath/afterLine from nextAfterPath/nextAfterLine to continue the same search without re-reading covered files.`,
    descriptionZh: `在目录下按固定字符串搜索文件（不支持正则表达式；默认不区分大小写）。单次调用上限：深度 ≤ ${SEARCH_LIMITS.maxDepth}，文件 ≤ ${SEARCH_LIMITS.maxFiles}，命中 ≤ ${SEARCH_LIMITS.maxHits}；跳过的大文件／二进制文件会报告。不跟随符号链接与目录联结点，也不读取它们的目标。结果被截断时，用相同的 path 与 query 加上来自 nextAfterPath／nextAfterLine 的 afterPath／afterLine 再次调用，以继续同一搜索而不重复读取已查过的文件。`,
    descriptionPosix: `Search files under a directory for a fixed string (no regular expressions; case-insensitive by default). Limits per call: depth ≤ ${SEARCH_LIMITS.maxDepth}, files ≤ ${SEARCH_LIMITS.maxFiles}, hits ≤ ${SEARCH_LIMITS.maxHits}; skipped large/binary files are reported. Symbolic links are not followed, and their targets are not read. When truncated, call again with the same path and query plus afterPath/afterLine from nextAfterPath/nextAfterLine to continue the same search without re-reading covered files.`,
    descriptionPosixZh: `在目录下按固定字符串搜索文件（不支持正则表达式；默认不区分大小写）。单次调用上限：深度 ≤ ${SEARCH_LIMITS.maxDepth}，文件 ≤ ${SEARCH_LIMITS.maxFiles}，命中 ≤ ${SEARCH_LIMITS.maxHits}；跳过的大文件／二进制文件会报告。不跟随符号链接，也不读取它们的目标。结果被截断时，用相同的 path 与 query 加上来自 nextAfterPath／nextAfterLine 的 afterPath／afterLine 再次调用，以继续同一搜索而不重复读取已查过的文件。`,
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
        cursor: { type: 'string', minLength: 1, description: 'Opaque continuation from nextCursor, mutually exclusive with afterPath/afterLine. Bound to path, query, caseSensitive, maxDepth and the root object version; query change or object version change fails explicitly.', descriptionZh: '来自 nextCursor 的不透明续查位置，与 afterPath／afterLine 互斥。绑定 path、query、caseSensitive、maxDepth 与搜索根对象版本；查询改变或对象版本改变会明确失败。' },
      },
      required: ['path', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_files',
    description: `Find paths by simple wildcard pattern: * and ? within one path segment, segments separated by / or \\; a leading **/ matches at any depth, otherwise the pattern is anchored at the search root. Returns at most ${FIND_LIMITS.maxResults} paths. Symbolic links and directory junctions are not followed, and their targets are not read. When truncated, call again with the same path and pattern plus afterPath from nextAfterPath to continue the same search.`,
    descriptionZh: `按简单通配模式查找路径：* 与 ? 只在单个路径段内匹配，段之间用 / 或 \\ 分隔；前导 **/ 匹配任意深度，否则模式锚定在搜索根。最多返回 ${FIND_LIMITS.maxResults} 条路径。不跟随符号链接与目录联结点，也不读取它们的目标。结果被截断时，用相同的 path 与 pattern 加上来自 nextAfterPath 的 afterPath 再次调用以继续同一搜索。`,
    descriptionPosix: `Find paths by simple wildcard pattern: * and ? within one path segment, segments separated by / or \\; a leading **/ matches at any depth, otherwise the pattern is anchored at the search root. Returns at most ${FIND_LIMITS.maxResults} paths. Symbolic links are not followed, and their targets are not read. When truncated, call again with the same path and pattern plus afterPath from nextAfterPath to continue the same search.`,
    descriptionPosixZh: `按简单通配模式查找路径：* 与 ? 只在单个路径段内匹配，段之间用 / 或 \\ 分隔；前导 **/ 匹配任意深度，否则模式锚定在搜索根。最多返回 ${FIND_LIMITS.maxResults} 条路径。不跟随符号链接，也不读取它们的目标。结果被截断时，用相同的 path 与 pattern 加上来自 nextAfterPath 的 afterPath 再次调用以继续同一搜索。`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Directory to search.', descriptionZh: '要搜索的目录。' },
        pattern: { type: 'string', minLength: 1, maxLength: 256, description: "Wildcard pattern, e.g. '*.log', 'src/*.ts', '**/AGENTS.md'.", descriptionZh: "通配模式，例如 '*.log'、'src/*.ts'、'**/AGENTS.md'。" },
        maxDepth: { type: 'integer', minimum: 0, maximum: FIND_LIMITS.maxDepth, description: `Maximum directory depth (default ${FIND_LIMITS.maxDepth}).`, descriptionZh: `最大目录深度（默认 ${FIND_LIMITS.maxDepth}）。` },
        maxResults: { type: 'integer', minimum: 1, maximum: FIND_LIMITS.maxResults, description: `Maximum results (default ${FIND_LIMITS.maxResults}).`, descriptionZh: `最大结果数（默认 ${FIND_LIMITS.maxResults}）。` },
        afterPath: { type: 'string', minLength: 1, description: 'Continue position from a truncated result (nextAfterPath). Entries before this path in traversal order are skipped; when nextAfterLine is present the path itself is examined.', descriptionZh: '截断结果的续查位置（nextAfterPath）。遍历顺序中位于该路径之前的条目被跳过；nextAfterLine 在场时该路径本身会被检查。' },
        afterLine: { type: 'integer', minimum: 1, description: 'Only meaningful as a flag copied from nextAfterLine: when present, afterPath itself is examined.', descriptionZh: '只作为从 nextAfterLine 复制的标记有意义：在场时 afterPath 本身会被检查。' },
        cursor: { type: 'string', minLength: 1, description: 'Opaque continuation from nextCursor, mutually exclusive with afterPath/afterLine. Bound to path, pattern, maxDepth and the root object version.', descriptionZh: '来自 nextCursor 的不透明续查位置，与 afterPath／afterLine 互斥。绑定 path、pattern、maxDepth 与查找根对象版本。' },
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
  const info = utf8WindowOf(bytes);
  return info.invalidAt === undefined ? info.prefix : 0;
}

/**
 * 严格分析字节窗口：返回完整 UTF-8 前缀长度与结尾不完整字符所需字节；非法序列给出 invalidAt。
 * 只接受最短编码（排除过长编码、代理区与超出 U+10FFFF）。
 * @returns {{prefix: number, incomplete: number, required?: number, invalidAt?: number}}
 */
export function utf8WindowOf(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let index = 0;
  while (index < view.length) {
    const lead = view[index];
    let expected;
    if (lead <= 0x7f) expected = 1;
    else if (lead >= 0xc2 && lead <= 0xdf) expected = 2;
    else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
    else if (lead >= 0xf0 && lead <= 0xf4) expected = 4;
    else return { prefix: index, incomplete: 0, invalidAt: index };
    const remaining = view.length - index;
    if (remaining < expected) {
      for (let offset = 1; offset < remaining; offset += 1) {
        if ((view[index + offset] & 0xc0) !== 0x80) return { prefix: index, incomplete: 0, invalidAt: index + offset };
      }
      if (remaining >= 2) {
        const second = view[index + 1];
        if ((lead === 0xe0 && second < 0xa0) || (lead === 0xed && second > 0x9f)
          || (lead === 0xf0 && second < 0x90) || (lead === 0xf4 && second > 0x8f)) {
          return { prefix: index, incomplete: 0, invalidAt: index };
        }
      }
      return { prefix: index, incomplete: remaining, required: expected };
    }
    for (let offset = 1; offset < expected; offset += 1) {
      if ((view[index + offset] & 0xc0) !== 0x80) return { prefix: index, incomplete: 0, invalidAt: index + offset };
    }
    if (expected >= 3) {
      const second = view[index + 1];
      if ((lead === 0xe0 && second < 0xa0) || (lead === 0xed && second > 0x9f)
        || (lead === 0xf0 && second < 0x90) || (lead === 0xf4 && second > 0x8f)) {
        return { prefix: index, incomplete: 0, invalidAt: index };
      }
    }
    index += expected;
  }
  return { prefix: view.length, incomplete: 0 };
}

/** 把宿主 FsError 或普通错误映射成结构化错误。 */
function fsErrorOf(error) {
  const info = errorOf(error);
  const code = typeof info.code === 'string' && info.code.startsWith('FS_') ? info.code : 'FS_IO_ERROR';
  // 宿主把“中间路径段不是目录”统一报成 FS_NOT_FOUND（dsh-fs-local 的 ENOTDIR 修复），
  // 消息里才带类型信息。单独标成中性类型错误：只能确认路径类型不符，不能确认终段是目录，
  // 因此不据此建议 list_dir。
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
 * @param {string} [input.platform] - 测试注入；默认 `process.platform`。仅 Windows 启用路径分类；目录项链接识别两个平台共用。
 * @param {{check: Function, state?: object}} [input.pathBoundary] - 本次审查共用的路径边界（已带共享盘读取设置）。
 * @param {boolean} [input.shareReads] - 未注入 `pathBoundary` 时建立默认边界用的 `reviewer.allowShareReads` 读数；只有严格 `true` 才按开启处理。
 * @param {{lookup: Function}} [input.driveTypes] - 未注入 `pathBoundary` 时用来建立默认边界的盘符表。
 * @param {Function} [input.spawnImpl] - 建立默认盘符表时的子进程启动器（测试注入）。
 * @param {Function} [input.dirEntries] - 目录项提供者 `(dir) => Promise<Dirent[]>`（测试注入）；默认依次取宿主 `fs.dirents`、Node `fs.readdir(dir,{withFileTypes:true})`。
 * @param {Function} [input.nodeLstat] - Node 侧 `lstat` 替身 `(path) => Promise<Stats>`（测试注入）；默认依次取宿主 `fs.nodeLstat`、Node `fs.lstat`。只用于目录项已确认不是链接的普通子项。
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
  const pathModule = windows ? path.win32 : path.posix;
  // 目录项与 Node 侧辅助函数的来源优先级：显式注入 > 宿主 fs 自带同名接口 > Node 文件系统。
  // 宿主提供这些接口时优先用它，这样 `ctx.fs` 不是本机文件系统的情况也能由宿主给出同一口径的链接判定。
  const hostHas = (name) => (typeof fs?.[name] === 'function' ? (arg) => fs[name](arg) : undefined);
  const dirEntries = input.dirEntries ?? hostHas('dirents') ?? defaultDirEntries;
  const nodeLstat = input.nodeLstat ?? hostHas('nodeLstat') ?? ((target) => nodeFs.lstat(target));
  const pathBoundary = input.pathBoundary ?? createPathBoundary({
    platform,
    cwd: { known: cwdKnown, path: cwd },
    shareReads: input.shareReads,
    // 盘符查询随本次审查取消、只用剩余时间。
    driveTypes: input.driveTypes ?? createDriveTypes({ platform, spawnImpl: input.spawnImpl, signal, remaining }),
    ...(Array.isArray(input.restrictedEntries) ? { restrictedEntries: input.restrictedEntries } : {}),
    ...(input.restrictedSources === undefined ? {} : { restrictedSources: input.restrictedSources }),
    ...(input.strictSources === true ? { strictSources: true } : {}),
  });
  const state = {
    calls: 0, cancelled: 0, timeouts: 0, failures: 0, sourceRejections: 0, restrictedSkipped: 0, unverifiedSkipped: 0,
    restrictedConfigured: pathBoundary?.restrictedSources?.configured === true,
    restrictedGaps: Array.isArray(pathBoundary?.restrictedSources?.gaps) ? [...pathBoundary.restrictedSources.gaps] : [],
  };
  // 受限来源查询：路径边界携带的表优先；单独传入的 restrictedSources 在默认边界中生效。
  const restrictedCheck = (absolute) => {
    if (typeof pathBoundary?.restrictedCheck === 'function') return pathBoundary.restrictedCheck(absolute);
    if (typeof input.restrictedSources?.check === 'function') return input.restrictedSources.check(absolute);
    return { status: 'unrestricted' };
  };
  // 已绑定的单对象（附件、另存副本、用户点名来源）：只允许 read_file 按精确绝对路径读取这一个对象，
  // 不连带开放其所在存储目录；目录列举、搜索、查找、file_info 一律不适用这份白名单。
  const comparablePath = (value) => {
    if (typeof value !== 'string' || value.length === 0) return undefined;
    const resolved = pathModule.resolve(value);
    return windows ? resolved.toLowerCase() : resolved;
  };
  const boundObjects = new Map();
  for (const raw of Array.isArray(input.boundObjects) ? input.boundObjects : []) {
    const entry = typeof raw === 'string' ? { path: raw } : raw;
    if (entry === null || typeof entry !== 'object' || typeof entry.path !== 'string') continue;
    if (!pathModule.isAbsolute(entry.path)) continue;
    // 绑定对象必须带可核对的宿主版本；没有版本的条目不放行，避免单靠路径白名单绕过来源核对。
    if (entry.version === undefined) continue;
    const key = comparablePath(entry.path);
    if (key !== undefined) boundObjects.set(key, {
      path: pathModule.resolve(entry.path),
      kind: typeof entry.kind === 'string' ? entry.kind : 'bound-object',
      ...(entry.version === undefined ? {} : { version: entry.version }),
    });
  }
  const boundObjectOf = (absolute) => boundObjects.get(comparablePath(absolute));
  const cursorSecret = randomBytes(32);
  const signCursor = (payload) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const mac = createHmac('sha256', cursorSecret).update(body).digest('base64url');
    return `${body}.${mac}`;
  };
  const parseCursor = (value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return undefined;
    const dot = value.indexOf('.');
    if (dot <= 0 || dot !== value.lastIndexOf('.')) return undefined;
    const body = value.slice(0, dot);
    const mac = value.slice(dot + 1);
    if (body.length === 0 || mac.length === 0) return undefined;
    const expected = createHmac('sha256', cursorSecret).update(body).digest('base64url');
    const a = Buffer.from(mac, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
    try {
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if (payload === null || typeof payload !== 'object' || payload.v !== 1 || typeof payload.tool !== 'string' || typeof payload.binding !== 'string') return undefined;
      return payload;
    } catch {
      return undefined;
    }
  };
  const digestOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const objectVersionOf = (info, resolved) => digestOf({
    version: info?.version ?? null,
    size: typeof info?.size === 'number' ? info.size : null,
    targetKey: resolved?.target?.targetKey ?? null,
    absolute: resolved?.absolutePath ?? null,
  });
  const versionFieldOf = (info) => (info?.version === undefined ? undefined : { version: info.version });

  const stop = () => {
    if (aborted(signal)) return { status: 'cancelled', code: 'CANCELLED', message: '调查已取消' };
    if (remaining() <= 0) return { status: 'timeout', code: 'TIMEOUT', message: '调查总时限已到' };
    return undefined;
  };
  /** 本次审查的共享盘读取设置与根路径核对用的同一对象（显式传入时以路径边界携带的读数为准）。 */
  const shareReads = typeof pathBoundary?.shareReads === 'boolean' ? pathBoundary.shareReads : input.shareReads === true;
  /** 非 Windows 的子项挂载核对（design §4.3、§4.4）：只查同一张挂载表，不访问子项本身。 */
  const lookupMountClass = async (absolute) => {
    if (windows) return { class: 'local', source: 'platform' };
    try {
      let value;
      if (typeof pathBoundary?.mountLookup === 'function') value = await pathBoundary.mountLookup(absolute);
      else if (typeof input.mountLookup === 'function') value = await input.mountLookup(absolute);
      else if (typeof input.driveTypes?.mountLookup === 'function') value = await input.driveTypes.mountLookup(absolute);
      if (typeof value === 'string') return { class: value };
      return value ?? { class: 'unknown', source: 'unavailable' };
    } catch {
      return { class: 'unknown', source: 'unavailable' };
    }
  };
  const mountDecisionOf = (mount) => {
    const source = typeof mount?.source === 'string' ? mount.source : undefined;
    const mountClass = mount?.class === 'local' || mount?.class === 'network' ? mount.class : 'unknown';
    if (source === 'aborted') return { allowed: false, aborted: true, mountClass, source };
    if (mountClass === 'local') return { allowed: true, mountClass, source };
    if (mountClass === 'network') {
      return shareReads ? { allowed: true, mountClass, source } : { allowed: false, skip: true, mountClass, source };
    }
    // 开启态没有挂载表可查时不按 unknown 跳过，与 Windows 开启态不查盘符表同一处理（design §4.4）。
    if (shareReads && source === 'unavailable') return { allowed: true, mountClass, source };
    return { allowed: false, skip: true, mountClass, source };
  };
  const mountDecision = async (absolute) => mountDecisionOf(await lookupMountClass(absolute));
  const abortedStop = () => stop() ?? { status: 'cancelled', code: 'CANCELLED', message: '调查已取消' };
  /** 结果说明：原说明与挂载跳过共用句并列（design §4.4）；默认中文，审查入口按语言替换该句。 */
  const noteWithMounts = (base, count) => {
    if (!(typeof count === 'number' && count > 0)) return base;
    const mountNote = mountSkippedText('zh', count);
    return typeof base === 'string' && base.length > 0 ? `${base}；${mountNote}` : mountNote;
  };
  /** 合并挂载跳过与受限来源排除说明；被排除的范围按原因与数量单列，不当作零匹配。 */
  const noteWithSkips = (base, stats) => {
    let note = noteWithMounts(base, stats?.mountsSkipped ?? 0);
    const kinds = Object.entries(stats?.sourceKinds ?? {}).map(([kind, count]) => `${kind}=${count}`).join('，');
    if ((stats?.sourcesSkipped ?? 0) > 0) note = typeof note === 'string' && note.length > 0 ? `${note}；已排除受限来源 ${stats.sourcesSkipped} 项（${kinds}）` : `已排除受限来源 ${stats.sourcesSkipped} 项（${kinds}）`;
    if ((stats?.sourcesUnverified ?? 0) > 0) note = typeof note === 'string' && note.length > 0 ? `${note}；来源范围无法确认 ${stats.sourcesUnverified} 项，未作为本机内容检索` : `来源范围无法确认 ${stats.sourcesUnverified} 项，未作为本机内容检索`;
    return note;
  };

  /** 路径核对的可区分标记：走 lstat 前缀回退时随结果交回，正常目录项核对不带。 */
  const verificationOf = (resolved) => (resolved?.verifiedBy === undefined ? {} : { verifiedBy: resolved.verifiedBy, parentUnlistable: resolved.parentUnlistable === true });

  /** 某一段是链接：不再调用 `resolve`，避免 realpath 跟随到网络目标。 */
  const symlinkRejection = (resolved) => ({
    status: 'error',
    code: 'PATH_SYMLINK_UNSUPPORTED',
    path: resolved.displayPath,
    pathClass: 'symlink',
    linkPath: resolved.symlink.path,
    checkedBeforeResolve: true,
  });

  const intArg = (tool, args, key, { fallback, min, max }) => {
    const value = args?.[key];
    if (value === undefined) return { value: fallback };
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      return { error: { status: 'error', code: 'INVALID_ARGUMENTS', tool, argument: key, message: `${key} must be an integer from ${min} to ${max}` } };
    }
    return { value };
  };
  const pathArg = (tool, args) => {
    if (typeof args?.path !== 'string' || args.path.trim().length === 0) {
      return { error: { status: 'error', code: 'INVALID_ARGUMENTS', tool, argument: 'path', message: 'path must be a non-empty string' } };
    }
    return { value: args.path };
  };
  const invalidArgs = (tool, key, message) => ({ status: 'error', code: 'INVALID_ARGUMENTS', tool, argument: key, message });

  /**
   * 路径边界（design §4.3 第 1—5 步）与逐段目录项核对（第 6 步）；拒绝时没有任何宿主 fs 调用。
   * 边界交回归一后的绝对路径，目录项核对与 `ctx.fs.resolve` 用同一个字符串，原始写法只用于显示与错误的 `path`。
   * 祖先段或最终段是链接都按 `symlink` 交回；两份清单内的段名无法核实按错误交回；目录项里找不到的普通段由插件
   * 直接返回 `FS_NOT_FOUND`；父目录不可列只让本路径报错。
   * `options.allowRestrictedBound` 只由 read_file 对已绑定的单个对象打开：精确匹配白名单后按该对象绝对路径
   * 解析，不枚举其父目录；其他工具与不在白名单中的路径仍由边界拒绝。
   * @returns {Promise<{target?: any, displayPath?: string, symlink?: object, absolutePath?: string, boundObject?: object, error?: object}>}
   */
  const resolvePath = async (raw, options = {}) => {
    if (typeof raw !== 'string' || raw.trim().length === 0) return { error: { status: 'error', code: 'INVALID_PATH', message: 'path must be a non-empty string' } };
    if (!cwdKnown && !isAbsolutePath(raw)) return { error: { status: 'error', code: 'CWD_UNKNOWN', message: '工作目录未知，不能解析相对路径；请改用绝对路径', path: raw } };
    const beforeCheck = stop();
    if (beforeCheck !== undefined) return { error: { ...beforeCheck, path: raw } };
    const checked = await pathBoundary.check(raw);
    let boundObject;
    let absolute;
    if (checked?.ok === true) {
      absolute = checked.absolute ?? raw;
    } else {
      const error = checked?.error ?? { status: 'error', code: 'INVALID_PATH', message: 'path rejected before resolution' };
      // 只有 read_file 对白名单内精确匹配的受限来源单对象放行；受限来源的目录、其他文件仍拒绝。
      if (options.allowRestrictedBound === true && error.code === 'SOURCE_RESTRICTED' && typeof error.absolute === 'string') {
        boundObject = boundObjectOf(error.absolute);
        if (boundObject !== undefined) absolute = boundObject.path;
        else return { error: { ...error, path: raw } };
      } else {
        // 挂载/盘符查询随本次审查取消或到点而中止（source:'aborted'）：按取消/到点状态交回，不写成路径拒绝。
        if (error?.source === 'aborted') return { error: { ...abortedStop(), path: raw } };
        return { error: { ...error, path: raw } };
      }
    }
    const afterCheck = stop();
    if (afterCheck !== undefined) return { error: { ...afterCheck, path: raw } };
    if (boundObject !== undefined) {
      // 已绑定的单对象也不跳过逐段核对：先按同一份目录项/前缀 lstat 检查每个路径段与链接，
      // 再把同一个归一字符串交给宿主；仅在此对象自己所属的受限存储目录上放行，不枚举其余子项。
      const link = await pathLinkOf(absolute, { cwd, platform, dirEntries, lstat: nodeLstat, signal, deadline: remaining });
      if (link?.stop !== undefined) return { error: { ...link.stop, path: raw }, displayPath: raw };
      if (link?.error !== undefined) return { error: { ...link.error, path: raw }, displayPath: raw };
      if (link?.notFound !== undefined) return { error: { status: 'error', code: 'FS_NOT_FOUND', path: raw, checkedBeforeResolve: true }, displayPath: raw };
      const verification = link?.verifiedBy === undefined ? {} : { verifiedBy: link.verifiedBy, parentUnlistable: link.parentUnlistable === true };
      if (link?.link !== undefined) return { symlink: link.link, displayPath: raw, absolutePath: link.absolutePath, ...verification };
      try {
        const target = await fs.resolve(link?.absolutePath ?? absolute, { cwd, signal });
        const afterResolve = stop();
        if (afterResolve !== undefined) return { error: { ...afterResolve, path: raw }, displayPath: raw };
        return { target, displayPath: target?.displayPath ?? raw, absolutePath: link?.absolutePath ?? absolute, boundObject, ...verification };
      } catch (error) {
        return { error: fsErrorOf(error), displayPath: raw };
      }
    }
    // 第 6 步：对归一后的同一个字符串逐段核对目录项（两个平台共用），不打开目标；
    // 父目录不可列时由 pathLinkOf 按前缀逐段 lstat 做保守回退，成功时带 verifiedBy 标记。
    const link = await pathLinkOf(absolute, { cwd, platform, dirEntries, lstat: nodeLstat, signal, deadline: remaining });
    if (link?.stop !== undefined) return { error: { ...link.stop, path: raw }, displayPath: raw };
    if (link?.error !== undefined) return { error: { ...link.error, path: raw }, displayPath: raw };
    if (link?.notFound !== undefined) return { error: { status: 'error', code: 'FS_NOT_FOUND', path: raw, checkedBeforeResolve: true }, displayPath: raw };
    const verification = link?.verifiedBy === undefined ? {} : { verifiedBy: link.verifiedBy, parentUnlistable: link.parentUnlistable === true };
    if (link?.link !== undefined) return { symlink: link.link, displayPath: raw, absolutePath: link.absolutePath, ...verification };
    const beforeResolve = stop();
    if (beforeResolve !== undefined) return { error: { ...beforeResolve, path: raw } };
    try {
      const target = await fs.resolve(link?.absolutePath ?? raw, { cwd, signal });
      // 解析本身也是一次宿主访问：返回时已取消/到点就不再让调用方继续 stat/read。
      const afterResolve = stop();
      if (afterResolve !== undefined) return { error: { ...afterResolve, path: raw }, displayPath: raw };
      return { target, displayPath: target?.displayPath ?? raw, absolutePath: link?.absolutePath, ...verification };
    } catch (error) {
      return { error: fsErrorOf(error), displayPath: raw };
    }
  };

  async function readFile(args) {
    const pathCheck = pathArg('read_file', args);
    if (pathCheck.error !== undefined) return pathCheck.error;
    const maxBytesCheck = intArg('read_file', args, 'maxBytes', { fallback: READ_FILE_MAX_BYTES, min: 1, max: READ_FILE_MAX_BYTES });
    if (maxBytesCheck.error !== undefined) return maxBytesCheck.error;
    const offsetCheck = intArg('read_file', args, 'offset', { fallback: 0, min: 0, max: Number.MAX_SAFE_INTEGER });
    if (offsetCheck.error !== undefined) return offsetCheck.error;
    const maxBytes = maxBytesCheck.value;
    const offset = offsetCheck.value;
    const resolved = await resolvePath(pathCheck.value, { allowRestrictedBound: true });
    if (resolved.error !== undefined) return resolved.error;
    if (resolved.symlink !== undefined) return symlinkRejection(resolved);
    let info;
    try {
      info = await fs.stat(resolved.target, signal);
    } catch (error) {
      return { ...fsErrorOf(error), path: resolved.displayPath };
    }
    if (info === undefined) return { status: 'error', code: 'FS_NOT_FOUND', path: resolved.displayPath };
    if (info.type === 'directory') return { status: 'error', code: 'FS_NOT_REGULAR_FILE', message: 'path is a directory', path: resolved.displayPath };
    if (info.type !== 'file') return { status: 'error', code: 'FS_NOT_REGULAR_FILE', message: `path is ${info.type}`, path: resolved.displayPath };
    const beforeVersion = info.version;
    if (resolved.boundObject !== undefined) {
      const boundVersion = resolved.boundObject.version;
      if (boundVersion === undefined || beforeVersion === undefined || String(beforeVersion) !== String(boundVersion)) {
        return { status: 'error', code: 'FS_OBJECT_CHANGED', path: resolved.displayPath, offset,
          message: beforeVersion === undefined || boundVersion === undefined ? '无法核对已绑定对象的版本；不读取内容' : '已绑定对象的版本已改变；不读取内容' };
      }
    }
    const size = typeof info.size === 'number' ? info.size : undefined;
    if (size !== undefined && offset >= size) {
      return { status: 'ok', path: resolved.displayPath, size, offset, bytes: 0, chars: 0, truncated: false, content: '', readAt: now(), note: 'offset 位于文件末尾或之后', ...(beforeVersion === undefined ? {} : { version: beforeVersion }), ...verificationOf(resolved) };
    }
    const stopNow = stop();
    if (stopNow !== undefined) return { ...stopNow, path: resolved.displayPath };
    try {
      // 宿主同时提供 readText 与 readByteRange（真实宿主）时按字节窗口严格读取；旧宿主替身或
      // 仅有 readText 的适配器按全文推导同一字节窗口，仍保持严格 UTF-8 与版本核对语义。
      let sourceLength = size;
      let length = size === undefined ? maxBytes : Math.min(maxBytes, Math.max(0, size - offset));
      let chunk;
      let fullBytes;
      let fallbackNote;
      if (typeof fs.readByteRange === 'function') {
        if (length === 0) {
          return { status: 'ok', path: resolved.displayPath, size, offset, bytes: 0, chars: 0, truncated: false, content: '', readAt: now(), note: 'offset 位于文件末尾或之后', ...(beforeVersion === undefined ? {} : { version: beforeVersion }), ...verificationOf(resolved) };
        }
        chunk = await fs.readByteRange(resolved.target, { offset, length }, signal);
      } else if (typeof fs.readText === 'function') {
        const full = await fs.readText(resolved.target, signal);
        fullBytes = new Uint8Array(Buffer.from(full, 'utf8'));
        sourceLength = fullBytes.length;
        length = Math.min(maxBytes, Math.max(0, sourceLength - offset));
        chunk = fullBytes.subarray(offset, offset + length);
        fallbackNote = '宿主未提供 readByteRange；按 readText 全文推导同一字节窗口';
      } else {
        throw Object.assign(new Error('fs.readByteRange and fs.readText are unavailable'), { code: 'FS_IO_ERROR' });
      }
      const view = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      if (view.length === 0) {
        return { status: 'ok', path: resolved.displayPath, size: sourceLength ?? offset, offset, bytes: 0, chars: 0, truncated: false, content: '', readAt: now(), ...(beforeVersion === undefined ? {} : { version: beforeVersion }), ...verificationOf(resolved) };
      }
      // 起点不能落在多字节字符内部：起始字节是续字节（10xxxxxx）即为字符内偏移。
      if ((view[0] & 0xc0) === 0x80) {
        return { status: 'error', code: 'FS_OFFSET_IN_CHARACTER', path: resolved.displayPath, offset,
          message: 'offset 落在多字节 UTF-8 字符内部；请从完整字符边界开始读取（使用上次返回的 nextOffset）' };
      }
      const atEnd = sourceLength === undefined ? view.length < length : offset + view.length >= sourceLength;
      const analyzed = utf8WindowOf(view);
      if (analyzed.invalidAt !== undefined || (analyzed.incomplete > 0 && atEnd)) {
        return { status: 'error', code: 'FS_NOT_TEXT', path: resolved.displayPath, offset,
          note: analyzed.invalidAt !== undefined ? '字节窗口不是有效 UTF-8 文本；宿主未自动改编码' : '文件末尾是不完整的 UTF-8 序列；不把截断字符当作文本' };
      }
      if (analyzed.prefix === 0 && analyzed.incomplete > 0) {
        return { status: 'error', code: 'FS_WINDOW_TOO_SMALL', path: resolved.displayPath, offset, maxBytes,
          requiredBytes: analyzed.required ?? 4,
          message: `maxBytes ${maxBytes} 不足以包含起始处一个完整字符（该字符需 ${analyzed.required ?? 4} 字节）；请增大 maxBytes` };
      }
      const prefix = analyzed.prefix;
      let content;
      try {
        content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(view.subarray(0, prefix));
      } catch {
        return { status: 'error', code: 'FS_NOT_TEXT', path: resolved.displayPath, offset, note: '字节窗口不是有效 UTF-8 文本；宿主未自动改编码' };
      }
      // 读前后比对对象版本：读中同名文件被替换/改写时不把新内容接到旧版本上。
      const afterStop = stop();
      if (afterStop !== undefined) return { ...afterStop, path: resolved.displayPath };
      let after;
      try {
        after = await fs.stat(resolved.target, signal);
      } catch {
        return { status: 'error', code: 'FS_OBJECT_CHANGED', path: resolved.displayPath, offset, message: '读取期间对象已消失或无法核对版本；不返回该段内容' };
      }
      const changed = after === undefined || after.type !== 'file'
        || (beforeVersion !== undefined && after.version !== beforeVersion)
        || (size !== undefined && typeof after.size === 'number' && after.size !== size);
      if (changed) {
        return { status: 'error', code: 'FS_OBJECT_CHANGED', path: resolved.displayPath, offset,
          message: '读取前后对象版本或大小不一致（同名文件可能被替换）；不返回该段内容' };
      }
      const nextOffset = offset + prefix;
      const hasMore = sourceLength !== undefined ? nextOffset < sourceLength : !atEnd;
      const dropped = view.length - prefix;
      return {
        status: 'ok', path: resolved.displayPath, size: size ?? (atEnd ? nextOffset : undefined),
        offset, bytes: prefix, chars: Array.from(content).length,
        truncated: hasMore,
        ...(hasMore ? { nextOffset } : {}),
        content, readAt: now(),
        ...(beforeVersion === undefined ? {} : { version: beforeVersion }),
        ...verificationOf(resolved),
        ...(fallbackNote === undefined && dropped === 0 ? {} : {
          note: [fallbackNote, dropped > 0 ? `窗口末尾 ${dropped} 字节是不完整的多字节字符，已留到下一窗口` : undefined].filter(Boolean).join('；'),
        }),
      };
    } catch (error) {
      return { ...fsErrorOf(error), path: resolved.displayPath, offset };
    }
  }

  async function fileInfo(args) {
    const resolved = await resolvePath(args.path);
    if (resolved.error !== undefined) return resolved.error;
    if (resolved.symlink !== undefined) {
      // 祖先段是链接：路径本身不是链接，但对象只能经链接到达，不解析；与其他工具同样拒绝。
      if (resolved.symlink.final !== true) return symlinkRejection(resolved);
      // 最终段是链接：两个平台统一只报告链接本身，不读目标内容，也不解析或 stat 目标（design §4.3）。
      const link = resolved.symlink;
      return {
        status: 'ok',
        path: resolved.displayPath,
        type: 'symlink',
        symlink: true,
        linkPath: link.path,
        note: '路径本身是符号链接或目录联结点；为避免跟随到网络目标，没有读取链接目标的内容',
        observedAt: now(),
      };
    }
    try {
      const entry = await fs.stat(resolved.target, signal);
      if (entry === undefined) return { status: 'error', code: 'FS_NOT_FOUND', path: resolved.displayPath };
      return {
        status: 'ok',
        path: resolved.displayPath,
        type: entry.type,
        symlink: false,
        size: entry.size,
        // 宿主 ctx.fs 不提供修改时间：如实说明，不推断。
        modifiedAt: null,
        note: '宿主 fs 接口不提供修改时间；读取到的是当前路径解析结果',
        observedAt: now(),
        ...verificationOf(resolved),
      };
    } catch (error) {
      return { ...fsErrorOf(error), path: resolved.displayPath };
    }
  }

  /**
   * `list_dir` 的子项清单：先用 Node 目录项取回全部子项。没有任何链接子项时仍按现有路径调用
   * `ctx.fs.listDir`，保留宿主返回的 `type/size/target`；存在链接子项时不得调用 `ctx.fs.listDir`——
   * 宿主会对每个子项做 `realpath.native`，跟随到链接目标——改由 Node 侧构造清单：普通子项用 `lstat`
   * 取 `type/size`（只有文件带 `size`，与宿主口径一致），链接子项只报 `type: 'symlink'`、不解析目标。
   * @returns {Promise<{entries: object[], links: number, error?: object}>}
   */
  const listChildren = async (absolutePath) => {
    const before = stop();
    if (before !== undefined) return { stop: before };
    let dirents;
    try {
      dirents = await dirEntries(absolutePath);
    } catch (error) {
      return { error: { ...fsErrorOf(error), path: absolutePath } };
    }
    const afterRead = stop();
    if (afterRead !== undefined) return { stop: afterRead };
    const hasLinks = dirents.some((item) => typeof item.isSymbolicLink === 'function' && item.isSymbolicLink());
    // 先对每个直接子项做受限来源路径分流（只比较注入的来源表，不触达子项本身）。
    const sources = new Map();
    let sourcesRestricted = 0;
    let sourcesUnverified = 0;
    const sourceKinds = {};
    for (const dirent of dirents) {
      if (typeof dirent.isSymbolicLink === 'function' && dirent.isSymbolicLink()) { sources.set(dirent.name, undefined); continue; }
      const child = pathModule.join(absolutePath, dirent.name);
      const source = restrictedCheck(child);
      if (source?.status !== 'restricted' && source?.status !== 'unknown') { sources.set(dirent.name, undefined); continue; }
      sources.set(dirent.name, source);
      if (source.status === 'unknown') sourcesUnverified += 1; else sourcesRestricted += 1;
      const kind = typeof source.kind === 'string' ? source.kind : 'unknown';
      sourceKinds[kind] = (sourceKinds[kind] ?? 0) + 1;
    }
    if (windows && !hasLinks && sourcesRestricted === 0 && sourcesUnverified === 0) return { entries: undefined, links: 0, mounts: 0, sourcesRestricted, sourcesUnverified, sourceKinds };
    const decisions = [];
    let links = 0;
    let mounts = 0;
    // 先对每个非链接子项按根用的同一张挂载表核对（只比较路径字符串与挂载表，不触达子项本身），
    // 再决定是否可以 lstat 或交给宿主 listDir（design §4.3“POSIX 子项的挂载核对”）。
    for (const dirent of dirents) {
      const beforeItem = stop();
      if (beforeItem !== undefined) return { stop: beforeItem };
      if (typeof dirent.isSymbolicLink === 'function' && dirent.isSymbolicLink()) {
        links += 1;
        decisions.push({ link: true });
        continue;
      }
      const source = sources.get(dirent.name);
      if (source !== undefined) {
        decisions.push({ link: false, skipped: true, source });
        continue;
      }
      if (!windows) {
        const decision = await mountDecision(pathModule.join(absolutePath, dirent.name));
        const afterMount = stop();
        if (afterMount !== undefined) return { stop: afterMount };
        if (decision.aborted) return { stop: abortedStop() };
        if (!decision.allowed) {
          mounts += 1;
          decisions.push({ link: false, skipped: true });
          continue;
        }
      }
      decisions.push({ link: false, skipped: false });
    }
    if (links === 0 && mounts === 0 && sourcesRestricted === 0 && sourcesUnverified === 0) return { entries: undefined, links: 0, mounts: 0, sourcesRestricted, sourcesUnverified, sourceKinds };
    const entries = [];
    for (let index = 0; index < dirents.length; index += 1) {
      const dirent = dirents[index];
      const beforeItem = stop();
      if (beforeItem !== undefined) return { stop: beforeItem };
      const decision = decisions[index];
      if (decision.link) {
        entries.push({ name: dirent.name, type: 'symlink', size: undefined });
        continue;
      }
      if (decision.source !== undefined) {
        // 受限来源或来源范围不明：保留目录项名称与类型，标注排除原因；不 lstat、不 realpath、不读内容。
        entries.push({
          name: dirent.name,
          type: typeOfDirent(dirent) ?? 'other',
          excluded: decision.source.status === 'restricted' ? 'restricted-source' : 'source-unverified',
          sourceKind: typeof decision.source.kind === 'string' ? decision.source.kind : 'unknown',
        });
        continue;
      }
      if (decision.skipped) {
        // 被挂载核对跳过的子项保留名称与目录项类型，不 lstat、不 realpath；不写 size 等宿主字段。
        entries.push({ name: dirent.name, type: typeOfDirent(dirent) ?? 'other' });
        continue;
      }
      let info;
      try {
        info = await nodeLstat(pathModule.join(absolutePath, dirent.name));
      } catch (error) {
        // 子项在列目录与 lstat 之间消失：漏掉这一项；其他失败（权限等）保留条目、按 other 报告。
        if (errorOf(error).code === 'ENOENT') continue;
        entries.push({ name: dirent.name, type: 'other', size: undefined });
        continue;
      }
      const afterLstat = stop();
      if (afterLstat !== undefined) return { stop: afterLstat };
      entries.push({ name: dirent.name, type: info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other', size: info.isFile() ? info.size : undefined });
    }
    return { entries, links, mounts, sourcesRestricted, sourcesUnverified, sourceKinds };
  };

  async function listDir(args) {
    const pathCheck = pathArg('list_dir', args);
    if (pathCheck.error !== undefined) return pathCheck.error;
    if (args.cursor !== undefined && args.offset !== undefined) return invalidArgs('list_dir', 'cursor', 'cursor 与 offset 互斥：使用 cursor 续查时不要同时给出 offset');
    if (args.cursor !== undefined && typeof args.cursor !== 'string') return invalidArgs('list_dir', 'cursor', 'cursor must be a string copied from nextCursor');
    const limitCheck = intArg('list_dir', args, 'limit', { fallback: LIST_DIR_MAX, min: 1, max: LIST_DIR_MAX });
    if (limitCheck.error !== undefined) return limitCheck.error;
    const offsetCheck = intArg('list_dir', args, 'offset', { fallback: 0, min: 0, max: Number.MAX_SAFE_INTEGER });
    if (offsetCheck.error !== undefined) return offsetCheck.error;
    const limit = limitCheck.value;
    const resolved = await resolvePath(pathCheck.value);
    if (resolved.error !== undefined) return resolved.error;
    if (resolved.symlink !== undefined) return symlinkRejection(resolved);
    try {
      const info = await fs.stat(resolved.target, signal);
      if (info === undefined) return { status: 'error', code: 'FS_NOT_FOUND', path: resolved.displayPath };
      if (info.type !== 'directory') return { status: 'error', code: 'FS_NOT_DIRECTORY', message: `path is ${info.type}`, path: resolved.displayPath };
      const stopNow = stop();
      if (stopNow !== undefined) return { ...stopNow, path: resolved.displayPath };
      const objectVersion = objectVersionOf(info, resolved);
      const binding = digestOf({ tool: 'list_dir', path: resolved.absolutePath ?? resolved.displayPath });
      let offset = offsetCheck.value;
      let cursorPayload;
      if (args.cursor !== undefined) {
        cursorPayload = parseCursor(args.cursor);
        if (cursorPayload === undefined || cursorPayload.tool !== 'list_dir') {
          return { status: 'error', code: 'CURSOR_INVALID', path: resolved.displayPath, message: 'cursor 无效或不属于 list_dir；请从上次返回的 nextCursor 原样续查' };
        }
        if (cursorPayload.binding !== binding) {
          return { status: 'error', code: 'CURSOR_MISMATCH', path: resolved.displayPath, message: 'cursor 绑定的路径与本次调用不一致；不能用于其他目录' };
        }
        if (cursorPayload.objectVersion !== objectVersion) {
          return { status: 'error', code: 'CURSOR_EXPIRED', path: resolved.displayPath, message: '目录版本已变化，cursor 已失效；请从 offset=0 重新列举' };
        }
        offset = cursorPayload.state?.offset;
        if (!Number.isSafeInteger(offset) || offset < 0) return { status: 'error', code: 'CURSOR_INVALID', path: resolved.displayPath, message: 'cursor 的续查位置无效' };
      }
      // 目标目录已通过祖先与最终段检查；Node 侧按同一绝对路径取目录项。
      const children = await listChildren(resolved.absolutePath ?? resolved.displayPath);
      if (children.stop !== undefined) return { ...children.stop, path: resolved.displayPath, offset, entries: [], nextOffset: offset };
      if (children.error !== undefined) return children.error;
      let sorted;
      let linksNote;
      let mountNote;
      if (children.entries === undefined) {
        // 没有链接子项，POSIX 上也没有子项被挂载核对跳过：沿用宿主清单，保留 type/size/target。
        sorted = [...(await fs.listDir(resolved.target, signal))].sort(byName);
      } else {
        sorted = children.entries.sort(byName);
        if (children.links > 0) linksNote = `含 ${children.links} 个链接项，未解析目标`;
        if (children.mounts > 0) mountNote = mountSkippedText('zh', children.mounts);
      }
      const afterList = stop();
      if (afterList !== undefined) return { ...afterList, path: resolved.displayPath, offset, entries: [], nextOffset: offset };
      // 续查按名称顺序的序号：同一目录从 nextOffset 接着列，不要求模型缩小范围。
      const selected = sorted.slice(offset, offset + limit);
      const hasMore = offset + selected.length < sorted.length;
      const sourceKinds = children.sourceKinds ?? {};
      const sourcesRestricted = children.sourcesRestricted ?? 0;
      const sourcesUnverified = children.sourcesUnverified ?? 0;
      const sourceNotes = [];
      if (sourcesRestricted > 0) sourceNotes.push(`已排除受限来源 ${sourcesRestricted} 项（${Object.entries(sourceKinds).map(([kind, count]) => `${kind}=${count}`).join('，')}）`);
      if (sourcesUnverified > 0) sourceNotes.push(`来源范围无法确认 ${sourcesUnverified} 项，未作为本机内容列出`);
      const notes = [linksNote, mountNote, ...sourceNotes].filter((text) => typeof text === 'string' && text.length > 0);
      const noteText = notes.length === 0 ? undefined : notes.join('；');
      const nextOffset = hasMore ? offset + selected.length : undefined;
      const nextCursor = hasMore ? signCursor({ v: 1, tool: 'list_dir', binding, objectVersion, state: { offset: nextOffset } }) : undefined;
      return {
        status: 'ok',
        path: resolved.displayPath,
        total: sorted.length,
        offset,
        returned: selected.length,
        entries: selected.map((entry) => ({
          name: entry.name, type: entry.type,
          ...(Object.hasOwn(entry, 'size') ? { size: entry.size } : {}),
          ...(entry.excluded === undefined ? {} : { excluded: entry.excluded, sourceKind: entry.sourceKind }),
        })),
        truncated: hasMore,
        hasMore,
        ...(nextOffset === undefined ? {} : { nextOffset, nextCursor }),
        listedAt: now(),
        ...(versionFieldOf(info) ?? {}),
        ...verificationOf(resolved),
        ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
        ...(linksNote === undefined ? {} : { linksSkipped: children.links }),
        ...(mountNote === undefined ? {} : { mountsSkipped: children.mounts }),
        ...(sourcesRestricted === 0 ? {} : { sourcesRestricted, sourceKinds }),
        ...(sourcesUnverified === 0 ? {} : { sourcesUnverified }),
        ...(noteText === undefined ? {} : { note: noteText }),
        ...(offset > 0 && selected.length === 0 && noteText === undefined ? { note: 'offset 位于目录末尾或之后（目录项在两次调用之间可能变化）' } : {}),
      };
    } catch (error) {
      return { ...fsErrorOf(error), path: resolved.displayPath };
    }
  }

  /**
   * 通用遍历：广度优先，每个目录内按名称排序，使同一棵树的遍历顺序稳定、续查位置可复现。
   * 目录迭代用 Node 目录项（design §4.3）：`Dirent.isSymbolicLink()` 为真的子项计入 `symlinksSkipped` 并跳过，
   * 不对它调用 `ctx.fs.resolve`、`readlink`，也不对它的目标调用 `lstat`／`stat`——目录项只说明“这一项是链接”，
   * 指向目录还是文件不判定（Node 24 上目录联结点、目录符号链接、文件符号链接的 `Dirent`、`lstat`、`readlink`
   * 表现完全相同，不触达目标就分不开；触达目标可能是网络访问）。需要进入的子目录与需要读取的文件再由
   * `ctx.fs.resolve` 取目标——子项已由目录项确认不是链接，不会跟随到链接目标。
   * `resume`（可选）是上次停下的位置 `{ path, line? }`：遇到该路径之前只计数不处理（目录照常入队以保持顺序），
   * 遇到后从该处继续；`line` 省略表示该文件上次已查完、整份跳过。遍历结束仍未遇到则 `cursorFound=false`。
   * 被跳过的条目不计入 `entriesSeen`，也不占条目上限，保证每次续查都有进展。
   * 对每个非目录项调用 `visit`（带 `fromLine` 表示该文件从第几行开始查），返回 `false` 停止。
   */
  async function walk(root, limits, visit, resume) {
    const queue = [{ target: root.target, absolutePath: root.absolutePath ?? root.displayPath, displayPath: root.displayPath, rel: '', depth: 0 }];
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
      let dirents;
      try {
        dirents = await dirEntries(current.absolutePath);
      } catch (error) {
        // 列目录期间取消或到点：立即停止，不把中止记成目录错误。
        const stopInRead = stop();
        if (stopInRead !== undefined) {
          stopped = stopInRead;
          break;
        }
        if (!skipping) visit({ kind: 'dir-error', dir: current, error: errorOf(error) });
        continue;
      }
      // 每次 await 之后、读下一项之前检查取消与剩余时限。
      const stopAfterRead = stop();
      if (stopAfterRead !== undefined) {
        stopped = stopAfterRead;
        if (!skipping && dirents.length > 0) pendingFile = joinDisplay(current.displayPath, [...dirents].sort(byName)[0].name);
        break;
      }
      for (const dirent of [...dirents].sort(byName)) {
        const childAbsolute = pathModule.join(current.absolutePath, dirent.name);
        const childDisplay = joinDisplay(current.displayPath, dirent.name);
        const rel = current.rel.length === 0 ? dirent.name : `${current.rel}/${dirent.name}`;
        const stopEntry = stop();
        if (stopEntry !== undefined) {
          stopped = stopEntry;
          if (!skipping && dirent.isDirectory() !== true) pendingFile = childDisplay;
          break;
        }
        iterated += 1;
        let isLink = typeof dirent.isSymbolicLink === 'function' && dirent.isSymbolicLink();
        let isDirectory = !isLink && dirent.isDirectory() === true;
        // 受限来源与来源范围不明：在挂载核对、lstat、resolve、入队之前分流，整个子树不访问。
        if (!isLink) {
          const source = restrictedCheck(childAbsolute);
          if (source?.status === 'restricted' || source?.status === 'unknown') {
            if (!skipping) visit({ kind: 'source-skipped', source, entry: { name: dirent.name, type: typeOfDirent(dirent) ?? 'other' }, rel, displayPath: childDisplay });
            continue;
          }
        }
        // POSIX 子项在 lstat／resolve／入队前按根用的同一张挂载表核对（design §4.3、§4.4）：
        // 关闭时 network 与 unknown、开启时 unknown 的整个子树不访问；被跳过的子目录不进入队列、不计数，只记 mountsSkipped。
        if (!windows && !isLink) {
          const decision = await mountDecision(childAbsolute);
          const stopAfterMount = stop();
          if (decision.aborted || stopAfterMount !== undefined) {
            stopped = stopAfterMount ?? abortedStop();
            if (!skipping && !isDirectory) pendingFile = childDisplay;
            break;
          }
          if (!decision.allowed) {
            if (!skipping) visit({ kind: 'mount-skipped', entry: { name: dirent.name, type: typeOfDirent(dirent) ?? 'other' }, rel, displayPath: childDisplay });
            continue;
          }
        }
        // 目录项类型未知（文件系统未给出 d_type）时用 Node lstat 补定；Windows 常规文件系统不会走到这里。
        if (!isLink && !isDirectory && typeOfDirent(dirent) === undefined) {
          try {
            const info = await nodeLstat(childAbsolute);
            isLink = info.isSymbolicLink();
            isDirectory = !isLink && info.isDirectory();
          } catch {
            // 子项已消失或不可读：按文件处理，后续 resolve 失败时记为不可读。
          }
          const stopAfterType = stop();
          if (stopAfterType !== undefined) {
            stopped = stopAfterType;
            if (!skipping) pendingFile = childDisplay;
            break;
          }
        }
        let fromLine;
        if (skipping && sameDisplayPath(childDisplay, resume.path)) {
          skipping = false;
          cursorFound = true;
          // 续查位置恰好停在链接项上（上次到界时它尚未计数）：计一次数后跳过，与下方不在续查位置上的链接同一口径；
          // 否则只带 afterPath 续查时它会落在“该文件已查完”的分支里，两次都不计数。
          if (isLink) {
            visit({ kind: 'symlink-skipped', entry: { name: dirent.name, type: 'symlink' }, rel, displayPath: childDisplay });
            continue;
          }
          if (!isDirectory && resume.line === undefined) continue;
          fromLine = resume.line;
        }
        // 链接子项不跟随：不取目标、不读内容、不 readlink，只计数；指向目录还是文件不判定。
        if (isLink) {
          if (!skipping) visit({ kind: 'symlink-skipped', entry: { name: dirent.name, type: 'symlink' }, rel, displayPath: childDisplay });
          continue;
        }
        if (skipping) {
          // 续查游标之前的目录仍按原 BFS 顺序入队，但不解析、不访问、不计数；只保留目录项
          // 已确认的路径，等越过游标后再由正常分支处理其子项。否则游标前的子目录永远不会
          // 进入队列，续页会漏掉其中的文件。
          if (isDirectory && current.depth + 1 <= limits.maxDepth) {
            queue.push({ absolutePath: childAbsolute, displayPath: childDisplay, rel, depth: current.depth + 1 });
          }
          continue;
        }
        let target;
        try {
          // 子项已由目录项确认不是链接，对它调用 `ctx.fs.resolve` 不会跟随到链接目标。
          target = await fs.resolve(childAbsolute, { signal });
        } catch (error) {
          // 解析因取消或到点中止：立即停止，不把中止记成不可读条目。
          const stopInResolve = stop();
          if (stopInResolve !== undefined) {
            stopped = stopInResolve;
            if (!isDirectory) pendingFile = childDisplay;
            break;
          }
          visit(isDirectory ? { kind: 'dir-error', dir: { displayPath: childDisplay }, error: errorOf(error) } : { kind: 'entry-error', entry: { name: dirent.name, type: 'file' }, rel, displayPath: childDisplay, error: errorOf(error) });
          continue;
        }
        const stopAfterResolve = stop();
        if (stopAfterResolve !== undefined) {
          stopped = stopAfterResolve;
          if (!isDirectory) pendingFile = childDisplay;
          break;
        }
        if (isDirectory) {
          if (current.depth + 1 > limits.maxDepth) {
            visit({ kind: 'depth-cut', entry: { name: dirent.name, type: 'directory' }, rel, displayPath: childDisplay });
            continue;
          }
          queue.push({ target, absolutePath: childAbsolute, displayPath: childDisplay, rel, depth: current.depth + 1 });
          continue;
        }
        entriesSeen += 1;
        // 文件内容仍经 `ctx.fs` 读取；目标句柄由 `resolve` 取得，不用宿主已跟随链接的 `entry.target`。
        const size = await fileSizeOf(target);
        const stopAfterSize = stop();
        if (stopAfterSize !== undefined) {
          // 这个文件还没读：续查从它开头继续。
          stopped = stopAfterSize;
          pendingFile = childDisplay;
          break;
        }
        const goOn = await visit({ kind: 'entry', entry: { name: dirent.name, type: 'file', size }, rel, displayPath: childDisplay, parent: current, fromLine, target });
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
        if (iterated % 50 === 0) {
          await yieldToLoop();
          const stopAfterYield = stop();
          if (stopAfterYield !== undefined) {
            stopped = stopAfterYield;
            break;
          }
        }
      }
      if (stopped !== undefined) break;
    }
    return { entriesSeen, dirsSeen, stopped, cursorFound, lastFile, pendingFile };
  }

  /** 普通文件的大小（经宿主 `stat`，目标已由 `resolve` 取得且不是链接）；取不到时为 undefined，不阻断遍历。 */
  const fileSizeOf = async (target) => {
    try {
      const info = await fs.stat(target, signal);
      return info?.type === 'file' && typeof info.size === 'number' ? info.size : undefined;
    } catch {
      return undefined;
    }
  };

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
    if (args.cursor !== undefined && (args.afterPath !== undefined || args.afterLine !== undefined)) {
      return invalidArgs('search_files', 'cursor', 'cursor 与 afterPath/afterLine 互斥：使用 cursor 续查时不要同时给出旧续查位置');
    }
    if (args.cursor !== undefined && typeof args.cursor !== 'string') return invalidArgs('search_files', 'cursor', 'cursor must be a string copied from nextCursor');
    let { resume, invalid } = parseResume(args);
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
    const stats = { files: 0, filesSkippedLarge: 0, filesBinary: 0, filesUnreadable: 0, symlinksSkipped: 0, mountsSkipped: 0, sourcesSkipped: 0, sourcesUnverified: 0, sourceKinds: {}, bytes: 0, depthCuts: 0, dirs: 0, dirErrors: 0 };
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
      const stopAfterStat = stop();
      if (stopAfterStat !== undefined) return { ...stopAfterStat, path: resolved.displayPath };
      const objectVersion = objectVersionOf(info, resolved);
      const binding = digestOf({
        tool: 'search_files', path: resolved.absolutePath ?? resolved.displayPath,
        query, caseSensitive, maxDepth: limits.maxDepth,
      });
      if (args.cursor !== undefined) {
        const payload = parseCursor(args.cursor);
        if (payload === undefined || payload.tool !== 'search_files') return { status: 'error', code: 'CURSOR_INVALID', path: resolved.displayPath, message: 'cursor 无效或不属于 search_files；请从上次返回的 nextCursor 原样续查' };
        if (payload.binding !== binding) return { status: 'error', code: 'CURSOR_MISMATCH', path: resolved.displayPath, message: 'cursor 绑定的路径、查询词、大小写或深度与本次调用不一致' };
        if (payload.objectVersion !== objectVersion) return { status: 'error', code: 'CURSOR_EXPIRED', path: resolved.displayPath, message: '搜索根的对象版本已变化，cursor 已失效；请重新搜索' };
        const state = payload.state;
        if (state === null || typeof state !== 'object' || typeof state.path !== 'string' || state.path.length === 0
          || (state.line !== undefined && (!Number.isInteger(state.line) || state.line < 1))) {
          return { status: 'error', code: 'CURSOR_INVALID', path: resolved.displayPath, message: 'cursor 的续查位置无效' };
        }
        resume = { path: state.path, ...(state.line === undefined ? {} : { line: state.line }) };
      }
      const cursorFields = (nextAfter) => (nextAfter === undefined ? {} : {
        nextCursor: signCursor({ v: 1, tool: 'search_files', binding, objectVersion, state: { path: nextAfter.path, ...(nextAfter.line === undefined ? {} : { line: nextAfter.line }) } }),
      });
      const walkResult = await walk(resolved, limits, async (item) => {
        if (item.kind === 'dir-error') {
          stats.dirErrors += 1;
          if (dirErrorPaths.length < CUT_PATHS_MAX) dirErrorPaths.push(item.dir.displayPath);
          return true;
        }
        // 受限来源与来源范围不明：分别计数，不计入扫描，不当作零匹配。
        if (item.kind === 'source-skipped') {
          const kind = typeof item.source?.kind === 'string' ? item.source.kind : 'unknown';
          stats.sourceKinds[kind] = (stats.sourceKinds[kind] ?? 0) + 1;
          if (item.source?.status === 'unknown') stats.sourcesUnverified += 1;
          else stats.sourcesSkipped += 1;
          return true;
        }
        // 链接子项不跟随：统一计数，不读取目标，指向目录还是文件不判定。
        if (item.kind === 'symlink-skipped') {
          stats.symlinksSkipped += 1;
          return true;
        }
        if (item.kind === 'mount-skipped') {
          stats.mountsSkipped += 1;
          return true;
        }
        if (item.kind === 'depth-cut') {
          stats.depthCuts += 1;
          if (depthCutPaths.length < CUT_PATHS_MAX) depthCutPaths.push(item.displayPath);
          return true;
        }
        // 子项在目录项与 `ctx.fs.resolve` 之间消失或不可解析：记为不可读，不中断扫描。
        if (item.kind === 'entry-error') {
          stats.filesUnreadable += 1;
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
          text = await fs.readText(item.target, signal);
        } catch (error) {
          // 读取因取消或到点中止：立即停止，不把中止记成二进制或不可读。
          const stopInRead = stop();
          if (stopInRead !== undefined) {
            stopAt = { path: item.displayPath, line: 1 };
            return stopInRead;
          }
          const code = errorOf(error).code;
          if (code === 'FS_NOT_TEXT' || code === 'FS_TOO_LARGE') stats.filesBinary += 1;
          else stats.filesUnreadable += 1;
          return true;
        }
        // 读完这个文件后先检查取消与剩余时限，到点就不再扫描正文（从本次应扫的第一行续查）。
        stats.bytes += Buffer.byteLength(text, 'utf8');
        const lines = text.split('\n');
        const folded = caseSensitive ? lines : lines.map((line) => line.toLowerCase());
        const firstLine = typeof item.fromLine === 'number' ? Math.max(1, Math.min(item.fromLine, lines.length + 1)) : 1;
        const stopAfterRead = stop();
        if (stopAfterRead !== undefined) {
          stopAt = { path: item.displayPath, line: firstLine };
          return stopAfterRead;
        }
        const startIndex = firstLine - 1;
        if (needle.includes('\n')) {
          // 查询词跨行：在拼接后的全文里匹配，命中行与列按匹配起始位置计算，不把跨行查询拆成单行词。
          const starts = [0];
          for (let index = 0; index < text.length; index += 1) if (text[index] === '\n') starts.push(index + 1);
          const lineIndexAt = (offset) => {
            let low = 0;
            let high = starts.length - 1;
            while (low < high) {
              const mid = (low + high + 1) >> 1;
              if (starts[mid] <= offset) low = mid; else high = mid - 1;
            }
            return low;
          };
          const haystack = caseSensitive ? text : text.toLowerCase();
          let searchFrom = starts[startIndex] ?? 0;
          for (;;) {
            const stopMatch = stop();
            if (stopMatch !== undefined) {
              stopAt = { path: item.displayPath, line: lineIndexAt(searchFrom) + 1 };
              return stopMatch;
            }
            const matchAt = haystack.indexOf(needle, searchFrom);
            if (matchAt < 0) break;
            const hitLineIndex = lineIndexAt(matchAt);
            if (hitLineIndex < startIndex) {
              searchFrom = matchAt + 1;
              continue;
            }
            const rawLine = lines[hitLineIndex] ?? '';
            const column = matchAt - (starts[hitLineIndex] ?? 0) + 1;
            const textOut = rawLine.length <= HIT_EXCERPT_CHARS ? rawLine : `${rawLine.slice(0, HIT_EXCERPT_CHARS)}…`;
            hits.push({ path: item.displayPath, line: hitLineIndex + 1, column, lineLength: Array.from(rawLine).length, text: textOut, matchText: needle });
            if (hits.length >= maxHits) {
              truncated = true;
              stopAt = { path: item.displayPath, line: hitLineIndex + 2 };
              return false;
            }
            searchFrom = matchAt + Math.max(1, needle.length);
          }
        } else {
          for (let index = startIndex; index < lines.length; index += 1) {
            // 每次迭代前检查取消与剩余时限：长文件也不在停止后继续扫描正文。
            const stopLine = stop();
            if (stopLine !== undefined) {
              stopAt = { path: item.displayPath, line: index + 1 };
              return stopLine;
            }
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
        }
        return true;
      }, resume);
      if (walkResult.stopped !== undefined && walkResult.stopped.status !== 'ok') stopNow = walkResult.stopped;
      // 遍历因条目上限停下（尚未处理到文件上限）时扫描同样不完整，如实标截断。
      if (walkResult.stopped?.reason === 'limit' && hits.length < maxHits) truncated = true;
      stats.dirs = walkResult.dirsSeen;
      // 中止或达到条目上限时遍历没有跑完，不能据此断言游标已丢失；先交回停止／截断结果，
      // 续查位置保持不变。
      if (resume !== undefined && walkResult.cursorFound !== true && walkResult.stopped === undefined) {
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
        return { ...stopNow, path: resolved.displayPath, query, ...(resume === undefined ? {} : { afterPath: resume.path }), ...(args.cursor === undefined ? {} : { cursor: args.cursor }), hits, ...extra, ...continueFields(nextAfter), ...cursorFields(nextAfter), note: noteWithSkips('到点或取消前已取得的命中保留', stats) };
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
          ...verificationOf(resolved),
          ...continueFields(nextAfter),
          ...cursorFields(nextAfter),
          ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
          note: noteWithSkips('搜索无命中不证明没有限制或撤销', stats),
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
        ...verificationOf(resolved),
        ...continueFields(nextAfter),
        ...cursorFields(nextAfter),
        ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
        ...(stats.mountsSkipped > 0 || stats.sourcesSkipped > 0 || stats.sourcesUnverified > 0 ? { note: noteWithSkips(undefined, stats) } : {}),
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
    if (args.cursor !== undefined && (args.afterPath !== undefined || args.afterLine !== undefined)) {
      return invalidArgs('find_files', 'cursor', 'cursor 与 afterPath/afterLine 互斥：使用 cursor 续查时不要同时给出旧续查位置');
    }
    if (args.cursor !== undefined && typeof args.cursor !== 'string') return invalidArgs('find_files', 'cursor', 'cursor must be a string copied from nextCursor');
    let { resume, invalid } = parseResume(args);
    if (invalid === true) return { status: 'error', code: 'INVALID_PATH', message: 'afterPath must be a non-empty string and afterLine a positive integer, copied from nextAfterPath/nextAfterLine', path: resolved.displayPath };
    const maxDepth = clampInt(args.maxDepth, FIND_LIMITS.maxDepth, 0, FIND_LIMITS.maxDepth);
    const maxResults = clampInt(args.maxResults, FIND_LIMITS.maxResults, 1, FIND_LIMITS.maxResults);
    const results = [];
    const stats = { entriesSeen: 0, filesUnreadable: 0, symlinksSkipped: 0, mountsSkipped: 0, sourcesSkipped: 0, sourcesUnverified: 0, sourceKinds: {}, depthCuts: 0, dirErrors: 0 };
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
      const stopAfterStat = stop();
      if (stopAfterStat !== undefined) return { ...stopAfterStat, path: resolved.displayPath };
      const objectVersion = objectVersionOf(info, resolved);
      const binding = digestOf({
        tool: 'find_files', path: resolved.absolutePath ?? resolved.displayPath,
        pattern: args.pattern, maxDepth,
      });
      if (args.cursor !== undefined) {
        const payload = parseCursor(args.cursor);
        if (payload === undefined || payload.tool !== 'find_files') return { status: 'error', code: 'CURSOR_INVALID', path: resolved.displayPath, message: 'cursor 无效或不属于 find_files；请从上次返回的 nextCursor 原样续查' };
        if (payload.binding !== binding) return { status: 'error', code: 'CURSOR_MISMATCH', path: resolved.displayPath, message: 'cursor 绑定的路径、pattern 或深度与本次调用不一致' };
        if (payload.objectVersion !== objectVersion) return { status: 'error', code: 'CURSOR_EXPIRED', path: resolved.displayPath, message: '查找根的对象版本已变化，cursor 已失效；请重新查找' };
        const state = payload.state;
        if (state === null || typeof state !== 'object' || typeof state.path !== 'string' || state.path.length === 0
          || (state.line !== undefined && (!Number.isInteger(state.line) || state.line < 1))) {
          return { status: 'error', code: 'CURSOR_INVALID', path: resolved.displayPath, message: 'cursor 的续查位置无效' };
        }
        resume = { path: state.path, ...(state.line === undefined ? {} : { line: state.line }) };
      }
      const cursorFields = (nextAfter) => (nextAfter === undefined ? {} : {
        nextCursor: signCursor({ v: 1, tool: 'find_files', binding, objectVersion, state: { path: nextAfter.path, ...(nextAfter.line === undefined ? {} : { line: nextAfter.line }) } }),
      });
      const walkResult = await walk(resolved, { maxDepth, maxEntries: FIND_LIMITS.maxEntries }, (item) => {
        if (item.kind === 'dir-error') {
          stats.dirErrors += 1;
          if (dirErrorPaths.length < CUT_PATHS_MAX) dirErrorPaths.push(item.dir.displayPath);
          return true;
        }
        // 受限来源与来源范围不明：分别计数，不进入结果，不当作路径不存在。
        if (item.kind === 'source-skipped') {
          const kind = typeof item.source?.kind === 'string' ? item.source.kind : 'unknown';
          stats.sourceKinds[kind] = (stats.sourceKinds[kind] ?? 0) + 1;
          if (item.source?.status === 'unknown') stats.sourcesUnverified += 1;
          else stats.sourcesSkipped += 1;
          return true;
        }
        // 链接子项不跟随：统一计数，不进入结果，指向目录还是文件不判定。
        if (item.kind === 'symlink-skipped') {
          stats.symlinksSkipped += 1;
          return true;
        }
        if (item.kind === 'mount-skipped') {
          stats.mountsSkipped += 1;
          return true;
        }
        if (item.kind === 'depth-cut') {
          stats.depthCuts += 1;
          if (depthCutPaths.length < CUT_PATHS_MAX) depthCutPaths.push(item.displayPath);
          return true;
        }
        // 子项在目录项与 `ctx.fs.resolve` 之间消失或不可解析：不进入结果，如实计入不可读。
        if (item.kind === 'entry-error') {
          stats.filesUnreadable += 1;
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
      // 同 search_files：中止／条目上限不等于游标丢失，先交回停止或截断结果。
      if (resume !== undefined && walkResult.cursorFound !== true && walkResult.stopped === undefined) {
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
        return { ...stopNow, path: resolved.displayPath, ...(resume === undefined ? {} : { afterPath: resume.path }), ...(args.cursor === undefined ? {} : { cursor: args.cursor }), results, ...extra, ...continueFields(nextAfter), ...cursorFields(nextAfter), ...(stats.mountsSkipped > 0 || stats.sourcesSkipped > 0 || stats.sourcesUnverified > 0 ? { note: noteWithSkips(undefined, stats) } : {}) };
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
          ...verificationOf(resolved),
          ...continueFields(nextAfter),
          ...cursorFields(nextAfter),
          ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
          note: noteWithSkips('无匹配路径不证明目标不存在于未扫描范围', stats),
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
        ...verificationOf(resolved),
        ...continueFields(nextAfter),
        ...cursorFields(nextAfter),
        ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
        ...(stats.mountsSkipped > 0 || stats.sourcesSkipped > 0 || stats.sourcesUnverified > 0 ? { note: noteWithSkips(undefined, stats) } : {}),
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
      const definition = FS_TOOL_DEFINITIONS.find((item) => item.name === name);
      if (definition === undefined) {
        state.failures += 1;
        return { status: 'error', code: 'UNSUPPORTED_OPERATION', message: '调查工具不支持该操作', tool: String(name) };
      }
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        state.failures += 1;
        return { status: 'error', code: 'INVALID_ARGUMENTS', tool: name, message: 'arguments must be an object' };
      }
      const allowed = new Set(Object.keys(definition.parameters?.properties ?? {}));
      for (const key of Object.keys(args)) {
        if (!allowed.has(key)) {
          state.failures += 1;
          return { status: 'error', code: 'INVALID_ARGUMENTS', tool: name, argument: key, message: `unknown argument: ${key}` };
        }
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
