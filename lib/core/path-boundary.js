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
 * Windows 之外不做分类与盘符查询，POSIX 路径行为不变。
 *
 * @module dsh-approve-for-me/core/path-boundary
 */
import path from 'node:path';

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
 * 比较前统一成带尾分隔符的写法，避免把普通共享根误判成 root-mismatch（ISS-642）。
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
 * @param {{lookup: Function}} [input.driveTypes] - 盘符表；缺失时盘符一律判为无法确认。开启共享盘读取时不查询。
 * @param {boolean} [input.shareReads] - 本次申请读到的 `reviewer.allowShareReads`；只有严格 `true` 才按开启处理。
 * @param {Function} [input.canonicalize] - 测试注入的归一函数 `(normalized, base) => absolute`，用来构造根复核的输入。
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
  const canonicalize = input.canonicalize ?? defaultCanonicalize;
  const state = { checks: 0, rejected: 0, cwdClass: undefined, driveLookups: 0, shareReads };

  const reject = (code, raw, pathClass, extra = {}) => {
    state.rejected += 1;
    return {
      ok: false,
      error: { status: 'error', code, path: raw, pathClass, checkedBeforeResolve: true, message: code, ...extra },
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
   * 第 1—5 步。POSIX 不做分类与盘符查询（design §4.3：只做第 6 步），直接通过。
   * @param {string} raw
   * @returns {Promise<{ok: true, absolute?: string, normalized?: string, pathClass?: string} | {ok: false, error: {status: 'error', code: string, path: string, pathClass: string, checkedBeforeResolve: true, message: string, segment?: string}}>}
   */
  async function check(raw) {
    state.checks += 1;
    if (!windows) return { ok: true };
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
    // 根键统一 UNC 根的尾分隔符写法：`\\server\share` 与 `\\server\share\` 是同一个根（ISS-642）。
    if (rootKey(path.win32.parse(absolute).root) !== rootKey(expectedRoot)) return reject('PATH_DEVICE_UNSUPPORTED', raw, 'root-mismatch');
    // 第 4 步：第一份清单在任何目录项读取之前按字符串判定。
    const unverified = firstListFormIn(absolute);
    if (unverified !== undefined) return reject('PATH_SEGMENT_UNVERIFIED', raw, 'segment-not-matched', { segment: unverified.path });
    // 第 5 步：边界。开启时 UNC 与盘符直接通过，不查盘符表；关闭时按形态与盘符类型在访问之前拒绝。
    if (shareReads) return { ok: true, normalized, absolute, pathClass: cls.kind };
    if (cls.kind === 'network') return reject('PATH_NETWORK_UNSUPPORTED', raw, 'network');
    if (cls.kind === 'drive') {
      const result = await lookupDrive(cls.drive);
      if (result.class === 'local') return { ok: true, normalized, absolute, pathClass: cls.kind };
      return reject(result.class === 'network' ? 'PATH_DRIVE_NETWORK' : 'PATH_DRIVE_UNVERIFIED', raw, 'drive');
    }
    // 相对路径的盘符取工作目录所在盘符；工作目录是 UNC 或网络盘符、盘符类型无法确认时统一返回 CWD_PATH_UNSUPPORTED。
    if (base.cls.kind === 'network') return reject('CWD_PATH_UNSUPPORTED', raw, 'relative');
    const result = await lookupDrive(base.cls.drive);
    if (result.class === 'local') return { ok: true, normalized, absolute, pathClass: cls.kind };
    return reject('CWD_PATH_UNSUPPORTED', raw, 'relative');
  }

  return { check, state, platform, shareReads };
}

export default createPathBoundary;
