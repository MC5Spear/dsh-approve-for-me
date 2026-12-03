/**
 * Windows 路径分类与调用宿主文件接口之前的边界（design §4.1、§4.2、§4.3；ISS-627）。
 *
 * 只做语法分类与本地盘符表查询，不解析路径、不访问远端。分类必须在任何 `ctx.fs` 调用之前完成：
 * UNC、设备命名空间与 URI 直接拒绝；盘符类型用本地 `Win32_LogicalDisk.DriveType` 判定，查询不可用
 * 或盘符未列出时保守拒绝；相对路径先确认已记录工作目录所在盘符可以确认是本机磁盘。
 * Windows 之外不启用这些规则，POSIX 路径行为不变。
 *
 * @module dsh-approve-for-me/core/path-boundary
 */

const NS_QUESTION = '\\\\?\\';
const NS_DEVICE = '\\\\.\\';

/**
 * 纯字符串分类。
 * @param {string} raw
 * @param {{platform?: string}} [options]
 * @returns {{kind: 'local'|'network'|'device'|'uri'|'ambiguous'|'drive'|'local-volume'|'relative', drive?: string}}
 */
export function classifyPath(raw, { platform = process.platform } = {}) {
  if (typeof raw !== 'string' || raw.length === 0) return { kind: 'relative' };
  if (platform !== 'win32') return { kind: 'local' };
  const win = raw.replace(/\//gu, '\\');
  if (win.startsWith(NS_QUESTION) || win.startsWith(NS_DEVICE)) {
    const prefix = win.slice(0, 4);
    const rest = win.slice(4);
    const upper = rest.toUpperCase();
    if (upper.startsWith('UNC\\')) return { kind: 'network' };
    // `\\.\` 是设备命名空间；只有 `\\?\` 的盘符形式按盘符处理。
    if (prefix === NS_DEVICE) return { kind: 'device' };
    if (upper.startsWith('GLOBALROOT')) return { kind: 'device' };
    if (upper.startsWith('PIPE\\')) return { kind: 'device' };
    if (/^VOLUME\{[0-9A-F-]+\}(?:\\|$)/iu.test(rest)) return { kind: 'local-volume' };
    const drive = /^([a-zA-Z]):(.*)$/su.exec(rest);
    if (drive !== null) {
      return drive[2].startsWith('\\') ? { kind: 'drive', drive: drive[1].toUpperCase() } : { kind: 'ambiguous' };
    }
    return { kind: 'device' };
  }
  // 两个或更多前导分隔符是 UNC；单前导分隔符依赖当前盘，按相对路径处理。
  if (win.startsWith('\\\\')) return { kind: 'network' };
  const drive = /^([a-zA-Z]):(.*)$/su.exec(win);
  if (drive !== null) {
    return drive[2].startsWith('\\') ? { kind: 'drive', drive: drive[1].toUpperCase() } : { kind: 'ambiguous' };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(raw)) return { kind: 'uri' };
  return { kind: 'relative' };
}

/**
 * 建立本次审查共用的路径边界。`check` 只做分类与本地盘符表查询，返回拒绝时调用方不得调用
 * `ctx.fs.resolve` / `stat` / `lstat`。
 * @param {object} input
 * @param {string} [input.platform] - 测试注入；默认 `process.platform`。
 * @param {{known: boolean, path?: string} | string} [input.cwd] - 已记录工作目录。
 * @param {{lookup: Function}} [input.driveTypes] - 盘符表；缺失时盘符一律判为不可确认。
 * @param {() => number} [input.now]
 */
export function createPathBoundary(input = {}) {
  const platform = input.platform ?? process.platform;
  const windows = platform === 'win32';
  const cwdKnown = typeof input.cwd === 'string'
    ? input.cwd.length > 0
    : input.cwd?.known === true && typeof input.cwd?.path === 'string' && input.cwd.path.length > 0;
  const cwd = typeof input.cwd === 'string' ? input.cwd : cwdKnown ? input.cwd.path : undefined;
  const driveTypes = input.driveTypes;
  const state = { checks: 0, rejected: 0, cwdClass: undefined };

  const reject = (code, raw, pathClass) => {
    state.rejected += 1;
    return {
      ok: false,
      error: { status: 'error', code, path: raw, pathClass, checkedBeforeResolve: true, message: code },
    };
  };

  const lookupDrive = async (letter) => {
    if (driveTypes === null || driveTypes === undefined || typeof driveTypes.lookup !== 'function') {
      return { class: 'unknown', source: 'unavailable' };
    }
    try {
      const result = await driveTypes.lookup(letter);
      if (result?.class === 'local' || result?.class === 'network') return result;
      return { class: 'unknown', source: result?.source ?? 'unavailable' };
    } catch {
      return { class: 'unknown', source: 'unavailable' };
    }
  };

  /** 相对路径只能落在已确认的本机磁盘上；cwd 未知、网络、设备或不可确认都拒绝。 */
  const cwdAllowsRelative = async () => {
    if (!cwdKnown) return false;
    const cls = classifyPath(cwd, { platform });
    state.cwdClass = cls.kind;
    if (cls.kind === 'local-volume') return true;
    if (cls.kind !== 'drive') return false;
    const result = await lookupDrive(cls.drive);
    return result.class === 'local';
  };

  /**
   * @param {string} raw
   * @returns {Promise<{ok: true} | {ok: false, error: {status: 'error', code: string, path: string, pathClass: string, checkedBeforeResolve: true, message: string}}>}
   */
  async function check(raw) {
    state.checks += 1;
    if (!windows) return { ok: true };
    if (typeof raw !== 'string' || raw.length === 0) return { ok: true };
    const classified = classifyPath(raw, { platform });
    switch (classified.kind) {
      case 'network': return reject('PATH_NETWORK_UNSUPPORTED', raw, 'network');
      case 'device': return reject('PATH_DEVICE_UNSUPPORTED', raw, 'device');
      case 'uri': return reject('PATH_URI_UNSUPPORTED', raw, 'uri');
      case 'ambiguous': return reject('PATH_AMBIGUOUS', raw, 'ambiguous');
      case 'local-volume': return { ok: true };
      case 'drive': {
        const result = await lookupDrive(classified.drive);
        if (result.class === 'local') return { ok: true };
        return reject(result.class === 'network' ? 'PATH_DRIVE_NETWORK' : 'PATH_DRIVE_UNVERIFIED', raw, 'drive');
      }
      case 'relative':
        return await cwdAllowsRelative() ? { ok: true } : reject('CWD_PATH_UNSUPPORTED', raw, 'relative');
      default:
        return reject('PATH_AMBIGUOUS', raw, String(classified.kind));
    }
  }

  return { check, state, platform };
}

export default createPathBoundary;
