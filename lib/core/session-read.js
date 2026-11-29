// lib/core/session-read.js — 会话读取适配（design §3.3、§3.6、§11.2）。
// 默认路径：`sessionQuery.observeSession`（会话观察、固定切点、原始事件）与 `sessionController.page`（切点窗口、向前翻页）。
// 两者都传本次审查信号；读取失败如实返回状态，不把失败写成「没有材料」。

/** 一页默认读取的消息数。 */
export const WINDOW_DEFAULT_MAX_MESSAGES = 24;
/** 窗口至少覆盖的消息数与轮数。 */
export const WINDOW_DEFAULT_TURN_WINDOW = Object.freeze({ minMessages: 8, minTurns: 2 });
/** 向前翻页的页数上限（锚点目标或材料预算先到为准）。 */
export const WINDOW_MAX_PAGES = 16;
/** 观察切片回退时最多向前取多少条事件（避免在超长会话上复制整段日志）。 */
export const OBSERVATION_SLICE_SPAN = 4096;
/** 产生模型表面消息的事件类型；翻页计数与窗口切片以它们为准。 */
export const MESSAGE_EVENT_TYPES = Object.freeze(['user/message', 'developer/message', 'assistant/message', 'tool/result']);
/** 单次按需扫描（历史查询/变化复核）的页数上限；扫描量仍受调用方的事件与字节预算约束。 */
export const SCAN_MAX_PAGES = 64;
/** 页游标与宿主最新切点竞争时的有界重取次数。 */
export const SCAN_CURSOR_RETRIES = 2;
/** 页探测的合成切点：宿主真实实现会拒绝越过当前 cursor 的 throughSeq；替身/兼容实现可据此取最新尾页。 */
const PAGE_PROBE_THROUGH = Number.MAX_SAFE_INTEGER;

/**
 * 跨审批复用的 header 缓存：键为宿主 sessionQuery 对象，值为有界会话表。
 * header 是身份元数据，不含事件正文；cursor 仍每次重新探测，避免把旧切点当新事实。
 */
const HEADER_CACHE = new WeakMap();
const HEADER_CACHE_MAX = 64;

function headerCacheOf(deps) {
  const key = deps?.sessionQuery ?? deps?.sessionController ?? deps;
  if (key === null || key === undefined || (typeof key !== 'object' && typeof key !== 'function')) return { get: () => undefined, set: () => {} };
  let cache = HEADER_CACHE.get(key);
  if (cache === undefined) {
    cache = new Map();
    HEADER_CACHE.set(key, cache);
  }
  return {
    get(sessionId) {
      const value = cache.get(sessionId);
      if (value !== undefined) {
        cache.delete(sessionId);
        cache.set(sessionId, value);
      }
      return value;
    },
    set(sessionId, header) {
      if (header === undefined || header === null) return;
      cache.delete(sessionId);
      cache.set(sessionId, header);
      while (cache.size > HEADER_CACHE_MAX) cache.delete(cache.keys().next().value);
    },
  };
}

/**
 * 把宿主的原始记录归一成 `{type, seq, time, data, surfaceOp?, sourceEventSeqs?, ignorable?}`。
 * 同时接受 `SessionEvent` 与 `sessionController.page` 的 `{type:'event', event:{...}}` 包装。
 * @param {any} raw
 * @returns {object | undefined} 无法识别时返回 undefined。
 */
export function normalizeEvent(raw) {
  const event = raw !== null && raw !== undefined && typeof raw === 'object' && raw.type === 'event' && raw.event !== null && typeof raw.event !== 'undefined' ? raw.event : raw;
  if (event === null || event === undefined || typeof event !== 'object') return undefined;
  const type = typeof event.type === 'string' ? event.type : undefined;
  const seq = typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : undefined;
  if (type === undefined || seq === undefined) return undefined;
  const normalized = { type, seq, time: typeof event.time === 'number' ? event.time : undefined, data: event.data };
  if (event.surfaceOp !== undefined) normalized.surfaceOp = event.surfaceOp;
  if (event.sourceEventSeqs !== undefined) normalized.sourceEventSeqs = event.sourceEventSeqs;
  if (event.ignorable === true) normalized.ignorable = true;
  return normalized;
}

/**
 * 把错误压成可记录的事实。
 * @param {unknown} error
 * @returns {{name: string, message: string, code?: string}}
 */
export function errorOf(error) {
  if (error === null || error === undefined || typeof error !== 'object') return { name: 'Error', message: String(error ?? 'unknown error') };
  return {
    name: typeof error.name === 'string' ? error.name : 'Error',
    message: typeof error.message === 'string' ? error.message : String(error),
    code: typeof error.code === 'string' ? error.code : undefined,
  };
}

/** 判定信号是否已中止。 */
export const aborted = (signal) => signal?.aborted === true;

/** 宿主的 page 游标竞争错误：审查期间会话继续写入，旧切点可能越界。 */
function isCursorRaceError(error) {
  const message = String(error?.message ?? error ?? '');
  return error?.code === 'E_CURSOR' || /past cursor|through seq .*cursor|cursor .*past|stale cursor|invalid cursor/iu.test(message);
}

/**
 * 建立会话读取器。每次审查一个实例；同一会话只观察一次，后续读取共享该观察。
 * @param {{sessionQuery?: any, sessionController?: any, signal?: AbortSignal}} deps
 * @param {{pageLimit?: number, yield?: () => Promise<void>}} [options]
 */
export function createSessionReader(deps, options = {}) {
  const pageLimit = options.pageLimit ?? WINDOW_MAX_PAGES;
  const yieldToLoop = options.yield ?? (() => new Promise((resolve) => setImmediate(resolve)));
  const observations = new Map();
  const failures = [];
  /** @type {Map<string, object>} 本读取器内的定位结果（header/cursor）。 */
  const located = new Map();
  const headers = headerCacheOf(deps);

  const dispose = (observation) => {
    try {
      if (observation !== null && observation !== undefined) {
        if (typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]();
        else observation.dispose?.();
      }
    } catch {
      // 释放失败不影响已取得的材料。
    }
  };

  /** 用 page 的最新尾页探测当前 cursor；只有真实宿主拒绝越界切点时返回 undefined。 */
  async function probeLatestPage(sessionId) {
    const controller = deps.sessionController;
    if (controller === null || controller === undefined || typeof controller.page !== 'function') return undefined;
    try {
      const page = await controller.page({
        address: { kind: 'session', sessionId },
        throughSeq: PAGE_PROBE_THROUGH,
        maxMessages: 1,
        turnWindow: { minMessages: 1, minTurns: 1 },
      }, deps.signal);
      const events = (Array.isArray(page?.records) ? page.records : []).map(normalizeEvent).filter((event) => event !== undefined);
      const cursor = events.length === 0 ? -1 : events.at(-1).seq;
      return { cursor, events, hasMore: page?.hasMore === true, pages: 1 };
    } catch (error) {
      if (aborted(deps.signal)) return undefined;
      failures.push({ sessionId, via: 'page-probe', error: errorOf(error) });
      return undefined;
    }
  }

  /**
   * 刷新扫描切点：优先重新探测宿主最新页；探测不可用时重新定位（live/readSurface/observe）。
   * @param {string} sessionId
   * @param {object} [agent]
   * @returns {Promise<number|undefined>}
   */
  async function refreshScanCursor(sessionId, agent) {
    const probe = await probeLatestPage(sessionId);
    if (probe !== undefined) return probe.cursor;
    const fresh = await locate(sessionId, { agent, fresh: true });
    return fresh.ok === true ? fresh.cursor : undefined;
  }

  /**
   * 定位一个会话的 header 与当前 cursor，不读取事件正文（真实宿主观察接口在未访问 events 时不复制日志）。
   * 优先使用调用方 agent 的实时 Session（seq/header），其次 sessionQuery.readSurface/readTitleSnapshot，
   * 再次有界页探测；都不可用时退回 observeSession 的 header/cursor.
   * @param {string} sessionId
   * @param {{agent?: object, fresh?: boolean}} [options]
   * @returns {Promise<{ok: true, header: object, cursor: number, via: string, inheritedEventCount?: number}
   *   | {ok: false, error: object}>}
   */
  async function locate(sessionId, options = {}) {
    const cached = located.get(sessionId);
    if (options.fresh !== true && cached !== undefined && cached.ok === true) return cached;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, error: { name: 'Invalid', message: 'session id is empty' } };
    }
    const liveSession = options.agent?.session;
    const liveId = liveSession?.id ?? liveSession?.header?.id;
    let header = liveId === sessionId ? liveSession.header : undefined;
    if (header === undefined) header = headers.get(sessionId);
    let cursor;
    let via = 'header-cache';
    let inheritedEventCount;
    if (liveId === sessionId && typeof liveSession?.seq === 'number' && Number.isFinite(liveSession.seq)) {
      // 宿主 Session.seq 是“下一个事件编号/日志长度”（A 级接口），page 的 throughSeq 是最后一个
      // 事件 seq；直接拿 live seq 会越过当前 cursor（24 条事件 seq 0—23 时请求 throughSeq=24）。
      cursor = liveSession.seq > 0 ? Math.floor(liveSession.seq) - 1 : -1;
      via = 'live-session';
    }
    if (cursor === undefined && typeof deps.sessionQuery?.readSurface === 'function') {
      try {
        const surface = await deps.sessionQuery.readSurface(sessionId);
        if (header === undefined) header = surface?.session;
        if (typeof surface?.capturedThroughSeq === 'number') {
          cursor = surface.capturedThroughSeq;
          via = 'read-surface';
        }
        if (typeof surface?.inheritedEventCount === 'number') inheritedEventCount = surface.inheritedEventCount;
      } catch (error) {
        if (aborted(deps.signal)) return { ok: false, error: errorOf(error) };
        failures.push({ sessionId, via: 'read-surface', error: errorOf(error) });
      }
    }
    if (header === undefined || typeof deps.sessionQuery?.readTitleSnapshot === 'function') {
      if (typeof deps.sessionQuery?.readTitleSnapshot === 'function') {
        try {
          const snapshot = await deps.sessionQuery.readTitleSnapshot(sessionId, deps.signal);
          if (snapshot?.session !== undefined) {
            header = snapshot.session;
            via = header === undefined ? via : 'read-title';
          }
        } catch (error) {
          if (aborted(deps.signal)) return { ok: false, error: errorOf(error) };
          failures.push({ sessionId, via: 'read-title', error: errorOf(error) });
        }
      }
    }
    if (cursor === undefined) {
      const probe = await probeLatestPage(sessionId);
      if (probe !== undefined) {
        cursor = probe.cursor;
        via = via === 'header-cache' ? 'page-probe' : `${via}+page-probe`;
      }
    }
    if (cursor === undefined || header === undefined) {
      // 祖先链只借 header 找下一层；delegationDepth=1 的父会话已知根是哪个会话时，
      // 没有必要为根 header 全量观察（根的事件由有界窗口单独读取）。metadataOptional
      // 只允许这种元数据缺失，当前会话仍要求真实 header。
      if (options.metadataOptional === true && cursor !== undefined && header === undefined) {
        header = { id: sessionId };
        via = via === 'header-cache' ? 'page-probe-metadata-missing' : `${via}+metadata-missing`;
      } else {
        const observed = await observe(sessionId, { fresh: options.fresh === true });
        if (observed.ok !== true) return { ok: false, error: observed.error };
        cursor = observed.cursor;
        header = header ?? observed.header;
        inheritedEventCount = observed.inheritedEventCount;
        via = via === 'header-cache' ? 'observe-metadata' : `${via}+observe-metadata`;
      }
    }
    header = header ?? { id: sessionId };
    headers.set(sessionId, header);
    const result = {
      ok: true,
      header,
      cursor: typeof cursor === 'number' && Number.isFinite(cursor) ? cursor : -1,
      via,
      ...(inheritedEventCount === undefined ? {} : { inheritedEventCount }),
    };
    located.set(sessionId, result);
    return result;
  }

  /**
   * 观察一个会话（同一会话只观察一次，持有到 release）。
   * `fresh=true` 时绕过缓存另起一次观察并立即释放，用于变化复核读取切点之后的新事件；
   * 返回的 fresh 结果不带 `release`，也不进入 `observations`。
   * @param {string} sessionId
   * @param {{fresh?: boolean}} [options]
   * @returns {Promise<{ok: true, header: object, events: object[], cursor: number, inheritedEventCount?: number, source?: string, projections?: any} | {ok: false, error: object}>}
   */
  async function observe(sessionId, options = {}) {
    if (options.fresh !== true) {
      const cached = observations.get(sessionId);
      if (cached !== undefined) return cached;
    }
    const sessionQuery = deps.sessionQuery;
    if (sessionQuery === null || sessionQuery === undefined || typeof sessionQuery.observeSession !== 'function') {
      const result = { ok: false, error: { name: 'Unavailable', message: 'sessionQuery.observeSession unavailable' } };
      if (options.fresh !== true) observations.set(sessionId, result);
      failures.push({ sessionId, via: 'observe', error: result.error });
      return result;
    }
    try {
      const observation = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal: deps.signal });
      // 只有调用方真正访问 events 时才归一化整份日志：定位/窗口路径用 header/cursor，不复制事件。
      let normalizedEvents;
      const result = {
        ok: true,
        observation,
        header: observation?.header,
        get events() {
          if (normalizedEvents === undefined) {
            normalizedEvents = Array.isArray(observation?.events) ? observation.events.map(normalizeEvent).filter((event) => event !== undefined) : [];
          }
          return normalizedEvents;
        },
        cursor: typeof observation?.cursor === 'number' ? observation.cursor : -1,
        inheritedEventCount: observation?.inheritedEventCount,
        source: observation?.source,
        projections: observation?.projections,
        release: () => dispose(observation),
      };
      headers.set(sessionId, observation?.header);
      if (options.fresh === true) {
        dispose(observation);
        return result;
      }
      observations.set(sessionId, result);
      return result;
    } catch (error) {
      const result = { ok: false, error: errorOf(error) };
      if (options.fresh !== true) observations.set(sessionId, result);
      failures.push({ sessionId, via: 'observe', error: result.error });
      return result;
    }
  }

  /**
   * 读取切点窗口：优先 `sessionController.page`，不可用时从观察事件切片。
   * @param {string} sessionId
   * @param {{cutSeq: number, maxMessages?: number, turnWindow?: {minMessages: number, minTurns: number}, beforeSeq?: number}} request
   * @returns {Promise<{ok: boolean, events: object[], hasMore: boolean, pages: number, via: 'page' | 'observation', error?: object, cancelled?: boolean}>}
   */
  async function window(sessionId, request) {
    const maxMessages = request.maxMessages ?? WINDOW_DEFAULT_MAX_MESSAGES;
    const turnWindow = request.turnWindow ?? WINDOW_DEFAULT_TURN_WINDOW;
    let cutSeq = request.cutSeq;
    if (typeof cutSeq !== 'number' || !Number.isFinite(cutSeq)) {
      const location = await locate(sessionId);
      if (location.ok !== true) return { ok: false, events: [], hasMore: false, pages: 0, via: 'locate', error: location.error };
      cutSeq = location.cursor;
    }
    const collected = [];
    let beforeSeq = request.beforeSeq;
    let hasMore = false;
    let pages = 0;
    const pageBudget = Number.isSafeInteger(request.maxPages) && request.maxPages > 0 ? request.maxPages : pageLimit;
    let via = 'page';
    const controller = deps.sessionController;
    if (controller !== null && controller !== undefined && typeof controller.page === 'function') {
      try {
        while (pages < pageBudget) {
          if (aborted(deps.signal)) return { ok: false, events: collected, hasMore, pages, via, cancelled: true };
          const page = await controller.page({ address: { kind: 'session', sessionId }, throughSeq: cutSeq, ...(beforeSeq === undefined ? {} : { beforeSeq }), maxMessages, turnWindow }, deps.signal);
          pages += 1;
          const events = (Array.isArray(page?.records) ? page.records : []).map(normalizeEvent).filter((event) => event !== undefined && event.seq <= cutSeq).sort((a, b) => a.seq - b.seq);
          collected.unshift(...events);
          hasMore = page?.hasMore === true;
          if (!hasMore || events.length === 0) break;
          if (request.stopWhen !== undefined && request.stopWhen(collected) === true) break;
          beforeSeq = events[0].seq;
          if (beforeSeq <= 0) break;
          await yieldToLoop();
        }
        return { ok: true, events: dedupeAscending(collected), hasMore, pages, via };
      } catch (error) {
        if (aborted(deps.signal)) return { ok: false, events: dedupeAscending(collected), hasMore, pages, via, error: errorOf(error), cancelled: true };
        failures.push({ sessionId, via: 'page', error: errorOf(error) });
        // 分页失败：不抹去已取得的有效材料，退回观察切片补足。
        via = 'observation';
      }
    } else {
      via = 'observation';
    }
    const observed = await observe(sessionId);
    if (observed.ok !== true) return { ok: false, events: dedupeAscending(collected), hasMore, pages, via, error: observed.error };
    const upper = beforeSeq === undefined ? cutSeq : Math.min(beforeSeq - 1, cutSeq);
    const inRange = observed.events.filter((event) => event.seq <= upper && event.seq >= upper - OBSERVATION_SLICE_SPAN);
    const tail = sliceMessages(inRange, maxMessages, turnWindow);
    let selected = tail.events;
    let tailHasMore = tail.hasMore || hasMore;
    if (request.stopWhen !== undefined) {
      // 观察切片也按锚点目标向前扩展：先纳入更早事件，达到目标或收集上限即停。
      const startIndex = selected.length === 0 ? inRange.length : inRange.indexOf(selected[0]);
      for (let index = startIndex - 1; index >= 0; index -= 1) {
        selected = [inRange[index], ...selected];
        tailHasMore = index > 0;
        if (request.stopWhen(selected) === true) break;
        if (aborted(deps.signal)) break;
      }
      if (selected.length === 0 && inRange.length > 0) {
        selected = inRange.slice(-Math.max(maxMessages, 1));
        tailHasMore = inRange.length > selected.length;
      }
    }
    return { ok: true, events: selected, hasMore: tailHasMore, pages, via, observationCursor: observed.cursor };
  }

  /**
   * 从最新页向更早方向按需扫描一页页原始事件（历史查询、变化复核）。只在调用方实际需要时发生，
   * 受页数、事件数与信号约束；不触碰 `observeSession` 的整份事件数组。
   * @param {string} sessionId
   * @param {{afterSeq?: number, beforeSeq?: number, maxEvents?: number, maxBytes?: number, maxPages?: number, agent?: object}} [request]
   * @returns {Promise<{ok: true, events: object[], scanned: number, pages: number, complete: boolean, truncated: boolean, cursor: number, via: string}
   *   | {ok: false, error: object, events: object[], scanned: number, pages: number, complete: false, truncated: false}>}
   */
  async function scan(sessionId, request = {}) {
    const afterSeq = typeof request.afterSeq === 'number' ? request.afterSeq : -1;
    const maxEvents = Number.isSafeInteger(request.maxEvents) && request.maxEvents > 0 ? request.maxEvents : 100000;
    const maxBytes = Number.isSafeInteger(request.maxBytes) && request.maxBytes > 0 ? request.maxBytes : undefined;
    const maxPages = Number.isSafeInteger(request.maxPages) && request.maxPages > 0 ? request.maxPages : SCAN_MAX_PAGES;
    const pageMessages = Number.isSafeInteger(request.pageMessages) && request.pageMessages > 0 ? request.pageMessages : 200;
    const location = await locate(sessionId, { agent: request.agent, fresh: request.fresh === true });
    if (location.ok !== true) return { ok: false, error: location.error, events: [], scanned: 0, pages: 0, complete: false, truncated: false };
    let cursor = location.cursor;
    const controller = deps.sessionController;
    if (cursor < 0) return { ok: true, events: [], scanned: 0, pages: 0, complete: true, truncated: false, cursor, via: 'page' };
    if (controller === null || controller === undefined || typeof controller.page !== 'function') {
      const observed = await observe(sessionId);
      if (observed.ok !== true) return { ok: false, error: observed.error, events: [], scanned: 0, pages: 0, complete: false, truncated: false };
      const events = observed.events.filter((event) => event.seq > afterSeq && (request.beforeSeq === undefined || event.seq < request.beforeSeq));
      const selected = events.slice(-maxEvents);
      return { ok: true, events: selected, scanned: events.length, pages: 0, complete: selected.length === events.length, truncated: selected.length < events.length, cursor, via: 'observation' };
    }
    const collected = [];
    const seen = new Set();
    let beforeSeq = request.beforeSeq;
    let pages = 0;
    let complete = false;
    let truncated = false;
    let bytes = 0;
    let cursorRetries = 0;
    try {
      while (pages < maxPages && collected.length < maxEvents) {
        if (aborted(deps.signal)) return { ok: false, error: { name: 'AbortError', message: 'scan aborted' }, events: dedupeAscending(collected), scanned: collected.length, pages, complete: false, truncated: false };
        let page;
        while (true) {
          try {
            page = await controller.page({
              address: { kind: 'session', sessionId },
              throughSeq: cursor,
              ...(beforeSeq === undefined ? {} : { beforeSeq }),
              maxMessages: pageMessages,
            }, deps.signal);
            break;
          } catch (error) {
            if (aborted(deps.signal)) throw error;
            // 审查期间会话继续写入会让定位时的 page 切点过期；重新取宿主当前切点后有界重试，
            // 不把一次游标竞争直接写成会话不可读。
            if (!isCursorRaceError(error) || cursorRetries >= SCAN_CURSOR_RETRIES) throw error;
            cursorRetries += 1;
            const refreshed = await refreshScanCursor(sessionId, request.agent);
            if (refreshed === undefined || refreshed === cursor) throw error;
            cursor = refreshed;
            located.delete(sessionId);
            beforeSeq = undefined;
            await yieldToLoop();
          }
        }
        pages += 1;
        const events = (Array.isArray(page?.records) ? page.records : [])
          .map(normalizeEvent)
          .filter((event) => event !== undefined && event.seq <= cursor && (beforeSeq === undefined || event.seq <= beforeSeq))
          .sort((a, b) => a.seq - b.seq);
        if (events.length === 0) {
          complete = true;
          break;
        }
        let newCount = 0;
        for (const event of events) {
          if (seen.has(event.seq)) continue;
          if (event.seq <= afterSeq) continue;
          seen.add(event.seq);
          collected.push(event);
          newCount += 1;
          bytes += Buffer.byteLength(JSON.stringify(event.data ?? ''), 'utf8');
          if (collected.length >= maxEvents) break;
          if (maxBytes !== undefined && bytes >= maxBytes) break;
        }
        if (collected.length >= maxEvents || (maxBytes !== undefined && bytes >= maxBytes)) {
          truncated = true;
          break;
        }
        // 宿主对 beforeSeq 的边界口径可能是排他还是包含；若本页只回包含边界、没有新增事件，
        // 明确向前退一条再取，不能把“边界重复”当成已到起点。
        if (newCount === 0) {
          if (page?.hasMore !== true || typeof beforeSeq !== 'number' || beforeSeq <= 0) {
            complete = true;
            break;
          }
          beforeSeq -= 1;
          await yieldToLoop();
          continue;
        }
        const earliest = events[0].seq;
        if (earliest <= afterSeq + 1) {
          complete = true;
          break;
        }
        if (page?.hasMore !== true) {
          complete = true;
          break;
        }
        beforeSeq = earliest;
        if (beforeSeq <= 0) {
          complete = true;
          break;
        }
        await yieldToLoop();
      }
    } catch (error) {
      if (aborted(deps.signal)) return { ok: false, error: errorOf(error), events: dedupeAscending(collected), scanned: collected.length, pages, complete: false, truncated: false };
      failures.push({ sessionId, via: 'scan', error: errorOf(error) });
      return { ok: false, error: errorOf(error), events: dedupeAscending(collected), scanned: collected.length, pages, complete: false, truncated: false };
    }
    if (!complete && !truncated) truncated = true;
    return { ok: true, events: dedupeAscending(collected), scanned: collected.length, pages, complete, truncated, cursor, via: 'page' };
  }

  /**
   * 变化复核读取切点之后的材料：有界扫描；未覆盖到切点时明确标 `incomplete`，不能把局部读完
   * 当成没有变化。
   * @param {string} sessionId
   * @param {number} afterSeq
   * @param {{agent?: object, maxEvents?: number, maxBytes?: number, maxPages?: number}} [options]
   * @returns {Promise<{ok: boolean, events: object[], incomplete: boolean, reason?: string, cursor?: number}>}
   */
  async function changesAfter(sessionId, afterSeq, options = {}) {
    const result = await scan(sessionId, {
      afterSeq,
      agent: options.agent,
      fresh: true,
      maxEvents: options.maxEvents ?? 1000,
      maxBytes: options.maxBytes ?? 256 * 1024,
      maxPages: options.maxPages ?? 12,
      pageMessages: options.pageMessages ?? 24,
    });
    if (result.ok !== true) return { ok: false, events: result.events ?? [], incomplete: true, reason: result.error?.message ?? 'scan-failed' };
    return {
      ok: true,
      events: result.events,
      incomplete: result.complete !== true,
      ...(result.complete === true ? {} : { reason: result.truncated ? 'scan-budget' : 'scan-incomplete' }),
      cursor: result.cursor,
    };
  }

  /**
   * 从观察事件切片（不启动新的宿主读取）。
   * @param {string} sessionId
   * @param {{beforeSeq?: number, maxMessages?: number, afterSeq?: number}} request
   */
  async function slice(sessionId, request) {
    const observed = await observe(sessionId);
    if (observed.ok !== true) return { ok: false, error: observed.error, events: [] };
    const before = request.beforeSeq ?? Number.POSITIVE_INFINITY;
    const after = request.afterSeq ?? Number.NEGATIVE_INFINITY;
    const inRange = observed.events.filter((event) => event.seq < before && event.seq > after);
    if (request.maxMessages === undefined) return { ok: true, events: inRange, hasMore: false, via: 'observation' };
    const tail = sliceMessages(inRange, request.maxMessages, request.turnWindow);
    return { ok: true, events: tail.events, hasMore: tail.hasMore, via: 'observation' };
  }

  /** 释放全部观察。审查结束时调用。 */
  function release() {
    for (const entry of observations.values()) {
      if (entry?.ok === true) entry.release();
    }
    observations.clear();
  }

  return { observe, locate, window, scan, changesAfter, slice, release, failures, observations };
}

/** 去重并按 seq 升序。 */
export function dedupeAscending(events) {
  const bySeq = new Map();
  for (const event of events) bySeq.set(event.seq, event);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * 从升序事件中取最近的若干条消息（含夹在其中的结构性事件）。
 * @param {object[]} events - 升序。
 * @param {number} maxMessages
 * @param {{minMessages: number, minTurns: number}} turnWindow
 * @returns {{events: object[], hasMore: boolean}}
 */
export function sliceMessages(events, maxMessages, turnWindow = WINDOW_DEFAULT_TURN_WINDOW) {
  let messages = 0;
  let turns = 0;
  let start = events.length;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (MESSAGE_EVENT_TYPES.includes(event.type)) messages += 1;
    if (event.type === 'turn/start') turns += 1;
    start = index;
    // 到达消息上限，或两个下限都满足后停在 turn/start（与宿主 page 的 turnWindow 语义一致）。
    if (messages >= maxMessages || (messages >= turnWindow.minMessages && turns >= turnWindow.minTurns)) break;
  }
  if (messages === 0) return { events: [], hasMore: events.length > 0 };
  const selected = events.slice(start);
  const firstSeq = selected[0]?.seq;
  return { events: selected, hasMore: events.some((event) => event.seq < firstSeq) };
}
