/**
 * 动作绑定缓存（design §2.4）：`tools/pre-execute` 最外层旁路保存的完整已解析参数。
 *
 * 键是 `sessionId + callId`。值是本次调用的完整标识：工具名、已解析参数、schema、rootCallId、
 * 父执行令牌、会话头（身份）与当时的工作目录提示，以及写入序号。`approval/request` 到达时按
 * 同一键取回，避免从会话日志回读。
 *
 * 约束（design §2.4）：同一键最多保留两条记录并以写入序号区分；容量有界、按保留时限过期；
 * 热重载后为空（每次 `apply` 新建实例）；清理只影响能否走缓存，不构成审批超时或拒绝。
 * 本模块不接触宿主对象，`exec` 的字段由调用方摘取后传入。
 * @module dsh-approve-for-me/core/action-cache
 */
import { ACTION_CACHE } from './constants.js';

/**
 * 建立缓存。
 * @param {object} [options]
 * @param {number} [options.maxEntries] - 条目上限（键数）。
 * @param {number} [options.ttlMs] - 保留时限毫秒。
 * @param {() => number} [options.now] - 时钟注入。
 * @returns {object} 缓存句柄。
 */
export function createActionCache({ maxEntries = ACTION_CACHE.maxEntries, ttlMs = ACTION_CACHE.ttlMs, now = Date.now } = {}) {
  /** @type {Map<string, {records: Array<{order: number, at: number, value: object}>, session: string}>} */
  const entries = new Map();
  /** 会话 → 键集合：会话结束时一次清掉该会话的全部条目。 */
  const bySession = new Map();
  let order = 0;

  const keyOf = (sessionId, callId) => JSON.stringify([sessionId, callId]);

  const isFresh = (record) => now() - record.at < ttlMs;

  /** 惰性过期：只在写入时做，不起定时器；容量淘汰在写入后进行。 */
  const sweep = () => {
    for (const [key, entry] of entries) {
      entry.records = entry.records.filter(isFresh);
      if (entry.records.length === 0) {
        entries.delete(key);
        bySession.get(entry.session)?.delete(key);
      }
    }
  };

  const evict = () => {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      const entry = entries.get(oldest);
      entries.delete(oldest);
      bySession.get(entry.session)?.delete(oldest);
    }
  };

  return {
    get size() {
      return entries.size;
    },

    /**
     * 写入一次调用的完整标识。同键保留最近两条；不抛错。
     * @param {string} sessionId - 会话 id（取不到时调用方传 `undefined` 并自行放弃缓存）。
     * @param {string} callId - 调用 id。
     * @param {object} value - 调用标识（名称、参数、schema、rootCallId、parentToken、header）。
     * @returns {number | undefined} 写入序号；键不完整时返回 `undefined`。
     */
    put(sessionId, callId, value) {
      if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof callId !== 'string' || callId.length === 0 || value === null || typeof value !== 'object') return undefined;
      sweep();
      const key = keyOf(sessionId, callId);
      let entry = entries.get(key);
      if (entry === undefined) {
        entry = { records: [], session: sessionId };
        entries.set(key, entry);
        if (!bySession.has(sessionId)) bySession.set(sessionId, new Set());
        bySession.get(sessionId).add(key);
      } else {
        // 重新写入视为最近使用：移到 Map 尾部，使容量淘汰按最久未写入。
        entries.delete(key);
        entries.set(key, entry);
      }
      order += 1;
      const record = { order, at: now(), value };
      entry.records.push(record);
      if (entry.records.length > ACTION_CACHE.perKey) entry.records.splice(0, entry.records.length - ACTION_CACHE.perKey);
      evict();
      return order;
    },

    /**
     * 只读查看当前命中记录（不淘汰、不清理、不改变任何状态）：供执行主机判定（design §2.2 第 3 行）
     * 在动作绑定之前读取缓存里的 `host`/`parentHost`，随后 `take` 仍返回同一记录。
     * 判定口径与 {@link take} 的命中相同：同键多条记录名称、rootCallId 与父执行令牌都一致才算命中。
     * @param {string} sessionId
     * @param {string} callId
     * @param {string} toolName - 请求报告的工具名。
     * @returns {{status: 'hit', record: object} | {status: 'miss'} | {status: 'mismatch'}}
     */
    peek(sessionId, callId, toolName) {
      if (typeof sessionId !== 'string' || typeof callId !== 'string') return { status: 'miss' };
      const entry = entries.get(keyOf(sessionId, callId));
      if (entry === undefined) return { status: 'miss' };
      const fresh = entry.records.filter(isFresh);
      if (fresh.length === 0) return { status: 'miss' };
      const latest = fresh.at(-1);
      if (latest.value.name !== toolName) return { status: 'mismatch' };
      if (fresh.length > 1) {
        const sameExecution = fresh.every((record) => record.value.name === latest.value.name && record.value.rootCallId === latest.value.rootCallId && record.value.parentToken === latest.value.parentToken);
        if (!sameExecution) return { status: 'miss' };
      }
      return { status: 'hit', record: latest.value };
    },

    /**
     * 取回与请求匹配的记录。
     * 只有一条记录时直接使用；同键两条记录只有 `name` 相同且 `rootCallId`/父执行令牌一致才取最新一条，
     * 否则按缓存未命中处理（调用方按 §2.5 回退读取），不靠「最新一条」猜。
     * @param {string} sessionId
     * @param {string} callId
     * @param {string} toolName - 请求报告的工具名。
     * @returns {{status: 'hit', record: object, candidates: number} | {status: 'mismatch', candidates: number, names: string[]} | {status: 'miss', reason?: string}}
     */
    take(sessionId, callId, toolName) {
      if (typeof sessionId !== 'string' || typeof callId !== 'string') return { status: 'miss' };
      const key = keyOf(sessionId, callId);
      const entry = entries.get(key);
      if (entry === undefined) return { status: 'miss' };
      const fresh = entry.records.filter(isFresh);
      if (fresh.length === 0) {
        entries.delete(key);
        bySession.get(sessionId)?.delete(key);
        return { status: 'miss' };
      }
      const latest = fresh.at(-1);
      if (latest.value.name !== toolName) return { status: 'mismatch', candidates: fresh.length, names: fresh.map((record) => record.value.name) };
      if (fresh.length > 1) {
        const sameExecution = fresh.every((record) => record.value.name === latest.value.name && record.value.rootCallId === latest.value.rootCallId && record.value.parentToken === latest.value.parentToken);
        if (!sameExecution) return { status: 'miss', reason: 'ambiguous-records' };
      }
      return { status: 'hit', record: latest.value, candidates: fresh.length };
    },

    /**
     * 删除一个键（`tools/result` 清理）。
     * @param {string} sessionId
     * @param {string} callId
     * @returns {boolean} 是否删除了存在的条目。
     */
    delete(sessionId, callId) {
      if (typeof sessionId !== 'string' || typeof callId !== 'string') return false;
      const key = keyOf(sessionId, callId);
      const existed = entries.delete(key);
      bySession.get(sessionId)?.delete(key);
      return existed;
    },

    /**
     * 清空一个会话的全部条目（`agent/disposed`）。
     * @param {string} sessionId
     * @returns {number} 删除的条目数。
     */
    clearSession(sessionId) {
      if (typeof sessionId !== 'string') return 0;
      const keys = bySession.get(sessionId);
      if (keys === undefined) return 0;
      let removed = 0;
      for (const key of keys) {
        if (entries.delete(key)) removed += 1;
      }
      bySession.delete(sessionId);
      return removed;
    },

    /** 全部清空。 */
    clear() {
      entries.clear();
      bySession.clear();
    },
  };
}
