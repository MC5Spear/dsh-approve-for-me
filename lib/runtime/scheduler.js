/**
 * 三窗调度与等待队列（design §7.4、§7.5、§9.2；需求 §4.4、H6）。
 *
 * 三个维度都有可用槽位才启动审查：全局 `concurrency.max`、单会话 `concurrency.perSession`、
 * 模型路由 `concurrency.models`（未列出的路由没有额外限制）。等待队列全局合计容量
 * `concurrency.queueMax`（`0`＝不建立等待队列，无槽位时立即排队超时，design §9.2）；排队超过
 * `concurrency.queueTimeoutMs` 或（开关打开时）审查预算耗尽即结束。
 *
 * 不变量：
 * - 队列按进入顺序选择可启动的请求；某路由满载不阻止其他路由启动。
 * - 放宽容量后主动唤醒队列；收紧容量不抢占在途审查；缩小队列容量不丢弃已排队请求。
 * - 结果产生不等于工作退出：`release()` 由调用方在模型流、工具调用、人工等待与记录写入都静止后
 *   才调用，执行位在此之前不释放。
 * - 三层容量都先扣除进程级登记表里的保留位（design §7.4「停用时转存的保留位与三层扣除」）：
 *   `max(0, Cap_S − reservedSlots[S] − 本实例 S 在途)`、`max(0, globalMax − globalReserved − 本实例在途)`、
 *   `max(0, perSessionMax(A) − sessionReserved[A] − 本实例会话 A 在途)`。保留位数在**每次准入时**经注入的
 *   读取器现读登记表，不在建立调度器或重算容量时缓存：停用转存、迟到返回释放与重新启用都发生在
 *   调度器之外，缓存的读数会让新实例的第一次准入漏扣旧实例的保留位。未列入 `concurrency.models` 的路由
 *   没有路由上限，它的保留位只计入全局与会话两层。
 * - 排队等待不是安全结论：这里只返回 `queue-timeout`／`queue-full`／`review-budget`／`cancelled`，
 *   由调用方写成阶段原因；`queue-full` 只在 `queueMax>0` 且名额占满时出现。
 * - 入队时的排队时限与路由绑定，不因后续 `update()` 改变在途等待的预算。
 * - 交接处先复核等待者的排队截止：计时器可能晚于到点触发，已超过排队上限或审查预算的等待者按到期结算、
 *   不启动审查，空位让给其后的等待者。两个截止都已过去时按绝对截止的先到者归类（design §7.5），不只看预算；
 *   入队时已到期的请求（排队上限为 0，或预算截止不晚于此刻）同一口径，但没有进入排队阶段：不触发 `onQueueing`，
 *   失败结果带 `expiredBeforeQueue: true`，调用方据此区分「入队前已到期」与「排队中到期」（ISS-586）。
 *
 * 时钟与计时器可注入，便于离线验证竞态；本模块不接触宿主。
 * @module dsh-approve-for-me/runtime/scheduler
 */

/** 调度器返回的非启动原因闭集。 */
export const ACQUIRE_FAILURES = Object.freeze(['queue-timeout', 'queue-full', 'review-budget', 'cancelled']);

/**
 * 路由键：`provider/model`（model 内允许斜杠）。
 * @param {{provider?: unknown, model?: unknown}|undefined} route
 * @returns {string|undefined}
 */
export function routeKeyOf(route) {
  if (typeof route?.provider !== 'string' || typeof route?.model !== 'string') return undefined;
  return `${route.provider}/${route.model}`;
}

/**
 * 建立调度器。
 * @param {object} [options]
 * @param {() => number} [options.now] - 单调毫秒时钟（缺省 `Date.now`）。
 * @param {Function} [options.setTimeout] - 计时器（测试注入）。
 * @param {Function} [options.clearTimeout]
 * @param {{max?: number, perSession?: number, models?: Array<{provider: string, model: string, max: number}>, queueMax?: number}} [options.limits] - 初始容量。
 * @param {{route?: (routeKey: string) => number, global?: () => number, session?: (sessionId: string) => number}} [options.reserved] - 进程级登记表里各层保留位数的读取器（design §7.4）；每次准入现读。
 * @returns {object} 调度器句柄。
 */
export function createScheduler({ now = Date.now, setTimeout: schedule = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout, limits, reserved } = {}) {
  /** 保留位数读取器现读并归一为非负整数；读取器缺省或读数无效时按 0。 */
  const read = (reader, arg) => (typeof reader === 'function' ? Math.max(0, Math.ceil(Number(reader(arg)) || 0)) : 0);
  const reservedRoute = (routeKey) => read(reserved?.route, routeKey);
  const reservedGlobal = () => read(reserved?.global);
  const reservedSession = (sessionId) => read(reserved?.session, sessionId);
  let max = 2;
  let perSession = 1;
  let queueMax = 8;
  /** 路由键 → 执行位上限；未列出的路由没有额外限制。 */
  let routeLimits = new Map();
  let running = 0;
  const runningBySession = new Map();
  const runningByRoute = new Map();
  /**
   * @type {Array<{sessionId: string, route?: string, queuedAt: number, resolve: Function, timer?: unknown, reviewDeadlineAt?: number, queueLimitAt: number, queueDeadlineAt: number}>}
   */
  const queue = [];
  const stats = { started: 0, timedOut: 0, rejectedFull: 0, budgetExhausted: 0, cancelled: 0, wakes: 0 };

  /**
   * 应用容量；放宽后唤醒队列。
   * @param {{max?: number, perSession?: number, models?: Array<{provider: string, model: string, max: number}>, queueMax?: number}} next
   */
  function update(next = {}) {
    if (Number.isSafeInteger(next.max) && next.max >= 0) max = next.max;
    if (Number.isSafeInteger(next.perSession) && next.perSession >= 0) perSession = next.perSession;
    if (Number.isSafeInteger(next.queueMax) && next.queueMax >= 0) queueMax = next.queueMax;
    if (Array.isArray(next.models)) {
      routeLimits = new Map();
      for (const row of next.models) {
        const key = routeKeyOf(row);
        if (key !== undefined && Number.isSafeInteger(row.max) && row.max >= 0) routeLimits.set(key, row.max);
      }
    }
    pump();
  }

  const fits = (sessionId, route) => {
    if (running + reservedGlobal() >= max) return false;
    if ((runningBySession.get(sessionId) ?? 0) + reservedSession(sessionId) >= perSession) return false;
    if (route !== undefined && routeLimits.has(route) && (runningByRoute.get(route) ?? 0) + reservedRoute(route) >= routeLimits.get(route)) return false;
    return true;
  };

  /** 取得路由位时该路由的有效上限：列入 `concurrency.models` 的取该行 `max`，未列入取全局 `max`（design §7.4 的 `Cap_R`）。 */
  const admittedCapOf = (route) => (route !== undefined && routeLimits.has(route) ? routeLimits.get(route) : max);

  const start = (waiter) => {
    if (waiter.timer !== undefined) cancel(waiter.timer);
    waiter.timer = undefined;
    running += 1;
    runningBySession.set(waiter.sessionId, (runningBySession.get(waiter.sessionId) ?? 0) + 1);
    if (waiter.route !== undefined) runningByRoute.set(waiter.route, (runningByRoute.get(waiter.route) ?? 0) + 1);
    stats.started += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      running -= 1;
      const sessions = (runningBySession.get(waiter.sessionId) ?? 1) - 1;
      if (sessions > 0) runningBySession.set(waiter.sessionId, sessions);
      else runningBySession.delete(waiter.sessionId);
      if (waiter.route !== undefined) {
        const routes = (runningByRoute.get(waiter.route) ?? 1) - 1;
        if (routes > 0) runningByRoute.set(waiter.route, routes);
        else runningByRoute.delete(waiter.route);
      }
      pump();
    };
    const at = now();
    waiter.resolve({ ok: true, release, queuedAt: waiter.queuedAt, startedAt: at, waitedMs: Math.max(0, at - waiter.queuedAt), admittedCap: admittedCapOf(waiter.route) });
  };

  /**
   * 到期归类（design §7.5：排队上限与审查预算同时有效，先到者结束）。计时器到点、交接处复核与入队时复核共用：
   * 计时器可能晚于到点触发，复核时两个截止也可能都已过去，此时按两个绝对截止的先到者归类，不能只看预算是否已过。
   * 两个截止相等时按排队上限——它是请求自身的时限，预算只在开关打开时才传入。调用方先确认至少一个截止已到达。
   * @param {number} at - 结算时刻
   * @param {number} queueLimitAt - 排队上限的绝对截止
   * @param {number|undefined} reviewDeadlineAt - 审查预算的绝对截止
   * @returns {'review-budget'|'queue-timeout'}
   */
  const classifyExpiry = (at, queueLimitAt, reviewDeadlineAt) => {
    const budgetExpired = reviewDeadlineAt !== undefined && at >= reviewDeadlineAt;
    const budgetFirst = budgetExpired && (!(at >= queueLimitAt) || reviewDeadlineAt < queueLimitAt);
    return budgetFirst ? 'review-budget' : 'queue-timeout';
  };

  const settleExpired = (waiter) => {
    removeFromQueue(waiter);
    const reason = classifyExpiry(now(), waiter.queueLimitAt, waiter.reviewDeadlineAt);
    if (reason === 'review-budget') {
      stats.budgetExhausted += 1;
      fail(waiter, reason);
      return;
    }
    stats.timedOut += 1;
    fail(waiter, reason);
  };

  /**
   * 按进入顺序选择可启动的请求；某路由满载不阻止其他路由启动。
   * 交接处先复核等待者的排队截止：计时器可能晚于到点触发，已超过排队上限或审查预算的等待者不启动任务，
   * 按到期结算并把空位让给其后的等待者。
   */
  function pump() {
    for (let index = 0; index < queue.length; ) {
      const waiter = queue[index];
      if (fits(waiter.sessionId, waiter.route)) {
        if (waiter.queueDeadlineAt !== undefined && now() >= waiter.queueDeadlineAt) {
          settleExpired(waiter);
          continue;
        }
        queue.splice(index, 1);
        if (waiter.signal !== undefined) waiter.signal.removeEventListener?.('abort', waiter.onAbort);
        stats.wakes += 1;
        start(waiter);
        continue;
      }
      index += 1;
    }
  }

  const fail = (waiter, reason, extra = {}) => {
    if (waiter.timer !== undefined) cancel(waiter.timer);
    waiter.timer = undefined;
    if (waiter.signal !== undefined) waiter.signal.removeEventListener?.('abort', waiter.onAbort);
    const at = now();
    waiter.resolve({ ok: false, reason, queuedAt: waiter.queuedAt, waitedMs: Math.max(0, at - waiter.queuedAt), ...extra });
  };

  const removeFromQueue = (waiter) => {
    const index = queue.indexOf(waiter);
    if (index >= 0) queue.splice(index, 1);
  };

  return {
    update,
    /**
     * 申请执行位。有槽位时立即启动；否则进入队列，直到有槽位、排队超时、审查预算耗尽或取消。
     * @param {object} request
     * @param {string} request.sessionId
     * @param {string} [request.route] - 路由键（`provider/model`）。
     * @param {AbortSignal} [request.signal] - 取消信号（只在排队期间有效）。
     * @param {number} [request.queueTimeoutMs] - 入队时绑定的排队上限；缺省 30000；`0` 需要排队时立即超时（预算截止严格更早时记 review-budget）。
     * @param {number} [request.reviewDeadlineAt] - 审查预算的绝对截止（仅 `queueCountsTowardReview=true` 时传入）。
     * @param {() => void} [request.onQueueing] - 进入排队阶段时同步调用一次（调用方据此切换阶段、显示排队卡片）：
     *   没有执行位且尚未在入队前到期的请求都会触发，包括没有队列名额、随即按 `queue-timeout`（`queueMax=0`）
     *   或 `queue-full`（`queueMax>0` 且名额占满）结束的请求——它们按排队阶段呈现，
     *   但不占队列名额、不进入 `queue`。入队时已到期的请求没有进入排队阶段，不调用。
     * @returns {Promise<{ok: true, release: () => void, queuedAt: number, startedAt: number, waitedMs: number, admittedCap: number}|{ok: false, reason: string, queuedAt: number, waitedMs: number, expiredBeforeQueue?: true, noQueue?: true}>}
     *   `admittedCap` 是取得路由位时该路由的有效上限，调用方随持位记录带下去（保留位、残留的 `admittedCap`）；
     *   `expiredBeforeQueue` 只出现在入队时已到期、没有进入排队阶段的失败结果上；
     *   `noQueue` 只出现在 `queueMax=0`、没有等待队列而立即排队超时的失败结果上。
     */
    acquire({ sessionId, route, signal, queueTimeoutMs = 30000, reviewDeadlineAt, onQueueing } = {}) {
      const key = typeof route === 'string' && route.length > 0 ? route : undefined;
      if (fits(sessionId, key)) {
        return new Promise((resolve) => {
          const at = now();
          start({ sessionId, route: key, queuedAt: at, resolve });
        });
      }
      if (signal?.aborted === true) {
        stats.cancelled += 1;
        return Promise.resolve({ ok: false, reason: 'cancelled', queuedAt: now(), waitedMs: 0 });
      }
      const queuedAt = now();
      // 两个绝对截止在入队时固定：排队上限 `queuedAt + queueTimeoutMs` 与审查预算（若给出）。计时器与交接处复核
      // 按先到者 `queueDeadlineAt` 触发；结算时再比较两者谁先到——压缩后的先到者本身不说明来源（ISS-586）。
      const queueLimitAt = queuedAt + queueTimeoutMs;
      const queueDeadlineAt = reviewDeadlineAt === undefined ? queueLimitAt : Math.min(queueLimitAt, reviewDeadlineAt);
      // 入队时已有截止到达（排队上限为 0——需要排队即超时，或预算截止不晚于此刻）：不进队列，按同一先到者归类。
      // 排队上限为 0 时预算截止若严格更早仍记审查预算，相等才记排队超时；不能只看 queueTimeoutMs 是否为 0（ISS-586）。
      const immediate = () => {
        const budgetExpired = reviewDeadlineAt !== undefined && queuedAt >= reviewDeadlineAt;
        return queuedAt >= queueLimitAt || budgetExpired ? classifyExpiry(queuedAt, queueLimitAt, reviewDeadlineAt) : undefined;
      };
      const nowFail = immediate();
      if (nowFail !== undefined) {
        if (nowFail === 'queue-timeout') stats.timedOut += 1;
        else stats.budgetExhausted += 1;
        // 请求没有进入排队阶段：不触发 onQueueing，调用方的 queued 状态与卡片都不该出现；
        // 带 expiredBeforeQueue 让调用方区分「入队前已到期」与「排队中到期」（ISS-586）。
        return Promise.resolve({ ok: false, reason: nowFail, queuedAt, waitedMs: 0, expiredBeforeQueue: true });
      }
      // 进入排队阶段在容量检查之前：没有队列名额的请求也按排队阶段呈现（阶段、卡片、通知都说排队），
      // 只是不占队列名额、随即结束；调用方的 queued 状态与阶段明细因此包含 queued。
      // `queueMax=0` 不建立等待队列（design §9.2）：无槽位即排队超时，不是“队列已满”；结果带 `noQueue` 让调用方说明原因。
      onQueueing?.();
      if (queue.length >= queueMax) {
        if (queueMax === 0) {
          stats.timedOut += 1;
          return Promise.resolve({ ok: false, reason: 'queue-timeout', queuedAt, waitedMs: 0, noQueue: true });
        }
        stats.rejectedFull += 1;
        return Promise.resolve({ ok: false, reason: 'queue-full', queuedAt, waitedMs: 0 });
      }
      return new Promise((resolve) => {
        /** @type {object} */
        const waiter = { sessionId, route: key, queuedAt, resolve, timer: undefined, signal, reviewDeadlineAt, queueLimitAt, queueDeadlineAt, onAbort: undefined };
        const onExpire = () => settleExpired(waiter);
        const delay = Math.max(0, queueDeadlineAt - queuedAt);
        // 无排队上限且无预算截止：不设计时器，只能靠放宽容量或取消离开队列。
        if (Number.isFinite(delay)) waiter.timer = schedule(onExpire, delay);
        waiter.onAbort = () => {
          if (!queue.includes(waiter)) return;
          stats.cancelled += 1;
          removeFromQueue(waiter);
          fail(waiter, 'cancelled');
        };
        signal?.addEventListener?.('abort', waiter.onAbort, { once: true });
        queue.push(waiter);
        // 登记与监听之间可能已中止：监听器不会再触发，这里补一次核对。
        if (signal?.aborted === true) waiter.onAbort();
      });
    },
    /** 外部条件变化（如停用转存的路由保留位释放）后重新唤醒等待队列。 */
    wake() {
      pump();
    },
    /** 诊断快照。 */
    stats() {
      return {
        running,
        queued: queue.length,
        limits: { max, perSession, queueMax, models: Object.fromEntries(routeLimits) },
        runningBySession: Object.fromEntries(runningBySession),
        runningByRoute: Object.fromEntries(runningByRoute),
        // 登记表保留位的当前读数（每次准入现读的那一份，诊断与测试核对用）。
        reservedGlobal: reservedGlobal(),
        reservedByRoute: Object.fromEntries([...routeLimits.keys()].map((key) => [key, reservedRoute(key)])),
        ...stats,
      };
    },
    /** 停止：清空队列，排队中的请求按 `cancelled` 结束；在途请求仍由调用方 release。 */
    drain(reason = 'cancelled') {
      for (const waiter of queue.splice(0)) {
        if (waiter.signal !== undefined) waiter.signal.removeEventListener?.('abort', waiter.onAbort);
        fail(waiter, reason);
      }
    },
  };
}
