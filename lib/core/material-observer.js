/**
 * 材料来源的真实观察器（design §3.5、§3.6）。
 *
 * 会话事件只保存渲染后的文本；单凭一条像提示的文字不能认领另存正文、命令输出或后台作业。
 * 本模块只在真实工具执行链上记录宿主给出的结构化结果与展示结果的差异，并把它们和最终入账的
 * `tool/result`、`tool/ptc-dispatch` 事件按调用标识、轮步、内容与版本核对后封存。核对不通过时
 * 不产生可读材料入口，由材料目录按预览与缺项呈现。
 *
 * 内存中只保留完成关联所需的最小事实（流副本位置、截短标记、作业标识与登记/结算事件），
 * 不保存工具正文，也不改变任何工具结果、展示内容或审批判断。
 */
import { createHash } from 'node:crypto';
import { parseSpillNotice, contentTextOf, contentSignatureOf } from './material-sources.js';

/** 事件版本摘要：与历史工具、材料目录使用同一口径。 */
function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** 事件版本摘要。 */
function eventVersionOf(event) {
  return event?.version === undefined ? sha256Hex(JSON.stringify(event)) : String(event.version);
}

/** 取执行所属会话标识。 */
function sessionIdOfExec(exec) {
  const agent = exec?.agent;
  return agent?.session?.id ?? agent?.session?.header?.id ?? agent?.id;
}

/** 绝对路径或空。 */
function absolutePath(value) {
  return typeof value === 'string' && value.length > 0 && (value.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(value)) ? value : undefined;
}

/** 流位置所在目录；只用于把观察到的命令副本目录登记为受限制来源。 */
function dirOf(path) {
  const value = absolutePath(path);
  if (value === undefined) return undefined;
  const trimmed = value.replace(/[\\/]+[^\\/]*$/u, '');
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 从结构化命令结果提取可用于核对的输出形状；其它工具返回 undefined。 */
function commandSummaryOf(value) {
  if (value === null || typeof value !== 'object') return undefined;
  const kind = value.kind;
  const stream = (item) => {
    if (item === null || typeof item !== 'object') return undefined;
    const truncated = item.truncated;
    if (typeof truncated !== 'boolean') return undefined;
    return { truncated, spillPath: absolutePath(item.spillPath) };
  };
  if (kind === 'foreground') {
    const stdout = stream(value.stdout);
    const stderr = stream(value.stderr);
    if (stdout === undefined || stderr === undefined) return undefined;
    return { kind, exitCode: typeof value.exitCode === 'number' ? value.exitCode : null, stdout, stderr };
  }
  if (kind === 'background' || kind === 'promoted') {
    const jobId = typeof value.jobId === 'string' && value.jobId.length > 0 ? value.jobId : undefined;
    if (jobId === undefined) return undefined;
    return { kind, jobId };
  }
  return undefined;
}

/** 执行中可能出现的作业标识：结构化值的 jobId，或结果文本中可见的起止标记。 */
function jobIdFromText(kind, text) {
  if (typeof text !== 'string') return undefined;
  if (kind === 'background') {
    const matches = [...text.matchAll(/started background job (\S+)/gu)];
    return matches.length === 1 ? matches[0][1] : undefined;
  }
  if (kind === 'promoted') {
    const matches = [...text.matchAll(/moved to background job (\S+?)(?:[\];)\]])/gu)];
    return matches.length === 1 ? matches[0][1] : undefined;
  }
  return undefined;
}

/**
 * 创建材料观察器。监听器自行容错：任何观察失败只影响对应材料能否认领，不抛出到工具链。
 * @returns {object}
 */
export function createMaterialObserver() {
  /** 每个会话的有界观察记录。 */
  const sessions = new Map();
  const COMMAND_DIRS_MAX = 256;
  const commandDirs = new Set();

  function stateOf(sessionId) {
    let state = sessions.get(sessionId);
    if (state === undefined) {
      state = {
        calls: new Map(),
        starts: new Map(),
        pendingResults: new Map(),
        pendingDispatches: new Map(),
        pendingEvents: new Map(),
        committed: new Map(),
        jobs: new Map(),
      };
      sessions.set(sessionId, state);
      // 只保留最近若干会话的观察；超出后旧会话材料只能按预览呈现，不猜关联。
      while (sessions.size > 64) {
        const oldest = sessions.keys().next().value;
        if (oldest === undefined || oldest === sessionId) break;
        sessions.delete(oldest);
      }
    }
    return state;
  }

  function putBounded(map, key, value, max = 2048) {
    map.set(key, value);
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      map.delete(oldest);
    }
  }

  function rememberCommandDirs(command) {
    if (command === undefined) return;
    for (const stream of [command.stdout, command.stderr]) {
      const dir = dirOf(stream?.spillPath);
      if (dir !== undefined) {
        commandDirs.add(dir);
        while (commandDirs.size > COMMAND_DIRS_MAX) {
          const first = commandDirs.values().next().value;
          if (first === undefined) break;
          commandDirs.delete(first);
        }
      }
    }
  }

  const postDecisions = new WeakMap();

  /** 记录一条已核对的工具结果观察；调用方负责确认事件与观察内容一致。 */
  function commitResult(sessionId, state, event, pending, extra = {}) {
    const eventSeq = event.seq;
    if (!Number.isSafeInteger(eventSeq)) return;
    const call = state.calls.get(pending.callId);
    const data = event.data ?? {};
    if (event.type === 'tool/result') {
      if (call === undefined || call.name !== pending.toolName
        || call.turn !== data.turn || call.step !== data.step
        || call.callId !== pending.callId || data.message?.toolCallId !== pending.callId) return;
      if ((data.message?.isError === true) !== (pending.isError === true)) return;
      if (!Array.isArray(event.sourceEventSeqs) || !event.sourceEventSeqs.includes(call.seq)) return;
    } else if (event.type === 'tool/ptc-dispatch') {
      const start = state.starts.get(data.subCallId);
      if (start === undefined || start.name !== pending.toolName || start.subCallId !== data.subCallId
        || start.rootCallId !== data.rootCallId || start.parentCallId !== data.parentCallId || start.name !== data.name) return;
      if ((data.isError === true) !== (pending.isError === true)) return;
      if (!Number.isSafeInteger(start.seq) || start.seq >= eventSeq) return;
    }
    const record = {
      sessionId,
      eventSeq,
      eventVersion: eventVersionOf(event),
      eventType: event.type,
      callId: pending.callId,
      rootCallId: pending.rootCallId,
      toolName: pending.toolName,
      isError: pending.isError,
      command: pending.command,
      spill: extra.spill,
      call: event.type === 'tool/result' ? { seq: call.seq, turn: call.turn, step: call.step, name: call.name }
        : { seq: state.starts.get(data.subCallId).seq, rootCallId: data.rootCallId, parentCallId: data.parentCallId, subCallId: data.subCallId, name: data.name },
      observedAt: Date.now(),
    };
    putBounded(state.committed, String(eventSeq), record);
    rememberCommandDirs(pending.command);
  }

  /** 工具结果观察到达后，若会话事件已经先到就完成配对。 */
  function pairPendingResult(sessionId, state, pending) {
    const key = `${sessionId}\0${pending.callId}`;
    const queued = state.pendingEvents.get(key);
    if (queued === undefined) return;
    state.pendingEvents.delete(key);
    if (queued.type === 'tool/result') pairToolResult(sessionId, state, queued.event, queued.sig, pending);
    else if (queued.type === 'tool/ptc-dispatch') pairPtcDispatch(sessionId, state, queued.event, queued.sig, undefined, pending);
  }

  function pairToolResult(sessionId, state, event, eventSig, pendingOverride) {
    const callId = event.data?.message?.toolCallId;
    if (typeof callId !== 'string') return;
    let pending = pendingOverride ?? state.pendingResults.get(`${sessionId}\0${callId}`);
    if (pending === undefined) return;
    if (pendingOverride === undefined) state.pendingResults.delete(`${sessionId}\0${callId}`);
    if (pending.contentSig !== eventSig) return;
    const spill = pending.spillLocator !== undefined && contentTextOf(event.data?.message?.content).includes(pending.spillLocator)
      ? { locator: pending.spillLocator, source: 'post-execute' } : undefined;
    commitResult(sessionId, state, event, pending, { spill });
  }

  function pairPtcDispatch(sessionId, state, event, eventSig, dispatchOverride, resultOverride) {
    const data = event.data ?? {};
    const subCallId = data.subCallId;
    if (typeof subCallId !== 'string') return;
    const dispatch = dispatchOverride ?? state.pendingDispatches.get(`${sessionId}\0${subCallId}`);
    const result = resultOverride ?? state.pendingResults.get(`${sessionId}\0${subCallId}`);
    const start = state.starts.get(subCallId);
    if (start === undefined || start.rootCallId !== data.rootCallId || start.parentCallId !== data.parentCallId
      || start.subCallId !== subCallId || start.name !== data.name || !Number.isSafeInteger(start.seq) || start.seq >= event.seq) return;
    const contentText = contentTextOf(data.content);
    const notice = parseSpillNotice(contentText);
    const shapedByDispatch = dispatch !== undefined && dispatch.originalSig !== undefined
      && dispatch.shapedSig !== dispatch.originalSig && dispatch.shapedSig === eventSig;
    const matchesResult = result !== undefined && eventSig === result.contentSig;
    // 本监听器只前插；若宿主把策略监听排到更外层，这里看到的是原始内容，但最终入账事件
    // 与真实派发原文不同且带可核对的另存提示，仍能证明日志副本确实被改写。
    const changedLogWithNotice = dispatch !== undefined && dispatch.originalSig !== undefined
      && eventSig !== dispatch.originalSig && notice !== undefined;
    if (!shapedByDispatch && !matchesResult && !changedLogWithNotice) return;
    let spillLocator;
    let spillSource;
    if (dispatch?.spillLocator !== undefined && contentText.includes(dispatch.spillLocator)) {
      spillLocator = dispatch.spillLocator;
      spillSource = 'ptc-dispatch-log';
    } else if (dispatch?.originalSig !== undefined && eventSig !== dispatch.originalSig && notice !== undefined) {
      spillLocator = notice.locator;
      spillSource = 'ptc-dispatch-log';
    } else if (result?.spillLocator !== undefined && contentText.includes(result.spillLocator)) {
      spillLocator = result.spillLocator;
      spillSource = 'post-execute';
    }
    const spill = spillLocator === undefined ? undefined : { locator: spillLocator, source: spillSource };
    const matchedResult = result !== undefined
      && (matchesResult || dispatch?.originalSig === result.contentSig || dispatch?.shapedSig === result.contentSig);
    const pending = matchedResult ? result : {
      callId: subCallId, rootCallId: data.rootCallId, toolName: data.name, isError: data.isError === true,
      contentSig: eventSig, command: undefined,
    };
    commitResult(sessionId, state, event, { ...pending, spillLocator: spillLocator ?? pending.spillLocator }, { spill });
    if (dispatchOverride === undefined) state.pendingDispatches.delete(`${sessionId}\0${subCallId}`);
    if (resultOverride === undefined) state.pendingResults.delete(`${sessionId}\0${subCallId}`);
  }

  /** `tools/post-execute` 前插监听：比较策略处理前后的展示内容，只记录真正新增的另存提示。 */
  async function onPostExecute(exec, result, next) {
    const decision = await next();
    try {
      const final = decision?.kind === 'accept' && Array.isArray(decision.content) ? decision.content : undefined;
      if (Array.isArray(result?.content)) {
        const before = contentSignatureOf(result.content);
        const after = final === undefined ? undefined : contentSignatureOf(final);
        const notice = final === undefined ? undefined : parseSpillNotice(contentTextOf(final));
        // 同时记录处理前签名：若本监听器被排在策略内层，工具最终结果仍会反映真实改写，
        // 由 `tools/result` 观察按"最终内容不同于处理前且带另存提示"补认同一来源。
        postDecisions.set(exec, {
          originalSig: before,
          ...(after !== undefined && before !== after && notice !== undefined ? { spillLocator: notice.locator } : {}),
        });
      }
    } catch {
      // 观察失败不改变工具结果。
    }
    return decision;
  }

  /** `tools/result` 观察：记录最终结构化结果和展示内容；随后按会话事件完成配对。 */
  function onToolResult(exec, result) {
    try {
      const sessionId = sessionIdOfExec(exec);
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      const post = postDecisions.get(exec);
      const command = commandSummaryOf(result?.value);
      const finalSig = contentSignatureOf(result?.content);
      let spillLocator = post?.spillLocator;
      if (spillLocator === undefined && post?.originalSig !== undefined && finalSig !== post.originalSig) {
        const notice = parseSpillNotice(contentTextOf(result?.content));
        if (notice !== undefined) spillLocator = notice.locator;
      }
      const pending = {
        callId: exec.callId,
        rootCallId: exec.rootCallId ?? exec.callId,
        toolName: exec.name,
        isError: result?.isError === true,
        contentSig: finalSig,
        command,
        spillLocator,
      };
      const state = stateOf(sessionId);
      if (typeof pending.callId !== 'string') return;
      putBounded(state.pendingResults, `${sessionId}\0${pending.callId}`, pending);
      rememberCommandDirs(command);
      pairPendingResult(sessionId, state, pending);
    } catch {
      // 观察失败只影响材料认领。
    }
  }

  /** `tools/ptc-dispatch-log` 前插监听：记录只作用于 PTC 日志副本的另存提示。 */
  async function onPtcDispatchLog(dispatch, next) {
    const shaped = await next();
    try {
      const sessionId = sessionIdOfExec(dispatch?.exec) ?? dispatch?.agent?.session?.id;
      if (typeof sessionId !== 'string' || sessionId.length === 0) return shaped;
      const originalSig = contentSignatureOf(dispatch.content);
      const shapedSig = contentSignatureOf(shaped);
      const notice = parseSpillNotice(contentTextOf(shaped));
      const changed = originalSig !== shapedSig;
      const spillLocator = changed && notice !== undefined ? notice.locator : undefined;
      const state = stateOf(sessionId);
      const key = `${sessionId}\0${dispatch.subCallId}`;
      const pending = {
        shapedSig,
        originalSig,
        ...(spillLocator === undefined ? {} : { spillLocator }),
        toolName: dispatch.name,
      };
      putBounded(state.pendingDispatches, key, pending);
      const queued = state.pendingEvents.get(key);
      if (queued !== undefined && queued.type === 'tool/ptc-dispatch') {
        state.pendingEvents.delete(key);
        pairPtcDispatch(sessionId, state, queued.event, queued.sig);
      }
    } catch {
      // 观察失败不改变日志内容。
    }
    return shaped;
  }

  function onToolCallEvent(sessionId, state, event) {
    const data = event.data ?? {};
    if (event.type === 'tool/call') {
      const callId = data.callId;
      if (typeof callId !== 'string' || callId.length === 0 || !Number.isSafeInteger(event.seq)) return;
      putBounded(state.calls, callId, {
        seq: event.seq,
        turn: data.turn,
        step: data.step,
        callId,
        name: data.name,
      });
      return true;
    }
    if (event.type === 'tool/ptc-dispatch-start') {
      const subCallId = data.subCallId;
      if (typeof subCallId !== 'string' || subCallId.length === 0 || !Number.isSafeInteger(event.seq)) return;
      putBounded(state.starts, subCallId, {
        seq: event.seq,
        rootCallId: data.rootCallId,
        parentCallId: data.parentCallId,
        subCallId,
        name: data.name,
      });
      return true;
    }
    return false;
  }

  function onJobEvent(sessionId, state, event) {
    if (event.type !== 'job/registered' && event.type !== 'job/settled') return false;
    const data = event.data ?? {};
    const jobId = data.jobId;
    if (typeof jobId !== 'string' || jobId.length === 0 || !Number.isSafeInteger(event.seq)) return false;
    const key = `${sessionId}\0${jobId}`;
    let record = state.jobs.get(key);
    if (record === undefined) {
      record = {};
      putBounded(state.jobs, key, record, 1024);
    }
    const entry = {
      seq: event.seq,
      eventVersion: eventVersionOf(event),
      owner: data.owner,
      kind: data.kind,
      label: data.label,
      startedAt: data.startedAt,
      toolCall: data.toolCall,
      status: data.status,
      finishedAt: data.finishedAt,
      cause: data.cause,
      producerReported: data.producerReported,
    };
    const slot = event.type === 'job/registered' ? 'registered' : 'settled';
    if (record[slot] !== undefined && record[slot].eventVersion !== entry.eventVersion) record.conflict = true;
    record[slot] = entry;
    return true;
  }

  /** `session/event` 监听：按调用标识配对真实观察与最终入账事件，并记录作业登记/结算。 */
  function onSessionEvent(session, event) {
    try {
      const sessionId = session?.id;
      if (typeof sessionId !== 'string' || sessionId.length === 0 || event === null || typeof event !== 'object') return;
      const state = stateOf(sessionId);
      if (onToolCallEvent(sessionId, state, event)) return;
      if (onJobEvent(sessionId, state, event)) return;
      if (event.type === 'tool/result') {
        const callId = event.data?.message?.toolCallId;
        if (typeof callId !== 'string') return;
        const sig = contentSignatureOf(event.data?.message?.content);
        const key = `${sessionId}\0${callId}`;
        if (state.pendingResults.has(key)) pairToolResult(sessionId, state, event, sig);
        else putBounded(state.pendingEvents, key, { type: 'tool/result', event, sig });
        return;
      }
      if (event.type === 'tool/ptc-dispatch') {
        const subCallId = event.data?.subCallId;
        if (typeof subCallId !== 'string') return;
        const sig = contentSignatureOf(event.data?.content);
        const key = `${sessionId}\0${subCallId}`;
        if (state.pendingDispatches.has(key) || state.pendingResults.has(key)) pairPtcDispatch(sessionId, state, event, sig);
        else putBounded(state.pendingEvents, key, { type: 'tool/ptc-dispatch', event, sig });
      }
    } catch {
      // 会话事件观察失败不影响会话本身。
    }
  }

  return {
    handlers: { onPostExecute, onToolResult, onPtcDispatchLog, onSessionEvent },
    /** 某个事件位置上真实观察到的工具结果；没有则 undefined。 */
    observationAt(sessionId, eventSeq) {
      return sessions.get(sessionId)?.committed.get(String(eventSeq));
    },
    /** 某作业的登记/结算事实；重复登记彼此不一致时标记冲突。 */
    jobFacts(sessionId, jobId) {
      const record = sessions.get(sessionId)?.jobs.get(`${sessionId}\0${jobId}`);
      if (record === undefined || record.conflict === true) return undefined;
      return record;
    },
    /** 观察到的命令完整流副本目录，供受限制来源表使用。 */
    commandOutputDirs() {
      return [...commandDirs];
    },
    /** 释放某会话的待配对观察，避免会话结束后继续占用内存。 */
    forgetSession(sessionId) {
      const state = sessions.get(sessionId);
      if (state === undefined) return;
      state.pendingEvents.clear();
      state.pendingResults.clear();
      state.pendingDispatches.clear();
    },
  };
}

export const __test = { jobIdFromText, commandSummaryOf, absolutePath };
