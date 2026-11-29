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
 * 状态机（design §7.1）：gate 完成 `intake → screened`（绑定、目标上限、H1—H3、denyPatterns）后调用本模块的
 * 审查端口；端口按 `queued → assembling → reviewing` 推进，必要时与人工抢答竞速；未取得允许且 `fallback=ask`
 * 时 gate 调用人工转交端口进入 `waiting-human`；gate 结算返回终态后，本模块写记录、审计并**在结算后**发送通知。
 * 唯一结算仍由 gate 的结算令牌保证；本模块结合 gate 的结构化出口条目与端口观察落账，不重复判定终态。
 *
 * 人工卡片在 `queued` 之后才出现：排队中即可作答；未排队的请求在取得运行位后出现，仍早于审查开始。
 * 审查中作答与转人工使用同一审批 id 和同一状态源（design §7.2）。
 *
 * 执行位在审批彻底静止后才释放：模型流与工具调用（审查端口返回前已等待退出）、人工等待（gate 返回前）、
 * 记录写入（结算后有界等待）都完成后才 `release`。
 *
 * 与 gate 的接口约定（整合方注意）：gate 的 `outlets.notify` 传的是结构化条目
 * `{kind, source, rule, stage, reason, risk, language, binding}`；本模块暂存到结算后再发送。
 * gate 当前在模型拒绝时只走拒绝分支（不进入人工转交），本模块在 `fallback=ask` 且可转人工时把模型拒绝
 * 折成 `failure` 并标 `modelDeny`，让 gate 走转交分支；记录与通知仍按模型拒绝／人工作答落账。
 *
 * 本模块不修改 `lib/index.js`；整合方用返回的监听器登记宿主入口，并调用 `reconfigure()`／`stop()`。
 * @module dsh-approve-for-me/runtime
 */
import { createGate } from '../gate.js';
import { createScheduler, routeKeyOf } from './scheduler.js';
import { createHumanChannel } from './human-channel.js';
import { createNotifier, NOTIFY_KINDS } from './notify.js';
import { createAuditSink } from './audit.js';
import { createTraceStore } from './trace-store.js';
import { createTimeline, decisionSourceOf, failureCategoryOf, FAILURE_CATEGORIES } from './stages.js';
import { monotonicNowMs } from '../monotonic-clock.js';
import { humanFallbackAllowed } from '../core/session-kind.js';

/** 结算后等待记录写入的上限：磁盘卡住不拖住宿主应答，未写完的由停止收尾继续。 */
const RECORD_WAIT_MS = 1500;

const HUMAN_KINDS = Object.freeze(['human-allow', 'human-deny']);
const REVIEW_KINDS = Object.freeze(['model-allow', 'model-deny', 'timeout', 'failure']);

/** 安全取数。 */
const safe = (fn, fallback = undefined) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/** 参数摘要：只取命令文本与键名，不复制全文（design §8.4）。 */
export function argsSummaryOf(args) {
  if (args === null || typeof args !== 'object') return typeof args === 'string' ? args.slice(0, 200) : undefined;
  const command = typeof args.command === 'string' ? args.command : typeof args.cmd === 'string' ? args.cmd : '';
  const keys = Object.keys(args).slice(0, 16).join(',');
  return command ? `${command.slice(0, 240)}${command.length > 240 ? '…' : ''} [${keys}]` : `[${keys}]`;
}

/** 来源标注：未提供就是未提供，不从结果倒推。 */
const sourceText = (value) => (typeof value === 'string' && value.length > 0 ? value : 'not-provided');

/** 审查尝试次数：W5 返回逐次明细数组，旧端口返回数字；两者都如实换算为次数。 */
const attemptsOf = (verdict) => (Array.isArray(verdict?.attempts)
  ? verdict.attempts.length
  : Number.isSafeInteger(verdict?.attempts) ? verdict.attempts : undefined);

/**
 * 建立运行时。
 * @param {object} deps
 * @param {{read: Function}} deps.config - 配置读取门（`createConfigGate`）。
 * @param {Record<string, () => unknown>} [deps.services] - 宿主服务读取器。
 * @param {object} deps.lifecycle - 生命周期句柄。
 * @param {(binding: object, ctx: {cfg: object, signal: AbortSignal, deadlineAt?: number, remainingMs?: number, approvalId?: string, route?: object, language?: string}) => Promise<object>} [deps.review] - W5 审查端口。
 * @param {(binding: object, ctx: {cfg: object, signal: AbortSignal}) => Promise<object|undefined>} [deps.assemble] - W2 材料装配端口（取得运行位后调用）。
 * @param {(binding: object, cfg: object) => Promise<object|undefined>|object|undefined} [deps.resolveRoute] - W5 路由快照端口：`{provider, model, effort, layer, fallbackReason}`。
 * @param {(agent: object, text: string) => void|Promise<void>} [deps.deliver] - 通知投递（`agent.inject`）。
 * @param {(text: string, patterns: string[]) => Promise<string>|string} [deps.redact] - 出口敏感内容处理（隔离实现由装配方注入）。
 * @param {(agent: object, info: object) => unknown} [deps.registerIdentity] - H4 身份登记端口（透传 gate）。
 * @param {string} [deps.recordsDir] - 记录目录；缺省不建存储（两个 trace 端点返回 `failed`）。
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
          reason: `人工作答先到（${String(answer?.kind)}），自动审查已中止`,
          failureCategory: 'human-answered',
          stage: 'reviewing',
          human: answer,
        };
      }
      return job.reviewVerdict;
    };

    // 审查预算为 0：立即到点，不开始模型尝试（design §6.6）。
    if (reviewTimeoutMs === 0) {
      job.reviewVerdict = { kind: 'timeout', reason: 'reviewer.timeoutMs=0，审查预算立即到点', failureCategory: 'review-budget', stage: 'screened' };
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

    // 路由快照（请求进入时绑定；调度按路由限流）。
    let route;
    if (typeof deps.resolveRoute === 'function') {
      try {
        route = await deps.resolveRoute(binding, cfg);
      } catch (error) {
        route = { fallbackReason: `resolve-route-failed: ${String(error?.message ?? error)}` };
      }
      if (route !== null && route !== undefined && typeof route === 'object') {
        binding.route = route;
        job.route = route;
      }
    }
    const routeKey = routeKeyOf(route);

    // 申请运行位：排队期间也能被抢答或取消。卡片只在真正进入 queued（或取得运行位）后出现。
    const queueSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, abortEarly.signal].filter((item) => item !== undefined)) : signal;
    const slotPromise = scheduler.acquire({
      sessionId,
      route: routeKey,
      signal: queueSignal,
      queueTimeoutMs: Number.isSafeInteger(concurrency.queueTimeoutMs) ? concurrency.queueTimeoutMs : 30000,
      reviewDeadlineAt,
      onQueued: () => {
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
      const stage = slot.reason === 'cancelled' ? (job.queued ? 'queued' : 'screened') : 'queued';
      job.timeline.enter(stage);
      let verdict;
      if (slot.reason === 'cancelled') {
        verdict = { kind: 'cancelled', reason: 'request cancelled while queued', stage };
      } else if (slot.reason === 'review-budget') {
        // 需求 §4.2：审查预算在排队期间耗尽按装配环节超时结算，并说明实际发生在排队；
        // 只有 queueTimeoutMs 自身先到才是排队超时。
        job.timeline.enter('assembling');
        verdict = {
          kind: 'timeout',
          reason: '装配环节超时（实际发生在排队）：审查预算在排队期间耗尽',
          failureCategory: 'assemble-timeout',
          stage: 'assembling',
          waitedMs: slot.waitedMs,
          occurredWhileQueued: true,
        };
      } else {
        const reason = slot.reason === 'queue-full'
          ? `排队队列已满（queueMax=${concurrency.queueMax ?? 8}），未进入审查`
          : `排队超时（${Math.round(slot.waitedMs)}ms），未进入审查`;
        verdict = { kind: 'timeout', reason, failureCategory: FAILURE_CATEGORIES.includes(slot.reason) ? slot.reason : 'queue-timeout', stage: 'queued', waitedMs: slot.waitedMs };
      }
      job.reviewVerdict = verdict;
      human.endReviewPhase(binding.approvalId, verdict.stage);
      return verdict;
    }
    job.reviewStarted = true;
    job.timeline.enter('assembling');
    const queueMs = job.timeline.queueMs;
    const budgetLeft = () => (queueCounts ? reviewDeadlineAt - mono() : reviewTimeoutMs - (mono() - job.t0Mono - queueMs));
    const left = budgetLeft();
    if (left <= 0) {
      job.reviewVerdict = {
        kind: 'timeout',
        reason: job.queued === true ? '装配环节超时（实际发生在排队）：审查预算在排队期间耗尽' : '装配前审查预算已耗尽',
        failureCategory: 'assemble-timeout',
        stage: 'assembling',
        ...(job.queued === true ? { occurredWhileQueued: true } : {}),
      };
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
        if (timedOut) return { kind: 'timeout', reason: '装配超时：审查总时限已耗尽', failureCategory: 'assemble-timeout', stage: 'assembling' };
        return { kind: 'failure', reason: `装配失败：${String(error?.message ?? error)}`, failureCategory: 'assemble-failed', stage: 'assembling' };
      }
      // 不在此进入 `reviewing`：真实装配在审查端口内完成，端口经 `reviewCtx.onStage` 上报装配结束与
      // 模型请求开始（design §7.1），这样 assembleMs 才是真实装配耗时，装配失败也落在 `assembling`。
      try {
        return normalizeVerdict(await deps.review(binding, reviewCtx), binding, cfg);
      } catch (error) {
        // 端口抛错时按端口最后上报的阶段归类：装配中抛错是装配失败/装配超时，不是审查故障。
        const at = job.timeline?.stage ?? 'reviewing';
        const assembling = at === 'assembling';
        if (timedOut) return { kind: 'timeout', reason: assembling ? '装配超时：审查总时限已耗尽' : '审查超时：总时限已耗尽', failureCategory: assembling ? 'assemble-timeout' : 'review-timeout', stage: at };
        return { kind: 'failure', reason: `review threw: ${String(error?.message ?? error)}`, failureCategory: assembling ? 'assemble-failed' : 'review-failed', stage: at };
      }
    })();
    let verdict;
    try {
      if (earlyAnswer === undefined) {
        verdict = await reviewWork;
      } else {
        const raced = await Promise.race([reviewWork.then((value) => ({ side: 'review', value })), earlyAnswer.then((value) => ({ side: 'human', value }))]);
        if (raced.side === 'human') {
          // 人工作答先到：使用人工结果，中止自动审查并等待其退出（资源归还后才算静止）。
          controller.abort(new Error('human answered during review'));
          human.endReviewPhase(binding.approvalId, 'reviewing');
          await reviewWork.catch(() => undefined);
          return earlyVerdictOf(raced.value);
        }
        verdict = raced.value;
        // 模型结论先兑现但人工答复也已经收到：人工结果优先（design §7.2「人工作答先到」），
        // 接收时刻由人工通道在 RPC 进入时记录，不因 Promise 回调顺序改变结论。
        if (humanAnswer !== undefined) {
          controller.abort(new Error('human answered before settlement'));
          human.endReviewPhase(binding.approvalId, 'reviewing');
          await reviewWork.catch(() => undefined);
          return earlyVerdictOf(humanAnswer);
        }
        human.endReviewPhase(binding.approvalId, 'reviewing');
      }
    } finally {
      cancelTimer(timer);
      signal.removeEventListener?.('abort', onAbort);
    }
    // 真实 W5 在外部 abort 时返回 cancelled/failure，而不是抛错；本端口自己到点时必须按 timeout 归类，
    // 不能把审查预算耗尽记成故障或用户取消。模型已给出的明确允许/拒绝仍以模型结论为准。
    // 到点时所处的阶段以端口上报为准（结论自带 stage 时优先）：装配中到点是装配超时，不是审查超时。
    if (timedOut === true && verdict.kind !== 'model-allow' && verdict.kind !== 'model-deny') {
      const timeoutStage = typeof verdict.stage === 'string' ? verdict.stage : (job.timeline?.stage ?? 'reviewing');
      verdict = {
        ...verdict,
        kind: 'timeout',
        reason: timeoutStage === 'assembling' ? '装配超时：审查总时限已耗尽' : '审查超时：总时限已耗尽',
        failureCategory: timeoutStage === 'assembling' ? 'assemble-timeout' : 'review-timeout',
        stage: timeoutStage,
        timedOut: true,
      };
    }
    job.reviewVerdict = verdict;
    return verdict;
  }

  /**
   * 把 W5 返回的判定折成端口契约；未知类别按 failure（不产生允许）。
   * 模型拒绝且 `fallback=ask` 可转人工时折成 `failure` 并标 `modelDeny`，让 gate 走转交分支（见模块头注）。
   */
  function normalizeVerdict(verdict, binding, cfg) {
    let next;
    if (verdict === null || verdict === undefined || typeof verdict !== 'object') next = { kind: 'failure', reason: 'invalid review verdict: undefined', failureCategory: 'invalid-verdict', stage: 'reviewing' };
    else if (!REVIEW_KINDS.includes(verdict.kind)) next = { ...verdict, kind: 'failure', reason: `invalid review verdict: ${String(verdict.kind)}`, failureCategory: 'invalid-verdict' };
    else next = verdict;
    if (next.kind === 'timeout' && next.failureCategory === undefined) next = { ...next, failureCategory: 'review-timeout' };
    if (next.kind === 'failure' && next.failureCategory === undefined) next = { ...next, failureCategory: 'review-failed' };
    // 人工已先作答时不折成转交：人工结果已是本次审批的有效结论，不再开第二张卡。
    if (next.kind === 'model-deny' && next.humanAnswered !== true && cfg?.fallback === 'ask' && humanFallbackAllowed(binding?.sessionInfo)) {
      next = { ...next, kind: 'failure', modelDeny: true, failureCategory: 'model-deny', stage: 'reviewing' };
    }
    return next;
  }

  // ── 人工转交端口（gate 在未取得允许且 fallback=ask 时调用） ─────────────────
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
    else if (review?.kind === 'timeout') {
      if (review.failureCategory === 'assemble-timeout'
        || (review.failureCategory === 'review-budget' && review.stage === 'screened')) cause = 'assemble-timeout';
      else if (review.failureCategory === 'queue-timeout' || review.failureCategory === 'queue-full') cause = 'queue-timeout';
      else cause = 'timeout';
    }
    ensureTimeline(job).enter('waiting-human');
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
    });
    if (opened) {
      // 人工待决通知（design §7.7）：卡片实际出现后发送；不写成最终拒绝。
      const remaining = human.pendingState(sessionId).entries.find((entry) => entry.approvalId === binding.approvalId)?.remainingMs;
      audit.record({ phase: 'handoff', sid: sessionId, id: binding.approvalId, callId: binding.callId, tool: binding.toolName, stage: 'waiting-human', reason: cause });
      job.humanPendingNotify = track(notifier.notify({ kind: 'human-pending', binding, agent: job.agent, stage: 'waiting-human', cause, remainingMs: remaining, decision: { reason: review?.reason ?? '' } }));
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
        finish({ kind: 'cancelled', reason: 'request cancelled while waiting for human', stage: 'waiting-human' });
      };
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      result.then(
        (value) => finish(value),
        (error) => finish({ kind: 'failure', reason: `human handoff failed: ${String(error?.message ?? error)}`, stage: 'waiting-human' }),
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
   * 规则命中不套安全拒绝文案，模型拒绝才附英文约束。没有 gate 条目时按端口观察兜底。
   * @returns {{kind: string, rule?: unknown, stage: string, reason?: string, risk?: unknown, source?: string}|undefined}
   */
  function noticeOf(job, binding) {
    const notice = job.gateNotice;
    if (notice !== undefined) {
      const stage = typeof notice.stage === 'string' && notice.stage.length > 0 ? notice.stage : (job.timeline?.stage ?? 'reviewing');
      const mapped = {
        hard: 'rule-deny',
        'deny-pattern': 'rule-deny',
        ceiling: 'rule-deny',
        'unknown-subject': 'rule-deny',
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
      };
    }
    if (binding?.hardDeny?.hit === true) return { kind: 'rule-deny', rule: binding.hardDeny.rule ?? 'H', stage: 'screened' };
    if (binding?.denyScan?.hit === true) return { kind: 'rule-deny', rule: 'denyPatterns', stage: 'screened' };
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
    const route = job.route ?? {};
    const provider = typeof verdict.provider === 'string' ? verdict.provider : route.provider;
    const model = typeof verdict.model === 'string' ? verdict.model : route.model;
    // 人工抢答时没有模型结论：不从人工结果倒推模型等级或结论（design §5.5「记录区分」）。
    const modelOutcome = typeof verdict.modelOutcome === 'string'
      ? verdict.modelOutcome
      : verdict.humanAnswered === true ? undefined
        : verdict.modelDeny === true || verdict.kind === 'model-deny' ? 'deny'
          : verdict.kind === 'model-allow' ? 'allow'
            : verdict.kind === 'timeout' || verdict.kind === 'failure' ? verdict.kind : undefined;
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
      rationale: verdict.humanAnswered === true
        ? (verdict.human?.note || verdict.reason || undefined)
        : verdict.rationale ?? (verdict.kind === 'model-deny' || verdict.modelDeny === true || verdict.kind === 'failure' || verdict.kind === 'timeout' ? verdict.reason : undefined),
      riskSource: sourceText(verdict.riskSource),
      authorizationSource: sourceText(verdict.authorizationSource),
      rationaleSource: sourceText(verdict.rationaleSource),
      requestedProvider: route.provider,
      requestedModel: route.model,
      actualProvider: provider,
      actualModel: model,
      effort: typeof verdict.effort === 'string' ? verdict.effort : route.effort,
      routeLayer: route.layer,
      fallbackReason: route.fallbackReason,
      contextSources: verdict.contextSources,
      contextOmissions: verdict.contextOmissions,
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
    };
  };

  /** 结算行（唯一最终结果）。 */
  const settleRowOf = (job, decision) => {
    const stage = job.timeline?.stage ?? 'settled';
    const category = failureCategoryOf(decision, stage);
    return {
      ...reviewRowOf(job),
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
      failureStage: category === undefined ? undefined : stage,
      rationale: decision.reason ?? reviewRowOf(job).rationale,
    };
  };

  /** gate 终态类别闭集（`gate.stats.lastDecision` 的冒号后段）；`error` 已折成 failure。 */
  const GATE_KINDS = Object.freeze([
    'hard', 'deny-pattern', 'ceiling', 'unknown-subject', 'model-allow', 'model-deny',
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
          : rule === 'ceiling' ? 'ceiling' : rule === 'unknown-subject' ? 'unknown-subject' : 'failure';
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

  /** 结算后的统一出口：先记录与审计，再发送通知。 */
  async function settle(job, outcome, lastDecision) {
    const decision = inferDecision(job, outcome, lastDecision);
    job.decision = decision;
    job.timeline?.settle();
    const binding = job.binding ?? {};
    const sessionId = sessionKeyOf(binding) || binding.sessionInfo?.id;
    const route = job.route ?? {};
    const verdict = job.reviewVerdict ?? {};
    const stage = job.timeline?.stage;
    // 通知规格（design §7.7）：人工直接作答与取消不通知；规则命中不套安全拒绝文案。
    const notice = noticeOf(job, binding);
    let spec;
    if (decision.kind === 'cancelled' || HUMAN_KINDS.includes(decision.kind)) spec = undefined;
    else if (decision.kind === 'model-allow') {
      spec = { kind: 'allowed', binding, agent: job.agent, decision, stage, risk: notice?.risk };
    } else if (decision.kind === 'plugin-stopped') {
      spec = { kind: 'stopped', binding, agent: job.agent, decision, stage };
    } else {
      const kind = decision.kind === 'model-deny'
        ? 'model-deny'
        : notice?.kind ?? (decision.kind === 'timeout' || decision.kind === 'failure' ? decision.kind : 'rule-deny');
      spec = {
        kind: NOTIFY_KINDS.includes(kind) && kind !== 'allowed' && kind !== 'human-pending' ? kind : 'failure',
        rule: notice?.rule,
        binding,
        agent: job.agent,
        decision: { kind: decision.kind, reason: decision.reason, rule: notice?.rule },
        stage: decision.stage ?? stage,
        attempts: attemptsOf(verdict),
        // 通知里的“已用”是预算口径（含装配、不含排队），与记录里分列的模型审查 reviewMs 不同。
        elapsedMs: job.timeline?.elapsedMs,
        failureCategory: decision.failureCategory ?? verdict.failureCategory,
        occurredWhileQueued: verdict.occurredWhileQueued === true,
        risk: notice?.risk ?? verdict.risk,
        source: notice?.source,
      };
    }
    const category = failureCategoryOf(decision, stage ?? 'settled');
    const writes = [];
    if (store !== undefined && typeof job.approvalId === 'string' && sessionId) {
      // 规则直拒没有审查端口，但仍需一条可回读的 review 行，与 settle 行成对。
      const ruleNotice = ['hard', 'deny-pattern', 'ceiling', 'unknown-subject'].includes(job.gateNotice?.kind);
      if (job.reviewStarted === true || ruleNotice) writes.push(track(store.record(reviewRowOf(job))));
      writes.push(track(store.record(settleRowOf(job, decision))));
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
      route: typeof route.provider === 'string' ? `${route.provider}/${route.model ?? ''}` : verdict.model,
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
    // 记录写入有界等待：执行位在写入静止后释放；超时未写完的由停止收尾继续。
    if (writes.length > 0) {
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
    if (spec !== undefined) {
      job.notifyPromise = track(notifier.notify(spec).then((result) => {
        job.notifyResult = result;
        return result;
      }));
    }
    return decision;
  }

  // ── 宿主入口 ─────────────────────────────────────────────────────────────
  /**
   * `approval/request`：包住 gate 的入口，登记请求、结算后写记录与通知、释放执行位。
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
    try {
      let outcome;
      try {
        outcome = await gate.onApprovalRequest(req, next);
      } catch (error) {
        // gate 自身承诺不抛；宿主 `next()` 抛出等意外仍不得越过插件入口（design §2.10）。
        const reason = `approval handler threw: ${String(error?.message ?? error)}`;
        audit.record({ phase: 'error', sid: sessionId, action: 'handler-threw', reason });
        if (job.claimed && job.timeline !== undefined) {
          await settle(job, 'unavailable', undefined);
        }
        return 'unavailable';
      }
      const lastDecision = gate.stats.lastDecision;
      if (job.claimed) {
        await settle(job, outcome, lastDecision);
      } else if (typeof lastDecision === 'string' && !lastDecision.startsWith('passthrough') && lastDecision !== 'cancelled') {
        // gate 在端口前已结算（绑定前故障等）：没有审批 id，只留审计。
        audit.record({ phase: 'decide', sid: sessionId, id: '-', stage: 'intake', source: 'unknown', outcome: String(outcome), reason: `settled before binding: ${lastDecision}` });
      }
      return outcome;
    } finally {
      try {
        unqueueJob();
        if (job.claimed && typeof job.approvalId === 'string') {
          claimedJobs.delete(job.approvalId);
          human.release(job.approvalId, 'settled');
        }
        job.slot?.release?.();
      } catch {
        // 释放失败不影响已返回的结果。
      }
      jobs.delete(job);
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
    onAgentDisposed: gate.onAgentDisposed,
    onAgentCreated: gate.onAgentCreated,
    /** 设置保存后调用：重算容量与记录参数。 */
    reconfigure,
    /** 卡片状态（design §7.2）。 */
    pendingState: (sessionId) => human.pendingState(sessionId),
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
    /** 记录列表与详情（design §8.6）。 */
    traceRecords: (sessionId) => (store === undefined ? { status: 'failed', records: [], hasUnpersisted: false, reason: 'store-unavailable' } : store.list(sessionId)),
    traceRecord: (sessionId, approvalId) => (store === undefined ? { status: 'failed', record: null, reason: 'store-unavailable' } : store.detail(sessionId, approvalId)),
    /** 安装/迁移状态读取（design §9.5.1）；未注入端口时如实报告不可用。 */
    migrationState: () => (installState === undefined
      ? { ok: false, hasPendingChange: false, reason: 'install-state-unavailable' }
      : installState.status()),
    /** 设置页一次性接受数据发送变化；幂等，写失败如实返回。 */
    acceptDataSending: () => (installState === undefined
      ? { ok: false, changed: false, error: 'install-state-unavailable' }
      : installState.accept()),
    /** 停止收尾：等待记录落定并清扫；返回未持久化数量。可重复调用。 */
    async stop() {
      human.stopAll('plugin-stopped');
      scheduler.drain('cancelled');
      await idle();
      const flushed = store === undefined ? { ok: true, unpersisted: 0, sessions: 0 } : await store.flush();
      await audit.flush();
      return { ...flushed, scheduler: scheduler.stats(), human: human.stats() };
    },
    idle,
    /** 诊断快照。 */
    stats: () => ({
      gate: gate.stats,
      scheduler: scheduler.stats(),
      human: human.stats(),
      audit: audit.stats(),
      store: store?.stats() ?? null,
      jobs: jobs.size,
      pendingExtras: extras.size,
    }),
  };
}

export default createRuntime;
