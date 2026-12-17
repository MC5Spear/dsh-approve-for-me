/**
 * 离线会话头读取（design §2.8）：只取 header、revision 与已提交位置，不读取事件正文。
 * 首选 `sessionPersistence.stat(id, {signal})`；该服务不可用或失败时，合并为一次
 * `sessionQuery.observeSession(id, {projectionMode:'none', signal})`。等待有界、可中止，
 * 可由调用方传入取消信号与总截止；同一服务实例、同一 id 的底层读取在结算前共享，超时/取消中止底层并
 * 保留在途记录，避免顺序调用重复发起宿主读取；观察在使用后立即释放（迟到返回也释放）。
 *
 * 结果形状为 `{header, revision, position?}`。`revision` 只在同一服务实例、同一 id、同一会话实例内可比：
 * stat 与 observe 的版本相等时复用此前核实的结果（stat 或 observe 未提供 `revision` 时不缓存），版本或会话实例
 * 变化重新核实；位置只取已提交事件计数的上界，缺失或非法时不给位置，不回落 `cursor`，也不从计数、时间或
 * 大小猜测连续性。
 */
import { sameSessionInstance } from './session-kind.js';

export const OFFLINE_HEADER_WAIT_MS = 500;
/** 宿主不响应中止且底层 Promise 长期不结算时，放弃的在途记录最多保留这么久，之后允许同 id 重新读取。 */
export const OFFLINE_HEADER_ABANDON_MS = 30_000;

/** 按宿主服务对象共享在途与已核实结果：同服务实例、同 id、同 revision 可复用，不跨插件实例共享证据。 */
const sharedStates = new WeakMap();

function isObjectKey(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function stateFor(key) {
  if (!isObjectKey(key)) return undefined;
  let state = sharedStates.get(key);
  if (state === undefined) {
    state = { inFlight: new Map(), verified: new Map() };
    sharedStates.set(key, state);
  }
  return state;
}

/** 安全位置：仅非负安全整数计数Malformed/缺失不猜。`eventCount === 0` 的上界为 -1。 */
function committedPosition(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value - 1 : undefined;
}

function resultOf(header, revision, position) {
  return { header, revision, ...(position === undefined ? {} : { position }) };
}

/**
 * 创建离线头读取器。每次读取使用调用方的取消信号、截止时间与自己的等待上限；同服务实例、同 id 在途共享。
 * @param {object} deps
 * @param {Record<string, () => unknown>} deps.services - 宿主可选服务读取器（sessionPersistence、sessionQuery）。
 * @param {AbortSignal} [deps.signal] - 生命周期取消信号。
 * @param {number} [deps.waitMs] - 单次等待上限（毫秒）。
 * @param {number} [deps.abandonMs] - 底层不结算时放弃记录的最长保留（毫秒）。
 * @param {() => number} [deps.now] - 截止时钟，测试可注入。
 * @param {{warn: Function}} [deps.log] - 降级记录出口。
 * @returns {{read: (sessionId: string, options?: {signal?: AbortSignal, waitMs?: number, deadline?: number}) => Promise<{header: object, revision: unknown, position?: number} | undefined>}}
 */
export function createOfflineHeaderReader({
  services = {},
  signal: lifecycleSignal,
  waitMs = OFFLINE_HEADER_WAIT_MS,
  abandonMs = OFFLINE_HEADER_ABANDON_MS,
  now = Date.now,
  log,
} = {}) {
  /** 服务对象不可用时仅在本 reader 内共享在途（无法跨 reader 共享）。 */
  const localState = { inFlight: new Map(), verified: new Map() };
  /** 同一读者缓存服务包装对象；宿主每次返回新包装时本读者仍共享同一在途，宿主返回同一服务对象时跨读者共享。 */
  const resolvedServices = new Map();
  const service = (name) => {
    if (resolvedServices.has(name)) return resolvedServices.get(name);
    let value;
    try {
      value = services?.[name]?.();
    } catch {
      value = undefined;
    }
    resolvedServices.set(name, value);
    return value;
  };
  const stateOfServices = () => {
    const persistence = service('sessionPersistence');
    if (typeof persistence?.stat === 'function') return stateFor(persistence);
    const query = service('sessionQuery');
    if (typeof query?.observeSession === 'function') return stateFor(query);
    if (isObjectKey(persistence)) return stateFor(persistence);
    if (isObjectKey(query)) return stateFor(query);
    return undefined;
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
      if (entry.state.inFlight.get(entry.id) === entry) entry.state.inFlight.delete(entry.id);
    }, abandonMs);
    if (typeof entry.retentionTimer?.unref === 'function') entry.retentionTimer.unref();
  };
  const createEntry = (sessionId, state) => {
    const controller = new AbortController();
    const entry = {
      id: sessionId,
      state,
      controller,
      signal: controller.signal,
      waiters: new Set(),
      settled: false,
      retentionTimer: undefined,
      requestPromise: undefined,
    };
    state.inFlight.set(sessionId, entry);
    const signal = entry.signal;
    const request = (async () => {
      let readSkipped = false;
      let statFailed = false;
      const persistence = service('sessionPersistence');
      if (typeof persistence?.stat === 'function') {
        let snapshot;
        try {
          snapshot = await persistence.stat(sessionId, { signal });
        } catch {
          statFailed = true;
        }
        if (signal.aborted) return undefined;
        if (!statFailed) {
          // stat 成功（包括返回 undefined 表示没有该会话）即已有结论，不再触发冷观察。
          if (snapshot === undefined || snapshot === null) {
            state.verified.delete(sessionId);
            return undefined;
          }
          const header = snapshot.header;
          const headerOk = header !== null && typeof header === 'object'
            && typeof header.id === 'string' && header.id.length > 0;
          if (!headerOk || header.id !== sessionId) {
            state.verified.delete(sessionId);
            return undefined;
          }
          const revision = snapshot.revision;
          const cached = state.verified.get(sessionId);
          if (cached !== undefined && revision !== undefined && cached.revision === revision && sameSessionInstance(cached.result.header, header)) {
            // 同一服务实例、同一 id、同一版本、同一会话实例：复用此前核实的位置，不重新观察日志。
            return cached.result;
          }
          const position = committedPosition(snapshot.eventCount);
          const result = resultOf(header, revision, position);
          if (revision !== undefined) state.verified.set(sessionId, { revision, result });
          else state.verified.delete(sessionId);
          return result;
        }
        readSkipped = true;
      } else {
        readSkipped = true;
      }
      if (signal.aborted) return undefined;
      const query = service('sessionQuery');
      if (typeof query?.observeSession !== 'function') {
        if (readSkipped && !signal.aborted && !statFailed) warn(`会话 ${sessionId} 的离线头不可用：宿主未提供 sessionPersistence.stat 与 sessionQuery.observeSession`);
        return undefined;
      }
      let observation;
      try {
        observation = await query.observeSession(sessionId, { projectionMode: 'none', signal });
        if (signal.aborted) return undefined;
        const header = observation?.header;
        if (header === null || typeof header !== 'object' || typeof header.id !== 'string' || header.id.length === 0 || header.id !== sessionId) return undefined;
        const revision = observation?.revision;
        const cached = state.verified.get(sessionId);
        if (cached !== undefined && revision !== undefined && cached.revision === revision && sameSessionInstance(cached.result.header, header)) {
          // 观察也按同一服务实例、同一 id、同一版本、同一会话实例复用已核实结果。
          return cached.result;
        }
        // 只合并观察已提供的已提交位置：persistedEventCount 缺失或非法时不猜位置，
        // 不使用可能包含合成修复事件的 cursor（design §2.8）。
        const position = committedPosition(observation?.persistedEventCount);
        const result = resultOf(header, revision, position);
        if (revision !== undefined) state.verified.set(sessionId, { revision, result });
        else state.verified.delete(sessionId);
        return result;
      } catch {
        if (readSkipped && !signal.aborted && !statFailed) warn(`无法读取会话 ${sessionId} 的离线头：sessionPersistence.stat 失败且 sessionQuery.observeSession 不可用或失败`);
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
      if (entry.state.inFlight.get(sessionId) === entry) entry.state.inFlight.delete(sessionId);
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
    const state = stateOfServices() ?? localState;
    let entry = state.inFlight.get(sessionId);
    if (entry !== undefined) {
      if (entry.settled === true) {
        if (state.inFlight.get(sessionId) === entry) state.inFlight.delete(sessionId);
        entry = undefined;
      } else if (entry.signal.aborted) {
        // 底层读取已被中止但尚未结算/确认终止：共享该在途事实，不重复发起宿主读取。
        return Promise.resolve(undefined);
      }
    }
    if (entry === undefined) entry = createEntry(sessionId, state);
    return waitForEntry(entry, { signal: callerSignal, waitMs: effectiveWait });
  };
  return { read };
}

export default createOfflineHeaderReader;
