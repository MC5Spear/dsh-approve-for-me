/**
 * 动作绑定（design §2.6）与回退读取（§2.5）。
 *
 * 绑定把审批请求与确切的工具调用对上：会话、调用 id、工具名、完整已解析参数、rootCallId、父执行、
 * 工作目录、升权目标与理由。调用方若已为执行位置判定查过动作缓存，必须把同一份查询结果传入，绑定只使用
 * 这份记录，不重新查缓存或从日志补参；缓存未命中时按调用号回读 `tool/call`（不发 `readEvent` 全量克隆），
 * 但日志不含执行位置证据，调用方不能据此认定本机，也不能把回读到的动作当作可接管申请。同一调用号多义、
 * 名称错配或解析失败时按未知处理，不取「最像的」或同名的那条继续。
 *
 * 目录：开启共享盘读取时先 `workingDirectory.ensure(agent)`（宿主核实），失败或关闭时用宿主
 * `workingDirectory.get` 的无 I/O 投影或会话头 `cwd` 并标来源，都没有则目录未知；关闭时不调用 `ensure`，
 * 绝不拿进程 cwd 顶替。只使用宿主 A 级接口（`sessionQuery`、`workingDirectory`、`session.header`）。
 * @module dsh-approve-for-me/core/binding
 */
import path from 'node:path';
import { classifySession } from './session-kind.js';
import { workdirRequestOf } from './execution-directory.js';

/** 读取会话对象时调用的释放入口：SessionObservation 实现 `Disposable`。 */
function disposeObservation(observation) {
  try {
    if (observation === null || observation === undefined) return;
    if (typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]();
    else if (typeof observation.dispose === 'function') observation.dispose();
  } catch {
    // 释放失败不影响绑定结果。
  }
}

/**
 * 解析 `tool/call` 的 `arguments` 字段：模型产出的原始 JSON 字符串。空串按 `{}`；解析失败保留原文并标记
 * （`{raw}`），调用方按「参数未解析」走未知动作处理，H1—H3 仍可对原文字符串做文本判定。
 * @param {unknown} raw
 * @returns {{arguments: unknown, unparsed: boolean}}
 */
export function parseToolCallArguments(raw) {
  if (typeof raw !== 'string') return { arguments: raw, unparsed: false };
  if (raw.trim().length === 0) return { arguments: {}, unparsed: false };
  try {
    return { arguments: JSON.parse(raw), unparsed: false };
  } catch {
    return { arguments: { raw }, unparsed: true };
  }
}

/**
 * 从会话日志按 `callId` 回读工具调用（design §2.5）。
 * @param {object} options
 * @param {{observeSession: Function}} [options.sessionQuery] - 宿主 `ctx.sessionQuery`。
 * @param {string} options.sessionId
 * @param {string} options.callId
 * @param {string} options.toolName - 请求报告的工具名。
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<object>} `found` | `ambiguous` | `mismatch` | `not-found` | `unavailable`。
 */
export async function readToolCallFromLog({ sessionQuery, sessionId, callId, toolName, signal }) {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof callId !== 'string' || callId.length === 0) return { status: 'not-found' };
  if (sessionQuery === null || sessionQuery === undefined || typeof sessionQuery.observeSession !== 'function') return { status: 'unavailable', reason: 'sessionQuery-missing' };
  let observation;
  try {
    observation = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal });
  } catch (error) {
    return { status: 'unavailable', reason: `observe-failed: ${String(error?.message ?? error)}` };
  }
  try {
    if (observation?.header?.id && observation.header.id !== sessionId) return { status: 'unavailable', reason: 'session-mismatch' };
    const events = observation?.data?.readEvents
      ? await observation.data.readEvents(observation.data.inheritedEventCount ?? 0, Math.min(observation.cursor + 1, observation.persistedEventCount ?? Infinity))
      : observation?.events ?? [];
    if (signal?.aborted) return { status: 'unavailable', reason: 'cancelled' };
    const toolCalls = [];
    const ptcStarts = [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      const data = event?.data;
      if (event?.type === 'tool/call' && data?.callId === callId) toolCalls.push({ seq: event.seq ?? index, name: data.name, raw: data.arguments, turn: data.turn, step: data.step });
      else if (event?.type === 'tool/ptc-dispatch-start' && data?.subCallId === callId) ptcStarts.push({ seq: event.seq ?? index, name: data.name, args: data.arguments, rootCallId: data.rootCallId, parentCallId: data.parentCallId });
    }
    if (toolCalls.length > 0 && ptcStarts.length > 0) {
      return { status: 'ambiguous', candidates: [...toolCalls, ...ptcStarts].map((call) => ({ seq: call.seq, name: call.name })) };
    }
    if (toolCalls.length > 0) {
      // 同一调用号出现多次（含同名重复或不同工具名）：无法确认本次询问对应哪一笔，不能取最近或唯一同名的那条。
      if (toolCalls.length > 1) return { status: 'ambiguous', candidates: toolCalls.map((call) => ({ seq: call.seq, name: call.name, turn: call.turn, step: call.step })) };
      const call = toolCalls[0];
      if (call.name !== toolName) return { status: 'mismatch', names: [call.name] };
      const parsed = parseToolCallArguments(call.raw);
      return { status: 'found', source: 'log', name: call.name, arguments: parsed.arguments, argumentsUnparsed: parsed.unparsed, seq: call.seq, rootCallId: undefined, parentCallId: undefined, candidates: 1 };
    }
    if (ptcStarts.length > 0) {
      if (ptcStarts.length > 1) return { status: 'ambiguous', candidates: ptcStarts.map((start) => ({ seq: start.seq, name: start.name, rootCallId: start.rootCallId })) };
      const start = ptcStarts[0];
      if (start.name !== toolName) return { status: 'mismatch', names: [start.name] };
      const parsed = parseToolCallArguments(start.args);
      return { status: 'found', source: 'log-ptc', name: start.name, arguments: parsed.arguments, argumentsUnparsed: parsed.unparsed, seq: start.seq, rootCallId: start.rootCallId, parentCallId: start.parentCallId, candidates: 1 };
    }
    return { status: 'not-found' };
  } catch (error) {
    return { status: 'unavailable', reason: `read-failed: ${String(error?.message ?? error)}` };
  } finally {
    disposeObservation(observation);
  }
}

/**
 * 从宿主已提交的投影读取会话目录：`get` 不访问文件系统；`ensure` 会 resolve/stat，
 * 共享盘读取关闭时不得调用。只有开启共享盘读取时才保留 `ensure`，并在失败后回退 `get`／会话头。
 * @param {object} options
 * @param {unknown} options.agent
 * @param {unknown} options.header
 * @param {{ensure?: Function, get?: Function}} [options.workingDirectory]
 * @param {AbortSignal} [options.signal]
 * @param {boolean} [options.shareReads]
 * @returns {Promise<{cwd?: string, cwdKnown: boolean, cwdSource: 'working-directory' | 'working-directory.get' | 'header' | 'unknown', note?: string}>}
 */
export async function resolveWorkingDirectory({ agent, header, workingDirectory, signal, shareReads }) {
  const session = agent?.session;
  const headerCwd = typeof header?.cwd === 'string' && header.cwd.length > 0 ? header.cwd : undefined;
  const getCommitted = async () => {
    if (typeof workingDirectory?.get !== 'function' || session === null || session === undefined) return { status: 'unavailable' };
    try {
      const cwd = await workingDirectory.get(session);
      return typeof cwd === 'string' && cwd.length > 0 ? { status: 'ok', cwd } : { status: 'empty' };
    } catch (error) {
      return { status: 'error', note: `get-unavailable: ${String(error?.message ?? error)}` };
    }
  };
  if (shareReads === true && typeof workingDirectory?.ensure === 'function' && agent !== null && agent !== undefined) {
    try {
      const cwd = await workingDirectory.ensure(agent, signal);
      if (typeof cwd === 'string' && cwd.length > 0) return { cwd, cwdKnown: true, cwdSource: 'working-directory' };
    } catch (error) {
      const ensureNote = `ensure-failed: ${String(error?.message ?? error)}`;
      const committed = await getCommitted();
      if (committed.status === 'ok') return { cwd: committed.cwd, cwdKnown: true, cwdSource: 'working-directory.get', note: ensureNote };
      if (headerCwd !== undefined) return { cwd: headerCwd, cwdKnown: true, cwdSource: 'header', note: ensureNote };
      return { cwdKnown: false, cwdSource: 'unknown', note: `${ensureNote}; no-directory-source` };
    }
  }
  const committed = await getCommitted();
  if (committed.status === 'ok') return { cwd: committed.cwd, cwdKnown: true, cwdSource: 'working-directory.get', ...(committed.note === undefined ? {} : { note: committed.note }) };
  if (headerCwd !== undefined) {
    const note = committed.status === 'error' ? committed.note : (committed.status === 'empty' ? 'get-empty' : (workingDirectory === null || workingDirectory === undefined ? 'workingDirectory-missing' : 'get-unavailable'));
    return { cwd: headerCwd, cwdKnown: true, cwdSource: 'header', note };
  }
  if (committed.status === 'error') return { cwdKnown: false, cwdSource: 'unknown', note: `${committed.note}; no-directory-source` };
  return { cwdKnown: false, cwdSource: 'unknown', note: 'no-directory-source' };
}

/**
 * 绑定本次审批请求与动作。
 * 必需项只有 `sessionId`、`callId`、`toolName` 与**已解析为对象或数组**的 `arguments`（design §2.5：参数不是对象、
 * 回读失败或调用无法对应 → 未知动作）。工作目录未知不是缺失项：绑定结果带 `cwdKnown=false`，交审查如实说明，
 * 相对路径调查由 W3 返回明确错误（design §2.6、§4.3）。
 * @param {object} options
 * @param {{agent?: any, callId?: string, toolName?: string, signal?: AbortSignal}} options.req - 审批请求。
 * @param {{take: Function}} [options.cache] - 旁路缓存。
 * @param {{observeSession?: Function}} [options.sessionQuery]
 * @param {{ensure?: Function}} [options.workingDirectory]
 * @param {AbortSignal} [options.signal] - 本次绑定的取消信号。
 * @returns {Promise<{ok: true, binding: object} | {ok: false, reason: string, missing: string[], binding: object}>}
 */
export async function bindAction({ req, cache, cachedLookup, sessionQuery, workingDirectory, signal, shareReads }) {
  const agent = req?.agent;
  const session = agent?.session;
  const sessionId = typeof session?.id === 'string' && session.id.length > 0 ? session.id : undefined;
  const header = session?.header;
  const sessionInfo = classifySession(header);
  const toolName = typeof req?.toolName === 'string' ? req.toolName : undefined;
  const callId = typeof req?.callId === 'string' && req.callId.length > 0 ? req.callId : undefined;
  const missing = [];
  if (sessionId === undefined) missing.push('sessionId');
  if (callId === undefined) missing.push('callId');
  if (toolName === undefined) missing.push('toolName');

  const binding = {
    sessionId,
    callId,
    toolName,
    sessionInfo,
    // 会话归属标识（design §8.4）：只有委派子代理的行才写父会话 id，根会话 id 由调用方经核实后补；
    // 主会话与分叉是独立的根，不写这两个字段（design §8.4）。
    parentSessionId: sessionInfo.kind === 'subagent' ? sessionInfo.parentSession : undefined,
    rootSessionId: undefined,
    requester: agent,
    arguments: undefined,
    argumentsSource: 'none',
    argumentsUnparsed: false,
    schema: undefined,
    rootCallId: undefined,
    parentCallId: undefined,
    hasParentExecution: undefined,
    cache: undefined,
    logRead: undefined,
    cwd: undefined,
    cwdKnown: false,
    cwdSource: 'unknown',
    cwdNote: undefined,
    sessionCwd: undefined,
    sessionCwdKnown: false,
    shareReads: shareReads === undefined ? undefined : shareReads === true,
    missingDetail: undefined,
  };

  // 调用方传入的执行位置查询结果与本笔请求绑定；没有传入时才单独查缓存。无论哪种来源都只取这一次查询的
  // 记录，避免位置判定与参数绑定读到不同时间、不同写入者的同键条目。
  const cached = cachedLookup !== undefined && cachedLookup !== null && typeof cachedLookup === 'object' && typeof cachedLookup.status === 'string'
    ? cachedLookup
    : (typeof cache?.take === 'function' && sessionId !== undefined && callId !== undefined ? cache.take(sessionId, callId, toolName) : { status: 'miss' });
  binding.cache = cached.status === 'hit' ? 'hit' : cached.status;
  if (cached.status === 'hit') {
    binding.arguments = cached.record.arguments;
    binding.argumentsSource = 'cache';
    binding.schema = cached.record.schema;
    binding.rootCallId = cached.record.rootCallId;
    binding.parentCallId = cached.record.parentCallId;
    binding.hasParentExecution = cached.record.parentToken !== undefined && cached.record.parentToken !== null;
    binding.executionToken = cached.record.executionToken;
    binding.argumentsUnparsed = false;
    if (Number.isSafeInteger(cached.record.toolCallSeq)) binding.toolCallSeq = cached.record.toolCallSeq;
  } else {
    const log = await readToolCallFromLog({ sessionQuery, sessionId, callId, toolName, signal });
    binding.logRead = log.status;
    if (log.status === 'found') {
      binding.arguments = log.arguments;
      binding.argumentsSource = log.source;
      binding.argumentsUnparsed = log.argumentsUnparsed === true;
      binding.rootCallId = log.rootCallId;
      binding.parentCallId = log.parentCallId;
      binding.hasParentExecution = log.parentCallId !== undefined;
      // 账本漏见时的保守降级（design §2.1）：动作在会话日志中的位置早于本次申请，
      // 用它减一作为当前会话的可确认前缀，不把申请之后的聊天算进材料。
      if (Number.isSafeInteger(log.seq)) binding.toolCallSeq = log.seq;
    } else {
      missing.push('arguments');
      binding.missingDetail = log.status === 'unavailable' ? log.reason : log.status;
    }
  }
  // 参数未解析成 JSON 或不是对象（字符串/数字/null）：不能当作已核对的动作参数（原文保留在 `arguments`，供 H1—H3 文本判定）。
  // 数组根是合法容器（PTC 位置参数、匹配器的「参数根数组」形态），不算缺失。
  if (!missing.includes('arguments')) {
    const args = binding.arguments;
    if (binding.argumentsUnparsed === true) {
      missing.push('arguments');
      binding.missingDetail = 'arguments-unparsed-json';
    } else if (args === null || typeof args !== 'object') {
      missing.push('arguments');
      binding.missingDetail = 'arguments-not-object';
    }
  }

  // 工作目录未知只如实标记，不是绑定缺失项（design §2.6）。命令类工具（含 async_run）按 workdir
  // 解析执行目录；未登记的目录参数使执行目录未知，不静默退回会话目录（设计 §2.6）。
  const directory = await resolveWorkingDirectory({ agent, header, workingDirectory, signal, shareReads });
  binding.sessionCwd = directory.cwd;
  binding.sessionCwdKnown = directory.cwdKnown;
  const request = workdirRequestOf(toolName, binding.arguments);
  binding.cwd = directory.cwd;
  binding.cwdKnown = directory.cwdKnown;
  binding.cwdSource = directory.cwdSource;
  binding.cwdNote = directory.note;
  if (request.applies === true) {
    if (request.kind === 'absolute') {
      binding.cwd = request.path;
      binding.cwdKnown = true;
      binding.cwdSource = 'argument-absolute';
      binding.cwdNote = undefined;
    } else if (request.kind === 'relative') {
      if (directory.cwdKnown === true) {
        binding.cwd = path.resolve(directory.cwd, request.raw);
        binding.cwdKnown = true;
        binding.cwdSource = 'argument-relative';
        binding.cwdNote = directory.note;
      } else {
        binding.cwd = undefined;
        binding.cwdKnown = false;
        binding.cwdSource = 'argument-relative-unresolved';
        binding.cwdNote = `workdir-relative-session-cwd-unknown: ${request.raw}`;
      }
    } else if (request.kind === 'unregistered') {
      // 目录参数名不在登记表里：宿主会按它改变执行目录，插件无从核实。
      binding.cwd = undefined;
      binding.cwdKnown = false;
      binding.cwdSource = 'unknown';
      binding.cwdNote = `workdir-unregistered: ${request.key}`;
    } else if (request.kind === 'invalid') {
      binding.cwd = undefined;
      binding.cwdKnown = false;
      binding.cwdSource = 'argument-invalid';
      binding.cwdNote = `workdir-${request.reason}`;
    } else if (directory.cwdKnown === true) {
      // 未提供 workdir：执行目录就是会话目录；来源仍如实写会话目录，不伪造“已核实存在”。
      binding.cwdNote = directory.note === undefined ? 'execution directory: session directory' : `${directory.note}; execution directory: session directory`;
    }
  }

  if (missing.length > 0) return { ok: false, reason: `binding-incomplete: ${missing.join(',')}`, missing, binding };
  return { ok: true, binding, missing };
}
