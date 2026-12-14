/**
 * 安装状态与 H4 身份登记（design §2.8、§9.5、§11.5）。
 *
 * 0.3.0 线没有版本间迁移状态机（design §12.2）：本模块不再扫描旧证据、不再有「迁移待确认」与「接受」动作。
 * 状态文件 `install-state.json` 继续承载子会话的 H4 身份映射（`h4Identities`），供重载后恢复显示与覆盖判定。
 * 旧线在同一文件里写过的迁移条目（`dataSendingAccepted`、`acceptedChoices` 等）**原样保留**：读取时不解释、
 * 写入时随整份对象合并回去、不删除（design §9.5 第 7 条、§12.4）。
 *
 * 安装详情另单列本地文件读取服务状态（design §4.7、ISS-612）：安装完成不代表审查能读取本地文件；
 * 已确认宿主缺少文件读取服务时带出 `fileService.status='unavailable'` 与失败码 `FS_UNAVAILABLE`，
 * 由客户端按需求原文说明影响。该状态只说明文件调查不可用，不表示缺组件，也不带恢复动作。
 * 文件读写经注入的同步 `fs` 子集（默认 `lib/core/paths.js` 的 `defaultFs`）。
 * @module dsh-approve-for-me/runtime/install-state
 */
import { dirname } from 'node:path';
import { SCHEMA_VERSION } from '../core/constants.js';
import { defaultFs } from '../core/paths.js';

/** 安装状态闭集（供客户端区分「可正常使用」「未完成/失败待恢复」「未知」）。 */
export const INSTALL_STATUSES = Object.freeze(['complete', 'incomplete', 'failed', 'unknown']);

/**
 * 本地文件读取服务状态闭集。安装完成不等于审查能读取本地文件：只有已确认不可用才带出影响说明，
 * 探测不到时记 `unknown`，不冒充可用（design §4.7、ISS-612）。
 */
export const FILE_SERVICE_STATES = Object.freeze(['available', 'unavailable', 'unknown']);

/**
 * 归一文件读取服务状态：闭集之外一律 `unknown`。
 * @param {unknown} value
 * @returns {'available'|'unavailable'|'unknown'}
 */
export function fileServiceStateOf(value) {
  return FILE_SERVICE_STATES.includes(value) ? value : 'unknown';
}

/**
 * 安装状态视图：保留安装探针结论，并单列本地文件读取服务状态。
 * 不可用时附 `code: 'FS_UNAVAILABLE'`（与调查工具失败码同源）；该故障只影响本地文件调查，不表示安装未完成，
 * 也不表示缺少可补装的组件，因此不提供任何恢复动作（design §4.7、ISS-612）。
 * @param {object|undefined} install - 安装状态探针结果。
 * @param {unknown} fileService - 已核实的文件服务状态。
 * @returns {object}
 */
export function installViewOf(install, fileService) {
  const base = install !== null && typeof install === 'object' ? install : { status: 'unknown' };
  const status = fileServiceStateOf(fileService);
  return {
    ...base,
    fileService: {
      status,
      ...(status === 'unavailable' ? { code: 'FS_UNAVAILABLE' } : {}),
    },
  };
}

/**
 * 读取状态文件。文件缺失返回 `{exists: false}`；损坏返回 `{exists: true, corrupt: true}`，不覆盖原文件。
 * @param {object} fs
 * @param {string} path - 状态文件路径。
 * @returns {{exists: boolean, state?: object, corrupt?: boolean, error?: string}}
 */
export function readStateFile(fs, path) {
  if (!fs.existsSync(path)) return { exists: false };
  let text;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch (error) {
    return { exists: true, corrupt: true, error: String(error?.message ?? error) };
  }
  try {
    const parsed = JSON.parse(typeof text === 'string' ? text : String(text));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { exists: true, corrupt: true, error: '状态文件不是对象' };
    return { exists: true, state: parsed };
  } catch (error) {
    return { exists: true, corrupt: true, error: String(error?.message ?? error) };
  }
}

/**
 * 写入状态文件：先写临时文件再改名，目录不存在时创建；`schemaVersion` 写当前值。写失败抛错，调用方只记录不阻断。
 * 只改传入的键，文件里其余键（含旧线的迁移条目）原样保留。
 * @param {object} fs
 * @param {string} path - 状态文件路径。
 * @param {object} state - 完整状态对象。
 * @returns {void}
 */
export function writeStateFile(fs, path, state) {
  fs.mkdirSync(dirname(path), { recursive: true });
  const body = `${JSON.stringify({ ...state, schemaVersion: SCHEMA_VERSION }, null, 2)}\n`;
  const temp = `${path}.tmp`;
  fs.writeFileSync(temp, body, 'utf8');
  fs.renameSync(temp, path);
}

/**
 * 建立安装状态服务：H4 身份读/写与安装视图。所有读取现读状态文件。
 * @param {object} options
 * @param {object} [options.fs] - 同步文件系统子集。
 * @param {string} options.statePath - `install-state.json` 路径。
 * @param {() => {install?: object}} options.probe - 每次读取时返回安装状态探针结论；抛错按读取失败呈现（不抛给 RPC）。
 * @param {string|(() => string)} [options.fileService] - 本地文件读取服务状态（{@link FILE_SERVICE_STATES} 之一，
 *   可传现读函数）；缺省或异常按 `unknown`，不冒充可用。
 * @param {() => number|string} [options.now] - 身份登记的时间戳；缺省当前时间（ISO 字符串）。
 * @returns {{identities: () => object, rememberIdentity: (info: object) => object, view: () => object, statePath: string}}
 */
export function createInstallState({
  fs = defaultFs,
  statePath,
  probe,
  fileService,
  now = () => new Date().toISOString(),
} = {}) {
  /** 现读文件读取服务状态；探测缺失或抛错按未知，不把未知当可用。 */
  const fileServiceNow = () => {
    try {
      return fileServiceStateOf(typeof fileService === 'function' ? fileService() : fileService);
    } catch {
      return 'unknown';
    }
  };

  const probeNow = () => {
    try {
      const value = probe?.() ?? {};
      return { install: value.install, fileService: fileServiceNow() };
    } catch (error) {
      return { install: { status: 'unknown', reason: `probe-failed: ${String(error?.message ?? error)}` }, fileService: 'unknown', probeFailed: true };
    }
  };

  const read = () => readStateFile(fs, statePath);

  /** 可作合并基线的现有状态对象：损坏/缺失按空对象（损坏文件不被静默覆盖——写入前仍以它为基线，由调用方决定）。 */
  const baseOf = (stateRead) => (stateRead.exists === true && stateRead.corrupt !== true && stateRead.state !== null && typeof stateRead.state === 'object'
    ? stateRead.state
    : {});

  /** 读取同一状态文件里的 H4 身份映射；损坏/缺失按空映射，不抛给请求。 */
  const identities = () => {
    const stateRead = read();
    if (stateRead.exists !== true || stateRead.corrupt === true || stateRead.state === null || typeof stateRead.state !== 'object') return {};
    const value = stateRead.state.h4Identities;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
    return { ...value };
  };

  /**
   * 保存一条 H4 身份/根映射；保留文件里其余已有键（含旧线的迁移条目）。写失败只返回错误，不抛给建会话。
   * @param {{sessionId: string, identity?: string, rootSessionId?: string, rootPreset?: string}} info
   * @returns {{ok: boolean, changed?: boolean, error?: string}}
   */
  const rememberIdentity = (info) => {
    if (info === null || typeof info !== 'object' || typeof info.sessionId !== 'string' || info.sessionId.length === 0) {
      return { ok: false, error: 'invalid-session-id' };
    }
    const before = read();
    if (before.exists === true && before.corrupt === true) return { ok: false, changed: false, error: 'state-file-corrupt' };
    const base = baseOf(before);
    const current = identities();
    const next = {
      ...current,
      [info.sessionId]: {
        ...(current[info.sessionId] ?? {}),
        ...(typeof info.identity === 'string' && info.identity.length > 0 ? { identity: info.identity } : {}),
        ...(typeof info.rootSessionId === 'string' && info.rootSessionId.length > 0 ? { rootSessionId: info.rootSessionId } : {}),
        ...(typeof info.rootPreset === 'string' && info.rootPreset.length > 0 ? { rootPreset: info.rootPreset } : {}),
        updatedAt: typeof now() === 'string' ? now() : new Date().toISOString(),
      },
    };
    if (JSON.stringify(next) === JSON.stringify(current)) return { ok: true, changed: false };
    try {
      writeStateFile(fs, statePath, { ...base, h4Identities: next });
      return { ok: true, changed: true };
    } catch (error) {
      return { ok: false, changed: false, error: String(error?.message ?? error) };
    }
  };

  return {
    statePath,
    identities,
    rememberIdentity,
    /** 当前安装状态视图；读文件失败按 corrupt 呈现，不把未知当完整。 */
    view() {
      const probed = probeNow();
      const stateRead = read();
      return {
        ...installViewOf(probed.install, probed.fileService),
        stateFile: {
          exists: stateRead.exists === true,
          ...(stateRead.corrupt === true ? { corrupt: true, error: stateRead.error } : {}),
        },
        ...(probed.probeFailed === true ? { probeFailed: true } : {}),
      };
    },
  };
}
