// lib/core/session-read.js — 会话读取适配（design §3.3、§3.6、§11.2）。
// 默认路径：`sessionQuery.observeSession`（会话观察、固定切点、原始事件）与 `sessionController.page`（切点窗口、向前翻页）。
// 两者都传本次审查信号；读取失败如实返回状态，不把失败写成「没有材料」。

import { createHash } from 'node:crypto';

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
/**
 * 变化复核一次读取的默认上限：当前会话 / 祖先各自的事件数、字节与页数。页数是**单侧**（最新端或
 * 切点之后一侧）的上限；两侧各用一份，缺口再补读至多 `RECHECK_FILL_SCANS` 次，读取总量仍随上限有界
 * （design §3.8）。
 */
export const RECHECK_LIMITS = Object.freeze({
  current: Object.freeze({ maxEvents: 1000, maxBytes: 256 * 1024, maxPages: 12, pageMessages: 24 }),
  ancestor: Object.freeze({ maxEvents: 500, maxBytes: 128 * 1024, maxPages: 6, pageMessages: 24 }),
});
/**
 * 变化复核在两端未相接时向缺口补读的次数上限。撤销可能落在中间，补读使用同一次读取的事件、
 * 字节与页上限，总读取量仍随上限有界（design §3.8）。
 */
export const RECHECK_FILL_SCANS = 2;
/**
 * 空隙补扫命中的事件类型（design §3.8）：用户消息（含项目指令、询问答复、父代理派单与压缩检查点）、
 * developer 消息、压缩摘要与子代理描述。`ask_user_question` 的调用与配对结果另行按 callId 命中（见 `gapHitKeeper`）。
 */
export const GAP_SCAN_TYPES = Object.freeze(['user/message', 'developer/message', 'compaction/summary', 'subagent/descriptor']);
/**
 * 空隙按类别补扫的预算，按来源计：检查的事件数（含未命中的流水）、页数、每页消息数与命中事件的字节上限。
 * 预算用尽仍有空隙时按复核不完整处理，所以上限取“一次复核能承受的检查量”，不是“尽量放行”的量。
 */
// 补扫预算分两类：`maxExamined` 只数可能改变判断的候选事件（授权、任务、摘要、配对的询问答复），
// 工具流水再多也不耗尽它；`maxScanned` 限制总共翻过的事件数，避免长流水拖住复核。
export const GAP_SCAN_LIMITS = Object.freeze({ maxExamined: 4096, maxScanned: 40960, maxPages: 512, pageMessages: 256, maxBytes: 256 * 1024 });
/** 宿主前台询问工具名；其调用与结果在补扫中按 callId 配对。 */
const ASK_USER_QUESTION = 'ask_user_question';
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
  // 宿主事件可能带版本令牌；读取器与观察器按同一口径核对事件身份，不能把版本字段丢掉。
  if (event.version !== undefined) normalized.version = event.version;
  return normalized;
}

/** 稳定 JSON：对象键排序，保证同一内容不因键序不同得到不同摘要。 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/**
 * 事件身份摘要（design §3.5、§3.6）：观察器、材料目录与历史工具用同一个口径。
 * 有宿主版本令牌时直接使用；没有时按归一后的必要字段生成稳定摘要，对象键序不影响身份。
 * 归一化会丢掉额外顶层字段，所以不能直接对原始对象 `JSON.stringify`，否则同一事件换个读取形态就被当成替换。
 * @param {object} event
 * @returns {string}
 */
export function eventIdentityOf(event) {
  if (event?.version !== undefined) return String(event.version);
  const normalized = normalizeEvent(event) ?? { type: event?.type, seq: event?.seq };
  return createHash('sha256').update(canonicalJson(normalized)).digest('hex');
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
    ...(error.origin === 'host' ? { origin: 'host' } : {}),
  };
}

/**
 * 标记直接来自宿主调用的失败（design §10.5 读取范围、§8.6）：只在直接包裹单个宿主调用的内层
 * catch、且读取信号尚未中止时调用。可扩展的宿主错误直接带 `origin`；不可扩展或非对象时换成
 * 带 `origin`、`name`、`code`、`cause` 的新 Error。外层 catch 与 `errorOf` 本身不打标。
 */
export function markHostError(error) {
  const keep = (target) => {
    try {
      if (target !== null && (typeof target === 'object' || typeof target === 'function') && Object.isExtensible(target)) {
        Object.defineProperty(target, 'origin', { value: 'host', configurable: true, writable: true, enumerable: false });
        return target;
      }
    } catch {
      // 不可写时改用包装错误。
    }
    return undefined;
  };
  const direct = keep(error);
  if (direct !== undefined) return direct;
  const wrapped = new Error(error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error ?? 'host read failed'));
  wrapped.name = error !== null && typeof error === 'object' && typeof error.name === 'string' ? error.name : 'Error';
  if (error !== null && typeof error === 'object' && error.code !== undefined) wrapped.code = error.code;
  wrapped.cause = error;
  wrapped.origin = 'host';
  return wrapped;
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
  const refreshed = new Set();
  let released = false;
  const failures = [];
  /** @type {Map<string, object>} 本读取器内的定位结果（header/cursor）。 */
  const located = new Map();
  const expected = new Map();
  const mismatched = new Set();
  function bindCut({ sessionId, header, throughSeq, inheritedEventCount }) {
    if (header?.id !== sessionId || !Number.isSafeInteger(throughSeq)) return;
    expected.set(sessionId, header);
    headers.set(sessionId, header);
    located.set(sessionId, { ok: true, header, cursor: throughSeq, inheritedEventCount, via: 'intake' });
  }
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

  /**
   * 读取会话的宿主地址：子代理会话的 `kind:'session'` 地址会被 session-controller 拒绝
   * （“subagent Sessions require their durable parent address”），分页必须使用 durable
   * parent/child 地址；根/普通会话仍用 `kind:'session'`。mode 用 unknown，由宿主在读子历史时解析。
   */
  function addressOf(sessionId, agent) {
    const live = agent?.session;
    const liveId = live?.id ?? live?.header?.id;
    const header = (liveId === sessionId ? (live?.header ?? headers.get(sessionId)) : headers.get(sessionId));
    if (header?.origin === 'subagent' && header.parentSession) {
      return { kind: 'subagent', parentSessionId: header.parentSession, childSessionId: sessionId, mode: 'unknown' };
    }
    return { kind: 'session', sessionId };
  }

  /** 用 page 的最新尾页探测当前 cursor；只有真实宿主拒绝越界切点时返回 undefined。 */
  async function probeLatestPage(sessionId, agent) {
    const controller = deps.sessionController;
    if (controller === null || controller === undefined || typeof controller.page !== 'function') return undefined;
    try {
      const page = await controller.page({
        address: addressOf(sessionId, agent),
        throughSeq: PAGE_PROBE_THROUGH,
        maxMessages: 1,
        turnWindow: { minMessages: 1, minTurns: 1 },
      }, deps.signal);
      const events = (Array.isArray(page?.records) ? page.records : []).map(normalizeEvent).filter((event) => event !== undefined);
      const cursor = events.length === 0 ? -1 : events.at(-1).seq;
      return { cursor, events, hasMore: page?.hasMore === true, pages: 1 };
    } catch (error) {
      if (aborted(deps.signal)) return undefined;
      failures.push({ sessionId, via: 'page-probe', error: errorOf(markHostError(error)) });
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
    const probe = await probeLatestPage(sessionId, agent);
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
        failures.push({ sessionId, via: 'read-surface', error: errorOf(markHostError(error)) });
      }
    }
    if (header === undefined || via === 'header-cache') {
      if (typeof deps.sessionQuery?.readTitleSnapshot === 'function') {
        try {
          const snapshot = await deps.sessionQuery.readTitleSnapshot(sessionId, deps.signal);
          if (snapshot?.session !== undefined) {
            header = snapshot.session;
            via = header === undefined ? via : 'read-title';
          }
        } catch (error) {
          if (aborted(deps.signal)) return { ok: false, error: errorOf(error) };
          failures.push({ sessionId, via: 'read-title', error: errorOf(markHostError(error)) });
        }
      }
    }
    if (cursor === undefined) {
      const probe = await probeLatestPage(sessionId, options.agent);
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
   * 默认请求 `projectionMode:'all'`：初始装配、祖先材料与变化复核需要同一次观察的投影（inbox、
   * userQuestions），不单独再观察一次（design §3.3、§3.4、§3.8）。
   * `fresh=true` 时绕过缓存另起一次观察并立即释放，用于变化复核读取切点之后的新事件；
   * 返回的 fresh 结果不带 `release`，也不进入 `observations`。
   * @param {string} sessionId
   * @param {{fresh?: boolean, projectionMode?: 'all' | 'none'}} [options]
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
      failures.push({ sessionId, via: 'observe', error: result.error });
      return result;
    }
    try {
      if (released || aborted(deps.signal)) throw new Error('cancelled');
      let observation;
      try {
        observation = await sessionQuery.observeSession(sessionId, { projectionMode: options.projectionMode ?? 'all', signal: deps.signal });
      } catch (error) {
        if (options.projectionMode === 'none' || released || aborted(deps.signal)) throw error;
        failures.push({ sessionId, via: 'projection', error: errorOf(markHostError(error)) });
        try {
          observation = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal: deps.signal });
        } catch (secondError) {
          if (aborted(deps.signal)) throw secondError;
          throw markHostError(secondError);
        }
      }
      if (released || aborted(deps.signal)) { dispose(observation); throw new Error('cancelled'); }
      const bound = expected.get(sessionId);
      if ((observation?.header?.id !== undefined && observation.header.id !== sessionId)
        || (bound && ['id', 'createdAt', 'origin', 'parentSession'].some(key => bound[key] !== observation.header?.[key]))) {
        mismatched.add(sessionId);
        dispose(observation);
        throw new Error('observation-session-mismatch');
      }
      const cursor = Math.min(observation.cursor ?? -1, (observation.persistedEventCount ?? observation.data?.persistedEventCount ?? Infinity) - 1);
      async function readRange(after, before, limit = Infinity, deadline) {
        const end = Math.min(before, cursor + 1);
        const start = Math.max(0, after + 1, end - limit);
        if (end <= start) return [];
        if (!observation.data?.readEvents) {
          // 兼容旧宿主观察；两 RC 使用区间读取。
          return observedRange((observation.events ?? []).map(normalizeEvent).filter(Boolean), after, end, limit);
        }
        const events = [];
        for (let from = start; from < end; from += 20000) {
          if (released || aborted(deps.signal) || deadline?.() <= 0) throw new Error('read-stopped');
          const to = Math.min(end, from + 20000);
          let batch;
          try {
            batch = await observation.data.readEvents(from, to);
          } catch (error) {
            if (released || aborted(deps.signal) || deadline?.() <= 0) throw error;
            throw markHostError(error);
          }
          if (released || aborted(deps.signal) || deadline?.() <= 0) throw new Error('read-stopped');
          for (const raw of batch) {
            const event = normalizeEvent(raw);
            if (event && event.seq >= from && event.seq < to) events.push(event);
          }
        }
        return dedupeAscending(events);
      }
      const result = {
        ok: true,
        observation,
        header: observation?.header,
        readRange, cursor,
        inheritedEventCount: observation.data?.inheritedEventCount ?? observation.inheritedEventCount,
        source: observation?.source,
        projections: observation?.projections,
        release: () => dispose(observation),
      };
      headers.set(sessionId, observation?.header);
      if (options.fresh === true) {
        refreshed.add(result);
        return result;
      }
      observations.set(sessionId, result);
      return result;
    } catch (error) {
      const result = { ok: false, error: errorOf(error) };
      // 未取得租约时不缓存失败。稍后的历史工具仍按既定上界重新定位。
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
    if (mismatched.has(sessionId)) return { ok: false, events: [], hasMore: false, pages: 0, via: 'identity', error: { message: 'observation-session-mismatch' } };
    const maxMessages = request.maxMessages ?? WINDOW_DEFAULT_MAX_MESSAGES;
    const turnWindow = request.turnWindow ?? WINDOW_DEFAULT_TURN_WINDOW;
    let cutSeq = request.cutSeq;
    if (typeof cutSeq !== 'number' || !Number.isFinite(cutSeq)) {
      const location = await locate(sessionId);
      if (location.ok !== true) return { ok: false, events: [], hasMore: false, pages: 0, via: 'locate', error: location.error };
      cutSeq = location.cursor;
    }
    // 接件时没有可确认的位置：不向宿主请求负序号，也不退回到最新尾部。
    if (cutSeq < 0) return { ok: true, events: [], hasMore: false, pages: 0, via: 'intake-bound' };
    const collected = [];
    let beforeSeq = request.beforeSeq;
    let hasMore = false;
    let pages = 0;
    const pageBudget = Number.isSafeInteger(request.maxPages) && request.maxPages > 0 ? request.maxPages : pageLimit;
    let via = 'page';
    // 祖先已有观察时复用其事件切片，不从收件箱投影取材。
    const controller = request.viaObservation === true ? undefined : deps.sessionController;
    if (controller !== null && controller !== undefined && typeof controller.page === 'function') {
      try {
        while (pages < pageBudget) {
          if (aborted(deps.signal)) return { ok: false, events: collected, hasMore, pages, via, cancelled: true };
          let page;
          try {
            page = await controller.page({ address: addressOf(sessionId, request.agent), throughSeq: cutSeq, ...(beforeSeq === undefined ? {} : { beforeSeq }), maxMessages, turnWindow }, deps.signal);
          } catch (error) {
            if (aborted(deps.signal)) throw error;
            throw markHostError(error);
          }
          pages += 1;
          const events = (Array.isArray(page?.records) ? page.records : []).map(normalizeEvent)
            .filter((event) => event !== undefined && event.seq >= 0 && event.seq <= cutSeq && (beforeSeq === undefined || event.seq < beforeSeq))
            .sort((a, b) => a.seq - b.seq);
          hasMore = page?.hasMore === true;
          if (events.length === 0 && hasMore) throw new Error('window-no-progress');
          collected.unshift(...events);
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
    let inRange;
    try { inRange = await observed.readRange(upper - OBSERVATION_SLICE_SPAN - 1, upper + 1); }
    catch (error) { return { ok: false, events: dedupeAscending(collected), pages, hasMore: true, via, error: errorOf(error) }; }
    const tail = sliceMessages(inRange, maxMessages, turnWindow);
    let selected = tail.events;
    if (request.stopWhen !== undefined) {
      // 观察切片也按锚点目标向前扩展：先纳入更早事件，达到目标或收集上限即停。
      let start = inRange.length - selected.length;
      while (start > 0 && !aborted(deps.signal) && !request.stopWhen([...selected, ...collected])) {
        start = Math.max(0, start - maxMessages);
        selected = inRange.slice(start);
      }
    }
    // beforeSeq 已随翻页向前移动。观察只补较早部分，不能丢掉已经拿到的最近几页。
    const events = dedupeAscending([...selected, ...collected]);
    const earlier = events[0]?.seq ?? upper + 1;
    return { ok: !aborted(deps.signal), events, hasMore: earlier > 0, pages, via, observationCursor: observed.cursor };
  }

  /**
   * 从排他上界向前读一批，按整页结算预算；观察切片按事件数取段。权限取材在首次送审前
   * 逐批续读。complete 说明读取器不再翻页，不证明范围内每个序号都已取得，装配按实际序号核对。
   * @param {string} sessionId
   * @param {{throughSeq?: number, afterSeq?: number, beforeSeq?: number, maxEvents?: number, maxBytes?: number, maxPages?: number, agent?: object, guardOnly?: boolean, viaObservation?: boolean, deadline?: () => number}} [request]
   * @returns {Promise<{ok: true, events: object[], scanned: number, pages: number, complete: boolean, truncated: boolean, cursor: number, via: string, earliestSeq?: number, latestSeq?: number}
   *   | {ok: false, error: object, events: object[], scanned: number, pages: number, complete: false, truncated: false}>}
   */
  async function scan(sessionId, request = {}) {
    if (mismatched.has(sessionId)) return { ok: false, events: [], complete: false, pages: 0, error: { message: 'observation-session-mismatch' } };
    const afterSeq = typeof request.afterSeq === 'number' ? request.afterSeq : -1;
    const maxEvents = Number.isSafeInteger(request.maxEvents) && request.maxEvents > 0 ? request.maxEvents : 100000;
    const maxBytes = Number.isSafeInteger(request.maxBytes) && request.maxBytes > 0 ? request.maxBytes : undefined;
    const maxPages = Number.isSafeInteger(request.maxPages) && request.maxPages > 0 ? request.maxPages : SCAN_MAX_PAGES;
    const pageMessages = Number.isSafeInteger(request.pageMessages) && request.pageMessages > 0 ? request.pageMessages : 200;
    const location = await locate(sessionId, { agent: request.agent, fresh: request.fresh === true });
    if (location.ok !== true) return { ok: false, error: location.error, events: [], scanned: 0, pages: 0, complete: false, truncated: false };
    const bound = request.throughSeq;
    let cursor = Number.isSafeInteger(bound) ? Math.min(location.cursor, bound) : location.cursor;
    const controller = request.viaObservation ? undefined : deps.sessionController;
    if (cursor < 0 && controller?.page) return { ok: true, events: [], scanned: 0, pages: 0, complete: true, truncated: false, cursor, via: 'page' };
    if (controller === null || controller === undefined || typeof controller.page !== 'function') {
      const observed = await observe(sessionId, { fresh: request.fresh === true });
      if (observed.ok !== true) return { ok: false, error: observed.error, events: [], scanned: 0, pages: 0, complete: false, truncated: false };
      // 消息页末尾可能早于日志中的控制事件。原始区间按观察游标与接件上界取小值。
      if (Number.isSafeInteger(bound)) cursor = Math.min(observed.cursor, bound);
      const upper = Math.min(request.beforeSeq ?? Infinity, cursor + 1);
      let selected;
      try { selected = await observed.readRange(afterSeq, upper, maxEvents, request.deadline); }
      catch (error) { return { ok: false, error: errorOf(error), events: [], complete: false, pages: 0 }; }
      const truncated = selected.length === maxEvents && selected[0].seq > afterSeq + 1;
      return { ok: true, events: selected, scanned: selected.length, pages: 0, complete: !truncated, truncated, cursor, via: 'observation', earliestSeq: selected[0]?.seq, latestSeq: selected.at(-1)?.seq };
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
        if (request.deadline && !(request.deadline() > 0)) throw new Error('deadline');
        if (aborted(deps.signal)) return { ok: false, error: { name: 'AbortError', message: 'scan aborted' }, events: dedupeAscending(collected), scanned: collected.length, pages, complete: false, truncated: false };
        let page;
        while (true) {
          try {
            page = await controller.page({
              address: addressOf(sessionId, request.agent),
              throughSeq: cursor,
              ...(beforeSeq === undefined ? {} : { beforeSeq }),
              maxMessages: pageMessages,
            }, deps.signal);
            break;
          } catch (pageError) {
            const error = aborted(deps.signal) ? pageError : markHostError(pageError);
            if (aborted(deps.signal)) throw error;
            // 审查期间会话继续写入会让定位时的 page 切点过期；重新取宿主当前切点后有界重试，
            // 不把一次游标竞争直接写成会话不可读。
            if (!isCursorRaceError(error) || cursorRetries >= SCAN_CURSOR_RETRIES) throw error;
            cursorRetries += 1;
            const refreshed = await refreshScanCursor(sessionId, request.agent);
            if (refreshed === undefined || refreshed === cursor) throw error;
            cursor = Number.isSafeInteger(bound) ? Math.min(refreshed, bound) : refreshed;
            located.delete(sessionId);
            await yieldToLoop();
          }
        }
        pages += 1;
        const sorted = (Array.isArray(page?.records) ? page.records : [])
          .map(normalizeEvent)
          .filter((event) => event !== undefined && event.seq <= cursor && (beforeSeq === undefined || event.seq < beforeSeq))
          .sort((a, b) => a.seq - b.seq);
        if (sorted.length === 0) {
          if (page?.hasMore === true) throw new Error('scan-no-progress');
          complete = true;
          break;
        }
        // 只在页边界截断，否则按最早序号续读时会跳过同页中被截掉的事件。
        const fresh = [];
        let freshBytes = 0;
        for (const event of sorted) {
          if (seen.has(event.seq) || event.seq <= afterSeq) continue;
          fresh.push(event);
          // 续扫只需普通结果的序号与问答关联，正文不进入授权索引。
          if (!request.guardOnly || event.type !== 'tool/result') freshBytes += Buffer.byteLength(JSON.stringify(event.data ?? ''), 'utf8');
        }
        const wouldExceedEvents = collected.length > 0 && collected.length + fresh.length > maxEvents;
        const wouldExceedBytes = collected.length > 0 && maxBytes !== undefined && bytes + freshBytes > maxBytes;
        if (wouldExceedEvents || wouldExceedBytes) {
          // 本页整体留给下一段：这一段的边界就是已收事件的最早 seq，边界之上均未读。
          truncated = true;
          break;
        }
        let newCount = 0;
        for (const event of fresh) {
          seen.add(event.seq);
          collected.push(event);
          newCount += 1;
        }
        bytes += freshBytes;
        // 单页本身就超过预算：整页保留（该页已取回内存），仍在页边界停止，不用半页换预算。
        // 只有确实还有未读的更早内容才算截断：本页已到范围起点（sorted[0] <= afterSeq + 1）
        // 或宿主明确没有更早页（hasMore !== true）时，预算到界只是读完后的巧合，不能报 truncated。
        if (collected.length >= maxEvents || (maxBytes !== undefined && bytes >= maxBytes)) {
          const reachedStart = sorted[0].seq <= afterSeq + 1;
          truncated = page?.hasMore === true && !reachedStart;
          if (!truncated) complete = true;
          break;
        }
        if (newCount === 0) {
          if (sorted[0].seq > afterSeq && page?.hasMore) throw new Error('scan-no-progress');
          complete = true;
          break;
        }
        // 续读边界取本页实际收下的最早事件：该页已整页收下，下一段从这里往下读不会跳过任何事件。
        const earliest = fresh[0].seq;
        if (sorted[0].seq <= afterSeq + 1) {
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
      const marked = errorOf(error);
      if (aborted(deps.signal)) return { ok: false, error: marked, events: dedupeAscending(collected), scanned: collected.length, pages, complete: false, truncated: false };
      failures.push({ sessionId, via: 'scan', error: marked });
      const observed = request.deadline?.() <= 0 ? { ok: false } : await observe(sessionId);
      if (observed.ok && !aborted(deps.signal)) {
        try {
          const older = await observed.readRange(afterSeq, Math.min(beforeSeq ?? Infinity, cursor + 1), Math.max(0, maxEvents - collected.length), request.deadline);
          const events = dedupeAscending([...older, ...collected]);
          const complete = events[0]?.seq === afterSeq + 1;
          if (older.length) return { ok: true, events, scanned: events.length, pages, complete, truncated: !complete, cursor, via: 'observation', recovered: errorOf(error) };
        } catch { /* 保留分页已经读到的部分。 */ }
      }
      return { ok: false, error: marked, events: dedupeAscending(collected), scanned: collected.length, pages, complete: false, truncated: false };
    }
    if (!complete && !truncated) truncated = true;
    const events = dedupeAscending(collected);
    return { ok: true, events, scanned: events.length, pages, complete, truncated, cursor, via: 'page', earliestSeq: events[0]?.seq, latestSeq: events.at(-1)?.seq };
  }

  /**
   * 空隙的按类别补扫（design §3.8）：只在 `(afterSeq, beforeSeq)` 内从新到旧分页读取原始事件，按 `keep` 挑出
   * 授权、任务与摘要类事件；其余流水只计入检查数，不保留、不计字节，所以成本远低于把空隙整个补读一遍。
   * 检查的事件数、页数与命中字节各自有界。预算内没读到空隙起点时如实返回 `complete: false` 与实际检查过的
   * `covered` 区间，由调用方把剩余部分按未查范围处理，不把“没读到”写成“没有变化”。
   * @param {string} sessionId
   * @param {{afterSeq: number, beforeSeq?: number, agent?: object, keep: (event: object) => boolean,
   *   maxExamined?: number, maxScanned?: number, maxPages?: number, pageMessages?: number, maxBytes?: number}} request
   * @returns {Promise<{ok: true, events: object[], examined: number, candidates: number, pages: number, complete: boolean, covered: [number, number] | null}
   *   | {ok: false, error: object, events: object[], examined: number, pages: number, complete: false, covered: [number, number] | null}>}
   */
  async function scanTypes(sessionId, request) {
    const afterSeq = typeof request.afterSeq === 'number' ? request.afterSeq : -1;
    const keep = typeof request.keep === 'function' ? request.keep : () => true;
    const maxExamined = Number.isSafeInteger(request.maxExamined) && request.maxExamined > 0 ? request.maxExamined : GAP_SCAN_LIMITS.maxExamined;
    const maxScanned = Number.isSafeInteger(request.maxScanned) && request.maxScanned > 0 ? request.maxScanned : GAP_SCAN_LIMITS.maxScanned;
    const maxPages = Number.isSafeInteger(request.maxPages) && request.maxPages > 0 ? request.maxPages : GAP_SCAN_LIMITS.maxPages;
    const pageMessages = Number.isSafeInteger(request.pageMessages) && request.pageMessages > 0 ? request.pageMessages : GAP_SCAN_LIMITS.pageMessages;
    const maxBytes = Number.isSafeInteger(request.maxBytes) && request.maxBytes > 0 ? request.maxBytes : GAP_SCAN_LIMITS.maxBytes;
    const location = await locate(sessionId, { agent: request.agent, fresh: true });
    if (location.ok !== true) return { ok: false, error: location.error, events: [], examined: 0, pages: 0, complete: false, covered: null };
    const cursor = location.cursor;
    // beforeSeq 是排他上界；越过当前切点的部分不属于本次复核，按切点截断。
    const upper = request.beforeSeq === undefined ? cursor + 1 : Math.min(request.beforeSeq, cursor + 1);
    if (cursor < 0 || upper - 1 <= afterSeq) return { ok: true, events: [], examined: 0, candidates: 0, pages: 0, complete: true, covered: null };
    const controller = deps.sessionController;
    const failed = (error, collected, examined, candidates, pages, covered) => {
      failures.push({ sessionId, via: 'gap-scan', error: errorOf(error) });
      return { ok: false, error: errorOf(error), events: dedupeAscending(collected), examined, candidates, pages, complete: false, covered };
    };
    if (controller === null || controller === undefined || typeof controller.page !== 'function') {
      // 没有分页通道：观察已把整份日志读入内存，直接在空隙内按类别挑选，读取量以检查数与命中字节为界。
      const observed = await observe(sessionId, { fresh: true });
      if (observed.ok !== true) return { ok: false, error: observed.error, events: [], examined: 0, candidates: 0, pages: 0, complete: false, covered: null };
      let inRange;
      try { inRange = await observed.readRange(afterSeq, upper); }
      catch (error) { return failed(error, [], 0, 0, 0, null); }
      const collected = [];
      let examined = 0;
      let candidates = 0;
      let bytes = 0;
      let byteCut = false;
      for (const event of inRange) {
        examined += 1;
        if (keep(event) === true) {
          candidates += 1;
          bytes += Buffer.byteLength(JSON.stringify(event.data ?? ''), 'utf8');
          collected.push(event);
          if (bytes >= maxBytes) { byteCut = true; break; }
        }
        if (examined >= maxScanned && candidates > 0) break;
        if (candidates >= maxExamined) break;
      }
      const complete = examined >= inRange.length && byteCut !== true && candidates < maxExamined;
      const covered = examined === 0 ? null : [inRange[0].seq, inRange[examined - 1].seq];
      return { ok: true, events: dedupeAscending(collected), examined, candidates, pages: 0, complete, covered: complete ? [afterSeq + 1, upper - 1] : covered };
    }
    const collected = [];
    const seen = new Set();
    let beforeSeq = upper;
    let pages = 0;
    let examined = 0;
    let candidates = 0;
    let bytes = 0;
    let complete = false;
    let covered = null;
    let cursorRetries = 0;
    try {
      while (pages < maxPages && (candidates === 0 || examined < maxScanned) && candidates < maxExamined) {
        if (aborted(deps.signal)) return { ok: false, error: { name: 'AbortError', message: 'scan aborted' }, events: dedupeAscending(collected), examined, candidates, pages, complete: false, covered };
        let page;
        while (true) {
          try {
            page = await controller.page({
              address: addressOf(sessionId, request.agent),
              throughSeq: cursor,
              beforeSeq,
              maxMessages: pageMessages,
            }, deps.signal);
            break;
          } catch (pageError) {
            const error = aborted(deps.signal) ? pageError : markHostError(pageError);
            if (aborted(deps.signal)) throw error;
            // 审查期间会话继续写入会让定位时的切点过期；重新取宿主当前切点后有界重试，与 `scan` 同一口径。
            if (!isCursorRaceError(error) || cursorRetries >= SCAN_CURSOR_RETRIES) throw error;
            cursorRetries += 1;
            const refreshed = await refreshScanCursor(sessionId, request.agent);
            if (refreshed === undefined || refreshed === cursor) throw error;
            located.delete(sessionId);
            await yieldToLoop();
          }
        }
        pages += 1;
        const events = (Array.isArray(page?.records) ? page.records : [])
          .map(normalizeEvent)
          .filter((event) => event !== undefined && event.seq <= cursor && event.seq <= beforeSeq)
          .sort((a, b) => a.seq - b.seq);
        if (events.length === 0) {
          complete = true;
          break;
        }
        let newCount = 0;
        let byteCut = false;
        // 本页检查过的区间：页内事件按 seq 升序，跨页从新到旧；中途停下时以实际检查到的最后一条为界。
        let pageLow;
        let pageHigh;
        for (const event of events) {
          if (seen.has(event.seq)) continue;
          seen.add(event.seq);
          if (event.seq <= afterSeq || event.seq >= upper) continue;
          newCount += 1;
          examined += 1;
          pageLow = pageLow === undefined ? event.seq : Math.min(pageLow, event.seq);
          pageHigh = pageHigh === undefined ? event.seq : Math.max(pageHigh, event.seq);
          if (keep(event) === true) {
            candidates += 1;
            bytes += Buffer.byteLength(JSON.stringify(event.data ?? ''), 'utf8');
            collected.push(event);
            if (bytes >= maxBytes) { byteCut = true; break; }
          }
          if (examined >= maxScanned && candidates > 0) break;
          if (candidates >= maxExamined) break;
        }
        if (pageLow !== undefined) {
          // 跨页从新到旧，页内从旧到新。预算在页中耗尽时只检查了该页较旧的一半，
          // 较新的一半没读；只有本页检查到的最高序号与已覆盖区间相接（没有跳号）才合并。
          // 否则中间的未读段会被 [min,max] 谎报成已覆盖，撤销因此漏检。
          if (covered === null) covered = [pageLow, pageHigh];
          else if (pageHigh >= covered[0] - 1) covered = [Math.min(covered[0], pageLow), Math.max(covered[1], pageHigh)];
        }
        if (byteCut || (examined >= maxScanned && candidates > 0) || candidates >= maxExamined) break;
        // 宿主对 beforeSeq 的边界口径可能是排他也可能是包含；本页只回包含边界时向前退一条再取。
        if (newCount === 0) {
          if (page?.hasMore !== true || beforeSeq <= 0) {
            complete = true;
            break;
          }
          beforeSeq -= 1;
          await yieldToLoop();
          continue;
        }
        const earliest = events[0].seq;
        if (earliest <= afterSeq + 1 || page?.hasMore !== true) {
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
      if (aborted(deps.signal)) return { ok: false, error: errorOf(error), events: dedupeAscending(collected), examined, candidates, pages, complete: false, covered };
      return failed(error, collected, examined, candidates, pages, covered);
    }
    return { ok: true, events: dedupeAscending(collected), examined, candidates, pages, complete, covered: complete ? [afterSeq + 1, upper - 1] : covered };
  }

  /**
   * 变化复核读取切点之后的材料。单次读取有界：先从最新端向早扫描；预算内未到达切点时，再从切点
   * 之后一侧读取同样有界的一段，使两端都被检查（撤销通常紧随切点到达，或在结论形成前到达）。
   * 两端仍未相接时，从靠尾端的缺口继续补读至多 `RECHECK_FILL_SCANS` 次，避免撤销落在中间被漏掉。
   * 补读后仍有空隙，按类别补扫（design §3.8）：只在空隙内取授权、任务与摘要类事件，命中并入返回事件；
   * 补扫预算内仍覆盖不到的部分如实放进 `unscanned`，由调用方按“复核不完整”处理，不把没读到的撤销当作不存在。
   * @param {string} sessionId
   * @param {number} afterSeq
   * @param {{agent?: object, maxEvents?: number, maxBytes?: number, maxPages?: number, pageMessages?: number, knownAskCallIds?: Iterable<string>}} [options]
   * @returns {Promise<{ok: boolean, events: object[], incomplete: boolean, reason?: string, cursor?: number,
   *   unscanned?: Array<{range: [number, number]}>, scannedRange?: [number, number] | null,
   *   gapScan?: Array<{range: [number, number], covered: [number, number] | null, examined: number, hits: number}>}>}
   */
  async function changesAfter(sessionId, afterSeq, options = {}) {
    const limits = {
      agent: options.agent,
      fresh: true,
      maxEvents: options.maxEvents ?? 1000,
      maxBytes: options.maxBytes ?? 256 * 1024,
      maxPages: options.maxPages ?? 12,
      pageMessages: options.pageMessages ?? 24,
    };
    const tail = await scan(sessionId, { afterSeq, ...limits });
    if (tail.ok !== true) return { ok: false, events: tail.events ?? [], incomplete: true, reason: tail.error?.message ?? 'scan-failed' };
    if (tail.complete === true) {
      return { ok: true, events: tail.events, incomplete: false, cursor: tail.cursor, scannedRange: rangeOfSeqs(tail.events) };
    }
    // 尾部预算内未到达切点：从切点之后一侧再读同样有界的一段，使两端都被检查。
    // 用页数与每页消息数折算 beforeSeq 锚点；实际读取量仍由 scan 的事件、字节与页上限约束。
    const headSpan = limits.maxPages * limits.pageMessages;
    const head = await scan(sessionId, { afterSeq, beforeSeq: afterSeq + 1 + headSpan, ...limits });
    if (head.ok !== true) return { ok: false, events: tail.events, incomplete: true, reason: head.error?.message ?? 'scan-failed' };
    let merged = dedupeAscending([...tail.events, ...head.events]);
    let unscanned = gapsWithin(merged, afterSeq, tail.cursor);
    // 两端仍未相接：从靠尾端的缺口向早补读。撤销可能落在中间，不能因为两端都检查过就假定
    // 缺口里没有相关输入；补读仍受同一事件、字节与页上限约束，失败按读取失败交给调用方。
    for (let fill = 0; fill < RECHECK_FILL_SCANS && unscanned.length > 0; fill += 1) {
      const gap = unscanned.at(-1);
      const filled = await scan(sessionId, {
        afterSeq: gap.range[0] - 1,
        beforeSeq: gap.range[1] + 1,
        ...limits,
      });
      if (filled.ok !== true) {
        return { ok: false, events: merged, incomplete: true, reason: filled.error?.message ?? 'scan-failed' };
      }
      if (filled.events.length === 0) break;
      merged = dedupeAscending([...merged, ...filled.events]);
      unscanned = gapsWithin(merged, afterSeq, tail.cursor);
    }
    // 按类别补扫剩余空隙：只取用户消息、developer 消息、压缩摘要等授权/任务事件与配对的询问答复，
    // 流水只计检查数；各空隙共用一份检查预算。询问调用与答复可能分属两页（分页从新到旧，答复先于
    // 调用被看到），空隙内发现新的询问调用时按完整调用集合再扫一遍，使落在本空隙的答复也能配上。
    const gapScan = [];
    const typeCovered = [];
    let budget = GAP_SCAN_LIMITS.maxExamined;
    const keeper = gapHitKeeper(options.knownAskCallIds);
    for (const gap of unscanned) {
      if (budget <= 0) break;
      const request = { afterSeq: gap.range[0] - 1, beforeSeq: gap.range[1] + 1, agent: options.agent, keep: keeper.keep };
      const known = keeper.askIds.size;
      let scanned = await scanTypes(sessionId, { ...request, maxExamined: budget });
      if (scanned.ok !== true) return { ok: false, events: merged, incomplete: true, reason: scanned.error?.message ?? 'scan-failed' };
      let hits = scanned.events;
      let examined = scanned.examined;
      let candidates = scanned.candidates;
      if (keeper.askIds.size > known && budget - candidates > 0) {
        const again = await scanTypes(sessionId, { ...request, maxExamined: budget - candidates });
        if (again.ok !== true) return { ok: false, events: merged, incomplete: true, reason: again.error?.message ?? 'scan-failed' };
        hits = dedupeAscending([...hits, ...again.events]);
        examined += again.examined;
        // 第二次扫描覆盖同一空隙；候选数取两次的较大值，不把同一批候选重复扣预算。
        candidates = Math.max(candidates, again.candidates);
      }
      budget -= candidates;
      if (hits.length > 0) merged = dedupeAscending([...merged, ...hits]);
      if (scanned.covered !== null) typeCovered.push(scanned.covered);
      gapScan.push({ range: gap.range, covered: scanned.covered, examined, candidates, hits: hits.length });
    }
    // 已读事件与补扫检查过的区间合起来仍覆盖不到的部分才是未查范围；有未查范围就不算扫完。
    const remaining = uncoveredWithin(merged, typeCovered, afterSeq, tail.cursor);
    const complete = remaining.length === 0;
    return {
      ok: true,
      events: merged,
      incomplete: !complete,
      ...(complete ? {} : { reason: 'gap-scan-budget' }),
      cursor: tail.cursor,
      scannedRange: rangeOfSeqs(merged),
      ...(remaining.length === 0 ? {} : { unscanned: remaining }),
      ...(gapScan.length === 0 ? {} : { gapScan }),
    };
  }

  /**
   * 变化复核：从**一次** `projectionMode:'all'` 的观察读取切点之后的新增事件与同一观察的投影。
   * 用于不存活祖先的待处理输入（线格式 `inbox`）以及当前会话 inbox 不可读时的降级读取。
   * 读取后立即归还观察；事件选择按事件数/字节有界。裁剪留下的空隙按类别补扫（design §3.8）：观察已把
   * 整份日志读入内存，空隙内只挑授权、任务、摘要与配对的询问答复补回已选集合，流水仍不进入，所以这条
   * 路径不留未查范围；读取失败、投影缺失仍如实标出不完整。
   * @param {string} sessionId
   * @param {number} afterSeq
   * @param {{maxEvents?: number, maxBytes?: number, maxPages?: number, knownAskCallIds?: Iterable<string>}} [options]
   * @returns {Promise<{ok: boolean, events: object[], incomplete: boolean, reason?: string, cursor?: number,
   *   projections?: object, projectionMissing?: boolean, cancelled?: boolean,
   *   unscanned?: Array<{range: [number, number]}>, scannedRange?: [number, number] | null,
   *   gapScan?: Array<{range: [number, number], covered: [number, number] | null, examined: number, hits: number}>}>}
   */
  async function changesAfterObserved(sessionId, afterSeq, options = {}) {
    const sessionQuery = deps.sessionQuery;
    if (sessionQuery === null || sessionQuery === undefined || typeof sessionQuery.observeSession !== 'function') {
      return { ok: false, events: [], incomplete: true, projectionMissing: true, reason: 'sessionQuery.observeSession unavailable' };
    }
    let observation;
    try {
      observation = await sessionQuery.observeSession(sessionId, { projectionMode: 'all', signal: deps.signal });
    } catch (error) {
      if (aborted(deps.signal)) return { ok: false, events: [], incomplete: true, reason: 'cancelled', cancelled: true };
      const marked = markHostError(error);
      failures.push({ sessionId, via: 'observe-changes', error: errorOf(marked) });
      return { ok: false, events: [], incomplete: true, projectionMissing: true, reason: errorOf(marked).message };
    }
    try {
      let raw;
      if (observation.data?.readEvents) {
        try {
          raw = await observation.data.readEvents(Math.max(0, afterSeq + 1), Math.min(observation.cursor + 1, observation.persistedEventCount ?? Infinity));
        } catch (error) {
          if (!aborted(deps.signal)) throw markHostError(error);
          throw error;
        }
      } else {
        raw = observation.events;
      }
      const all = (raw ?? []).map(normalizeEvent).filter(Boolean).sort((a,b) => a.seq - b.seq);
      const newer = all.filter((event) => event.seq > afterSeq);
      const maxEvents = Number.isSafeInteger(options.maxEvents) && options.maxEvents > 0 ? options.maxEvents : 1000;
      const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : 256 * 1024;
      // 与分页路径同一口径：事件数超限时保留两端（最新端与切点之后各一半），让撤销常见的两个到达位置都被检查。
      let selected = newer;
      if (selected.length > maxEvents) {
        const half = Math.floor(maxEvents / 2);
        selected = [...newer.slice(0, half), ...newer.slice(-half)];
      }
      // 字节上限从最新端向早累加；超出的事件不再纳入，留出的空隙交给下面的按类别补扫。
      const kept = [];
      let bytes = 0;
      for (let index = selected.length - 1; index >= 0; index -= 1) {
        const event = selected[index];
        const size = Buffer.byteLength(JSON.stringify(event.data ?? ''), 'utf8');
        if (bytes + size > maxBytes) break;
        kept.push(event);
        bytes += size;
      }
      selected = kept.reverse();
      const cursor = typeof observation?.cursor === 'number' ? observation.cursor : (all.at(-1)?.seq ?? -1);
      // 按类别补扫：空隙里的用户授权、任务变更、摘要与配对的询问答复补回已选集合，祖先的大量工具流水
      // 不能再把这些藏进缺口。事件在内存里按 seq 升序，调用先于答复，单遍即可配对。
      const keeper = gapHitKeeper(options.knownAskCallIds);
      const selectedSeqs = new Set(selected.map((event) => event.seq));
      const gapScan = [];
      for (const gap of gapsWithin(selected, afterSeq, cursor)) {
        const inGap = newer.filter((event) => event.seq >= gap.range[0] && event.seq <= gap.range[1]);
        const hits = inGap.filter((event) => keeper.keep(event) === true);
        for (const hit of hits) {
          if (selectedSeqs.has(hit.seq)) continue;
          selectedSeqs.add(hit.seq);
          selected.push(hit);
        }
        gapScan.push({ range: gap.range, covered: gap.range, examined: inGap.length, candidates: hits.length, hits: hits.length });
      }
      const projections = observation?.projections?.values;
      return {
        ok: true,
        events: dedupeAscending(selected),
        incomplete: false,
        cursor,
        scannedRange: rangeOfSeqs(selected),
        ...(gapScan.length === 0 ? {} : { gapScan }),
        ...(projections === undefined ? { projectionMissing: true } : { projections, projectionMissing: projections?.inbox === undefined }),
      };
    } finally {
      dispose(observation);
    }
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
    const inRange = await observed.readRange(after, before);
    if (request.maxMessages === undefined) return { ok: true, events: inRange, hasMore: false, via: 'observation' };
    const tail = sliceMessages(inRange, request.maxMessages, request.turnWindow);
    return { ok: true, events: tail.events, hasMore: tail.hasMore, via: 'observation' };
  }

  /** 释放全部观察。审查结束时调用。 */
  function release() {
    for (const entry of observations.values()) {
      if (entry?.ok === true) entry.release();
    }
    released = true;
    for (const entry of refreshed) entry.release();
    refreshed.clear();
    observations.clear();
  }

  return { bindCut, observe, locate, window, scan, scanTypes, changesAfter, changesAfterObserved, slice, release, failures, observations };
}

/** 宿主事件按序排列。缺失事件会使下标与序号不同，按序号定位，避免续读每一段都扫描整份历史。 */
function observedRange(events, after, before, limit = Infinity) {
  const lowerBound = (seq) => {
    let lo = 0;
    let hi = events.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (events[mid].seq < seq) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const end = lowerBound(before);
  return events.slice(Math.max(lowerBound(after + 1), end - limit), end);
}

/** 去重并按 seq 升序。 */
export function dedupeAscending(events) {
  const bySeq = new Map();
  for (const event of events) bySeq.set(event.seq, event);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** 已覆盖事件的 seq 范围 `[最早, 最新]`；没有事件时 null。 */
export function rangeOfSeqs(events) {
  if (!Array.isArray(events) || events.length === 0) return null;
  return [events[0].seq, events.at(-1).seq];
}

/**
 * 计算 `(afterSeq, cursor]` 内未被已覆盖事件填满的 seq 区间。
 * 已覆盖事件须按 seq 升序且去重；相邻事件 seq 连续时没有空隙。宿主 seq 是连续日志编号，
 * 若首个覆盖事件不是切点后第一条，或相邻覆盖事件之间有跳号，都记为未查空隙。
 * @param {object[]} events - 升序、去重的已覆盖事件。
 * @param {number} afterSeq
 * @param {number} cursor
 * @returns {Array<{range: [number, number]}>}
 */
export function gapsWithin(events, afterSeq, cursor) {
  const gaps = [];
  if (!Array.isArray(events) || events.length === 0) {
    return cursor > afterSeq ? [{ range: [afterSeq + 1, cursor] }] : [];
  }
  let previous = afterSeq;
  for (const event of events) {
    if (event.seq > previous + 1) gaps.push({ range: [previous + 1, event.seq - 1] });
    previous = Math.max(previous, event.seq);
  }
  if (cursor > previous) gaps.push({ range: [previous + 1, cursor] });
  return gaps;
}

/**
 * 已读事件与按类别检查过的区间合起来，在 `(afterSeq, cursor]` 内仍没覆盖的 seq 区间。
 * 已读事件逐条覆盖；补扫检查过的区间整体覆盖（其中只有授权/任务类事件被保留，流水按类别排除）。
 * 返回的每个区间都是读取成功、但既没读也没按类别检查过的范围。
 * @param {object[]} events - 升序、去重的已覆盖事件。
 * @param {Array<[number, number]>} typeCovered - 按类别检查过的闭区间。
 * @param {number} afterSeq
 * @param {number} cursor
 * @returns {Array<{range: [number, number]}>}
 */
export function uncoveredWithin(events, typeCovered, afterSeq, cursor) {
  let gaps = gapsWithin(events, afterSeq, cursor).map((gap) => gap.range);
  for (const [lo, hi] of Array.isArray(typeCovered) ? typeCovered : []) {
    gaps = gaps.flatMap(([gapLo, gapHi]) => {
      if (gapHi < lo || gapLo > hi) return [[gapLo, gapHi]];
      const parts = [];
      if (gapLo < lo) parts.push([gapLo, lo - 1]);
      if (gapHi > hi) parts.push([hi + 1, gapHi]);
      return parts;
    });
  }
  return gaps.map((range) => ({ range }));
}

/**
 * 空隙补扫的命中判定（design §3.8）：用户消息、developer 消息、压缩摘要与子代理描述直接命中；
 * `ask_user_question` 的调用（普通 `tool/call` 与 PTC `tool/ptc-dispatch-start`）命中并登记 callId，
 * 其结果事件按 callId 配对命中。切点之前已登记的询问调用由 `knownAskCallIds` 给出，答复落在空隙里时
 * 仍能配上；调用本身只是执行证据，进入返回事件只为让调用方的配对索引能登记它。
 * @param {Iterable<string>} [knownAskCallIds]
 * @returns {{keep: (event: object) => boolean, askIds: Set<string>}}
 */
export function gapHitKeeper(knownAskCallIds) {
  const askIds = new Set(knownAskCallIds ?? []);
  const keep = (event) => {
    if (GAP_SCAN_TYPES.includes(event?.type)) return true;
    const data = event?.data ?? {};
    if (event?.type === 'tool/call' && data.name === ASK_USER_QUESTION) {
      if (typeof data.callId === 'string') askIds.add(data.callId);
      return true;
    }
    if (event?.type === 'tool/ptc-dispatch-start' && data.name === ASK_USER_QUESTION) {
      if (typeof data.subCallId === 'string') askIds.add(data.subCallId);
      return true;
    }
    if (event?.type === 'tool/result') {
      const callId = data.message?.toolCallId;
      return typeof callId === 'string' && askIds.has(callId);
    }
    if (event?.type === 'tool/ptc-dispatch') {
      return data.name === ASK_USER_QUESTION && typeof data.subCallId === 'string' && askIds.has(data.subCallId);
    }
    return false;
  };
  return { keep, askIds };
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
