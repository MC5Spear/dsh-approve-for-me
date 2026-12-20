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

import { messageOf, textOf } from './sources.js';

/** 账本默认上限：超过后从最早条目开始淘汰，避免无界增长。 */
export const INTAKE_MAX_ENTRIES = 1024;
/** 条目最长保留时间；宿主请求长时间未到达说明这条 asked 已不会被本插件消费。 */
export const INTAKE_TTL_MS = 10 * 60 * 1000;

function remember(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

/** 两个 header 是否指向同一会话实例：同一 id 重新创建会改 createdAt，不能据 id 当成原祖先。 */
function sameInstanceHeader(a, b) {
  if (!a || !b || a.id !== b.id) return false;
  if (Number.isFinite(a.createdAt) && Number.isFinite(b.createdAt) && a.createdAt !== b.createdAt) return false;
  for (const field of ['origin', 'parentSession', 'isSeeded', 'cwd']) {
    if ((a[field] ?? null) !== (b[field] ?? null)) return false;
  }
  return true;
}

/** 创建时间晚于子会话的实例不可能是该子会话的祖先。 */
function createdAfterChild(header, childHeader) {
  return Number.isFinite(header?.createdAt) && Number.isFinite(childHeader?.createdAt) && header.createdAt > childHeader.createdAt;
}

// 只沿委派创建关系采样。离线前缀不代表接件时的完整日志。
function sampleAncestors(session, sessionOf, knownLookup, closedLookup, rootId) {
  const ancestors = [];
  if (session.header?.origin !== 'subagent') return { ancestors };
  const seen = new Set([session.id]);
  const verifiedRootId = typeof rootId === 'string' && rootId !== session.id ? rootId : undefined;
  function sourceFor(id) {
    const liveCandidate = sessionOf(id);
    const live = liveCandidate?.id === id && liveCandidate.header?.id === id ? liveCandidate : undefined;
    const known = knownLookup?.get?.(id);
    const closed = closedLookup?.get?.(id);
    const usableKnown = known?.header?.id === id ? known : undefined;
    const usableClosed = closed?.header?.id === id ? closed : undefined;
    let offline;
    if (usableKnown && usableClosed) {
      if (sameInstanceHeader(usableKnown.header, usableClosed.header)) {
        const knownSeq = Number.isSafeInteger(usableKnown.seq) ? usableKnown.seq : -1;
        const closedSeq = Number.isSafeInteger(usableClosed.seq) ? usableClosed.seq : -1;
        // 同一实例在 prepare 之后关闭或追加事件，以更新的关闭位置为准。
        offline = closedSeq >= knownSeq ? usableClosed : usableKnown;
      } else {
        // prepare 核实过的实例优先；同一 id 的另一关闭实例不代表它。
        offline = usableKnown;
      }
    } else {
      offline = usableKnown ?? usableClosed;
    }
    if (offline && !usableKnown && createdAfterChild(offline.header, session.header)) offline = undefined;
    let source, isLive = false;
    if (live) {
      const reference = usableKnown ?? offline;
      if (!reference) {
        source = createdAfterChild(live.header, session.header) ? undefined : live;
        isLive = source === live;
      } else if (sameInstanceHeader(live.header, reference.header)) {
        // 同一实例取更新的位置：活会话通常最新，但其 seq 缺失或落后时仍采信已确认的离线位置。
        const liveSeq = Number.isSafeInteger(live.seq) ? live.seq : -1;
        const offlineSeq = Number.isSafeInteger(reference.seq) ? reference.seq : -1;
        if (offlineSeq > liveSeq) {
          source = reference;
        } else {
          source = live;
          isLive = true;
        }
      } else if (!usableKnown && offline) {
        // 没有 prepare 快照可核对时，晚于子会话创建的活实例不能当祖先；兼容的活实例优先于同 id 的另一关闭实例。
        source = createdAfterChild(live.header, session.header) ? offline : live;
        isLive = source === live;
      } else {
        // prepare 快照是本次申请已核实的身份；不把重新创建的活实例当成它。
        source = offline;
      }
    } else {
      source = offline;
    }
    return { source, live: isLive };
  }
  function sample(id, depth) {
    const { source, live } = sourceFor(id);
    const throughSeq = Number.isSafeInteger(source?.seq) ? source.seq - 1 : null;
    const node = { sessionId: id, depth, relation: depth === null ? 'root' : 'ancestor:' + depth,
      throughSeq, live, basis: throughSeq === null ? 'missing' : live ? 'intake' : 'known-prefix',
      inheritedEventCount: source?.inheritedEventCount, parentSession: source?.header?.parentSession,
      header: source?.header && Object.freeze({ id, origin: source.header.origin, parentSession: source.header.parentSession,
        createdAt: source.header.createdAt, isSeeded: source.header.isSeeded, cwd: source.header.cwd }) };
    return { node, header: source?.header };
  }
  let id = session.header.parentSession;
  let rootConflict;
  while (typeof id === 'string' && !seen.has(id)) {
    seen.add(id);
    const { node, header } = sample(id, ancestors.length + 1);
    if (header?.id === id && header.origin !== 'subagent') {
      if (verifiedRootId !== undefined && verifiedRootId !== id) {
        // 链上记录与已核实的根冲突：不把该会话当根，也不采信它的位置和正文；缺口另行记录。
        rootConflict = { sessionId: id, depth: ancestors.length + 1, verifiedRootId };
        break;
      }
      ancestors.push(node);
      return { ancestors, root: node };
    }
    ancestors.push(node);
    if (!header) break;
    id = header.parentSession;
  }
  if (verifiedRootId !== undefined) {
    const root = ancestors.find(item => item.sessionId === verifiedRootId) ?? sample(verifiedRootId, null).node;
    return { ancestors, root, ...(rootConflict === undefined ? {} : { rootConflict }) };
  }
  return { ancestors, ...(rootConflict === undefined ? {} : { rootConflict }) };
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
  const retired = new Map(), roots = new WeakMap(), calls = new Map(), positions = new Map(), qualifications = new Map();
  let order = 0, startupRoot, multipleRoots = false;
  const key = (id, callId) => JSON.stringify([id, callId]);
  function onSessionDisposed(session) {
    if (!session?.id) return;
    const { origin, parentSession, createdAt, isSeeded, cwd } = session.header ?? {};
    remember(retired, session.id, { header: { id: session.id, origin, parentSession, createdAt, isSeeded, cwd }, seq: session.seq, inheritedEventCount: session.inheritedEventCount }, maxEntries);
  }
  function onAgentCreated({ agent }) {
    const session = agent?.session;
    if (!session || session.header?.origin === 'subagent') return;
    const startup = deps.startup?.();
    if (!startup || (startup.sessionId && startup.sessionId !== session.id)) return;
    if (startupRoot && startupRoot.session !== session) multipleRoots = true;
    startupRoot ??= { session, from: session.seq };
  }
  function observePosition(session, event) {
    if (event.type === 'plugin:timeline/remove' && startupRoot?.session === session) startupRoot.seen = true;
    const message = messageOf(event);
    const control = event.type === 'plugin:timeline/import' ? event.data?.continuation?.id : undefined;
    if (control) remember(positions, key(session.id, control), { sessionId: session.id, seq: event.seq, control }, 8192);
    if (!['user/message', 'developer/message', 'tool/result', 'tool/ptc-dispatch'].includes(event.type)) return;
    if (event.type.startsWith('tool/') && !calls.get(key(session.id, message?.toolCallId ?? event.data?.subCallId))?.question) return;
    const mark = { sessionId: session.id, seq: event.seq, order: ++order, messageId: message?.id };
    if (message?.source?.kind === 'user' && !message.source.rpcId && startupRoot?.session === session && !multipleRoots && !startupRoot.seen && event.seq >= startupRoot.from && (event.surfaceOp === undefined || event.surfaceOp === 'append')) {
      startupRoot.seen = true;
      const startup = deps.startup?.();
      if (startup && (startup.task === undefined || startup.task === '-' || startup.task === textOf(message.content))) {
        mark.headless = true;
        startupRoot.taskPosition = mark;
        return;
      }
    }
    remember(positions, key(session.id, event.seq), mark, 8192);
  }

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

  // 活动后代持有自己的来源位置，不因其他任务的会话退出而丢失。这里只查元数据，
  // 不缓存正文；每笔 asked 仍同步读取在线会话的当前位置，并复制当时已确认的离线位置。
  const prepared = new WeakMap(), generations = new WeakMap();
  async function prepare(session, externalSignal) {
    if (session?.header?.origin !== 'subagent') return;
    const signal = AbortSignal.any([AbortSignal.timeout(1500), ...(externalSignal ? [externalSignal] : [])]);
    const sources = new Map();
    const generation = (generations.get(session) ?? 0) + 1;
    generations.set(session, generation);
    const walk = async () => {
      let id = session.header.parentSession;
      const seen = new Set([session.id]);
      while (!signal.aborted && typeof id === 'string' && !seen.has(id)) {
        seen.add(id);
        let source = sessionOf(id);
        if (!source) {
          let stat;
          try { stat = await deps.persistence?.()?.stat?.(id, { signal }); } catch { /* 再查冷观察。 */ }
          if (signal.aborted || (stat && stat.header?.id !== id)) break;
          if (Number.isSafeInteger(stat?.eventCount) && stat.eventCount >= 0) {
            source = { header: stat.header, seq: stat.eventCount };
          } else {
            let observation;
            try {
              observation = await deps.query?.()?.observeSession?.(id, { projectionMode: 'none', signal });
              if (signal.aborted || observation?.header?.id !== id) break;
              const stored = observation.persistedEventCount ?? observation.data?.persistedEventCount;
              const count = observation.source === 'live' ? observation.cursor + 1 : Math.min(observation.cursor + 1, stored);
              if (!Number.isSafeInteger(count) || count < 0) break;
              source = { header: observation.header, seq: count, inheritedEventCount: observation.data?.inheritedEventCount };
            } finally { observation?.[Symbol.dispose]?.(); }
          }
        }
        if (source.header?.id !== id) break;
        const { origin, parentSession, createdAt, isSeeded, cwd } = source.header;
        sources.set(id, { header: { id, origin, parentSession, createdAt, isSeeded, cwd }, seq: source.seq, inheritedEventCount: source.inheritedEventCount });
        if (origin !== 'subagent') return id;
        id = parentSession;
      }
    };
    const abort = Promise.withResolvers();
    const stop = () => abort.resolve();
    if (signal.aborted) return;
    signal.addEventListener('abort', stop, { once: true });
    try {
      const rootSessionId = await Promise.race([walk().catch(() => undefined), abort.promise]);
      if (signal.aborted) return;
      if (sources.size && generation > (prepared.get(session)?.generation ?? 0)) prepared.set(session, { generation, sources });
      return { rootSessionId, ancestors: sampleAncestors(session, sessionOf, sources, undefined, rootSessionId).ancestors };
    } finally { signal.removeEventListener('abort', stop); }
  }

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
      if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
        remember(calls, key(session.id, event.data?.callId ?? event.data?.subCallId), { seq: event.seq, question: event.data?.name === 'ask_user_question' }, 4096);
      }
      if (type !== 'approval/asked' && type !== 'approval/decided') observePosition(session, event);
      if (type === 'tool/result' || type === 'tool/ptc-dispatch') calls.delete(key(session.id, event.data?.message?.toolCallId ?? event.data?.subCallId));
      if (type === 'approval/asked') {
        const data = event.data ?? {};
        const id = typeof data.id === 'string' && data.id.length > 0 ? data.id : undefined;
        const sessionId = typeof session?.id === 'string' ? session.id : undefined;
        if (id === undefined || sessionId === undefined || entries.has(id)) return;
        // asked 事件提交时本次请求尚未进入应答链；此刻的 seq-1 是申请前的最后一个可提交事件。
        const askedSeq = typeof event.seq === 'number' && Number.isFinite(event.seq) ? Math.floor(event.seq) : Math.max(0, (session.seq ?? 1) - 1);
        let rootId = roots.get(session);
        if (!rootId && session.header?.origin === 'subagent') {
          try { rootId = deps.rootOf?.(session); } catch { /* 身份不可用时仍逐级采样。 */ }
        }
        const sampled = sampleAncestors(session, sessionOf, prepared.get(session)?.sources, retired, rootId);
        const ids = new Set([sessionId, sampled.root?.sessionId, ...sampled.ancestors.map(item => item.sessionId)]);
        // 各来源按自己的接件上界封存来源资格（design §3.2、§3.6）：asked 之后的资格记录与晚到消息
        // 不进入本次申请；前台/迟答的资格须在取得来源和最终事件时分别已登记。
        const sourceCut = (id) => {
          if (id === sessionId) return askedSeq - 1;
          const node = sampled.ancestors.find(item => item.sessionId === id)
            ?? (sampled.root?.sessionId === id ? sampled.root : undefined);
          return node?.throughSeq;
        };
        const questionQualifications = [];
        for (const record of qualifications.values()) {
          if (!ids.has(record.sessionId)) continue;
          const cut = sourceCut(record.sessionId);
          if (!Number.isSafeInteger(cut) || record.seq > cut) continue;
          questionQualifications.push(Object.freeze(record));
        }
        entries.set(id, {
          id,
          sessionId,
          askedSeq,
          toolName: typeof data.toolName === 'string' ? data.toolName : undefined,
          callId: typeof data.callId === 'string' && data.callId.length > 0 ? data.callId : undefined,
          reason: typeof data.reason === 'string' ? data.reason : undefined,
          at: now(),
          time: event.time, ...sampled, inheritedEventCount: session.inheritedEventCount, parentSession: session.header?.parentSession,
          positions: [...positions.values(), startupRoot?.taskPosition].filter(item => item && ids.has(item.sessionId) && (!multipleRoots || !item.headless)),
          questionQualifications,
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
        && entry.toolName === toolName
        && (callId === undefined ? entry.callId === undefined && entry.reason === req.reason : entry.callId === callId));
      if (candidates.length === 0) return undefined;
      candidates.sort((a, b) => a.askedSeq - b.askedSeq);
      const chosen = candidates[0];
      if (callId === undefined && [...entries.values()].some(item => item.sessionId === sessionId && item.askedSeq < chosen.askedSeq)) return undefined;
      if (candidates.length === 1) entries.delete(chosen.id);
      return Object.freeze({
        ...chosen, approvalId: chosen.id, basis: 'intake',
        ancestors: Object.freeze(chosen.ancestors.map(item => Object.freeze(item))),
        root: Object.freeze(chosen.root), positions: Object.freeze(chosen.positions.map(item => Object.freeze(item))),
        questionQualifications: Object.freeze((chosen.questionQualifications ?? []).map(item => Object.freeze(item))),
        ...(chosen.rootConflict === undefined ? {} : { rootConflict: Object.freeze(chosen.rootConflict) }),
        throughSeq: Math.max(-1, chosen.askedSeq - 1),
        ambiguous: candidates.length > 1,
        ...(candidates.length > 1 ? { candidateCount: candidates.length } : {}),
      });
    } catch {
      return undefined;
    }
  }

  /**
   * 登记一次已由插件实时观察到的来源资格（design §3.2、§3.6）。只在 asked 之后才登记的记录不会进入
   * 已封存的申请快照；本账本不保存题答正文，只保存调用标识、事件序号与校验值。
   * @param {string} sessionId
   * @param {object} record - `{callId, kind, seq, verified, gap?, channel?, channelVerified?, principal?, principalVerified?,
   *   sessionAuthority?, consumedTurn?, questionSeq?, questionDigest?, answerSeq?, messageId?, answerDigest?}`
   * @returns {boolean}
   */
  function recordQualification(sessionId, record) {
    try {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
      if (record === null || typeof record !== 'object' || Array.isArray(record)) return false;
      if (typeof record.callId !== 'string' || record.callId.length === 0) return false;
      if (!['foreground', 'ptc-dispatch', 'late-reply', 'settled'].includes(record.kind)) return false;
      if (!Number.isSafeInteger(record.seq) || record.seq < 0) return false;
      const stored = Object.freeze({ ...record, sessionId });
      remember(qualifications, key(sessionId, `${record.kind}:${record.callId}`), stored, 4096);
      return true;
    } catch {
      return false;
    }
  }

  return {
    prepare, onSessionEvent, onAgentCreated, onSessionDisposed,
    recordRoot(session, id) { if (session && id && id !== session.id) roots.set(session, id); },
    callSeq: (id, callId) => calls.get(key(id, callId))?.seq,
    recordQualification,
    qualificationOf(sessionId, kind, callId) {
      try {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
        if (!['foreground', 'ptc-dispatch', 'late-reply', 'settled'].includes(kind)) return undefined;
        if (typeof callId !== 'string' || callId.length === 0) return undefined;
        return qualifications.get(key(sessionId, `${kind}:${callId}`));
      } catch {
        return undefined;
      }
    },
    hasQualification(sessionId, kind, callId) {
      return this.qualificationOf(sessionId, kind, callId) !== undefined;
    },
    revokeQualification(sessionId, kind, callId) {
      try {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
        if (!['foreground', 'ptc-dispatch', 'late-reply', 'settled'].includes(kind)) return false;
        if (typeof callId !== 'string' || callId.length === 0) return false;
        return qualifications.delete(key(sessionId, `${kind}:${callId}`));
      } catch {
        return false;
      }
    },
    /** 会话销毁或来源范围关闭时撤销该会话的全部资格记录；返回撤销条数。 */
    revokeSessionQualifications(sessionId) {
      try {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return 0;
        let removed = 0;
        for (const [mapKey, record] of qualifications) {
          if (record?.sessionId !== sessionId) continue;
          qualifications.delete(mapKey);
          removed += 1;
        }
        return removed;
      } catch {
        return 0;
      }
    },
    resolve,
    /** 测试与状态核对用：当前账本条目数，不暴露正文。 */
    size: () => entries.size,
    dispose() {
      entries.clear(); retired.clear(); calls.clear(); positions.clear(); qualifications.clear();
      startupRoot = undefined;
    },
  };
}

export default createIntakeLedger;
