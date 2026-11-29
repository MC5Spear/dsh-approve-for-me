/**
 * 安装与迁移状态（design §9.5.1、§11.5）：客户端读取「是否需要接受数据发送变化」并执行一次性接受。
 *
 * 判定与存储仍以 `lib/config-migration.mjs` 为单一实现：
 * - 有效接受 = 状态文件 `dataSendingAccepted` 或配置键 `migration.dataSendingAccepted` 任一精确等于当前基线；
 * - 接受动作把 `{dataSendingAccepted, source:'settings', pluginVersion, requirementsBaseline, acceptedAt}`
 *   合并写入状态文件；重复接受只读状态、不重复写盘（幂等）。
 *
 * 本模块不读取用户 YAML，也不改配置；配置接受路径由宿主在 fiber 重建时交给迁移判定。
 * 文件读写经注入的同步 `fs` 子集（默认 `config-migration.mjs` 的 `defaultFs`）。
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

/** 数据发送配置侧的读取状态闭集。 */
export const SENDING_VALUE_STATES = Object.freeze(['current', 'stale-baseline', 'empty', 'invalid', 'absent']);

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
 * @param {string} [options.baseline]
 * @returns {object} 状态视图。
 */
export function migrationViewOf({ status, stateRead, configValue, statePath, install, baseline = DATA_SENDING_BASELINE }) {
  const acceptedFor = status?.acceptedFor;
  const stateReadState = stateRead?.state ?? {};
  return {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    /** 状态文件当前的 schema 版本；没有状态文件为 null。 */
    acceptedSchemaVersion: Number.isSafeInteger(stateReadState.schemaVersion) ? stateReadState.schemaVersion : null,
    /** 是否仍有待接受的数据发送范围变化（true 时审批不接管，原样交宿主流程）。 */
    hasPendingChange: status?.pending === true,
    pending: status?.pending === true,
    dataSending: {
      accepted: status?.accepted === true,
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
    ignored: status?.ignored ?? {},
    evidence: Array.isArray(status?.items) ? status.items : [],
    legacyEvidencePresent: (status?.items?.length ?? 0) > 0,
    install: install ?? { status: 'unknown' },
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
  now = () => new Date().toISOString(),
  baseline = DATA_SENDING_BASELINE,
} = {}) {
  const probeNow = () => {
    try {
      const value = probe?.() ?? {};
      return {
        evidence: value.evidence ?? { present: false, items: [] },
        configValue: value.configValue,
        install: value.install,
      };
    } catch (error) {
      return {
        evidence: { present: false, items: [] },
        configValue: undefined,
        install: { status: 'unknown', reason: `probe-failed: ${String(error?.message ?? error)}` },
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
     * 已接受时 changed=false、不写盘；写失败返回 ok=false，但仍回读当前状态供客户端保留旧内容。
     * @returns {{ok: boolean, changed: boolean, state: object, error?: string, corruptDiscarded?: boolean}}
     */
    accept() {
      const probed = probeNow();
      const before = read();
      const status = statusOf(before, probed);
      if (status.dataSending.accepted === true) {
        return { ok: true, changed: false, state: status };
      }
      try {
        const base = before?.exists === true && before.corrupt !== true && before.state !== null && typeof before.state === 'object'
          ? before.state
          : {};
        const record = acceptanceRecordOf({
          pluginVersion,
          requirementsBaseline,
          baseline,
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
