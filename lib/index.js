/**
 * dsh-approve-for-me — 宿主半（插件入口）。
 *
 * 本入口只做接线，判断逻辑都在 `lib/` 的纯模块里：
 * 1. 读取并校验配置（volatile 字段每次现算；无效时服务上一份有效配置，没有则不接管）；设置保存只改 volatile
 *    字段时宿主不重启插件、只发 `loader/volatile-update`，这里对磁盘保留键重查清扫、对并发容量键重算并唤醒队列，
 *    其余键在下次使用时现读；
 * 2. 宿主守卫（design §11.1）：同版同树才接管，否则记录实际版本与来源；
 * 3. 生命周期（design §2.10）：监听器先注册、异步停用序列后注册，cordis 逆序清理时
 *    先停止接收、中止在飞，再撤销监听器；停用可重复，收尾对记录写入与审计落盘的等待都有界；
 * 4. 发布运行状态供记录/RPC（W7）读取：`coreOf(ctx)`。
 *
 * 0.3.0 线没有版本间迁移状态机（design §12.2）：不再扫描旧证据、不再有待确认门，旧状态文件里的迁移条目
 * 原样保留不读。
 *
 * 新核心路径：`createRuntime`（W6 调度、人工、结算、通知、审计、记录）→ `createGate`
 * （W1 规则/绑定/接管）→ `createReviewer`（W4 提示与输出契约 + W5 路由/调用/工具轮）。
 * W2 装配与 W3 只读工具由 W5 审查器内部调用；本文件只提供宿主服务与生命周期接线。
 *
 * @module dsh-approve-for-me
 */
import { readFileSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  Config as PluginConfig,
  normalizeConfig,
  sourceOfPath,
  ConfigValidationError,
  checkExplicitNulls,
  readTakeoverFacts,
  parentModelRuleKey,
  parseConcurrencyModelRef,
  normalizeRuleProvider,
  retiredFieldsOf,
  checkConfigWrite,
  configWriteErrorOf,
} from './config.js';
import { DATA_DIR_NAME, SCHEMA_VERSION } from './core/constants.js';
import { checkHostTree, defaultRealpath, readManifestFromUrl } from './core/host-guard.js';
import { createLifecycle } from './core/lifecycle.js';
import { createExtractCache } from './core/extract-cache.js';
import { createIntakeLedger } from './core/intake.js';
import { createDriveTypesHealth } from './core/drive-types.js';
import { readCurrentInstructions } from './core/current-instructions.js';
import { defaultFs, installStatePathOf, reviewsDirOf, questionSourcePathsOf } from './core/paths.js';
import { createQuestionSourceIndex } from './core/question-source-index.js';
import { createQuestionQualification } from './core/question-qualification.js';
import { createReviewer } from './core/reviewer.js';
import { createMaterialObserver } from './core/material-observer.js';
import { createCrossApprovalExperiment } from './core/cross-approval.js';
import { createToolSupportTable, parentModelOf, resolveReviewerRoute } from './core/review-model.js';
import { adaptPresentation, presentationTextOf, HOST_DELEGATION_NAME, PLUGIN_DELEGATION_NAME, GUIDANCE_NAME, STATUS_NAME, STATUS_ORDER } from './core/delegation-prompt.js';
import { classifySession } from './core/session-kind.js';
import { createGate } from './gate.js';
import { createOfflineHeaderReader, OFFLINE_HEADER_WAIT_MS } from './core/session-headers.js';
import { ApproveForMeService, ReadOnlyApproveForMeService, deliverySnapshotOf, installStatusOf, selectionFaultReason } from './bridge.js';
import { createAuditFile } from './runtime/audit-file.js';
import { formatAuditLine } from './runtime/audit.js';
import { createInstallState, readStateFile } from './runtime/install-state.js';
import { createPresetRepair } from './runtime/preset-repair.js';
import { appendOrdinaryAudit, createRuntime, sharedAuditFailures } from './runtime/runtime.js';
import { createSessionStore } from './session-store.js';
import { injectionMessage } from './source.js';
import { redactText as redactAuditText } from './runtime/redact.js';

/** cordis 插件名；bundle patch 以 `dsh-approve-for-me` 引用本行。 */
export const name = 'dsh-approve-for-me';

/** 审批、模型与会话服务都必须在场；其余服务（sessionQuery、sessionController、sessionProjections、workingDirectory、permissionPresets、fs、agents）经 `ctx.get` 可选读取。 */
export const inject = ['approval', 'llm', 'sessions'];

/** 宿主行 Config：字段、默认与校验见 `lib/config.js`。 */
export const Config = PluginConfig;

/** 兼容导出：W0/W8 客户端与旧装配共用同一解析口径；设置来源判定供装配方与测试共用。 */
export { normalizeRuleProvider, parentModelRuleKey, parseConcurrencyModelRef, sourceOfPath };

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
    read(checkInput) {
      try {
        checkInput?.();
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
        return { ok: false, reason: state.lastError, ...(error instanceof ConfigValidationError ? { diagnostic: error.diagnostic } : {}) };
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

/** 配置来源判定能点名的字段路径（design §9.2）：设置页逐字段来源行与上限来源共用这一清单。 */
export const CONFIG_SOURCE_PATHS = Object.freeze([
  'mode', 'allowEscalationTo', 'unknownSubject',
  'trigger.unknown', 'trigger.subagents', 'trigger.auditEverySkip', 'trigger.presets',
  'reviewer.model', 'reviewer.allowShareReads', 'reviewer.reusePastAnalyses', 'reviewer.timeoutMs',
  'fallback',
  'ui.humanCardDuringReview', 'ui.inject',
  'ui.trace.ownView', 'ui.trace.capture', 'ui.trace.turnSummary', 'ui.trace.legacyRow',
  'ui.trace.diskKeepSessions', 'ui.trace.diskMaxBytes',
  'human.timeoutMs', 'human.timeoutFrom',
  'concurrency.max', 'concurrency.perSession', 'concurrency.queueMax', 'concurrency.queueTimeoutMs', 'concurrency.queueCountsTowardReview',
  'language.ui', 'language.agent',
]);

/**
 * 读一次配置层原样（design §9.2）：优先用 `configEditor.configuration()` 的条目（`{entry, inherited, override}`），
 * 按行身份找到本插件那一行；`inherited` 是去写入层未补默认值的下层原样，`override` 是写入层原样。
 * 身份主键是 `ctx.fiber.entry`（cordis 加载器在 `internal/plugin` 把本行 Entry 挂到 fiber 上，服务 fiber 也继承），
 * 次选 `entry.fiber === ctx.fiber`，再退到同组同 id。宿主的配置层快照只列 include 树下的行，本插件作为
 * bundle 行可能不在其中：此时用本行 Entry 的 `options.config`（patch 层原始配置，不含按 schema 补的默认值）
 * 当 override，`inherited` 留空——未在写入层出现的字段按 `plugin-default` 显示，宿主配置层（DSH 配置）
 * 在这种宿主形态下不可区分，见开发事实的已知限制。只读、不改配置。
 * @param {object} ctx - cordis 上下文。
 * @returns {{ok: true, inherited: object|undefined, override: object|undefined} | {ok: false}}
 */
export function readConfigLayers(ctx) {
  try {
    const editor = optionalServiceOf(ctx, 'configEditor');
    if (editor === null || editor === undefined || typeof editor.configuration !== 'function') return { ok: false };
    const listed = editor.configuration();
    if (!Array.isArray(listed)) return { ok: false };
    const ownEntry = ownRowEntryOf(ctx);
    if (ownEntry === null) return { ok: false };
    const row = listed.find((item) => item !== null && typeof item === 'object' && ownsRow(item.entry, ownEntry));
    if (row !== undefined) return { ok: true, inherited: row.inherited, override: row.override };
    // 宿主配置层快照不列本行（本插件作为 bundle 行时不在 include 树里）：退回本行加载器条目自带的
    // 写入层（`entry.options.config`，即 profile patch 里该行的 config）；继承层不可得，按 undefined 交给
    // 调用方判未知，不用它冒充可区分的宿主配置层。
    const written = ownEntry.options?.config;
    if (written !== null && typeof written === 'object' && Object.keys(written).length > 0) {
      return { ok: true, inherited: undefined, override: written };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * 找本插件行在加载器里的条目（design §9.2）：RPC 服务的上下文属于别的 fiber（例如 Typert 网关行），
 * 它的 `fiber.entry` 不是本插件行；用可缺省注入的 `loader` 服务按行名找回本行 Entry，读不到返回 null
 * （调用方按「读不到」处理，不猜其他行）。
 * @param {object} ctx - cordis 上下文。
 * @returns {object|null} 本行 Entry，读不到时为 `null`。
 */
function ownRowEntryOf(ctx) {
  try {
    const loader = optionalServiceOf(ctx, 'loader');
    if (loader !== null && loader !== undefined && typeof loader.entries === 'function') {
      const entries = loader.entries();
      // `loader.entries()` 在 cordis loader 里是生成器（EntryTree.entries），不是数组：按可迭代统一处理。
      if (entries !== null && entries !== undefined && typeof entries[Symbol.iterator] === 'function') {
        for (const entry of entries) {
          if (entry !== null && typeof entry === 'object' && entry.options?.name === name) return entry;
        }
      }
    }
  } catch {
    // loader 不可用时退回到 ctx 自己的 Entry。
  }
  const own = ctx?.fiber?.entry;
  return own !== null && own !== undefined && typeof own === 'object' ? own : null;
}

/**
 * 判断 `configuration()` 的一个条目是否属于本插件行：对象身份或同组同 id 任一能对上即可。
 * @param {object} entry - `configEditor.configuration()` 条目里的 `entry`。
 * @param {object} ownEntry - 本插件行的加载器条目。
 * @returns {boolean} 是否本行。
 */
function ownsRow(entry, ownEntry) {
  if (entry === null || typeof entry !== 'object' || ownEntry === null || ownEntry === undefined) return false;
  if (entry === ownEntry) return true;
  return entry.options?.id !== undefined && ownEntry.options?.id !== undefined
    && entry.options.id === ownEntry.options.id && entry.parent === ownEntry.parent;
}

/**
 * 包装会话选择文件载体：读取四态（design §6.2）中的故障态只记录一次降级原因，不阻断审批；
 * 具体备份/重建仍由 session-store 的写路径完成。
 * @param {object} store - `createSessionStore` 返回值。
 * @param {{warn: Function}} log
 * @returns {object}
 */
function sessionStoreWithLogging(store, log) {
  const reported = new Set();
  const note = (kind, text) => {
    if (reported.has(kind)) return;
    reported.add(kind);
    log.warn(text);
  };
  const noteState = (state) => {
    if (state === 'corrupt') note('corrupt', '会话级模型选择文件损坏，按空选择降级；下次写入会先备份原文件再重建');
    else if (state === 'damaged') note('damaged', '会话级模型选择文件部分条目损坏，合法条目继续生效；下次写入会先备份原文件');
    else if (state === 'unreadable') note('unreadable', '无法读取会话级模型选择文件，按未选择降级；原文件保持不变');
  };
  const noteCorrupt = () => {
    try {
      if (store.corrupt?.() === true) noteState('corrupt');
    } catch {
      // 损坏探针失败不阻断读取。
    }
  };
  return {
    read(sessionId) {
      const state = store.read(sessionId);
      noteState(state?.state);
      return state;
    },
    write(sessionId, model, effort) {
      noteCorrupt();
      const written = store.write(sessionId, model, effort);
      noteCorrupt();
      return written;
    },
    clear(sessionId) {
      noteCorrupt();
      const cleared = store.clear(sessionId);
      noteCorrupt();
      return cleared;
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
    lastBackupKind() {
      return store.lastBackupKind?.();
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
 * 需要即时刷新子会话状态句的 volatile 键路径（design §2.8 第 11 步）：接管模式、委派子代理接管开关、
 * 接管预设名单。设置保存后宿主只发 `loader/volatile-update`，不重载插件。
 */
const STATUS_SENTENCE_KEYS = Object.freeze(['mode', 'trigger.subagents', 'trigger.presets']);

/**
 * 变更路径是否含接管设置键之一。
 * @param {unknown} paths
 * @returns {boolean}
 */
function touchesStatusSentences(paths) {
  if (!Array.isArray(paths)) return false;
  return paths.some((path) => Array.isArray(path) && STATUS_SENTENCE_KEYS.includes(path.join('.')));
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

/**
 * 插件入口。
 * @param {object} ctx - cordis 上下文。
 * @param {object} [config] - 宿主材料化的配置。
 * @param {object} [overrides] - 测试注入（宿主不传）：`host`（守卫结果）、`home`（数据根）、`fs`（状态文件系统子集）、
 *   `recordFs`（记录文件系统）、`sessionStore`、`resolver`、`installState`、`deliver`、`redact`。
 * @returns {void}
 */
export function apply(ctx, config = {}, overrides = {}) {
  const log = safeLogger(ctx);
  const gate = createConfigGate(config);
  const initial = gate.read(() => checkExplicitNulls(ctx?.fiber?.rawConfig ?? config));
  const pkg = ownPackage();
  // 运行宿主由 Cordis 在挂载插件树前提供的 profileContext 标明其安装清单路径（boot 的 prepare 阶段先于根配置挂载）。
  const profileContext = optionalServiceOf(ctx, 'profileContext');
  const installAnchor = overrides.installAnchor ?? (typeof profileContext?.installAnchor === 'string' ? profileContext.installAnchor : undefined);
  const host = overrides.host ?? checkHostTree({ pkg, resolve: (s) => import.meta.resolve(s), readManifest: readManifestFromUrl, realpath: defaultRealpath, installAnchor });
  const version = typeof pkg.version === 'string' ? pkg.version : '';
  // `profileContext.startedBundles` 是本次进程启动时实际参与的 bundle，不含运行期改选。
  // 本包不在其中说明插件是在宿主启动后才启用的：管理器可以显示已启用，但本次进程的
  // 客户端挂点和运行时注册未经启动时装配；如实带出重启要求，不写成服务已恢复。
  const startedBundles = profileContext?.startedBundles;
  const startedAtBoot = !Array.isArray(startedBundles) ? undefined : startedBundles.includes(pkg.name);

  const home = overrides.home ?? dshHome();
  const fs = overrides.fs ?? defaultFs;
  const statePath = installStatePathOf(home);

  /** @type {object} 运行状态快照（W7 读取）。 */
  const core = {
    pluginVersion: version,
    schemaVersion: SCHEMA_VERSION,
    state: 'constructing',
    reason: '',
    host,
    config: gate,
    startedAtBoot,
    /** H4 身份状态文件路径（bridge 自建安装状态服务时用）。 */
    statePath,
    lifecycle: null,
    gate: null,
    runtime: null,
    service: null,
    auditLog: [],
    stopReport: undefined,
    // 盘符类型查询的健康记录（design §10.2）：审查入口在每次审查结束时上报本次盘符查询的结局，getState 下发给设置页。
    driveTypesHealth: createDriveTypesHealth(),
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
    core.reasonCode = 'config-invalid';
    const diagnostic = initial.diagnostic;
    const reason = diagnostic ? `${diagnostic.path} ${diagnostic.category}` : '配置校验失败';
    core.detail = diagnostic?.path;
    core.reason = `config-invalid: ${reason}`;
    // 配置无效时仍建立只读 RPC 服务（design §6.6）：getState 可达，写/目录/运行时段点不注册；
    // 不建立监听、审批应答者、会话选择载体或任何效果，也不接管审批。
    core.service = new ReadOnlyApproveForMeService(ctx, {
      detail: diagnostic?.path,
      facts: () => readTakeoverFacts(config, ctx?.fiber?.rawConfig),
      hostReady: host.ok === true,
      identityOf: (id) => readStateFile(fs, statePath).state?.h4Identities?.[id],
      fileService: () => {
        const host = optionalServiceOf(ctx, 'fs') ?? ctx?.fs;
        return host === undefined || host === null ? 'unavailable' : 'available';
      },
    });
    const warning = `approve-for-me: 配置无效，不接管审批：${reason}`;
    try { ctx?.logger?.warn?.(warning); } catch { /* 日志不可用时仍尝试终端。 */ }
    try {
      process.stderr.write(`${warning}\n`);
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

  // 审计出口：内存 512 行环形日志 + 私有文件 + stderr。文件由异步有界队列写入，失败只计数/告警，
  // 不进入审批调用链；stderr 保持 `[approve-for-me]` 单行格式供装置解析。
  const auditLogPath = overrides.auditPath ?? join(home, DATA_DIR_NAME, 'audit.log');
  const auditFile = overrides.auditFile ?? createAuditFile({
    file: auditLogPath,
    fs: overrides.auditFs,
    appendOrdinary: appendOrdinaryAudit,
    failureState: sharedAuditFailures(),
    onIssue: (issue) => log.warn(`审计文件写出降级：${issue.event}${issue.file === undefined ? '' : `（${issue.file}）`}${issue.error === undefined ? '' : `：${issue.error}`}`),
  });
  core.auditFile = auditFile;
  core.auditLogPath = auditLogPath;
  core.auditWriteFailures = 0;
  const stderrWrite = typeof overrides.stderrWrite === 'function'
    ? overrides.stderrWrite
    : (line) => process.stderr.write(`${line}\n`);
  const mirrorAuditLine = (line) => {
    if (typeof line !== 'string' || line.length === 0) return;
    pushAudit(line);
    try {
      stderrWrite(line);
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
  const emitAuditLine = (line) => {
    mirrorAuditLine(line);
    try {
      auditFile.write(line);
    } catch {
      core.auditWriteFailures += 1;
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
  const intake = createIntakeLedger({
    sessions: () => service('sessions'), startup: () => service('headlessStartup'),
    persistence: () => service('sessionPersistence'), query: () => service('sessionQuery'),
    rootOf(session) {
      const agent = service('agents')?.get(session.id);
      if (agent?.session === session) return service('subagents')?.rootOf(agent)?.session?.id;
    },
  });
  let questionQualification;
  const gateServices = {
    intake: () => intake,
    questionQualification: () => questionQualification,
    sessionQuery: () => service('sessionQuery'),
    sessionPersistence: () => service('sessionPersistence'),
    sessionController: () => service('sessionController'),
    sessionProjections: () => service('sessionProjections'),
    workingDirectory: () => service('workingDirectory'),
    permissionPresets: () => service('permissionPresets'),
    approval: () => service('approval'),
    sessions: () => service('sessions'),
    // 子代理树（design §2.3、§2.8）：`rootOf(exec.agent)` 只在 tools/pre-execute 用；`agents.get/list` 供 subagent/start 与装载枚举取存活子会话。
    subagents: () => service('subagents'),
    agents: () => service('agents'),
    terminals: () => service('terminals'),
    shell: () => service('shell'),
    fs: hostFs,
    llm: () => ctx?.llm,
  };
  /** gate、主桥与只读 RPC 共用同一离线头阅读器（按宿主服务对象共享版本/位置缓存与在途读取）。 */
  const pluginOfflineHeaders = createOfflineHeaderReader({
    services: {
      sessionPersistence: gateServices.sessionPersistence,
      sessionQuery: gateServices.sessionQuery,
    },
    signal: lifecycle.signal,
    log,
  });

  // gate/bridge 的跳过与维护审计不经过 runtime 结算出口；统一归一成同一条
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
    offlineHeaders: pluginOfflineHeaders,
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
  // 新线安装状态只表达安装本身与文件服务可用性（design §9.5、§11.5）；没有迁移接受状态。
  const installState = overrides.installState ?? createInstallState({
    fs,
    statePath,
    pluginVersion: version,
    probe: () => ({ install: installStatusOf(core) }),
    // 启用时核实宿主是否提供文件读取服务（design §4.7）：与调查工具返回 `FS_UNAVAILABLE` 的条件同源——
    // 宿主没有可用的 `ctx.fs`（缺失或 null）。安装完成但文件服务缺失时，安装详情据此说明只影响本地文件调查；
    // 缺组件、可补装的判断不在这一状态下表达，也不提供恢复动作。
    fileService: () => {
      const host = hostFs();
      return host === undefined || host === null ? 'unavailable' : 'available';
    },
  });

  // 跨审批参考理由（需求 3.1.5、design §12）：默认关闭；同一任务/同一接收方/权限与可读来源的
  // 引用核对需要使用当前生效权限与存活会话，不能靠轮询发现临时切到官方 `auto`。
  const verifyCrossApproval = ({ sessionId, conditions }) => {
    const live = service('sessions')?.get?.(sessionId);
    if (live === undefined || live === null) return { ok: false, reason: 'session-not-live' };
    const header = live.header ?? {};
    const stored = conditions?.task?.session ?? {};
    const headerFields = {
      id: header.id, createdAt: typeof header.createdAt === 'string' ? header.createdAt : null,
      origin: typeof header.origin === 'string' ? header.origin : null,
      parentSession: typeof header.parentSession === 'string' ? header.parentSession : null,
      isSeeded: header.isSeeded === true, cwd: typeof header.cwd === 'string' ? header.cwd : null,
      delegationDepth: header.delegationDepth ?? null,
    };
    if (JSON.stringify(headerFields) !== JSON.stringify(stored)) return { ok: false, reason: 'session-instance-changed' };
    let presets;
    try { presets = service('permissionPresets'); } catch { presets = undefined; }
    let currentPreset;
    try { currentPreset = typeof presets?.current === 'function' ? presets.current(live) : undefined; } catch { currentPreset = undefined; }
    let ancestor = headerFields.parentSession;
    for (let depth = 0; typeof ancestor === 'string' && ancestor.length > 0 && depth < 17; depth += 1) {
      let ancestorSession;
      let ancestorPreset;
      try {
        ancestorSession = service('sessions')?.get?.(ancestor);
        ancestorPreset = ancestorSession === undefined ? undefined : presets?.current?.(ancestorSession);
      } catch { ancestorPreset = undefined; }
      if (ancestorPreset === 'auto') return { ok: false, reason: 'official-auto' };
      let parentHeader;
      try { parentHeader = ancestorSession?.header; } catch { parentHeader = undefined; }
      ancestor = typeof parentHeader?.parentSession === 'string' ? parentHeader.parentSession : undefined;
    }
    if (currentPreset === 'auto' || currentPreset === conditions.permission.preset) {
      if (currentPreset === 'auto') return { ok: false, reason: 'official-auto' };
    } else {
      return { ok: false, reason: 'permission-changed' };
    }
    let effective;
    try {
      if (typeof presets?.permissionState === 'function') {
        const state = presets.permissionState(live);
        if (typeof state?.sandbox === 'string' && typeof state?.approval === 'string') effective = state;
      }
    } catch { effective = undefined; }
    if (effective === undefined && typeof currentPreset === 'string' && typeof presets?.resolve === 'function') {
      try {
        const spec = presets.resolve(currentPreset);
        if (typeof spec?.sandbox === 'string' && typeof spec?.approval === 'string') effective = spec;
      } catch { effective = undefined; }
    }
    if (effective === undefined || effective.sandbox !== conditions.permission.sandbox || effective.approval !== conditions.permission.approval) {
      return { ok: false, reason: 'permission-changed' };
    }
    return { ok: true };
  };
  const crossApproval = createCrossApprovalExperiment({
    getConfig: () => {
      const read = gate.read();
      return read.ok === true ? read.cfg : undefined;
    },
    verify: verifyCrossApproval,
  });

  // bridge 先建立以拿到安装状态服务；TypertRemoteService 构造时注册 `approveForMe`。
  // `toolSupport` 先建：状态服务要与审批用**同一份**工具支持表解析实际接收方。
  const toolSupport = createToolSupportTable();
  // 用户确认后补入缺失预设（design §11.3）：状态和一次性操作独立于权限服务重挂；
  // 只在宿主正式配置服务上读写，不直接解析/改写 YAML。
  const presetRepair = createPresetRepair(ctx, {
    services: service,
    verifyService: true,
    config: () => {
      const read = gate.read();
      return read.ok === true ? read.cfg : {};
    },
    log: (event, fields = {}) => {
      try { log.warn(`预设补入：${event}${typeof fields.reason === 'string' ? `：${fields.reason}` : ''}`); } catch { /* 日志不可用不阻断 */ }
    },
  });
  const bridge = new ApproveForMeService(ctx, {
    core,
    config: gate,
    sessionStore,
    resolver: overrides.resolver,
    installState,
    fs,
    log,
    toolSupport,
    crossApproval,
    // 跨审批参考理由的保留位置与期限取记录设置的同一实际值（需求 3.1.5 第 659 行）；
    // 设置页显示实际记录目录与当前保留策略，不写会过期的固定文案。
    crossApprovalRetention: () => {
      const read = gate.read();
      const trace = read.ok === true ? (read.cfg.ui?.trace ?? {}) : {};
      return {
        location: reviewsDirOf(home),
        keepSessions: Number.isSafeInteger(trace.diskKeepSessions) ? trace.diskKeepSessions : 0,
        maxBytes: Number.isSafeInteger(trace.diskMaxBytes) ? trace.diskMaxBytes : 0,
      };
    },
    offlineHeaders: pluginOfflineHeaders,
    lifecycleSignal: lifecycle.signal,
    repair: presetRepair,
    audit: (entry) => {
      if (typeof overrides.audit === 'function') overrides.audit(entry);
      // bridge 的维护审计也走 runtime 出口，统一受 enabled/maxLineBytes 与队列预算约束；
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
  // 材料来源的真实观察器：只看工具执行链与会话事件，不改变工具结果、展示或审批判断。
  const materialObserver = createMaterialObserver();
  const hostLstatOf = overrides.hostLstat ?? ((target) => {
    try {
      return lstatSync(target);
    } catch {
      return undefined;
    }
  });
  const reviewServices = {
    get attachments() {
      return service('attachments');
    },
    get spillStore() {
      return service('spillStore');
    },
    get jobs() {
      return service('jobs');
    },
    get sessionPersistence() {
      return service('sessionPersistence');
    },
    get dshHome() {
      return home;
    },
    get pluginPrivateRoot() {
      return join(home, DATA_DIR_NAME);
    },
    get materialObserver() {
      return materialObserver;
    },
    get hostLstat() {
      return hostLstatOf;
    },
    /** 生产接线要求来源表覆盖实际部署根；缺失或相对根不能让整片路径空间退回不受限。 */
    get strictRestrictedSources() {
      return true;
    },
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
    /** 补读入口：路径边界由审查入口建立并传入（同一份共享盘读取设置、同一张盘符表）；没有传入时按关闭共享盘读取新建。 */
    readCurrentInstructions: (cwd, signal, pathBoundary, options) => readCurrentInstructions(hostFs(), cwd, signal, pathBoundary, options),
    /** 测试注入点：盘符表替身（`{ lookup }`）。宿主不提供时审查入口按 `drive-types.js` 建立真实盘符表。 */
    get driveTypes() {
      return service('driveTypes');
    },
    /** 盘符类型查询的健康记录器（design §10.2）：审查入口在结束时上报本次盘符查询的结局；设置页经 getState 读取。 */
    get driveTypesHealth() {
      return core.driveTypesHealth;
    },
    /** 未知残留计数（design §7.4）：运行时在创建后填充；达到上限时 process_list 在启动子进程前被拒。 */
    get residuals() {
      return runtime?.residuals;
    },
    /** 跨审批参考理由端口（需求 3.1.5、design §12）：与运行时共用同一引用索引和引用记录。 */
    get crossApproval() {
      return crossApproval;
    },
  };
  // 接收方变化代次（design §6.2）：只按可能改变资料实际去向的事实递增——被绑定的供应商路由
  // 设置、该供应商的适配器替换、该供应商的凭据记录与显式环境凭据变化。Entry 页面语言、插件设置、
  // 新增 Web 登录记录、其他供应商的目录变化都在这里刻意不计：同一供应商同一模型的在途审查仍发往
  // 同一服务，不因这些无关变化中断（ISS-720）。全局代次用于无法归属到某个供应商的装配替换；
  // 供应商代次按路由名分别累计，审查端只在本次绑定的 provider 上比较。
  const receiverGeneration = { global: 0, providers: new Map() };
  const bumpReceiverGeneration = (provider) => {
    if (typeof provider === 'string' && provider.length > 0) {
      receiverGeneration.providers.set(provider, (receiverGeneration.providers.get(provider) ?? 0) + 1);
      return;
    }
    receiverGeneration.global += 1;
  };
  const receiverEpoch = (provider) => {
    const local = typeof provider === 'string' && provider.length > 0 ? (receiverGeneration.providers.get(provider) ?? 0) : 0;
    return `${receiverGeneration.global}:${local}`;
  };
  /** 当前已注册的可配置供应商目录：只有它们的设置命名空间才可能改动某条审查路由。 */
  const configurableProviders = () => {
    try {
      const list = typeof ctx?.llm?.listConfigurableProviders === 'function' ? ctx.llm.listConfigurableProviders() : undefined;
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };
  // `settings/document-updated` 的参数是配置条目的命名空间，不是插件名：本插件自己的设置（界面语言、
  // 记录档位、时限等）不影响在途接收方；只有被使用供应商的设置节变化才递增对应供应商代次。
  const onSettingsDocumentUpdated = (namespace) => {
    if (typeof namespace !== 'string' || namespace.length === 0) return;
    for (const entry of configurableProviders()) {
      if (entry?.settingsNs === namespace && typeof entry.provider === 'string' && entry.provider.length > 0) {
        bumpReceiverGeneration(entry.provider);
      }
    }
  };
  // 凭据记录键是 `<所属插件>/<id>`，LLM 适配器以 provider 路由键作 id（dsh-credentials 的 CredentialKey 约定）。
  // 只有与某条审查路由同 id 的记录变化才可能改变该路由的账号；Web 登录等其他记录不递增。
  const onCredentialRecordUpdated = (key) => {
    const text = typeof key === 'string' ? key : String(key ?? '');
    const slash = text.indexOf('/');
    if (slash <= 0 || slash === text.length - 1) return;
    bumpReceiverGeneration(text.slice(slash + 1));
  };
  const reviewer = createReviewer({
    llm: () => ctx?.llm,
    cache: extractCache,
    services: reviewServices,
    toolSupport,
    sessionChoiceOf: (sessionId) => bridge.choiceFor(sessionId).choice,
    receiverEpoch,
    // W6 调度器负责全局/单会话/路由三窗；关闭 W5 自己的模型并发窗，避免双重占用。
    modelLimiter: false,
  });

  // 请求进入时的路由快照（design §6.6、§9.2）：运行时按它排队限流并绑定到请求，审查端口只校验这一条，
  // 不再重读选择。`effortRequested`/`match` 让审查端重验时得到与进入时相同的强度选择与匹配说明。
  // 运行时在审查预算到点或原请求取消时中止 `ctx.signal`：目录读取随之中止，迟到的解析结果不再使用。
  const resolveRoute = async (binding, cfg, { signal } = {}) => {
    try {
      const parent = parentModelOf(binding?.requester);
      // 实际委派根的显式选择（design §6.1 第 2 项）：只对委派子会话由 bridge 按 header 链解析。
      const requesterSession = binding?.requester?.session;
      const rootChoice = await bridge.rootChoiceOf(requesterSession, { signal });
      const choiceInfo = bridge.choiceFor(binding?.sessionId);
      // 会话选择文件不可读/损坏（design §6.2）：直接按选择不可读回到全局默认，记录里的 fallbackReason
      // 区分不可读与损坏；不改写会话选择文件。
      const choiceFault = selectionFaultReason(choiceInfo.storeState?.state);
      const result = await resolveReviewerRoute({
        llm: ctx?.llm,
        signal,
        reviewer: cfg?.reviewer ?? {},
        parent,
        sessionChoice: choiceInfo.choice,
        rootChoice,
        toolSupport,
      });
      if (result.ok !== true) {
        return {
          fallbackReason: choiceFault ?? (typeof result.fallbackReason === 'string' && result.fallbackReason.length > 0 ? result.fallbackReason : result.code),
          ...(typeof result.requestedProvider === 'string' ? { requestedProvider: result.requestedProvider } : {}),
          ...(typeof result.requestedModel === 'string' ? { requestedModel: result.requestedModel } : {}),
        };
      }
      const fallbackReason = choiceFault
        ?? (typeof result.route.fallbackReason === 'string' && result.route.fallbackReason.length > 0 ? result.route.fallbackReason : undefined);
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
        // 选择层给出的目标（回退前）与回退原因随进入时快照绑定，记录 requested 与 actual 同源。
        ...(typeof result.route.requestedProvider === 'string' ? { requestedProvider: result.route.requestedProvider } : {}),
        ...(typeof result.route.requestedModel === 'string' ? { requestedModel: result.route.requestedModel } : {}),
        ...(fallbackReason === undefined ? {} : { fallbackReason }),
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
    // 配置层原样读取器（design §9.2）：作业认领时与 `config.read()` 并排读一次，上限来源据此判定。
    readConfigLayers: () => readConfigLayers(ctx),
    services: gateServices,
    lifecycle,
    review: reviewer.review,
    crossApproval,
    resolveRoute,
    deliver,
    redact: overrides.redact ?? ((text, patterns) => redactAuditText(text, patterns)),
    installState,
    recordsDir: reviewsDirOf(home),
    ...(overrides.recordFs === undefined ? {} : { fs: overrides.recordFs }),
    // 宿主会话服务尚未就绪时无法核实“已结束”，按仍存活处理：一次清扫推迟不会丢记录，
    // 据此猜成已结束却会删掉恢复活动会话的整个文件（需求 §7.3、design §8.5）。
    isSessionLive: (sessionId) => {
      const sessions = service('sessions');
      if (sessions === null || sessions === undefined || typeof sessions.get !== 'function') return true;
      return sessions.get(sessionId) !== undefined;
    },
    writeAudit: emitAuditLine,
    auditLogPath,
    auditFile,
    auditFs: overrides.auditFs,
    mirrorResidualAudit: mirrorAuditLine,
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

  // 问答来源资格：只在插件负责的会话实时观察自带路径，并把最小非正文关联写入插件私有索引（design §3.2、§3.6）。
  const sourcePaths = questionSourcePathsOf(home);
  const sourceFs = typeof fs?.appendFileSync === 'function' ? fs : defaultFs;
  const questionSourceIndex = createQuestionSourceIndex({
    dir: sourcePaths.dir,
    keyDir: sourcePaths.keyDir,
    fs: sourceFs,
    accepting: () => lifecycle?.accepting?.() !== false,
    now: overrides.now,
  });
  questionSourceIndex.open();
  questionQualification = createQuestionQualification({
    accepting: () => lifecycle?.accepting?.() !== false,
    services: (name) => service(name),
    intake: () => intake,
    index: questionSourceIndex,
    loader: () => service('loader') ?? ctx?.loader,
    hostVersion: host?.host?.version ?? 'unknown',
    inScope: (session) => runtime?.gate?.questionScopeOf?.(session) === true,
    now: overrides.now,
  });

  // 注册顺序（design §2.10）：监听器先登记，异步停用最后登记——清理按逆序，卸载时先停用再撤监听。
  const disposers = [];
  const listen = (event, handler, options) => {
    const disposer = ctx.on(event, handler, options);
    if (typeof disposer === 'function') disposers.push(disposer);
  };
  // 本机 Web 入口观察（design §11.3.1）：只标记固定的设置页核对/确认路由；
  // 它和其余监听一起在停用时先撤，之后才停止生命周期与运行时。
  presetRepair.start();
  disposers.push(() => presetRepair.stop());
  // 跨审批参考理由：任务起点/目标/计划/权限控制变化或会话释放时立即使可失效引用失效；
  // 不靠轮询发现临时切到官方 `auto`，发送前和采纳前另由审查端口复核存活权限与接收方代号。
  // 与接件共用同一对监听器，避免同一 Session 事件被重复注册。
  listen('session/event', (session, event) => {
    intake.onSessionEvent(session, event);
    crossApproval.onSessionEvent(session, event);
  });
  listen('session/disposed', (sessionOrId) => {
    intake.onSessionDisposed(sessionOrId);
    crossApproval.onSessionDisposed(sessionOrId);
  });
  listen('agent/created', intake.onAgentCreated);
  listen('approval/request', runtime.onApprovalRequest, { prepend: true });
  listen('tools/pre-execute', runtime.onPreExecute, { prepend: true });
  listen('tools/result', runtime.onToolResult);
  // 材料观察：分别看策略处理前后的展示、最终结构化结果与 PTC 日志副本，再与最终入账事件配对。
  // 任何观察失败只影响材料能否认领原文，不改变工具结果或审批结论。
  listen('tools/post-execute', materialObserver.handlers.onPostExecute, { prepend: true });
  listen('tools/result', materialObserver.handlers.onToolResult);
  listen('tools/ptc-dispatch-log', materialObserver.handlers.onPtcDispatchLog, { prepend: true });
  listen('session/event', materialObserver.handlers.onSessionEvent);
  listen('session/disposed', (session) => materialObserver.forgetSession(session?.id));
  // `agent/created` 只登记主会话/分叉的根身份（design §2.8）；子会话的覆盖写在 `subagent/start`
  // （design §2.4、§2.8）：此时子会话已存在且可写，`parentSessionId` 直接给出根。
  listen('agent/created', runtime.onAgentCreated);
  listen('subagent/start', runtime.onSubagentStart, { prepend: true });
  listen('subagent/end', runtime.onSubagentEnd);
  // 接收方绑定失效来源（design §6.2）：适配器替换与路由级事件按受影响的供应商递增；
  // Web 登录记录、插件自身设置与无关供应商目录变化不再中断在途审查（ISS-720）。
  listen('llm/adapters-updated', () => bumpReceiverGeneration());
  listen('llm/models-updated', (provider) => bumpReceiverGeneration(provider));
  listen('settings/document-updated', onSettingsDocumentUpdated);
  listen('app-boot/config-reload', () => bumpReceiverGeneration());
  // 环境凭据事件按引用名归属到供应商（design §6.2）：只推进该引用所属路由的代次。
  // 目录可读但没有路由使用该引用时视为无关变化，不中断在途审查；目录读不到或缺少引用名时
  // 无法确认归属，按可能影响任一绑定保守处理。
  const onCredentialsReferenceUpdated = (ref) => {
    if (typeof ref !== 'string' || ref.length === 0) {
      bumpReceiverGeneration();
      return;
    }
    let list;
    try {
      list = typeof ctx?.llm?.listConfigurableProviders === 'function' ? ctx.llm.listConfigurableProviders() : undefined;
    } catch {
      bumpReceiverGeneration();
      return;
    }
    if (!Array.isArray(list)) {
      bumpReceiverGeneration();
      return;
    }
    for (const entry of list) {
      const envs = [
        ...(Array.isArray(entry?.nativeAuth?.env) ? entry.nativeAuth.env : []),
        ...(Array.isArray(entry?.baseURLEnv) ? entry.baseURLEnv : []),
      ];
      if (envs.includes(ref) && typeof entry?.provider === 'string' && entry.provider.length > 0) bumpReceiverGeneration(entry.provider);
    }
  };
  listen('credentials/reference-updated', onCredentialsReferenceUpdated);
  listen('credentials/record-updated', onCredentialRecordUpdated);
  // 子代理可见句（design §5.1 第 1—3 组、§2.8）：装配瀑布在返回的 contexts 副本上原位替换固定句、
  // 补状态句并按当前事实生成父侧说明；三个同名提供者供同一步 refresh 重新求值。装配失败不影响提示生成，只记录。
  const hostDelegations = new WeakMap();
  const promptCfg = () => {
    const read = gate.read();
    return read.ok === true ? read.cfg : { language: { agent: 'en' } };
  };
  const currentPresetOf = (session) => {
    try {
      return service('permissionPresets')?.current?.(session);
    } catch {
      return undefined;
    }
  };
  const adaptAssemblyOf = (result, session) => {
    try {
      if (session === undefined || result === undefined || result === null) return result;
      const cfg = promptCfg();
      const currentPreset = currentPresetOf(session);
      // 宿主可能把装配结果设为只读；复制 contexts 后再替换，不原地改写调用方对象。
      const presentation = Array.isArray(result.contexts)
        ? { ...result, contexts: result.contexts.map((item) => (item !== null && typeof item === 'object' ? { ...item } : item)) }
        : result;
      let hostProvided = false;
      let hostDelegationText;
      if (Array.isArray(presentation.contexts)) {
        const hostRow = presentation.contexts.find((row) => row?.name === HOST_DELEGATION_NAME);
        if (hostRow !== undefined) {
          hostProvided = true;
          hostDelegationText = typeof hostRow.text === 'string' ? hostRow.text : '';
          // 按本次 Session 实例记住宿主原文，供同一步 refresh 与后续透传；弱引用随实例释放。
          hostDelegations.set(session, hostDelegationText);
        }
      }
      const changed = adaptPresentation(presentation, {
        session,
        gate: runtime.gate,
        cfg,
        currentPreset,
        classify: classifySession,
        hostDelegationText: hostProvided ? hostDelegationText : hostDelegations.get(session),
        hostProvided,
      });
      return changed ? presentation : result;
    } catch (error) {
      log.warn(`委派说明改写失败：${String(error?.message ?? error)}`);
    }
    return result;
  };
  // 同一步重试只重新求值已登记且装配时已在场的上下文。当前不求值时返回空串，宿主渲染时会滤掉；
  // 不注销空项，否则本步恢复接管时宿主找不到要重新求值的条目。
  const systemPrompt = service('systemPrompt');
  if (typeof systemPrompt?.context !== 'function') {
    log.warn('无法登记委派说明动态提供者：宿主 systemPrompt.context 不可用；同一步内 refreshContext 不会重算这些说明，本次只有装配瀑布替换');
  } else {
    let registeredProviders = 0;
    for (const [name, order] of [[STATUS_NAME, STATUS_ORDER], [GUIDANCE_NAME, STATUS_ORDER + 1], [PLUGIN_DELEGATION_NAME, STATUS_ORDER + 2]]) {
      try {
        const dispose = systemPrompt.context({
          name, order, interpolate: false,
          text: ({ session } = {}) => {
            if (!session || !lifecycle.accepting()) return '';
            const original = name === PLUGIN_DELEGATION_NAME ? hostDelegations.get(session) : undefined;
            return presentationTextOf(name, {
              session,
              gate: runtime.gate,
              cfg: promptCfg(),
              currentPreset: currentPresetOf(session),
              classify: classifySession,
              hostDelegationText: original,
              ...(name === PLUGIN_DELEGATION_NAME ? { hostProvided: original !== undefined } : {}),
            });
          },
        });
        registeredProviders += 1;
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (error) {
        log.warn(`无法登记委派说明动态提供者 ${name}：${String(error?.message ?? error)}；同一步内 refreshContext 不会重算该项`);
      }
    }
    if (registeredProviders !== 3) {
      log.warn(`委派说明动态提供者仅登记 ${registeredProviders}/3；同一步内 refreshContext 只重算已登记的项，未登记项只有装配瀑布替换`);
    }
  }
  // rc.2 的 `system-prompt/assemble` 按作用域过滤：普通监听器只收入口作用域的装配，子会话的
  // 装配收不到。`global` 让同一次回调也覆盖子会话，替换宿主固定委派句、补状态句并更新父侧说明。
  const scopedPromptListeners = { prepend: true, global: true };
  listen('system-prompt/assemble', async (assembly, promptContext, next) => {
    const session = promptContext?.session;
    // `subagent/start` 在宿主里先于首次装配，但同步瞬间可能还读不到权限投影；装配前再判一次，
    // 让宿主接下来生成的 `approval:policy` 与本插件的状态句看到同一次覆盖（design §2.8）。
    const signal = promptContext?.signal;
    // 关系准备与子会话来源核实共用同一从本次装配起算的总预算；任一步因停止或预算耗尽而中止，
    // 本次装配都不得再进入同步覆盖写入（design §2.8）。
    const deadline = (overrides.now ?? Date.now)() + OFFLINE_HEADER_WAIT_MS;
    let assemblyStopped = true;
    const stopped = () => assemblyStopped === true
      || signal?.aborted === true
      || lifecycle.signal?.aborted === true
      || lifecycle.accepting() === false
      || (overrides.now ?? Date.now)() >= deadline;
    try {
      assemblyStopped = (await runtime.prepareAssemblyRelations?.(session, { signal, deadline })) === true;
      if (!stopped()) {
        // 装配异步阶段按同一总预算核实子会话自有审批来源；随后同步入口复核当前实例、根与权限后再写。
        await runtime.gate?.prepareChildPolicy?.(session, { signal, deadline });
      }
      if (!stopped()) runtime.coverAtAssembly?.(session);
    } catch (error) {
      log.warn(`装配前覆盖复核失败：${String(error?.message ?? error)}`);
    }
    const result = await next();
    return adaptAssemblyOf(result, session);
  }, scopedPromptListeners);
  // 运行时包装 gate 的清理并在其后转发记录存储的会话释放与清扫重查（design §8.5）；入口只注册这一监听。
  listen('agent/disposed', runtime.onAgentDisposed);
  // 宿主按会话事件流通知插件关心的投影变化；这里只跟踪根会话的预设切换（`permission/preset` 事件），
  // 让已覆盖的子会话状态句与根的当前预设一致（design §2.4「根切换后子会话状态同步」）。
  listen('session/event', runtime.onSessionEventForPresets);
  // 装载枚举（design §2.8 第 1 步）：对重载前已存在的委派子会话按四类核对覆盖。监听器登记后异步执行一次，
  // 不阻塞装载；失败只记录。
  Promise.resolve()
    .then(() => runtime.enumerateSubagents())
    .then((rows) => {
      if (rows.length > 0 && core.state === 'accepting') runtime.audit.record({ phase: 'screen', action: 'enumerate', reason: `subagent-enumeration: ${rows.map((row) => `${row.sessionId}=${row.state}`).join(',')}` });
    })
    .catch((error) => {
      log.warn(`装载枚举失败：${String(error?.message ?? error)}`);
    });
  // 设置页保存只改 volatile 字段时宿主不重启插件，只发 `loader/volatile-update`（变更字段的键路径）：
  // - 磁盘保留键变了就按当前设置刷新保留参数并安排一次受保护的延迟清扫（design §8.5「设置保存后重新检查」）；
  //   启动时 0/0 不安排清扫，没有这一步要等下一次写入、会话结束或停止才按新值收敛；
  // - 并发容量三维变了就按当前设置重算容量并唤醒队列里已能启动的请求（design §7.4「放宽容量后主动唤醒队列」；
  //   没有新请求进入、不释放原有执行位也要让旧排队项及时开始，收紧则只影响此后能否启动）。
  // 两类键互不替代，同一次保存可以既有保留键又有并发键；其余键按既有做法在下次请求进入或读取时现读。
  listen('loader/volatile-update', (paths) => {
    if (touchesRetention(paths)) runtime.onRetentionChanged();
    if (touchesConcurrency(paths)) runtime.onConcurrencyChanged();
    if (touchesStatusSentences(paths)) {
      try {
        core.gate?.refreshStatusSentences?.();
      } catch {
        // 状态句刷新失败不阻断设置保存；下一次装配/请求仍按生效配置判定。
      }
    }
  });

  // 设置保存与部署写入口的校验（design §9.3、§9.4）：宿主三处写入口——设置页 `configEditor.edit`
  // 落盘前、loader 的 volatile 提交、`fiber.update()`——都先经本插件 fiber 的 `internal/config` waterfall 解析一次，
  // 这里校验解析后的生效值，抛错即拒绝写入（宿主保留上一份有效配置、设置页不落盘）。装载态只有 0（首次）与 1
  // （`_unload`→`_reload`），按 §15.1 第 6 项保持宽松、由 `normalizeConfig` 标「未应用」；其余状态都是写入口。
  // 用户层残留的退役字段会随整份配置进来（§9.3 只读兼容），所以 `allowRetired` 只校验生效值。
  // 内置 schema 在 next() 返回时补默认。后注册的监听器先核实本次候选，前插的监听器再校验解析结果。
  // 不能改读 fiber.rawConfig：Entry.update 可能已保留失败的候选，而 fiber.update 此时尚未替换旧值。
  const writingConfig = (fiber) => fiber?.runtime?.Config === PluginConfig && fiber.state !== 0 && fiber.state !== 1;
  listen('internal/config', (fiber, next) => {
    const candidate = next();
    if (writingConfig(fiber)) {
      try {
        checkExplicitNulls(candidate);
      } catch (error) {
        if (!(error instanceof ConfigValidationError)) throw error;
        throw configWriteErrorOf({ reason: error.message });
      }
    }
    return candidate;
  });
  listen(
    'internal/config',
    (fiber, next) => {
      const resolved = next();
      if (!writingConfig(fiber)) return resolved;
      const verdict = checkConfigWrite(resolved, { allowRetired: true });
      if (verdict.ok !== true) throw configWriteErrorOf(verdict);
      return resolved;
    },
    { prepend: true },
  );
  // 问答来源资格观察：只在真实应答/执行/提交/入队路径登记来源，不接管 RPC 或工具执行。
  // 放在既有监听器之后注册，保持运行时的清理与停用顺序不受观察器影响。
  listen('session/event', questionQualification.onSessionEvent);
  listen('session/disposed', questionQualification.onSessionDisposed);
  listen('agent/disposed', questionQualification.onAgentDisposed);
  listen('tools/result', questionQualification.onToolResult);
  listen('tools/execute', questionQualification.onExecute, { prepend: true });
  listen('user-questions/request', questionQualification.onUserQuestionRequest, { prepend: true });
  listen('connection/request', questionQualification.onConnectionRequest, { prepend: true });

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
      // 停用时转存在途路由位（design §7.4「停用时转存的保留位与三层扣除」）：在 `await lifecycle.stop(...)` 之前的
      // 同一个同步段里调用运行时的幂等转存入口，不等中止信号、停用钩子或在途审查。Cordis `fiber.dispose()` 先清
      // `uid` 再异步卸载：停用后立即重新启用的新实例可能在旧实例还停在 `lifecycle.stop` 的停用钩子 `await` 时就做
      // 第一次准入，转存若晚于 `lifecycle.stop` 会让这个窗口里的保留位为空。`runtime.stop()` 内部再调同一函数作为
      // 最后一次转存，函数按 `reservationId` 幂等，不重复计数。转存抛错只告警，不阻断停用序列。
      if (typeof runtime.reserveInFlightRouteSlotsSync === 'function') {
        try {
          runtime.reserveInFlightRouteSlotsSync();
        } catch (error) {
          log.warn(`停用时转存在途路由位失败：${String(error?.message ?? error)}`);
        }
      }
      const report = await lifecycle.stop('plugin disposed');
      // 运行时收尾与审计文件落盘都有界：记录写入或磁盘停顿时停用仍能返回；未持久化记录、仍在途的
      // 登记工作与未写出的审计行随停用报告交出，不把可能丢失的内容写成已保存。残留模型流的执行位与状态在
      // 运行时收尾时交出，不把未确认退出写成已清理。
      const runtimeReport = await runtime.stop();
      try {
        questionQualification?.dispose?.();
      } catch {
        // 观察器清理失败不阻断停用与报告。
      }
      const auditFileReport = await auditFile.flush();
      core.state = 'stopped';
      // 审计文件排空期间，转存的审查仍可能返回。最后一次等待后同步重取占用、残留与交付快照。
      const concurrency = runtime.streamConcurrency();
      const streams = runtime.residualStreams().filter((entry) => entry.kind === 'stream' && entry.status === 'unconfirmed');
      const delivery = deliverySnapshotOf(runtime, core);
      const stopReport = {
        ...report,
        ...runtimeReport,
        auditFile: auditFileReport,
        ...concurrency,
        residuals: [...runtimeReport.investigationResiduals, ...streams.map((entry) => ({ ...entry, stopUnconfirmed: true }))],
        residualEvents: delivery.events,
        deliveryFailures: delivery.failures,
        failureOverflowed: delivery.failureOverflowed,
        fileWriters: delivery.fileWriters,
        deliveryFailuresOverflowed: delivery.failureOverflowed,
      };
      core.stopReport = stopReport;
      const allResiduals = Array.isArray(stopReport.residuals) ? stopReport.residuals : [];
      // 调查残留不能计成模型流；两数分别来自同一报告的 kind，避免日志夸大模型流数量。
      const residualStreams = allResiduals.filter((item) => item?.kind !== 'investigation').length;
      const investigationResiduals = allResiduals.filter((item) => item?.kind === 'investigation');
      const investigationSummary = investigationResiduals
        .map((item) => `${item.approvalId ?? '-'}${Array.isArray(item.pids) && item.pids.length > 0 ? `(pid ${item.pids.join(',')})` : ''}[${item.status ?? 'unconfirmed'}${item.tracking === 'expired' ? '，已停止追踪，仍未确认退出' : ''}]`)
        .join('、');
      const unpersisted = runtimeReport?.unpersisted ?? 0;
      const pendingExtras = runtimeReport?.pendingExtras ?? 0;
      const auditQueued = (runtimeReport?.auditQueued ?? 0) + (auditFileReport?.queued ?? 0);
      // 正在写出的那一行不在队列计数里；只有一条写入在途时也必须提示它可能丢失。
      const auditWriting = (runtimeReport?.auditWriting ?? 0) + (auditFileReport?.writing ?? 0);
      // 普通审计已停止但队列排空时 queued/writing 为 0，仍要由 ok=false（如轮转未完成、追加失败）触发摘要告警。
      const auditFileFailed = auditFileReport?.ok === false;
      if (report.residual > 0 || report.hookErrors.length > 0 || residualStreams > 0 || investigationResiduals.length > 0
        || unpersisted > 0 || pendingExtras > 0 || auditQueued > 0 || auditWriting > 0 || auditFileFailed) {
        log.warn(`停用：在飞残留 ${report.residual}，钩子错误 ${report.hookErrors.length}，未确认退出的模型流 ${residualStreams}，未确认退出的调查子进程 ${investigationResiduals.length}${investigationSummary.length > 0 ? `（${investigationSummary}）` : ''}，未持久化记录 ${unpersisted}，仍在途工作 ${pendingExtras}，未写出审计行 ${auditQueued}，正在写出审计行 ${auditWriting}${auditFileFailed ? '，审计文件未正常落盘' : ''}`);
      }
    };
  }, 'approve-for-me lifecycle');
}

export default { name, inject, Config, apply };
