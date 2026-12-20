/**
 * 动作绑定缓存（design §2.4）：`tools/pre-execute` 最外层旁路保存的完整已解析参数。
 *
 * 键是 `sessionId + callId`。值是本次调用的完整标识：工具名、已解析参数、schema、rootCallId、
 * 父执行令牌与父执行存在标记、执行令牌、工具定义证据（`hostCaptured`/`definitionName`/`definitionHost`）、
 * 本次与外层宿主目标（`host`/`parentHost`）、会话头（身份）与当时的工作目录提示，以及写入序号。
 * `approval/request` 到达时按同一键取回，避免从会话日志回读。
 *
 * 约束（design §2.2 第 1–2 条、§2.3）：同一键最多保留两条记录；只有两条记录属于同一次执行（上述标识、
 * 位置证据、主机目标和参数都一致）时才按写入序号取最新，否则按未命中处理，不能把另一笔动作混给本次审批。
 * 容量有界、按保留时限过期；热重载后为空（每次 `apply` 新建实例）；清理只影响能否走缓存，不构成审批超时或拒绝。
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

  /** 同一 JSON 值（参数与主机目标都是可 JSON 序列化的值）；无法序列化时只按引用相等。 */
  const sameValue = (a, b) => {
    if (a === b) return true;
    if (a === null || a === undefined || b === null || b === undefined) return false;
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  };

  /**
   * 同键多条记录是否属于同一次执行：除名称、根调用和父执行令牌外，还要执行令牌、执行位置证据、主机目标与参数
   * 都一致。调用号复用或同名动作产生不同记录时不能取「最新一条」，否则会把另一笔动作的参数/位置混给本次审批。
   */
  const sameExecution = (a, b) => a.name === b.name
    && a.executionToken === b.executionToken
    && a.rootCallId === b.rootCallId
    && a.parentToken === b.parentToken
    && a.definitionName === b.definitionName
    && a.definitionHost === b.definitionHost
    && a.hostCaptured === b.hostCaptured
    && a.parentPresent === b.parentPresent
    && sameValue(a.host, b.host)
    && sameValue(a.parentHost, b.parentHost)
    && sameValue(a.arguments, b.arguments);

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
     * 判定口径与 {@link take} 的命中相同：同键多条记录须为同一次执行（含执行令牌、位置证据与参数）才算命中。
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
      if (fresh.length > 1 && !fresh.every((record) => sameExecution(record.value, latest.value))) return { status: 'miss' };
      return { status: 'hit', record: latest.value };
    },

    /**
     * 取回与请求匹配的记录。
     * 只有一条记录时直接使用；同键多条记录须为同一次执行（名称、执行令牌、根调用、父执行令牌、位置证据、
     * 主机目标与参数都一致）才取最新一条，否则按缓存未命中处理（调用方按 §2.3 回退或交回），不靠「最新一条」猜。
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
        const identical = fresh.every((record) => sameExecution(record.value, latest.value));
        if (!identical) return { status: 'miss', reason: 'ambiguous-records' };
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
