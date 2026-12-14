/**
 * 审批运行时（design §7、§8；需求 §4）——把 W1 的 gate 与调度、人工、结算、通知、审计和记录接起来。
 *
 * `createRuntime` 以依赖注入接收配置读取门、宿主服务读取器、生命周期、审查端口（W5）、材料装配端口（W2）、
 * 路由解析端口（W5）、通知投递与出口处理，内部建立：
 * - 调度器（三窗与队列，design §7.4）；
 * - 人工通道（卡片生命周期、两种计时、抢答，design §7.2）；
 * - 通知器（结构化两语文案，design §7.7）；
 * - 审计出口与记录存储（design §8.2、§8.4—§8.6）；
 * - gate（`lib/gate.js`），其 `review`／`humanHandoff`／`outlets` 端口由本模块实现。
 *
 * 状态机（design §7.1）：gate 完成 `intake → screened`（绑定、目标上限、H1—H3）后调用本模块的
 * 审查端口；端口按 `queued → assembling → reviewing` 推进，必要时与人工抢答竞速；未取得允许且 `fallback=ask`
 * 时 gate 调用人工转交端口进入 `waiting-human`；gate 结算返回终态后，本模块写记录、审计并**在结算后**发送通知。
 * 唯一结算仍由 gate 的结算令牌保证；本模块结合 gate 的结构化出口条目与端口观察落账，不重复判定终态。
 *
 * 人工卡片在 `queued` 之后才出现：排队中即可作答；未排队的请求在取得运行位后出现，仍早于审查开始。
 * 审查中作答与转人工使用同一审批 id 和同一状态源（design §7.2）。
 *
 * 审批有终态即交宿主，记录行、审计与通知在结算出口登记后由各出口自行完成，不等写入（ISS-639）。
 * 执行位在审批的工作静止后才释放：模型流与工具调用、人工等待（gate 返回前）结束后，没有残留占位的请求
 * 在记录写入静止后（结算后有界等待）才 `release`。审查端口报告模型流未确认退出时，本模块保留全局/会话/路由位
 * 并把请求登记为残留：新请求继续等待，流实际退出后追加 `exited-late` 记录并归还；宿主/插件停止时尽力收尾，
 * 仍无结局的随残留报告交出（design §7.4、§8.4）。
 *
 * 结算与归还运行位是两件事（design §7.1）：人工有效答复先到时立即结算并交宿主，不等审查任务返回，也不等
 * 记录写入；位按 `review-stream-pending` 保留到审查任务返回或保留上界，再按模型流退出与调查残留判定归还。
 * 调查子进程未确认退出按三态
 * `exited-late`／`residual`／`unconfirmed` 登记：复核窗口内继续占位，窗口耗尽归还位并计入有上限的未知残留计数，
 * 之后每笔新审批取得运行位时探测一次，追踪时限到期即停止追踪（design §7.4）。
 *
 * 路由在请求进入时解析并绑定到请求（`binding.route`／`job.route`）：调度按它限流，审查端口只校验这一条，
 * 记录的 requested（回退前的选择层目标）与 actual（实际调用）都取自同一条路由快照；排队期间的模型选择变化
 * 只作用于后续请求。解析本身在入队前受审查预算的原截止与原请求取消约束（ISS-616）：挂起或取消时请求在入队前结算，
 * 不申请运行位、不启动模型工作，端口每请求只调用一次。
 *
 * 与 gate 的接口约定（整合方注意）：gate 的 `outlets.notify` 传的是结构化条目
 * `{kind, source, rule, stage, reason, risk, language, binding}`；本模块暂存到结算后再发送。
 * gate 当前在模型拒绝时只走拒绝分支（不进入人工转交），本模块在 `fallback=ask` 且可转人工时把模型拒绝
 * 折成 `failure` 并标 `modelDeny`，让 gate 走转交分支；记录与通知仍按模型拒绝／人工作答落账。
 *
 * 本模块不修改 `lib/index.js`；整合方用返回的监听器登记宿主入口，并调用
 * `reconfigure()`／`onRetentionChanged()`／`onConcurrencyChanged()`／`stop()`。
 * @module dsh-approve-for-me/runtime
 */
import { createGate } from '../gate.js';
import { createScheduler, routeKeyOf } from './scheduler.js';
import { createHumanChannel } from './human-channel.js';
import { createNotifier, NOTIFY_KINDS } from './notify.js';
import { createAuditSink } from './audit.js';
import { createTraceStore } from './trace-store.js';
import { createTimeline, decisionSourceOf, failureCategoryOf, limitFactOf, FAILURE_CATEGORIES } from './stages.js';
import { decisionText, permissionTargetReason, permissionTargetScope } from '../core/decision-texts.js';
import { monotonicNowMs } from '../monotonic-clock.js';
import { humanFallbackAllowed } from '../core/session-kind.js';
import { defaultStopBudgets, probePids, UNCONFIRMED_RESIDUAL_MAX } from '../core/local-exec.js';
import { STREAM_EXIT_WAIT_MS } from '../core/reviewer.js';

/**
 * 结算后等待记录写入静止的上限：只决定没有残留占位时执行位何时归还，不在交给宿主应答的路径上；
 * 磁盘卡住到期即归还，未写完的行留在未持久化缓冲区由停止收尾继续。
 */
const RECORD_WAIT_MS = 1500;

/**
 * 停止收尾等待登记工作（记录写入、通知、清扫）的上限（ISS-621）：普通停止在期限内排空；I/O 停顿时到期返回，
 * 如实报告仍在途的数量，不无限等待卡住停用或重载。
 */
const STOP_DRAIN_MS = 2000;

/** 停止收尾等待审计出口落定的上限；到期时未写出的行随报告交出（可能丢失）。 */
const AUDIT_FLUSH_WAIT_MS = 1000;

/**
 * 调查残留的复核窗口与追踪时限（design §7.4）：窗口沿用停止预算（250 毫秒间隔、5 秒上限，约 20 次），
 * 窗口内 `residual`／`unconfirmed` 继续占用原执行位；窗口耗尽后归还位并计入未知残留，
 * 之后只在每笔新审批取得运行位时探测一次，追踪时限到期即放弃。
 */
const RESIDUAL_POLL_MS = defaultStopBudgets.residualPollMs;
const RESIDUAL_MAX_MS = defaultStopBudgets.residualMaxMs;
const RESIDUAL_TRACK_MS = defaultStopBudgets.residualTrackMs;

/**
 * 审查任务（`reviewWork`）尚未返回时人工先答的保留原因（design §7.1）：位按“退出未确认”保留，
 * 但该保留不超过审查端口的有界等待（`REVIEW_STREAM_PENDING_HOLD_MS`：模型流退出等待 `STREAM_EXIT_WAIT_MS`
 * ＋调查停止预算 `totalMs`，正是端口在 abort 后最长的自身等待）；到点后不再以该原因占位，
 * 转由模型流退出未确认与调查残留规则处理——有可等待退出路径时占位到实际退出，没有时不占位。
 */
export const REVIEW_STREAM_PENDING_HOLD_MS = STREAM_EXIT_WAIT_MS + defaultStopBudgets.totalMs;

const HUMAN_KINDS = Object.freeze(['human-allow', 'human-deny']);
const REVIEW_KINDS = Object.freeze(['model-allow', 'model-deny', 'timeout', 'failure', 'permission-target']);

/** 安全取数。 */
const safe = (fn, fallback = undefined) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/**
 * 参数摘要：只取命令文本与键名，不复制全文（design §8.4）。
 *
 * 这里不裁剪命令文本（ISS-668）：记录出口先按出口规则处理敏感内容，再按显示长度裁剪。
 * 若在这里先截断，跨越截断点的敏感值只剩前半段，出口规则就匹配不到，默认摘要与磁盘记录
 * 都会留下原文片段。
 * @param {unknown} args - 工具参数。
 * @returns {string|undefined}
 */
export function argsSummaryOf(args) {
  if (args === null || typeof args !== 'object') return typeof args === 'string' ? args : undefined;
  const command = typeof args.command === 'string' ? args.command : typeof args.cmd === 'string' ? args.cmd : '';
  const keys = Object.keys(args).slice(0, 16).join(',');
  return command ? `${command} [${keys}]` : `[${keys}]`;
}

/** 来源标注：未提供就是未提供，不从结果倒推。 */
const sourceText = (value) => (typeof value === 'string' && value.length > 0 ? value : 'not-provided');

/** 审查尝试次数：W5 返回逐次明细数组，旧端口返回数字；两者都如实换算为次数。 */
const attemptsOf = (verdict) => (Array.isArray(verdict?.attempts)
  ? verdict.attempts.length
  : Number.isSafeInteger(verdict?.attempts) ? verdict.attempts : undefined);

/**
 * 请求进入时生效配置里的模型侧语言（`language.agent`，默认 `en`）。审查端口的超时／排队／装配／故障原因、
 * 通知与审查提示都按它取词，不读发送时的实时配置：一次申请中途改语言不改变本条请求的任何文案
 * （需求 §6.4.6「使用请求进入时的 language.agent」）。
 * @param {object} [cfg] - 请求进入时的配置快照（`job.cfg`）。
 * @returns {'zh' | 'en'}
 */
const agentLanguageOf = (cfg) => (cfg?.language?.agent === 'zh' ? 'zh' : 'en');

/**
 * 装配环节预算耗尽的审查结论（需求 §4.2）。`whileQueued` 为真说明预算实际是在排队期间耗尽的，按装配环节超时
 * 结算并说明发生在排队；入队前已耗尽、或未排队就取得执行位时只说装配前已耗尽，不提排队。
 * @param {'zh' | 'en'} language - 请求进入时的 `language.agent`；原因文案与结论外框同语。
 * @param {boolean} whileQueued - 预算是否在排队期间耗尽。
 * @param {object} [extra] - 附加字段（如排队等待时长）。
 * @returns {{kind: 'timeout', reason: string, failureCategory: 'assemble-timeout', stage: 'assembling', attempts: 0, occurredWhileQueued?: true}}
 */
const assembleTimeoutVerdict = (language, whileQueued, extra = {}) => (whileQueued
  ? { kind: 'timeout', reason: decisionText(language, 'assemble-timeout-queued'), failureCategory: 'assemble-timeout', stage: 'assembling', attempts: 0, occurredWhileQueued: true, ...extra }
  : { kind: 'timeout', reason: decisionText(language, 'assemble-timeout-before-queue'), failureCategory: 'assemble-timeout', stage: 'assembling', attempts: 0, expiredBeforeQueue: true, ...extra });

/**
 * 建立运行时。
 * @param {object} deps
 * @param {{read: Function}} deps.config - 配置读取门（`createConfigGate`）。
 * @param {Record<string, () => unknown>} [deps.services] - 宿主服务读取器。
 * @param {object} deps.lifecycle - 生命周期句柄。
 * @param {(binding: object, ctx: {cfg: object, signal: AbortSignal, deadlineAt?: number, remainingMs?: number, approvalId?: string, route?: object, language?: string}) => Promise<object>} [deps.review] - W5 审查端口。
 * @param {(binding: object, ctx: {cfg: object, signal: AbortSignal}) => Promise<object|undefined>} [deps.assemble] - W2 材料装配端口（取得运行位后调用）。
 * @param {(binding: object, cfg: object, ctx: {signal: AbortSignal}) => Promise<object|undefined>|object|undefined} [deps.resolveRoute] - W5 路由快照端口：`{provider, model, effort, layer, fallbackReason}`。
 *   `ctx.signal` 在审查预算到点或原请求取消时中止，端口应把它传给宿主的目录读取；结果迟到时运行时不再使用。
 * @param {(agent: object, text: string) => void|Promise<void>} [deps.deliver] - 通知投递（`agent.inject`）。
 * @param {(text: string, patterns: string[]) => Promise<string>|string} [deps.redact] - 出口敏感内容处理（隔离实现由装配方注入）。
 * @param {(agent: object, info: object) => unknown} [deps.registerIdentity] - H4 身份登记端口（透传 gate）。
 * @param {string} [deps.recordsDir] - 记录目录；缺省不建存储（两个 trace 端点返回 `failed` 且 `readState: 'unreadable'`）。
 * @param {object} [deps.fs] - 记录存储的文件系统注入。
 * @param {(sessionId: string) => boolean} [deps.isSessionLive] - 清扫时判断会话是否仍存活。
 * @param {(pid: number) => boolean} [deps.isPidAlive]
 * @param {(line: string) => void} [deps.writeAudit] - 审计落点（缺省 stderr）。
 * @param {{warn: Function}} [deps.log]
 * @param {() => number} [deps.now] - 墙钟。
 * @param {() => number} [deps.monotonicNow] - 单调时钟。
 * @param {Function} [deps.setTimeout]
 * @param {Function} [deps.clearTimeout]
 * @param {Function} [deps.createGate] - 测试注入。
 * @returns {object} 运行时句柄。
 */
export function createRuntime(deps = {}) {
  const config = deps.config;
  const lifecycle = deps.lifecycle;
  const now = deps.now ?? Date.now;
  const mono = deps.monotonicNow ?? monotonicNowMs;
  const log = deps.log ?? { warn: () => {} };
  const gateFactory = deps.createGate ?? createGate;
  const schedule = deps.setTimeout ?? globalThis.setTimeout;
  const cancelTimer = deps.clearTimeout ?? globalThis.clearTimeout;
  /** 未知残留存活探测的 `kill(pid, 0)` 实现（测试注入；缺省 Node `process.kill`），不启动子进程。 */
  const probeKill = deps.kill ?? ((pid, sig) => process.kill(pid, sig));
  const readCfg = () => safe(() => config?.read(), undefined) ?? { ok: false };

  // ── 出口：审计、记录、通知 ────────────────────────────────────────────────
  const redactOutlet = typeof deps.redact === 'function' ? deps.redact : undefined;
  /** 出口处理：按消费时点的规则清单处理文本；失败时返回占位。 */
  const redactText = async (text) => {
    if (typeof redactOutlet !== 'function') return text;
    const read = readCfg();
    const patterns = read.ok && Array.isArray(read.cfg?.context?.redactPatterns) ? read.cfg.context.redactPatterns : [];
    if (patterns.length === 0) return text;
    const value = await redactOutlet(text, patterns);
    return typeof value === 'string' ? value : '[redaction-unavailable]';
  };

  const audit = createAuditSink({
    settings: () => {
      const read = readCfg();
      const cfg = read.ok ? read.cfg : {};
      return {
        enabled: cfg.audit?.enabled,
        includePrompt: cfg.audit?.includePrompt,
        includeRaw: cfg.audit?.includeRaw,
        maxLineBytes: cfg.audit?.maxLineBytes,
        redactPatterns: cfg.context?.redactPatterns,
        auditEverySkip: cfg.trigger?.auditEverySkip,
      };
    },
    write: deps.writeAudit,
    redact: redactOutlet,
    now,
  });

  const store = deps.recordsDir
    ? createTraceStore({
        dir: deps.recordsDir,
        fs: deps.fs,
        now,
        isSessionLive: deps.isSessionLive,
        isPidAlive: deps.isPidAlive,
        redact: redactText,
        onDegrade: (event) => audit.record({ phase: 'error', sid: event.sessionId, action: 'store-degraded', reason: `${event.degraded}: ${event.reason ?? ''}` }),
        // 延迟清扫与闲后重查经运行时同一套计时器：测试用可控时钟驱动，生产用宿主全局计时器。
        setTimeout: schedule,
        clearTimeout: cancelTimer,
        // 每轮清扫前按当前配置刷新磁盘保留参数（design §9.2「清扫时生效」）。
        beforeSweep: refreshRetention,
      })
    : undefined;

  /** 安装/迁移状态端口（W7 RPC）：读取与一次性接受都在 `lib/runtime/install-state.js`，此处只转发。 */
  const installState = deps.installState;

  const notifier = createNotifier({
    settings: () => {
      const read = readCfg();
      const cfg = read.ok ? read.cfg : {};
      return { inject: cfg.ui?.inject, injectMaxBytes: cfg.ui?.injectMaxBytes, language: cfg.language?.agent, redactPatterns: cfg.context?.redactPatterns };
    },
    redact: redactOutlet,
    deliver: deps.deliver,
    onResult: (info) => audit.record({ phase: 'notice', id: info.approvalId, inject: info.result === 'sent' || info.result === 'redact-failed-partial' ? 'yes' : 'no', reason: info.result }),
    now,
  });

  const scheduler = createScheduler({ now: mono, setTimeout: deps.setTimeout, clearTimeout: deps.clearTimeout });
  const human = createHumanChannel({ now: mono, wallNow: now, setTimeout: deps.setTimeout, clearTimeout: deps.clearTimeout });

  /** 按生效配置重算容量与记录参数（设置保存后调用；每次请求进入时也会重算容量）。 */
  function reconfigure() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    const concurrency = cfg.concurrency ?? {};
    scheduler.update({ max: concurrency.max, perSession: concurrency.perSession, models: concurrency.models, queueMax: concurrency.queueMax });
    store?.reconfigure({
      capture: cfg.ui?.trace?.capture,
      maxRecords: cfg.ui?.trace?.maxRecords,
      maxBytes: cfg.ui?.trace?.maxBytes,
      diskKeepSessions: cfg.ui?.trace?.diskKeepSessions,
      diskMaxBytes: cfg.ui?.trace?.diskMaxBytes,
      redact: redactText,
    });
  }

  /**
   * 读取前按当前配置重算读取类参数（design §9.2：`maxRecords`／`maxBytes` 读取时生效），设置页保存后不经
   * `reconfigure()` 也对下一次列表与详情读取生效。只重算这两项：采集档按请求进入时的快照落在行上（design §9.1），
   * 不随读取改变；磁盘保留参数由 `refreshRetention` 在每轮清扫前刷新。读取记录不是清扫的触发点，这里不安排清扫（相关缺陷）。
   */
  function refreshReadPlan() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    store?.setReadLimits({ maxRecords: cfg.ui?.trace?.maxRecords, maxBytes: cfg.ui?.trace?.maxBytes });
  }

  /**
   * 清扫开始前按当前配置刷新磁盘保留参数（design §9.2：`diskKeepSessions`／`diskMaxBytes` 清扫时生效）。
   * 设置页保存不经过 `reconfigure()`：没有这一步，存储会一直按启动时的保留值清扫——用户把维度改回 `0`
   * 停止清扫后，下一次清扫仍按旧值删除记录（相关缺陷）。只刷新参数、不安排清扫，由调用它的那轮清扫接着判断。
   */
  function refreshRetention() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    store?.setRetention({ diskKeepSessions: cfg.ui?.trace?.diskKeepSessions, diskMaxBytes: cfg.ui?.trace?.diskMaxBytes });
  }

  /**
   * 设置保存只改了磁盘保留参数时调用（宿主对 volatile 字段原地更新、不重启插件，经 `loader/volatile-update` 通知，由入口接线）：
   * 按当前配置刷新两个保留维度并安排一次延迟清扫（design §8.5「设置保存后重新检查」）。启动时 0/0 不安排清扫，用户之后
   * 打开保留，没有这一步就要等下一次写入、会话结束或停止才收敛（相关缺陷）。删除仍由延迟清扫按保护规则执行：这里不立即
   * 清扫，也不碰读取类参数与采集档（它们按请求进入时的快照或读取时生效）。
   */
  function onRetentionChanged() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    store?.reconfigure({ diskKeepSessions: cfg.ui?.trace?.diskKeepSessions, diskMaxBytes: cfg.ui?.trace?.diskMaxBytes });
  }

  /**
   * 设置保存只改了并发容量三维时调用（宿主对 volatile 字段原地更新、不重启插件，经 `loader/volatile-update` 通知，
   * 由入口接线）：按当前配置重算全局、单会话与模型路由容量，并让调度器立刻重查队列（design §7.4「放宽容量后主动
   * 唤醒队列」；ISS-614）。只更新这三项容量：不重配记录参数、不安排清扫，也不改动队列容量与在途审查的计时——
   * 调度器的 `update()` 只启动此刻能启动的等待者，收紧容量不抢占、不中断在途审查。
   */
  function onConcurrencyChanged() {
    const read = readCfg();
    const cfg = read.ok ? read.cfg : {};
    const concurrency = cfg.concurrency ?? {};
    scheduler.update({ max: concurrency.max, perSession: concurrency.perSession, models: concurrency.models });
  }

  // ── 在途结算后工作（通知、记录）与请求登记 ────────────────────────────────
  /** @type {Set<Promise>} */
  const extras = new Set();
  /** 登记一项结算后工作：永不 reject；停用时由生命周期等待。 */
  function track(promise) {
    const wrapped = Promise.resolve(promise).catch(() => undefined);
    extras.add(wrapped);
    wrapped.then(() => extras.delete(wrapped));
    lifecycle.enter(wrapped);
    return wrapped;
  }
  /** 等待所有登记工作落定；测试与收尾用。 */
  async function idle() {
    while (extras.size > 0) await Promise.all([...extras]);
  }

  /** 有界等待：`promise` 先落定返回 `true`，到点返回 `false`；到点不取消 promise 本身。 */
  async function settlesWithin(promise, ms) {
    if (!(ms > 0)) return false;
    let timer;
    const bounded = new Promise((resolve) => {
      timer = schedule(() => resolve(false), ms);
      timer.unref?.();
    });
    try {
      return await Promise.race([Promise.resolve(promise).then(() => true, () => true), bounded]);
    } finally {
      cancelTimer(timer);
    }
  }

  /**
   * 在 `ms` 内排空登记工作（ISS-621）：等待期间新登记的工作也一并等待；到期返回 `drained=false` 与仍在途的数量，
   * 不无限等待——记录写入、通知或清扫卡住时，停用与重载仍能返回并如实报告残留。
   * @param {number} ms
   * @returns {Promise<{drained: boolean, pendingExtras: number}>}
   */
  async function drainExtrasWithin(ms) {
    const deadline = mono() + ms;
    for (;;) {
      const pending = [...extras];
      if (pending.length === 0) return { drained: true, pendingExtras: 0 };
      const left = deadline - mono();
      if (left <= 0) return { drained: false, pendingExtras: extras.size };
      await settlesWithin(Promise.allSettled(pending), left);
    }
  }

  /** @type {Map<string, object[]>} 会话 id → 尚未被端口认领的请求登记（先进先出）。 */
  const unclaimedBySession = new Map();
  /**
   * 审批 id → 已认领登记。gate 会依次调用审查端口与人工转交端口；两个端口必须拿到同一登记
   * （同一时间线、同一卡片、同一代理），不能在第二次调用时另建一份。
   * @type {Map<string, object>}
   */
  const claimedJobs = new Map();
  /** @type {Set<object>} 在途登记。 */
  const jobs = new Set();

  const sessionKeyOf = (binding) => (typeof binding?.sessionId === 'string' && binding.sessionId.length > 0 ? binding.sessionId : typeof binding?.sessionInfo?.id === 'string' ? binding.sessionInfo.id : '');

  /**
   * 端口首次调用时认领请求登记：优先 callId 精确匹配，否则按会话先进先出。
   * 没有登记时建一个没有代理的登记（通知按代理不可用记录）。
   */
  const claimJob = (binding) => {
    const approvalId = typeof binding?.approvalId === 'string' && binding.approvalId.length > 0 ? binding.approvalId : undefined;
    // 同一审批的多个端口（审查 → 人工转交）复用第一次认领的登记；否则第二次会丢失时间线、
    // 卡片与发起代理，人工待决便无法出现（设计 §7.2）。
    if (approvalId !== undefined) {
      const claimed = claimedJobs.get(approvalId);
      if (claimed !== undefined) {
        claimed.binding = binding;
        return claimed;
      }
    }
    const sessionId = sessionKeyOf(binding);
    const callId = typeof binding?.callId === 'string' && binding.callId.length > 0 ? binding.callId : undefined;
    const list = unclaimedBySession.get(sessionId) ?? [];
    let index = callId === undefined ? 0 : list.findIndex((job) => job.callId === callId);
    if (index < 0) index = 0;
    let job = list[index];
    if (job !== undefined) {
      list.splice(index, 1);
      if (list.length === 0) unclaimedBySession.delete(sessionId);
    } else {
      const read = readCfg();
      job = { agent: undefined, callId, sessionId, cfg: read.ok ? read.cfg : {}, t0Mono: mono(), t0Wall: now(), claimed: false, timeline: undefined };
      jobs.add(job);
    }
    job.claimed = true;
    job.approvalId = approvalId;
    if (approvalId !== undefined) claimedJobs.set(approvalId, job);
    job.binding = binding;
    if (binding !== null && typeof binding === 'object') {
      if (binding.requester === undefined) binding.requester = job.agent;
      if (binding.ceiling === undefined) binding.ceiling = job.cfg?.allowEscalationTo;
    }
    return job;
  };

  const ensureTimeline = (job) => {
    if (job.timeline === undefined) job.timeline = createTimeline({ now: mono, queueCountsTowardReview: job.cfg?.concurrency?.queueCountsTowardReview === true, t0: job.t0Mono });
    return job.timeline;
  };

  // ── 残留模型流与执行位（design §7.4、§8.4、§13.3；ISS-599） ────────────────
  /**
   * 已结算但模型流未确认退出的请求登记。它的全局位、会话位与路由位继续占用：结果产生不等于工作退出，
   * 位只在流实际退出后归还；宿主/插件停止时尽力收尾，仍无结局的随残留报告交出（不写成已清理）。
   * @type {Set<object>}
   */
  const residualStreams = new Set();

  /**
   * 未知残留计数（design §7.4）：复核窗口耗尽后仍未确认退出的调查项，`status` 为 `residual` 或 `unconfirmed`。
   * 计数达到 `UNCONFIRMED_RESIDUAL_MAX` 时新的 `process_list` 被拒；确认全部 PID 消失或追踪到期即移出。
   * 它只是一个有界的状态，不占执行位——窗口耗尽的项不得继续挡住无关正常审批。
   * @type {Set<object>}
   */
  const unknownResiduals = new Set();

  /**
   * 从审查端口的结论里取模型流退出结局。`unconfirmed` 时把剩余退出 promise 交给残留登记；
   * 已确认（returned/completed）或报错（rejected）的退出只记录，不占位。
   * @param {object} job
   * @param {object | undefined} verdict
   */
  const captureStreamExit = (job, verdict) => {
    const exit = verdict?.streamExit;
    if (exit === null || exit === undefined || typeof exit !== 'object' || typeof exit.status !== 'string') return;
    const wait = verdict.streamExitWait;
    job.streamExit = {
      status: exit.status,
      ...(typeof exit.waitedMs === 'number' && Number.isFinite(exit.waitedMs) ? { waitedMs: Math.max(0, Math.round(exit.waitedMs)) } : {}),
      ...(exit.error === undefined ? {} : { error: String(exit.error?.message ?? exit.error) }),
      wait: typeof wait?.then === 'function' ? wait : undefined,
    };
  };

  /**
   * 从审查端口的结论里取调查子进程的未确认残留（ISS-629）。`localResidualWaits` 只存在于终态返回值，
   * 不写入记录 meta；运行时据此在结算后继续占用执行位，直到残留实际退出或插件停止。
   * @param {object} job
   * @param {object | undefined} verdict
   */
  const captureInvestigationResiduals = (job, verdict) => {
    const waits = Array.isArray(verdict?.localResidualWaits) ? verdict.localResidualWaits : [];
    job.investigationResiduals = waits.filter((item) => typeof item?.wait?.then === 'function');
  };

  /**
   * 记录的 `streamExit` 字段（design §8.4）：模型流已确认退出（returned/completed/rejected）不写；
   * 只有未确认退出记 `unconfirmed` 与当时的等待时长，其后实际退出由 `exited-late` 更新行覆盖。
   */
  const streamExitOf = (job) => {
    if (job.streamExit === undefined || job.streamExit.status !== 'unconfirmed') return undefined;
    return {
      status: 'unconfirmed',
      ...(job.streamExit.waitedMs === undefined ? {} : { waitedMs: job.streamExit.waitedMs }),
      ...(job.streamExit.error === undefined ? {} : { error: job.streamExit.error }),
    };
  };

  /**
   * 残留报告条目：类型、状态、等待时长与退出路径；不把未确认写成已清理。
   * 调查残留按三态如实报告：`exited-late`／`residual`／`unconfirmed`，追踪到期的条目保持 `unconfirmed`
   * 并带 `tracking: 'expired'`（design §7.4）；`checks` 是已复核次数，`slotReleased` 是位是否已归还
   * （所有占位残留都带：`review-stream-pending` 的人工先答占位归还位时同样如实报告）。
   */
  const residualEntryOf = (record) => {
    const investigation = record.kind === 'investigation';
    const status = investigation ? record.status : (record.released === true ? 'exited-late' : 'unconfirmed');
    return {
      kind: record.kind ?? 'stream',
      approvalId: record.approvalId,
      sessionId: record.sessionId,
      ...(record.tool === undefined ? {} : { tool: record.tool }),
      status,
      ...(record.tracking === undefined ? {} : { tracking: record.tracking }),
      ...(record.reason === undefined ? {} : { reason: record.reason }),
      ...(record.method === undefined ? {} : { method: record.method }),
      ...(record.direct === undefined ? {} : { direct: record.direct }),
      ...(record.descendants === undefined ? {} : { descendants: record.descendants }),
      ...(record.outcome === undefined ? {} : { outcome: record.outcome }),
      ...(Array.isArray(record.pids) && record.pids.length > 0 ? { pids: record.pids } : {}),
      waitedMs: record.waitedMs,
      ...(record.exitPath === undefined ? {} : { exitPath: record.exitPath }),
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(investigation ? { checks: record.checks ?? 0 } : {}),
      slotReleased: record.holdsSlot !== true,
    };
  };

  /** 退出后追加同一 `reviewId+kind` 的 `exited-late` 更新行（design §8.4），读取以最新行为准。 */
  const updateResidualRows = (job, streamExit) => {
    if (store === undefined || !Array.isArray(job.recordRows)) return Promise.resolve();
    return Promise.all(job.recordRows.map((row) => track(store.record({ ...row, streamExit, update: true }))));
  };

  /**
   * 调查残留状态变化后的更新行：只更新调查摘要的停止记录，不改审批结论。
   * 详情按 `tool`／`direct`／`descendants` 与登记时相同的条目匹配，写入三态 `status`、追踪到期标记
   * `tracking`、已复核次数 `checks` 与 `slotReleased`；汇总的 `unconfirmed`／`residual` 按详情重算。
   * @param {object} job
   * @param {object} record - 残留登记
   * @param {{status: string, tracking?: string, checks?: number, slotReleased: boolean, waitedMs?: number}} change
   */
  const updateInvestigationRows = (job, record, change) => {
    if (store === undefined || !Array.isArray(job.recordRows)) return Promise.resolve();
    const investigation = job.reviewVerdict?.investigation;
    if (investigation?.stop === undefined) return Promise.resolve();
    const details = Array.isArray(investigation.stop.details)
      ? investigation.stop.details.map((detail) => {
        const same = detail?.tool === record.tool && detail?.direct === record.direct && detail?.descendants === record.descendants;
        if (!same) return detail;
        const next = { ...detail, status: change.status, checks: change.checks ?? record.checks ?? 0, slotReleased: change.slotReleased };
        if (change.waitedMs !== undefined) next.waitedMs = change.waitedMs;
        if (change.tracking !== undefined) next.tracking = change.tracking; else delete next.tracking;
        return next;
      })
      : undefined;
    const list = details ?? [];
    const unconfirmed = list.filter((detail) => detail?.status !== 'exited-late').length;
    const residual = list.filter((detail) => detail?.status === 'residual').length;
    const next = {
      ...investigation,
      stop: {
        ...investigation.stop,
        unconfirmed,
        residual,
        ...(details === undefined ? {} : { details }),
      },
    };
    return Promise.all(job.recordRows.map((row) => track(store.record({ ...row, investigation: next, update: true }))));
  };

  /** 归还执行位（幂等）；只在流实际退出、或停止时把仍无结局的残留交出后调用。 */
  const releaseJobSlot = (job) => {
    job.holdSlot = false;
    try {
      job.slot?.release?.();
    } catch {
      // 释放失败不影响已返回的结果。
    }
  };

  /**
   * 一条占位残留不再占位：同一请求没有其它占位残留时归还执行位。不从 `residualStreams` 删除登记——
   * 窗口耗尽的调查残留归还位后仍需留在登记里供停用报告与后续探测，实际退出／停止收尾时才移除。
   */
  const releaseResidualRecord = (job, record) => {
    if (record.holdsSlot !== true) return;
    record.holdsSlot = false;
    if (![...residualStreams].some((item) => item !== record && item.job === job && item.holdsSlot === true)) releaseJobSlot(job);
  };

  /** 残留收尾：实际退出后补记更新行并归还执行位；`undefined` 表示退出路径本身无法确认。 */
  const finishResidual = (job, record, streamExit) => {
    if (record.stopped === true) {
      residualStreams.delete(record);
      record.finished = Promise.resolve();
      return record.finished;
    }
    if (streamExit === undefined) {
      record.exitPath = record.exitPath ?? 'unconfirmed';
      releaseResidualRecord(job, record);
      residualStreams.delete(record);
      record.finished = Promise.resolve();
      return record.finished;
    }
    record.status = 'exited-late';
    record.released = true;
    if (record.kind === 'investigation') {
      record.waitedMs = typeof streamExit.waitedMs === 'number' ? streamExit.waitedMs : record.waitedMs;
      cancelResidualTracking(record);
      releaseResidualRecord(job, record);
      residualStreams.delete(record);
      unknownResiduals.delete(record);
      record.finished = updateInvestigationRows(job, record, { status: 'exited-late', slotReleased: true, waitedMs: record.waitedMs }).then(() => undefined, () => undefined);
      return record.finished;
    }
    job.streamExit = { ...job.streamExit, ...streamExit, wait: undefined };
    // 位只等模型流实际退出：退出已确认就归还执行位；更新记录异步补写，停顿在记录出口时不倒拖占位。
    releaseResidualRecord(job, record);
    residualStreams.delete(record);
    record.finished = updateResidualRows(job, streamExit).then(() => undefined, () => undefined);
    return record.finished;
  };

  /**
   * 结算后按 streamExit 决定是否保留执行位（design §7.4）：未确认退出且仍有可等待的退出 promise 时
   * 占用三维执行位，注册残留并在实际退出后追加更新行、归还；没有退出路径时不能为等一个永不出现的结局
   * 永久占位——如实登记后按正常路径归还。
   * `options.hold=false`：审查任务在 `review-stream-pending` 保留上界之后才返回，位已归还，只登记不占位。
   * @param {object} job
   * @param {{hold?: boolean}} [options]
   */
  const holdStreamResidualSlot = (job, options = {}) => {
    if (job.residual !== undefined) return;
    const stream = job.streamExit;
    if (stream === undefined || stream.status !== 'unconfirmed') return;
    const record = {
      job,
      approvalId: job.approvalId,
      sessionId: sessionKeyOf(job.binding) || job.binding?.sessionInfo?.id,
      waitedMs: typeof stream.waitedMs === 'number' ? stream.waitedMs : 0,
      status: 'unconfirmed',
      at: now(),
    };
    job.residual = record;
    const canHold = typeof stream.wait?.then === 'function' && options?.hold !== false;
    if (!canHold) {
      record.exitPath = 'unavailable';
      // 退出路径不可等待（或保留上界已过、位已归还）：登记进残留报告，但执行位不再占用
      // （不为等一个永不到来的结局永久占位，也不在上界后重新占位）。仍有退出路径时实际退出后补记更新行。
      residualStreams.add(record);
      audit.record({
        phase: 'review',
        sid: record.sessionId,
        id: record.approvalId ?? '-',
        callId: job.binding?.callId,
        tool: job.binding?.toolName,
        stage: job.timeline?.stage,
        action: 'stream-exit-unconfirmed',
        reason: options?.hold === false
          ? `模型流未确认退出（wait ${record.waitedMs}ms）；审查任务在保留上界后返回，不重新占执行位`
          : `模型流未确认退出且没有可等待的退出路径（wait ${record.waitedMs}ms）；不占执行位`,
      });
      return;
    }
    job.holdSlot = true;
    record.wait = stream.wait;
    record.holdsSlot = true;
    residualStreams.add(record);
    audit.record({
      phase: 'review',
      sid: record.sessionId,
      id: record.approvalId ?? '-',
      callId: job.binding?.callId,
      tool: job.binding?.toolName,
      stage: job.timeline?.stage,
      action: 'stream-exit-unconfirmed',
      reason: `模型流未确认退出（wait ${record.waitedMs}ms）；执行位保留到流实际退出`,
    });
    // 人工先答后结算先于审查任务返回时，结算行写入时还不知道模型流是否退出（行上没有 streamExit）：
    // 此时补一条更新行记 `unconfirmed` 与等待时长（design §8.4），其后实际退出仍由 exited-late 更新行覆盖。
    // 正常路径下结算行已带 unconfirmed，不重复写。
    if (Array.isArray(job.recordRows) && job.recordRows.length > 0 && !job.recordRows.some((row) => row?.streamExit !== undefined)) {
      track(updateResidualRows(job, { status: 'unconfirmed', waitedMs: record.waitedMs }));
    }
    Promise.resolve(stream.wait).then((outcome) => {
      const late = outcome !== null && typeof outcome === 'object' ? outcome : { status: 'unconfirmed' };
      if (late.status === 'unconfirmed') {
        record.exitPath = 'unconfirmed';
        audit.record({
          phase: 'review',
          sid: record.sessionId,
          id: record.approvalId ?? '-',
          callId: job.binding?.callId,
          tool: job.binding?.toolName,
          stage: job.timeline?.stage,
          action: 'stream-exit-unconfirmed',
          reason: '退出路径本身无法确认；如实报告，不写成已清理',
        });
        finishResidual(job, record, undefined);
        return;
      }
      const waitedMs = typeof late.waitedMs === 'number' && Number.isFinite(late.waitedMs) ? Math.max(0, Math.round(late.waitedMs)) : record.waitedMs;
      record.waitedMs = waitedMs;
      audit.record({
        phase: 'review',
        sid: record.sessionId,
        id: record.approvalId ?? '-',
        callId: job.binding?.callId,
        tool: job.binding?.toolName,
        stage: job.timeline?.stage,
        action: 'stream-exited-late',
        reason: `模型流在未确认后实际退出（总等待 ${waitedMs}ms）；执行位归还`,
      });
      finishResidual(job, record, {
        status: 'exited-late',
        waitedMs,
        ...(late.error === undefined ? {} : { error: String(late.error?.message ?? late.error) }),
      });
    }, (error) => {
      const message = String(error?.message ?? error);
      record.error = message;
      record.exitPath = 'failed';
      audit.record({
        phase: 'review',
        sid: record.sessionId,
        id: record.approvalId ?? '-',
        callId: job.binding?.callId,
        tool: job.binding?.toolName,
        stage: job.timeline?.stage,
        action: 'stream-exited-late',
        reason: `模型流退出路径报错：${message}`,
      });
      finishResidual(job, record, { status: 'exited-late', waitedMs: record.waitedMs, error: message });
    });
  };

  /** 审计一条调查残留事件（三态与追踪到期共用同一字段集）。 */
  const auditInvestigation = (job, record, action, reason) => {
    audit.record({
      phase: 'review',
      sid: record.sessionId,
      id: record.approvalId ?? '-',
      callId: job.binding?.callId,
      tool: job.binding?.toolName,
      stage: job.timeline?.stage,
      action,
      reason,
    });
  };

  /** 毫秒取整；非有限值保留原值。 */
  const msOf = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : fallback);

  /**
   * 窗口耗尽后把一项调查残留计入未知残留计数：归还执行位、保留登记供停用报告，并登记追踪到期计时。
   * 没有可核 PID 集合的项不做存活探测（空集合对“全部消失”恒真），保持 `unconfirmed` 直到追踪时限到期。
   */
  const admitUnknownResidual = (job, record, status, reason) => {
    record.status = status;
    record.exitPath = record.exitPath ?? (status === 'residual' ? 'still-running' : 'unconfirmed');
    releaseResidualRecord(job, record);
    unknownResiduals.add(record);
    auditInvestigation(job, record, 'investigation-exit-unconfirmed', reason);
    // 追踪时限自登记起算：到期仍不能确认退出就放弃追踪（见 expireResidualTracking）。
    if (record.trackTimer === undefined) {
      record.trackTimer = schedule(() => expireResidualTracking(job, record), RESIDUAL_TRACK_MS);
      record.trackTimer.unref?.();
    }
    record.finished = updateInvestigationRows(job, record, {
      status,
      slotReleased: true,
      waitedMs: record.waitedMs,
    }).then(() => undefined, () => undefined);
  };

  /** 一条调查残留离开追踪：取消追踪到期计时器；停止收尾时同样调用，不留悬挂计时器。 */
  const cancelResidualTracking = (record) => {
    if (record?.trackTimer !== undefined) {
      cancelTimer(record.trackTimer);
      record.trackTimer = undefined;
    }
  };

  /** 追踪时限到期：放弃追踪，不是确认退出——保持 `unconfirmed`，另记 `tracking: 'expired'`，移出计数、停止探测。 */
  const expireResidualTracking = (job, record) => {
    record.trackTimer = undefined;
    if (record.tracking === 'expired' || record.released === true) return;
    record.tracking = 'expired';
    record.status = 'unconfirmed';
    unknownResiduals.delete(record);
    auditInvestigation(job, record, 'investigation-exit-unconfirmed', `调查残留追踪到期（${record.tool}，${RESIDUAL_TRACK_MS}ms）：已停止追踪，仍未确认退出`);
    record.finished = updateInvestigationRows(job, record, { status: 'unconfirmed', tracking: 'expired', slotReleased: true }).then(() => undefined, () => undefined);
  };

  /**
   * 未知残留的存活探测（design §7.4）：每笔新审批取得运行位时对计数内的项各探测一次，只用
   * `process.kill(pid, 0)`，不启动子进程、不比对启动时间。全部 PID 探测为不存在即追加 `exited-late`
   * 更新行并移出计数；探测为存在（含 Windows `EPERM`）保持原状；无法核实按原状，不按存活也不按退出。
   * 没有 PID 集合的项不参与探测。
   */
  const probeUnknownResiduals = () => {
    for (const record of [...unknownResiduals]) {
      if (record.tracking === 'expired' || record.released === true || record.job?.recordRows === undefined) {
        cancelResidualTracking(record);
        unknownResiduals.delete(record);
        continue;
      }
      const probe = probePids(record.pids, probeKill);
      if (probe !== 'gone') continue;
      record.status = 'exited-late';
      record.released = true;
      unknownResiduals.delete(record);
      residualStreams.delete(record);
      cancelResidualTracking(record);
      auditInvestigation(record.job, record, 'investigation-exited-late', `调查子进程在未确认后实际退出（${record.tool}，追踪期探测 ${record.checks ?? 0} 次）`);
      record.finished = updateInvestigationRows(record.job, record, { status: 'exited-late', slotReleased: true }).then(() => undefined, () => undefined);
    }
  };

  /**
   * 未确认退出的调查子进程（design §4.5、§7.4、§8.4）：每项按核实结果处于三态之一。
   * - `exited-late`：停止阶段直接确认，或复核窗口内再核期间确认；
   * - `residual`：复核时进程仍存活；
   * - `unconfirmed`：无法核实（Windows 快照失败没有可核的 PID 集合、探测报错或没有退出路径）。
   *
   * `residual` 与 `unconfirmed` 都继续占用该审批原来的全局、会话与路由位，进入复核窗口
   * （`RESIDUAL_POLL_MS` 间隔、`RESIDUAL_MAX_MS` 上限）；每次复核确认退出即归还位并追加 `exited-late` 更新行。
   * 没有可等待退出路径的 `unconfirmed` 在登记时窗口即视为耗尽。窗口耗尽时两者都归还位并计入未知残留计数
   * （`unknownResiduals`），之后由 `probeUnknownResiduals` 在每笔新审批取得运行位时探测，
   * 由 `RESIDUAL_TRACK_MS` 追踪时限截止。已结算的结果不因残留改写。
   * `options.hold=false`：审查任务在 `review-stream-pending` 保留上界之后才返回，位已归还，残留只登记不占位。
   * @param {object} job
   * @param {{hold?: boolean}} [options]
   */
  const holdInvestigationResiduals = (job, options = {}) => {
    const waits = Array.isArray(job.investigationResiduals) ? job.investigationResiduals : [];
    for (const item of waits) {
      const record = {
        kind: 'investigation',
        job,
        approvalId: job.approvalId,
        sessionId: sessionKeyOf(job.binding) || job.binding?.sessionInfo?.id,
        tool: typeof item.tool === 'string' ? item.tool : 'unknown',
        reason: typeof item.reason === 'string' ? item.reason : undefined,
        method: typeof item.method === 'string' ? item.method : undefined,
        direct: typeof item.direct === 'string' ? item.direct : undefined,
        descendants: typeof item.descendants === 'string' ? item.descendants : undefined,
        outcome: typeof item.outcome === 'string' ? item.outcome : undefined,
        pids: Array.isArray(item.pids) ? item.pids.filter((pid) => Number.isInteger(pid) && pid > 0) : undefined,
        waitedMs: msOf(item.waitedMs, 0),
        status: 'unconfirmed',
        checks: 0,
        wait: item.wait,
        at: now(),
      };
      residualStreams.add(record);
      const hasWaitPath = typeof item.wait?.then === 'function';
      if (!hasWaitPath) {
        // 没有可等待的退出路径：登记时窗口即耗尽，不为一个不会到来的结局占位。
        auditInvestigation(job, record, 'investigation-exit-unconfirmed', `调查子进程未确认退出且没有可等待的退出路径（${record.tool}）；窗口耗尽，执行位归还，计入未知残留`);
        admitUnknownResidual(job, record, 'unconfirmed', `调查子进程未确认退出且没有可等待的退出路径（${record.tool}）`);
        continue;
      }
      // 窗口内继续占位：位对应实际仍在运行的工作。保留上界已过（hold=false）时位已归还，只登记不占位。
      if (options?.hold !== false) {
        job.holdSlot = true;
        record.holdsSlot = true;
      }
      auditInvestigation(job, record, 'investigation-exit-unconfirmed', options?.hold === false
        ? `调查子进程未确认退出（${record.tool}，wait ${record.waitedMs}ms）；审查任务在保留上界后返回，执行位已归还，只登记不占位`
        : `调查子进程未确认退出（${record.tool}，wait ${record.waitedMs}ms）；执行位保留到复核窗口结束`);
      Promise.resolve(item.wait).then((outcome) => {
        const late = outcome !== null && typeof outcome === 'object' ? outcome : { status: 'unconfirmed' };
        record.checks += 1;
        record.waitedMs = msOf(late.waitedMs, record.waitedMs);
        if (late.status === 'exited-late') {
          // 复核窗口内确认退出：归还位并追加更新行。
          auditInvestigation(job, record, 'investigation-exited-late', `调查子进程在未确认后实际退出（${record.tool}，总等待 ${record.waitedMs}ms）；执行位归还`);
          finishResidual(job, record, { status: 'exited-late', waitedMs: record.waitedMs });
          return;
        }
        // 窗口耗尽仍无结局：按此刻探测结果区分仍存活与无法核实，两者都归还位并计入未知残留。
        const probe = probePids(record.pids, probeKill);
        if (probe === 'gone') {
          // 复核路径报不出结局，但 PID 已全部不存在：同样按确认退出处理。
          record.status = 'exited-late';
          record.released = true;
          auditInvestigation(job, record, 'investigation-exited-late', `调查子进程在未确认后实际退出（${record.tool}，窗口耗尽时探测全部不存在）`);
          finishResidual(job, record, { status: 'exited-late', waitedMs: record.waitedMs });
          return;
        }
        const status = probe === 'alive' ? 'residual' : 'unconfirmed';
        admitUnknownResidual(job, record, status, status === 'residual'
          ? `调查子进程在复核窗口耗尽时仍存活（${record.tool}，${record.waitedMs}ms）；执行位归还，计入未知残留`
          : `调查子进程在复核窗口耗尽后仍无法核实（${record.tool}）；执行位归还，计入未知残留`);
      }, (error) => {
        record.checks += 1;
        record.error = String(error?.message ?? error);
        record.exitPath = 'failed';
        admitUnknownResidual(job, record, 'unconfirmed', `调查子进程退出路径报错：${record.error}；执行位归还，计入未知残留`);
      });
    }
  };

/**
 * 结算后按流退出与调查残留决定是否保留执行位（design §7.4、§13.3；ISS-599、ISS-629）。
 * `hold=false` 用于审查任务在 `review-stream-pending` 保留上界之后才返回的情形：位已归还，
 * 残留只登记、不再占位（有可等待退出路径的调查项仍按复核窗口写 `exited-late`，但不重新占位）。
 * @param {object} job
 * @param {{hold?: boolean}} [options]
 */
  const holdResidualSlot = (job, options = {}) => {
    holdStreamResidualSlot(job, options);
    holdInvestigationResiduals(job, options);
  };

  /**
   * 审查任务（`reviewWork`）尚未返回时的占位（design §7.1「结算与归还运行位是两件事」）：人工有效答复
   * 到达即结算，不等模型流或调查返回；审批位按“退出未确认”保留，原因记 `review-stream-pending`。
   *
   * 保留有上界：不超过审查端口的有界等待（模型流退出等待 + 调查停止预算，`REVIEW_STREAM_PENDING_HOLD_MS`）。
   * 审查任务在界内返回：按 6.5 判定模型流退出、按 7.4 判定调查残留，把占位移交给相应的残留登记
   * （有可等待退出路径的继续占位到实际退出，没有的归还位），并记 `slotReleased`。
   * 界内未返回：保留随之结束——归还位，登记 `exitPath: 'unavailable'` 的 `unconfirmed` 残留
   * （端口已越过自身的有界等待，没有可等待的退出路径可交）；任务迟到返回后只登记残留、不重新占位。
   * 迟到的模型结果一律丢弃，不改变已提交的人工结果。
   * @param {object} job
   * @param {Promise<object>} reviewWork - 审查任务（可能迟到返回）
   * @param {object} binding
   */
  const holdReviewStreamPending = (job, reviewWork, binding) => {
    const record = {
      kind: 'stream',
      reason: 'review-stream-pending',
      job,
      approvalId: job.approvalId,
      sessionId: sessionKeyOf(job.binding) || job.binding?.sessionInfo?.id,
      waitedMs: 0,
      status: 'unconfirmed',
      at: now(),
      holdsSlot: true,
    };
    job.holdSlot = true;
    residualStreams.add(record);
    const auditPending = (action, reason) => audit.record({
      phase: 'review',
      sid: record.sessionId,
      id: record.approvalId ?? '-',
      callId: binding?.callId,
      tool: binding?.toolName,
      stage: job.timeline?.stage,
      action,
      reason,
    });
    auditPending('stream-exit-unconfirmed', `人工先答已结算，审查任务未返回（review-stream-pending）；执行位保留到任务返回或保留上界 ${REVIEW_STREAM_PENDING_HOLD_MS}ms`);
    let boundedOut = false;
    const bound = schedule(() => {
      boundedOut = true;
      if (record.released === true) return;
      // 保留上界到点：端口已越过自身的有界等待，审查任务仍未返回——保留结束，归还位并登记残留。
      // 登记保留到任务迟到返回为止，停用报告据此如实列出 exitPath unavailable 的未确认项。
      record.exitPath = 'unavailable';
      releaseResidualRecord(job, record);
      auditPending('stream-exit-unconfirmed', `审查任务在保留上界 ${REVIEW_STREAM_PENDING_HOLD_MS}ms 后仍未返回；执行位归还，残留如实登记（exitPath unavailable）`);
    }, REVIEW_STREAM_PENDING_HOLD_MS);
    bound.unref?.();
    const settleWork = (late) => {
      cancelTimer(bound);
      record.released = true;
      const hold = !boundedOut;
      // 审查任务的迟到结论只用于判定退出与残留，不改已结算的人工结果。
      if (late !== null && late !== undefined && typeof late === 'object') {
        captureStreamExit(job, late);
        captureInvestigationResiduals(job, late);
      }
      // 先登记会继续占位的残留（它们各自 holdsSlot），再让本占位离开：同一请求没有其它占位残留时才归还位。
      holdResidualSlot(job, { hold });
      releaseResidualRecord(job, record);
      residualStreams.delete(record);
      auditPending(hold ? 'stream-exited-late' : 'stream-exit-unconfirmed', hold
        ? '审查任务已返回；按模型流退出与调查残留的实际状态判定执行位归还（slotReleased）'
        : '审查任务在保留上界后迟到返回；只登记残留，不重新占位');
    };
    record.finished = Promise.resolve(reviewWork).then(settleWork, () => settleWork(undefined));
    return record;
  };

  /**
   * 停止时收尾残留流：有界等待仍在途的退出，实际退出的补记更新行并归还；仍无结局的如实报告并交出
   * （插件已停止，不再接收新请求；不把未确认写成已清理）。补记的更新行由调用方 `stop()` 按登记工作有界等待。
   * @returns {Promise<object[]>}
   */
  async function flushResidualStreams() {
    const pending = [...residualStreams];
    if (pending.length === 0) return [];
    const waits = pending.map((record) => record.finished ?? record.wait).filter((value) => typeof value?.then === 'function');
    // 没有可等待退出路径的登记不必等；仍占位的流在有界预算内等待实际退出。
    if (waits.length > 0) {
      let timer;
      const bounded = new Promise((resolve) => {
        timer = schedule(resolve, RECORD_WAIT_MS);
        timer.unref?.();
      });
      try {
        await Promise.race([Promise.allSettled(waits), bounded]);
      } finally {
        cancelTimer(timer);
      }
    }
    const report = [];
    for (const record of pending) {
      if (record.released !== true && residualStreams.has(record)) {
        // 停止后不会再有新的审批工作：如实报告仍无结局的残留并交出执行位，不写成已清理。
        record.stopped = true;
        record.exitPath = record.exitPath ?? 'stop-unconfirmed';
        residualStreams.delete(record);
        unknownResiduals.delete(record);
        cancelResidualTracking(record);
        record.holdsSlot = false;
        try {
          record.job.holdSlot = false;
          record.job?.slot?.release?.();
        } catch {
          // 停止时的释放失败不改变已交出的残留报告。
        }
      }
      report.push(residualEntryOf(record));
    }
    return report;
  }

  // 初始容量与记录参数；存储初始化与多写者检测异步进行，结果只进审计。
  reconfigure();
  if (store !== undefined) {
    track(store.init()).then((result) => {
      if (result?.ok === false) audit.record({ phase: 'error', action: 'store-init-failed', reason: result.reason });
      if (result?.multiWriter === true) audit.record({ phase: 'error', action: 'multi-writer', reason: 'another live writer holds the records dir' });
    });
  }
  lifecycle.onStop(() => {
    human.stopAll('plugin-stopped');
    scheduler.drain('cancelled');
  });

  // ── 审查端口（gate 在 screened 之后调用） ──────────────────────────────────
  /**
   * @param {object} binding
   * @param {{cfg: object, signal: AbortSignal}} ctx
   * @returns {Promise<{kind: string, reason?: string}>} `model-allow`｜`model-deny`｜`timeout`｜`failure`｜`cancelled`。
   */
  async function reviewPort(binding, ctx) {
    const job = claimJob(binding);
    const { cfg, signal } = ctx;
    // 端口自产的排队／超时／装配／故障原因按请求进入时的 `language.agent` 取两语键（ISS-513），
    // 与 gate 外框、记录理由和通知同语；用户、模型与宿主原话经 `{detail}` 原样带入，不翻译。
    const say = (key, params) => decisionText(agentLanguageOf(job.cfg), key, params);
    const concurrency = cfg.concurrency ?? {};
    const queueCounts = concurrency.queueCountsTowardReview === true;
    const reviewTimeoutMs = Number.isSafeInteger(cfg.reviewer?.timeoutMs) ? cfg.reviewer.timeoutMs : 180000;
    const timeline = ensureTimeline(job);
    if (timeline.queueCountsTowardReview !== queueCounts) job.timeline = createTimeline({ now: mono, queueCountsTowardReview: queueCounts, t0: job.t0Mono });
    job.timeline.enter('screened');
    const sessionId = sessionKeyOf(binding) || `session-${binding?.sessionInfo?.id ?? 'unknown'}`;
    const reviewDeadlineAt = queueCounts ? job.t0Mono + reviewTimeoutMs : undefined;
    const abortEarly = new AbortController();

    /**
     * 人工抢答判定（design §7.2）：人工结果折成 gate 能理解的端口类别，结算时再由
     * `job.humanResult` 还原为 `human-allow`／`human-deny`；模型未给出结论时不伪造模型结论。
     */
    const earlyVerdictOf = (answer) => {
      job.earlyAnswer = answer;
      // 人工作答即最终人工结果；结算时 `inferDecision` 据此还原 human-allow／human-deny。
      job.humanResult = answer;
      if (answer?.kind === 'human-allow') {
        job.reviewVerdict = { kind: 'model-allow', humanAnswered: true, reason: answer.note ?? '', stage: 'reviewing', human: answer };
      } else if (answer?.kind === 'human-deny') {
        job.reviewVerdict = { kind: 'model-deny', humanAnswered: true, reason: answer.note ?? '', stage: 'reviewing', human: answer };
      } else {
        job.reviewVerdict = {
          kind: 'failure',
          humanAnswered: true,
          humanClosed: answer?.kind,
          reason: say('human-answered-first', { kind: String(answer?.kind) }),
          failureCategory: 'human-answered',
          stage: 'reviewing',
          human: answer,
        };
      }
      return job.reviewVerdict;
    };

    // 审查预算为 0：立即到点，不开始模型尝试（design §6.6）。
    if (reviewTimeoutMs === 0) {
      job.reviewVerdict = { kind: 'timeout', reason: say('review-timeout-zero'), failureCategory: 'review-budget', stage: 'screened', attempts: 0 };
      return job.reviewVerdict;
    }

    // 审查中可作答卡片：主会话与分叉在审查期间显示（design §7.2）；首次出现不早于 queued。
    // 不依赖 fallback：fallback=reject 时用户仍可在审查中直接作答，使用有效人工结果并停止自动审查。
    const humanCfg = cfg.human ?? {};
    const humanTimeoutMs = Number.isSafeInteger(humanCfg.timeoutMs) ? humanCfg.timeoutMs : 300000;
    const canCard = humanFallbackAllowed(binding?.sessionInfo) && cfg.ui?.humanCardDuringReview !== false && humanTimeoutMs > 0;
    let earlyAnswer;
    /** 已兑现的人工答复（用于竞速中「槽位先到但人工已经收到」的情形）。 */
    let humanAnswer;
    job.reviewStarted = false;

    /**
     * 打开/更新审查期间的可作答卡片（design §7.2）。首次出现不早于 `queued`；已存在的登记
     * 只更新阶段与审查显示截止，不更换审批 id。
     * @param {string} stage
     * @param {{deadlineMono?: number, deadlineAt?: number}} [reviewDeadline] - 审查预算截止（design §7.5、§10.4）；
     *   排队默认不消耗审查预算时未知，取得执行位后才确定。
     */
    const openCard = (stage, reviewDeadline) => {
      if (!canCard) return;
      // 已登记（排队段已显示）时只更新阶段；新建时下面 open 以同一阶段登记。
      human.markStage(binding.approvalId, stage);
      if (earlyAnswer !== undefined) return;
      const opened = human.open({
        approvalId: binding.approvalId,
        sessionId,
        agent: job.agent,
        binding,
        t0Mono: job.t0Mono,
        t0Wall: job.t0Wall,
        timeoutMs: humanTimeoutMs,
        timeoutFrom: humanCfg.timeoutFrom ?? 'request',
        stage,
        reviewDeadlineMono: reviewDeadline?.deadlineMono,
        reviewDeadlineAt: reviewDeadline?.deadlineAt,
      });
      if (opened?.kind !== 'opened') return;
      earlyAnswer = human.awaitAnswer(binding.approvalId);
      if (earlyAnswer !== undefined) {
        job.cardDuringReview = true;
        earlyAnswer.then((value) => { humanAnswer = value; });
      }
    };

    // 排队段的审查显示截止：只有排队计入审查预算时登记即知（design §7.5）。
    const queuedReviewDeadline = queueCounts && Number.isFinite(reviewDeadlineAt) && Number.isFinite(job.t0Wall)
      ? { deadlineMono: reviewDeadlineAt, deadlineAt: job.t0Wall + reviewTimeoutMs }
      : undefined;

    /**
     * 入队前结算（ISS-616）：原请求已取消按取消结算，阶段留在 `screened`；否则是审查预算在入队前（路由解析期间）
     * 耗尽，与调度器的入队前到期同一口径（ISS-586）：阶段从 `screened` 直接到 `assembling`、不写 `queued`、不提排队。
     * 两者都不申请运行位、不启动模型工作。
     * @param {boolean} cancelled
     * @returns {object} 端口结论
     */
    const entrySettlement = (cancelled) => {
      if (cancelled) return { kind: 'cancelled', reason: say('cancelled'), stage: 'screened' };
      job.timeline.enter('assembling');
      human.endReviewPhase(binding.approvalId, 'assembling');
      return assembleTimeoutVerdict(agentLanguageOf(job.cfg), false);
    };

    // 路由快照（请求进入时绑定；调度按路由限流）。解析在入队前进行，两种排队计时下都不属于排队时间，因此受审查预算的
    // 原截止（t0 + reviewer.timeoutMs）与原请求取消约束（ISS-616）：解析挂起时按「入队前预算耗尽」结算，取消时按取消结算，
    // 两者都不进入调度、不启动模型工作；解析端口每请求最多调用一次，迟到结果丢弃，端口收到同一取消信号。
    let route;
    if (typeof deps.resolveRoute === 'function') {
      const entryLeft = job.t0Mono + reviewTimeoutMs - mono();
      if (signal.aborted === true || entryLeft <= 0) {
        job.reviewVerdict = entrySettlement(signal.aborted === true);
        return job.reviewVerdict;
      }
      const routeController = new AbortController();
      let wake = () => {};
      const woken = new Promise((resolve) => { wake = resolve; });
      const onAbort = () => {
        routeController.abort(signal.reason ?? new Error('aborted'));
        wake();
      };
      signal.addEventListener?.('abort', onAbort, { once: true });
      let routeTimedOut = false;
      const timer = schedule(() => {
        routeTimedOut = true;
        routeController.abort(new Error('review budget exhausted while resolving route'));
        wake();
      }, entryLeft);
      timer.unref?.();
      /** 端口结果：`{route}` 或 `{failed}`（抛错按解析失败）；被打断时不再读取。 */
      let outcome;
      const routeWork = Promise.resolve()
        .then(() => deps.resolveRoute(binding, cfg, { signal: routeController.signal }))
        .then((value) => { outcome = { route: value }; }, (error) => { outcome = { failed: String(error?.message ?? error) }; });
      try {
        await Promise.race([routeWork, woken]);
      } finally {
        cancelTimer(timer);
        signal.removeEventListener?.('abort', onAbort);
      }
      if (signal.aborted === true || routeTimedOut === true) {
        job.reviewVerdict = entrySettlement(signal.aborted === true);
        return job.reviewVerdict;
      }
      route = outcome?.failed === undefined ? outcome?.route : { fallbackReason: `resolve-route-failed: ${outcome.failed}` };
      if (route !== null && route !== undefined && typeof route === 'object') {
        binding.route = route;
        job.route = route;
      }
    }
    const routeKey = routeKeyOf(route);

    // 申请运行位：排队期间也能被抢答或取消。卡片在进入排队阶段（或取得运行位）后出现；没有队列名额而随即结束的
    // 请求（queueMax>0 名额占满按 queue-full，queueMax=0 不建立等待队列按 queue-timeout）也进入排队阶段——阶段、卡片与
    // 通知都按排队呈现，记录以 failureCategory 区分“队列已满”与排队超时。
    const queueSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, abortEarly.signal].filter((item) => item !== undefined)) : signal;
    const slotPromise = scheduler.acquire({
      sessionId,
      route: routeKey,
      signal: queueSignal,
      queueTimeoutMs: Number.isSafeInteger(concurrency.queueTimeoutMs) ? concurrency.queueTimeoutMs : 30000,
      reviewDeadlineAt,
      onQueueing: () => {
        job.timeline.enter('queued');
        job.queued = true;
        openCard('queued', queuedReviewDeadline);
      },
    });
    let slot;
    if (earlyAnswer === undefined) {
      slot = await slotPromise;
    } else {
      const raced = await Promise.race([
        slotPromise.then((value) => ({ side: 'slot', value })),
        earlyAnswer.then((value) => ({ side: 'human', value })),
      ]);
      if (raced.side === 'human') {
        abortEarly.abort(new Error('human answered during queue'));
        human.endReviewPhase(binding.approvalId, job.queued ? 'queued' : 'screened');
        // 运行位若在抢答后才到位，立即归还，不占位。
        slotPromise.then((late) => { if (late.ok === true) late.release(); });
        return earlyVerdictOf(raced.value);
      }
      slot = raced.value;
      // 槽位先到但人工答复已经兑现：人工接收时刻在截止前，仍按人工结果（先认领者生效）。
      if (slot.ok === true && humanAnswer !== undefined) {
        slot.release();
        human.endReviewPhase(binding.approvalId, job.queued ? 'queued' : 'screened');
        return earlyVerdictOf(humanAnswer);
      }
    }
    job.slot = slot.ok === true ? slot : undefined;
    if (slot.ok !== true) {
      // 审查预算在入队前已耗尽（调度器带 expiredBeforeQueue，请求没有进过队列）：阶段从 screened 直接到 assembling，
      // 不写 queued；结论与取得执行位后发现预算已耗尽且未排队（下方 `left <= 0`）同一口径（ISS-586）。
      const expiredBeforeQueue = slot.reason === 'review-budget' && slot.expiredBeforeQueue === true;
      const stage = expiredBeforeQueue ? 'assembling'
        : slot.reason === 'cancelled' ? (job.queued ? 'queued' : 'screened') : 'queued';
      job.timeline.enter(stage);
      let verdict;
      if (slot.reason === 'cancelled') {
        verdict = { kind: 'cancelled', reason: say('cancelled-while-queued'), stage };
      } else if (slot.reason === 'review-budget') {
        // 需求 §4.2：审查预算在排队期间耗尽按装配环节超时结算，并说明实际发生在排队；只有 queueTimeoutMs 自身先到
        // 才是排队超时。入队前已耗尽则不说“发生在排队”——它严格早于入队时刻，调度器没有让请求进队列。
        // 排队中到期：queued → assembling；入队前到期已在 assembling，重复进入不记空段。
        job.timeline.enter('assembling');
        verdict = assembleTimeoutVerdict(agentLanguageOf(job.cfg), !expiredBeforeQueue, { waitedMs: slot.waitedMs });
      } else {
        // queueMax=0 不建立等待队列（design §9.2）：无槽位是立即排队超时，不记“队列已满”；队列已满只在 queueMax>0 且名额占满时出现。
        const reason = slot.reason === 'queue-full'
          ? say('queue-full', { queueMax: concurrency.queueMax ?? 8 })
          : slot.noQueue === true
            ? say('queue-timeout-no-queue')
            : say('queue-timeout', { waitedMs: Math.round(slot.waitedMs) });
        verdict = { kind: 'timeout', reason, failureCategory: FAILURE_CATEGORIES.includes(slot.reason) ? slot.reason : 'queue-timeout', stage: 'queued', waitedMs: slot.waitedMs, attempts: 0 };
      }
      job.reviewVerdict = verdict;
      human.endReviewPhase(binding.approvalId, verdict.stage);
      return verdict;
    }
    // 每笔新审批取得运行位时对未知残留探测一次（design §7.4）：只用 process.kill(pid, 0)，不启动子进程。
    probeUnknownResiduals();
    job.reviewStarted = true;
    job.timeline.enter('assembling');
    const queueMs = job.timeline.queueMs;
    const budgetLeft = () => (queueCounts ? reviewDeadlineAt - mono() : reviewTimeoutMs - (mono() - job.t0Mono - queueMs));
    const left = budgetLeft();
    if (left <= 0) {
      // 取得执行位时预算已到：排过队说明耗尽发生在排队，没排队就是装配前已耗尽。
      job.reviewVerdict = assembleTimeoutVerdict(agentLanguageOf(job.cfg), job.queued === true);
      human.endReviewPhase(binding.approvalId, 'assembling');
      return job.reviewVerdict;
    }
    const deadlineAt = mono() + left;
    // 取得执行位后审查截止确定（design §7.5、§10.4）：排队段已显示的卡片改按审查剩余倒计时，
    // 尚未显示时随装配开始登记。审查预算到点仍由本端口的计时器中止，不交给人工通道。
    const reviewDeadline = {
      deadlineMono: deadlineAt,
      deadlineAt: queueCounts && queuedReviewDeadline !== undefined ? queuedReviewDeadline.deadlineAt : now() + left,
    };
    human.setReviewDeadline(binding.approvalId, reviewDeadline);
    openCard('assembling', reviewDeadline);
    // 审查信号：请求信号（gate 已融合生命周期）+ 抢答中止 + 总时限。
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason ?? new Error('aborted'));
    if (signal.aborted === true) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    /** 总时限到点：装配与模型阶段要据此区分「超时」与普通失败。 */
    let timedOut = false;
    const timer = schedule(() => {
      timedOut = true;
      controller.abort(new Error('review budget exhausted'));
    }, Math.max(0, left));
    timer.unref?.();
    const reviewSignal = controller.signal;
    const wallDeadlineAt = now() + left;
    const reviewCtx = {
      cfg,
      signal: reviewSignal,
      deadlineAt: wallDeadlineAt,
      deadlineMono: deadlineAt,
      remainingMs: left,
      approvalId: binding.approvalId,
      route,
      language: cfg.language?.agent ?? 'en',
      onStage: (stage) => {
        if (typeof stage !== 'string' || stage.length === 0) return;
        job.timeline.enter(stage);
        human.markStage(binding.approvalId, stage);
      },
    };
    const reviewWork = (async () => {
      try {
        if (typeof deps.assemble === 'function') {
          const materials = await deps.assemble(binding, { cfg, signal: reviewSignal });
          if (materials !== null && materials !== undefined && typeof materials === 'object') binding.materials = materials;
          job.assembled = true;
        }
      } catch (error) {
        if (timedOut) return { kind: 'timeout', reason: say('assemble-timeout'), failureCategory: 'assemble-timeout', stage: 'assembling', attempts: 0 };
        // 装配抛出的宿主错误经 `{detail}` 原样带入（外部错误不翻译），前缀按请求语言取词。
        return { kind: 'failure', reason: say('assemble-failed', { detail: String(error?.message ?? error) }), failureCategory: 'assemble-failed', stage: 'assembling', attempts: 0 };
      }
      // 不在此进入 `reviewing`：真实装配在审查端口内完成，端口经 `reviewCtx.onStage` 上报装配结束与
      // 模型请求开始（design §7.1），这样 assembleMs 才是真实装配耗时，装配失败也落在 `assembling`。
      // 端口结论不带 stage 时 `normalizeVerdict` 按此刻时间线的阶段补齐。
      try {
        const verdict = normalizeVerdict(await deps.review(binding, reviewCtx), binding, cfg, job);
        // 点名核对的稳定码串只进审计，不拼进用户文案与记录理由（设计 §8.2、§10.5）。
        if (verdict?.scopeGuard !== undefined && verdict?.scopeGuard !== null) {
          audit.record({
            phase: 'decide',
            sid: sessionKeyOf(binding),
            id: binding.approvalId,
            callId: binding.callId,
            tool: binding.toolName,
            action: 'permission-target',
            reason: guardAuditReason(verdict.scopeGuard),
          });
        }
        return verdict;
      } catch (error) {
        // 端口抛错时按端口最后上报的阶段归类：装配中抛错是装配失败/装配超时，不是审查故障。
        const at = job.timeline?.stage ?? 'reviewing';
        const assembling = at === 'assembling';
        if (timedOut) {
          return { kind: 'timeout', reason: assembling ? say('assemble-timeout') : say('review-timeout'), failureCategory: assembling ? 'assemble-timeout' : 'review-timeout', stage: at };
        }
        return { kind: 'failure', reason: say('port-review-threw', { detail: String(error?.message ?? error) }), failureCategory: assembling ? 'assemble-failed' : 'review-failed', stage: at };
      }
    })();
    let verdict;
    // 原请求取消（design §7.6）：立即交回取消、不等审查任务返回（模型流或调查可能仍在退出），
    // 位同样按 review-stream-pending 保留到任务返回或保留上界；gate 据此结算 cancelled。
    let onWoken;
    const woken = new Promise((resolve) => { onWoken = resolve; });
    const onReviewAbort = () => onWoken({ side: 'aborted' });
    if (signal.aborted === true) onReviewAbort();
    else signal.addEventListener?.('abort', onReviewAbort, { once: true });
    try {
      if (earlyAnswer === undefined) {
        const raced = await Promise.race([reviewWork.then((value) => ({ side: 'review', value })), woken]);
        if (raced.side === 'aborted') {
          holdReviewStreamPending(job, reviewWork, binding);
          human.endReviewPhase(binding.approvalId, 'reviewing');
          return { kind: 'cancelled', reason: say('cancelled'), stage: job.timeline?.stage ?? 'reviewing' };
        }
        verdict = raced.value;
      } else {
        const raced = await Promise.race([reviewWork.then((value) => ({ side: 'review', value })), earlyAnswer.then((value) => ({ side: 'human', value })), woken]);
        if (raced.side === 'aborted') {
          // 原请求取消先到：按取消交回，人工卡与审查任务都收尾；迟到的人工答复无效（design §7.2）。
          human.endReviewPhase(binding.approvalId, 'reviewing');
          holdReviewStreamPending(job, reviewWork, binding);
          return { kind: 'cancelled', reason: say('cancelled'), stage: job.timeline?.stage ?? 'reviewing' };
        }
        if (raced.side === 'human') {
          // 人工作答先到（design §7.1、§7.2）：立即采用人工结果并结算，中止模型流，不等审查任务返回。
          // 结算与归还运行位是两件事：位按 review-stream-pending 保留到审查任务返回或保留上界，
          // 任务返回后再按模型流退出与调查残留判定归还（见 holdReviewStreamPending）。
          controller.abort(new Error('human answered during review'));
          human.endReviewPhase(binding.approvalId, 'reviewing');
          holdReviewStreamPending(job, reviewWork, binding);
          return earlyVerdictOf(raced.value);
        }
        verdict = raced.value;
        // 模型结论先兑现但人工答复也已经收到：人工结果优先（design §7.2「人工作答先到」），
        // 接收时刻由人工通道在 RPC 进入时记录，不因 Promise 回调顺序改变结论。
        if (humanAnswer !== undefined) {
          // 审查任务已经返回：直接按它报告的退出与残留判定位，不需要 review-stream-pending 占位。
          controller.abort(new Error('human answered before settlement'));
          human.endReviewPhase(binding.approvalId, 'reviewing');
          captureStreamExit(job, verdict);
          captureInvestigationResiduals(job, verdict);
          return earlyVerdictOf(humanAnswer);
        }
        human.endReviewPhase(binding.approvalId, 'reviewing');
      }
    } finally {
      cancelTimer(timer);
      signal.removeEventListener?.('abort', onAbort);
      signal.removeEventListener?.('abort', onReviewAbort);
    }
    // 模型流退出结局：未确认退出时执行位保留到流实际退出（design §7.4）。
    captureStreamExit(job, verdict);
    // 调查子进程的未确认残留同样在结算后占用执行位（ISS-629）。
    captureInvestigationResiduals(job, verdict);
    // 真实 W5 在外部 abort 时返回 cancelled/failure，而不是抛错；本端口自己到点时必须按 timeout 归类，
    // 不能把审查预算耗尽记成故障或用户取消。模型已给出的明确允许/拒绝仍以模型结论为准。
    // 到点时所处的阶段以端口上报为准（结论自带 stage 时优先）：装配中到点是装配超时，不是审查超时。
    // 端口对中止后模型流退出未确认／报错的说明（streamExitNote）是残留报告，改写原因时保留。
    // 到点时不再把点名核对的确定结论（`permission-target`）改写成超时：它已经是未取得允许的结论；
    // 其他类别改写为超时时保留已有的 `decisionReason`，不让规则原因句随改写丢失。
    if (timedOut === true && verdict.kind !== 'model-allow' && verdict.kind !== 'model-deny' && verdict.kind !== 'permission-target') {
      const timeoutStage = typeof verdict.stage === 'string' ? verdict.stage : (job.timeline?.stage ?? 'reviewing');
      // 原因按请求进入时的语言取两语键（ISS-513）；端口的残留说明（streamExitNote）已是同语，分隔符随语言。
      const base = timeoutStage === 'assembling' ? say('assemble-timeout') : say('review-timeout');
      verdict = {
        ...verdict,
        kind: 'timeout',
        reason: typeof verdict.streamExitNote === 'string' && verdict.streamExitNote.length > 0
          ? `${base}${agentLanguageOf(job.cfg) === 'zh' ? '；' : '; '}${verdict.streamExitNote}`
          : base,
        ...(typeof verdict.decisionReason === 'string' && verdict.decisionReason.length > 0 ? { decisionReason: verdict.decisionReason } : {}),
        failureCategory: timeoutStage === 'assembling' ? 'assemble-timeout' : 'review-timeout',
        stage: timeoutStage,
        timedOut: true,
        // 到点时还停在筛选/排队/装配阶段，尚未发起模型请求；明确记 0，详情才能确认没有调用。
        ...(attemptsOf(verdict) === undefined && ['screened', 'queued', 'assembling'].includes(timeoutStage) ? { attempts: 0 } : {}),
      };
    }
    job.reviewVerdict = verdict;
    return verdict;
  }

  /**
   * 把 W5 返回的判定折成端口契约；未知类别按 failure（不产生允许）。
   * 模型拒绝且 `fallback=ask` 可转人工时折成 `failure` 并标 `modelDeny`，让 gate 走转交分支（见模块头注）。
   *
   * 超时与故障结论不带 `stage` 时按端口最后上报的当前阶段补齐（W5 的 `failure()`/`timeout()` 不自带 stage；
   * 阶段是运行时的时间线事实，不由 W5 猜测），gate 的拒绝出口与通知据此说明实际发生于装配、排队、审查还是
   * 人工等待（需求 §4.3）；不带 `failureCategory` 时按补齐后的阶段归类，装配中失败记 `assemble-failed` 而非 `review-failed`。
   * 结论自带 `stage` 时优先（与到点改写路径同一口径）。
   */
  function normalizeVerdict(verdict, binding, cfg, job) {
    const lang = agentLanguageOf(job?.cfg);
    let next;
    if (verdict === null || verdict === undefined || typeof verdict !== 'object') next = { kind: 'failure', reason: decisionText(lang, 'port-invalid-verdict', { kind: 'undefined' }), failureCategory: 'invalid-verdict' };
    else if (!REVIEW_KINDS.includes(verdict.kind)) next = { ...verdict, kind: 'failure', reason: decisionText(lang, 'port-invalid-verdict', { kind: String(verdict.kind) }), failureCategory: 'invalid-verdict' };
    else next = verdict;
    if ((next.kind === 'timeout' || next.kind === 'failure') && (typeof next.stage !== 'string' || next.stage.length === 0)) {
      next = { ...next, stage: job?.timeline?.stage ?? 'reviewing' };
    }
    if (next.kind === 'timeout' && next.failureCategory === undefined) next = { ...next, failureCategory: failureCategoryOf({ kind: 'timeout' }, next.stage) };
    if (next.kind === 'failure' && next.failureCategory === undefined) next = { ...next, failureCategory: failureCategoryOf({ kind: 'failure' }, next.stage) };
    // 点名核对（设计 §5.2）：模型允许后由规则核对折算类别，模型实报的风险、授权与理由原样保留。
    // covered 去掉 `scopeGuard` 原样允许；not-named／unverified 交 gate 走既有的“未取得允许”分支；
    // failed 按审查故障结算，原因码用闭集里的 `internal-error` 与 `rule-check-failed`。
    if (next.kind === 'model-allow' && next.scopeGuard !== undefined && next.scopeGuard !== null) {
      const guard = next.scopeGuard;
      if (guard.adopt === true || guard.status === 'covered') {
        const { scopeGuard: _coveredGuard, ...rest } = next;
        next = { ...rest, modelOutcome: 'allow' };
      } else if (guard.status === 'not-named' || guard.status === 'unverified') {
        next = {
          ...next,
          kind: 'permission-target',
          rule: 'permission-target',
          // 已核实的撤销不写进 `scope`：撤销不是「授权没有覆盖」，范围可能为空，拿工具名或档位
          // 代填 `{scope}` 会把不能核实的说法说成事实。卡片与通知改看 `revoked` 与撤销原因句。
          ...(guard.status === 'unverified' || guard.revoked === true ? {} : {
            scope: permissionTargetScope(lang, { tool: binding?.toolName, target: binding?.target, uncovered: guard.uncovered }),
          }),
          reason: typeof guard.reason === 'string' && guard.reason.length > 0
            ? guard.reason
            : permissionTargetReason(lang, { status: guard.status, revoked: guard.revoked === true, uncovered: guard.uncovered, tool: binding?.toolName, target: binding?.target }),
          stage: 'reviewing',
          modelOutcome: 'allow',
          ...(guard.revoked === true ? { revoked: true } : {}),
          // 已核实的撤销是确定事实，不再附「仍需核对」缺项；缺项只用于尚未核实的取材缺口。
          ...(guard.status === 'unverified' && guard.revoked !== true ? { unverifiedFact: guardUnverifiedFacts(guard) } : {}),
        };
      } else {
        next = {
          ...next,
          kind: 'failure',
          failureCategory: 'internal-error',
          failureCode: 'rule-check-failed',
          reason: typeof guard.reason === 'string' && guard.reason.length > 0
            ? guard.reason
            : permissionTargetReason(lang, { status: 'failed' }),
          stage: 'reviewing',
          modelOutcome: 'allow',
        };
      }
    }
    // 人工已先作答时不折成转交：人工结果已是本次审批的有效结论，不再开第二张卡。
    if (next.kind === 'model-deny' && next.humanAnswered !== true && cfg?.fallback === 'ask' && humanFallbackAllowed(binding?.sessionInfo)) {
      next = { ...next, kind: 'failure', modelDeny: true, failureCategory: 'model-deny', stage: 'reviewing' };
    }
    return next;
  }

  /**
   * 点名核对的稳定码串（设计 §8.2、§10.5）：状态、迟到、未点名对象与缺项、来源覆盖、
   * 缺的序号区间、裁剪与写入/撤销核对结果。只进审计行，不进通知与记录理由。
   */
  function guardAuditReason(guard) {
    const parts = [`status=${typeof guard?.status === 'string' ? guard.status : 'unknown'}`];
    if (guard?.revoked === true) parts.push('revoked=1');
    if (guard?.late === true) parts.push('late=1');
    const uncovered = Array.isArray(guard?.uncovered) ? guard.uncovered.slice(0, 20) : [];
    if (uncovered.length > 0) {
      parts.push(`uncovered=${uncovered.map((item) => `${item?.target ?? ''}:${Array.isArray(item?.missing) ? item.missing.join('+') : ''}`).join(',')}`);
    }
    const sources = Array.isArray(guard?.evidence?.sources) ? guard.evidence.sources : [];
    if (sources.length > 0) {
      parts.push(`sources=${sources.map((source) => `${source?.role ?? '-'}:${source?.status ?? (source?.covered === true ? 'complete' : 'gapped')}`).join(',')}`);
    }
    const missing = sources
      .filter((source) => Array.isArray(source?.missing) && source.missing.length > 0)
      .map((source) => `${source.role ?? '-'}:${source.missing.map((range) => (Array.isArray(range) ? `${range[0]}-${range[1]}` : String(range))).join('+')}`);
    if (missing.length > 0) parts.push(`missing=${missing.join(',')}`);
    if (guard?.evidence?.clipped === true) parts.push('clipped=1');
    const notes = Array.isArray(guard?.evidence?.notes) ? guard.evidence.notes : [];
    if (notes.length > 0) parts.push(`notes=${notes.join('+')}`);
    return parts.join(';');
  }

  /** 无法核实句与卡片用的缺项条目（设计 §7.7、§10.4）：角色只取现有闭集里的 `other`。 */
  function guardUnverifiedFacts(guard) {
    const sources = Array.isArray(guard?.evidence?.sources)
      ? guard.evidence.sources.filter((source) => source !== null && typeof source === 'object' && source.covered !== true)
      : [];
    const entries = sources.slice(0, 8).map((source) => ({
      role: 'other',
      kind: typeof source.error === 'string' && source.error.length > 0
        ? 'source-unreadable'
        : (Array.isArray(source.missing) && source.missing.length > 0 ? 'gap-unscanned' : 'unclassified'),
      permissionTarget: true,
      ...(typeof source.sessionId === 'string' && source.sessionId.length > 0 ? { sessionId: source.sessionId } : {}),
      ...(typeof source.role === 'string' && source.role.length > 0 ? { sourceRole: source.role } : {}),
      ...(Array.isArray(source.missing) && source.missing.length > 0
        ? { detail: source.missing.map((range) => (Array.isArray(range) ? `${range[0]}-${range[1]}` : String(range))).join(',') }
        : {}),
    }));
    return entries.length > 0 ? entries : [{ role: 'other', kind: 'unclassified', permissionTarget: true }];
  }

  // ── 人工转交端口（gate 在未取得允许且 fallback=ask 时调用） ─────────────────
  /**
   * 模型结论的结构化快照（ISS-608）：拒绝原因只由这些字段推导，不解析已拼好的理由文本。
   * `policyLoaded` 取真实策略加载状态；`prohibitedScope`／`scope`／`denyCause` 只在端口给出结构化字段时带入。
   * 变化复核的缺项与续核位置（需求 §4.3、§6.4.4 第 542 行）也按端口给出的结构化字段带入，卡片不必解析原因文本；
   * 没有对应字段时不带该键（不是空数组、也不补造）。
   * @param {object} [verdict]
   * @returns {object|undefined}
   */
  function conclusionOf(verdict) {
    if (verdict === null || verdict === undefined || typeof verdict !== 'object') return undefined;
    return {
      risk: verdict.risk,
      authorization: verdict.authorization,
      // 模型实报理由；`reason` 是插件拼好的结论说明，不能拿来当理由。
      rationale: typeof verdict.rationale === 'string' ? verdict.rationale : undefined,
      riskSource: verdict.riskSource,
      authorizationSource: verdict.authorizationSource,
      rationaleSource: verdict.rationaleSource,
      policyLoaded: verdict.policy?.status === 'applied',
      ...(typeof verdict.prohibitedScope === 'string' && verdict.prohibitedScope.length > 0 ? { prohibitedScope: verdict.prohibitedScope } : {}),
      ...(typeof verdict.scope === 'string' && verdict.scope.length > 0 ? { scope: verdict.scope } : {}),
      // 已核实的撤销：卡片据此把撤销原因作为结论行显示，而不是「仍需核对」。
      ...(verdict.revoked === true || verdict.scopeGuard?.revoked === true ? { revoked: true } : {}),
      ...(verdict.unverifiedFact === undefined ? {} : { unverifiedFact: verdict.unverifiedFact }),
      ...(verdict.continueFrom === undefined ? {} : { continueFrom: verdict.continueFrom }),
    };
  }

  /**
   * 本次故障的定位事实（ISS-606）：真实字段、请求进入时的生效上限（含单位）、本次用量、来源与缺失项。
   * 记录与卡片共用；没有对应上限的故障返回 `adjustable:'none'` 且不编造字段。
   * @param {object} job
   * @param {string|undefined} category - `failureCategory`。
   * @returns {object|undefined}
   */
  function limitFactFor(job, category) {
    if (category === undefined) return undefined;
    const cfg = job.cfg ?? {};
    const verdict = job.reviewVerdict ?? {};
    return limitFactOf({
      category,
      failureCode: typeof verdict.failureCode === 'string' ? verdict.failureCode : undefined,
      reason: typeof verdict.reason === 'string' ? verdict.reason : undefined,
      cfg,
      route: job.route ?? {},
      noQueue: category === 'queue-timeout' && cfg.concurrency?.queueMax === 0,
      queueDepth: safe(() => scheduler.stats().queued),
      elapsedMs: job.timeline?.elapsedMs,
      waitedMs: typeof verdict.waitedMs === 'number' ? verdict.waitedMs : job.timeline?.queueMs,
      humanWaitMs: job.timeline?.humanWaitMs,
      estimatedInput: verdict.estimatedInput,
    });
  }

  /**
   * 转人工端口（ISS-608／ISS-606）：卡片数据带模型结论的结构化字段与本次故障的定位事实。
   * 通知文案仍由 gate 结算后统一发送；这里只补卡片需要的字段。
   */
  async function humanHandoffPort(binding, ctx) {
    const job = claimJob(binding);
    const { cfg, review } = ctx;
    const humanCfg = cfg.human ?? {};
    const sessionId = sessionKeyOf(binding) || `session-${binding?.sessionInfo?.id ?? 'unknown'}`;
    // 审查中（或排队中）已抢答：直接使用人工结果，不重新计时。
    if (job.earlyAnswer !== undefined) {
      const answer = job.earlyAnswer;
      job.humanResult = answer;
      return { kind: answer.kind, reason: answer.note ?? '', outcome: answer.outcome, stage: answer.stage ?? 'reviewing' };
    }
    let cause = 'error';
    if (review?.modelDeny === true || review?.kind === 'model-deny') cause = 'deny';
    // 点名核对未通过：卡片原因码是授权不足（设计 §5.2、§10.4），不是审查故障。
    else if (review?.kind === 'permission-target') cause = 'authorization';
    else if (review?.kind === 'timeout') {
      if (review.failureCategory === 'assemble-timeout'
        || (review.failureCategory === 'review-budget' && review.stage === 'screened')) cause = 'assemble-timeout';
      // 队列已满与排队到点是两种不同条件（需求 §6.4.4 第 543 行）：保留真实类别，客户端不必再按
      // `limit.category` 推断；`queue-timeout` 仍只表示排队等待时限到点。
      else if (review.failureCategory === 'queue-full') cause = 'queue-full';
      else if (review.failureCategory === 'queue-timeout') cause = 'queue-timeout';
      else cause = 'timeout';
    }
    ensureTimeline(job).enter('waiting-human');
    const modelDenied = review?.modelDeny === true || review?.kind === 'model-deny';
    const handoffCategory = typeof review?.failureCategory === 'string' ? review.failureCategory : undefined;
    const handoffLimit = modelDenied ? undefined : limitFactFor(job, handoffCategory);
    // 缺事实／续核位置不一定伴随模型拒绝（如 `recheck-incomplete` 故障）：只要有结构化字段就随卡片给出，
    // 没有模型等级时不补造等级，客户端只渲染实有的「仍需核对」行（需求 §6.4.4 第 542 行）。
    const hasGap = review?.unverifiedFact !== undefined || review?.continueFrom !== undefined;
    // 点名核对未通过时也给卡片带结构化结论：`scope` 与通知同一句（§7.6），unverified 时带缺项条目；
    // 条目角色用现有的 `other`，不新增角色与成因。
    const permissionTargeted = review?.scopeGuard !== undefined && review?.scopeGuard !== null;
    const handoffConclusion = modelDenied || hasGap || permissionTargeted ? conclusionOf(review) : undefined;
    // 故障码与记录详情同源同值（ISS-606）；没有故障码时不带该键，不补空串。
    const handoffFailureCode = typeof review?.failureCode === 'string' ? review.failureCode : undefined;
    const { opened, result } = human.handoff({
      approvalId: binding.approvalId,
      sessionId,
      agent: job.agent,
      binding,
      t0Mono: job.t0Mono,
      t0Wall: job.t0Wall,
      timeoutMs: humanCfg.timeoutMs,
      timeoutFrom: humanCfg.timeoutFrom ?? 'request',
      stage: 'waiting-human',
      cause,
      reason: review?.reason ?? '',
      ...(handoffLimit === undefined ? {} : { limit: handoffLimit }),
      ...(handoffConclusion === undefined ? {} : { conclusion: handoffConclusion }),
      ...(handoffFailureCode === undefined ? {} : { failureCode: handoffFailureCode }),
    });
    if (opened) {
      // 人工待决通知（design §7.7）：卡片实际出现后发送；不写成最终拒绝。
      const remaining = human.pendingState(sessionId).entries.find((entry) => entry.approvalId === binding.approvalId)?.remainingMs;
      audit.record({ phase: 'handoff', sid: sessionId, id: binding.approvalId, callId: binding.callId, tool: binding.toolName, stage: 'waiting-human', reason: cause });
      job.humanPendingNotify = track(notifier.notify({ kind: 'human-pending', binding, agent: job.agent, language: agentLanguageOf(job.cfg), stage: 'waiting-human', cause, remainingMs: remaining, decision: { reason: review?.reason ?? '' } }));
    }
    const settled = await new Promise((resolve) => {
      let done = false;
      const signal = ctx?.signal;
      const finish = (value) => {
        if (done) return;
        done = true;
        signal?.removeEventListener?.('abort', onAbort);
        resolve(value);
      };
      const onAbort = () => {
        // 原请求已取消：立即撤回卡片并释放人工等待，不拖到 human.timeoutMs。
        human.release(binding.approvalId, 'cancelled');
        finish({ kind: 'cancelled', reason: decisionText(agentLanguageOf(job.cfg), 'cancelled-while-human-wait'), stage: 'waiting-human' });
      };
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      result.then(
        (value) => finish(value),
        (error) => finish({ kind: 'failure', reason: decisionText(agentLanguageOf(job.cfg), 'port-human-handoff-failed', { detail: String(error?.message ?? error) }), stage: 'waiting-human' }),
      );
    });
    job.humanResult = settled;
    return settled;
  }

  // ── gate 的出口：审计直通；通知先暂存，结算后发送 ───────────────────────────
  const gateOutlets = {
    /** gate 的结构化审计条目进入统一异步审计队列（enabled/maxLineBytes/脱敏都生效）。 */
    audit: (line, entry) => {
      const fields = entry !== null && typeof entry === 'object' ? entry : {};
      audit.record({
        phase: fields.phase ?? 'screen',
        sid: fields.sid,
        id: fields.approvalId ?? fields.id,
        callId: fields.callId,
        tool: fields.tool,
        stage: fields.stage,
        source: fields.source,
        outcome: fields.outcome,
        action: fields.action,
        reason: fields.reason ?? line,
      });
    },
    /**
     * gate 的通知出口是结构化条目（design §7.7）：
     * `{kind, source, rule, stage, reason, risk, language, binding}`。这里只暂存，不发送；
     * 结算成功后才由 {@link settle} 交给通知器，避免在唯一终态前通知。
     */
    notify: (payload, binding) => {
      const job = claimJob(binding);
      // 端口前直拒（规则/上限/未知动作）没有时间线，才补记 screened；端口后的结算通知
      // 不得把已经到达的 reviewing/waiting-human 阶段倒回 screened。
      if (job.timeline === undefined) ensureTimeline(job).enter('screened');
      job.gateNotice = payload !== null && typeof payload === 'object'
        ? payload
        : { kind: 'failure', reason: String(payload ?? '') };
    },
  };

  /**
   * 把 gate 结构化条目折成通知规格（design §7.7 表）。人工直接作答与取消不通知；
   * 规则命中不套安全拒绝文案，模型拒绝才附英文约束。没有 gate 条目时退回按端口观察选句。
   * @returns {{kind: string, rule?: unknown, stage: string, reason?: string, risk?: unknown, source?: string}|undefined}
   */
  function noticeOf(job, binding) {
    const notice = job.gateNotice;
    if (notice !== undefined) {
      const stage = typeof notice.stage === 'string' && notice.stage.length > 0 ? notice.stage : (job.timeline?.stage ?? 'reviewing');
      const verdictOfJob = job.reviewVerdict ?? {};
      const guardOfJob = notice.scopeGuard ?? verdictOfJob.scopeGuard;
      const mapped = {
        hard: 'rule-deny',
        ceiling: 'rule-deny',
        'unknown-subject': 'rule-deny',
        'permission-target': guardOfJob?.status === 'unverified' ? 'failure' : 'rule-deny',
        'model-allow': 'allowed',
        'model-deny': 'model-deny',
        timeout: 'timeout',
        failure: 'failure',
        'plugin-stopped': 'stopped',
      }[notice.kind];
      if (mapped === undefined) return undefined; // human-allow/human-deny/cancelled：不因开关额外通知。
      return {
        kind: mapped,
        rule: notice.rule,
        stage,
        reason: typeof notice.reason === 'string' ? notice.reason : '',
        risk: notice.risk,
        source: typeof notice.source === 'string' ? notice.source : undefined,
        scope: typeof notice.scope === 'string' && notice.scope.length > 0 ? notice.scope : (typeof verdictOfJob.scope === 'string' ? verdictOfJob.scope : undefined),
        ...(guardOfJob === undefined ? {} : { scopeGuard: guardOfJob }),
        ...(notice.humanExpired === true ? { humanExpired: true } : {}),
        ...(notice.humanUnavailable === true ? { humanUnavailable: true } : {}),
        ...(notice.failureCategory === 'human-unavailable' ? { humanUnavailable: true } : {}),
        ...(guardOfJob?.late === true ? { late: true } : {}),
        ...(notice.unverifiedFact === undefined ? {} : { unverifiedFact: notice.unverifiedFact }),
        ...(verdictOfJob.unverifiedFact === undefined ? {} : { unverifiedFact: verdictOfJob.unverifiedFact }),
      };
    }
    if (binding?.hardDeny?.hit === true) return { kind: 'rule-deny', rule: binding.hardDeny.rule ?? 'H', stage: 'screened' };
    if (binding?.target === undefined) return { kind: 'rule-deny', rule: 'unknown-subject', stage: 'screened' };
    if (job.reviewVerdict === undefined) return { kind: 'rule-deny', rule: 'ceiling', stage: 'screened' };
    const verdict = job.reviewVerdict;
    if (verdict.kind === 'model-deny' || verdict.modelDeny === true) return { kind: 'model-deny', stage: 'reviewing' };
    if (verdict.kind === 'timeout') return { kind: 'timeout', stage: verdict.stage ?? 'reviewing' };
    return { kind: 'failure', stage: verdict.stage ?? 'reviewing' };
  }

  const gate = gateFactory({
    lifecycle,
    config,
    services: deps.services ?? {},
    review: reviewPort,
    humanHandoff: humanHandoffPort,
    registerIdentity: deps.registerIdentity,
    rememberRoot: deps.rememberRoot,
    loadIdentities: deps.loadIdentities,
    outlets: gateOutlets,
    log,
    now,
  });

  // ── 结算：记录、审计、通知 ────────────────────────────────────────────────
  /** 审查行（结论与摘要，design §8.4）。 */
  const reviewRowOf = (job) => {
    const binding = job.binding ?? {};
    const verdict = job.reviewVerdict ?? {};
    // requested 取请求进入时绑定的快照；actual 取审查端口实际调用的路由（顶层 provider/model），
    // 端口没有报告时才退回快照。两者同源时一致；进入时未解析成功的请求 requested 为空、actual 如实。
    const route = job.route ?? {};
    const verdictRoute = verdict.route !== null && typeof verdict.route === 'object' ? verdict.route : {};
    // 实际调用者只取有调用证据的事实（需求 §6.4.5 第 624 行）：端口报告了本次实际路由，或确有一次
    // 尝试；纯规则拒绝没有调用模型时，不把请求进入时选定的路由列成「实际调用的模型」（ISS-665）。
    const called = typeof verdict.provider === 'string' || typeof verdict.model === 'string' || (attemptsOf(verdict) ?? 0) > 0;
    const provider = called ? (typeof verdict.provider === 'string' ? verdict.provider : route.provider) : undefined;
    const model = called ? (typeof verdict.model === 'string' ? verdict.model : route.model) : undefined;
    // 人工抢答时没有模型结论：不从人工结果倒推模型等级或结论（design §5.5「记录区分」）。
    // 0 次模型调用（装配超时、排队超时、队列满、reviewer.timeoutMs=0）没有模型结论，
    // 不把端口类别写成 `modelOutcome: 'timeout'/'failure'`，否则列表会显示「模型结论：已超时」。
    const attempts = attemptsOf(verdict);
    const modelOutcome = typeof verdict.modelOutcome === 'string'
      ? verdict.modelOutcome
      : verdict.humanAnswered === true ? undefined
        : verdict.modelDeny === true || verdict.kind === 'model-deny' ? 'deny'
          : verdict.kind === 'model-allow' ? 'allow'
            : (verdict.kind === 'timeout' || verdict.kind === 'failure')
              ? (attempts === 0 ? undefined : verdict.kind)
              : undefined;
    return {
      kind: 'review',
      sessionId: sessionKeyOf(binding) || binding.sessionInfo?.id,
      approvalId: job.approvalId,
      callId: binding.callId,
      toolName: binding.toolName,
      origin: binding.sessionInfo?.kind,
      delegationDepth: binding.sessionInfo?.delegationDepth,
      preset: binding.preset,
      requestedMode: binding.escalation?.mode,
      escalation: binding.target,
      cwd: binding.cwd,
      cwdKnown: binding.cwdKnown,
      // 本次审查读到的 `reviewer.allowShareReads`（design §4.4、§8.4）：以审查端口交回的读数为准，人工抢答没有模型
      // 结论时取请求进入时的同一份配置快照；配置读不到时记 null，不倒推。
      shareReads: typeof verdict.shareReads === 'boolean'
        ? verdict.shareReads
        : (job.cfg === null || job.cfg === undefined ? null : job.cfg.reviewer?.allowShareReads === true),
      requestReason: binding.requestReason,
      toolArgsSummary: argsSummaryOf(binding.arguments),
      startedAt: job.t0Wall,
      queueMs: job.timeline?.queueMs,
      assembleMs: job.timeline?.assembleMs,
      reviewMs: job.timeline?.reviewMs,
      toolMs: typeof verdict.toolMs === 'number' && Number.isFinite(verdict.toolMs) ? verdict.toolMs : undefined,
      stage: job.timeline?.stage,
      attempts: attemptsOf(verdict),
      modelOutcome,
      risk: verdict.risk,
      authorization: verdict.authorization,
      // 转人工的模型拒绝或规则核对只记实报理由，不用插件拼出的结论补缺。
      rationale: verdict.humanAnswered === true
        ? (verdict.human?.note || undefined)
        : verdict.scopeGuard !== undefined || verdict.modelDeny === true
          ? verdict.rationale
          : verdict.rationale ?? (verdict.kind === 'model-deny' || verdict.kind === 'failure' || verdict.kind === 'timeout' ? verdict.reason : undefined),
      riskSource: sourceText(verdict.riskSource),
      authorizationSource: sourceText(verdict.authorizationSource),
      rationaleSource: verdict.humanAnswered === true && verdict.human?.note ? 'human' : sourceText(verdict.rationaleSource),
      // requested 取进入时快照里选择层给出的目标（回退前）；没有快照目标时才与 actual 同源，
      // 不把回退后的实际路由补写成 requested（design §8.4；相关缺陷）。
      requestedProvider: route.requestedProvider ?? route.provider,
      requestedModel: route.requestedModel ?? route.model,
      actualProvider: provider,
      actualModel: model,
      effort: typeof verdict.effort === 'string' ? verdict.effort : (route.effort ?? verdictRoute.effort),
      routeLayer: route.layer ?? verdictRoute.layer,
      fallbackReason: route.fallbackReason,
      contextSources: verdict.contextSources,
      contextOmissions: verdict.contextOmissions,
      contextGaps: verdict.contextGaps,
      usedSummary: verdict.usedSummary,
      pendingInputs: verdict.pendingInputs,
      investigation: verdict.investigation,
      stages: job.timeline?.snapshot(),
      estimatedInput: verdict.estimatedInput,
      usage: verdict.usage,
      finishReason: verdict.finishReason,
      truncated: verdict.truncated,
      providerWaitMs: verdict.providerWaitMs,
      // 采集档按请求进入时的配置快照落盘（design §9.2）；存储投影以行上的值为准。
      capture: job.cfg?.ui?.trace?.capture,
      prompt: typeof verdict.prompt === 'string' ? verdict.prompt : undefined,
      input: typeof verdict.input === 'string' ? verdict.input : undefined,
      reasoning: typeof verdict.reasoning === 'string' ? verdict.reasoning : undefined,
      output: typeof verdict.output === 'string' ? verdict.output : undefined,
      // 残留模型流（design §8.4）：确认退出不写；未确认退出记状态与等待时长，实际退出后由更新行覆盖。
      streamExit: streamExitOf(job),
    };
  };

  /** 结算行（唯一最终结果）。 */
  const settleRowOf = (job, decision) => {
    const stage = job.timeline?.stage ?? 'settled';
    const category = failureCategoryOf(decision, stage);
    const verdict = job.reviewVerdict ?? {};
    const failureCode = category !== undefined && typeof verdict.failureCode === 'string' ? verdict.failureCode : undefined;
    const review = reviewRowOf(job);
    const human = HUMAN_KINDS.includes(decision.kind);
    const reviewed = verdict.modelDeny === true || verdict.scopeGuard !== undefined;
    const note = human ? job.humanResult?.note : undefined;
    return {
      ...review,
      kind: 'settle',
      stage,
      endedAt: now(),
      queueMs: job.timeline?.queueMs,
      assembleMs: job.timeline?.assembleMs,
      reviewMs: job.timeline?.reviewMs,
      toolMs: typeof job.reviewVerdict?.toolMs === 'number' && Number.isFinite(job.reviewVerdict.toolMs) ? job.reviewVerdict.toolMs : undefined,
      humanWaitMs: job.timeline?.humanWaitMs,
      finalOutcome: decision.outcome,
      decisionSource: decisionSourceOf(decision.kind),
      failureCategory: category,
      failureCode,
      failureStage: category === undefined ? undefined : stage,
      // 故障定位事实（ISS-606）：字段、当时上限（含单位）、用量、来源与缺失项随记录保存。
      limit: limitFactFor(job, category),
      // 人工作答只决定最终结果。转人工前的模型理由归模型，人工备注另列；抢答时没有模型结论。
      rationale: reviewed || verdict.humanAnswered === true ? review.rationale : (decision.reason ?? review.rationale),
      ...(reviewed && note ? { decisionReason: note } : {}),
      ...(verdict.scopeGuard !== undefined && !human
        ? { decisionReason: typeof verdict.reason === 'string' && verdict.reason.length > 0 ? verdict.reason : verdict.scopeGuard.reason }
        : {}),
      // 规则拒绝的类别（需求 §6.4.5 第 622 行）：H1—H3 是专项规则，权限修改核对是规则判断；
      // 界面与记录据此区分，不把核对标成 H1—H3。核对以 `scopeGuard` 事实为准，不靠类别名猜。
      // H1—H3 的 `rationale` 是规则句而不是模型实报理由，来源标成 `rule`，不留下 `not-provided`
      // 让界面写成「模型未提供」（需求 §6.4.5 第 617 行；design §8.4 来源标注）。
      // 超过获准档位与无法辨认动作同样是规则判断而非 H1—H3 专项规则，理由句由规则给出，
      // 来源标成 `rule`，不落成「模型未提供」。
      ...(decisionSourceOf(decision.kind) === 'rule'
        ? (verdict.scopeGuard !== undefined
          ? { decisionRuleKind: 'guard' }
          : decision.kind === 'hard' || decision.kind === 'deny-pattern' ? { decisionRuleKind: 'hard', rationaleSource: 'rule' }
            : decision.kind === 'ceiling' || decision.kind === 'unknown-subject' ? { decisionRuleKind: 'guard', rationaleSource: 'rule' } : {})
        : {}),
    };
  };

  /** gate 终态类别闭集（`gate.stats.lastDecision` 的冒号后段）；`error` 已折成 failure。 */
  const GATE_KINDS = Object.freeze([
    'hard', 'deny-pattern', 'ceiling', 'unknown-subject', 'permission-target', 'model-allow', 'model-deny',
    'human-allow', 'human-deny', 'timeout', 'failure', 'plugin-stopped', 'cancelled', 'unavailable',
  ]);

  /**
   * 从 gate 终态与端口观察推断判定类别（design §8.4 `decisionSource`）。
   * gate 的 `lastDecision` 带审批 id，能唯一对应时作为主要依据；人工结果、模型拒绝折转交与
   * 规则命中按端口事实修正，避免把「模型拒绝后人工到点」写成插件故障。
   */
  function inferDecision(job, outcome, lastDecision) {
    const binding = job.binding ?? {};
    const verdict = job.reviewVerdict ?? {};
    const human = job.humanResult;
    const match = typeof lastDecision === 'string' ? /^(.+):([a-z-]+)$/u.exec(lastDecision) : null;
    const gateKind = match !== null && match[1] === job.approvalId
      ? (match[2] === 'error' ? 'failure' : match[2])
      : undefined;
    const notice = noticeOf(job, binding);
    let kind;
    if (outcome === 'cancelled') kind = 'cancelled';
    else if (human?.kind === 'human-allow' || human?.kind === 'human-deny') kind = human.kind;
    else if (human?.kind === 'closed') kind = human.reason === 'plugin-stopped' ? 'plugin-stopped' : (GATE_KINDS.includes(gateKind) ? gateKind : 'failure');
    // 模型拒绝被折成 failure 走转交：无论人工到点、撤回还是通道不可用，最终仍是模型拒绝。
    else if (verdict.modelDeny === true) kind = 'model-deny';
    else if (GATE_KINDS.includes(gateKind)) kind = gateKind;
    else if (outcome === 'allowed-once') kind = 'model-allow';
    else if (outcome === 'unavailable') kind = 'unavailable';
    else if (verdict.kind === 'model-deny') kind = 'model-deny';
    else if (verdict.kind === 'timeout' || verdict.kind === 'failure') kind = verdict.kind;
    else if (notice?.kind === 'rule-deny') {
      const rule = notice.rule;
      kind = rule !== null && typeof rule === 'object' ? 'deny-pattern'
        : typeof rule === 'string' && rule.startsWith('H') ? 'hard'
          : rule === 'ceiling' ? 'ceiling' : rule === 'unknown-subject' ? 'unknown-subject' : rule === 'permission-target' ? 'permission-target' : 'failure';
    } else kind = 'failure';
    const reason = kind === 'human-deny'
      ? (human?.note ?? '')
      : (notice?.reason || verdict.reason || job.gateNotice?.reason || '');
    const stage = notice?.stage ?? human?.stage ?? verdict.stage ?? job.timeline?.stage;
    /** @type {string|undefined} */
    let failureCategory;
    if (kind === 'plugin-stopped') {
      // 插件停止是独立口径；审查端口可能因中止先返回 failure，不能用它覆盖真实停止原因。
      failureCategory = 'plugin-stopped';
    } else if (kind === 'timeout' || kind === 'failure') {
      // 人工到点单独归类；其余按审查端口与阶段口径。
      failureCategory = human?.kind === 'timeout'
        ? 'human-timeout'
        : (verdict.failureCategory ?? failureCategoryOf({ kind }, stage ?? 'settled'));
    }
    return { kind, reason, outcome, stage, failureCategory };
  }

  /**
   * 结算后的统一出口：登记记录与审计、发送通知，按模型流退出与调查残留判定执行位是否保留，返回判定类别。
   * 同步完成：记录行一经登记进写链，调用方就把结果交宿主，不等写入（ISS-639，design §7.1）；写入慢或失败
   * 只影响记录的持久化状态（design §8.5），不改变已交宿主的结果。执行位的归还在写入静止后另行进行。
   */
  function settle(job, outcome, lastDecision) {
    const decision = inferDecision(job, outcome, lastDecision);
    job.decision = decision;
    job.timeline?.settle();
    const binding = job.binding ?? {};
    const sessionId = sessionKeyOf(binding) || binding.sessionInfo?.id;
    const route = job.route ?? {};
    const verdict = job.reviewVerdict ?? {};
    const stage = job.timeline?.stage;
    // 通知规格（design §7.7）：人工直接作答与取消不通知；规则命中不套安全拒绝文案。
    // 通知语言固定为请求进入时的 `language.agent`（需求 §6.4.6）：结算是本条申请的最后一次出口，
    // 不能因申请期间改了语言而换语；通知器只在规格不带语言时才回退到实时配置。
    const notice = noticeOf(job, binding);
    const category = failureCategoryOf(decision, stage ?? 'settled');
    const noticeLanguage = agentLanguageOf(job.cfg);
    let spec;
    if (decision.kind === 'cancelled' || HUMAN_KINDS.includes(decision.kind)) spec = undefined;
    else if (decision.kind === 'model-allow') {
      spec = { kind: 'allowed', binding, agent: job.agent, language: noticeLanguage, decision, stage, risk: notice?.risk };
    } else if (decision.kind === 'plugin-stopped') {
      spec = { kind: 'stopped', binding, agent: job.agent, language: noticeLanguage, decision, stage };
    } else {
      const kind = decision.kind === 'model-deny'
        ? 'model-deny'
        : notice?.kind ?? (decision.kind === 'timeout' || decision.kind === 'failure' ? decision.kind : 'rule-deny');
      const modelDenied = decision.kind === 'model-deny';
      spec = {
        kind: NOTIFY_KINDS.includes(kind) && kind !== 'allowed' && kind !== 'human-pending' ? kind : 'failure',
        language: noticeLanguage,
        rule: notice?.rule,
        binding,
        agent: job.agent,
        decision: { kind: decision.kind, reason: decision.reason, rule: notice?.rule },
        stage: decision.stage ?? stage,
        attempts: attemptsOf(verdict),
        // 通知里的“已用”是预算口径（含装配、不含排队），与记录里分列的模型审查 reviewMs 不同。
        elapsedMs: job.timeline?.elapsedMs,
        failureCategory: decision.failureCategory ?? verdict.failureCategory,
        failureCode: typeof verdict.failureCode === 'string' ? verdict.failureCode : undefined,
        // 限流处置要写实际等待窗口与供应商（需求 §6.4.6）：只从结构化字段透传，取不到就不写。
        ...(Number.isFinite(verdict.providerWaitMs) && verdict.providerWaitMs > 0 ? { providerWaitMs: verdict.providerWaitMs } : {}),
        ...(typeof verdict.provider === 'string' ? { provider: verdict.provider } : {}),
        occurredWhileQueued: verdict.occurredWhileQueued === true,
        expiredBeforeQueue: verdict.expiredBeforeQueue === true,
        risk: notice?.risk ?? verdict.risk,
        source: notice?.source,
        // ISS-608：模型拒绝的原因只从结构化字段推导；ISS-606：故障附带本次真实上限与用量。
        ...(modelDenied ? { conclusion: conclusionOf(verdict) } : {}),
        ...(typeof verdict.denyCause === 'string' ? { cause: verdict.denyCause } : {}),
        ...(modelDenied ? {} : { limit: limitFactFor(job, category) }),
        // 变化复核缺项与续核位置（需求 §4.3）：只在审查端口给出时随规格交给通知，由通知器按请求语言取词。
        ...(verdict.unverifiedFact === undefined ? {} : { unverifiedFact: verdict.unverifiedFact }),
        ...(verdict.continueFrom === undefined ? {} : { continueFrom: verdict.continueFrom }),
        // 点名核对（设计 §7.7、§10.4）：通知与卡片取同一个 `scope`；`late` 与 `humanExpired`
        // 只用于通知器追加状态句，不改变已经确定的类别。
        ...(typeof verdict.scope === 'string' && verdict.scope.length > 0 ? { scope: verdict.scope } : {}),
        // 通知器只核对状态、端口原因句与可核实对象（撤销句的 `{scope}`），不带来源区间等内部字段。
        ...(verdict.scopeGuard === undefined || verdict.scopeGuard === null
          ? {}
          : {
            scopeGuard: {
              status: verdict.scopeGuard.status,
              reason: verdict.scopeGuard.reason,
              revoked: verdict.scopeGuard.revoked === true,
              ...(Array.isArray(verdict.scopeGuard.uncovered) && verdict.scopeGuard.uncovered.length > 0
                ? { uncovered: verdict.scopeGuard.uncovered.map((item) => ({ target: item?.target, missing: Array.isArray(item?.missing) ? item.missing : [] })) }
                : {}),
            },
          }),
        ...(verdict.scopeGuard?.late === true ? { late: true } : {}),
        ...(notice?.humanExpired === true ? { humanExpired: true } : {}),
        ...(category === 'human-unavailable' || notice?.humanUnavailable === true ? { humanUnavailable: true } : {}),
        ...(category === 'queue-timeout' || category === 'queue-full' ? { queueDepth: safe(() => scheduler.stats().queued) } : {}),
        ...(category === 'queue-timeout' ? { noQueue: job.cfg?.concurrency?.queueMax === 0 } : {}),
      };
    }
    // 审计里的路由写实际调用的 provider/model；端口未报告时才写进入时绑定的快照。
    const actualRoute = typeof verdict.provider === 'string' ? `${verdict.provider}/${verdict.model ?? ''}`
      : typeof route.provider === 'string' ? `${route.provider}/${route.model ?? ''}` : verdict.model;
    const writes = [];
    if (store !== undefined && typeof job.approvalId === 'string' && sessionId) {
      // 规则直拒没有审查端口，但仍需一条可回读的 review 行，与 settle 行成对。
      const ruleNotice = ['hard', 'deny-pattern', 'ceiling', 'unknown-subject'].includes(job.gateNotice?.kind);
      const traceRows = [];
      if (job.reviewStarted === true || ruleNotice) {
        const reviewRow = reviewRowOf(job);
        traceRows.push(reviewRow);
        writes.push(track(store.record(reviewRow)));
      }
      const settleRow = settleRowOf(job, decision);
      traceRows.push(settleRow);
      writes.push(track(store.record(settleRow)));
      // 残留流实际退出后按同一 `reviewId+kind` 追加更新行（design §8.4）。
      job.recordRows = traceRows;
    }
    audit.record({
      phase: 'decide',
      sid: sessionId,
      id: job.approvalId ?? '-',
      callId: binding.callId,
      tool: binding.toolName,
      stage,
      source: decisionSourceOf(decision.kind),
      outcome,
      category: category ?? '-',
      attempts: attemptsOf(verdict),
      queueMs: job.timeline?.queueMs,
      assembleMs: job.timeline?.assembleMs,
      reviewMs: job.timeline?.reviewMs,
      toolMs: typeof verdict.toolMs === 'number' && Number.isFinite(verdict.toolMs) ? verdict.toolMs : undefined,
      humanMs: job.timeline?.humanWaitMs,
      route: actualRoute,
      model: verdict.model ?? route.model,
      effort: verdict.effort ?? route.effort,
      inject: spec === undefined ? 'no' : 'yes',
      reason: decision.reason,
    });
    // 审计的提示/原始回复入口：只在采集实际取得文本时入队，出口再按 includePrompt/includeRaw
    // 与单行上限过滤，不因为记录档位而绕过显式开关。
    if (typeof verdict.prompt === 'string' && verdict.prompt.length > 0) {
      audit.record({ phase: 'prompt', sid: sessionId, id: job.approvalId ?? '-', callId: binding.callId, tool: binding.toolName, stage, reason: verdict.prompt });
    }
    const rawText = typeof verdict.output === 'string' && verdict.output.length > 0
      ? verdict.output
      : typeof verdict.reasoning === 'string' && verdict.reasoning.length > 0 ? verdict.reasoning : undefined;
    if (rawText !== undefined) {
      audit.record({ phase: 'raw', sid: sessionId, id: job.approvalId ?? '-', callId: binding.callId, tool: binding.toolName, stage, reason: rawText });
    }
    if (spec !== undefined) {
      job.notifyPromise = track(notifier.notify(spec).then((result) => {
        job.notifyResult = result;
        return result;
      }));
    }
    // 结果已结算不等于工作退出：模型流未确认退出时，全局限流位、会话位与路由位继续占用到流实际退出。
    holdResidualSlot(job);
    // 没有残留占位时，执行位在记录写入静止后归还（有界）：磁盘卡住不无限占位，超时未写完的由停止收尾继续。
    // 这段等待不在交给宿主的路径上；归还前再次核对占位标记，等待期间若出现新的残留占位则交给该登记归还。
    if (job.holdSlot !== true) {
      const releaseIfUnheld = () => {
        if (job.holdSlot !== true) releaseJobSlot(job);
      };
      quiesceWrites(writes).then(releaseIfUnheld, releaseIfUnheld);
    }
    return decision;
  }

  /** 有界等待已登记的记录写入静止：到期不取消写入本身，未写完的行留在未持久化缓冲区由停止收尾继续。 */
  async function quiesceWrites(writes) {
    if (writes.length === 0) return;
    let timer;
    const bounded = new Promise((resolve) => {
      timer = schedule(resolve, RECORD_WAIT_MS);
      timer.unref?.();
    });
    try {
      await Promise.race([Promise.all(writes), bounded]);
    } finally {
      cancelTimer(timer);
    }
  }

  // ── 宿主入口 ─────────────────────────────────────────────────────────────
  /**
   * `approval/request`：包住 gate 的入口，登记请求，结算后登记记录与通知，并按残留与写入静止归还执行位。
   * gate 返回终态后立即把同一结果交宿主（ISS-639）：结算与交给宿主之间不夹记录写入，这期间原请求取消、
   * 迟到的人工答复或模型结果都不改写已交出的结果，记录行与宿主收到的结果同源。
   */
  async function onApprovalRequest(req, next) {
    const read = readCfg();
    const sessionId = typeof req?.agent?.session?.id === 'string' ? req.agent.session.id : '';
    const job = {
      agent: req?.agent,
      callId: typeof req?.callId === 'string' ? req.callId : undefined,
      sessionId,
      cfg: read.ok ? read.cfg : {},
      t0Mono: mono(),
      t0Wall: now(),
      claimed: false,
      timeline: undefined,
    };
    jobs.add(job);
    const list = unclaimedBySession.get(sessionId) ?? [];
    list.push(job);
    unclaimedBySession.set(sessionId, list);
    /** 从会话的未认领列表移除本请求（不接管或 gate 在端口前结算时）。 */
    const unqueueJob = () => {
      const current = unclaimedBySession.get(sessionId);
      if (current === undefined) return;
      const index = current.indexOf(job);
      if (index >= 0) current.splice(index, 1);
      if (current.length === 0) unclaimedBySession.delete(sessionId);
    };
    // 每次请求进入时重算容量：设置保存后即使没人调用 reconfigure，新请求也按新容量排队并唤醒。
    scheduler.update({ max: job.cfg.concurrency?.max, perSession: job.cfg.concurrency?.perSession, models: job.cfg.concurrency?.models, queueMax: job.cfg.concurrency?.queueMax });
    /** 结算出口自身出错只记审计：gate 已认领的终态照常交宿主，记录侧故障不改变审批结算（需求 §7.2）。 */
    const settleSafely = (outcomeValue, lastDecision) => {
      try {
        settle(job, outcomeValue, lastDecision);
      } catch (error) {
        audit.record({ phase: 'error', sid: sessionId, id: job.approvalId ?? '-', action: 'settle-failed', reason: String(error?.message ?? error) });
        // 结算出口在登记“写入静止后归还”之前同步抛出时，执行位再没有别的归还路径（全局位与会话位会占到停用）：
        // 这里按同一条件补归还。已有残留占位的仍由残留登记在实际退出或窗口耗尽后归还（design §7.4）。
        if (job.holdSlot !== true) releaseJobSlot(job);
      }
    };
    try {
      let outcome;
      try {
        outcome = await gate.onApprovalRequest(req, next);
      } catch (error) {
        // gate 自身承诺不抛；宿主 `next()` 抛出等意外仍不得越过插件入口（design §2.10）。
        const reason = `approval handler threw: ${String(error?.message ?? error)}`;
        audit.record({ phase: 'error', sid: sessionId, action: 'handler-threw', reason });
        if (job.claimed && job.timeline !== undefined) {
          settleSafely('unavailable', undefined);
        }
        return 'unavailable';
      }
      const lastDecision = gate.stats.lastDecision;
      if (job.claimed) {
        settleSafely(outcome, lastDecision);
      } else if (typeof lastDecision === 'string' && !lastDecision.startsWith('passthrough') && lastDecision !== 'cancelled') {
        // gate 在端口前已结算（绑定前故障等）：没有审批 id，只留审计。
        audit.record({ phase: 'decide', sid: sessionId, id: '-', stage: 'intake', source: 'unknown', outcome: String(outcome), reason: `settled before binding: ${lastDecision}` });
      }
      return outcome;
    } finally {
      // 执行位不在这里归还：没有残留占位时由结算出口在记录写入静止后归还，未确认退出的模型流与复核
      // 窗口内的调查残留由残留登记在实际退出或窗口耗尽后归还（design §7.4）。
      try {
        unqueueJob();
        if (job.claimed && typeof job.approvalId === 'string') {
          claimedJobs.delete(job.approvalId);
          human.release(job.approvalId, 'settled');
        }
      } catch {
        // 释放失败不影响已返回的结果。
      }
      jobs.delete(job);
    }
  }

  /**
   * `agent/disposed`：先让 gate 清理旁路缓存与身份登记，再释放该会话的记录内存视图（design §8.5、ISS-593），
   * 并触发一次清扫重查——会话结束也是保护判定与闲后重查的时点，不依赖之后再出现新写入。
   * 监听器不等待长任务：释放同步完成（或登记待释放），清扫只登记而不阻塞事件分发。
   */
  function onAgentDisposed(payload) {
    try {
      gate.onAgentDisposed(payload);
    } finally {
      const sessionId = payload?.agent?.session?.id;
      if (typeof sessionId === 'string' && sessionId.length > 0 && store !== undefined) {
        try {
          store.release(sessionId);
        } catch {
          // 释放失败只影响内存回收，不改变会话结束或审批结果。
        }
        try {
          track(store.sweep());
        } catch {
          // 清扫触发失败只影响磁盘回收，不阻断事件分发。
        }
      }
    }
  }

  return {
    gate,
    scheduler,
    human,
    notifier,
    audit,
    store,
    onApprovalRequest,
    onPreExecute: gate.onPreExecute,
    onToolResult: gate.onToolResult,
    onAgentDisposed,
    onAgentCreated: gate.onAgentCreated,
    /** 委派子会话的同步覆盖（design §2.4、§2.8）：宿主 `subagent/start` 事件，参数 `(info, root)`。 */
    onSubagentStart: gate.onSubagentStart,
    /** 首次装配前的兜底覆盖（design §2.8）：同步写，宿主随后生成审批上下文。 */
    coverAtAssembly: gate.coverAtAssembly,
    /** 根会话预设切换后跟随更新已覆盖的子会话（design §2.4）。 */
    onSessionEventForPresets: gate.onSessionEventForPresets,
    /**
     * 装载枚举（design §2.8 第 1 步）：对所有存活的委派子会话按四类核对覆盖；由入口在就绪回调里调用一次。
     * 不抛错；`agents` 服务缺失时返回空表。
     */
    enumerateSubagents: gate.enumerateSubagents,
    /** 子会话状态句（design §2.4）：`covered` | `uncovered` | `undefined`。 */
    subagentStatusOf: gate.statusOf,
    /** 设置保存后调用：重算容量与记录参数。 */
    reconfigure,
    /** 设置保存只改了磁盘保留参数时调用：按当前配置刷新保留维度并安排一次延迟清扫，不立即清扫。 */
    onRetentionChanged,
    /** 设置保存只改了并发容量三维时调用：按当前配置重算容量并唤醒队列，收紧不抢占在途审查。 */
    onConcurrencyChanged,
    /** 卡片状态（design §7.2）。 */
    pendingState: (sessionId) => human.pendingState(sessionId),
    /**
     * 卡片完整动作文本（design §10.1、§10.4）：审批不存在、参数无可展示文本或结算已超过
     * 30 秒宽限期时返回 `not-found`；只服务同一会话。
     * @returns {{status: 'ok'|'not-found', approvalId: string, command: string|null, commandDigest: string|null, commandBytes: number|null, reason?: string}}
     */
    pendingCommand: ({ sessionId, approvalId } = {}) => human.pendingCommand(sessionId, approvalId),
    /** 侧栏待决标记。 */
    pendingSessions: (sessionIds) => human.pendingSessions(sessionIds),
    /**
     * 人工应答：接收时刻在进入时用单调时钟记录。
     * @returns {{status: 'answered'|'no-pending'|'not-answerable', late?: boolean}}
     */
    answerPending: ({ sessionId, approvalId, outcome, note }) => {
      const receivedAtMono = mono();
      const result = human.answer({ sessionId, approvalId, outcome, note, receivedAtMono });
      audit.record({ phase: 'handoff', sid: sessionId, id: approvalId, action: `answer:${outcome}:${result.status}${result.late === true ? ':late' : ''}` });
      return result;
    },
    /**
     * 记录列表与详情（design §8.6）；`maxRecords`／`maxBytes` 每次读取按当前配置生效（design §9.2）。
     * 结果带读取完整度三态 `readState`（ISS-562）：存储未接入时什么都读不到，按 `unreadable` 报告，
     * 不与「确认未记录」混淆；存储自身的三态判据见 trace-store。
     */
    traceRecords: (sessionId) => {
      if (store === undefined) return { status: 'failed', readState: 'unreadable', records: [], hasUnpersisted: false, reason: 'store-unavailable' };
      refreshReadPlan();
      return store.list(sessionId);
    },
    traceRecord: (sessionId, approvalId) => {
      if (store === undefined) return { status: 'failed', readState: 'unreadable', record: null, reason: 'store-unavailable' };
      refreshReadPlan();
      return store.detail(sessionId, approvalId);
    },
    /** 安装状态读取（design §9.5、§11.5）；未注入端口时如实报告不可用。0.3.0 线没有迁移接受状态。 */
    installStateOf: () => (installState === undefined
      ? { status: 'unknown', reason: 'install-state-unavailable' }
      : installState.view()),
    /**
     * 停止收尾：在期限内排空登记工作、等待记录落定并清扫；返回未持久化数量与仍无结局的残留模型流报告。可重复调用。
     * 每段等待都有界（ISS-621）：记录写入、通知或清扫停顿时到期返回，`drained=false` 并以 `pendingExtras` 如实报告
     * 仍在途的登记工作；`unpersisted`／`sessions` 是可能丢失的未持久化记录行数与涉及的会话数。审计出口同样有界：
     * `auditFlushed=false` 表示有审计行尚未写出（随进程退出可能丢失）；`auditQueued` 只计尚未开始写出的排队行，
     * 正在出口处理中的那一行不计入。普通停止在期限内自然排空，不因限期丢弃已成功的写入。
     */
    async stop() {
      human.stopAll('plugin-stopped');
      scheduler.drain('cancelled');
      const first = await drainExtrasWithin(STOP_DRAIN_MS);
      // 未确认退出的模型流：有界等待实际退出；仍无结局的随残留报告交出，不写成已清理。
      const residualStreamsReport = await flushResidualStreams();
      // 残留流实际退出后补记的更新行同样是登记工作：按同一上限等待。
      const second = await drainExtrasWithin(STOP_DRAIN_MS);
      const flushed = store === undefined ? { ok: true, unpersisted: 0, sessions: 0 } : await store.flush();
      const auditFlushed = await settlesWithin(audit.flush(), AUDIT_FLUSH_WAIT_MS);
      const auditStats = audit.stats();
      const investigationResiduals = residualStreamsReport.filter((entry) => entry.kind === 'investigation');
      return {
        ...flushed,
        drained: first.drained && second.drained && auditFlushed,
        pendingExtras: extras.size,
        auditQueued: auditStats.queued,
        // ISS-631：已开始写出、尚在出口处理中的那一行不在 queued 里；单独报告，停用告警才能说明
        // “最后一条在途审计”可能随进程退出丢失。
        auditWriting: auditStats.writing,
        auditFlushed,
        scheduler: scheduler.stats(),
        human: human.stats(),
        residuals: residualStreamsReport,
        // ISS-629：未确认退出的调查子进程单独列出，停用日志据此写 pid 与审批标识；
        // 每项带三态 status、追踪到期标记 tracking、复核次数 checks 与位是否已归还 slotReleased。
        investigationResiduals,
        // 停止时仍在未知残留计数里的项数（design §7.4）：计数有上限，停止后清零。
        unknownResiduals: 0,
      };
    },
    idle,
    /** 残留登记（诊断与测试）：未确认退出的模型流与调查子进程。 */
    residualStreams: () => [...residualStreams].map(residualEntryOf),
    /** 调查子进程残留（诊断与测试）：三态、tracking、checks、slotReleased 同停用报告。 */
    investigationResiduals: () => [...residualStreams].filter((record) => record.kind === 'investigation').map(residualEntryOf),
    /**
     * 未知残留计数（design §7.4）：交给调查工具集，`limitReached()` 为真时新的 `process_list` 在启动子进程前
     * 返回 `PROCESS_RESIDUAL_LIMIT`；`size`／`max` 供诊断。
     */
    residuals: {
      limitReached: () => unknownResiduals.size >= UNCONFIRMED_RESIDUAL_MAX,
      size: () => unknownResiduals.size,
      max: UNCONFIRMED_RESIDUAL_MAX,
    },
    /** 诊断快照。 */
    stats: () => ({
      gate: gate.stats,
      scheduler: scheduler.stats(),
      human: human.stats(),
      audit: audit.stats(),
      store: store?.stats() ?? null,
      jobs: jobs.size,
      pendingExtras: extras.size,
      residualStreams: residualStreams.size,
      investigationResiduals: [...residualStreams].filter((record) => record.kind === 'investigation').length,
      // 未知残留计数（design §7.4）：复核窗口耗尽后仍未确认退出的调查项数，上限 UNCONFIRMED_RESIDUAL_MAX。
      unknownResiduals: unknownResiduals.size,
    }),
  };
}

export default createRuntime;
