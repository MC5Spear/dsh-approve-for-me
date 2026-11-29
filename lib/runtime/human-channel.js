/**
 * 人工卡片通道（design §7.2、§7.3、§7.5；需求 §4.1）。
 *
 * 同一审批 id 对应一张卡片与同一状态源：审查期间显示的可作答卡片（`phase='review'`）与
 * 审查结束后转人工的卡片（`phase='handoff'`）共用登记，切换阶段不更换审批 id。
 *
 * 两种计时（design §7.5）：`timeoutFrom='request'` 的人工截止是请求进入时刻加 `human.timeoutMs`，
 * 转人工只用剩余时间；`timeoutFrom='handoff'` 从实际转人工时刻起算。`human.timeoutMs=0` 或
 * 已经到点时立即超时、不显示可答卡片。
 *
 * 卡片倒计时与人工仲裁分开（design §7.5、§10.4）：审查阶段显示审查预算的真实剩余，
 * 转人工后显示人工等待的剩余；人工截止只用于作答有效性与可答性判定，不冒充审查倒计时。
 * 审查截止由运行时在可知时写入（`setReviewDeadline`）——排队默认不消耗审查预算时未知，
 * 取得执行位后才确定；排队计入审查预算时登记即已知。审查预算到点仍由运行时中止审查，
 * 本模块不据此结束登记。
 *
 * 作答有效性（design §7.2）：应答 RPC 在进入时用单调时钟记录接收时刻；接收时刻在截止之前的答复
 * 有效，即使服务端随后处理时已略过截止。超时任务与有效答复都通过同一登记竞争：先到者兑现，
 * 之后另一方成为迟到（`release` 后的点击返回 `no-pending`，不改判、不重复通知）。
 *
 * 审查期间的人工截止到点只让卡片失效，不结束审查：`awaitAnswer` 只在真实作答时兑现，
 * 审查先结算时由调用方 `endReviewPhase` 断开抢答等待并让卡片不可答。
 *
 * 委派子代理没有人工备用：调用方不会为其 `open`；即便误传，`answer` 也返回 `no-pending`，
 * 不创建可答状态。
 *
 * 本模块是内存态，随运行时生命周期存在；不写宿主事件。时钟与计时器可注入。
 * @module dsh-approve-for-me/runtime/human-channel
 */
import { monotonicNowMs, wallNowMs, nextArrivalSequence } from '../monotonic-clock.js';
import { PENDING_CAUSES } from './stages.js';

/** 卡片命令文本的字节上限（只影响显示，不影响审批）。 */
const COMMAND_MAX_BYTES = 2048;

/** 只保留有限数（其余按未知处理，不从其它值推断截止）。 */
const finiteOrUndefined = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** 按字节上限截断显示文本（退到完整 UTF-8 边界）。 */
function clipText(text, maxBytes) {
  if (typeof text !== 'string') return '';
  const bytes = Buffer.from(text, 'utf8');
  if (maxBytes <= 0 || bytes.length <= maxBytes) return text;
  // 省略号本身占 3 字节：保留空间，保证结果总字节不超上限。
  let end = Math.max(0, maxBytes - 3);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString('utf8')}…`;
}

/**
 * 从已绑定参数取命令文本：只认顶层 `command`／`cmd` 字符串。
 * @param {unknown} args
 * @returns {string}
 */
export function commandTextOf(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return '';
  if (typeof args.command === 'string') return args.command;
  if (typeof args.cmd === 'string') return args.cmd;
  return '';
}

/**
 * 建立人工通道。
 * @param {object} [deps]
 * @param {() => number} [deps.now] - 单调毫秒（缺省 `monotonicNowMs`）。
 * @param {() => number} [deps.wallNow] - 墙钟毫秒（缺省 `wallNowMs`）。
 * @param {Function} [deps.setTimeout]
 * @param {Function} [deps.clearTimeout]
 * @returns {object} 通道句柄。
 */
export function createHumanChannel({ now = monotonicNowMs, wallNow = wallNowMs, setTimeout: schedule = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout } = {}) {
  /** approvalId → 登记项。 */
  const entries = new Map();
  let revision = 0;
  const stats = { opened: 0, handoffs: 0, answered: 0, late: 0, timedOut: 0, released: 0 };

  const monoAt = () => {
    try {
      const value = now();
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const wallAt = () => {
    try {
      const value = wallNow();
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };

  const detach = (entry) => {
    if (entry.timer !== undefined) cancel(entry.timer);
    entry.timer = undefined;
    if (entries.get(entry.approvalId) === entry) entries.delete(entry.approvalId);
    revision += 1;
  };

  /** 按请求进入时刻或转人工时刻设定人工截止；返回剩余毫秒（非正数＝已到点）。 */
  const armDeadline = (entry) => {
    const at = monoAt();
    if (at === undefined) {
      entry.deadlineMono = Number.NEGATIVE_INFINITY;
      entry.deadlineAt = undefined;
      return 0;
    }
    if (entry.timeoutFrom === 'handoff') {
      entry.deadlineMono = at + entry.timeoutMs;
      entry.deadlineAt = wallAt() !== undefined ? wallAt() + entry.timeoutMs : undefined;
    } else {
      entry.deadlineMono = entry.t0Mono + entry.timeoutMs;
      entry.deadlineAt = entry.t0Wall !== undefined ? entry.t0Wall + entry.timeoutMs : undefined;
    }
    return entry.deadlineMono - at;
  };

  /**
   * 结束登记：兑现转人工等待；审查期间的抢答等待只在真实作答时兑现。
   */
  const finish = (entry, result) => {
    if (entry.settled) return;
    entry.settled = true;
    entry.answerable = false;
    detach(entry);
    entry.result = result;
    const reviewResolve = entry.reviewResolve;
    const handoffResolve = entry.resolve;
    entry.reviewResolve = undefined;
    entry.resolve = undefined;
    if (result.kind === 'human-allow' || result.kind === 'human-deny') reviewResolve?.(result);
    handoffResolve?.(result);
  };

  /** 审查期间人工截止到点：卡片失效，审查照常进行。 */
  const expire = (entry) => {
    if (entry.settled) return;
    stats.timedOut += 1;
    finish(entry, { kind: 'timeout', reason: 'human-timeout', failureCategory: 'human-timeout', stage: entry.phase === 'review' ? 'reviewing' : 'waiting-human', at: wallAt() });
  };

  const startTimer = (entry) => {
    const at = monoAt();
    if (at === undefined || entry.deadlineMono === undefined) return;
    const remaining = entry.deadlineMono - at;
    if (remaining <= 0) {
      expire(entry);
      return;
    }
    entry.timer = schedule(() => {
      entry.timer = undefined;
      // 计时器可能略早于单调截止触发：到点才超时，否则按剩余时间再等。
      const left = entry.deadlineMono - (monoAt() ?? Number.POSITIVE_INFINITY);
      if (left > 0) {
        startTimer(entry);
        return;
      }
      expire(entry);
    }, remaining);
  };

  const ensureEntry = (info) => {
    const existing = entries.get(info.approvalId);
    if (existing !== undefined) return existing;
    const entry = {
      approvalId: info.approvalId,
      sessionId: info.sessionId,
      agent: info.agent,
      binding: info.binding,
      phase: 'review',
      stage: info.stage,
      cause: undefined,
      reason: '',
      t0Mono: info.t0Mono ?? monoAt(),
      t0Wall: info.t0Wall ?? wallAt(),
      timeoutMs: info.timeoutMs,
      timeoutFrom: info.timeoutFrom ?? 'request',
      deadlineMono: undefined,
      deadlineAt: undefined,
      // 审查阶段倒计时（design §7.5、§10.4）：与人工截止分开，`project` 按阶段取用。
      reviewDeadlineMono: finiteOrUndefined(info.reviewDeadlineMono),
      reviewDeadlineAt: finiteOrUndefined(info.reviewDeadlineAt),
      answerable: true,
      openedAtMono: monoAt(),
      updatedAt: wallAt(),
      timer: undefined,
      settled: false,
      resolve: undefined,
      reviewResolve: undefined,
      reviewPromise: undefined,
      result: undefined,
      seq: nextArrivalSequence(),
    };
    entries.set(entry.approvalId, entry);
    stats.opened += 1;
    revision += 1;
    return entry;
  };

  /**
   * 审查期间的可作答卡片：首次出现不早于进入 `queued`。已到点或 `timeoutMs=0` 时不登记，直接超时。
   * @param {object} info - `approvalId`、`sessionId`、`agent`、`binding`、`t0Mono`、`t0Wall`、`timeoutMs`、`timeoutFrom`、`stage`；
   *   另可带审查显示截止 `reviewDeadlineMono`／`reviewDeadlineAt`（design §7.5，未知则省略）。
   * @returns {{kind: 'opened'|'timeout'}|undefined}
   */
  function open(info) {
    if (!info || typeof info.approvalId !== 'string') return undefined;
    if (entries.has(info.approvalId)) return { kind: 'opened' };
    if (!Number.isFinite(info.timeoutMs) || info.timeoutMs <= 0) {
      stats.timedOut += 1;
      return { kind: 'timeout' };
    }
    const entry = ensureEntry(info);
    if (entry.timeoutFrom === 'request') {
      if (armDeadline(entry) <= 0) {
        expire(entry);
        return { kind: 'timeout' };
      }
      startTimer(entry);
    }
    return { kind: 'opened' };
  }

  /**
   * 审查期间的抢答等待：只在真实作答（human-allow／human-deny）时兑现；撤回、到点或审查先结算都不兑现。
   * @param {string} approvalId
   * @returns {Promise<object>|undefined} 没有登记时 `undefined`。
   */
  function awaitAnswer(approvalId) {
    const entry = entries.get(approvalId);
    if (entry === undefined || entry.settled) return undefined;
    if (entry.reviewPromise !== undefined) return entry.reviewPromise;
    entry.reviewPromise = new Promise((resolve) => {
      entry.reviewResolve = resolve;
    });
    return entry.reviewPromise;
  }

  /**
   * 更新卡片阶段（审查中卡片从 queued／assembling 进入 reviewing）；不改变可答性。
   * @param {string} approvalId
   * @param {string} stage
   * @returns {boolean} 是否更新了未结算的登记。
   */
  function markStage(approvalId, stage) {
    const entry = entries.get(approvalId);
    if (entry === undefined || entry.settled) return false;
    if (typeof stage === 'string' && stage.length > 0) entry.stage = stage;
    entry.updatedAt = wallAt();
    revision += 1;
    return true;
  }

  /**
   * 更新审查阶段的显示截止（design §7.5、§10.4）：排队默认不消耗审查预算时截止未知，
   * 取得执行位后才确定；排队计入审查预算时登记即已知。该截止只服务卡片倒计时，
   * 审查预算到点仍由运行时中止审查，不在这里结束登记或改变可答性。
   * @param {string} approvalId
   * @param {{deadlineMono?: number, deadlineAt?: number}} [deadline]
   * @returns {boolean} 是否更新了未结算的登记。
   */
  function setReviewDeadline(approvalId, deadline = {}) {
    const entry = entries.get(approvalId);
    if (entry === undefined || entry.settled) return false;
    const mono = finiteOrUndefined(deadline?.deadlineMono);
    if (mono === undefined) return false;
    entry.reviewDeadlineMono = mono;
    entry.reviewDeadlineAt = finiteOrUndefined(deadline?.deadlineAt);
    entry.updatedAt = wallAt();
    revision += 1;
    return true;
  }

  /**
   * 审查已结算：断开抢答等待并让卡片不可答。转人工时由 `handoff` 重新开放。
   * @param {string} approvalId
   * @param {string} [stage]
   */
  function endReviewPhase(approvalId, stage) {
    const entry = entries.get(approvalId);
    if (entry === undefined || entry.settled) return false;
    entry.reviewResolve = undefined;
    entry.answerable = false;
    if (stage !== undefined) entry.stage = stage;
    entry.updatedAt = wallAt();
    revision += 1;
    return true;
  }

  /**
   * 转人工：同一登记切到 `handoff`，按 `timeoutFrom` 起算截止并等待作答。
   * 已到点、`timeoutMs=0` 时不显示卡片，`opened=false` 且 `result` 立即以超时兑现。
   * @param {object} info - 同 `open`，另带 `cause`（`deny`／`error`／`timeout`／`queue-timeout`）与 `reason`。
   * @returns {{opened: boolean, result: Promise<{kind: 'human-allow'|'human-deny'|'timeout'|'closed', outcome?: string, note?: string, reason?: string}>}}
   */
  function handoff(info) {
    const timeoutResult = (reason, stage) => {
      stats.timedOut += 1;
      return { opened: false, result: Promise.resolve({ kind: 'timeout', reason, failureCategory: 'human-timeout', stage }) };
    };
    if (!info || typeof info.approvalId !== 'string') return timeoutResult('human-unavailable', 'waiting-human');
    if (!Number.isFinite(info.timeoutMs) || info.timeoutMs <= 0) return timeoutResult('human-timeout', 'waiting-human');
    const entry = ensureEntry(info);
    if (entry.settled) {
      // 审查期间卡片已到点失效：转人工只用剩余时间，没有剩余即超时。
      return timeoutResult('human-timeout', 'waiting-human');
    }
    entry.phase = 'handoff';
    entry.stage = 'waiting-human';
    entry.cause = PENDING_CAUSES.includes(info.cause) ? info.cause : 'error';
    entry.reason = typeof info.reason === 'string' ? info.reason : '';
    entry.answerable = true;
    entry.updatedAt = wallAt();
    stats.handoffs += 1;
    revision += 1;
    // 审查期间卡片的计时器按转人工计时口径重新起算，不让旧计时器与新的并存。
    if (entry.timer !== undefined) {
      cancel(entry.timer);
      entry.timer = undefined;
    }
    if (armDeadline(entry) <= 0) {
      expire(entry);
      return { opened: false, result: Promise.resolve(entry.result) };
    }
    const promise = new Promise((resolve) => {
      entry.resolve = resolve;
    });
    startTimer(entry);
    return { opened: true, result: promise };
  }

  /**
   * 兑现一条人工应答。接收时刻由调用方在 RPC 进入时用单调时钟记录。
   * @param {object} params
   * @param {string} params.sessionId
   * @param {string} params.approvalId
   * @param {'allowed-once'|'rejected'} params.outcome
   * @param {string} [params.note] - 自由文本说明，不改变结论。
   * @param {number} [params.receivedAtMono] - 接收时刻（单调毫秒）；缺省现读。
   * @returns {{status: 'answered'|'no-pending'|'not-answerable', late?: boolean}}
   */
  function answer({ sessionId, approvalId, outcome, note, receivedAtMono }) {
    if (typeof sessionId !== 'string' || typeof approvalId !== 'string') return { status: 'no-pending' };
    if (outcome !== 'allowed-once' && outcome !== 'rejected') return { status: 'no-pending' };
    const entry = entries.get(approvalId);
    if (entry === undefined || entry.settled || entry.sessionId !== sessionId) return { status: 'no-pending' };
    if (entry.answerable !== true) return { status: 'not-answerable' };
    const at = typeof receivedAtMono === 'number' && Number.isFinite(receivedAtMono) ? receivedAtMono : monoAt();
    if (at === undefined) return { status: 'no-pending' };
    if (entry.deadlineMono !== undefined && at > entry.deadlineMono) {
      stats.late += 1;
      return { status: 'no-pending', late: true };
    }
    stats.answered += 1;
    finish(entry, {
      kind: outcome === 'allowed-once' ? 'human-allow' : 'human-deny',
      outcome,
      note: typeof note === 'string' ? note.slice(0, 500) : '',
      receivedAtMono: at,
      receivedAt: wallAt(),
      seq: nextArrivalSequence(),
      stage: entry.phase === 'review' ? 'reviewing' : 'waiting-human',
    });
    return { status: 'answered' };
  }

  /**
   * 撤回登记（结算、取消或停止时）。之后的点击无效。
   * @param {string} approvalId
   * @param {'settled'|'cancelled'|'plugin-stopped'} reason
   */
  function release(approvalId, reason = 'settled') {
    const entry = entries.get(approvalId);
    if (entry === undefined) return false;
    stats.released += 1;
    finish(entry, { kind: 'closed', reason, stage: entry.phase === 'review' ? 'reviewing' : 'waiting-human' });
    return true;
  }

  /** 停止：撤回全部登记，等待中的按 `closed`／`plugin-stopped` 结束。 */
  function stopAll(reason = 'plugin-stopped') {
    for (const approvalId of [...entries.keys()]) release(approvalId, reason);
  }

  /** 单调截止的剩余毫秒；缺失为 `undefined`，时钟不可读按已到点 0。 */
  const remainingFrom = (deadlineMono) => {
    if (deadlineMono === undefined) return undefined;
    const at = monoAt();
    if (at === undefined) return 0;
    return Math.max(0, Math.floor(deadlineMono - at));
  };

  /** 人工截止的剩余毫秒。 */
  const remainingOf = (entry) => remainingFrom(entry.deadlineMono);

  /**
   * 卡片投影（design §7.2、§7.5、§10.4）：审查阶段的项目倒计时取审查预算的剩余，
   * 转人工后取人工等待的剩余；人工截止只决定可答性，不冒充审查倒计时。
   */
  const project = (entry) => {
    const reviewing = entry.phase === 'review';
    const humanRemaining = remainingOf(entry);
    const reviewRemaining = reviewing ? remainingFrom(entry.reviewDeadlineMono) : undefined;
    const remaining = reviewing ? reviewRemaining : humanRemaining;
    const wall = reviewing ? wallAt() : undefined;
    const deadlineKind = reviewing
      ? (entry.reviewDeadlineMono === undefined ? null : 'review')
      : (entry.deadlineMono === undefined ? null : 'human');
    const deadlineAt = reviewing
      ? (entry.reviewDeadlineMono === undefined
        ? null
        : (entry.reviewDeadlineAt ?? (wall !== undefined && reviewRemaining !== undefined ? wall + reviewRemaining : null)))
      : (entry.deadlineAt ?? null);
    const binding = entry.binding ?? {};
    return {
      approvalId: entry.approvalId,
      callId: typeof binding.callId === 'string' ? binding.callId : '',
      state: entry.phase === 'review' ? 'reviewing' : 'waiting-human',
      stage: entry.stage ?? 'reviewing',
      cause: entry.cause ?? '',
      reason: entry.reason,
      startedAt: entry.t0Wall,
      deadlineAt,
      deadlineKind,
      remainingMs: remaining,
      answerable: entry.answerable === true && !entry.settled && (humanRemaining === undefined || humanRemaining > 0),
      toolName: typeof binding.toolName === 'string' ? binding.toolName : '',
      command: clipText(commandTextOf(binding.arguments), COMMAND_MAX_BYTES),
      escalationReason: typeof binding.justification === 'string' ? binding.justification : typeof binding.requestReason === 'string' ? binding.requestReason : '',
      updatedAt: entry.updatedAt,
    };
  };

  return {
    open,
    awaitAnswer,
    markStage,
    setReviewDeadline,
    endReviewPhase,
    handoff,
    answer,
    release,
    stopAll,
    /** 某会话的卡片状态。 */
    pendingState(sessionId) {
      const rows = [];
      for (const entry of entries.values()) if (entry.sessionId === sessionId && !entry.settled) rows.push(project(entry));
      return { entries: rows, revision };
    },
    /** 侧栏：逐会话是否有仍有效且可作答的登记。 */
    pendingSessions(sessionIds) {
      const ids = Array.isArray(sessionIds) ? sessionIds.filter((id) => typeof id === 'string') : [];
      const actionable = new Set();
      for (const entry of entries.values()) {
        if (entry.settled || entry.answerable !== true) continue;
        const remaining = remainingOf(entry);
        if (remaining === 0) continue;
        actionable.add(entry.sessionId);
      }
      return { status: 'ok', entries: ids.map((sessionId) => ({ sessionId, actionable: actionable.has(sessionId), revision })), revision };
    },
    /** 诊断。 */
    stats() {
      return { ...stats, open: entries.size, revision };
    },
    get revision() {
      return revision;
    },
  };
}
