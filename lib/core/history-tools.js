// lib/core/history-tools.js — 按需历史读取（design §3.6）：history_search / history_page。
// 服务端把范围限定在本次审批的会话与祖先链（current/parent/root），不接受任意会话 id；不返回模型派生摘要。
// 优先在本次审查持有的 SessionObservation.events 上扫描或切片（同一会话只观察一次），按块让出事件循环并检查信号与总时限。

import { classifyEvent, messageOf, textOf } from './sources.js';
import { errorOf, aborted } from './session-read.js';
import { MESSAGE_EVENT_TYPES, WINDOW_DEFAULT_TURN_WINDOW, sliceMessages } from './session-read.js';

/** 查询字符串上限。 */
export const HISTORY_QUERY_MAX_CHARS = 256;
/** 命中/分页默认与上限。 */
export const HISTORY_LIMIT_DEFAULT = 10;
export const HISTORY_LIMIT_MAX = 50;
/** 每扫描多少条事件让出一次事件循环并检查取消/时限。 */
export const SCAN_CHUNK = 200;
/** 单条摘录字符上限。 */
export const EXCERPT_CHARS = 400;
/** 本地扫描的事件数上限（超过即标不完整，不无限扫描）。 */
export const SCAN_MAX_EVENTS = 100000;

/** 工具定义（参数 schema 与实现同源）。 */
export const HISTORY_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'history_search',
    description: 'Search earlier session material by fixed string. scope is limited to this approval\'s session chain: current, parent or root. Results are excerpts with seq/type/source; an empty result proves nothing.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: HISTORY_QUERY_MAX_CHARS, description: 'Fixed string (not a regular expression); matched case-insensitively in message text and tool arguments/results.' },
        scope: { type: 'string', enum: ['current', 'parent', 'root'], description: 'Which session of the approval chain to search.' },
        limit: { type: 'integer', minimum: 1, maximum: HISTORY_LIMIT_MAX, description: `Maximum hits (default ${HISTORY_LIMIT_DEFAULT}).` },
      },
      required: ['query', 'scope'],
      additionalProperties: false,
    },
  },
  {
    name: 'history_page',
    description: 'Read a page of raw earlier events from one session of the approval chain (current, parent or root). Only pages towards older history; returns raw events with source categories, never derived summaries.',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['current', 'parent', 'root'], description: 'Which session of the approval chain to read.' },
        beforeSeq: { type: 'integer', minimum: 0, description: 'Read events with seq lower than this value; omit to read the latest window at the approval cut.' },
        maxMessages: { type: 'integer', minimum: 1, maximum: HISTORY_LIMIT_MAX, description: `Maximum message events per page (default ${HISTORY_LIMIT_DEFAULT}).` },
      },
      required: ['scope'],
      additionalProperties: false,
    },
  },
]);

/** 事件的检索文本：消息内容 + 工具参数/结果。 */
function searchableTextOf(event) {
  const message = messageOf(event);
  const parts = [];
  if (message !== undefined) parts.push(textOf(message.content));
  const data = event.data;
  if (data !== null && data !== undefined && typeof data === 'object') {
    if (typeof data.arguments === 'string') parts.push(data.arguments);
    if (typeof data.summary !== 'undefined' && Array.isArray(data.summary)) parts.push(textOf(data.summary));
    if (typeof data.name === 'string') parts.push(data.name);
  }
  return parts.join('\n');
}

/** 生成带上下文的摘录。 */
function excerptOf(text, needle) {
  const index = text.toLowerCase().indexOf(needle.toLowerCase());
  if (index < 0) return text.slice(0, EXCERPT_CHARS);
  const start = Math.max(0, index - Math.floor(EXCERPT_CHARS / 2));
  const end = Math.min(text.length, start + EXCERPT_CHARS);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/**
 * 建立历史工具执行器。
 * @param {object} input
 * @param {{current: string, parent?: string|null, root?: string|null}} input.chain - 本次审批的会话链。
 * @param {object} input.reader - `createSessionReader` 实例（持有观察）。
 * @param {number} input.cutSeq - 当前会话固定切点。
 * @param {AbortSignal} [input.signal]
 * @param {() => number} [input.deadline] - 返回剩余毫秒；`<=0` 即到点。
 * @param {() => Promise<void>} [input.yieldToLoop]
 * @param {any} [input.filterEvents] - 可选的 `sessionQuery.filterEvents`（无取消参数；本实现不使用，仅为如实报告）。
 */
export function createHistoryTools(input) {
  const { chain, reader, cutSeq, signal } = input;
  const remaining = input.deadline ?? (() => Number.POSITIVE_INFINITY);
  const yieldToLoop = input.yieldToLoop ?? (() => new Promise((resolve) => setImmediate(resolve)));
  const state = { calls: 0, searches: 0, pages: 0, cancelled: 0, timeouts: 0, failures: 0 };

  const scopeSessionId = (scope) => {
    if (scope === 'current') return chain.current;
    if (scope === 'parent') return chain.parent ?? undefined;
    if (scope === 'root') return chain.root ?? undefined;
    return undefined;
  };

  const stop = () => {
    if (aborted(signal)) return 'cancelled';
    if (remaining() <= 0) return 'timeout';
    return undefined;
  };

  /**
   * 取得某会话在切点内的事件。优先通过有界分页扫描（仅历史查询按需 O(n)），不触发全量观察；
   * 当前会话以本次审批的 cutSeq 为上限。
   */
  const eventsOf = async (scope, sessionId) => {
    if (typeof reader.scan === 'function') {
      const limit = scope === 'current' ? cutSeq : undefined;
      const scanned = await reader.scan(sessionId, {
        afterSeq: -1,
        ...(limit === undefined ? {} : { beforeSeq: limit + 1 }),
        maxEvents: SCAN_MAX_EVENTS,
        maxPages: 512,
      });
      if (scanned.ok !== true) return { ok: false, error: scanned.error, incomplete: true };
      return {
        ok: true,
        events: scanned.events.filter((event) => limit === undefined || event.seq <= limit),
        cursor: scanned.cursor,
        incomplete: scanned.complete !== true,
      };
    }
    const observed = await reader.observe(sessionId);
    if (observed.ok !== true) return { ok: false, error: observed.error };
    const limit = scope === 'current' ? Math.min(cutSeq, observed.cursor) : observed.cursor;
    return { ok: true, events: observed.events.filter((event) => event.seq <= limit), cursor: limit, incomplete: false };
  };

  async function search(args) {
    const query = typeof args.query === 'string' ? args.query : '';
    const scope = args.scope;
    const limit = clampInt(args.limit, HISTORY_LIMIT_DEFAULT, 1, HISTORY_LIMIT_MAX);
    if (query.trim().length === 0 || query.length > HISTORY_QUERY_MAX_CHARS) return { status: 'error', code: 'INVALID_QUERY', message: `query must be 1–${HISTORY_QUERY_MAX_CHARS} characters` };
    const sessionId = scopeSessionId(scope);
    if (sessionId === undefined || sessionId === null) return { status: 'error', code: 'SCOPE_UNAVAILABLE', message: `scope "${String(scope)}" has no session in this approval chain` };
    state.searches += 1;
    const source = await eventsOf(scope, sessionId);
    if (source.ok !== true) return { status: 'unavailable', scope, sessionId, reason: source.error?.message ?? 'observe-failed' };
    const needle = query.toLowerCase();
    const hits = [];
    let scanned = 0;
    let incomplete = source.incomplete === true;
    let stopReason;
    for (let index = source.events.length - 1; index >= 0; index -= 1) {
      const event = source.events[index];
      scanned += 1;
      const category = classifyEvent(event).category;
      if (category === 'skip') {
        if (scanned % SCAN_CHUNK === 0) {
          stopReason = stop();
          if (stopReason !== undefined) break;
          await yieldToLoop();
        }
        continue;
      }
      const haystack = searchableTextOf(event);
      if (haystack.toLowerCase().includes(needle)) {
        const info = classifyEvent(event);
        hits.push({ seq: event.seq, type: event.type, category: info.category, source: info.sourceKind ?? 'unknown', excerpt: excerptOf(haystack, query) });
        if (hits.length >= limit) break;
      }
      if (scanned >= SCAN_MAX_EVENTS) {
        incomplete = true;
        break;
      }
      if (scanned % SCAN_CHUNK === 0) {
        stopReason = stop();
        if (stopReason !== undefined) break;
        await yieldToLoop();
      }
    }
    if (stopReason === undefined) stopReason = stop();
    hits.sort((a, b) => a.seq - b.seq);
    if (stopReason === 'cancelled') {
      state.cancelled += 1;
      return { status: 'cancelled', scope, sessionId, scanned, partialHits: hits };
    }
    if (stopReason === 'timeout') {
      state.timeouts += 1;
      return { status: 'timeout', scope, sessionId, scanned, partialHits: hits };
    }
    if (hits.length === 0) return { status: 'empty', scope, sessionId, scanned, incomplete, note: '空结果不证明没有限制或撤销' };
    return { status: 'ok', scope, sessionId, scanned, total: hits.length, truncated: hits.length >= limit, incomplete, hits };
  }

  async function page(args) {
    const scope = args.scope;
    const maxMessages = clampInt(args.maxMessages, HISTORY_LIMIT_DEFAULT, 1, HISTORY_LIMIT_MAX);
    const sessionId = scopeSessionId(scope);
    if (sessionId === undefined || sessionId === null) return { status: 'error', code: 'SCOPE_UNAVAILABLE', message: `scope "${String(scope)}" has no session in this approval chain` };
    state.pages += 1;
    const location = typeof reader.locate === 'function' ? await reader.locate(sessionId) : undefined;
    if (location !== undefined && location.ok !== true) return { status: 'unavailable', scope, sessionId, reason: location.error?.message ?? 'locate-failed' };
    const cut = location !== undefined
      ? (scope === 'current' ? Math.min(cutSeq, location.cursor) : location.cursor)
      : undefined;
    if (args.beforeSeq !== undefined && cut !== undefined && args.beforeSeq > cut + 1) {
      return { status: 'error', code: 'BEYOND_CUT', message: `beforeSeq must be within the approval cut (<= ${cut + 1}); use history_search for later material` };
    }
    if (typeof reader.window === 'function') {
      const result = await reader.window(sessionId, {
        ...(cut === undefined ? {} : { cutSeq: cut }),
        ...(args.beforeSeq === undefined ? {} : { beforeSeq: args.beforeSeq }),
        maxMessages,
        maxPages: 1,
      });
      if (result.ok !== true) return { status: 'unavailable', scope, sessionId, reason: result.error?.message ?? 'page-failed' };
      if (aborted(signal)) return { status: 'cancelled', scope, sessionId, events: [], hasMore: false };
      const selected = result.events.map((event) => ({ seq: event.seq, time: event.time, type: event.type, category: classifyEvent(event).category, data: event.data }));
      return {
        status: 'ok',
        scope,
        sessionId,
        cutSeq: cut ?? location?.cursor,
        via: 'page',
        pages: result.pages,
        seqRange: selected.length === 0 ? null : [selected[0].seq, selected.at(-1).seq],
        hasMore: result.hasMore,
        truncated: false,
        events: selected,
      };
    }
    const source = await eventsOf(scope, sessionId);
    if (source.ok !== true) return { status: 'unavailable', scope, sessionId, reason: source.error?.message ?? 'observe-failed' };
    const before = typeof args.beforeSeq === 'number' && Number.isFinite(args.beforeSeq) ? args.beforeSeq : source.cursor + 1;
    if (args.beforeSeq !== undefined && args.beforeSeq > source.cursor + 1) return { status: 'error', code: 'BEYOND_CUT', message: `beforeSeq must be within the approval cut (<= ${source.cursor + 1}); use history_search for later material` };
    const inRange = source.events.filter((event) => event.seq < before);
    const selected = sliceMessages(inRange, maxMessages, WINDOW_DEFAULT_TURN_WINDOW).events;
    const stopReason = stop();
    if (stopReason !== undefined) {
      if (stopReason === 'cancelled') state.cancelled += 1;
      else state.timeouts += 1;
      return { status: stopReason, scope, sessionId, events: [], hasMore: false };
    }
    const firstSeq = selected[0]?.seq;
    return {
      status: 'ok',
      scope,
      sessionId,
      cutSeq: source.cursor,
      seqRange: selected.length === 0 ? null : [firstSeq, selected.at(-1).seq],
      hasMore: selected.length === 0 ? inRange.length > 0 : inRange.some((event) => event.seq < firstSeq),
      truncated: false,
      events: selected.map((event) => ({ seq: event.seq, time: event.time, type: event.type, category: classifyEvent(event).category, data: event.data })),
    };
  }

  /** 执行一次工具调用；永不抛错，状态闭集见各分支。 */
  async function execute(name, args = {}) {
    state.calls += 1;
    try {
      if (name === 'history_search') return await search(args);
      if (name === 'history_page') return await page(args);
      return { status: 'error', code: 'UNKNOWN_TOOL', message: `investigation tool ${String(name)} is not supported` };
    } catch (error) {
      state.failures += 1;
      return { status: 'error', code: 'INTERNAL', message: errorOf(error).message };
    }
  }

  return { tools: HISTORY_TOOL_DEFINITIONS, execute, state };
}

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}
