/**
 * 离线会话头读取（design §2.8）：只取 header，不读取事件正文。
 * 首选 `sessionPersistence.stat(id, {signal})`；该服务不可用或失败时，合并为一次
 * `sessionQuery.observeSession(id, {projectionMode:'none', signal})`。等待有界、可中止；
 * 同一 id 的在途读取共享，观察在使用后立即释放（迟到返回也释放）。
 */
export const OFFLINE_HEADER_WAIT_MS = 500;

/**
 * 创建离线头读取器。每次读取使用自己的截止信号与调用方信号；同 id 在途不重复发起。
 * @param {object} deps
 * @param {Record<string, () => unknown>} deps.services - 宿主可选服务读取器（sessionPersistence、sessionQuery）。
 * @param {AbortSignal} [deps.signal] - 生命周期取消信号。
 * @param {number} [deps.waitMs] - 单次读取等待上限（毫秒）。
 * @param {{warn: Function}} [deps.log] - 降级记录出口。
 * @returns {{read: (sessionId: string) => Promise<object | undefined>}}
 */
export function createOfflineHeaderReader({
  services = {},
  signal: lifecycleSignal,
  waitMs = OFFLINE_HEADER_WAIT_MS,
  log,
} = {}) {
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
  const read = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return Promise.resolve(undefined);
    if (lifecycleSignal?.aborted === true) return Promise.resolve(undefined);
    const existing = inFlight.get(sessionId);
    if (existing !== undefined) return existing;

    const controller = new AbortController();
    const signal = controller.signal;
    let stopResolve;
    const stopped = new Promise((resolve) => { stopResolve = resolve; });
    let timer;
    let lifecycleListener;
    const stop = () => {
      try {
        controller.abort();
      } catch {
        // 已中止时继续让等待方拿到结果。
      }
      stopResolve(undefined);
    };
    if (lifecycleSignal !== undefined && lifecycleSignal !== null) {
      if (lifecycleSignal.aborted) stop();
      else {
        lifecycleListener = stop;
        lifecycleSignal.addEventListener('abort', lifecycleListener, { once: true });
      }
    }
    if (!signal.aborted) {
      timer = setTimeout(stop, waitMs);
      if (typeof timer?.unref === 'function') timer.unref();
    }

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
        if (failed) readSkipped = true;
      } else {
        readSkipped = true;
      }
      if (signal.aborted) return undefined;
      const query = service('sessionQuery');
      if (typeof query?.observeSession !== 'function') {
        if (readSkipped) warn(`会话 ${sessionId} 的离线头不可用：宿主未提供 sessionPersistence.stat 与 sessionQuery.observeSession`);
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
        if (readSkipped) warn(`无法读取会话 ${sessionId} 的离线头：sessionPersistence.stat 失败且 sessionQuery.observeSession 不可用或失败`);
        return undefined;
      } finally {
        disposeObservation(observation);
      }
    })();

    const tracked = Promise.race([request.catch(() => undefined), stopped]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      if (lifecycleListener !== undefined && lifecycleSignal?.removeEventListener !== undefined) {
        lifecycleSignal.removeEventListener('abort', lifecycleListener);
      }
      if (inFlight.get(sessionId) === tracked) inFlight.delete(sessionId);
    });
    inFlight.set(sessionId, tracked);
    return tracked;
  };
  return { read };
}

export default createOfflineHeaderReader;
