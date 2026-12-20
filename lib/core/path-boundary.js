/**
 * Windows 路径规范化、分类与调用宿主文件接口之前的边界（design §4.3、§4.4）。
 *
 * `check` 按 design §4.3 的第 1—5 步处理每个进入调查的路径：规范化写法 → 分类 → 归一（只消去 `.` 与 `..`，
 * `..` 在根处截止，不剥尾随点或空格）→ 根复核与第一份清单的形态判定 → 按本次申请的共享盘读取设置核对
 * 形态与盘符。全程只做字符串处理与本地盘符表查询，不读目录项、不调用 `ctx.fs`；通过时交回归一后的绝对
 * 路径，调用方用它逐段核对目录项，并把同一个字符串交给宿主（第 6 步在 `fs-tools.js` 的 `pathLinkOf`）。
 * 原始写法只用于错误里的 `path` 字段。
 *
 * 共享盘读取关闭（默认）时 UNC、网络盘符与类型无法确认的盘符在访问之前被拒；开启时 UNC 与盘符直接通过、
 * 不查盘符表，也不启动盘符查询子进程。设备命名空间、URI 与无根分隔符的盘符相对路径两种设置下都拒绝。
 * 非 Windows 平台按本地挂载表判断执行目录与目标路径的挂载类别（design §4.4）：`network` 关闭时拒绝、
 * 开启时放行；有挂载表时 `unknown`（类型不在闭集）两种设置下都跳过；没有挂载表（`source: 'unavailable'`）时
 * 关闭态按 `unknown` 跳过，开启态无表可查、直接进入第 6 步；取消或到点中止（`source: 'aborted'`）不当作没有表。
 * 只有 `local` 路径（以及开启态无表可查的路径）进入第 6 步。挂载表读取只来自本地 procfs 或固定只读命令，不触达目标路径。
 *
 * @module dsh-approve-for-me/core/path-boundary
 */
import path from 'node:path';
import { createDriveTypes, mountClassOfType, mountEntryFor } from './drive-types.js';
import { createRestrictedSources, restrictedSourceCode } from './restricted-sources.js';

const NS_QUESTION = '\\\\?\\';
const NS_DEVICE = '\\\\.\\';
/** Win32 保留设备名（含带扩展名的写法，如 `NUL.txt`）：按字符串判定，不读目录项。 */
const RESERVED_DEVICE_NAME_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\..*)?$/iu;
/** 8.3 短名形态：`~` 后接数字结尾（`PROGRA~1`），或短名主体后带扩展名（`LONGFI~1.TXT`）。 */
const SHORT_NAME_SHAPE_RE = /~\d+(?:\.[^./\\]*)?$/u;

/**
 * 规范化写法（design §4.3 第 1 步）：正斜杠写成反斜杠；`\\?\C:\…` 改写为 `C:\…`、`\\?\UNC\server\share\…`
 * 改写为 `\\server\share\…`（前缀不区分大小写）。其余带 `\\?\` 或 `\\.\` 的写法原样保留，由 `classifyPath` 归为设备。
 * 规范化必须先于消去 `..`：Node 对 `\\?\C:\a\b\..\..\..\PhysicalDrive0` 会越过盘符根落到设备命名空间。
 * @param {string} raw
 * @param {{platform?: string}} [options]
 * @returns {string}
 */
export function normalizePathSpelling(raw, { platform = process.platform } = {}) {
  if (typeof raw !== 'string' || raw.length === 0 || platform !== 'win32') return raw;
  const win = raw.replace(/\//gu, '\\');
  if (!win.startsWith(NS_QUESTION)) return win;
  const rest = win.slice(NS_QUESTION.length);
  if (/^UNC(?:\\|$)/iu.test(rest)) return `\\\\${rest.replace(/^UNC\\?/iu, '')}`;
  const drive = /^([a-zA-Z]):\\(.*)$/su.exec(rest);
  if (drive !== null) return `${drive[1]}:\\${drive[2]}`;
  return win;
}

/**
 * 纯字符串分类（design §4.3 第 2 步），看规范化后的写法：UNC、设备命名空间、URI、无根分隔符的盘符相对路径分别
 * 归入 `network`、`device`、`uri`、`ambiguous`；带根分隔符的盘符路径归入 `drive`，没有根的归入 `relative`
 * （单前导分隔符依赖当前盘，也按相对路径处理）。
 * @param {string} raw
 * @param {{platform?: string}} [options]
 * @returns {{kind: 'local'|'network'|'device'|'uri'|'ambiguous'|'drive'|'relative', drive?: string}}
 */
export function classifyPath(raw, { platform = process.platform } = {}) {
  if (typeof raw !== 'string' || raw.length === 0) return { kind: 'relative' };
  if (platform !== 'win32') return { kind: 'local' };
  const win = normalizePathSpelling(raw, { platform });
  // 规范化后仍带 `\\?\` 或 `\\.\` 的都是设备写法（`Volume{…}`、`GLOBALROOT`、`PIPE`、`PhysicalDrive`、`\\.\C:\f` 等）。
  if (win.startsWith(NS_QUESTION) || win.startsWith(NS_DEVICE)) return { kind: 'device' };
  // 两个或更多前导分隔符是 UNC；单前导分隔符依赖当前盘，按相对路径处理。
  if (win.startsWith('\\\\')) return { kind: 'network' };
  const drive = /^([a-zA-Z]):(.*)$/su.exec(win);
  if (drive !== null) {
    return drive[2].startsWith('\\') ? { kind: 'drive', drive: drive[1].toUpperCase() } : { kind: 'ambiguous' };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(win)) return { kind: 'uri' };
  return { kind: 'relative' };
}

/** 段名是否匹配 8.3 短名形态。目录项只存长名，这类段在父目录里找不到同名项时无法核实。 */
export function isShortNameShape(name) {
  return typeof name === 'string' && name.length > 0 && SHORT_NAME_SHAPE_RE.test(name);
}

/**
 * 第一份清单（design §4.3 第 4 步）：尾随点或空格、Win32 保留设备名。无论目录项里有没有同名项都拒绝、不读目录项，
 * 因为 Win32 会把它改写到另一个对象。归一不剥尾随点或空格，所以这一判定放在归一之后。
 * @param {string} segment
 * @returns {'trailing-dot-or-space' | 'reserved-device-name' | undefined}
 */
export function firstListFormOf(segment) {
  if (typeof segment !== 'string' || segment.length === 0) return undefined;
  if (/[. ]$/u.test(segment)) return 'trailing-dot-or-space';
  if (RESERVED_DEVICE_NAME_RE.test(segment)) return 'reserved-device-name';
  return undefined;
}

/**
 * 第二份清单（design §4.3 第 4 步）：8.3 短名形态、通配符、冒号。目录项里没有同名项时才拒绝；父目录里若有字面
 * 同名项，它就是该对象本身。
 * @param {string} segment
 * @returns {'short-name' | 'wildcard' | 'colon' | undefined}
 */
export function secondListFormOf(segment) {
  if (typeof segment !== 'string' || segment.length === 0) return undefined;
  if (isShortNameShape(segment)) return 'short-name';
  if (/[*?]/u.test(segment)) return 'wildcard';
  if (segment.includes(':')) return 'colon';
  return undefined;
}

/** 绝对路径去掉根之后的各段（空段不计）。 */
export function segmentsOf(absolute) {
  const root = path.win32.parse(absolute).root;
  return absolute.slice(root.length).split(/[\\/]+/u).filter((part) => part.length > 0);
}

/**
 * 根复核用的根键（design §4.3 第 4 步）：`path.win32.parse` 对不带尾分隔符的 UNC 共享根返回
 * `\\server\share`（无尾分隔符），而归一后的绝对路径是 `\\server\share\`（有尾分隔符）；两者是同一个根。
 * 比较前统一成带尾分隔符的写法，避免把普通共享根误判成 root-mismatch。
 * 盘符根（`C:\`）与设备命名空间根本身带尾分隔符，不受影响。
 * @param {string} root
 * @returns {string}
 */
function rootKey(root) {
  if (typeof root !== 'string' || root.length === 0) return root;
  return root.startsWith('\\\\') && !root.endsWith('\\') ? `${root}\\` : root;
}

/**
 * 路径中第一个属于第一份清单的段：返回该段与它之前的祖先段组成的绝对路径；没有则返回 undefined。
 * @returns {{segment: string, path: string} | undefined}
 */
function firstListFormIn(absolute) {
  const segments = segmentsOf(absolute);
  const index = segments.findIndex((segment) => firstListFormOf(segment) !== undefined);
  if (index < 0) return undefined;
  return { segment: segments[index], path: path.win32.join(path.win32.parse(absolute).root, ...segments.slice(0, index + 1)) };
}

/** 默认归一：只消去 `.` 与 `..` 段，`..` 在根处截止；相对形态解析到已记录的工作目录 `base`。 */
function defaultCanonicalize(normalized, base) {
  return base === undefined ? path.win32.normalize(normalized) : path.win32.resolve(base, normalized);
}

const CODE_OF_KIND = Object.freeze({ device: 'PATH_DEVICE_UNSUPPORTED', uri: 'PATH_URI_UNSUPPORTED', ambiguous: 'PATH_AMBIGUOUS' });

/**
 * 建立本次审查共用的路径边界。`check` 只做字符串处理与本地盘符表查询，返回拒绝时调用方不得读目录项、
 * 不得调用 `ctx.fs.resolve` / `stat` / `lstat`；通过时 `absolute` 是交给目录项检查与宿主的同一个字符串。
 * @param {object} input
 * @param {string} [input.platform] - 测试注入；默认 `process.platform`。
 * @param {{known: boolean, path?: string} | string} [input.cwd] - 已记录工作目录。
 * @param {{lookup: Function, mountLookup?: Function}} [input.driveTypes] - 盘符表与非 Windows 挂载分类；缺失时盘符与挂载类别
 *   一律判为无法确认。非 Windows 平台优先使用其 `mountLookup` 读挂载类别（每次审查同一张表）。
 * @param {Map<string, string> | Record<string, string>} [input.mountTable] - 测试注入的 POSIX 挂载表（挂载点 → fstype）。
 * @param {(absolute: string) => Promise<{class: string, source?: string}> | {class: string, source?: string}} [input.mountLookup] - 测试注入的挂载类别查询；
 *   `class:'unknown', source:'unavailable'` 在开启态按无表放行，`source:'aborted'` 按取消/到点中止拒绝。
 * @param {boolean} [input.shareReads] - 本次申请读到的 `reviewer.allowShareReads`；只有严格 `true` 才按开启处理。
 * @param {Function} [input.canonicalize] - 测试注入的归一函数 `(normalized, base) => absolute`，用来构造根复核的输入。
 * @param {Function} [input.spawnImpl] - 测试注入的固定挂载命令启动器（缺省时为 macOS `/sbin/mount`）。
 * @param {string | Function} [input.mountInfo] - 测试注入的 Linux `/proc/self/mountinfo` 内容或读取函数。
 * @param {string} [input.mountCommand] - 测试注入的 macOS 挂载命令路径（默认 `/sbin/mount`）。
 * @param {Function} [input.exists] - 固定挂载命令存在性检查的测试注入。
 * @param {AbortSignal} [input.signal] - 随本次审查的取消信号（缺省挂载查询用）。
 * @param {() => number} [input.remaining] - 本次审查剩余毫秒（缺省挂载查询与到点判断用）。
 */
export function createPathBoundary(input = {}) {
  const platform = input.platform ?? process.platform;
  const windows = platform === 'win32';
  const cwdKnown = typeof input.cwd === 'string'
    ? input.cwd.length > 0
    : input.cwd?.known === true && typeof input.cwd?.path === 'string' && input.cwd.path.length > 0;
  const cwd = typeof input.cwd === 'string' ? input.cwd : cwdKnown ? input.cwd.path : undefined;
  const driveTypes = input.driveTypes;
  const shareReads = input.shareReads === true;
  const restrictedSources = input.restrictedSources ?? createRestrictedSources({
    platform,
    ...(Array.isArray(input.restrictedEntries) ? { entries: input.restrictedEntries } : {}),
    ...(Array.isArray(input.restrictedGaps) ? { gaps: input.restrictedGaps } : {}),
    ...(typeof input.restrictedConfigured === 'boolean' ? { configured: input.restrictedConfigured } : {}),
    ...(input.restrictedDefaults === false ? { defaults: false } : {}),
  });
  const strictSources = input.strictSources === true;
  const sourceOf = (absolute) => {
    // 严格接线：来源表没有至少一条可核实的部署根，或仍有相对根无法比较时，
    // 不能把整个路径空间当作不受限。
    const relativeGap = Array.isArray(restrictedSources?.gaps) && restrictedSources.gaps.some((gap) => typeof gap === 'string' && gap.endsWith('-root-relative'));
    if (strictSources && (restrictedSources?.configured !== true || relativeGap)) {
      return { status: 'unknown', kind: 'source-coverage', reason: restrictedSources?.configured !== true ? 'restricted-sources-not-configured' : 'restricted-source-root-relative' };
    }
    return typeof restrictedSources?.check === 'function' ? restrictedSources.check(absolute) : { status: 'unrestricted' };
  };
  const canonicalize = input.canonicalize ?? ((normalized, base) => (windows
    ? defaultCanonicalize(normalized, base)
    : base === undefined ? path.posix.normalize(normalized) : path.posix.resolve(base, normalized)));
  const state = { checks: 0, rejected: 0, cwdClass: undefined, driveLookups: 0, shareReads, restrictedConfigured: restrictedSources?.configured === true, restrictedStrict: strictSources, restrictedGaps: restrictedSources?.gaps ?? [] };
  // 非 Windows 的挂载类别查询：优先显式注入 / 盘符表对象的 mountLookup；没有时按平台建立默认挂载表读取器。
  let fallbackMountProbe;
  const mountTableOf = (rawTable) => (rawTable instanceof Map ? rawTable : new Map(Object.entries(rawTable ?? {})));
  const lookupMount = async (absolute) => {
    try {
      if (typeof input.mountLookup === 'function') {
        const value = await input.mountLookup(absolute);
        return typeof value === 'string' ? { class: value } : (value ?? { class: 'unknown' });
      }
      if (input.mountTable !== undefined && input.mountTable !== null) {
        const entry = mountEntryFor(mountTableOf(input.mountTable), absolute);
        if (entry === undefined) return { class: 'unknown', source: 'mount-table' };
        return { class: mountClassOfType(entry.fstype, { platform, mountPoint: entry.mountPoint }), source: 'mount-table', mountPoint: entry.mountPoint, fstype: entry.fstype };
      }
      if (typeof driveTypes?.mountLookup === 'function') return await driveTypes.mountLookup(absolute);
      if (typeof driveTypes?.lookupMount === 'function') return await driveTypes.lookupMount(absolute);
      if (fallbackMountProbe === undefined) {
        fallbackMountProbe = createDriveTypes({
          platform,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          ...(typeof input.remaining === 'function' ? { remaining: input.remaining } : {}),
          ...(input.spawnImpl === undefined ? {} : { spawnImpl: input.spawnImpl }),
          ...(input.mountInfo === undefined ? {} : { mountInfo: input.mountInfo }),
          ...(input.mountCommand === undefined ? {} : { mountCommand: input.mountCommand }),
          ...(input.exists === undefined ? {} : { exists: input.exists }),
        });
      }
      return await fallbackMountProbe.mountLookup(absolute);
    } catch {
      // 查询替身意外抛错按无法确认挂载类别处理（保守跳过，不把异常抛成内部错误）。
      return { class: 'unknown', source: 'unavailable' };
    }
  };

  const reject = (code, raw, pathClass, extra = {}) => {
    state.rejected += 1;
    return {
      ok: false,
      error: { status: 'error', code, path: raw, pathClass, checkedBeforeResolve: true, message: code, ...extra },
    };
  };

  /** 受限来源与来源范围不明的拒绝都发生在盘符/挂载查询和任何宿主访问之前。 */
  const rejectSource = (raw, absolute, info) => {
    const code = restrictedSourceCode(info.status);
    if (code === undefined) return undefined;
    state.rejected += 1;
    return {
      ok: false,
      error: {
        status: 'error', code, path: raw,
        pathClass: info.status === 'restricted' ? 'restricted-source' : 'source-unverified',
        checkedBeforeResolve: true, message: code, absolute,
        ...(typeof info.kind === 'string' ? { sourceKind: info.kind } : {}),
        ...(typeof info.root === 'string' ? { sourceRoot: info.root } : {}),
        ...(typeof info.reason === 'string' ? { sourceReason: info.reason } : {}),
      },
    };
  };

  const lookupDrive = async (letter) => {
    if (driveTypes === null || driveTypes === undefined || typeof driveTypes.lookup !== 'function') {
      return { class: 'unknown', source: 'unavailable' };
    }
    state.driveLookups += 1;
    try {
      const result = await driveTypes.lookup(letter);
      if (result?.class === 'local' || result?.class === 'network') return result;
      return { class: 'unknown', source: result?.source ?? 'unavailable' };
    } catch {
      return { class: 'unknown', source: 'unavailable' };
    }
  };

  /**
   * 工作目录本身先按第 1—4 步处理，再作为相对路径的基准（design §4.3 第 3 步）。每次审查只算一次。
   * 工作目录未知、形态不可用（设备、URI、无根盘符路径）或含可被改写的段名时，相对路径按对应原因拒绝。
   */
  const computeCwdBase = async () => {
    if (!cwdKnown) return { ok: false, code: 'CWD_PATH_UNSUPPORTED', pathClass: 'relative' };
    const normalized = normalizePathSpelling(cwd, { platform });
    const cls = classifyPath(normalized, { platform });
    state.cwdClass = cls.kind;
    if (CODE_OF_KIND[cls.kind] !== undefined) return { ok: false, code: CODE_OF_KIND[cls.kind], pathClass: cls.kind };
    if (cls.kind !== 'drive' && cls.kind !== 'network') return { ok: false, code: 'CWD_PATH_UNSUPPORTED', pathClass: 'relative' };
    const absolute = canonicalize(normalized, undefined);
    if (rootKey(path.win32.parse(absolute).root) !== rootKey(path.win32.parse(normalized).root)) return { ok: false, code: 'PATH_DEVICE_UNSUPPORTED', pathClass: 'root-mismatch' };
    // `segment` 与直接路径同一形状：到该段为止的绝对前缀（字符串），不是 firstListFormIn 的对象。
    const unverified = firstListFormIn(absolute);
    if (unverified !== undefined) return { ok: false, code: 'PATH_SEGMENT_UNVERIFIED', pathClass: 'segment-not-matched', segment: unverified.path };
    return { ok: true, cls, absolute };
  };
  let cwdBasePromise;
  const cwdBase = () => {
    if (cwdBasePromise === undefined) cwdBasePromise = computeCwdBase();
    return cwdBasePromise;
  };

  /**
   * 非 Windows 执行目录的挂载类别（design §4.4 第 2 步）：只查挂载表，不读执行目录本身；关闭态下
   * `network` 与 `unknown`（含没有挂载表）都不解析；开启态 `network` 放行，有表时的 `unknown` 仍跳过，
   * 没有挂载表时无表可查、按目标挂载类别未知处理照常进入下一步。取消/到点中止（`source: 'aborted'`）单独标记，
   * 不当作“没有挂载表”的持续失败。
   * @returns {Promise<{ok: true, absolute: string, mountClass: string} | {ok: false, code: string, pathClass: string, source?: string, mountClass?: string}>}
   */
  const computePosixCwdBase = async () => {
    if (!cwdKnown) return { ok: false, code: 'CWD_PATH_UNSUPPORTED', pathClass: 'relative' };
    if (typeof cwd !== 'string' || !path.posix.isAbsolute(cwd)) return { ok: false, code: 'CWD_PATH_UNSUPPORTED', pathClass: 'relative' };
    const absolute = path.posix.normalize(cwd);
    const mount = await lookupMount(absolute);
    const source = typeof mount?.source === 'string' ? mount.source : undefined;
    const cls = mount?.class === 'local' || mount?.class === 'network' ? mount.class : 'unknown';
    state.cwdClass = cls;
    if (source === 'aborted') return { ok: false, code: 'CWD_PATH_UNSUPPORTED', pathClass: 'relative', source, mountClass: cls };
    if (cls === 'local') return { ok: true, absolute, mountClass: cls };
    if (cls === 'network') {
      return shareReads
        ? { ok: true, absolute, mountClass: cls }
        : { ok: false, code: 'CWD_PATH_UNSUPPORTED', pathClass: 'relative', mountClass: cls, ...(source === undefined ? {} : { source }) };
    }
    if (shareReads && source === 'unavailable') return { ok: true, absolute, mountClass: cls };
    return { ok: false, code: 'CWD_PATH_UNSUPPORTED', pathClass: 'relative', mountClass: cls, ...(source === undefined ? {} : { source }) };
  };
  let posixCwdBasePromise;
  const posixCwdBase = () => {
    if (posixCwdBasePromise === undefined) posixCwdBasePromise = computePosixCwdBase();
    return posixCwdBasePromise;
  };

  /**
   * 非 Windows 的第 1—5 步（design §4.4）：字符串归一 → 判执行目录挂载类别（仅相对路径）→ 相对路径解析 →
   * 目标绝对路径取最长挂载点分类 → 仅 `local` 放行进入第 6 步。`network` 关闭时拒绝、开启时放行；
   * 有表时 `unknown` 两种设置下都跳过；没有挂载表时关闭态跳过、开启态不经挂载分类直接进入第 6 步。
   * 全程不读目标目录项、不调用 `ctx.fs`。
   * @param {string} raw
   * @returns {Promise<{ok: true, normalized: string, absolute: string, pathClass: string} | {ok: false, error: object}>}
   */
  async function checkPosix(raw) {
    if (typeof raw !== 'string' || raw.length === 0) return { ok: true };
    const normalized = path.posix.normalize(raw);
    const relative = !path.posix.isAbsolute(raw);
    let base;
    if (relative) {
      base = await posixCwdBase();
      if (base.ok !== true) {
        return reject(base.code, raw, base.pathClass, {
          ...(base.source === undefined ? {} : { source: base.source }),
          ...(base.mountClass === undefined ? {} : { mountClass: base.mountClass }),
        });
      }
    }
    const absolute = relative
      ? canonicalize(normalized, base.absolute)
      : canonicalize(normalized, undefined);
    // 受限来源（会话存储、附件/溢出根、命令输出私有目录、/proc 等）在挂载查询与任何宿主访问之前分流。
    const sourceInfo = sourceOf(absolute);
    const rejectedSource = rejectSource(raw, absolute, sourceInfo);
    if (rejectedSource !== undefined) return rejectedSource;
    const mount = await lookupMount(absolute);
    const source = typeof mount?.source === 'string' ? mount.source : undefined;
    const mountClass = mount?.class === 'local' || mount?.class === 'network' ? mount.class : 'unknown';
    if (source === 'aborted') {
      return reject('PATH_MOUNT_UNVERIFIED', raw, 'mount', { mountClass, source });
    }
    if (mountClass === 'network') {
      return shareReads
        ? { ok: true, normalized, absolute, pathClass: 'network' }
        : reject('PATH_NETWORK_UNSUPPORTED', raw, 'network', { mountClass });
    }
    if (mountClass === 'unknown') {
      if (shareReads && source === 'unavailable') return { ok: true, normalized, absolute, pathClass: 'mount-unverified' };
      return reject('PATH_MOUNT_UNVERIFIED', raw, 'mount', { mountClass, ...(source === undefined ? {} : { source }) });
    }
    return { ok: true, normalized, absolute, pathClass: 'local' };
  }

  /**
   * 第 1—5 步。Windows 做分类与盘符查询；非 Windows 按本地挂载表分类（design §4.4）。
   * @param {string} raw
   * @returns {Promise<{ok: true, absolute?: string, normalized?: string, pathClass?: string} | {ok: false, error: {status: 'error', code: string, path: string, pathClass: string, checkedBeforeResolve: true, message: string, segment?: string}}>}
   */
  async function check(raw) {
    state.checks += 1;
    if (!windows) return checkPosix(raw);
    if (typeof raw !== 'string' || raw.length === 0) return { ok: true };
    // 第 1—2 步：规范化写法与分类；设备、URI 与 ambiguous 两种设置下都拒绝，ambiguous 不归一。
    const normalized = normalizePathSpelling(raw, { platform });
    const cls = classifyPath(normalized, { platform });
    if (CODE_OF_KIND[cls.kind] !== undefined) return reject(CODE_OF_KIND[cls.kind], raw, cls.kind);
    // 第 3 步：归一。relative 解析到已记录的工作目录，其余只消去 `.` 与 `..`，`..` 在根处截止。
    let base;
    let absolute;
    let expectedRoot;
    if (cls.kind === 'relative') {
      base = await cwdBase();
      if (base.ok !== true) return reject(base.code, raw, base.pathClass, base.segment === undefined ? {} : { segment: base.segment });
      absolute = canonicalize(normalized, base.absolute);
      expectedRoot = path.win32.parse(base.absolute).root;
    } else {
      absolute = canonicalize(normalized, undefined);
      expectedRoot = path.win32.parse(normalized).root;
    }
    // 第 4 步：根复核——归一结果落到了另一个命名空间时按设备拒绝，这是规范化先行之后的第二道防线。
    // 根键统一 UNC 根的尾分隔符写法：`\\server\share` 与 `\\server\share\` 是同一个根。
    if (rootKey(path.win32.parse(absolute).root) !== rootKey(expectedRoot)) return reject('PATH_DEVICE_UNSUPPORTED', raw, 'root-mismatch');
    // 受限来源在盘符查询与目录项读取之前按同一张注入表分流。
    const sourceInfo = sourceOf(absolute);
    const rejectedSource = rejectSource(raw, absolute, sourceInfo);
    if (rejectedSource !== undefined) return rejectedSource;
    // 第 4 步：第一份清单在任何目录项读取之前按字符串判定。
    const unverified = firstListFormIn(absolute);
    if (unverified !== undefined) return reject('PATH_SEGMENT_UNVERIFIED', raw, 'segment-not-matched', { segment: unverified.path });
    // 第 5 步：边界。开启时 UNC 与盘符直接通过，不查盘符表；关闭时按形态与盘符类型在访问之前拒绝。
    if (shareReads) return { ok: true, normalized, absolute, pathClass: cls.kind };
    if (cls.kind === 'network') return reject('PATH_NETWORK_UNSUPPORTED', raw, 'network');
    if (cls.kind === 'drive') {
      const result = await lookupDrive(cls.drive);
      if (result.class === 'local') return { ok: true, normalized, absolute, pathClass: cls.kind };
      return reject(result.class === 'network' ? 'PATH_DRIVE_NETWORK' : 'PATH_DRIVE_UNVERIFIED', raw, 'drive', {
        ...(result.class === 'network' ? {} : { mountClass: 'unknown' }),
        ...(typeof result.source === 'string' ? { source: result.source } : {}),
      });
    }
    // 相对路径的盘符取工作目录所在盘符；工作目录是 UNC 或网络盘符、盘符类型无法确认时统一返回 CWD_PATH_UNSUPPORTED。
    if (base.cls.kind === 'network') return reject('CWD_PATH_UNSUPPORTED', raw, 'relative');
    const result = await lookupDrive(base.cls.drive);
    if (result.class === 'local') return { ok: true, normalized, absolute, pathClass: cls.kind };
    return reject('CWD_PATH_UNSUPPORTED', raw, 'relative', {
      ...(result.class === 'network' ? {} : { mountClass: 'unknown' }),
      ...(typeof result.source === 'string' ? { source: result.source } : {}),
    });
  }

  return { check, state, platform, shareReads, mountLookup: lookupMount, restrictedSources, restrictedCheck: sourceOf, reject }; 
}

export default createPathBoundary;
