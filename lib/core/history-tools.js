// lib/core/history-tools.js — 按需历史读取（design §3.6）：history_search / history_page。
// 服务端把范围限定在本次审批的会话与祖先链（current/parent/root），不接受任意会话 id；不返回模型派生摘要。
// 优先在本次审查持有的 SessionObservation.events 上扫描或切片（同一会话只观察一次），按块让出事件循环并检查信号与总时限。
// 搜索从最晚事件向更早扫描：到界（命中上限、事件上限、取消、总时限）或扫到起点为止，未查完时交回未查范围与
// `nextBeforeSeq`；模型用 `beforeSeq` 从该处继续同一查询，不重复搜索已查事件（requirements 85/87、design §3.6）。
// `history_page` 还可按 `eventSeq` 从来源重新取单条事件，用 `offset`/`maxChars` 分段读正文（ISS-619）：
// 材料预览只保留正文开头，分段读取不依赖该预览或先前页结果，返回 total/hasMore/nextOffset 供无缝续读。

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
/** 单条事件正文按偏移读取的默认与最大字符数。 */
export const HISTORY_TEXT_DEFAULT_CHARS = 8000;
export const HISTORY_TEXT_MAX_CHARS = 16384;
/** 本地扫描的事件数上限（超过即标不完整，不无限扫描）。 */
export const SCAN_MAX_EVENTS = 100000;

/**
 * 工具定义（参数 schema 与实现同源）。
 * `description` 是英文原文，`descriptionZh` 是同义的中文说明（工具与参数的正式名称不翻译）；
 * 发给模型的 schema 按当次审查语言在两者之间选择（`review-tools.js` 的 `toolSchemaOf`，ISS-513）。
 */
export const HISTORY_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'history_search',
    description: 'Search earlier session material by fixed string. scope is limited to this approval\'s session chain: current, parent or root. Scans from the newest event towards older history and stops at the hit limit, the event cap, cancellation, the deadline or the start of history. Results are excerpts with seq/type/source. A truncated result carries nextBeforeSeq and the unchecked range; call again with the same query and scope plus beforeSeq = nextBeforeSeq to continue with older material without searching the covered events again. An empty result proves nothing.',
    descriptionZh: '按固定字符串搜索较早的会话材料。scope 限定在本次审批的会话链：current、parent 或 root。从最晚事件向更早扫描，到命中上限、事件上限、取消、总时限或历史起点为止。结果是带 seq／type／source 的摘录。结果被截断时带有 nextBeforeSeq 与未查范围；用相同的 query 与 scope 加上 beforeSeq = nextBeforeSeq 再次调用，以继续查更早的材料，不重复搜索已查过的事件。空结果不构成任何证明。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: HISTORY_QUERY_MAX_CHARS, description: 'Fixed string (not a regular expression); matched case-insensitively in message text and tool arguments/results.', descriptionZh: '固定字符串（不是正则表达式）；在消息文本与工具参数／结果中匹配，不区分大小写。' },
        scope: { type: 'string', enum: ['current', 'parent', 'root'], description: 'Which session of the approval chain to search.', descriptionZh: '在审批链的哪个会话中搜索。' },
        limit: { type: 'integer', minimum: 1, maximum: HISTORY_LIMIT_MAX, description: `Maximum hits (default ${HISTORY_LIMIT_DEFAULT}).`, descriptionZh: `最大命中数（默认 ${HISTORY_LIMIT_DEFAULT}）。` },
        beforeSeq: { type: 'integer', minimum: 0, description: 'Continue position from a truncated result (nextBeforeSeq): only events with seq lower than this value are searched. Omit to start at the newest event.', descriptionZh: '截断结果的续查位置（nextBeforeSeq）：只搜索 seq 小于该值的事件。省略则从最晚事件开始。' },
      },
      required: ['query', 'scope'],
      additionalProperties: false,
    },
  },
  {
    name: 'history_page',
    description: `Read a page of raw earlier events from one session of the approval chain (current, parent or root). Only pages towards older history; returns raw events with source categories, never derived summaries. To read one event's text by position instead of fetching the whole event, pass eventSeq (the seq shown in the material) with offset and maxChars: the call reads that event again from the session source — not from an earlier excerpt, page result or preview — and returns the segment, its total length, hasMore and nextOffset, so consecutive segments join without overlap or gaps. The default segment is ${HISTORY_TEXT_DEFAULT_CHARS} characters; the maximum is ${HISTORY_TEXT_MAX_CHARS}. In this mode beforeSeq and maxMessages do not apply.`,
    descriptionZh: `读取审批链中一个会话（current、parent 或 root）的一页较早原始事件。只能向更早的历史翻页；返回带来源类别的原始事件，从不返回派生摘要。要按位置读取单条事件正文而不整条取回时，传入材料中显示的事件序号 eventSeq 与 offset、maxChars：本调用重新从会话来源读取该事件（不依赖先前摘录、页结果或预览），返回该段正文、总长度、hasMore 与下一段起点 nextOffset，连续分段之间无重叠、无缺口。每段默认 ${HISTORY_TEXT_DEFAULT_CHARS} 个字符，最大 ${HISTORY_TEXT_MAX_CHARS} 个。此模式下 beforeSeq 与 maxMessages 不适用。`,
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['current', 'parent', 'root'], description: 'Which session of the approval chain to read.', descriptionZh: '在审批链的哪个会话中读取。' },
        beforeSeq: { type: 'integer', minimum: 0, description: 'Read events with seq lower than this value; omit to read the latest window at the approval cut.', descriptionZh: '读取 seq 小于该值的事件；省略则读取截至审批切点的最新窗口。' },
        maxMessages: { type: 'integer', minimum: 1, maximum: HISTORY_LIMIT_MAX, description: `Maximum message events per page (default ${HISTORY_LIMIT_DEFAULT}).`, descriptionZh: `每页最多返回的消息事件数（默认 ${HISTORY_LIMIT_DEFAULT}）。` },
        eventSeq: { type: 'integer', minimum: 0, description: 'Seq of one event shown in the material; switches to reading that single event\'s text. Ignored with beforeSeq/maxMessages.', descriptionZh: '材料中某条事件的序号；给出后改为读取该单条事件的正文，beforeSeq／maxMessages 不再适用。' },
        offset: { type: 'integer', minimum: 0, description: 'With eventSeq: first character of the event text to read (default 0). Use nextOffset from a truncated segment to continue.', descriptionZh: '与 eventSeq 同用：从该事件正文的第几个字符开始读（默认 0）。该段还有更多时，用返回的 nextOffset 续读。' },
        maxChars: { type: 'integer', minimum: 1, maximum: HISTORY_TEXT_MAX_CHARS, description: `With eventSeq: characters to read (default ${HISTORY_TEXT_DEFAULT_CHARS}, maximum ${HISTORY_TEXT_MAX_CHARS}).`, descriptionZh: `与 eventSeq 同用：读取的字符数（默认 ${HISTORY_TEXT_DEFAULT_CHARS}，最大 ${HISTORY_TEXT_MAX_CHARS}）。` },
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

/**
 * 单条事件自身的可读正文，用于按偏移分段：消息事件取内容文本，压缩摘要取摘要正文，
 * 工具调用取参数文本，其余取数据的 JSON。与 `searchableTextOf` 不同，这里不并入用于匹配的
 * 额外字段，偏移因此对应模型在该事件里实际能读到的正文。
 */
function readableTextOf(event) {
  const message = messageOf(event);
  if (message !== undefined) return textOf(message.content);
  const data = event?.data;
  if (event?.type === 'compaction/summary') return textOf(data?.summary);
  if (typeof data?.arguments === 'string') return data.arguments;
  if (typeof data?.content === 'string') return data.content;
  try {
    const text = JSON.stringify(data ?? null);
    return text === undefined ? '' : text;
  } catch {
    return '';
  }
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
  const state = { calls: 0, searches: 0, pages: 0, reads: 0, cancelled: 0, timeouts: 0, failures: 0 };
  /** 每个来源自己的接件上界（design §3.6）：祖先不能用当前会话序号，也不能读最新尾部。 */
  const cutSeqs = input.cutSeqs !== null && typeof input.cutSeqs === 'object' ? input.cutSeqs : undefined;
  const boundOf = (scope, sessionId) => {
    if (scope === 'current') return cutSeq;
    if (cutSeqs !== undefined) {
      const value = cutSeqs[sessionId];
      return Number.isFinite(value) ? value : -1;
    }
    return Number.POSITIVE_INFINITY;
  };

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
   * 取得某会话在 `upperSeq` 以内的事件。优先通过有界分页扫描（仅历史查询按需 O(n)），不触发全量观察；
   * `upperSeq` 是最晚可读的事件序号（当前会话为审批切点或其内的续查位置），`cursor` 是会话实际最新序号，
   * 供续查位置失效判定使用。`incomplete` 表示扫描没覆盖到该窗口起点，更早的材料未查。
   */
  const eventsOf = async (sessionId, upperSeq) => {
    if (typeof reader.scan === 'function') {
      const scanned = await reader.scan(sessionId, {
        afterSeq: -1,
        ...(upperSeq === undefined ? {} : { beforeSeq: upperSeq + 1 }),
        maxEvents: SCAN_MAX_EVENTS,
        maxPages: 512,
      });
      if (scanned.ok !== true) return { ok: false, error: scanned.error, incomplete: true };
      return {
        ok: true,
        events: scanned.events.filter((event) => upperSeq === undefined || event.seq <= upperSeq),
        cursor: scanned.cursor,
        latestSeq: scanned.cursor,
        incomplete: scanned.complete !== true,
      };
    }
    const observed = await reader.observe(sessionId);
    if (observed.ok !== true) return { ok: false, error: observed.error };
    const readable = upperSeq === undefined ? observed.cursor : Math.min(upperSeq, observed.cursor);
    return {
      ok: true,
      events: observed.events.filter((event) => event.seq <= readable),
      cursor: readable,
      latestSeq: observed.cursor,
      incomplete: false,
    };
  };

  /**
   * 未查范围：停在哪条事件，序号更小的材料就都还没查；来源窗口没覆盖到起点、又没有任何已查事件时，
   * 整个可读窗口都算未查。序号从 0 起，`upperSeq` 不是有限值时不给范围，不编造上界。
   */
  const unscannedOf = (oldestSeq, upperSeq) => {
    if (typeof oldestSeq === 'number') return oldestSeq > 0 ? [{ range: [0, oldestSeq - 1] }] : [];
    return Number.isFinite(upperSeq) ? [{ range: [0, upperSeq] }] : [];
  };

  /**
   * 搜索一次：从最晚事件向更早扫描，到界（命中上限、事件上限、取消、总时限）或扫到起点为止。
   * 未查完时交回未查范围与 `nextBeforeSeq`；真的扫到起点才明确 `truncated: false`。
   */
  async function search(args) {
    const query = typeof args.query === 'string' ? args.query : '';
    const scope = args.scope;
    const limit = clampInt(args.limit, HISTORY_LIMIT_DEFAULT, 1, HISTORY_LIMIT_MAX);
    if (query.trim().length === 0 || query.length > HISTORY_QUERY_MAX_CHARS) return { status: 'error', code: 'INVALID_QUERY', message: `query must be 1–${HISTORY_QUERY_MAX_CHARS} characters` };
    // 续查位置只能原样回填上次的 nextBeforeSeq；类型不对时不猜一个位置继续。
    let beforeSeq;
    if (args.beforeSeq !== undefined) {
      if (typeof args.beforeSeq !== 'number' || !Number.isInteger(args.beforeSeq) || args.beforeSeq < 0) {
        state.failures += 1;
        return { status: 'error', code: 'INVALID_BEFORE_SEQ', message: 'beforeSeq must be a non-negative integer copied from nextBeforeSeq' };
      }
      beforeSeq = args.beforeSeq;
    }
    const sessionId = scopeSessionId(scope);
    if (sessionId === undefined || sessionId === null) return { status: 'error', code: 'SCOPE_UNAVAILABLE', message: `scope "${String(scope)}" has no session in this approval chain` };
    const bound = boundOf(scope, sessionId);
    // 每个来源的接件上界已知：晚于上界的续查位置读不到，也不退回成从头搜索。
    if (beforeSeq !== undefined && Number.isFinite(bound) && beforeSeq > bound + 1) {
      state.failures += 1;
      return { status: 'error', code: 'BEYOND_CUT', scope, sessionId, beforeSeq, message: `beforeSeq must be within the approval cut (<= ${bound + 1})` };
    }
    state.searches += 1;
    const upperSeq = beforeSeq === undefined
      ? (Number.isFinite(bound) ? bound : undefined)
      : (Number.isFinite(bound) ? Math.min(bound, beforeSeq - 1) : beforeSeq - 1);
    const source = await eventsOf(sessionId, upperSeq);
    if (source.ok !== true) return { status: 'unavailable', scope, sessionId, reason: source.error?.message ?? 'observe-failed' };
    // 续查位置晚于来源当前最新事件说明那段材料已不在（压缩或替换），不能当成查完。
    if (beforeSeq !== undefined && Number.isFinite(source.latestSeq) && beforeSeq > source.latestSeq + 1) {
      state.failures += 1;
      return {
        status: 'error',
        code: 'CONTINUE_SEQ_LOST',
        scope,
        sessionId,
        beforeSeq,
        cursor: source.latestSeq,
        message: `beforeSeq is later than the latest readable event (<= ${source.latestSeq + 1}); that material is gone (history may have been compacted or replaced); run the search again without beforeSeq`,
        note: '续查位置失效不证明没有限制或撤销',
      };
    }
    const needle = query.toLowerCase();
    const events = source.events;
    const hits = [];
    let scanned = 0;
    let lastIndex;
    let stopReason;
    let truncatedBy = source.incomplete === true ? 'scan-incomplete' : undefined;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      lastIndex = index;
      scanned += 1;
      const info = classifyEvent(event);
      if (info.category !== 'skip') {
        const haystack = searchableTextOf(event);
        if (haystack.toLowerCase().includes(needle)) {
          hits.push({ seq: event.seq, type: event.type, category: info.category, source: info.sourceKind ?? 'unknown', excerpt: excerptOf(haystack, query) });
          if (hits.length >= limit) {
            truncatedBy = 'hit-limit';
            break;
          }
        }
      }
      if (scanned >= SCAN_MAX_EVENTS) {
        truncatedBy = 'event-limit';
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
    const oldestExamined = lastIndex === undefined ? undefined : events[lastIndex];
    // 只有来源窗口没覆盖到起点，或本次停在最早一条之前，才算还有更早的材料没查。
    const hasOlder = source.incomplete === true || (lastIndex !== undefined && lastIndex > 0);
    if (hasOlder && truncatedBy === undefined) truncatedBy = stopReason ?? 'scan-incomplete';
    if (!hasOlder) truncatedBy = undefined;
    const nextBeforeSeq = hasOlder && oldestExamined !== undefined ? oldestExamined.seq : undefined;
    const fields = {
      scope,
      sessionId,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      scanned,
      incomplete: source.incomplete === true,
      ...(Number.isFinite(source.cursor) ? { cutSeq: Number.isFinite(bound) ? Math.min(bound, source.cursor) : source.cursor } : {}),
      ...(oldestExamined === undefined ? {} : { seqRange: [oldestExamined.seq, events[events.length - 1].seq] }),
      truncated: hasOlder,
      hasMore: nextBeforeSeq !== undefined,
      ...(nextBeforeSeq === undefined ? {} : { nextBeforeSeq }),
      ...(hasOlder ? { truncatedBy, unscanned: unscannedOf(oldestExamined?.seq, upperSeq) } : {}),
    };
    if (stopReason === 'cancelled') {
      state.cancelled += 1;
      return { status: 'cancelled', ...fields, partialHits: hits };
    }
    if (stopReason === 'timeout') {
      state.timeouts += 1;
      return { status: 'timeout', ...fields, partialHits: hits };
    }
    if (hits.length === 0) return { status: 'empty', ...fields, note: '空结果不证明没有限制或撤销' };
    return { status: 'ok', ...fields, total: hits.length, hits };
  }

  /**
   * 按精确序号重新取一条来源事件：优先有界页（`beforeSeq = seq + 1`，页尾必含该事件），
   * 其次有界扫描，最后才用观察切片。前两条路径直接读源，不依赖先前返回的摘录或页结果。
   * @returns {Promise<{ok: true, event?: object} | {ok: false, cancelled?: true, error?: object}>}
   */
  async function eventAt(sessionId, seq) {
    if (typeof reader.window === 'function') {
      const result = await reader.window(sessionId, { cutSeq: seq, beforeSeq: seq + 1, maxMessages: 1, maxPages: 1 });
      if (result.ok === true) {
        const event = result.events.find((item) => item.seq === seq);
        if (event !== undefined) return { ok: true, event };
      } else if (aborted(signal)) {
        return { ok: false, cancelled: true };
      }
    }
    if (typeof reader.scan === 'function') {
      const scanned = await reader.scan(sessionId, { afterSeq: seq - 1, beforeSeq: seq + 1, maxEvents: 1, maxPages: 8 });
      if (scanned.ok === true) {
        const event = scanned.events.find((item) => item.seq === seq);
        if (event !== undefined) return { ok: true, event };
      } else if (aborted(signal)) {
        return { ok: false, cancelled: true };
      }
    }
    if (typeof reader.observe === 'function') {
      const observed = await reader.observe(sessionId);
      if (observed.ok === true) {
        const event = observed.events.find((item) => item.seq === seq);
        if (event !== undefined) return { ok: true, event };
      } else if (aborted(signal)) {
        return { ok: false, cancelled: true };
      }
    }
    return { ok: true, event: undefined };
  }

  /**
   * 按位置读取单条事件的正文：给定材料中显示的事件序号，重新从来源取该事件，按字符偏移与长度切片。
   * 返回该段正文、总长度、`hasMore` 与下一段起点 `nextOffset`；连续分段按 `nextOffset` 续读即可无缝拼回全文。
   * 不依赖先前摘录、页结果或材料预览：预览被截取或缓存被淘汰后，仍可按同一位置继续读取。
   */
  async function readEventText(args) {
    const scope = args.scope;
    const sessionId = scopeSessionId(scope);
    if (sessionId === undefined || sessionId === null) {
      state.failures += 1;
      return { status: 'error', code: 'SCOPE_UNAVAILABLE', message: `scope "${String(scope)}" has no session in this approval chain` };
    }
    const eventSeq = args.eventSeq;
    if (typeof eventSeq !== 'number' || !Number.isInteger(eventSeq) || eventSeq < 0) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_EVENT_SEQ', message: 'eventSeq must be a non-negative integer: the seq of one event shown in the material' };
    }
    const offset = args.offset === undefined ? 0 : args.offset;
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_TEXT_OFFSET', eventSeq, message: 'offset must be a non-negative integer' };
    }
    const maxChars = args.maxChars === undefined ? HISTORY_TEXT_DEFAULT_CHARS : args.maxChars;
    if (typeof maxChars !== 'number' || !Number.isInteger(maxChars) || maxChars < 1 || maxChars > HISTORY_TEXT_MAX_CHARS) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_MAX_CHARS', eventSeq, message: `maxChars must be an integer from 1 to ${HISTORY_TEXT_MAX_CHARS}` };
    }
    const stopBefore = stop();
    if (stopBefore !== undefined) {
      if (stopBefore === 'cancelled') state.cancelled += 1;
      else state.timeouts += 1;
      return { status: stopBefore, scope, sessionId, eventSeq, offset, maxChars };
    }
    const location = typeof reader.locate === 'function' ? await reader.locate(sessionId) : undefined;
    if (location !== undefined && location.ok !== true) return { status: 'unavailable', scope, sessionId, reason: location.error?.message ?? 'locate-failed' };
    const bound = boundOf(scope, sessionId);
    // 每个来源的接件上界固定：晚于上界的事件不读，也不退回到其他位置。
    if (Number.isFinite(bound) && eventSeq > bound) {
      state.failures += 1;
      return { status: 'error', code: 'BEYOND_CUT', scope, sessionId, eventSeq, message: `eventSeq must be within the approval cut (<= ${bound})` };
    }
    const latest = location !== undefined && location.ok === true
      ? (Number.isFinite(bound) ? Math.min(bound, location.cursor) : location.cursor)
      : undefined;
    if (latest !== undefined && Number.isFinite(latest) && eventSeq > latest) {
      state.failures += 1;
      return { status: 'error', code: 'EVENT_NOT_FOUND', scope, sessionId, eventSeq, cursor: latest, message: `eventSeq ${eventSeq} is later than the latest readable event (<= ${latest})` };
    }
    state.reads += 1;
    const fetched = await eventAt(sessionId, eventSeq);
    if (fetched.ok !== true) {
      if (fetched.cancelled === true) {
        state.cancelled += 1;
        return { status: 'cancelled', scope, sessionId, eventSeq, offset, maxChars };
      }
      return { status: 'unavailable', scope, sessionId, reason: fetched.error?.message ?? 'page-failed' };
    }
    if (fetched.event === undefined) {
      state.failures += 1;
      return {
        status: 'error',
        code: 'EVENT_NOT_FOUND',
        scope,
        sessionId,
        eventSeq,
        note: '该位置不可读不证明没有相关材料；请按材料中显示的事件序号重试或改查邻近位置',
        message: `no event with seq ${eventSeq} is readable in this scope; it may have been compacted or replaced`,
      };
    }
    const event = fetched.event;
    const info = classifyEvent(event);
    const body = readableTextOf(event);
    const total = body.length;
    if (total === 0 && offset !== 0) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_TEXT_OFFSET', scope, sessionId, eventSeq, offset, total, message: 'offset must be 0 because this event has no text body' };
    }
    if (total > 0 && offset >= total) {
      state.failures += 1;
      return { status: 'error', code: 'INVALID_TEXT_OFFSET', scope, sessionId, eventSeq, offset, total, message: `offset must be less than the event's total length ${total}` };
    }
    const text = body.slice(offset, offset + maxChars);
    const nextOffset = offset + text.length;
    const hasMore = nextOffset < total;
    const stopAfter = stop();
    if (stopAfter !== undefined) {
      if (stopAfter === 'cancelled') state.cancelled += 1;
      else state.timeouts += 1;
      return { status: stopAfter, scope, sessionId, eventSeq, offset, maxChars };
    }
    return {
      status: 'ok',
      scope,
      sessionId,
      eventSeq,
      type: event.type,
      category: info.category,
      source: info.sourceKind ?? 'unknown',
      offset,
      maxChars,
      chars: text.length,
      total,
      hasMore,
      truncated: hasMore,
      ...(hasMore ? { nextOffset } : {}),
      seqRange: [eventSeq, eventSeq],
      text,
    };
  }

  async function page(args) {
    // 给出单条事件序号时改为按位置分段读正文，不先取整页或整条事件。
    if (args.eventSeq !== undefined) return readEventText(args);

    const scope = args.scope;
    const maxMessages = clampInt(args.maxMessages, HISTORY_LIMIT_DEFAULT, 1, HISTORY_LIMIT_MAX);
    const sessionId = scopeSessionId(scope);
    if (sessionId === undefined || sessionId === null) return { status: 'error', code: 'SCOPE_UNAVAILABLE', message: `scope "${String(scope)}" has no session in this approval chain` };
    state.pages += 1;
    const location = typeof reader.locate === 'function' ? await reader.locate(sessionId) : undefined;
    if (location !== undefined && location.ok !== true) return { status: 'unavailable', scope, sessionId, reason: location.error?.message ?? 'locate-failed' };
    const bound = boundOf(scope, sessionId);
    const cut = Number.isFinite(bound)
      ? (location !== undefined && location.ok === true ? Math.min(bound, location.cursor) : bound)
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
    const source = await eventsOf(sessionId, Number.isFinite(bound) ? bound : undefined);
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
