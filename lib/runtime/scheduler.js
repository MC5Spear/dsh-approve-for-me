/**
 * 三窗调度与等待队列（design §4、§11.2；需求 §4.4.5）。
 *
 * 三个维度都有可用槽位才启动审查：全局 `concurrency.max`（`null`＝不限）、同一任务树
 * `concurrency.perTask`（默认 1，串行）、模型路由 `concurrency.models`（未列出的路由没有额外限制）。
 * 等待队列不设长度上限；排队固定不占审查时限（审查时限从出队取得执行位起算），排队等待上限固定为
 * {@link QUEUE_WAIT_LIMIT_MS}（180 秒），队列项只保存轻量引用（不持有绑定或材料装配结果）。
 *
 * 不变量：
 * - 队列按进入顺序选择可启动的请求；某路由满载不阻止其他路由启动。
 * - 放宽容量后主动唤醒队列；收紧容量不抢占在途审查；缩小容量不丢弃已排队请求。
 * - 结果产生不等于工作退出：`release()` 由调用方在模型流、工具调用、人工等待与记录写入都静止后
 *   才调用，执行位在此之前不释放。
 * - 三层容量都先扣除进程级登记表里的保留位：`max(0, Cap_S − reservedTask[T] − 本实例 T 在途)`、
 *   `max(0, Cap_R − reservedRoute[R] − 本实例 R 在途)`、`max(0, globalMax − reservedGlobal − 本实例在途)`。
 *   保留位数在**每次准入时**经注入的读取器现读登记表，不缓存。
 * - 429 短退避部分释放：`slot.yieldGlobalAndRoute()` 保留任务位、只让出全局位与路由位；
 *   `slot.resume()` 重新取得全局位与路由位，取不到时按进入顺序排队，受取消、剩余审查时限与
 *   固定排队上限约束，同一任务的其他请求不能插队。
 * - 到期归类：入队时固定 `queueLimitAt = queuedAt + queueLimitMs` 与（`resume` 时）`reviewDeadlineAt`，
 *   两个绝对截止先到者决定 `queue-timeout`／`review-budget`；交接处先复核到期再启动。
 *
 * 时钟与计时器可注入，便于离线验证竞态；本模块不接触宿主。
 * @module dsh-approve-for-me/runtime/scheduler
 */

/** 排队等待上限（需求 §4.2、design §4.2）：固定 180 秒，不可配置。 */
export const QUEUE_WAIT_LIMIT_MS = 180_000;

/** 调度器返回的非启动原因闭集（`resume` 另可返回 `route-suspended`）。 */
export const ACQUIRE_FAILURES = Object.freeze(['queue-timeout', 'review-budget', 'cancelled']);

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
 * @param {{max?: number|null, perTask?: number, models?: Array<{provider: string, model: string, max: number}>}} [options.limits] - 初始容量；`max: null`＝全局不限。
 * @param {{route?: (routeKey: string) => number, global?: () => number, task?: (taskKey: string) => number}} [options.reserved] - 进程级登记表里各层保留位数的读取器；每次准入现读。
 * @param {(routeKey: string) => boolean} [options.routeSuspended] - 路由当前是否已熔断（`resume` 重取时用）；缺省按未熔断。
 * @returns {object} 调度器句柄。
 */
export function createScheduler({
  now = Date.now,
  setTimeout: schedule = globalThis.setTimeout,
  clearTimeout: cancel = globalThis.clearTimeout,
  limits,
  reserved,
  routeSuspended,
} = {}) {
  /** 保留位数读取器现读并归一为非负整数；读取器缺省或读数无效时按 0。 */
  const read = (reader, arg) => (typeof reader === 'function' ? Math.max(0, Math.ceil(Number(reader(arg)) || 0)) : 0);
  const reservedRoute = (routeKey) => read(reserved?.route, routeKey);
  const reservedGlobal = () => read(reserved?.global);
  const reservedTask = (taskKey) => read(reserved?.task, taskKey);
  const isSuspended = (routeKey) => (typeof routeSuspended === 'function' ? routeSuspended(routeKey) === true : false);
  let max = 4;
  let perTask = 1;
  /** 路由键 → 执行位上限；未列出的路由没有额外限制。 */
  let routeLimits = new Map();
  let running = 0;
  const runningByTask = new Map();
  const runningByRoute = new Map();
  /** 任务键 → 路由解析前登记的顺序占位；同任务默认串行时，后件不能越过仍在解析的首件。 */
  const pendingEntryOrders = new Map();
  let entryOrderSeq = 0;
  /**
   * 队列项（轻量引用，不持有绑定/材料）：
   * `{ kind: 'acquire'|'resume', approvalId, taskKey, routeKey, orderSeq?, queuedAt, queueLimitAt, reviewDeadlineAt, queueDeadlineAt, resolve, timer, signal, onAbort }`
   * @type {Array<object>}
   */
  const queue = [];
  const stats = { started: 0, timedOut: 0, budgetExhausted: 0, cancelled: 0, wakes: 0 };

  /** 移除一项顺序占位；`release()` 另行唤醒队列，`acquire` 消费占位时不先唤醒（先判定本条去向）。 */
  function dropEntryOrder(token) {
    if (token === undefined || token === null || token.active !== true) return;
    token.active = false;
    const list = pendingEntryOrders.get(token.taskKey);
    if (list === undefined) return;
    const index = list.indexOf(token);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) pendingEntryOrders.delete(token.taskKey);
  }
  /**
   * 在路由解析前登记同一任务的顺序占位。解析期间同任务后件进入队列后须等本例转为 acquire（或失败释放）；
   * `perTask>1` 时不阻止并发，其他任务也不受该占位影响。
   * @param {{approvalId?: string, taskKey?: string}} request
   * @returns {{release: () => void}}
   */
  function reserveEntryOrder({ approvalId, taskKey } = {}) {
    const task = typeof taskKey === 'string' && taskKey.length > 0 ? taskKey : '';
    const token = {
      approvalId,
      taskKey: task,
      seq: (entryOrderSeq += 1),
      active: true,
      release() {
        if (!token.active) return;
        dropEntryOrder(token);
        pump();
      },
    };
    const list = pendingEntryOrders.get(task);
    if (list === undefined) pendingEntryOrders.set(task, [token]);
    else list.push(token);
    return token;
  }
  /** 本任务是否还有更早的未消费顺序占位（无 orderSeq 的旧式调用按更晚处理）。 */
  const hasEarlierPendingOrder = (taskKey, orderSeq) => {
    const list = pendingEntryOrders.get(taskKey);
    if (list === undefined) return false;
    return list.some((token) => typeof orderSeq !== 'number' || token.seq < orderSeq);
  };
  /** 队列中是否已有更早的同任务条目（旧式无 orderSeq 条目按更早处理）。 */
  const hasEarlierQueuedOrder = (taskKey, orderSeq) => queue.some((item) => item.taskKey === taskKey
    && (typeof orderSeq !== 'number' || typeof item.orderSeq !== 'number' || item.orderSeq < orderSeq));

  /** 应用容量；放宽后唤醒队列。收紧不抢占在途。 */
  function update(next = {}) {
    if (next.max === null) max = null;
    else if (Number.isSafeInteger(next.max) && next.max >= 1) max = next.max;
    if (Number.isSafeInteger(next.perTask) && next.perTask >= 1) perTask = next.perTask;
    if (Array.isArray(next.models)) {
      routeLimits = new Map();
      for (const row of next.models) {
        const key = routeKeyOf(row);
        if (key !== undefined && Number.isSafeInteger(row.max) && row.max >= 1) routeLimits.set(key, row.max);
      }
    }
    pump();
  }

  const globalRoom = () => max === null || running + reservedGlobal() < max;
  const routeRoom = (routeKey) => {
    if (routeKey === undefined || !routeLimits.has(routeKey)) return true;
    return (runningByRoute.get(routeKey) ?? 0) + reservedRoute(routeKey) < routeLimits.get(routeKey);
  };
  const taskRoom = (taskKey) => (runningByTask.get(taskKey) ?? 0) + reservedTask(taskKey) < perTask;
  const canAdmit = (taskKey, routeKey) => globalRoom() && taskRoom(taskKey) && routeRoom(routeKey);
  const canAdmitGlobalAndRoute = (routeKey) => globalRoom() && routeRoom(routeKey);

  /**
   * 取得执行位时该路由的有效上限：列入 `concurrency.models` 的取该行 `max`，未列入返回 `null`
   * （不设上界；`max: null` 全局不限时不推导全局上界）。
   */
  const admittedCapOf = (routeKey) => (routeKey !== undefined && routeLimits.has(routeKey) ? routeLimits.get(routeKey) : null);

  const addRunning = (taskKey, routeKey, withTask) => {
    running += 1;
    if (withTask) runningByTask.set(taskKey, (runningByTask.get(taskKey) ?? 0) + 1);
    if (routeKey !== undefined) runningByRoute.set(routeKey, (runningByRoute.get(routeKey) ?? 0) + 1);
  };
  const dropRunning = (taskKey, routeKey, withTask) => {
    running = Math.max(0, running - 1);
    if (withTask) {
      const tasks = (runningByTask.get(taskKey) ?? 1) - 1;
      if (tasks > 0) runningByTask.set(taskKey, tasks);
      else runningByTask.delete(taskKey);
    }
    if (routeKey !== undefined) {
      const routes = (runningByRoute.get(routeKey) ?? 1) - 1;
      if (routes > 0) runningByRoute.set(routeKey, routes);
      else runningByRoute.delete(routeKey);
    }
  };

  const createSlot = (waiter, queuedAt, startedAt) => {
    /** 当前仍占用的层：任务位、全局位、路由位；部分释放后按位归还。 */
    const held = { task: true, global: true, route: waiter.routeKey !== undefined };
    let released = false;
    const slot = {
      ok: true,
      queuedAt,
      startedAt,
      waitedMs: Math.max(0, startedAt - queuedAt),
      ...(admittedCapOf(waiter.routeKey) === null ? {} : { admittedCap: admittedCapOf(waiter.routeKey) }),
      release() {
        if (released) return;
        released = true;
        if (held.global) {
          held.global = false;
          held.route = false;
          dropRunning(waiter.taskKey, waiter.routeKey, held.task);
          held.task = false;
        } else if (held.task) {
          held.task = false;
          runningByTask.set(waiter.taskKey, Math.max(0, (runningByTask.get(waiter.taskKey) ?? 1) - 1));
          if ((runningByTask.get(waiter.taskKey) ?? 0) <= 0) runningByTask.delete(waiter.taskKey);
        }
        pump();
      },
      /** 429 短退避：保留任务位，只释放全局位与路由位（供其他任务使用）。 */
      yieldGlobalAndRoute() {
        if (released || !held.global) return false;
        held.global = false;
        if (held.route) held.route = false;
        running = Math.max(0, running - 1);
        if (waiter.routeKey !== undefined) {
          const routes = (runningByRoute.get(waiter.routeKey) ?? 1) - 1;
          if (routes > 0) runningByRoute.set(waiter.routeKey, routes);
          else runningByRoute.delete(waiter.routeKey);
        }
        pump();
        return true;
      },
      /**
       * 重新取得全局位与路由位：立即成功或按当前顺序进入队列；失败会归还剩余任务位。
       * 受取消信号、剩余审查时限（若给出）与固定排队上限约束。
       * @param {{signal?: AbortSignal}} [options]
       * @returns {Promise<{ok: true, waitedMs: number}|{ok: false, reason: string, waitedMs?: number}>}
       */
      resume({ signal } = {}) {
        if (released) return Promise.resolve({ ok: false, reason: 'cancelled', waitedMs: 0 });
        const resumeSignal = signal ?? waiter.signal;
        const releaseTaskOnly = () => {
          if (!held.task) return;
          held.task = false;
          const tasks = (runningByTask.get(waiter.taskKey) ?? 1) - 1;
          if (tasks > 0) runningByTask.set(waiter.taskKey, tasks);
          else runningByTask.delete(waiter.taskKey);
        };
        if (held.global) return Promise.resolve({ ok: true, waitedMs: 0 });
        if (resumeSignal?.aborted === true) {
          stats.cancelled += 1;
          releaseTaskOnly();
          released = true;
          return Promise.resolve({ ok: false, reason: 'cancelled', waitedMs: 0 });
        }
        if (waiter.routeKey !== undefined && isSuspended(waiter.routeKey)) {
          releaseTaskOnly();
          released = true;
          return Promise.resolve({ ok: false, reason: 'route-suspended', waitedMs: 0 });
        }
        if (canAdmitGlobalAndRoute(waiter.routeKey)) {
          held.global = true;
          held.route = waiter.routeKey !== undefined;
          addRunning(waiter.taskKey, waiter.routeKey, false);
          return Promise.resolve({ ok: true, waitedMs: 0 });
        }
        const at = now();
        const queueLimitAt = at + QUEUE_WAIT_LIMIT_MS;
        const reviewDeadlineAt = Number.isFinite(waiter.reviewDeadlineAt) ? waiter.reviewDeadlineAt : undefined;
        const queueDeadlineAt = reviewDeadlineAt === undefined ? queueLimitAt : Math.min(queueLimitAt, reviewDeadlineAt);
        return new Promise((resolve) => {
          const finishFail = (reason, waitedMs) => {
            if (waiter.resumeItem !== undefined) waiter.resumeItem = undefined;
            releaseTaskOnly();
            released = true;
            resolve({ ok: false, reason, ...(waitedMs === undefined ? {} : { waitedMs }) });
          };
          if (reviewDeadlineAt !== undefined && reviewDeadlineAt <= at) {
            stats.budgetExhausted += 1;
            finishFail('review-budget', 0);
            return;
          }
          const item = {
            kind: 'resume', slot, approvalId: waiter.approvalId, taskKey: waiter.taskKey, routeKey: waiter.routeKey,
            queuedAt: at, queueLimitAt, reviewDeadlineAt, queueDeadlineAt,
            resolve: (value) => {
              if (item.timer !== undefined) cancel(item.timer);
              if (item.signal !== undefined) item.signal.removeEventListener?.('abort', item.onAbort);
              if (value.ok === true) {
                held.global = true;
                held.route = waiter.routeKey !== undefined;
              } else {
                releaseTaskOnly();
                released = true;
              }
              resolve(value);
            },
            timer: undefined, signal: resumeSignal, onAbort: undefined, onQueueing: waiter.onQueueing,
          };
          const delay = Math.max(0, queueDeadlineAt - at);
          item.timer = schedule(() => {
            if (!queue.includes(item)) return;
            settleExpired(item);
          }, delay);
          item.timer?.unref?.();
          item.onAbort = () => {
            if (!queue.includes(item)) return;
            stats.cancelled += 1;
            removeFromQueue(item);
            item.resolve({ ok: false, reason: 'cancelled', waitedMs: Math.max(0, now() - item.queuedAt) });
          };
          resumeSignal?.addEventListener?.('abort', item.onAbort, { once: true });
          queue.push(item);
          waiter.resumeItem = item;
          // 先入队再回调：调用方在排队阶段读取 queueDeadlineOf 时能拿到本条的真实截止。
          waiter.onQueueing?.();
          if (queue.length === 1) pump();
          if (resumeSignal?.aborted === true) item.onAbort();
        });
      },
    };
    waiter.slot = slot;
    return slot;
  };

  /**
   * 到期归类：两个绝对截止先到者决定归因（相等时按排队上限）。调用方先确认至少一个已到。
   * @returns {'review-budget'|'queue-timeout'}
   */
  const classifyExpiry = (at, queueLimitAt, reviewDeadlineAt) => {
    const budgetExpired = reviewDeadlineAt !== undefined && at >= reviewDeadlineAt;
    const budgetFirst = budgetExpired && (!(at >= queueLimitAt) || reviewDeadlineAt < queueLimitAt);
    return budgetFirst ? 'review-budget' : 'queue-timeout';
  };

  const removeFromQueue = (item) => {
    const index = queue.indexOf(item);
    if (index >= 0) queue.splice(index, 1);
  };

  const failQueued = (item, reason, waitedMs = Math.max(0, now() - item.queuedAt)) => {
    if (item.timer !== undefined) cancel(item.timer);
    item.timer = undefined;
    removeFromQueue(item);
    if (item.signal !== undefined) item.signal.removeEventListener?.('abort', item.onAbort);
    if (item.kind === 'resume') item.resolve({ ok: false, reason, waitedMs });
    else item.resolve({ ok: false, reason, queuedAt: item.queuedAt, waitedMs });
  };

  const settleExpired = (item) => {
    const reason = classifyExpiry(now(), item.queueLimitAt, item.reviewDeadlineAt);
    if (reason === 'review-budget') stats.budgetExhausted += 1;
    else stats.timedOut += 1;
    failQueued(item, reason);
  };

  /**
   * 按进入顺序选择可启动的请求；某路由/任务满载不阻止其他请求启动。
   * 交接处先复核到期：已过排队截止（或审查预算）的等待者按到期结算、不启动，空位让给后面的等待者。
   */
  function pump() {
    for (let index = 0; index < queue.length; ) {
      const item = queue[index];
      const at = now();
      if (at >= item.queueDeadlineAt) {
        settleExpired(item);
        continue;
      }
      // 默认同任务串行：同一任务更早的等待项即使被路由/全局位挡住，也不能让后面的同任务项越过它。
      // 被挡住的是顺序而不是名额；其他任务仍按 FIFO 使用空闲全局/路由位。
      // 仍在路由解析中的更早同任务占位同样挡住同任务 acquire；`resume` 持有任务位，不受其阻。
      if (perTask <= 1 && item.kind !== 'resume' && hasEarlierPendingOrder(item.taskKey, item.orderSeq)) {
        index += 1;
        continue;
      }
      // `resume` 是仍在执行中的那笔请求重新取得全局/路由位：同任务后来排队项排在它之后，
      // 不能反过来把 resume 挡在队列里（否则任务位被 resume 持有、队列又被前者占住会互等）。
      if (perTask <= 1 && queue.slice(0, index).some((earlier) => earlier.taskKey === item.taskKey
        && (item.kind !== 'resume' || earlier.kind === 'resume'))) {
        index += 1;
        continue;
      }
      const admissible = item.kind === 'resume'
        ? canAdmitGlobalAndRoute(item.routeKey)
        : canAdmit(item.taskKey, item.routeKey);
      if (!admissible) {
        index += 1;
        continue;
      }
      if (item.kind === 'resume' && item.routeKey !== undefined && isSuspended(item.routeKey)) {
        failQueued(item, 'route-suspended');
        continue;
      }
      removeFromQueue(item);
      if (item.timer !== undefined) cancel(item.timer);
      item.timer = undefined;
      if (item.signal !== undefined) item.signal.removeEventListener?.('abort', item.onAbort);
      stats.wakes += 1;
      if (item.kind === 'resume') {
        addRunning(item.taskKey, item.routeKey, false);
        item.resolve({ ok: true, waitedMs: Math.max(0, at - item.queuedAt) });
        continue;
      }
      const slot = createSlot(item, item.queuedAt, at);
      addRunning(item.taskKey, item.routeKey, true);
      stats.started += 1;
      item.resolve(slot);
    }
  }

  return {
    update,
    reserveEntryOrder,
    /**
     * 申请执行位：有槽位立即启动；否则进入无长度上限的等待队列，直到有槽位、排队上限（180 秒）到或取消。
     * 入队前不判断审查预算（预算从出队时刻起算）。
     * @param {object} request
     * @param {string} [request.approvalId] - 审批标识（`queueAheadOf` 定位）。
     * @param {string} request.taskKey - 任务键（根会话 id；根解析失败时为自身会话 id）。
     * @param {string} [request.routeKey] - 路由键（`provider/model`）。
     * @param {AbortSignal} [request.signal] - 取消信号（只在排队期间有效）。
     * @param {number} [request.queueLimitMs] - 排队上限；缺省 {@link QUEUE_WAIT_LIMIT_MS}。
     * @param {() => void} [request.onQueueing] - 进入排队阶段时同步调用一次。
     * @param {{release: () => void, taskKey?: string, seq?: number, active?: boolean}} [request.entryOrder] - 解析路由前登记的顺序占位。
     * @returns {Promise<object>} 取得执行位返回槽位句柄；否则 `{ok:false, reason, queuedAt, waitedMs}`。
     */
    acquire({ approvalId, taskKey, routeKey, signal, queueLimitMs = QUEUE_WAIT_LIMIT_MS, reviewDeadlineAt, onQueueing, entryOrder } = {}) {
      const key = typeof routeKey === 'string' && routeKey.length > 0 ? routeKey : undefined;
      const task = typeof taskKey === 'string' && taskKey.length > 0 ? taskKey : '';
      const reviewDeadline = Number.isFinite(reviewDeadlineAt) ? reviewDeadlineAt : undefined;
      const orderSeq = entryOrder?.active === true && entryOrder.taskKey === task ? entryOrder.seq : undefined;
      if (entryOrder?.active === true) dropEntryOrder(entryOrder);
      const sameTaskSerial = perTask <= 1;
      // 同一任务已有更早的等待项或在解析路由的占位：默认串行时本条必须排在它后面，即使当前空位足够。
      const earlierSameTaskQueued = sameTaskSerial && hasEarlierQueuedOrder(task, orderSeq);
      const earlierSameTaskPending = sameTaskSerial && hasEarlierPendingOrder(task, orderSeq);
      if (!earlierSameTaskQueued && !earlierSameTaskPending && canAdmit(task, key)) {
        const at = now();
        const waiter = { approvalId, taskKey: task, routeKey: key, signal, onQueueing, reviewDeadlineAt: reviewDeadline };
        const slot = createSlot(waiter, at, at);
        addRunning(task, key, true);
        stats.started += 1;
        return Promise.resolve(slot);
      }
      if (signal?.aborted === true) {
        stats.cancelled += 1;
        // 占位已消费且本条不进入队列：唤醒可能排在它后面的同任务等待者。
        pump();
        return Promise.resolve({ ok: false, reason: 'cancelled', queuedAt: now(), waitedMs: 0 });
      }
      const queuedAt = now();
      const limitMs = Number.isFinite(queueLimitMs) && queueLimitMs >= 0 ? queueLimitMs : QUEUE_WAIT_LIMIT_MS;
      const queueLimitAt = queuedAt + limitMs;
      const queueDeadlineAt = reviewDeadline === undefined ? queueLimitAt : Math.min(queueLimitAt, reviewDeadline);
      if (reviewDeadline !== undefined && queuedAt >= reviewDeadline) {
        stats.budgetExhausted += 1;
        pump();
        return Promise.resolve({ ok: false, reason: 'review-budget', queuedAt, waitedMs: 0 });
      }
      return new Promise((resolve) => {
        const item = {
          kind: 'acquire', approvalId, taskKey: task, routeKey: key,
          ...(orderSeq === undefined ? {} : { orderSeq }),
          queuedAt, queueLimitAt, reviewDeadlineAt: reviewDeadline, queueDeadlineAt,
          resolve, timer: undefined, signal, onAbort: undefined, onQueueing,
        };
        const delay = Math.max(0, queueDeadlineAt - queuedAt);
        item.timer = schedule(() => {
          if (!queue.includes(item)) return;
          settleExpired(item);
        }, delay);
        item.timer?.unref?.();
        item.onAbort = () => {
          if (!queue.includes(item)) return;
          stats.cancelled += 1;
          failQueued(item, 'cancelled');
        };
        signal?.addEventListener?.('abort', item.onAbort, { once: true });
        // 同任务默认串行：更早的占位刚转为 acquire 但被名额挡住时，本条插在已入队的更晚同任务项之前。
        let insertAt = queue.length;
        if (sameTaskSerial && orderSeq !== undefined) {
          const before = queue.findIndex((earlier) => earlier.taskKey === task
            && typeof earlier.orderSeq === 'number' && earlier.orderSeq > orderSeq);
          if (before >= 0) insertAt = before;
        }
        queue.splice(insertAt, 0, item);
        // 先入队再回调：调用方在排队阶段读取 queueDeadlineOf 时能拿到本条的真实截止。
        onQueueing?.();
        if (signal?.aborted === true) item.onAbort();
      });
    },
    /** 外部条件变化（如保留位释放）后重新唤醒等待队列。 */
    wake() {
      pump();
    },
    /** 诊断快照。 */
    stats() {
      return {
        running,
        queued: queue.length,
        limits: { max, perTask, models: Object.fromEntries(routeLimits) },
        runningByTask: Object.fromEntries(runningByTask),
        runningByRoute: Object.fromEntries(runningByRoute),
        reservedGlobal: reservedGlobal(),
        reservedByRoute: Object.fromEntries([...routeLimits.keys()].map((key) => [key, reservedRoute(key)])),
        ...stats,
      };
    },
    /** 某条排队请求的排队截止（绝对毫秒），供卡片投影排队剩余；不在队列中返回 `null`。 */
    queueDeadlineOf(approvalId) {
      const item = queue.find((entry) => entry.approvalId === approvalId);
      return item === undefined ? null : item.queueDeadlineAt;
    },
    /**
     * 排队位置（design §11.2）：FIFO 中排在本条之前的等待条数＋同一任务树中正在审查、
     * 占用任务位的条数；不在队列中时返回 `null`。
     * @param {string} approvalId
     * @param {string} taskKey
     * @returns {number|null}
     */
    queueAheadOf(approvalId, taskKey) {
      const index = queue.findIndex((item) => item.approvalId === approvalId);
      if (index < 0) return null;
      const busy = typeof taskKey === 'string' && taskKey.length > 0 ? (runningByTask.get(taskKey) ?? 0) : 0;
      return index + busy;
    },
    /** 停止：清空队列与尚在路由解析的顺序占位，排队中的请求按 `cancelled` 结束；在途请求仍由调用方 release。 */
    drain(reason = 'cancelled') {
      for (const list of pendingEntryOrders.values()) for (const token of list) token.active = false;
      pendingEntryOrders.clear();
      for (const item of queue.splice(0)) {
        if (item.timer !== undefined) cancel(item.timer);
        item.timer = undefined;
        if (item.signal !== undefined) item.signal.removeEventListener?.('abort', item.onAbort);
        if (item.kind === 'resume') item.resolve({ ok: false, reason, waitedMs: Math.max(0, now() - item.queuedAt) });
        else item.resolve({ ok: false, reason, queuedAt: item.queuedAt, waitedMs: Math.max(0, now() - item.queuedAt) });
      }
    },
  };
}
