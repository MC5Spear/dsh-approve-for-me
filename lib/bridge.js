/**
 * dsh-approve-for-me — host 侧 RPC 服务（设置页、会话模型控件、审批卡片与记录视图）。
 *
 * 保留端点（design §10、§8.6；共 10 个）：
 * `getState`、`setSessionModel`、`modelEfforts`、`modelCatalog`、`pendingState`、`answerPending`、
 * `pendingSessions`、`presetCatalog`、`traceRecords`、`traceRecord`。
 * 迁移接受（design §9.5.1）另加最小命名 `migrationState`、`acceptDataSending`，W8 客户端按此接入。
 *
 * 已退役且不再暴露（design §12）：`reviewProtectionState`、`answerReviewEvidence`、
 * `reviewEvidenceState`、`reviewEvidenceWatch`、`subscribeReviewEvidence`、`breakerState`、`clearBreaker`。
 *
 * 会话级选择存在文件载体（`lib/session-store.js`，design §6.3）：读取顺序＝文件载体 → 旧事件折叠；
 * 写入只写文件载体，不写会话日志事件。状态、记录与人工应答来自运行时（`createRuntime` 的返回），
 * 未接入运行时按「不可用」如实返回，不伪造空列表或成功。
 *
 * 服务由装配方以 `new ApproveForMeService(ctx, deps)` 建立并 `ctx.provide('approveForMe', …)`；
 * `deps` 至少给 `runtime`（审批卡片/记录/人工）与 `config`（配置读取门），
 * 可选 `sessionStore`、`resolver`、`sessionModel`、`audit`、`fs`、`core`。
 * 直接经 `coreOf(ctx)` 读 W0 发布的运行状态作为后备。
 * @module dsh-approve-for-me/bridge
 */
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { coreOf } from './index.js';
import { collectModelIssues, normalizeModelChoice, parentModelOf, parseModelRef, selectReviewerModel } from './model-resolver.js';
import { resolveActivation } from './mode.js';
import { sessionModelOf } from './session-model.js';
import { createInstallState } from './runtime/install-state.js';
import { REQUIREMENTS_BASELINE } from './core/constants.js';

/** 装饰器标记所在的原型属性名（清单是主路径，SRC 回退靠它认领端点）。 */
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods';

/**
 * 保留的远程方法（顺序即清单顺序）。
 * 前 10 项为 design §10 的保留端点；后 2 项是迁移状态读取与一次性接受。
 */
export const RPC_METHODS = Object.freeze([
  'getState',
  'setSessionModel',
  'modelEfforts',
  'modelCatalog',
  'pendingState',
  'answerPending',
  'pendingSessions',
  'presetCatalog',
  'traceRecords',
  'traceRecord',
  'migrationState',
  'acceptDataSending',
]);

/** 已退役、不得再暴露的 RPC（design §12；测试据此核对清单）。 */
export const RETIRED_RPC_METHODS = Object.freeze([
  'reviewProtectionState',
  'answerReviewEvidence',
  'reviewEvidenceState',
  'reviewEvidenceWatch',
  'subscribeReviewEvidence',
  'breakerState',
  'clearBreaker',
]);

/** 安全调用：读取器抛错按缺失处理（RPC 不因可选服务故障变成异常）。 */
const safe = (fn, fallback = undefined) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/**
 * 把服务方法名写成网关认领用的标记。
 * @param {readonly string[]} methods
 * @returns {object}
 */
function descriptors(methods) {
  return Object.freeze({
    version: 1,
    methods: Object.freeze(methods.map((method) => Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) }))),
  });
}

/**
 * 组装会话级选择读取器：文件载体优先，旧事件折叠承接（design §6.3）。
 * `model: null` 按「清除」返回：清除会话选择，按父模型映射→全局默认继续解析。
 * @param {{read: (id: string) => {model: string | null, effort: string} | undefined} | undefined} store
 * @param {((session: object | undefined) => object | undefined) | undefined} [legacy]
 * @returns {(session: object | undefined) => object | undefined}
 */
export function createSessionChoiceReader(store, legacy = sessionModelOf) {
  return (session) => {
    const id = typeof session?.id === 'string' && session.id.length > 0 ? session.id : undefined;
    if (id !== undefined && store !== undefined && store !== null) {
      let entry;
      try {
        entry = store.read(id);
      } catch {
        entry = undefined;
      }
      if (entry !== undefined) {
        return entry.model === null ? { kind: 'clear' } : { kind: 'set', model: entry.model, effort: entry.effort };
      }
    }
    return legacy(session);
  };
}

/**
 * 安装状态探针（design §9.5.1、§11.5）：从 W0 发布的 `core` 读取旧证据与安装状态。
 * @param {object} core - `coreOf(ctx)` 的返回值。
 * @returns {{status: string, reason?: string}}
 */
export function installStatusOf(core) {
  const state = core?.state;
  if (state === 'unavailable') return { status: 'failed', reason: String(core?.reason ?? 'unavailable') };
  if (state === 'constructing') return { status: 'incomplete' };
  if (state === 'accepting' || state === 'disabled') return { status: 'complete' };
  if (state === 'stopping' || state === 'stopped') return { status: 'complete', reason: 'plugin-stopped' };
  return { status: 'unknown' };
}

/**
 * 会话级审查模型 RPC 服务（`approveForMe/*` 端点）。
 */
export class ApproveForMeService extends TypertRemoteService {
  /**
   * @param {object} ctx - 所属 cordis 上下文（需 `sessions`、`llm`、可选 `permissionPresets`）。
   * @param {object} [deps]
   * @param {object} [deps.runtime] - `createRuntime` 返回的运行时（卡片、人工应答、记录、迁移）。
   * @param {object} [deps.core] - W0 运行状态；缺省经 `coreOf(ctx)` 读取。
   * @param {{read: Function}} [deps.config] - 配置读取门；缺省取 `core.config`。
   * @param {() => {value?: object, revision?: number}} [deps.settingsSnapshot] - 兼容旧装配的配置快照读取器。
   * @param {object} [deps.sessionStore] - 会话级选择的文件载体。
   * @param {object} [deps.resolver] - 审批用模型解析器；缺省直接调用共享选择函数。
   * @param {object} [deps.installState] - `createInstallState` 结果；缺省按 `core.migration` 建立。
   * @param {object} [deps.fs] - 同步文件系统子集（迁移状态文件）。
   * @param {(fields: object) => void} [deps.audit] - 审计入口（缺省不写）。
   */
  constructor(ctx, deps = {}) {
    super(ctx, 'approveForMe');
    this.ctx = ctx;
    this.deps = deps;
    this.core = deps.core ?? safe(() => coreOf(ctx));
    this.runtime = deps.runtime ?? this.core?.runtime;
    this.config = deps.config ?? this.core?.config;
    this.choiceOf = createSessionChoiceReader(deps.sessionStore, deps.sessionModel ?? sessionModelOf);
    this.install = deps.installState ?? this.createInstallState();
  }

  /** 生效配置快照；读取失败返回空对象并保留错误（状态与迁移按降级呈现）。 */
  configSnapshot() {
    if (typeof this.deps.settingsSnapshot === 'function') {
      const snapshot = safe(() => this.deps.settingsSnapshot(), undefined);
      if (snapshot !== null && typeof snapshot === 'object') return { value: snapshot.value ?? {}, revision: snapshot.revision, error: undefined };
      return { value: {}, error: 'settings-unavailable' };
    }
    const read = safe(() => this.config?.read?.(), undefined);
    if (read === undefined || read?.ok !== true) return { value: {}, error: String(read?.reason ?? 'config-unavailable') };
    return { value: read.cfg ?? {}, error: read.degraded === true ? String(read.reason ?? 'degraded') : undefined };
  }

  /** 配置值（兼容旧 `config()` 读取器命名）。 */
  config() {
    return this.configSnapshot().value;
  }

  /** 按 id 取实活会话；客户端与宿主 id 前缀可能不同，逐级回退（不猜别的会话）。 */
  sessionOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
    const store = this.ctx?.sessions;
    if (store === undefined || store === null) return undefined;
    const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId;
    return safe(() => store.get?.(sessionId) ?? store.get?.(bare)
      ?? (store.list?.() ?? []).find((entry) => entry?.id === sessionId || entry?.id === bare), undefined);
  }

  /** 预设服务读取；服务缺失返回 undefined。 */
  permissionPresetsService() {
    return safe(() => this.ctx?.get?.('permissionPresets'), undefined)
      ?? safe(() => this.ctx?.permissionPresets, undefined);
  }

  /** 读模型选择（文件载体优先）。 */
  choiceFor(sessionId) {
    const session = this.sessionOf(sessionId);
    const fallback = session === undefined && typeof sessionId === 'string' && sessionId.length > 0 ? this.choiceOf({ id: sessionId }) : undefined;
    return { session, choice: this.choiceOf(session) ?? fallback };
  }

  /**
   * 读会话审查模型状态（design §10.3）：会话选择、全局默认、生效层、不可用诊断、接管判定与记录开关。
   * @param {string} sessionId
   * @returns {Promise<object>}
   */
  async getState(sessionId) {
    const snapshot = this.configSnapshot();
    const settings = snapshot.value;
    const { session, choice } = this.choiceFor(sessionId);
    const reviewer = settings.reviewer ?? {};
    let storeCorrupt = false;
    try {
      storeCorrupt = this.deps.sessionStore?.corrupt?.() === true;
    } catch {
      storeCorrupt = false;
    }
    const global = normalizeModelChoice(reviewer.model);
    const globalDefault = global?.model ?? '';
    const globalEffort = global?.effort ?? '';
    const parent = parentModelOf(session);
    const llm = this.deps.llm ?? this.ctx?.llm;
    let resolution;
    try {
      resolution = typeof this.deps.resolver?.selectFor === 'function'
        ? await this.deps.resolver.selectFor({ sessionChoice: choice, parent })
        : await selectReviewerModel(llm, reviewer, choice, parent);
    } catch (error) {
      process.stderr?.write?.(`approve-for-me: getState 模型选择失败：${error instanceof Error ? error.message : String(error)}\n`);
      resolution = { layer: 'unavailable', effort: 'none' };
    }
    let modelIssues = [];
    try {
      modelIssues = await collectModelIssues({ llm, reviewer, sessionChoice: choice, parent });
    } catch {
      modelIssues = [];
    }
    const activation = resolveActivation(
      { permissionPresets: () => this.permissionPresetsService(), trigger: settings.trigger ?? {}, mode: settings.mode },
      session,
    );
    const trace = settings.ui?.trace ?? {};
    return {
      found: session !== undefined,
      storeCorrupt,
      sessionModel: choice?.kind === 'set' ? choice.model : null,
      sessionEffort: choice?.kind === 'set' ? choice.effort ?? '' : '',
      globalDefault,
      globalEffort,
      modelIssues,
      effective: resolution.layer === 'unavailable' ? '' : `${resolution.provider}/${resolution.model}`,
      effectiveEffort: resolution.effort === 'none' ? '' : (resolution.effort ?? ''),
      layer: resolution.layer,
      preset: activation.preset,
      active: activation.active === true,
      trace: {
        capture: typeof trace.capture === 'string' ? trace.capture : 'summary',
        ownView: trace.ownView !== false,
        turnSummary: trace.turnSummary !== false,
        legacyRow: trace.legacyRow === true,
      },
      ...(snapshot.error === undefined ? {} : { configError: snapshot.error }),
    };
  }

  /**
   * 写会话级选择；`model=null` 写清除条目。只写文件载体，不写会话日志事件（design §6.3）。
   * @param {string} sessionId
   * @param {string|null} model
   * @param {string} [effort]
   * @returns {{ok: boolean, error?: string, backupFile?: string}}
   */
  setSessionModel(sessionId, model, effort) {
    const session = this.sessionOf(sessionId);
    const target = model ?? null;
    if (target !== null && parseModelRef(target, 'x') === undefined) return { ok: false, error: 'invalid-model-ref' };
    const key = typeof session?.id === 'string' && session.id.length > 0 ? session.id : sessionId;
    let written = false;
    try {
      written = this.deps.sessionStore?.write?.(key, target, effort ?? '') === true;
    } catch {
      written = false;
    }
    if (written) {
      const backupFile = safe(() => this.deps.sessionStore?.lastBackupFile?.(), undefined);
      if (typeof backupFile === 'string' && backupFile.length > 0) {
        this.audit({ phase: 'screen', action: 'skip', source: 'config', degraded: 'session:store-recovered', reason: `损坏的会话选择文件已备份为 ${backupFile} 并按空表重建` });
        return { ok: true, backupFile };
      }
      return { ok: true };
    }
    const issue = safe(() => this.deps.sessionStore?.lastWriteIssue?.(), undefined);
    if (issue?.issue === 'capacity-full') {
      this.audit({ phase: 'screen', action: 'skip', source: 'config', degraded: 'session:capacity-full', reason: '会话级选择条目已达上限，拒存新条目、既有选择保持原值' });
      return { ok: false, error: 'session-store-capacity-full' };
    }
    if (issue?.issue === 'backup-failed') {
      this.audit({ phase: 'screen', action: 'skip', source: 'config', degraded: 'session:backup-failed', reason: `损坏的会话选择文件备份失败，拒写保留原文件（${issue.error ?? ''}）` });
      return { ok: false, error: 'session-store-backup-failed' };
    }
    this.audit({ phase: 'screen', action: 'skip', source: 'config', degraded: 'session:file-store-failed', reason: '会话级选择写入失败，未落盘' });
    return { ok: false, error: 'session-store-unwritable' };
  }

  /** 某模型支持的推理档位（design §10.3）。 */
  async modelEfforts(provider, model) {
    try {
      const info = await this.ctx?.llm?.resolveModelInfo(provider, model);
      const efforts = (info?.reasoning?.efforts ?? [])
        .filter((entry) => typeof entry?.id === 'string' && entry.id.length > 0)
        .map((entry) => ({ id: entry.id }));
      return { efforts, defaultEffort: typeof info?.reasoning?.defaultEffort === 'string' ? info.reasoning.defaultEffort : '' };
    } catch {
      return { efforts: [], defaultEffort: '' };
    }
  }

  /** 可选模型目录，按 provider 分组（design §10.3）。 */
  async modelCatalog() {
    try {
      const providers = this.ctx?.llm?.listProviders?.() ?? [];
      const rows = await Promise.all(providers
        .filter((entry) => typeof entry?.id === 'string' && entry.id.length > 0)
        .map(async (entry) => {
          const models = safe(() => this.ctx?.llm?.listModels?.(entry.id), Promise.resolve([]));
          const list = models !== null && typeof models?.then === 'function' ? await models.catch(() => []) : models ?? [];
          return { id: entry.id, models: (Array.isArray(list) ? list : []).filter((model) => typeof model?.id === 'string' && model.id.length > 0).map((model) => ({ id: model.id })) };
        }));
      return { providers: rows };
    } catch {
      return { providers: [] };
    }
  }

  /** 权限预设目录与配置回显（design §10.2）。 */
  presetCatalog() {
    const configuredPresets = this.configSnapshot().value?.trigger?.presets;
    const configured = Array.isArray(configuredPresets) ? configuredPresets : [];
    const rows = [];
    const service = this.permissionPresetsService();
    try {
      const table = service?.presets ?? {};
      for (const id of service?.names ?? []) {
        if (typeof id !== 'string' || id.length === 0) continue;
        const spec = table[id] ?? {};
        rows.push({
          id,
          label: typeof spec.name === 'string' && spec.name.length > 0 ? spec.name : id,
          description: typeof spec.description === 'string' ? spec.description : '',
          isDefault: service?.defaultPreset === id,
        });
      }
    } catch {
      // 部分目录仍可用：已成功读取的行照常返回。
    }
    return { presets: rows, configured: configured.filter((id) => typeof id === 'string' && id.length > 0) };
  }

  /** 审批卡片状态（design §7.2）；运行时未接入时为 `failed`，不伪造空成功。 */
  pendingState(sessionId) {
    if (this.runtime === undefined || typeof this.runtime.pendingState !== 'function') {
      return { status: 'failed', entries: [], revision: 0, reason: 'runtime-unavailable' };
    }
    const value = this.runtime.pendingState(sessionId);
    return { status: 'ok', entries: Array.isArray(value?.entries) ? value.entries : [], revision: Number.isSafeInteger(value?.revision) ? value.revision : 0 };
  }

  /**
   * 人工应答。接收时刻由运行时在入口用单调时钟记录（design §7.2「及时但稍后处理」）。
   * @param {string} sessionId
   * @param {string} approvalId
   * @param {'allowed-once'|'rejected'} outcome
   * @returns {{status: string, late?: boolean, reason?: string}}
   */
  answerPending(sessionId, approvalId, outcome) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('approve-for-me: answerPending requires sessionId');
    if (typeof approvalId !== 'string' || approvalId.length === 0) throw new Error('approve-for-me: answerPending requires approvalId');
    if (outcome !== 'allowed-once' && outcome !== 'rejected') throw new Error('approve-for-me: answerPending outcome must be allowed-once or rejected');
    if (this.runtime === undefined || typeof this.runtime.answerPending !== 'function') {
      return { status: 'failed', reason: 'runtime-unavailable' };
    }
    return this.runtime.answerPending({ sessionId, approvalId, outcome });
  }

  /** 侧栏待决标记（design §10.6）；只标记仍可作答的会话。 */
  pendingSessions(sessionIds) {
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) throw new Error('approve-for-me: pendingSessions requires 1..64 session ids');
    if (sessionIds.length > 64) throw new Error('approve-for-me: pendingSessions requires 1..64 session ids');
    if (this.runtime === undefined || typeof this.runtime.pendingSessions !== 'function') {
      return { status: 'failed', entries: [], revision: 0, reason: 'runtime-unavailable' };
    }
    return this.runtime.pendingSessions(sessionIds);
  }

  /** 记录列表（design §8.6）；读取失败不显示为空。 */
  traceRecords(sessionId) {
    if (this.runtime === undefined || typeof this.runtime.traceRecords !== 'function') {
      return { status: 'failed', records: [], hasUnpersisted: false, reason: 'runtime-unavailable' };
    }
    return this.runtime.traceRecords(sessionId);
  }

  /** 记录详情（design §8.6）。 */
  traceRecord(sessionId, approvalId) {
    if (this.runtime === undefined || typeof this.runtime.traceRecord !== 'function') {
      return { status: 'failed', record: null, reason: 'runtime-unavailable' };
    }
    return this.runtime.traceRecord(sessionId, approvalId);
  }

  /** 安装/迁移状态（design §9.5.1）；未接状态文件时如实报告不可用。 */
  migrationState() {
    if (this.install === undefined) {
      return {
        ok: false,
        reason: 'migration-unavailable',
        acceptedSchemaVersion: null,
        hasPendingChange: false,
        pending: false,
        dataSending: {
          accepted: false,
          baseline: '',
          acceptedVia: null,
          acceptedValue: '',
          source: 'none',
          acceptedAt: null,
          pluginVersion: null,
          requirementsBaseline: null,
          configValue: '',
          configState: 'absent',
          stateValue: '',
          stateState: 'absent',
        },
        ignored: {},
        evidence: [],
        legacyEvidencePresent: false,
        install: { status: 'unknown' },
      };
    }
    return this.install.status();
  }

  /** 一次性接受数据发送变化；无待接受变更时幂等返回，不写状态文件（design §9.5.1）。 */
  acceptDataSending() {
    if (this.install === undefined) return { ok: false, changed: false, error: 'migration-unavailable', state: this.migrationState() };
    // 全新安装、无旧证据或此前已接受：没有待确认的变化，接受动作不落盘。
    const current = this.install.status();
    if (current?.hasPendingChange !== true) return { ok: true, changed: false, state: current };
    const result = this.install.accept();
    if (this.core?.migration !== undefined && result?.state !== undefined) {
      this.core.migration.pending = result.state.hasPendingChange === true;
      this.core.migration.accepted = result.state.dataSending?.accepted === true;
      this.core.migration.acceptedVia = result.state.dataSending?.acceptedVia ?? undefined;
      this.core.migration.acceptedFor = result.state.dataSending?.accepted === true ? { dataSendingAccepted: result.state.dataSending.acceptedValue, source: result.state.dataSending.source } : undefined;
    }
    return result;
  }

  /** 建立缺省安装状态服务（`core.migration` 提供路径与旧证据）。 */
  createInstallState() {
    const core = this.core;
    const statePath = core?.migration?.statePath;
    if (typeof statePath !== 'string' || statePath.length === 0) return undefined;
    return createInstallState({
      fs: this.deps.fs,
      statePath,
      pluginVersion: core?.pluginVersion ?? core?.migration?.acceptedFor?.pluginVersion,
      requirementsBaseline: REQUIREMENTS_BASELINE,
      probe: () => ({
        evidence: { present: (core?.migration?.items?.length ?? 0) > 0, items: core?.migration?.items ?? [] },
        configValue: this.configSnapshot().value?.migration?.dataSendingAccepted,
        install: installStatusOf(core),
      }),
    });
  }

  /** 审计入口（缺省不写；出口失败不影响 RPC）。 */
  audit(fields) {
    try {
      this.deps.audit?.(fields);
    } catch {
      // 审计失败不影响状态服务。
    }
  }
}

Object.defineProperty(ApproveForMeService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: descriptors(RPC_METHODS),
});

export default ApproveForMeService;
