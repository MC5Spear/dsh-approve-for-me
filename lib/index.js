/**
 * dsh-approve-for-me — 宿主半（插件入口）。
 *
 * 本入口只做接线，判断逻辑都在 `lib/` 的纯模块里：
 * 1. 读取并校验配置（volatile 字段每次现算；无效时服务上一份有效配置，没有则不接管）；设置保存只改 volatile
 *    字段时宿主不重启插件、只发 `loader/volatile-update`，这里对磁盘保留键重查清扫、对并发容量键重算并唤醒队列，
 *    其余键在下次使用时现读；
 * 2. 宿主守卫（design §11.1）：同版同树才接管，否则记录实际版本与来源；
 * 3. 迁移检测（design §9.5.1）：汇总旧版本证据与接受状态；待确认时 gate 原样下传，
 *    设置页仍可通过 bridge 的 `acceptDataSending` 接受后即时解除待确认；
 * 4. 生命周期（design §2.10）：监听器先注册、异步停用序列后注册，cordis 逆序清理时
 *    先停止接收、中止在飞，再撤销监听器；停用可重复，收尾对记录写入与审计落盘的等待都有界（ISS-621）；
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
  checkConfigWrite,
  configWriteErrorOf,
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
import { createIntakeLedger } from './core/intake.js';
import { pathLinkOf } from './core/fs-tools.js';
import { classifyPath } from './core/path-boundary.js';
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

/** 审批、模型与会话服务都必须在场；其余服务（sessionQuery、sessionController、sessionProjections、workingDirectory、permissionPresets、fs、agents）经 `ctx.get` 可选读取。 */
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
  /** 最近一次编译通过、可用于坏清单时继续拦截的规则快照（ISS-618）。只在进程内保留；重启后无快照即 blocked。 */
  let lastVerified = null;
  const state = { servedFrom: 'none', lastError: '' };
  const verifiedViewOf = () => (lastVerified === null ? null : { count: lastVerified.patterns.length, updatedAt: lastVerified.updatedAt });
  return {
    get servedFrom() {
      return state.servedFrom;
    },
    get lastError() {
      return state.lastError;
    },
    retiredFields: () => retiredFieldsOf(config),
    configHealth: () => (lastGood?.configHealth === undefined ? null : lastGood.configHealth),
    read() {
      try {
        const cfg = normalize(config);
        if (cfg.denyPatternsInvalid === undefined) {
          lastVerified = { patterns: [...cfg.denyPatterns], updatedAt: Date.now() };
          cfg.configHealth = { status: 'ok', takeover: 'active', lastVerified: verifiedViewOf() };
        } else {
          // 坏清单不得静默变成空清单（ISS-618）：有上一份有效清单时进入 rule-only，继续用快照拦截；
          // 没有快照时进入 blocked，只执行 H1—H3，其余申请交宿主。两种模式都不调用模型、不转人工。
          cfg.denyPatternsInvalid = { ...cfg.denyPatternsInvalid, lastVerified: lastVerified !== null };
          cfg.configHealth = {
            status: 'invalid',
            code: 'config-deny-patterns-invalid',
            field: 'denyPatterns',
            invalidCount: Array.isArray(cfg.denyPatternsInvalid.errors) ? cfg.denyPatternsInvalid.errors.length : 0,
            takeover: lastVerified === null ? 'blocked' : 'rule-only',
            lastVerified: verifiedViewOf(),
          };
          if (lastVerified !== null) cfg.denyPatterns = [...lastVerified.patterns];
        }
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
    // 当前 AGENTS.md 补读与调查工具走同一路径边界和目录项链接检查（design §4.3、§4.4）：不能借链接
    // 把网络正文带进授权材料；命中链接、短名无法核实或父目录不可列时不补读，交 W2 记入来源状态。
    if (process.platform === 'win32') {
      const classified = classifyPath(cwd);
      if (classified.kind !== 'drive' && classified.kind !== 'local-volume') return undefined;
    }
    // 目录项来源与调查工具一致：宿主 fs 自带目录项接口时优先，否则读 Node 文件系统。
    const dirEntries = typeof fs.dirents === 'function' ? (dir) => fs.dirents(dir) : undefined;
    const link = await pathLinkOf('AGENTS.md', { cwd, signal, platform: process.platform, dirEntries });
    if (link?.error !== undefined || link?.link !== undefined) return undefined;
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
 * 宿主 `loader/volatile-update` 载荷里需要重查磁盘清扫的键路径：只有两个磁盘保留参数影响清扫，其余 volatile 字段
 * （并发容量、模型、采集档、读取上限等）按既有做法在下次请求进入或读取时现读。
 */
const RETENTION_KEYS = Object.freeze(['ui.trace.diskKeepSessions', 'ui.trace.diskMaxBytes']);

/**
 * 宿主 `loader/volatile-update` 载荷里需要重算容量并唤醒队列的键路径：全局、单会话、模型路由三维决定谁现在能启动。
 * 只看前两段，模型表的整行替换与行内改动（如 `['concurrency','models',0,'max']`）都算命中；其余 volatile 字段
 * 按既有做法在下次请求进入或读取时现读。
 */
const CONCURRENCY_KEYS = Object.freeze(['max', 'perSession', 'models']);

/**
 * `loader/volatile-update` 的变更路径（每项是配置键的路径数组，如 `['ui','trace','diskKeepSessions']`）是否含磁盘保留键。
 * @param {unknown} paths
 * @returns {boolean}
 */
function touchesRetention(paths) {
  if (!Array.isArray(paths)) return false;
  return paths.some((path) => Array.isArray(path) && RETENTION_KEYS.includes(path.join('.')));
}

/**
 * 变更路径是否含并发容量三维之一：路径形如 `['concurrency', 'max']`（第 3 段起是模型表行内字段）。
 * @param {unknown} paths
 * @returns {boolean}
 */
function touchesConcurrency(paths) {
  if (!Array.isArray(paths)) return false;
  return paths.some((path) => Array.isArray(path) && path[0] === 'concurrency' && CONCURRENCY_KEYS.includes(path[1]));
}

/** 配置读取门错误里唯一允许带到启动终端的字段路径形状：并发模型行的固定校验文案（下标与字段名由校验器生成）。 */
const CONCURRENCY_ROW_ERROR = /(?:^|：|；)concurrency\.models\[(\d{1,6})\]\.(provider|model|max) 必须是/u;
/** 并发模型行之外的其他配置错误在启动终端只给这句固定提示。 */
const CONFIG_INVALID_GENERIC_HINT = '存在无效字段；完整原因见宿主日志中的 approve-for-me 配置告警';

/**
 * 启动终端用的配置无效提示。读取门的 reason 可能夹带用户文本（清单条目、字典键、模式片段，可含换行），
 * 不原样写到终端：只按校验器的固定错误形状取出并发模型行的下标与字段名并重组，让旧版合写行仍可定位；
 * 其他错误只给固定提示，完整原因仍经宿主 logger 进入诊断。输出不含用户原文，也不含换行。
 * @param {unknown} reason - 配置读取门记录的错误文本。
 * @returns {string} 单行说明。
 */
function configInvalidStderrReason(reason) {
  if (typeof reason !== 'string') return CONFIG_INVALID_GENERIC_HINT;
  const match = CONCURRENCY_ROW_ERROR.exec(reason);
  if (match === null) return CONFIG_INVALID_GENERIC_HINT;
  const detail = match[2] === 'provider' ? '缺失或无效（旧版合写行须写作 "供应商/模型"）' : '无效';
  return `concurrency.models[${Number(match[1])}].${match[2]} ${detail}；完整原因见宿主日志`;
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
    // 宿主 logger 可能只在 Web 诊断里可见；启动终端也留一行。reason 可能夹带用户文本，终端只收到
    // 固定说明与并发模型行的字段路径，不复制原文（完整原因仍经上面的 log.warn 进入宿主诊断）。
    try {
      process.stderr.write(`approve-for-me: 配置无效，不接管审批：${configInvalidStderrReason(initial.reason)}\n`);
    } catch {
      // 关闭的 stderr 不改变装载结论。
    }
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
  // 接件账本（design §2.1）：在 approval/asked 提交时同步固定本次审查的会话资料上界。
  const intake = createIntakeLedger({ sessions: () => service('sessions'), now: () => Date.now() });
  const gateServices = {
    intake: () => intake,
    sessionQuery: () => service('sessionQuery'),
    sessionController: () => service('sessionController'),
    sessionProjections: () => service('sessionProjections'),
    workingDirectory: () => service('workingDirectory'),
    permissionPresets: () => service('permissionPresets'),
    approval: () => service('approval'),
    sessions: () => service('sessions'),
    terminals: () => service('terminals'),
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
    // 启用时核实宿主是否提供文件读取服务（design §4.7、ISS-612）：与调查工具返回 `FS_UNAVAILABLE` 的条件同源——
    // 宿主没有可用的 `ctx.fs`（缺失或 null）。安装完成但文件服务缺失时，安装详情据此说明只影响本地文件调查；
    // 缺组件、可补装的判断不在这一状态下表达，也不提供恢复动作。
    fileService: () => {
      const host = hostFs();
      return host === undefined || host === null ? 'unavailable' : 'available';
    },
  });

  // bridge 先建立以拿到安装状态服务；TypertRemoteService 构造时注册 `approveForMe`。
  // 迁移待确认也注册服务——设置页需要读取并接受迁移，否则无法解除待确认。
  // `toolSupport` 先建：状态服务要与审批用**同一份**工具支持表解析实际接收方（ISS-624）。
  const toolSupport = createToolSupportTable();
  const bridge = new ApproveForMeService(ctx, {
    core,
    config: gate,
    sessionStore,
    resolver: overrides.resolver,
    installState,
    fs,
    toolSupport,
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

  const extractCache = createExtractCache();
  const reviewServices = {
    get sessionQuery() {
      return service('sessionQuery');
    },
    get sessionController() {
      return service('sessionController');
    },
    get agents() {
      // 存活祖先的 inbox 与存活判定（design §3.3、§3.8）；缺失时按不存活处理，改走观察投影。
      return service('agents');
    },
    get sessionProjections() {
      // 存活代理的 userQuestions 投影（stateOf 需要已持有的 Session 对象）；缺失时只用观察投影。
      return service('sessionProjections');
    },
    get fs() {
      return hostFs();
    },
    get terminals() {
      // 第二阶段进程归属事实（design §4.1）：只接受宿主按 owner 围栏返回的终端 PID。
      return service('terminals');
    },
    readCurrentInstructions: (cwd, signal) => readCurrentInstructions(hostFs(), cwd, signal),
    /** 未知残留计数（design §7.4）：运行时在创建后填充；达到上限时 process_list 在启动子进程前被拒。 */
    get residuals() {
      return runtime?.residuals;
    },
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

  // 请求进入时的路由快照（design §6.6、§9.2）：运行时按它排队限流并绑定到请求，审查端口只校验这一条，
  // 不再重读选择。`effortRequested`/`match` 让审查端重验时得到与进入时相同的强度选择与匹配说明。
  // 运行时在审查预算到点或原请求取消时中止 `ctx.signal`（ISS-616）：目录读取随之中止，迟到的解析结果不再使用。
  const resolveRoute = async (binding, cfg, { signal } = {}) => {
    try {
      const parent = parentModelOf(binding?.requester);
      const result = await resolveReviewerRoute({
        llm: ctx?.llm,
        signal,
        reviewer: cfg?.reviewer ?? {},
        parent,
        sessionChoice: bridge.choiceFor(binding?.sessionId).choice,
        toolSupport,
      });
      if (result.ok !== true) {
        return {
          fallbackReason: typeof result.fallbackReason === 'string' && result.fallbackReason.length > 0 ? result.fallbackReason : result.code,
          ...(typeof result.requestedProvider === 'string' ? { requestedProvider: result.requestedProvider } : {}),
          ...(typeof result.requestedModel === 'string' ? { requestedModel: result.requestedModel } : {}),
        };
      }
      return {
        provider: result.route.provider,
        model: result.route.model,
        layer: result.route.layer,
        match: result.route.match,
        followParent: result.route.followParent,
        // 在途请求保持进入时的窗口规划与推理强度（design §6.1）：排队的请求不因目录或设置变化获得新窗口。
        ...(typeof result.route.effort === 'string' ? { effort: result.route.effort } : {}),
        ...(typeof result.route.effortRequested === 'string' ? { effortRequested: result.route.effortRequested } : {}),
        ...(Number.isFinite(result.route.contextWindow) ? { contextWindow: result.route.contextWindow } : {}),
        ...(Number.isFinite(result.route.defaultMaxTokens) ? { defaultMaxTokens: result.route.defaultMaxTokens } : {}),
        ...(result.route.plan !== null && typeof result.route.plan === 'object' ? { plan: result.route.plan } : {}),
        ...(typeof result.route.toolSupport === 'string' ? { toolSupport: result.route.toolSupport } : {}),
        // ISS-591：选择层给出的目标（回退前）与回退原因随进入时快照绑定，记录 requested 与 actual 同源。
        ...(typeof result.route.requestedProvider === 'string' ? { requestedProvider: result.route.requestedProvider } : {}),
        ...(typeof result.route.requestedModel === 'string' ? { requestedModel: result.route.requestedModel } : {}),
        ...(typeof result.route.fallbackReason === 'string' ? { fallbackReason: result.route.fallbackReason } : {}),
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
  // 逐项确认（confirmations）必须原样透传：网关按 acceptDataSending(args:{confirmations?}) 下发，
  // 丢掉参数会让设置页的逐项确认永远停在 confirmation-required。
  const acceptDataSending = bridge.acceptDataSending.bind(bridge);
  bridge.acceptDataSending = (confirmations) => {
    const result = acceptDataSending(confirmations);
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
  listen('session/event', intake.onSessionEvent);
  listen('approval/request', runtime.onApprovalRequest, { prepend: true });
  listen('tools/pre-execute', runtime.onPreExecute, { prepend: true });
  listen('tools/result', runtime.onToolResult);
  listen('agent/created', runtime.onAgentCreated);
  // 运行时包装 gate 的清理并在其后转发记录存储的会话释放与清扫重查（design §8.5）；入口只注册这一监听。
  listen('agent/disposed', runtime.onAgentDisposed);
  // 设置页保存只改 volatile 字段时宿主不重启插件，只发 `loader/volatile-update`（变更字段的键路径）：
  // - 磁盘保留键变了就按当前设置刷新保留参数并安排一次受保护的延迟清扫（design §8.5「设置保存后重新检查」）；
  //   启动时 0/0 不安排清扫，没有这一步要等下一次写入、会话结束或停止才按新值收敛（ISS-601）；
  // - 并发容量三维变了就按当前设置重算容量并唤醒队列里已能启动的请求（design §7.4「放宽容量后主动唤醒队列」；
  //   没有新请求进入、不释放原有执行位也要让旧排队项及时开始，收紧则只影响此后能否启动——ISS-614）。
  // 两类键互不替代，同一次保存可以既有保留键又有并发键；其余键按既有做法在下次请求进入或读取时现读。
  listen('loader/volatile-update', (paths) => {
    if (touchesRetention(paths)) runtime.onRetentionChanged();
    if (touchesConcurrency(paths)) runtime.onConcurrencyChanged();
  });

  // 设置保存与部署写入口的校验（design §9.3、§9.4；ISS-618）：宿主三处写入口——设置页 `configEditor.edit`
  // 落盘前、loader 的 volatile 提交、`fiber.update()`——都先经本插件 fiber 的 `internal/config` waterfall 解析一次，
  // 这里校验解析后的生效值，抛错即拒绝写入（宿主保留上一份有效配置、设置页不落盘）。装载态只有 0（首次）与 1
  // （`_unload`→`_reload`），按 §15.1 第 6 项保持宽松、由 `normalizeConfig` 标「未应用」；其余状态都是写入口。
  // 用户层残留的退役字段会随整份配置进来（§9.3 只读兼容），所以 `allowRetired` 只校验生效值。
  // `prepend` 让本校验位于 loader 全局钩子之外，校验的是插值后的值；经 reflect 绑定的监听器 `this` 仍是 fiber。
  listen(
    'internal/config',
    function (config, next) {
      const resolved = next();
      if (this?.runtime?.Config !== PluginConfig || this.state === 0 || this.state === 1) return resolved;
      const verdict = checkConfigWrite(resolved, { allowRetired: true });
      if (verdict.ok !== true) throw configWriteErrorOf(verdict);
      return resolved;
    },
    { prepend: true },
  );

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
      // 运行时收尾与审计文件落盘都有界（ISS-621）：记录写入或磁盘停顿时停用仍能返回；未持久化记录、仍在途的
      // 登记工作与未写出的审计行随停用报告交出，不把可能丢失的内容写成已保存。残留模型流的执行位与状态在
      // 运行时收尾时交出，不把未确认退出写成已清理。
      const runtimeReport = await runtime.stop();
      const auditFileReport = await auditFile.flush();
      core.state = 'stopped';
      core.stopReport = { ...report, ...runtimeReport, auditFile: auditFileReport };
      const allResiduals = Array.isArray(runtimeReport?.residuals) ? runtimeReport.residuals : [];
      // ISS-637：调查残留不能计成模型流；两数分别来自同一报告的 kind，避免日志夸大模型流数量。
      const residualStreams = allResiduals.filter((item) => item?.kind !== 'investigation').length;
      const investigationResiduals = allResiduals.filter((item) => item?.kind === 'investigation');
      const investigationSummary = investigationResiduals
        .map((item) => `${item.approvalId ?? '-'}${Array.isArray(item.pids) && item.pids.length > 0 ? `(pid ${item.pids.join(',')})` : ''}[${item.status ?? 'unconfirmed'}${item.tracking === 'expired' ? '，已停止追踪，仍未确认退出' : ''}]`)
        .join('、');
      const unpersisted = runtimeReport?.unpersisted ?? 0;
      const pendingExtras = runtimeReport?.pendingExtras ?? 0;
      const auditQueued = (runtimeReport?.auditQueued ?? 0) + (auditFileReport?.queued ?? 0);
      // ISS-631：正在写出的那一行不在队列计数里；只有一条写入在途时也必须提示它可能丢失。
      const auditWriting = (runtimeReport?.auditWriting ?? 0) + (auditFileReport?.writing ?? 0);
      if (report.residual > 0 || report.hookErrors.length > 0 || residualStreams > 0 || investigationResiduals.length > 0
        || unpersisted > 0 || pendingExtras > 0 || auditQueued > 0 || auditWriting > 0) {
        log.warn(`停用：在飞残留 ${report.residual}，钩子错误 ${report.hookErrors.length}，未确认退出的模型流 ${residualStreams}，未确认退出的调查子进程 ${investigationResiduals.length}${investigationSummary.length > 0 ? `（${investigationSummary}）` : ''}，未持久化记录 ${unpersisted}，仍在途工作 ${pendingExtras}，未写出审计行 ${auditQueued}，正在写出审计行 ${auditWriting}`);
      }
    };
  }, 'approve-for-me lifecycle');
}

export default { name, inject, Config, apply };
