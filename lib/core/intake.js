/**
 * 接件账本（design §2.1、INV-6）：在 DSH 收到升权申请时固定本次审查可用的会话资料上界。
 *
 * rc.5 的 `ApprovalService.request` 先同步提交 `approval/asked`，再在一个微任务后派发应答链；
 * 应答者收到的请求对象不含宿主审批 id。因此插件在根上下文监听 `session/event`，在 asked 提交的
 * 同一调用栈里记账，并用当时的 `Session.seq` 采样当前会话及存活祖先的已提交位置。账本只保留
 * 定位所需的标识与序号，不复制事件正文，不持久化；`approval/decided`、请求被消费或超过 TTL 时删除。
 *
 * 账本缺失（热重载漏见、第三方先认领）时由调用方按动作绑定的 `tool/call` 位置降级；这里不返回
 * 最新尾部，避免把申请之后的聊天算进材料。
 *
 * @module dsh-approve-for-me/core/intake
 */

import { classifySession } from './session-kind.js';

/** 账本默认上限：超过后从最早条目开始淘汰，避免无界增长。 */
export const INTAKE_MAX_ENTRIES = 1024;
/** 条目最长保留时间；宿主请求长时间未到达说明这条 asked 已不会被本插件消费。 */
export const INTAKE_TTL_MS = 10 * 60 * 1000;

/**
 * 采样存活祖先的位置。只记录宿主能确认的、在 asked 提交时已存在的会话；普通分叉在分叉处截止，
 * 不把被分叉会话的后续内容当作来源。会话不存活时该级仍记入列表并标 `throughSeq: null`：取不到它的
 * header 就无法确认更上一级，其上各级此时不采样，由装配侧按缺项处理。
 * @param {object} session - 当前会话。
 * @param {(id: string) => object | undefined} sessionOf - 同步会话查找。
 * @returns {{sessionId: string, throughSeq?: number | null, live: boolean}[]}
 */
function sampleAncestors(session, sessionOf) {
  const ancestors = [];
  const header = session?.header;
  const info = classifySession(header);
  if (info.kind === 'fork' || info.parentSession === undefined) return ancestors;
  let parentId = info.parentSession;
  const seen = new Set([session?.id]);
  for (let depth = 0; depth < 16 && typeof parentId === 'string'; depth += 1) {
    if (seen.has(parentId)) break;
    seen.add(parentId);
    let parent;
    try {
      parent = typeof sessionOf === 'function' ? sessionOf(parentId) : undefined;
    } catch {
      parent = undefined;
    }
    if (parent === undefined || parent === null) {
      ancestors.push({ sessionId: parentId, live: false, throughSeq: null });
      break;
    }
    const throughSeq = typeof parent.seq === 'number' && Number.isFinite(parent.seq) && parent.seq > 0
      ? Math.floor(parent.seq) - 1
      : undefined;
    ancestors.push({ sessionId: parentId, live: true, ...(throughSeq === undefined ? {} : { throughSeq }) });
    const parentInfo = classifySession(parent.header);
    if (parentInfo.kind === 'fork' || parentInfo.parentSession === undefined) break;
    parentId = parentInfo.parentSession;
  }
  return ancestors;
}

/**
 * 建立接件账本。
 * @param {object} [deps]
 * @param {() => object | undefined} [deps.sessions] - `ctx.sessions` 读取器；只在 asked 回调内同步调用。
 * @param {() => number} [deps.now]
 * @param {number} [deps.maxEntries]
 * @param {number} [deps.ttlMs]
 */
export function createIntakeLedger(deps = {}) {
  const now = deps.now ?? Date.now;
  const maxEntries = Number.isSafeInteger(deps.maxEntries) && deps.maxEntries > 0 ? deps.maxEntries : INTAKE_MAX_ENTRIES;
  const ttlMs = Number.isFinite(deps.ttlMs) && deps.ttlMs > 0 ? deps.ttlMs : INTAKE_TTL_MS;
  /** @type {Map<string, object>} 宿主审批 id → 条目 */
  const entries = new Map();

  const sessionOf = (id) => {
    try {
      const service = deps.sessions?.();
      if (service === null || service === undefined || typeof service.get !== 'function') return undefined;
      const session = service.get(id);
      return session === null || session === undefined ? undefined : session;
    } catch {
      return undefined;
    }
  };

  /** 删除过期条目；按插入顺序淘汰最早条目，账本不随会话历史增长。 */
  const prune = () => {
    const cutoff = now() - ttlMs;
    for (const [id, entry] of entries) {
      if (entry.at < cutoff) entries.delete(id);
    }
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  /**
   * `session/event` 监听：只处理 asked/decided，不抛错、不等待、不追加事件。
   * @param {object} session
   * @param {object} event
   */
  function onSessionEvent(session, event) {
    try {
      const type = event?.type;
      if (type === 'approval/asked') {
        const data = event.data ?? {};
        const id = typeof data.id === 'string' && data.id.length > 0 ? data.id : undefined;
        const sessionId = typeof session?.id === 'string' ? session.id : undefined;
        if (id === undefined || sessionId === undefined || entries.has(id)) return;
        // asked 事件提交时本次请求尚未进入应答链；此刻的 seq-1 是申请前的最后一个可提交事件。
        const askedSeq = typeof event.seq === 'number' && Number.isFinite(event.seq) ? Math.floor(event.seq) : Math.max(0, (session.seq ?? 1) - 1);
        entries.set(id, {
          id,
          sessionId,
          askedSeq,
          toolName: typeof data.toolName === 'string' ? data.toolName : undefined,
          callId: typeof data.callId === 'string' && data.callId.length > 0 ? data.callId : undefined,
          reason: typeof data.reason === 'string' ? data.reason : undefined,
          at: now(),
          ancestors: sampleAncestors(session, sessionOf),
        });
        prune();
        return;
      }
      if (type === 'approval/decided') {
        const id = typeof event?.data?.id === 'string' ? event.data.id : undefined;
        if (id !== undefined) entries.delete(id);
      }
    } catch {
      // 记账失败只影响该请求能否使用精确上界；调用方按动作位置降级，不影响审批本身。
    }
  }

  /**
   * 为一条 `approval/request` 认领接件依据。优先按 callId 唯一匹配；没有 callId 时按
   * 工具名与理由匹配，多个候选只取最早一条并标 `ambiguous`，不按 FIFO 猜另一笔。
   * @param {object} req
   * @returns {object | undefined}
   */
  function resolve(req) {
    try {
      prune();
      const sessionId = typeof req?.agent?.session?.id === 'string' ? req.agent.session.id : undefined;
      if (sessionId === undefined) return undefined;
      const toolName = typeof req?.toolName === 'string' ? req.toolName : undefined;
      const callId = typeof req?.callId === 'string' && req.callId.length > 0 ? req.callId : undefined;
      const candidates = [...entries.values()].filter((entry) => entry.sessionId === sessionId
        && (toolName === undefined || entry.toolName === undefined || entry.toolName === toolName)
        && (callId === undefined || entry.callId === callId));
      if (candidates.length === 0) return undefined;
      candidates.sort((a, b) => a.askedSeq - b.askedSeq);
      const chosen = candidates[0];
      entries.delete(chosen.id);
      return {
        ...chosen,
        throughSeq: Math.max(-1, chosen.askedSeq - 1),
        ambiguous: candidates.length > 1,
        ...(candidates.length > 1 ? { candidateCount: candidates.length } : {}),
      };
    } catch {
      return undefined;
    }
  }

  return {
    onSessionEvent,
    resolve,
    /** 测试与状态核对用：当前账本条目数，不暴露正文。 */
    size: () => entries.size,
    dispose: () => entries.clear(),
  };
}

export default createIntakeLedger;
