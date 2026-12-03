/**
 * 动作绑定（design §2.6）与回退读取（§2.5）。
 *
 * 绑定把审批请求与确切的工具调用对上：会话、调用 id、工具名、完整已解析参数、rootCallId、父执行、
 * 工作目录、升权目标与理由。参数优先取旁路缓存；缓存未命中、名称不一致或内容不可用时，用
 * `observeSession` 按 `callId` 回读 `tool/call`（不发 `readEvent` 全量克隆）。仍取不到时按未知动作处理，
 * 不取「最像的」继续。
 *
 * 目录：先 `workingDirectory.ensure(agent)`（宿主核实），失败时用会话头 `cwd` 并标来源，都没有则目录未知；
 * 绝不拿进程 cwd 顶替。只使用宿主 A 级接口（`sessionQuery`、`workingDirectory`、`session.header`）。
 * @module dsh-approve-for-me/core/binding
 */
import { classifySession } from './session-kind.js';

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
    const events = Array.isArray(observation?.events) ? observation.events : [];
    const toolCalls = [];
    const ptcStarts = [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      const data = event?.data;
      if (event?.type === 'tool/call' && data?.callId === callId) toolCalls.push({ seq: event.seq ?? index, name: data.name, raw: data.arguments, turn: data.turn, step: data.step });
      else if (event?.type === 'tool/ptc-dispatch-start' && data?.subCallId === callId) ptcStarts.push({ seq: event.seq ?? index, name: data.name, args: data.arguments, rootCallId: data.rootCallId, parentCallId: data.parentCallId });
    }
    const sameName = toolCalls.filter((call) => call.name === toolName);
    if (sameName.length === 1) {
      const call = sameName[0];
      const parsed = parseToolCallArguments(call.raw);
      return { status: 'found', source: 'log', name: call.name, arguments: parsed.arguments, argumentsUnparsed: parsed.unparsed, seq: call.seq, rootCallId: undefined, parentCallId: undefined, candidates: toolCalls.length };
    }
    if (sameName.length > 1) return { status: 'ambiguous', candidates: sameName.map((call) => ({ seq: call.seq, turn: call.turn, step: call.step })) };
    if (toolCalls.length > 0) return { status: 'mismatch', names: toolCalls.map((call) => call.name) };
    if (ptcStarts.length === 1 && ptcStarts[0].name === toolName) {
      const start = ptcStarts[0];
      const parsed = parseToolCallArguments(start.args);
      return { status: 'found', source: 'log-ptc', name: start.name, arguments: parsed.arguments, argumentsUnparsed: parsed.unparsed, seq: start.seq, rootCallId: start.rootCallId, parentCallId: start.parentCallId, candidates: 1 };
    }
    if (ptcStarts.length > 1) return { status: 'ambiguous', candidates: ptcStarts.map((start) => ({ seq: start.seq, rootCallId: start.rootCallId })) };
    return { status: 'not-found' };
  } finally {
    disposeObservation(observation);
  }
}

/**
 * 解析工作目录：宿主核实 → 会话头 `cwd` → 未知。
 * @param {object} options
 * @param {unknown} options.agent
 * @param {unknown} options.header
 * @param {{ensure?: Function}} [options.workingDirectory]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{cwd?: string, cwdKnown: boolean, cwdSource: 'working-directory' | 'header' | 'unknown', note?: string}>}
 */
export async function resolveWorkingDirectory({ agent, header, workingDirectory, signal }) {
  if (workingDirectory !== null && workingDirectory !== undefined && typeof workingDirectory.ensure === 'function' && agent !== null && agent !== undefined) {
    try {
      const cwd = await workingDirectory.ensure(agent, signal);
      if (typeof cwd === 'string' && cwd.length > 0) return { cwd, cwdKnown: true, cwdSource: 'working-directory' };
    } catch (error) {
      const note = `ensure-failed: ${String(error?.message ?? error)}`;
      if (typeof header?.cwd === 'string' && header.cwd.length > 0) return { cwd: header.cwd, cwdKnown: true, cwdSource: 'header', note };
      return { cwdKnown: false, cwdSource: 'unknown', note };
    }
  }
  if (typeof header?.cwd === 'string' && header.cwd.length > 0) return { cwd: header.cwd, cwdKnown: true, cwdSource: 'header', note: workingDirectory === undefined || workingDirectory === null ? 'workingDirectory-missing' : 'ensure-unavailable' };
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
export async function bindAction({ req, cache, sessionQuery, workingDirectory, signal }) {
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
    missingDetail: undefined,
  };

  const cached = typeof cache?.take === 'function' && sessionId !== undefined && callId !== undefined ? cache.take(sessionId, callId, toolName) : { status: 'miss' };
  binding.cache = cached.status === 'hit' ? 'hit' : cached.status;
  if (cached.status === 'hit') {
    binding.arguments = cached.record.arguments;
    binding.argumentsSource = 'cache';
    binding.schema = cached.record.schema;
    binding.rootCallId = cached.record.rootCallId;
    binding.parentCallId = cached.record.parentCallId;
    binding.hasParentExecution = cached.record.parentToken !== undefined && cached.record.parentToken !== null;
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

  // 工作目录未知只如实标记，不是绑定缺失项（design §2.6）。
  const directory = await resolveWorkingDirectory({ agent, header, workingDirectory, signal });
  binding.cwd = directory.cwd;
  binding.cwdKnown = directory.cwdKnown;
  binding.cwdSource = directory.cwdSource;
  binding.cwdNote = directory.note;

  if (missing.length > 0) return { ok: false, reason: `binding-incomplete: ${missing.join(',')}`, missing, binding };
  return { ok: true, binding, missing };
}
