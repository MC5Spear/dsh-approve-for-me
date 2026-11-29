/**
 * dsh-approve-for-me — 宿主半（插件入口）。
 *
 * 本入口只做接线，判断逻辑都在 `lib/` 的纯模块里：
 * 1. 读取并校验配置（volatile 字段每次现算；无效时服务上一份有效配置，没有则不接管）；
 * 2. 宿主守卫（design §11.1）：同版同树才接管，否则记录实际版本与来源；
 * 3. 迁移检测（design §9.5.1）：汇总旧版本证据与接受状态；待确认时 gate 原样下传，
 *    设置页仍可通过 bridge 的 `acceptDataSending` 接受后即时解除待确认；
 * 4. 生命周期（design §2.10）：监听器先注册、异步停用序列后注册，cordis 逆序清理时
 *    先停止接收、中止在飞，再撤销监听器；停用可重复；
 * 5. 发布运行状态供记录/RPC（W7）读取：`coreOf(ctx)`。
 *
 * 新核心路径：`createRuntime`（W6 调度、人工、结算、通知、审计、记录）→ `createGate`
 * （W1 规则/绑定/接管）→ `createReviewer`（W4 提示与输出契约 + W5 路由/调用/工具轮）。
 * W2 装配与 W3 只读工具由 W5 审查器内部调用；本文件只提供宿主服务与生命周期接线。
 *
 * @module dsh-approve-for-me
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  Config as PluginConfig,
  normalizeConfig,
  parentModelRuleKey,
  parseConcurrencyModelRef,
  normalizeRuleProvider,
  retiredFieldsOf,
} from './config.js';
import {
  defaultFs,
  legacyEvidenceOf,
  migrationStatePathOf,
  migrationStatusOf,
  readMigrationState,
  reviewsDirOf,
  scanLegacyRecords,
} from './config-migration.mjs';
import { DATA_DIR_NAME, DATA_SENDING_BASELINE, REQUIREMENTS_BASELINE, SCHEMA_VERSION } from './core/constants.js';
import { checkHostTree, defaultRealpath, readManifestFromUrl } from './core/host-guard.js';
import { createLifecycle } from './core/lifecycle.js';
import { createExtractCache } from './core/extract-cache.js';
import { createReviewer } from './core/reviewer.js';
import { createToolSupportTable, parentModelOf, resolveReviewerRoute } from './core/review-model.js';
import { createGate } from './gate.js';
import { ApproveForMeService, installStatusOf } from './bridge.js';
import { createAuditFile } from './runtime/audit-file.js';
import { formatAuditLine } from './runtime/audit.js';
import { createInstallState } from './runtime/install-state.js';
import { createRuntime } from './runtime/runtime.js';
import { createSessionStore } from './session-store.js';
import { injectionMessage } from './source.js';
import { redactText as redactAuditText } from './runtime/redact.js';

/** cordis 插件名；bundle patch 以 `dsh-approve-for-me` 引用本行。 */
export const name = 'dsh-approve-for-me';

/** 审批、模型与会话服务都必须在场；其余服务（sessionQuery、workingDirectory、permissionPresets、fs、agents）经 `ctx.get` 可选读取。 */
export const inject = ['approval', 'llm', 'sessions'];

/** 宿主行 Config：字段、默认与校验见 `lib/config.js`。 */
export const Config = PluginConfig;

/** 兼容导出：W0/W8 客户端与旧装配共用同一解析口径。 */
export { normalizeRuleProvider, parentModelRuleKey, parseConcurrencyModelRef };

/** 本包 manifest 的位置；守卫据此取准入集合与插件版本。 */
const OWN_PACKAGE_URL = new URL('../package.json', import.meta.url);

/**
 * DSH 数据根目录：`DSH_HOME` 优先、缺省回落 `~/.dsh`，与记录目录同一解析口径（design §8.5）。
 * @param {object} [env] - 环境变量注入（测试用）。
 * @returns {string}
 */
export function dshHome(env = process.env) {
  const configured = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  return configured.length > 0 ? configured : join(homedir(), '.dsh');
}

/**
 * 读取本包 manifest；读不到时返回空对象（守卫会按「准入声明不可解析」拒绝接管）。
 * @param {string} [url] - manifest 的 file URL。
 * @returns {object}
 */
export function ownPackage(url = OWN_PACKAGE_URL) {
  try {
    return JSON.parse(readFileSync(url, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * 建立配置读取门：每次读取现算生效配置；读取失败时服务上一份有效配置并标记来源，
 * 从未成功读取则返回失败（调用方不接管，不以默认值冒充用户配置）。
 * @param {object} config - 宿主材料化的配置入口值（volatile 字段为稳定引用）。
 * @param {object} [options]
 * @param {(value: object) => object} [options.normalize] - 归一函数（测试注入）。
 * @returns {{read: () => {ok: boolean, cfg?: object, degraded?: boolean, reason?: string}, servedFrom: string, lastError: string, retiredFields: () => object[]}}
 */
export function createConfigGate(config, { normalize = normalizeConfig } = {}) {
  let lastGood = null;
  const state = { servedFrom: 'none', lastError: '' };
  return {
    get servedFrom() {
      return state.servedFrom;
    },
    get lastError() {
      return state.lastError;
    },
    retiredFields: () => retiredFieldsOf(config),
    read() {
      try {
        const cfg = normalize(config);
        lastGood = cfg;
        state.servedFrom = 'live';
        state.lastError = '';
        return { ok: true, cfg };
      } catch (error) {
        state.lastError = error instanceof Error ? error.message : String(error);
        if (lastGood !== null) {
          state.servedFrom = 'previous-valid';
          return { ok: true, cfg: lastGood, degraded: true, reason: state.lastError };
        }
        state.servedFrom = 'none';
        return { ok: false, reason: state.lastError };
      }
    },
  };
}

/**
 * 取原始用户层配置：宿主把 schema 默认只材料化在 `fiber.config`，`ctx.fiber._config` 才是用户实参
 * （键缺席＝无覆盖）。直测替身没有 `_config` 或与入口值同源时，退回入口值本身——退役字段在
 * 入口值里同样可见，只是无法区分默认与覆盖。
 * @param {object} ctx - cordis 上下文。
 * @param {object} config - `apply` 收到的配置。
 * @returns {object}
 */
export function rawUserConfigOf(ctx, config) {
  const raw = ctx?.fiber?._config;
  if (raw !== null && raw !== undefined && typeof raw === 'object' && raw !== config) return raw;
  return config ?? {};
}

/**
 * 安全日志：宿主 logger 不可用时退回 stderr；不向宿主启动 stdout 写任何行。
 * @param {object} ctx - cordis 上下文。
 * @returns {{warn: (message: string) => void, info: (message: string) => void}}
 */
export function safeLogger(ctx) {
  let logger;
  try {
    logger = ctx?.logger;
  } catch {
    logger = undefined;
  }
  if (logger !== null && logger !== undefined && typeof logger.warn === 'function') {
    return { warn: (m) => logger.warn(m), info: (m) => (typeof logger.info === 'function' ? logger.info(m) : logger.warn(m)) };
  }
  return {
    warn: (message) => process.stderr.write(`approve-for-me: ${message}\n`),
    info: (message) => process.stderr.write(`approve-for-me: ${message}\n`),
  };
}

/** 各上下文对应的运行状态（W7 的记录/RPC 经此读取，不向 ctx 挂属性）。 */
const cores = new WeakMap();

/**
 * 读取某个上下文上已发布的运行状态。
 * @param {object} ctx - cordis 上下文。
 * @returns {object | undefined}
 */
export function coreOf(ctx) {
  return cores.get(ctx);
}

/**
 * 宿主服务读取器：`ctx.get(name, false)` 先取（未 inject 的可选服务，缺省不抛），再退回直接属性。
 * @param {object} ctx
 * @param {string} name
 * @returns {unknown}
 */
function optionalServiceOf(ctx, name) {
  let viaGet;
  if (typeof ctx?.get === 'function') {
    try {
      viaGet = ctx.get(name, false);
    } catch {
      viaGet = undefined;
    }
  }
  if (viaGet !== undefined && viaGet !== null) return viaGet;
  try {
    return ctx?.[name];
  } catch {
    return undefined;
  }
}

/**
 * 读当前工作目录下的 AGENTS.md。仅在宿主 fs 提供 W3 所需读取子集时启用；失败返回 undefined，
 * 不阻断装配（W2 会把该情况记入来源状态）。
 * @param {object | undefined} fs - 宿主 `ctx.fs`。
 * @param {string} cwd
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<{text: string, note: string} | undefined>}
 */
async function readCurrentInstructions(fs, cwd, signal) {
  if (typeof cwd !== 'string' || cwd.length === 0 || fs === null || fs === undefined) return undefined;
  try {
    const resolved = await fs.resolve('AGENTS.md', { cwd, signal });
    if (signal?.aborted === true) return undefined;
    const info = await fs.stat(resolved?.target ?? resolved, signal);
    if (info === undefined || info.type !== 'file') return undefined;
    const text = await fs.readText(resolved?.target ?? resolved, signal);
    if (typeof text !== 'string' || text.length === 0) return undefined;
    return { text, note: '当前文件，可能与会话开始时不同' };
  } catch {
    return undefined;
  }
}

/**
 * 包装会话选择文件载体：读/写时发现文件损坏只记录一次降级原因，读取按空表继续，
 * 不阻断审批；具体重建/备份仍由 session-store 的写路径完成。
 * @param {object} store - `createSessionStore` 返回值。
 * @param {{warn: Function}} log
 * @returns {object}
 */
function sessionStoreWithLogging(store, log) {
  let corruptReported = false;
  const noteCorrupt = () => {
    try {
      if (corruptReported !== true && store.corrupt?.() === true) {
        corruptReported = true;
        log.warn('会话级模型选择文件损坏，按空选择降级；下次写入会先备份原文件再重建');
      }
    } catch {
      // 损坏探针失败不阻断读取。
    }
  };
  return {
    read(sessionId) {
      const entry = store.read(sessionId);
      noteCorrupt();
      return entry;
    },
    write(sessionId, model, effort) {
      const written = store.write(sessionId, model, effort);
      noteCorrupt();
      return written;
    },
    clear(sessionId) {
      return store.clear(sessionId);
    },
    all() {
      return store.all();
    },
    corrupt() {
      return store.corrupt();
    },
    lastWriteIssue() {
      return store.lastWriteIssue?.();
    },
    lastBackupFile() {
      return store.lastBackupFile?.();
    },
  };
}

/**
 * 插件入口。
 * @param {object} ctx - cordis 上下文。
 * @param {object} [config] - 宿主材料化的配置。
 * @param {object} [overrides] - 测试注入（宿主不传）：`host`（守卫结果）、`home`（数据根）、`fs`（迁移文件系统子集）、
 *   `recordFs`（记录文件系统）、`sessionStore`、`resolver`、`installState`、`deliver`、`redact`、`migrationGate=false`。
 * @returns {void}
 */
export function apply(ctx, config = {}, overrides = {}) {
  const log = safeLogger(ctx);
  const gate = createConfigGate(config);
  const initial = gate.read();
  const pkg = ownPackage();
  const host = overrides.host ?? checkHostTree({ pkg, resolve: (s) => import.meta.resolve(s), readManifest: readManifestFromUrl, realpath: defaultRealpath });
  const version = typeof pkg.version === 'string' ? pkg.version : '';

  // 迁移检测与接管前置门（design §9.5.1）：有旧版本证据且未接受当前数据发送范围基线 → 迁移待确认 → 不接管审批（原样下传）。
  // 接受 = 状态文件或配置键 `migration.dataSendingAccepted` 任一精确等于当前基线；插件版本与记录格式升级不使接受失效。
  const home = overrides.home ?? dshHome();
  const fs = overrides.fs ?? defaultFs;
  const statePath = migrationStatePathOf(home);
  const stateRead = readMigrationState(fs, statePath);
  const records = scanLegacyRecords(fs, reviewsDirOf(home));
  const evidence = legacyEvidenceOf({ rawUserConfig: rawUserConfigOf(ctx, config), recordsScan: records, stateRead });
  const migration = migrationStatusOf({
    evidence,
    stateRead,
    dataSendingAccepted: initial.ok ? initial.cfg.migration.dataSendingAccepted : undefined,
    pluginVersion: version,
  });

  /** @type {object} 运行状态快照（W7 读取）。 */
  const core = {
    pluginVersion: version,
    schemaVersion: SCHEMA_VERSION,
    dataSendingBaseline: DATA_SENDING_BASELINE,
    state: 'constructing',
    reason: '',
    host,
    config: gate,
    migration: { ...migration, statePath, recordsTruncated: records.truncated, stateCorrupt: stateRead.corrupt === true },
    lifecycle: null,
    gate: null,
    runtime: null,
    service: null,
    auditLog: [],
    stopReport: undefined,
  };
  cores.set(ctx, core);
  /** 审计行内存日志上限：只保留最近的行供诊断读取，完整记录由 W7 落盘。 */
  const AUDIT_LOG_MAX = 512;
  const pushAudit = (line) => {
    core.auditLog.push(line);
    if (core.auditLog.length > AUDIT_LOG_MAX) core.auditLog.splice(0, core.auditLog.length - AUDIT_LOG_MAX);
  };

  if (!initial.ok) {
    core.state = 'unavailable';
    core.reason = `config-invalid: ${initial.reason}`;
    log.warn(`配置无效，不接管审批：${initial.reason}`);
    return;
  }
  if (initial.cfg.enabled !== true) {
    core.state = 'disabled';
    core.reason = 'enabled=false';
    return;
  }
  if (!host.ok) {
    core.state = 'unavailable';
    core.reason = `host-guard: ${host.reason}`;
    log.warn(`宿主环境不满足同版同树要求，不接管审批：${host.reason}`);
    return;
  }

  const lifecycle = createLifecycle();
  core.lifecycle = lifecycle;
  core.state = 'accepting';
  if (migration.pending === true) {
    log.warn('迁移待确认：旧版本证据存在且未接受当前数据发送范围基线，审批不接管、原样交宿主流程；设置页接受后即时生效');
  }

  // 审计出口：内存 512 行环形日志 + 私有文件 + stderr。文件由异步有界队列写入，失败只计数/告警，
  // 不进入审批调用链；stderr 保持 `[approve-for-me]` 单行格式供装置解析。
  const auditLogPath = overrides.auditPath ?? join(home, DATA_DIR_NAME, 'audit.log');
  const auditFile = overrides.auditFile ?? createAuditFile({
    file: auditLogPath,
    onIssue: (issue) => log.warn(`审计文件写出降级：${issue.event}${issue.file === undefined ? '' : `（${issue.file}）`}${issue.error === undefined ? '' : `：${issue.error}`}`),
  });
  core.auditFile = auditFile;
  core.auditLogPath = auditLogPath;
  core.auditWriteFailures = 0;
  const stderrWrite = typeof overrides.stderrWrite === 'function'
    ? overrides.stderrWrite
    : (line) => process.stderr.write(`${line}\n`);
  const emitAuditLine = (line) => {
    if (typeof line !== 'string' || line.length === 0) return;
    pushAudit(line);
    try {
      stderrWrite(line);
    } catch {
      core.auditWriteFailures += 1;
    }
    try {
      auditFile.write(line);
    } catch {
      core.auditWriteFailures += 1;
    }
    if (typeof overrides.writeAudit === 'function') {
      try {
        overrides.writeAudit(line);
      } catch {
        core.auditWriteFailures += 1;
      }
    }
  };
  const auditPatterns = () => {
    const read = gate.read();
    return read.ok && Array.isArray(read.cfg.context?.redactPatterns) ? read.cfg.context.redactPatterns : [];
  };
  const redactAuditReason = (reason) => {
    try {
      return redactAuditText(typeof reason === 'string' ? reason : String(reason ?? ''), auditPatterns());
    } catch {
      return '[redaction-unavailable]';
    }
  };

  const service = (name) => optionalServiceOf(ctx, name);
  const hostFs = () => service('fs') ?? ctx?.fs;
  const gateServices = {
    sessionQuery: () => service('sessionQuery'),
    sessionController: () => service('sessionController'),
    sessionProjections: () => service('sessionProjections'),
    workingDirectory: () => service('workingDirectory'),
    permissionPresets: () => service('permissionPresets'),
    approval: () => service('approval'),
    sessions: () => service('sessions'),
    shell: () => service('shell'),
    fs: hostFs,
    llm: () => ctx?.llm,
  };

  // 迁移门每次请求现读 core.migration.pending；接受动作由 bridge 更新该字段，不要求重载插件。
  const takeoverGate = overrides.migrationGate === false
    ? undefined
    : () => (core.migration?.pending === true ? { ok: false, why: 'migration-pending' } : { ok: true });
  core.takeoverGate = takeoverGate;
  // gate/bridge 的迁移、跳过与维护审计不经过 runtime 结算出口；统一归一成同一条
  // `[approve-for-me]` 单行后交给统一出口，避免内存、stderr 与私有文件各写一套格式。
  const emitStructuredAudit = (line, entry) => {
    const fields = entry !== null && typeof entry === 'object' ? entry : {};
    const formatted = formatAuditLine({
      phase: fields.phase,
      sid: fields.sid,
      id: fields.approvalId ?? fields.id,
      callId: fields.callId,
      tool: fields.tool,
      stage: fields.stage,
      source: fields.source,
      outcome: fields.outcome,
      action: fields.action,
      reason: redactAuditReason(fields.reason ?? line),
    }, { now: (overrides.now ?? Date.now)() });
    emitAuditLine(formatted.line);
  };
  const gateOutlets = {
    audit: (line, entry) => emitStructuredAudit(line, entry),
    notify: typeof overrides.notify === 'function' ? overrides.notify : () => {},
  };
  const gateFactory = (deps) => createGate({
    ...deps,
    outlets: {
      audit: typeof deps?.outlets?.audit === 'function' ? deps.outlets.audit : gateOutlets.audit,
      notify: typeof deps?.outlets?.notify === 'function'
        ? (payload, binding) => {
          if (typeof overrides.notify === 'function') {
            try {
              overrides.notify(payload, binding);
            } catch {
              // 通知观察口失败不影响运行时结算。
            }
          }
          return deps.outlets.notify(payload, binding);
        }
        : gateOutlets.notify,
    },
    ...(takeoverGate === undefined ? {} : { takeoverGate }),
  });

  // 会话级模型选择载体：插件自己的数据目录，不写宿主设置或会话事件（design §6.3）。
  // 读/写文件损坏时由包装器记录一次降级原因；读取继续返回空选择，审批不被阻断。
  const sessionModelsPath = join(home, DATA_DIR_NAME, 'session-models.json');
  const sessionStore = overrides.sessionStore ?? sessionStoreWithLogging(createSessionStore({
    file: sessionModelsPath,
    onIssue: (issue) => log.warn(`会话级模型选择文件维护失败：${issue.event}${issue.file === undefined ? '' : `（${issue.file}）`}${issue.error === undefined ? '' : `：${issue.error}`}`),
  }), log);
  core.sessionStore = sessionStore;
  core.sessionModelsPath = sessionModelsPath;

  // 安装状态由入口统一建立，bridge 与 runtime 共用同一实例。bridge 自身的 `createInstallState`
  // 读取 `this.config()`，而构造函数把 `this.config` 设为配置读取门对象；入口显式注入可避免该命名冲突。
  const installState = overrides.installState ?? createInstallState({
    fs,
    statePath,
    pluginVersion: version,
    requirementsBaseline: REQUIREMENTS_BASELINE,
    probe: () => {
      const read = gate.read();
      return {
        evidence: { present: Array.isArray(core.migration.items) && core.migration.items.length > 0, items: core.migration.items ?? [] },
        configValue: read.ok ? read.cfg?.migration?.dataSendingAccepted : undefined,
        install: installStatusOf(core),
      };
    },
  });

  // bridge 先建立以拿到安装状态服务；TypertRemoteService 构造时注册 `approveForMe`。
  // 迁移待确认也注册服务——设置页需要读取并接受迁移，否则无法解除待确认。
  const bridge = new ApproveForMeService(ctx, {
    core,
    config: gate,
    sessionStore,
    resolver: overrides.resolver,
    installState,
    fs,
    audit: (entry) => {
      if (typeof overrides.audit === 'function') overrides.audit(entry);
      // bridge 的维护/迁移审计也走 runtime 出口，统一受 enabled/maxLineBytes 与队列预算约束；
      // runtime 尚未建立时（构造早期）才回退到入口格式化出口。
      if (typeof core.runtime?.audit?.record === 'function') {
        core.runtime.audit.record(entry);
        return;
      }
      emitStructuredAudit(undefined, entry);
    },
  });
  core.service = bridge;

  const toolSupport = createToolSupportTable();
  const extractCache = createExtractCache();
  const reviewServices = {
    get sessionQuery() {
      return service('sessionQuery');
    },
    get sessionController() {
      return service('sessionController');
    },
    get fs() {
      return hostFs();
    },
    readCurrentInstructions: (cwd, signal) => readCurrentInstructions(hostFs(), cwd, signal),
  };
  const reviewer = createReviewer({
    llm: () => ctx?.llm,
    cache: extractCache,
    services: reviewServices,
    toolSupport,
    sessionChoiceOf: (sessionId) => bridge.choiceFor(sessionId).choice,
    // W6 调度器负责全局/单会话/路由三窗；关闭 W5 自己的模型并发窗，避免双重占用。
    modelLimiter: false,
  });

  const resolveRoute = async (binding, cfg) => {
    try {
      const parent = parentModelOf(binding?.requester);
      const result = await resolveReviewerRoute({
        llm: ctx?.llm,
        reviewer: cfg?.reviewer ?? {},
        parent,
        sessionChoice: bridge.choiceFor(binding?.sessionId).choice,
        toolSupport,
      });
      if (result.ok !== true) return { fallbackReason: result.code };
      return {
        provider: result.route.provider,
        model: result.route.model,
        effort: result.route.effort,
        layer: result.route.layer,
        fallbackReason: result.route.fallbackReason,
      };
    } catch (error) {
      return { fallbackReason: `resolve-route-failed: ${String(error?.message ?? error)}` };
    }
  };

  const deliver = overrides.deliver ?? ((agent, text) => {
    if (agent !== null && agent !== undefined && typeof agent.inject === 'function') return agent.inject(injectionMessage(text));
    return undefined;
  });

  const runtime = createRuntime({
    config: gate,
    services: gateServices,
    lifecycle,
    review: reviewer.review,
    resolveRoute,
    deliver,
    redact: overrides.redact ?? ((text, patterns) => redactAuditText(text, patterns)),
    installState,
    recordsDir: reviewsDirOf(home),
    ...(overrides.recordFs === undefined ? {} : { fs: overrides.recordFs }),
    isSessionLive: (sessionId) => service('sessions')?.get?.(sessionId) !== undefined,
    writeAudit: emitAuditLine,
    registerIdentity: (agent, info) => installState.rememberIdentity?.(info),
    rememberRoot: (info) => installState.rememberIdentity?.(info),
    loadIdentities: () => installState.identities?.() ?? {},
    log,
    now: overrides.now,
    createGate: gateFactory,
  });
  core.runtime = runtime;
  core.gate = runtime.gate;
  bridge.runtime = runtime;

  // 接受动作写状态文件后让运行时的配置/调度快照重算；迁移门每次读 core，已是即时生效。
  const acceptDataSending = bridge.acceptDataSending.bind(bridge);
  bridge.acceptDataSending = () => {
    const result = acceptDataSending();
    runtime.reconfigure();
    return result;
  };

  // 注册顺序（design §2.10）：监听器先登记，异步停用最后登记——清理按逆序，卸载时先停用再撤监听。
  if (migration.pending === true) {
    // 迁移待确认时 gate 仍接线，但每个请求经 takeoverGate 原样下传；接受后无需重建监听。
  }
  const disposers = [];
  const listen = (event, handler, options) => {
    const disposer = ctx.on(event, handler, options);
    if (typeof disposer === 'function') disposers.push(disposer);
  };
  listen('approval/request', runtime.onApprovalRequest, { prepend: true });
  listen('tools/pre-execute', runtime.onPreExecute, { prepend: true });
  listen('tools/result', runtime.onToolResult);
  listen('agent/created', runtime.onAgentCreated);
  listen('agent/disposed', runtime.onAgentDisposed);

  ctx.effect(function* () {
    yield async () => {
      core.state = 'stopping';
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose();
        } catch {
          // 单个监听撤销失败不阻断其余清理。
        }
      }
      const report = await lifecycle.stop('plugin disposed');
      await runtime.stop();
      await auditFile.flush();
      core.state = 'stopped';
      core.stopReport = report;
      if (report.residual > 0 || report.hookErrors.length > 0) {
        log.warn(`停用：在飞残留 ${report.residual}，钩子错误 ${report.hookErrors.length}`);
      }
    };
  }, 'approve-for-me lifecycle');
}

export default { name, inject, Config, apply };
