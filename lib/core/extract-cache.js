// lib/core/extract-cache.js — 增量提取缓存（design §3.4）。
// 每个活跃会话一条：只保存锚点、来源索引、最近摘要、最近组装的 seq 与 header 身份，不保存完整事件、模型对话或工具结果全文。
// 按最近使用有界淘汰（默认 16 个会话、总驻留 4 MiB）；淘汰只增加后续读取成本，不构成拒绝或数据失效。

/** 默认容量。 */
export const EXTRACT_CACHE_DEFAULTS = Object.freeze({ maxSessions: 16, maxBytes: 4 * 1024 * 1024 });
/** 单条锚点文本的保留上限（字符）；超出只保留首部并标记截断。 */
export const ANCHOR_TEXT_MAX_CHARS = 4000;
/** 单会话来源索引保留的事件数上限。 */
export const SOURCE_INDEX_MAX = 2048;

/** 估算一个 JS 值的驻留字节（保守：字符串按 UTF-16 2 字节/字符）。 */
export function residentBytesOf(value) {
  if (typeof value === 'string') return value.length * 2 + 24;
  if (Array.isArray(value)) return 24 + value.reduce((sum, item) => sum + residentBytesOf(item), 0);
  if (value !== null && typeof value === 'object') {
    return 24 + Object.entries(value).reduce((sum, [key, item]) => sum + key.length * 2 + residentBytesOf(item), 0);
  }
  return 8;
}

/** header 身份：只取会影响材料解释的字段。 */
export function identityOfHeader(header) {
  return {
    id: header?.id,
    parentSession: header?.parentSession ?? null,
    cwd: header?.cwd ?? null,
    isSeeded: header?.isSeeded === true,
    origin: header?.origin ?? null,
    delegationDepth: header?.delegationDepth ?? null,
  };
}

export function sameIdentity(a, b) {
  return a !== undefined && b !== undefined && a.id === b.id && a.parentSession === b.parentSession && a.cwd === b.cwd && a.isSeeded === b.isSeeded && a.origin === b.origin && a.delegationDepth === b.delegationDepth;
}

/**
 * 建立提取缓存。
 * @param {{maxSessions?: number, maxBytes?: number}} [limits]
 */
export function createExtractCache(limits = {}) {
  const maxSessions = limits.maxSessions ?? EXTRACT_CACHE_DEFAULTS.maxSessions;
  const maxBytes = limits.maxBytes ?? EXTRACT_CACHE_DEFAULTS.maxBytes;
  const entries = new Map();
  let bytes = 0;

  const evict = () => {
    while (entries.size > 0 && (entries.size > maxSessions || bytes > maxBytes)) {
      const oldest = entries.keys().next().value;
      bytes -= entries.get(oldest)?.bytes ?? 0;
      entries.delete(oldest);
    }
  };

  return {
    /** 读取并标记为最近使用。 */
    get(sessionId) {
      const entry = entries.get(sessionId);
      if (entry === undefined) return undefined;
      entries.delete(sessionId);
      entries.set(sessionId, entry);
      return entry;
    },
    /** 写入或替换一条；`bytes` 由条目自带。 */
    set(sessionId, entry) {
      const previous = entries.get(sessionId);
      if (previous !== undefined) bytes -= previous.bytes ?? 0;
      const sized = { ...entry, bytes: residentBytesOf(entry) };
      bytes += sized.bytes;
      entries.set(sessionId, sized);
      evict();
      return sized;
    },
    delete(sessionId) {
      const previous = entries.get(sessionId);
      if (previous !== undefined) {
        bytes -= previous.bytes ?? 0;
        entries.delete(sessionId);
      }
    },
    clear() {
      entries.clear();
      bytes = 0;
    },
    get size() {
      return entries.size;
    },
    get bytes() {
      return bytes;
    },
  };
}

/**
 * 用本次观察到的 header 与事件决定复用、增量还是重建（design §3.4）。
 * - header 身份变化 → 丢弃并重建；
 * - 观察到的事件序列内部不连续（seq 有缺口）或新事件与上次组装的 seq 不相接 → 丢弃并重建；
 * - 否则只处理 `seq > lastAssembledSeq` 的新事件。
 * @param {object | undefined} entry - 缓存条目。
 * @param {{header: object, events: object[], cursor: number}} observed
 * @returns {{action: 'reuse' | 'incremental' | 'rebuild', newEvents: object[], reason?: string}}
 */
export function planUpdate(entry, observed) {
  const identity = identityOfHeader(observed.header);
  if (entry === undefined) return { action: 'rebuild', newEvents: observed.events, reason: 'cache-miss' };
  if (!sameIdentity(entry.identity, identity)) return { action: 'rebuild', newEvents: observed.events, reason: 'header-identity-changed' };
  const last = entry.lastAssembledSeq;
  if (typeof last !== 'number' || last < 0) return { action: 'rebuild', newEvents: observed.events, reason: 'no-last-seq' };
  for (let index = 1; index < observed.events.length; index += 1) {
    if (observed.events[index].seq !== observed.events[index - 1].seq + 1) return { action: 'rebuild', newEvents: observed.events, reason: 'seq-gap' };
  }
  const newer = observed.events.filter((event) => event.seq > last);
  if (newer.length === 0) return { action: 'reuse', newEvents: [] };
  // 新事件必须紧接上次组装的 seq（或观察覆盖了上次组装点之前的全部事件），否则中间有未见缺口。
  const coversLast = observed.events.some((event) => event.seq === last);
  if (!coversLast && newer[0].seq > last + 1) return { action: 'rebuild', newEvents: observed.events, reason: 'seq-gap' };
  return { action: 'incremental', newEvents: newer };
}

/** 把锚点文本裁到保留上限并标记。 */
export function clipAnchorText(text, max = ANCHOR_TEXT_MAX_CHARS) {
  if (typeof text !== 'string' || text.length <= max) return { text: text ?? '', clipped: false };
  return { text: text.slice(0, max), clipped: true };
}
