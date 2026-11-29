/**
 * 三窗调度与等待队列（design §7.4、§7.5、§9.2；需求 §4.4、H6）。
 *
 * 三个维度都有可用槽位才启动审查：全局 `concurrency.max`、单会话 `concurrency.perSession`、
 * 模型路由 `concurrency.models`（未列出的路由没有额外限制）。等待队列全局合计容量
 * `concurrency.queueMax`；排队超过 `concurrency.queueTimeoutMs` 或（开关打开时）审查预算耗尽即结束。
 *
 * 不变量：
 * - 队列按进入顺序选择可启动的请求；某路由满载不阻止其他路由启动。
 * - 放宽容量后主动唤醒队列；收紧容量不抢占在途审查；缩小队列容量不丢弃已排队请求。
 * - 结果产生不等于工作退出：`release()` 由调用方在模型流、工具调用、人工等待与记录写入都静止后
 *   才调用，执行位在此之前不释放。
 * - 排队等待不是安全结论：这里只返回 `queue-timeout`／`queue-full`／`review-budget`／`cancelled`，
 *   由调用方写成阶段原因。
 * - 入队时的排队时限与路由绑定，不因后续 `update()` 改变在途等待的预算。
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
 * @returns {object} 调度器句柄。
 */
export function createScheduler({ now = Date.now, setTimeout: schedule = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout, limits } = {}) {
  let max = 2;
  let perSession = 1;
  let queueMax = 8;
  /** 路由键 → 执行位上限；未列出的路由没有额外限制。 */
  let routeLimits = new Map();
  let running = 0;
  const runningBySession = new Map();
  const runningByRoute = new Map();
  /** @type {Array<{sessionId: string, route?: string, queuedAt: number, resolve: Function, timer?: unknown, reviewDeadlineAt?: number}>} */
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
    if (running >= max) return false;
    if ((runningBySession.get(sessionId) ?? 0) >= perSession) return false;
    if (route !== undefined && routeLimits.has(route) && (runningByRoute.get(route) ?? 0) >= routeLimits.get(route)) return false;
    return true;
  };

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
    waiter.resolve({ ok: true, release, queuedAt: waiter.queuedAt, startedAt: at, waitedMs: Math.max(0, at - waiter.queuedAt) });
  };

  /** 按进入顺序选择可启动的请求；某路由满载不阻止其他路由启动。 */
  function pump() {
    for (let index = 0; index < queue.length; ) {
      const waiter = queue[index];
      if (fits(waiter.sessionId, waiter.route)) {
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
     * @param {number} [request.queueTimeoutMs] - 入队时绑定的排队上限；缺省 30000；`0` 需要排队时立即超时。
     * @param {number} [request.reviewDeadlineAt] - 审查预算的绝对截止（仅 `queueCountsTowardReview=true` 时传入）。
     * @param {() => void} [request.onQueued] - 实际进入队列时同步调用一次（调用方据此切换阶段）。
     * @returns {Promise<{ok: true, release: () => void, queuedAt: number, startedAt: number, waitedMs: number}|{ok: false, reason: string, queuedAt: number, waitedMs: number}>}
     */
    acquire({ sessionId, route, signal, queueTimeoutMs = 30000, reviewDeadlineAt, onQueued } = {}) {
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
      const immediate = () => {
        if (queueTimeoutMs === 0) return 'queue-timeout';
        if (reviewDeadlineAt !== undefined && queuedAt >= reviewDeadlineAt) return 'review-budget';
        return undefined;
      };
      const nowFail = immediate();
      onQueued?.();
      if (nowFail !== undefined) {
        if (nowFail === 'queue-timeout') stats.timedOut += 1;
        else stats.budgetExhausted += 1;
        return Promise.resolve({ ok: false, reason: nowFail, queuedAt, waitedMs: 0 });
      }
      if (queue.length >= queueMax) {
        stats.rejectedFull += 1;
        return Promise.resolve({ ok: false, reason: 'queue-full', queuedAt, waitedMs: 0 });
      }
      return new Promise((resolve) => {
        /** @type {object} */
        const waiter = { sessionId, route: key, queuedAt, resolve, timer: undefined, signal, reviewDeadlineAt, onAbort: undefined };
        const onExpire = () => {
          if (reviewDeadlineAt !== undefined && now() >= reviewDeadlineAt) {
            stats.budgetExhausted += 1;
            removeFromQueue(waiter);
            fail(waiter, 'review-budget');
            return;
          }
          stats.timedOut += 1;
          removeFromQueue(waiter);
          fail(waiter, 'queue-timeout');
        };
        const delay = Math.min(
          queueTimeoutMs,
          reviewDeadlineAt === undefined ? Number.POSITIVE_INFINITY : Math.max(0, reviewDeadlineAt - queuedAt),
        );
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
    /** 诊断快照。 */
    stats() {
      return {
        running,
        queued: queue.length,
        limits: { max, perSession, queueMax, models: Object.fromEntries(routeLimits) },
        runningBySession: Object.fromEntries(runningBySession),
        runningByRoute: Object.fromEntries(runningByRoute),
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
