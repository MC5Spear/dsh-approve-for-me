/**
 * 安装与迁移状态（design §9.5.1、§11.5）：客户端读取「是否需要接受数据发送变化」并执行一次性接受。
 *
 * 判定与存储仍以 `lib/config-migration.mjs` 为单一实现：
 * - 有效接受 = 状态文件 `dataSendingAccepted` 或配置键 `migration.dataSendingAccepted` 任一精确等于当前基线；
 * - 不兼容旧选择逐项确认 = 状态文件 `acceptedChoices` 或部署配置 `migration.acceptedChoices` 任一列出字段名
 *   （后者只对已识别的不兼容选择生效，由证据核对到各条目，不在本模块写盘）；
 * - 接受动作把 `{dataSendingAccepted, source:'settings', pluginVersion, requirementsBaseline, acceptedAt}`
 *   合并写入状态文件；重复接受只读状态、不重复写盘（幂等）。经部署配置已确认的条目不会被改记为设置页来源。
 *
 * 本模块不读取用户 YAML，也不改配置；配置接受路径由宿主在 fiber 重建时交给迁移判定。
 * 文件读写经注入的同步 `fs` 子集（默认 `config-migration.mjs` 的 `defaultFs`）。
 *
 * 安装详情另单列本地文件读取服务状态（design §4.7、ISS-612）：安装完成不代表审查能读取本地文件；
 * 已确认宿主缺少文件读取服务时带出 `fileService.status='unavailable'` 与失败码 `FS_UNAVAILABLE`，
 * 由客户端按需求原文说明影响。该状态只说明文件调查不可用，不表示缺组件，也不带恢复动作。
 * @module dsh-approve-for-me/runtime/install-state
 */
import {
  acceptanceRecordOf,
  defaultFs,
  migrationStatusOf,
  readMigrationState,
  writeMigrationState,
} from '../config-migration.mjs';
import { DATA_SENDING_BASELINE, SCHEMA_VERSION } from '../core/constants.js';

/** 安装状态闭集（供客户端区分「可正常使用」「未完成/失败待恢复」「未知」）。 */
export const INSTALL_STATUSES = Object.freeze(['complete', 'incomplete', 'failed', 'unknown']);

/**
 * 本地文件读取服务状态闭集。安装完成不等于审查能读取本地文件：只有已确认不可用才带出影响说明，
 * 探测不到时记 `unknown`，不冒充可用（design §4.7、ISS-612）。
 */
export const FILE_SERVICE_STATES = Object.freeze(['available', 'unavailable', 'unknown']);

/** 数据发送配置侧的读取状态闭集。 */
export const SENDING_VALUE_STATES = Object.freeze(['current', 'stale-baseline', 'empty', 'invalid', 'absent']);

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
 * 配置键 `migration.dataSendingAccepted` 的读取状态（不把「未提供」伪装成空串覆盖）。
 * @param {unknown} value - 配置值。
 * @param {string} baseline - 当前基线。
 * @returns {string} {@link SENDING_VALUE_STATES} 之一。
 */
export function sendingValueStateOf(value, baseline = DATA_SENDING_BASELINE) {
  if (value === undefined) return 'absent';
  if (typeof value !== 'string') return 'invalid';
  if (value.length === 0) return 'empty';
  return value === baseline ? 'current' : 'stale-baseline';
}

/**
 * 状态文件侧的读取状态。
 * @param {{exists?: boolean, corrupt?: boolean, state?: object}} stateRead - {@link readMigrationState} 结果。
 * @param {string} baseline - 当前基线。
 * @returns {string} `current`／`stale-baseline`／`empty`／`invalid`／`corrupt`／`absent`。
 */
export function stateValueStateOf(stateRead, baseline = DATA_SENDING_BASELINE) {
  if (stateRead?.exists !== true) return 'absent';
  if (stateRead.corrupt === true) return 'corrupt';
  const direct = stateRead.state?.dataSendingAccepted ?? stateRead.state?.accepted?.dataSendingAccepted;
  if (direct === undefined) return 'absent';
  if (typeof direct !== 'string') return 'invalid';
  if (direct.length === 0) return 'empty';
  return direct === baseline ? 'current' : 'stale-baseline';
}

/**
 * 把迁移判定与状态文件事实折成客户端可读形状（design §8.6 的迁移状态部分）。
 * `acceptedSchemaVersion` 是状态文件保存的 schema 版本（无状态文件为 null），**不是**数据发送基线；
 * 记录格式升级不使接受失效。
 * @param {object} options
 * @param {object} options.status - {@link migrationStatusOf} 结果。
 * @param {object} [options.stateRead] - 状态文件读取结果。
 * @param {unknown} [options.configValue] - 配置键值。
 * @param {string} [options.statePath] - 状态文件路径（只回显，不传给客户端路径拼装）。
 * @param {{status: string, reason?: string}} [options.install] - 安装状态探针结果。
 * @param {string} [options.fileService] - 已核实的本地文件读取服务状态（{@link FILE_SERVICE_STATES} 之一）。
 * @param {string} [options.baseline]
 * @returns {object} 状态视图。
 */
export function migrationViewOf({ status, stateRead, configValue, statePath, install, fileService, baseline = DATA_SENDING_BASELINE }) {
  const acceptedFor = status?.acceptedFor;
  const stateReadState = stateRead?.state ?? {};
  const items = Array.isArray(status?.items) ? status.items : [];
  const choices = Array.isArray(status?.choices) ? status.choices : [];
  return {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    /** 状态文件当前的 schema 版本；没有状态文件为 null。 */
    acceptedSchemaVersion: Number.isSafeInteger(stateReadState.schemaVersion) ? stateReadState.schemaVersion : null,
    /** 是否仍有待接受的资料发送范围变化或未逐项确认的旧选择（true 时审批不接管，原样交宿主流程）。 */
    hasPendingChange: status?.pending === true,
    pending: status?.pending === true,
    /** 没有待确认变化时为 true；不兼容旧选择未逐项确认时保持 false。 */
    complete: status?.pending !== true,
    /** 资料发送基线只代表原资料发送范围；与逐项旧选择分开判断。 */
    dataSending: {
      accepted: status?.dataSendingAccepted === true,
      baseline,
      acceptedVia: status?.acceptedVia ?? null,
      acceptedValue: typeof acceptedFor?.dataSendingAccepted === 'string' ? acceptedFor.dataSendingAccepted : '',
      source: typeof acceptedFor?.source === 'string' ? acceptedFor.source : 'none',
      acceptedAt: acceptedFor?.acceptedAt ?? null,
      pluginVersion: acceptedFor?.pluginVersion ?? null,
      requirementsBaseline: acceptedFor?.requirementsBaseline ?? null,
      configValue: typeof configValue === 'string' ? configValue : '',
      configState: sendingValueStateOf(configValue, baseline),
      stateValue: typeof stateReadState.dataSendingAccepted === 'string'
        ? stateReadState.dataSendingAccepted
        : typeof stateReadState.accepted?.dataSendingAccepted === 'string'
          ? stateReadState.accepted.dataSendingAccepted
          : '',
      stateState: stateValueStateOf(stateRead, baseline),
    },
    /** 配置里逐项写明的旧选择；`equivalent` 项保留原设置，`incompatible` 项需逐项确认。`confirmed` 为 true 的条目带 `acceptedVia` 说明来源。 */
    choices,
    /** 已在状态文件里逐项确认的旧选择字段名（设置页接受后回看、重启后仍保持）。 */
    acceptedChoices: Array.isArray(status?.acceptedChoices) ? status.acceptedChoices : [],
    /** 经部署配置 `migration.acceptedChoices` 逐项确认的旧选择字段名（只含已识别的不兼容选择）；与状态文件分列，回看时能分辨来源。 */
    configAcceptedChoices: Array.isArray(status?.configAcceptedChoices) ? status.configAcceptedChoices : [],
    /** 尚未确认的不兼容旧选择字段名；非空时接受动作必须逐项确认后才写入。 */
    unconfirmed: Array.isArray(status?.unconfirmed) ? status.unconfirmed : [],
    requiresConfirmation: status?.requiresConfirmation === true,
    ignored: status?.ignored ?? {},
    evidence: items.filter((item) => item.kind !== 'legacy-choice').map((item) => ({ kind: item.kind, detail: item.detail })),
    legacyEvidencePresent: status?.triggering === true,
    install: installViewOf(install, fileService),
    ...(typeof statePath === 'string' && statePath.length > 0 ? { statePath } : {}),
  };
}

/**
 * 建立安装/迁移状态服务。所有读取现读状态文件；接受动作幂等。
 * @param {object} options
 * @param {object} [options.fs] - 同步文件系统子集。
 * @param {string} options.statePath - `install-state.json` 路径。
 * @param {string} [options.pluginVersion] - 接受记录里保存的插件版本（仅供核对）。
 * @param {string} [options.requirementsBaseline] - 需求基线（仅供核对）。
 * @param {() => {evidence?: object, configValue?: unknown, install?: object}} options.probe
 *   - 每次读取时返回旧版本证据、配置键值与安装状态；抛错按读取失败呈现（不抛给 RPC）。
 * @param {string|(() => string)} [options.fileService] - 本地文件读取服务状态（{@link FILE_SERVICE_STATES} 之一，
 *   可传现读函数）；缺省或异常按 `unknown`，不冒充可用。
 * @param {() => number|string} [options.now] - 接受时间戳；缺省当前时间（ISO 字符串）。
 * @param {string} [options.baseline] - 当前数据发送基线。
 * @returns {{status: () => object, accept: () => object, identities: () => object, rememberIdentity: (info: object) => object, statePath: string}}
 */
export function createInstallState({
  fs = defaultFs,
  statePath,
  pluginVersion,
  requirementsBaseline,
  probe,
  fileService,
  now = () => new Date().toISOString(),
  baseline = DATA_SENDING_BASELINE,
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
      return {
        evidence: value.evidence ?? { present: false, items: [] },
        configValue: value.configValue,
        install: value.install,
        fileService: fileServiceNow(),
      };
    } catch (error) {
      return {
        evidence: { present: false, items: [] },
        configValue: undefined,
        install: { status: 'unknown', reason: `probe-failed: ${String(error?.message ?? error)}` },
        fileService: 'unknown',
        probeFailed: true,
      };
    }
  };

  const statusOf = (stateRead, probed) => {
    const status = migrationStatusOf({
      evidence: probed.evidence,
      stateRead,
      dataSendingAccepted: probed.configValue,
      baseline,
    });
    return migrationViewOf({
      status,
      stateRead,
      configValue: probed.configValue,
      statePath,
      install: probed.install,
      fileService: probed.fileService,
      baseline,
    });
  };

  const read = () => readMigrationState(fs, statePath);

  /** 读取同一状态文件里的 H4 身份映射；损坏/缺失按空映射，不抛给请求。 */
  const identities = () => {
    const stateRead = read();
    if (stateRead.exists !== true || stateRead.corrupt === true || stateRead.state === null || typeof stateRead.state !== 'object') return {};
    const value = stateRead.state.h4Identities;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
    return { ...value };
  };

  /**
   * 保存一条 H4 身份/根映射；保留迁移接受等已有字段。写失败只返回错误，不抛给建会话。
   * @param {{sessionId: string, identity?: string, rootSessionId?: string, rootPreset?: string}} info
   * @returns {{ok: boolean, changed?: boolean, error?: string}}
   */
  const rememberIdentity = (info) => {
    if (info === null || typeof info !== 'object' || typeof info.sessionId !== 'string' || info.sessionId.length === 0) {
      return { ok: false, error: 'invalid-session-id' };
    }
    const before = read();
    const base = before.exists === true && before.corrupt !== true && before.state !== null && typeof before.state === 'object'
      ? before.state
      : {};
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
      writeMigrationState(fs, statePath, { ...base, h4Identities: next });
      return { ok: true, changed: true };
    } catch (error) {
      return { ok: false, changed: false, error: String(error?.message ?? error) };
    }
  };

  return {
    statePath,
    identities,
    rememberIdentity,
    /** 当前安装/迁移状态；读文件失败按 corrupt 呈现，不把未知当已接受。 */
    status() {
      const probed = probeNow();
      const stateRead = read();
      return statusOf(stateRead, probed);
    },
    /**
     * 设置页的一次性接受：写状态文件（合并已有字段），返回写后状态。
     *
     * 不兼容旧选择必须逐项确认：`confirmations` 列出设置页实际展示并确认的字段名（也接受 `{field}` 对象）。
     * 尚有未确认项时返回 `ok=false, error='confirmation-required'`，不写盘；一般资料发送同意不能替代
     * 费用或资料变化的逐项确认。等效项不需要确认；已由部署配置 `migration.acceptedChoices` 接受的条目
     * 不在 `unconfirmed` 之内，也不因本次写盘改记为设置页来源（只写本次实际确认的字段名）。
     *
     * 已接受（或无待确认变化）时 changed=false、不写盘；写失败返回 ok=false，但仍回读当前状态供客户端保留旧内容。
     * @param {Array<string|{field: string}>} [confirmations] - 已逐项确认的旧选择字段名。
     * @returns {{ok: boolean, changed: boolean, state: object, error?: string, corruptDiscarded?: boolean}}
     */
    accept(confirmations) {
      const probed = probeNow();
      const before = read();
      const status = statusOf(before, probed);
      if (status.pending !== true) {
        return { ok: true, changed: false, state: status };
      }
      const confirmed = (Array.isArray(confirmations) ? confirmations : [])
        .map((entry) => (typeof entry === 'string' ? entry : entry !== null && typeof entry === 'object' ? entry.field : undefined))
        .filter((field) => typeof field === 'string' && field.length > 0);
      const missing = (Array.isArray(status.unconfirmed) ? status.unconfirmed : []).filter((field) => !confirmed.includes(field));
      if (missing.length > 0) {
        return { ok: false, changed: false, error: 'confirmation-required', state: status };
      }
      try {
        const base = before?.exists === true && before.corrupt !== true && before.state !== null && typeof before.state === 'object'
          ? before.state
          : {};
        const knownFields = new Set((Array.isArray(status.choices) ? status.choices : []).map((choice) => choice.field));
        const acceptedChoices = [...new Set([
          ...(Array.isArray(status.acceptedChoices) ? status.acceptedChoices : []),
          ...confirmed.filter((field) => knownFields.has(field)),
        ])];
        const record = acceptanceRecordOf({
          pluginVersion,
          requirementsBaseline,
          baseline,
          acceptedChoices,
          now: () => (typeof now() === 'string' ? now() : new Date().toISOString()),
        });
        writeMigrationState(fs, statePath, { ...base, ...record });
        const after = read();
        return {
          ok: true,
          changed: true,
          state: statusOf(after, probed),
          ...(before?.corrupt === true ? { corruptDiscarded: true } : {}),
        };
      } catch (error) {
        return {
          ok: false,
          changed: false,
          error: String(error?.message ?? error),
          state: statusOf(read(), probed),
        };
      }
    },
  };
}
