/**
 * 离线会话头读取（design §2.8）：只取 header，不读取事件正文。
 * 首选 `sessionPersistence.stat(id, {signal})`；该服务不可用或失败时，合并为一次
 * `sessionQuery.observeSession(id, {projectionMode:'none', signal})`。等待有界、可中止，
 * 可由调用方传入取消信号与总截止；同一 id 的底层读取在结算前共享，超时/取消中止底层并
 * 保留在途记录，避免顺序调用重复发起宿主读取；观察在使用后立即释放（迟到返回也释放）。
 */
export const OFFLINE_HEADER_WAIT_MS = 500;
/** 宿主不响应中止且底层 Promise 长期不结算时，放弃的在途记录最多保留这么久，之后允许同 id 重新读取。 */
export const OFFLINE_HEADER_ABANDON_MS = 30_000;

/**
 * 创建离线头读取器。每次读取使用调用方的取消信号、截止时间与自己的等待上限；同 id 在途共享。
 * @param {object} deps
 * @param {Record<string, () => unknown>} deps.services - 宿主可选服务读取器（sessionPersistence、sessionQuery）。
 * @param {AbortSignal} [deps.signal] - 生命周期取消信号。
 * @param {number} [deps.waitMs] - 单次等待上限（毫秒）。
 * @param {number} [deps.abandonMs] - 底层不结算时放弃记录的最长保留（毫秒）。
 * @param {() => number} [deps.now] - 截止时钟，测试可注入。
 * @param {{warn: Function}} [deps.log] - 降级记录出口。
 * @returns {{read: (sessionId: string, options?: {signal?: AbortSignal, waitMs?: number, deadline?: number}) => Promise<object | undefined>}}
 */
export function createOfflineHeaderReader({
  services = {},
  signal: lifecycleSignal,
  waitMs = OFFLINE_HEADER_WAIT_MS,
  abandonMs = OFFLINE_HEADER_ABANDON_MS,
  now = Date.now,
  log,
} = {}) {
  /** @type {Map<string, object>} 同一 id 的底层读取记录；底层结算或放弃保留期结束才删除。 */
  const inFlight = new Map();
  const service = (name) => {
    try {
      return services?.[name]?.();
    } catch {
      return undefined;
    }
  };
  const warn = (line) => {
    try {
      log?.warn?.(line);
    } catch {
      // 日志失败不影响关系核实。
    }
  };
  const disposeObservation = (observation) => {
    if (observation === null || observation === undefined) return;
    try {
      const dispose = observation[Symbol.dispose] ?? observation.dispose;
      if (typeof dispose === 'function') dispose.call(observation);
    } catch {
      // 观察释放失败不改变已取得或未取得的事实。
    }
  };
  /** 最后一个等待方离开时中止底层读取并安排放弃保留；底层结算会取消该定时器并删除记录。 */
  const stopEntry = (entry) => {
    if (entry.settled === true) return;
    if (!entry.signal.aborted) {
      try {
        entry.controller.abort();
      } catch {
        // 已中止时继续走保留清理。
      }
    }
    if (entry.retentionTimer !== undefined) return;
    entry.retentionTimer = setTimeout(() => {
      entry.retentionTimer = undefined;
      if (entry.settled === true || entry.waiters.size > 0) return;
      if (inFlight.get(entry.id) === entry) inFlight.delete(entry.id);
    }, abandonMs);
    if (typeof entry.retentionTimer?.unref === 'function') entry.retentionTimer.unref();
  };
  const createEntry = (sessionId) => {
    const controller = new AbortController();
    const entry = {
      id: sessionId,
      controller,
      signal: controller.signal,
      waiters: new Set(),
      settled: false,
      retentionTimer: undefined,
      requestPromise: undefined,
    };
    inFlight.set(sessionId, entry);
    const signal = entry.signal;
    const request = (async () => {
      let readSkipped = false;
      const persistence = service('sessionPersistence');
      if (typeof persistence?.stat === 'function') {
        let snapshot;
        let failed = false;
        try {
          snapshot = await persistence.stat(sessionId, { signal });
        } catch {
          failed = true;
        }
        if (signal.aborted) return undefined;
        if (!failed) {
          // stat 成功（包括返回 undefined 表示没有该会话）即已有结论，不再触发冷观察。
          if (snapshot === undefined || snapshot === null) return undefined;
          const header = snapshot.header;
          if (header !== null && typeof header === 'object') {
            return typeof header.id === 'string' && header.id.length > 0 ? header : undefined;
          }
          return undefined;
        }
        readSkipped = true;
      } else {
        readSkipped = true;
      }
      if (signal.aborted) return undefined;
      const query = service('sessionQuery');
      if (typeof query?.observeSession !== 'function') {
        if (readSkipped && !signal.aborted) warn(`会话 ${sessionId} 的离线头不可用：宿主未提供 sessionPersistence.stat 与 sessionQuery.observeSession`);
        return undefined;
      }
      let observation;
      try {
        observation = await query.observeSession(sessionId, { projectionMode: 'none', signal });
        if (signal.aborted) return undefined;
        const header = observation?.header;
        if (header !== null && typeof header === 'object' && typeof header.id === 'string' && header.id.length > 0) return header;
        return undefined;
      } catch {
        if (readSkipped && !signal.aborted) warn(`无法读取会话 ${sessionId} 的离线头：sessionPersistence.stat 失败且 sessionQuery.observeSession 不可用或失败`);
        return undefined;
      } finally {
        disposeObservation(observation);
      }
    })();
    entry.requestPromise = request.catch(() => undefined).finally(() => {
      entry.settled = true;
      if (entry.retentionTimer !== undefined) {
        clearTimeout(entry.retentionTimer);
        entry.retentionTimer = undefined;
      }
      if (inFlight.get(sessionId) === entry) inFlight.delete(sessionId);
    });
    return entry;
  };
  const waitForEntry = (entry, { signal: callerSignal, waitMs: effectiveWait }) => new Promise((resolve) => {
    let settled = false;
    let timer;
    const listeners = [];
    const waiter = { finish: undefined };
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const [signal, handler] of listeners) {
        try { signal.removeEventListener('abort', handler); } catch { /* 信号 cleanup 失败忽略 */ }
      }
      listeners.length = 0;
      entry.waiters.delete(waiter);
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (entry.waiters.size === 0 && entry.settled !== true) stopEntry(entry);
      resolve(value);
    };
    waiter.finish = finish;
    entry.waiters.add(waiter);
    const stopOnAbort = () => finish(undefined);
    const signals = [callerSignal, lifecycleSignal].filter((signal) => signal !== undefined && signal !== null && typeof signal.addEventListener === 'function');
    for (const signal of signals) {
      if (signal.aborted === true) {
        finish(undefined);
        return;
      }
      signal.addEventListener('abort', stopOnAbort, { once: true });
      listeners.push([signal, stopOnAbort]);
    }
    timer = setTimeout(stopOnAbort, Math.max(0, effectiveWait));
    if (typeof timer?.unref === 'function') timer.unref();
    entry.requestPromise.then((result) => finish(result));
  });
  const read = (sessionId, options = {}) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return Promise.resolve(undefined);
    if (lifecycleSignal?.aborted === true) return Promise.resolve(undefined);
    const callerSignal = options?.signal;
    if (callerSignal?.aborted === true) return Promise.resolve(undefined);
    const deadline = Number.isFinite(options?.deadline)
      ? options.deadline
      : (Number.isFinite(options?.deadlineAt) ? options.deadlineAt : undefined);
    if (deadline !== undefined && now() >= deadline) return Promise.resolve(undefined);
    const requestedWait = Number.isFinite(options?.waitMs) && options.waitMs >= 0
      ? options.waitMs
      : (Number.isFinite(options?.timeoutMs) && options.timeoutMs >= 0 ? options.timeoutMs : waitMs);
    const effectiveWait = deadline === undefined ? requestedWait : Math.min(requestedWait, Math.max(0, deadline - now()));
    if (!(effectiveWait > 0)) return Promise.resolve(undefined);
    let entry = inFlight.get(sessionId);
    if (entry !== undefined) {
      if (entry.settled === true) {
        if (inFlight.get(sessionId) === entry) inFlight.delete(sessionId);
        entry = undefined;
      } else if (entry.signal.aborted) {
        // 底层读取已被中止但尚未结算/确认终止：共享该在途事实，不重复发起宿主读取。
        return Promise.resolve(undefined);
      }
    }
    if (entry === undefined) entry = createEntry(sessionId);
    return waitForEntry(entry, { signal: callerSignal, waitMs: effectiveWait });
  };
  return { read };
}

export default createOfflineHeaderReader;
