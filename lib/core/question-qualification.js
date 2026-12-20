/**
 * 问答答复来源资格生产者（design §3.2、§3.6）。
 *
 * 在真实观察路径上确认：前台工具请求的返回、`tools/result` 与已提交 `tool/result` 一致；PTC 内层
 * 另核父执行、子调用和 `tool/ptc-dispatch`；迟答经标准 Web HTTP 入口提交的唯一答复确实进入
 * `user/message`；`userQuestions` 投影在有效 `asOfSeq` 下确认最终答复。只有具备正向渠道/主体证据、
 * 原题版本、答复绑定与本插件负责会话时才登记资格；其余情况只登记明确缺口。记录只含关联与校验值，
 * 不含题答正文。
 * @module dsh-approve-for-me/core/question-qualification
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  QUESTION_GAP_REASONS,
  questionDigestOf,
  answerDigestOf,
  questionsFromArguments,
  textOf,
  messageOf,
  hashText,
} from './sources.js';
import {
  FOREGROUND_CHANNEL,
  LATE_REPLY_CHANNEL,
  OWNER_PRINCIPAL,
  VERIFIED_CHANNELS,
  foregroundChannelOf,
  lateReplyChannelOf,
  channelStillValid,
} from './question-channels.js';

const ASK = 'ask_user_question';
const RULES_VERSION = 'question-source-v1';
const MAX_STATES = 2048;
const MAX_TRACKED = 8192;
const OBSERVE_TIMEOUT_MS = 1500;

function remember(map, keyValue, value, limit = MAX_TRACKED) {
  map.delete(keyValue);
  map.set(keyValue, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

function stable(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
}

function parseRaw(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** 把工具 arguments 中的问题转成官方服务的字段形态。 */
function conversionOf(args) {
  if (!Array.isArray(args?.questions)) return undefined;
  const questions = [];
  for (const item of args.questions) {
    if (item === null || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.question !== 'string') return undefined;
    if (item.header !== undefined && typeof item.header !== 'string') return undefined;
    if (item.multi_select !== undefined && typeof item.multi_select !== 'boolean') return undefined;
    const question = { id: item.id, question: item.question };
    if (item.header !== undefined) question.header = item.header;
    if (item.options !== undefined) {
      if (!Array.isArray(item.options)) return undefined;
      const options = [];
      for (const option of item.options) {
        if (option === null || typeof option !== 'object' || Array.isArray(option)) return undefined;
        if (!Object.keys(option).every(key => ['label', 'description'].includes(key))) return undefined;
        if (typeof option.label !== 'string') return undefined;
        if (option.description !== undefined && typeof option.description !== 'string') return undefined;
        options.push({ label: option.label, ...(option.description === undefined ? {} : { description: option.description }) });
      }
      question.options = options;
    }
    if (item.multi_select !== undefined) question.multiSelect = item.multi_select;
    questions.push(question);
  }
  return questions;
}

/** 规范化服务请求中的问题（只保留官方字段，逐项核对转换）。 */
function serviceQuestionsOf(value) {
  if (!Array.isArray(value)) return undefined;
  const questions = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined;
    if (!Object.keys(item).every(key => ['id', 'question', 'header', 'options', 'multiSelect'].includes(key))) return undefined;
    if (typeof item.id !== 'string' || typeof item.question !== 'string') return undefined;
    if (item.header !== undefined && typeof item.header !== 'string') return undefined;
    if (item.multiSelect !== undefined && typeof item.multiSelect !== 'boolean') return undefined;
    const question = { id: item.id, question: item.question };
    if (item.header !== undefined) question.header = item.header;
    if (item.options !== undefined) {
      if (!Array.isArray(item.options)) return undefined;
      const options = [];
      for (const option of item.options) {
        if (option === null || typeof option !== 'object' || Array.isArray(option)) return undefined;
        if (!Object.keys(option).every(key => ['label', 'description'].includes(key))) return undefined;
        if (typeof option.label !== 'string') return undefined;
        if (option.description !== undefined && typeof option.description !== 'string') return undefined;
        options.push({ label: option.label, ...(option.description === undefined ? {} : { description: option.description }) });
      }
      question.options = options;
    }
    if (item.multiSelect !== undefined) question.multiSelect = item.multiSelect;
    questions.push(question);
  }
  return questions;
}

function toolQuestionsOf(rawArguments) {
  const parsed = parseRaw(rawArguments);
  if (parsed === undefined) return undefined;
  return conversionOf(parsed);
}

function sameQuestions(a, b) {
  return a !== undefined && b !== undefined && stable(a) === stable(b);
}

function normalizeAnswers(value) {
  if (!Array.isArray(value)) return undefined;
  const answers = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object') return undefined;
    if (typeof item.id !== 'string' || !Array.isArray(item.selected) || !item.selected.every(label => typeof label === 'string')) return undefined;
    if (item.custom !== undefined && typeof item.custom !== 'string') return undefined;
    answers.push({ id: item.id, selected: [...item.selected], ...(item.custom === undefined ? {} : { custom: item.custom }) });
  }
  return answers;
}

function positiveAnswers(answers) {
  return Array.isArray(answers) && answers.some(answer => answer.selected.length > 0 || (typeof answer.custom === 'string' && answer.custom.trim().length > 0));
}

function answersMatchQuestions(answers, questions) {
  if (!Array.isArray(answers) || !Array.isArray(questions)) return false;
  const ids = new Set(answers.map(answer => answer.id));
  if (ids.size !== answers.length || answers.length !== questions.length) return false;
  return questions.every(question => ids.has(question.id));
}

function answersFromContent(content) {
  const text = textOf(content).trim();
  if (text.length === 0) return undefined;
  const parsed = parseRaw(text);
  if (parsed === undefined) return undefined;
  if (parsed.pending === true || 'message' in parsed) return { pending: true };
  if (!Array.isArray(parsed.answers)) return undefined;
  const answers = normalizeAnswers(parsed.answers);
  if (answers === undefined) return undefined;
  return answers.length === 0 ? { empty: true } : { answers };
}

function normalizedMessageOf(value) {
  const message = value !== null && typeof value === 'object' && value.role !== undefined ? value : undefined;
  return message;
}

function messageFingerprint(message) {
  return hashText(stable({ id: message?.id, role: message?.role, source: message?.source, content: message?.content }));
}

function sessionIdentityKey(header) {
  return stable({
    id: header?.id ?? null,
    createdAt: header?.createdAt ?? null,
    origin: header?.origin ?? null,
    parentSession: header?.parentSession ?? null,
    isSeeded: header?.isSeeded ?? null,
    cwd: header?.cwd ?? null,
  });
}

function callTypeOf(event) {
  if (event?.type === 'tool/call') return 'call';
  if (event?.type === 'tool/ptc-dispatch-start') return 'start';
  return undefined;
}

function callIdOfEvent(event) {
  if (event?.type === 'tool/call') return event.data?.callId;
  if (event?.type === 'tool/ptc-dispatch-start') return event.data?.subCallId;
  return undefined;
}

function pendingPayloadOf(type, event) {
  if (type === 'tool/result') {
    const message = event?.data?.message;
    if (typeof message?.toolCallId !== 'string') return undefined;
    if (event?.data?.error?.code === 'TOOL_OUTCOME_UNKNOWN') return { callId: message.toolCallId, continued: true, repair: true };
    if (event?.data?.error !== undefined || message?.isError === true) return { callId: message.toolCallId, failed: true };
    const payload = answersFromContent(message?.content);
    if (payload?.pending === true) return { callId: message.toolCallId, continued: true };
    if (payload?.empty === true) return { callId: message.toolCallId, empty: true };
    if (payload?.answers !== undefined) return { callId: message.toolCallId, answers: payload.answers };
    return { callId: message.toolCallId, malformed: true };
  }
  if (type === 'tool/ptc-dispatch') {
    if (event?.data?.name !== ASK || typeof event.data?.subCallId !== 'string') return undefined;
    if (event.data.isError === true || event.data.error !== undefined) return { callId: event.data.subCallId, failed: true };
    const payload = answersFromContent(event.data.content);
    if (payload?.pending === true) return { callId: event.data.subCallId, continued: true };
    if (payload?.empty === true) return { callId: event.data.subCallId, empty: true };
    if (payload?.answers !== undefined) return { callId: event.data.subCallId, answers: payload.answers };
    return { callId: event.data.subCallId, malformed: true };
  }
  return undefined;
}

function spliceOf(event) {
  if (event?.type !== 'agent/inbox/spliced') return undefined;
  const data = event.data ?? {};
  if (data.target !== 'next-turn' && data.target !== 'next-step') return undefined;
  if (!Number.isSafeInteger(data.start) || data.start < 0) return undefined;
  const removedCount = data.removedCount ?? 0;
  if (!Number.isSafeInteger(removedCount) || removedCount < 0) return undefined;
  if (!Array.isArray(data.inserted)) return undefined;
  return { target: data.target, start: data.start, removedCount, inserted: data.inserted, outcome: data.outcome };
}

function queueStateOf(state) {
  if (state.queues === undefined) state.queues = { 'next-turn': [], 'next-step': [] };
  return state.queues;
}

function messageEntryOf(message) {
  return { id: message?.id, fingerprint: messageFingerprint(message) };
}

/**
 * 应用一次入队变更并返回被移除条目；队列只保留消息 id 与内容指纹，不保存正文。
 */
function applySplice(state, event) {
  const splice = spliceOf(event);
  if (splice === undefined) return undefined;
  const queues = queueStateOf(state);
  const queue = queues[splice.target];
  if (splice.start > queue.length || splice.start + splice.removedCount > queue.length) return undefined;
  const removed = queue.splice(splice.start, splice.removedCount, ...splice.inserted.map(messageEntryOf));
  return { removed, inserted: splice.inserted.map(messageEntryOf), splice };
}

/**
 * 建立问答来源资格生产者。
 * @param {object} deps
 */
export function createQuestionQualification(deps = {}) {
  const intake = () => deps.intake?.();
  const accepting = () => {
    try {
      return deps.accepting?.() !== false;
    } catch {
      return false;
    }
  };
  const service = (name) => {
    try {
      return typeof deps.services === 'function' ? deps.services(name) : deps.services?.[name];
    } catch {
      return undefined;
    }
  };
  const inScope = (session) => {
    try {
      return deps.inScope?.(session) === true;
    } catch {
      return false;
    }
  };
  const channelFacts = () => ({
    loader: deps.loader?.() ?? service('loader'),
    services: (name) => deps.channelServices?.()?.(name) ?? service(name),
  });
  const currentForeground = () => {
    try {
      return deps.channels?.foreground?.() ?? foregroundChannelOf(channelFacts());
    } catch {
      return undefined;
    }
  };
  const currentLateReply = () => {
    try {
      return deps.channels?.lateReply?.() ?? lateReplyChannelOf(channelFacts());
    } catch {
      return undefined;
    }
  };
  const isLiveAgent = (agent) => {
    if (agent === null || agent === undefined || typeof agent !== 'object') return false;
    try {
      if (typeof deps.isLiveAgent === 'function') return deps.isLiveAgent(agent) === true;
      const agents = service('agents');
      return typeof agents?.get === 'function' && agents.get(agent.id) === agent;
    } catch {
      return false;
    }
  };
  const index = deps.index;
  const hostVersion = typeof deps.hostVersion === 'function' ? deps.hostVersion() : deps.hostVersion ?? 'unknown';

  /** @type {Map<string, object>} sessionId → 观察状态 */
  const states = new Map();
  /** @type {Map<symbol, object>} 执行 token → 执行记录 */
  const executions = new Map();
  /** @type {Map<string, object>} 待匹配的前台请求/结果候选 */
  const candidates = new Map();
  const executionAl = new AsyncLocalStorage();
  const requestAl = new AsyncLocalStorage();
  /** 当前在标准 HTTP 入口内的迟答请求上下文，按请求对象隔离。 */
  const activeRequests = new Set();

  function stateOf(session) {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
    let state = states.get(sessionId);
    const header = session?.header ?? { id: sessionId };
    const headerKey = sessionIdentityKey(header);
    if (state !== undefined && state.headerKey !== headerKey) {
      // 同一 id 的会话头或实例被替换后，旧状态与旧来源标记不能再复用。
      revokeSession(sessionId);
      states.delete(sessionId);
      state = undefined;
    }
    if (state === undefined) {
      state = {
        sessionId,
        session,
        header,
        headerKey,
        calls: new Map(),
        results: new Map(),
        continued: new Map(),
        pendingReplies: new Map(),
        replyTurns: new Map(),
        queues: { 'next-turn': [], 'next-step': [] },
        published: new Map(),
      };
      remember(states, sessionId, state, MAX_STATES);
    } else {
      state.session = session;
      state.header = header;
    }
    return state;
  }

  function publishedKey(kind, callId) {
    return `${kind}:${callId}`;
  }

  function publish(sessionId, record) {
    if (!accepting()) return false;
    try {
      return intake()?.recordQualification?.(sessionId, record) === true;
    } catch {
      return false;
    }
  }

  function publishGap(sessionId, base, gap) {
    if (!accepting()) return;
    const ledger = intake();
    if (ledger === null || ledger === undefined || typeof ledger.recordQualification !== 'function') return;
    const key = publishedKey(base.kind, base.callId);
    try {
      if (typeof ledger.qualificationOf === 'function') {
        const existing = ledger.qualificationOf(sessionId, base.kind, base.callId);
        if (existing !== undefined && (existing.verified === true || existing.seq > base.seq)) return;
      }
    } catch { /* 查询失败仍按缺口登记。 */ }
    const record = {
      kind: base.kind,
      callId: base.callId,
      seq: base.seq,
      verified: false,
      gap,
      ...(Number.isSafeInteger(base.questionSeq) ? { questionSeq: base.questionSeq } : {}),
      ...(Number.isSafeInteger(base.answerSeq) ? { answerSeq: base.answerSeq } : {}),
      ...(typeof base.messageId === 'string' && base.messageId.length > 0 ? { messageId: base.messageId } : {}),
      ...(typeof base.answerDigest === 'string' ? { answerDigest: base.answerDigest } : {}),
      ...(typeof base.questionDigest === 'string' ? { questionDigest: base.questionDigest } : {}),
    };
    publish(sessionId, record);
    const state = states.get(sessionId);
    if (state !== undefined) state.published.set(key, record);
  }

  function revokePublished(sessionId, kind, callId) {
    const ledger = intake();
    try {
      if (typeof ledger?.revokeQualification === 'function') ledger.revokeQualification(sessionId, kind, callId);
    } catch { /* 忽略 */ }
    const state = states.get(sessionId);
    if (state !== undefined) state.published.delete(publishedKey(kind, callId));
  }

  function revokeSession(sessionId) {
    const state = states.get(sessionId);
    if (state === undefined) return;
    const ledger = intake();
    for (const record of state.published.values()) {
      try {
        if (typeof ledger?.revokeQualification === 'function') ledger.revokeQualification(record.sessionId ?? sessionId, record.kind, record.callId);
      } catch { /* 忽略 */ }
    }
    state.published.clear();
    state.pendingReplies.clear();
  }

  function publishRecord(sessionId, record) {
    if (!publish(sessionId, record)) return false;
    const state = states.get(sessionId);
    if (state !== undefined) state.published.set(publishedKey(record.kind, record.callId), record);
    return true;
  }

  function registerGap(sessionId, base, gap) {
    publishGap(sessionId, base, gap);
  }

  function trackedCallFromEvent(event, sessionId) {
    const type = callTypeOf(event);
    if (type === undefined) return undefined;
    const callId = callIdOfEvent(event);
    if (typeof callId !== 'string' || callId.length === 0) return undefined;
    const name = event.data?.name;
    if (name !== ASK) return undefined;
    const questions = toolQuestionsOf(event.data?.arguments) ?? questionsFromArguments(event.data?.arguments);
    const questionDigest = questions !== undefined ? questionDigestOf(questions) : undefined;
    return {
      sessionId, callId, type, seq: event.seq, questions,
      questionDigest,
      rootCallId: event.data?.rootCallId,
      parentCallId: event.data?.parentCallId,
    };
  }

  function matchesCall(state, callId) {
    const list = state.calls.get(callId);
    if (!Array.isArray(list) || list.length === 0) return undefined;
    const ask = list.filter(call => call.name === ASK || call.questions !== undefined);
    if (ask.length !== 1) return undefined;
    return ask[0];
  }

  /** 记录原始调用、结果与入队队列；供实时路径与恢复共用。 */
  function observeEventForTracking(state, session, event) {
    const type = event?.type;
    if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
      const call = trackedCallFromEvent(event, state.sessionId);
      if (call === undefined) return;
      const list = state.calls.get(call.callId) ?? [];
      list.push({ ...call, name: event.data?.name });
      remember(state.calls, call.callId, list);
      return;
    }
    if (type === 'tool/result' || type === 'tool/ptc-dispatch') {
      const info = pendingPayloadOf(type, event);
      if (info === undefined) return;
      const known = matchesCall(state, info.callId);
      if (type === 'tool/result' && known?.type === 'start') return;
      if (type === 'tool/ptc-dispatch' && known?.type !== 'start') return;
      const list = state.results.get(info.callId) ?? [];
      const entry = { seq: event.seq, type, info, event };
      list.push(entry);
      remember(state.results, info.callId, list);
      if (info.continued === true) {
        if (known !== undefined && known.questionDigest !== undefined) {
          const expectedType = known.type === 'start' ? 'tool/ptc-dispatch' : 'tool/result';
          if (expectedType === type) {
            remember(state.continued, info.callId, {
              callId: info.callId, seq: event.seq, resultSeq: event.seq, type,
              callType: known.type, callSeq: known.seq, questionDigest: known.questionDigest,
              questions: known.questions,
            });
          }
        }
        return;
      }
      if (known !== undefined) state.continued.delete(info.callId);
      return;
    }
  }

  function cancelPending(state, messageId, gap) {
    const pending = state.pendingReplies.get(messageId);
    if (pending === undefined) return;
    state.pendingReplies.delete(messageId);
    if (pending.canonicalPublished === true) {
      revokePublished(state.sessionId, 'late-reply', pending.callId);
    }
    if (pending.turnSeen === true && gap !== undefined) {
      // 已登记过的答复被撤回/替换时撤销旧资格并登记缺口。
      publishGap(state.sessionId, { kind: 'late-reply', callId: pending.callId, seq: pending.turnSeq ?? pending.enqueueSeq, answerSeq: pending.turnSeq ?? pending.enqueueSeq, messageId }, gap);
    }
  }

  /** 从已记录的执行 token 记录中核对 PTC 父执行。 */
  function parentExecutionOf(child) {
    const parentToken = child?.parentToken ?? child?.parent?.token;
    if (parentToken === undefined) return undefined;
    const parent = executions.get(parentToken);
    if (parent === undefined) return undefined;
    return parent;
  }

  function invocationFor(exec, request, result) {
    const issues = [];
    if (exec === undefined || exec === null) return { issues: ['no-execution'] };
    if (exec.name !== ASK) return { issues: ['not-ask'] };
    if (exec.sessionId === undefined) return { issues: ['no-session'] };
    if (result === null || result === undefined || typeof result !== 'object' || !Array.isArray(result.answers)) {
      return { issues: ['answer-shape'] };
    }
    const toolQuestions = toolQuestionsOf(exec.arguments);
    if (toolQuestions === undefined) issues.push('question-conversion');
    const requested = serviceQuestionsOf(request?.questions);
    if (requested === undefined) issues.push('question-conversion');
    if (toolQuestions !== undefined && requested !== undefined && !sameQuestions(toolQuestions, requested)) issues.push('question-conversion');
    const waitCallId = request?.wait?.callId;
    if (waitCallId !== undefined && waitCallId !== exec.callId) issues.push('request-call-mismatch');
    if (request?.agent !== undefined && request.agent !== exec.agent) issues.push('agent-mismatch');
    if (!isLiveAgent(exec.agent)) issues.push('agent-not-live');
    if (exec.sessionId !== exec.agent?.session?.id) issues.push('session-mismatch');
    if (request?.agent !== undefined && request.agent?.session !== exec.agent?.session) issues.push('session-mismatch');
    const answers = normalizeAnswers(result.answers);
    if (result?.pending === true) issues.push('answer-pending');
    if (result?.message !== undefined) issues.push('answer-repair');
    if (answers === undefined) issues.push('answer-shape');
    else if (!answersMatchQuestions(answers, requested ?? toolQuestions ?? [])) issues.push('answers-mismatch');
    else if (!positiveAnswers(answers)) issues.push('answers-empty');
    const answersElement = normalizeAnswers(result.answers);
    return {
      exec,
      token: exec.token,
      callId: exec.callId,
      sessionId: exec.sessionId,
      agent: exec.agent,
      session: exec.agent?.session,
      requestQuestions: requested,
      toolQuestions,
      answers: answersElement,
      issues,
    };
  }

  function onUserQuestionRequest(request, next) {
    const exec = executionAl.getStore();
    let value;
    let error;
    let threw = false;
    try {
      value = next();
      if (value !== null && typeof value === 'object' && typeof value.then === 'function') {
        return value.then(
          (resolved) => {
            recordRequestObservation(exec, request, resolved, false);
            return resolved;
          },
          (failure) => {
            recordRequestObservation(exec, request, undefined, true, failure);
            throw failure;
          },
        );
      }
    } catch (failure) {
      error = failure;
      threw = true;
    }
    if (threw) {
      recordRequestObservation(exec, request, undefined, true, error);
      throw error;
    }
    recordRequestObservation(exec, request, value, false);
    return value;
  }

  function recordRequestObservation(exec, request, result, failed) {
    try {
      if (failed) return;
      if (exec === undefined || exec === null || exec.token === undefined) return;
      const full = invocationFor(exec, request, result);
      if (full.exec === undefined || full.token === undefined || full.sessionId === undefined || full.callId === undefined) return;
      const observation = {
        ...full,
        request,
        resultAnswers: normalizeAnswers(result?.answers),
        aborted: request?.signal?.aborted === true || exec?.signal?.aborted === true,
        parentToken: exec.parentToken ?? exec.parent?.token,
        parentPresent: (exec.parentToken ?? exec.parent?.token) !== undefined,
        rootCallId: exec.rootCallId,
        channelInfo: currentForeground(),
        toolResult: undefined,
        createdAt: deps.now?.() ?? Date.now(),
      };
      const key = candidateKey(observation.sessionId, observation.callId, observation.token);
      observation.multipleObservations = candidates.has(key);
      remember(candidates, key, observation);
    } catch { /* 观察失败不影响应答链。 */ }
  }

  function candidateKey(sessionId, callId, token) {
    // 以执行令牌本身作为键：同一次工具调用可能被多个执行尝试复用同一 callId，
    // 不能按令牌的可序列化文本合并观察。
    return token;
  }

  function onExecute(exec, next) {
    try {
      if (exec !== null && typeof exec === 'object') {
        const sessionId = exec.agent?.session?.id;
        const record = {
          token: exec.token,
          callId: exec.callId,
          rootCallId: exec.rootCallId,
          name: exec.name,
          arguments: exec.arguments,
          agent: exec.agent,
          sessionId,
          parentToken: exec.parent?.token,
          parentPresent: exec.parent !== undefined,
          signal: exec.signal,
          startedAt: deps.now?.() ?? Date.now(),
        };
        if (exec.token !== undefined) remember(executions, exec.token, record, MAX_TRACKED);
        if (exec.name === ASK) {
          return executionAl.run(record, () => next());
        }
      }
    } catch { /* 不阻断工具执行。 */ }
    return next();
  }

  function onToolResultObserved(exec, result) {
    try {
      if (exec?.name !== ASK || typeof exec.callId !== 'string') return;
      const sessionId = exec.agent?.session?.id;
      if (typeof sessionId !== 'string') return;
      const key = candidateKey(sessionId, exec.callId, exec.token);
      const candidate = candidates.get(key);
      if (candidate !== undefined) {
        candidate.toolResult = result === null || result === undefined ? undefined : {
          content: result.content,
          isError: result.isError === true,
        };
        candidate.toolResultRepeated = candidate.toolResultSeen === true;
        candidate.toolResultSeen = true;
      }
    } catch { /* 忽略 */ }
  }

  /**
   * 处理前台 `tool/result` / PTC `tool/ptc-dispatch` 的已提交事件。
   */
  function handleCommittedResult(state, session, event) {
    const type = event?.type;
    if (type !== 'tool/result' && type !== 'tool/ptc-dispatch') return;
    const info = pendingPayloadOf(type, event);
    if (info === undefined) return;
    const callId = info.callId;
    const call = matchesCall(state, callId);
    if (call === undefined) {
      // 工具结果存在但没有可配对的询问调用：无法确认来源。
      return;
    }
    if (type === 'tool/result' && call.type === 'start') return;
    if (type === 'tool/ptc-dispatch' && call.type !== 'start') return;
    const positiveResults = (state.results.get(callId) ?? []).filter(entry =>
      entry.type === type && entry.info?.answers !== undefined && positiveAnswers(entry.info.answers));
    if (positiveResults.length > 1 || (positiveResults.length === 1 && positiveResults[0].seq !== event.seq)) {
      revokePublished(state.sessionId, type === 'tool/ptc-dispatch' ? 'ptc-dispatch' : 'foreground', callId);
      const questions = call.questions ?? questionsFromArguments(call.arguments);
      const questionDigest = call.questionDigest ?? (questions !== undefined ? questionDigestOf(questions) : undefined);
      publishGap(state.sessionId, { kind: type === 'tool/ptc-dispatch' ? 'ptc-dispatch' : 'foreground', callId, seq: event.seq, questionSeq: call.seq, questionDigest, answerSeq: event.seq, answerDigest: info.answers === undefined ? undefined : answerDigestOf(info.answers), ...(type === 'tool/result' && typeof event.data?.message?.id === 'string' ? { messageId: event.data.message.id } : {}) }, QUESTION_GAP_REASONS.answerBindingMismatch);
      return;
    }
    const questions = call.questions ?? questionsFromArguments(call.arguments);
    const questionDigest = call.questionDigest ?? (questions !== undefined ? questionDigestOf(questions) : undefined);
    if (info.continued === true || info.failed === true || info.empty === true || info.malformed === true) {
      // 待答、失败、取消、空答复或形态不明都不是已答。
      if (info.continued !== true) revokePublished(state.sessionId, type === 'tool/ptc-dispatch' ? 'ptc-dispatch' : 'foreground', callId);
      return;
    }
    if (!positiveAnswers(info.answers) || !answersMatchQuestions(info.answers, questions ?? [])) {
      revokePublished(state.sessionId, type === 'tool/ptc-dispatch' ? 'ptc-dispatch' : 'foreground', callId);
      return;
    }
    const kind = type === 'tool/ptc-dispatch' ? 'ptc-dispatch' : 'foreground';
    // 查找同一执行对应的请求观察候选；同一调用存在多个观察或同调用多次正向结果都不能凭其中一份升级。
    let found;
    const matched = [];
    for (const candidate of candidates.values()) {
      if (candidate.sessionId !== state.sessionId || candidate.callId !== callId) continue;
      if (type === 'tool/ptc-dispatch') {
        if (call.type !== 'start' || candidate.parentPresent !== true) continue;
      } else if (call.type !== 'call') continue;
      matched.push(candidate);
    }
    if (matched.length === 1) found = matched[0];
    if (found === undefined) {
      revokePublished(state.sessionId, kind, callId);
      publishGap(state.sessionId, { kind, callId, seq: event.seq, questionSeq: call.seq, questionDigest, answerSeq: event.seq, answerDigest: answerDigestOf(info.answers), ...(type === 'tool/result' && typeof event.data?.message?.id === 'string' ? { messageId: event.data.message.id } : {}) }, QUESTION_GAP_REASONS.unverified);
      return;
    }
    candidates.delete(candidateKey(found.sessionId, found.callId, found.token));
    const base = {
      kind, callId, seq: event.seq,
      questionSeq: call.seq, questionDigest,
      answerSeq: event.seq, answerDigest: answerDigestOf(info.answers),
      ...(type === 'tool/result' && typeof event.data?.message?.id === 'string' ? { messageId: event.data.message.id } : {}),
      ...(type === 'tool/result' ? { answerEventSeq: event.seq } : {}),
    };
    const toolResultAnswers = found.toolResultSeen === true ? answersFromContent(found.toolResult?.content) : undefined;
    const issues = [...(found.issues ?? [])];
    if (found.multipleObservations === true) issues.push('multiple-request-observations');
    if (found.toolResultRepeated === true) issues.push('tools-result-replaced');
    if (found.toolResultSeen !== true) issues.push('tools-result-missing');
    if (found.toolResult?.isError === true) issues.push('tools-result-error');
    if (toolResultAnswers?.answers === undefined || stable(toolResultAnswers.answers) !== stable(info.answers)) issues.push('tools-result-mismatch');
    if (found.resultAnswers === undefined || stable(found.resultAnswers) !== stable(info.answers)) issues.push('request-result-mismatch');
    if (found.aborted) issues.push('aborted');
    if (!sameQuestions(found.requestQuestions, questions)) issues.push('question-version');
    if (found.requestQuestions !== undefined && !sameQuestions(found.toolQuestions, found.requestQuestions)) issues.push('question-conversion');
    if (found.answers !== undefined && stable(found.answers) !== stable(info.answers)) issues.push('request-result-mismatch');
    // 已提交调用与事件绑定：调用事件必须在结果之前，且结果携带同一调用。
    if (call.seq >= event.seq) issues.push('call-order');
    if (type === 'tool/result') {
      if (event.data?.error !== undefined || event.data?.message?.isError === true) issues.push('result-error');
      if (event.data?.message?.toolCallId !== callId) issues.push('result-call');
      if (Array.isArray(event.sourceEventSeqs) && !event.sourceEventSeqs.includes(call.seq)) issues.push('call-source');
    } else {
      if (event.data?.isError === true || event.data?.error !== undefined) issues.push('result-error');
      if (event.data?.name !== ASK || event.data?.subCallId !== callId) issues.push('result-call');
      if (call.type !== 'start' || event.data?.rootCallId !== call.rootCallId || event.data?.parentCallId !== call.parentCallId) issues.push('ptc-parent');
      const parent = parentExecutionOf(found.exec);
      if (parent === undefined || parent.callId !== call.parentCallId || parent.rootCallId !== call.rootCallId || parent.sessionId !== state.sessionId || found.parentPresent !== true) issues.push('ptc-parent');
    }
    // 发起请求时的执行必须仍然存活/匹配。
    if (!isLiveAgent(found.agent)) issues.push('agent-not-live');
    if (found.agent?.session?.id !== state.sessionId) issues.push('session-mismatch');
    const currentChannel = currentForeground();
    const channelInfo = issues.length === 0 ? currentChannel : undefined;
    const channelStable = found.channelInfo !== undefined && currentChannel !== undefined
      && found.channelInfo.channel === currentChannel.channel && found.channelInfo.principal === currentChannel.principal;
    if (issues.length === 0 && !channelStable) {
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.channel);
      return;
    }
    if (issues.includes('agent-not-live') || issues.includes('agent-mismatch') || issues.includes('session-mismatch')) {
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.identity);
      return;
    }
    if (issues.includes('question-conversion') || issues.includes('question-version')) {
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.questionVersionMismatch);
      return;
    }
    if (issues.includes('tools-result-missing') || issues.includes('tools-result-mismatch') || issues.includes('tools-result-error')
      || issues.includes('tools-result-replaced') || issues.includes('multiple-request-observations')
      || issues.includes('request-result-mismatch') || issues.includes('result-error') || issues.includes('result-call')
      || issues.includes('answer-pending') || issues.includes('answer-repair')
      || issues.includes('call-source') || issues.includes('call-order') || issues.includes('answers-mismatch') || issues.includes('answer-shape') || issues.includes('answers-empty')) {
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.answerBindingMismatch);
      return;
    }
    if (issues.includes('ptc-parent')) {
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.unverified);
      return;
    }
    if (issues.includes('aborted')) {
      return;
    }
    if (issues.includes('no-execution') || issues.includes('not-ask') || issues.includes('request-call-mismatch') || issues.includes('no-session')) {
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.unverified);
      return;
    }
    if (issues.length > 0) {
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.unverified);
      return;
    }
    if (channelInfo === undefined || typeof channelInfo.channel !== 'string' || channelInfo.principal !== OWNER_PRINCIPAL) {
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.channel);
      return;
    }
    const record = {
      kind, callId, seq: event.seq, verified: true,
      channel: channelInfo.channel, channelVerified: true,
      principal: channelInfo.principal, principalVerified: true,
      sessionAuthority: true,
      questionSeq: call.seq, questionDigest,
      answerSeq: event.seq, answerDigest: answerDigestOf(info.answers),
      ...(type === 'tool/result' && typeof event.data?.message?.id === 'string' ? { messageId: event.data.message.id } : {}),
    };
    if (!publishRecord(state.sessionId, record)) return;
    const sessionTag = index?.tag?.('session', [state.headerKey]);
    persist(index, {
      kind, sessionTag,
      callTag: index?.tag?.('call', [sessionTag, callId]),
      messageTag: record.messageId === undefined ? undefined : index?.tag?.('message', [sessionTag, record.messageId]),
      questionTag: index?.tag?.('question', [sessionTag, questionDigest]),
      answerTag: index?.tag?.('answer', [sessionTag, record.answerDigest]),
      questionSeq: call.seq, answerSeq: event.seq, callType: call.type,
      channel: channelInfo.channel, channelVerified: true,
      principal: channelInfo.principal, principalVerified: true, sessionAuthority: true,
    }, hostVersion);
  }

  function persist(indexHandle, entry, version) {
    try {
      if (indexHandle === null || indexHandle === undefined || typeof indexHandle.append !== 'function') return false;
      const status = indexHandle.status?.();
      if (status?.ok !== true) return false;
      if (entry.sessionTag === undefined) return false;
      return indexHandle.append({
        ...entry,
        rules: RULES_VERSION,
        hostVersion: version,
        createdAt: deps.now?.() ?? Date.now(),
      });
    } catch {
      return false;
    }
  }

  function handleInboxSplice(state, session, event) {
    let applied;
    try {
      applied = applySpliceInStateAndNotify(state, event);
    } catch {
      return;
    }
    if (applied === undefined) return;
    const requestStore = requestAl.getStore();
    if (requestStore === undefined || requestStore.active !== true) return;
    // 只接受这次 HTTP 请求内、单条新增的 user-question-reply。
    if (applied.inserted.length !== 1) {
      requestStore.ambiguous = true;
      cancelRequestPending(requestStore, QUESTION_GAP_REASONS.answerBindingMismatch);
      return;
    }
    const message = applied.inserted[0].message;
    const source = message?.source;
    if (source?.kind !== 'user-question-reply' || typeof source.callId !== 'string' || typeof message?.id !== 'string') {
      return;
    }
    if (requestStore.reply !== undefined || requestStore.ambiguous === true) {
      requestStore.ambiguous = true;
      cancelRequestPending(requestStore, QUESTION_GAP_REASONS.answerBindingMismatch);
      return;
    }
    const callId = source.callId;
    const call = matchesCall(state, callId);
    const questions = call?.questions ?? questionsFromArguments(call?.arguments);
    const questionDigest = call?.questionDigest ?? (questions !== undefined ? questionDigestOf(questions) : undefined);
    const payload = parseRaw(textOf(message.content));
    const answers = normalizeAnswers(payload?.answers);
    const base = {
      kind: 'late-reply', callId, seq: event.seq,
      questionSeq: call?.seq, questionDigest, answerSeq: event.seq,
      answerDigest: answers === undefined ? undefined : answerDigestOf(answers), messageId: message.id,
    };
    if (call === undefined || questionDigest === undefined || payload === undefined || answers === undefined) {
      requestStore.ambiguous = true;
      cancelRequestPending(requestStore, QUESTION_GAP_REASONS.answerBindingMismatch);
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.answerBindingMismatch);
      return;
    }
    if (payload.callId !== callId || payload.pending === true || payload.message !== undefined
      || (payload.kind !== undefined && payload.kind !== 'answer_to_pending_question')
      || (payload.tool !== undefined && payload.tool !== 'ask_user_question')) {
      requestStore.ambiguous = true;
      cancelRequestPending(requestStore, QUESTION_GAP_REASONS.answerBindingMismatch);
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.answerBindingMismatch);
      return;
    }
    const payloadQuestions = serviceQuestionsOf(payload.questions);
    if (payloadQuestions === undefined || !sameQuestions(payloadQuestions, questions)
      || questionDigestOf(payloadQuestions) !== questionDigest || !positiveAnswers(answers)
      || !answersMatchQuestions(answers, questions ?? [])) {
      requestStore.ambiguous = true;
      cancelRequestPending(requestStore, QUESTION_GAP_REASONS.answerBindingMismatch);
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.answerBindingMismatch);
      return;
    }
    // 事件与位置：第次入队的原待答结果必须在入队前已存在，且类型匹配。
    const continued = state.continued.get(callId);
    if (continued === undefined || continued.questionDigest !== questionDigest || continued.seq >= event.seq
      || continued.callSeq !== call.seq || continued.type !== (call.type === 'start' ? 'tool/ptc-dispatch' : 'tool/result')) {
      requestStore.ambiguous = true;
      cancelRequestPending(requestStore, QUESTION_GAP_REASONS.questionUnavailable);
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.questionUnavailable);
      return;
    }
    if (state.pendingReplies.has(message.id) || [...state.pendingReplies.values()].some(pending => pending.callId === callId)) {
      requestStore.ambiguous = true;
      cancelRequestPending(requestStore, QUESTION_GAP_REASONS.answerBindingMismatch);
      publishGap(state.sessionId, base, QUESTION_GAP_REASONS.answerBindingMismatch);
      return;
    }
    const channelInfo = requestStore.channelInfo ?? currentLateReply();
    const pending = {
      sessionId: state.sessionId,
      headerKey: state.headerKey,
      callId,
      callType: call.type,
      callSeq: call.seq,
      questionDigest,
      answerDigest: base.answerDigest,
      enqueueSeq: event.seq,
      messageId: message.id,
      messageFingerprint: messageFingerprint(message),
      channelInfo,
      turnSeen: false,
      canonicalPublished: false,
      requestStore,
    };
    state.pendingReplies.set(message.id, pending);
    requestStore.reply = pending;
    if (requestStore.answerCount === undefined) requestStore.answerCount = 0;
    requestStore.answerCount += 1;
    if (channelInfo !== undefined && channelInfo.principal === OWNER_PRINCIPAL) {
      const sessionTag = index?.tag?.('session', [state.headerKey]);
      persist(index, {
        kind: 'late-enqueue',
        sessionTag,
        callTag: index?.tag?.('call', [sessionTag, callId]),
        messageTag: index?.tag?.('message', [sessionTag, message.id]),
        questionTag: index?.tag?.('question', [sessionTag, questionDigest]),
        answerTag: index?.tag?.('answer', [sessionTag, pending.answerDigest]),
        questionSeq: call.seq, enqueueSeq: event.seq, callType: call.type,
        channel: channelInfo.channel, channelVerified: true,
        principal: channelInfo.principal, principalVerified: true, sessionAuthority: true,
      }, hostVersion);
    }
  }

  function applySpliceInStateAndNotify(state, event) {
    const splice = spliceOf(event);
    if (splice === undefined) return undefined;
    const queues = queueStateOf(state);
    const queue = queues[splice.target];
    if (splice.start > queue.length || splice.start + splice.removedCount > queue.length) return undefined;
    const removed = queue.splice(splice.start, splice.removedCount, ...splice.inserted.map(messageEntryOf));
    const applied = {
      removed,
      inserted: splice.inserted.map((message, index) => ({ ...messageEntryOf(message), message, meta: message?.source })),
      splice,
    };
    const removedIds = new Set(removed.map(item => item.id));
    const insertedIds = new Set(applied.inserted.map(item => item.id));
    for (const [messageId, pending] of [...state.pendingReplies.entries()]) {
      let invalid = false;
      if (removedIds.has(messageId) && !insertedIds.has(messageId) && splice.outcome === 'canceled') invalid = true;
      for (const inserted of applied.inserted) {
        if (inserted.id === messageId && inserted.fingerprint !== pending.messageFingerprint) invalid = true;
        if (inserted.id !== messageId && inserted.message?.source?.kind === 'user-question-reply'
          && inserted.message.source.callId === pending.callId) invalid = true;
      }
      if (invalid) cancelPending(state, messageId, QUESTION_GAP_REASONS.answerBindingMismatch);
    }
    return applied;
  }

  function cancelRequestPending(requestStore, gap) {
    const pending = requestStore.reply;
    if (pending === undefined) return;
    const state = states.get(pending.sessionId);
    if (state !== undefined) cancelPending(state, pending.messageId, gap);
    else requestStore.reply = undefined;
    requestStore.reply = undefined;
  }

  function handleUserMessageReply(state, session, event) {
    const message = messageOf(event);
    const source = message?.source;
    if (source?.kind !== 'user-question-reply' || typeof source.callId !== 'string') return;
    const callId = source.callId;
    const messageId = typeof message?.id === 'string' ? message.id : undefined;
    const payload = parseRaw(textOf(message?.content));
    const answers = normalizeAnswers(payload?.answers);
    const call = matchesCall(state, callId);
    const questionDigest = call?.questionDigest ?? (call?.questions !== undefined ? questionDigestOf(call.questions) : undefined);
    const base = {
      kind: 'late-reply', callId, seq: event.seq, questionSeq: call?.seq, questionDigest,
      answerSeq: event.seq, ...(messageId === undefined ? {} : { messageId }),
      ...(answers === undefined ? {} : { answerDigest: answerDigestOf(answers) }),
    };
    if (payload === undefined || answers === undefined || !positiveAnswers(answers)) {
      return;
    }
    if (messageId !== undefined) {
      const existingTurn = state.replyTurns.get(callId);
      if (existingTurn !== undefined && existingTurn !== messageId) {
        revokePublished(state.sessionId, 'late-reply', callId);
        publishGap(state.sessionId, base, QUESTION_GAP_REASONS.answerBindingMismatch);
        return;
      }
      const pending = state.pendingReplies.get(messageId);
      if (pending === undefined) {
        // 没有观察过这次投递（旧答复、插件启动前入队或另一个入口）：保留结果并登记缺口。
        if (!state.published.has(publishedKey('late-reply', callId))) publishGap(state.sessionId, base, QUESTION_GAP_REASONS.unverified);
        if (messageId !== undefined) state.replyTurns.set(callId, messageId);
        return;
      }
      state.pendingReplies.delete(messageId);
      pending.turnSeen = true;
      pending.turnSeq = event.seq;
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') {
        publishGap(state.sessionId, base, QUESTION_GAP_REASONS.unconsumed);
        return;
      }
      const payloadCallId = payload.callId;
      const payloadQuestions = serviceQuestionsOf(payload.questions);
      const problems = [];
      if (messageId !== pending.messageId) problems.push('message');
      if (messageFingerprint(message) !== pending.messageFingerprint) problems.push('message-content');
      if (payloadCallId !== callId || source.callId !== callId) problems.push('call');
      if (payload.pending === true || payload.message !== undefined) problems.push('binding');
      if (payloadQuestions === undefined || !sameQuestions(payloadQuestions, call?.questions) || questionDigestOf(payloadQuestions) !== pending.questionDigest) problems.push('question');
      if (payloadQuestions !== undefined && !positiveAnswers(answers)) problems.push('empty');
      if (answers !== undefined && answerDigestOf(answers) !== pending.answerDigest) problems.push('answer');
      if (answers === undefined || !answersMatchQuestions(answers, call?.questions ?? [])) problems.push('answers');
      if (state.continued.get(callId)?.questionDigest !== pending.questionDigest) problems.push('continuation');
      if (problems.length > 0) {
        publishGap(state.sessionId, base, QUESTION_GAP_REASONS.answerBindingMismatch);
        return;
      }
      const channelInfo = currentLateReply() ?? pending.channelInfo;
      const currentValid = channelInfo !== undefined && channelInfo.channel === pending.channelInfo?.channel
        && channelInfo.principal === OWNER_PRINCIPAL && pending.channelInfo?.principal === OWNER_PRINCIPAL;
      if (!currentValid) {
        publishGap(state.sessionId, base, QUESTION_GAP_REASONS.channel);
        return;
      }
      const record = {
        kind: 'late-reply', callId, seq: event.seq, verified: true,
        channel: pending.channelInfo.channel, channelVerified: true,
        principal: pending.channelInfo.principal, principalVerified: true,
        sessionAuthority: true,
        questionSeq: pending.callSeq, questionDigest: pending.questionDigest,
        answerSeq: event.seq, messageId, answerDigest: pending.answerDigest,
        consumedTurn: true,
      };
      if (!publishRecord(state.sessionId, record)) return;
      pending.canonicalPublished = true;
      state.replyTurns.set(callId, messageId);
      const sessionTag = index?.tag?.('session', [state.headerKey]);
      persist(index, {
        kind: 'late-reply',
        sessionTag,
        callTag: index?.tag?.('call', [sessionTag, callId]),
        messageTag: index?.tag?.('message', [sessionTag, messageId]),
        questionTag: index?.tag?.('question', [sessionTag, pending.questionDigest]),
        answerTag: index?.tag?.('answer', [sessionTag, pending.answerDigest]),
        questionSeq: pending.callSeq, enqueueSeq: pending.enqueueSeq, answerSeq: event.seq, seq: event.seq,
        callType: pending.callType,
        channel: pending.channelInfo.channel, channelVerified: true,
        principal: pending.channelInfo.principal, principalVerified: true, sessionAuthority: true,
      }, hostVersion);
      return;
    }
  }

  function onSessionEvent(session, event) {
    try {
      if (session === null || session === undefined || event === null || event === undefined) return;
      if (!accepting()) return;
      if (!inScope(session)) {
        revokeSession(session.id);
        intake()?.revokeSessionQualifications?.(session.id);
        states.delete(session.id);
        return;
      }
      const state = stateOf(session);
      if (state === undefined) return;
      observeEventForTracking(state, session, event);
      if (event.type === 'agent/inbox/spliced') handleInboxSplice(state, session, event);
      if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') handleCommittedResult(state, session, event);
      if (event.type === 'user/message') handleUserMessageReply(state, session, event);
    } catch {
      // 观察失败不影响会话与审批；缺失的资格按未核实处理。
    }
  }

  function onConnectionRequest(req, res, next) {
    let pathname;
    try {
      const url = typeof req?.url === 'string' ? req.url : '';
      if (req?.method !== 'POST') return next();
      pathname = new URL(url, 'http://localhost').pathname;
    } catch {
      return next();
    }
    if (pathname !== '/api/userQuestions/answer') return next();
    const channelInfo = currentLateReply();
    const store = { active: true, channelInfo, reply: undefined, answerCount: 0, ambiguous: false };
    activeRequests.add(store);
    let chained;
    try {
      chained = requestAl.run(store, () => next());
    } catch (error) {
      store.active = false;
      activeRequests.delete(store);
      throw error;
    }
    const finish = () => {
      store.active = false;
      activeRequests.delete(store);
    };
    if (chained !== null && chained !== undefined && typeof chained.then === 'function') {
      // 请求处理器返回的 Promise 结束即撤销观察；异步继承的旧上下文持有 store，但 active=false 使其失效。
      return chained.then(
        (value) => { finish(); return value; },
        (error) => { finish(); throw error; },
      );
    }
    finish();
    return chained;
  }

  function onSessionDisposed(session) {
    try {
      if (typeof session?.id !== 'string') return;
      revokeSession(session.id);
      intake()?.revokeSessionQualifications?.(session.id);
      states.delete(session.id);
    } catch { /* 忽略 */ }
  }

  function onAgentDisposed(payload) {
    try {
      const agent = payload?.agent ?? payload;
      const sessionId = agent?.session?.id;
      if (typeof sessionId !== 'string') return;
      const state = states.get(sessionId);
      if (state === undefined) return;
      for (const messageId of [...state.pendingReplies.keys()]) cancelPending(state, messageId, undefined);
      state.queues = { 'next-turn': [], 'next-step': [] };
    } catch { /* 忽略 */ }
  }

  function dispose() {
    try {
      for (const sessionId of [...states.keys()]) {
        revokeSession(sessionId);
        intake()?.revokeSessionQualifications?.(sessionId);
      }
      states.clear();
      executions.clear();
      candidates.clear();
      activeRequests.clear();
      index?.close?.();
    } catch { /* 忽略 */ }
  }

  // ── 批准前恢复：从持久索引与原始事件重建 ──────────────────────────────────

  async function observeForRecovery(query, sessionId, cut, signal) {
    if (query === null || query === undefined || typeof query.observeSession !== 'function') return undefined;
    let observation;
    let timer;
    try {
      observation = await Promise.race([
        query.observeSession(sessionId, { projectionMode: 'all', signal }),
        new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), OBSERVE_TIMEOUT_MS); }),
      ]);
    } catch {
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (observation === undefined || observation === null) return undefined;
    const header = observation.header;
    if (header?.id !== undefined && header.id !== sessionId) {
      try { observation[Symbol.dispose]?.(); } catch { /* 忽略 */ }
      return undefined;
    }
    try {
      let events = [];
      if (Array.isArray(observation.events)) {
        events = observation.events.slice();
      } else if (typeof observation.data?.readEvents === 'function') {
        const end = Math.min(
          cut + 1,
          (Number.isSafeInteger(observation.cursor) ? observation.cursor : cut) + 1,
          Number.isSafeInteger(observation.persistedEventCount) ? observation.persistedEventCount : cut + 1,
        );
        if (end > 0) {
          for (let from = 0; from < end; from += 20000) {
            const to = Math.min(end, from + 20000);
            const batch = await observation.data.readEvents(from, to);
            if (Array.isArray(batch)) events.push(...batch.filter(event => event && Number.isSafeInteger(event.seq) && event.seq >= from && event.seq < to));
          }
        }
      }
      events = events.filter(event => event && Number.isSafeInteger(event.seq) && event.seq <= cut)
        .sort((a, b) => a.seq - b.seq);
      return {
        header: header ?? { id: sessionId },
        events,
        projection: observation.projections,
        cursor: observation.cursor,
        inheritedEventCount: observation.inheritedEventCount ?? observation.data?.inheritedEventCount,
      };
    } catch {
      return undefined;
    } finally {
      try { observation[Symbol.dispose]?.(); } catch { /* 忽略 */ }
    }
  }

  function sessionRecordsToCheck(intakeSnapshot, req) {
    const list = [];
    const seen = new Set();
    const add = (id, cut, header) => {
      if (typeof id !== 'string' || id.length === 0 || seen.has(id)) return;
      seen.add(id);
      list.push({ sessionId: id, cut, header });
    };
    const currentHeader = req?.agent?.session?.header;
    add(intakeSnapshot.sessionId, intakeSnapshot.throughSeq, currentHeader);
    for (const ancestor of intakeSnapshot.ancestors ?? []) add(ancestor.sessionId, ancestor.throughSeq, ancestor.header);
    if (intakeSnapshot.root !== undefined) add(intakeSnapshot.root.sessionId, intakeSnapshot.root.throughSeq, intakeSnapshot.root.header);
    return list;
  }

  function tagsFor(indexHandle, sessionTag, value) {
    return indexHandle.tag('call', [sessionTag, value]);
  }

  function findCallByTag(events, indexHandle, sessionTag, callTag, callType) {
    const calls = [];
    for (const event of events) {
      if (callTypeOf(event) !== callType) continue;
      const callId = callIdOfEvent(event);
      if (typeof callId !== 'string' || event.data?.name !== ASK) continue;
      if (tagsFor(indexHandle, sessionTag, callId) !== callTag) continue;
      const questions = toolQuestionsOf(event.data?.arguments) ?? questionsFromArguments(event.data?.arguments);
      if (questions === undefined) return undefined;
      calls.push({ event, callId, questions, questionDigest: questionDigestOf(questions), type: callType });
    }
    return calls.length === 1 ? calls[0] : undefined;
  }

  function pendingSourceEvent(events, call, indexHandle, sessionTag, callTag, beforeSeq) {
    for (const event of events) {
      if (event.seq >= beforeSeq) break;
      if (event.type !== (call.type === 'start' ? 'tool/ptc-dispatch' : 'tool/result')) continue;
      const info = pendingPayloadOf(event.type, event);
      if (info === undefined || info.callId !== call.callId) continue;
      if (event.type === 'tool/result') {
        const message = event.data?.message;
        if (message?.toolCallId !== call.callId) continue;
        if (tagsFor(indexHandle, sessionTag, message.toolCallId) !== callTag) continue;
        if (info.continued === true) return { event, continued: true, repair: info.repair === true };
        if (info.answers !== undefined || info.failed === true || info.empty === true) return { event, conflicting: true };
      } else {
        if (event.data?.name !== ASK || event.data?.subCallId !== call.callId) continue;
        if (tagsFor(indexHandle, sessionTag, event.data.subCallId) !== callTag) continue;
        if (info.continued === true) return { event, continued: true };
        if (info.answers !== undefined || info.failed === true || info.empty === true) return { event, conflicting: true };
      }
    }
    return undefined;
  }

  function messagesFromEnqueueEvent(event, expectedCallId) {
    if (event?.type !== 'agent/inbox/spliced') return undefined;
    const splice = spliceOf(event);
    if (splice === undefined) return undefined;
    if (splice.inserted.length !== 1) return undefined;
    const message = splice.inserted[0];
    if (message?.source?.kind !== 'user-question-reply' || message.source.callId !== expectedCallId) return undefined;
    const payload = parseRaw(textOf(message.content));
    if (payload === undefined || payload.callId !== expectedCallId) return undefined;
    if (payload.pending === true || payload.message !== undefined) return undefined;
    if (payload.kind !== undefined && payload.kind !== 'answer_to_pending_question') return undefined;
    if (payload.tool !== undefined && payload.tool !== 'ask_user_question') return undefined;
    const questions = serviceQuestionsOf(payload.questions);
    const answers = normalizeAnswers(payload.answers);
    if (questions === undefined || answers === undefined) return undefined;
    if (!positiveAnswers(answers) || !answersMatchQuestions(answers, questions)) return undefined;
    return { message, payload, questions, answers, questionDigest: questionDigestOf(questions), answerDigest: answerDigestOf(answers) };
  }

  function queueCheck(events, enqueueSeq, turnSeq, messageId, fingerprint) {
    let claimed = false;
    let revoked = false;
    const queues = { 'next-turn': [], 'next-step': [] };
    for (const event of events) {
      if (event.seq >= turnSeq) break;
      if (event.type !== 'agent/inbox/spliced') continue;
      const splice = spliceOf(event);
      if (splice === undefined) continue;
      const queue = queues[splice.target];
      if (splice.start > queue.length || splice.start + splice.removedCount > queue.length) return { claimed: false, revoked: true };
      const removed = queue.splice(splice.start, splice.removedCount, ...splice.inserted.map(messageEntryOf));
      for (const entry of removed) {
        if (entry.id !== messageId) continue;
        if (entry.fingerprint !== fingerprint) { revoked = true; continue; }
        if (splice.outcome === 'canceled') {
          const reinsertSame = splice.inserted.some(message => message?.id === messageId && messageFingerprint(message) === fingerprint);
          if (reinsertSame) claimed = false;
          else if (event.seq > enqueueSeq) revoked = true;
        } else if (event.seq > enqueueSeq || event.seq === enqueueSeq) {
          claimed = true;
        }
      }
      for (const message of splice.inserted) {
        if (message?.id !== messageId) continue;
        if (messageFingerprint(message) !== fingerprint) { revoked = true; continue; }
        if (event.seq === enqueueSeq) {
          // 入队事件本身必须确实把这份答复插进队列。
          claimed = false;
        }
      }
      if (event.seq === enqueueSeq) {
        if (!splice.inserted.some(message => message?.id === messageId && messageFingerprint(message) === fingerprint)) revoked = true;
      }
    }
    if (queues['next-turn'].some(entry => entry.id === messageId) || queues['next-step'].some(entry => entry.id === messageId)) {
      // 进入 user/message 时队列里不应还留着同一份答复。
      revoked = true;
    }
    return { claimed, revoked };
  }

  function otherReplyForCall(events, callId, messageId, beforeSeq) {
    for (const event of events) {
      if (event.seq > beforeSeq) break;
      const message = event.type === 'user/message' ? messageOf(event) : undefined;
      if (message?.source?.kind === 'user-question-reply' && message.source.callId === callId && message.id !== messageId) return true;
      if (event.type === 'agent/inbox/spliced') {
        const splice = spliceOf(event);
        for (const inserted of splice?.inserted ?? []) {
          if (inserted?.source?.kind === 'user-question-reply' && inserted.source.callId === callId && inserted.id !== messageId) return true;
        }
      }
    }
    return false;
  }

  function verifyReplyEvent(events, call, indexHandle, sessionTag, entry, messageId, enqueueMessage) {
    const matches = [];
    for (const event of events) {
      if (event.type !== 'user/message') continue;
      const message = messageOf(event);
      if (message?.id !== messageId) continue;
      if (message.source?.kind !== 'user-question-reply' || message.source.callId !== call.callId) continue;
      matches.push({ event, message });
    }
    if (matches.length !== 1) return undefined;
    const { event, message } = matches[0];
    if (event.seq <= entry.enqueueSeq) return undefined;
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return undefined;
    if (messageFingerprint(message) !== messageFingerprint(enqueueMessage)) return undefined;
    if (otherReplyForCall(events, call.callId, messageId, Number.MAX_SAFE_INTEGER)) return undefined;
    const qc = queueCheck(events, entry.enqueueSeq, event.seq, messageId, messageFingerprint(enqueueMessage));
    if (!qc.claimed || qc.revoked) return undefined;
    const payload = parseRaw(textOf(message.content));
    if (payload === undefined || payload.callId !== call.callId) return undefined;
    if (payload.pending === true || payload.message !== undefined) return undefined;
    if (payload.kind !== undefined && payload.kind !== 'answer_to_pending_question') return undefined;
    if (payload.tool !== undefined && payload.tool !== 'ask_user_question') return undefined;
    const questions = serviceQuestionsOf(payload.questions);
    const answers = normalizeAnswers(payload.answers);
    if (questions === undefined || answers === undefined || !positiveAnswers(answers)) return undefined;
    if (!sameQuestions(questions, call.questions) || questionDigestOf(questions) !== call.questionDigest) return undefined;
    if (indexHandle.tag('answer', [sessionTag, answerDigestOf(answers)]) !== entry.answerTag) return undefined;
    if (!answersMatchQuestions(answers, call.questions)) return undefined;
    if (indexHandle.tag('message', [sessionTag, message.id]) !== entry.messageTag) return undefined;
    return { event, message, questions, answers, questionDigest: call.questionDigest, answerDigest: answerDigestOf(answers) };
  }

  function recoverSession(indexHandle, sessionTarget, entries, facts) {
    const events = sessionTarget.events;
    const sessionTag = indexHandle.tag('session', [sessionIdentityKey(sessionTarget.header)]);
    if (typeof sessionTag !== 'string') return { records: [], gaps: [] };
    const scoped = entries.filter(entry => entry.sessionTag === sessionTag
      && entry.rules === RULES_VERSION && entry.hostVersion === hostVersion);
    if (scoped.length === 0) return { records: [], gaps: [] };
    const records = [];
    const gaps = [];
    const addRecord = (record) => records.push(record);
    const addGap = (base, gap) => gaps.push({ ...base, verified: false, gap });
    const channelOk = (entry, expectedChannel) => entry.channelVerified === true
      && entry.principal === OWNER_PRINCIPAL && entry.principalVerified === true
      && entry.channel === expectedChannel && channelStillValid({ channel: entry.channel, channelVerified: true }, facts);

    for (const entry of scoped) {
      try {
        if (entry.kind === 'foreground' || entry.kind === 'ptc-dispatch') {
          const callType = entry.kind === 'ptc-dispatch' ? 'start' : 'call';
          const call = findCallByTag(events, indexHandle, sessionTag, entry.callTag, callType);
          if (call === undefined || call.event.seq !== entry.questionSeq) continue;
          if (indexHandle.tag('question', [sessionTag, call.questionDigest]) !== entry.questionTag) continue;
          if (call.type === 'call') {
            const answerEvents = events.filter(event => event.type === 'tool/result' && event.seq === entry.answerSeq);
            if (answerEvents.length !== 1) continue;
            const event = answerEvents[0];
            const message = event.data?.message;
            if (message?.toolCallId !== call.callId || message?.isError === true || event.data?.error !== undefined) continue;
            if (tagsFor(indexHandle, sessionTag, message.toolCallId) !== entry.callTag) continue;
            if (typeof message?.id === 'string' && indexHandle.tag('message', [sessionTag, message.id]) !== entry.messageTag) continue;
            if (Array.isArray(event.sourceEventSeqs) && !event.sourceEventSeqs.includes(call.event.seq)) continue;
            const info = pendingPayloadOf('tool/result', event);
            if (info?.answers === undefined || !positiveAnswers(info.answers) || !answersMatchQuestions(info.answers, call.questions)) continue;
            if (indexHandle.tag('answer', [sessionTag, answerDigestOf(info.answers)]) !== entry.answerTag) continue;
            const other = events.some(item => item.type === 'tool/result' && item.seq !== event.seq
              && item.data?.message?.toolCallId === call.callId && tagsFor(indexHandle, sessionTag, call.callId) === entry.callTag);
            if (other) continue;
            if (!channelOk(entry, FOREGROUND_CHANNEL)) { addGap({ kind: 'foreground', callId: call.callId, seq: event.seq, questionSeq: call.event.seq, answerSeq: event.seq, ...(typeof message?.id === 'string' ? { messageId: message.id } : {}) }, QUESTION_GAP_REASONS.channel); continue; }
            addRecord({
              kind: 'foreground', callId: call.callId, seq: event.seq, verified: true,
              channel: FOREGROUND_CHANNEL, channelVerified: true,
              principal: OWNER_PRINCIPAL, principalVerified: true, sessionAuthority: true,
              questionSeq: call.event.seq, questionDigest: call.questionDigest,
              answerSeq: event.seq, answerDigest: answerDigestOf(info.answers),
              ...(typeof message?.id === 'string' ? { messageId: message.id } : {}),
            });
          } else {
            const start = call;
            const parentEvents = events.filter(event => event.type === 'tool/call'
              && event.data?.callId === start.event.data?.parentCallId
              && event.seq < start.event.seq && event.data?.name !== ASK);
            if (parentEvents.length !== 1) continue;
            if (start.event.data?.rootCallId !== undefined && parentEvents[0].data?.rootCallId !== undefined
              && start.event.data.rootCallId !== parentEvents[0].data.rootCallId) continue;
            const dispatchEvents = events.filter(event => event.type === 'tool/ptc-dispatch' && event.seq === entry.answerSeq);
            if (dispatchEvents.length !== 1) continue;
            const event = dispatchEvents[0];
            if (event.data?.name !== ASK || event.data?.subCallId !== call.callId) continue;
            if (event.data?.isError === true || event.data?.error !== undefined) continue;
            if (event.data?.parentCallId !== start.event.data?.parentCallId || event.data?.rootCallId !== start.event.data?.rootCallId) continue;
            if (indexHandle.tag('call', [sessionTag, event.data.subCallId]) !== entry.callTag) continue;
            const info = pendingPayloadOf('tool/ptc-dispatch', event);
            if (info?.answers === undefined || !positiveAnswers(info.answers) || !answersMatchQuestions(info.answers, call.questions)) continue;
            if (indexHandle.tag('answer', [sessionTag, answerDigestOf(info.answers)]) !== entry.answerTag) continue;
            if (!channelOk(entry, FOREGROUND_CHANNEL)) { addGap({ kind: 'ptc-dispatch', callId: call.callId, seq: event.seq, questionSeq: start.event.seq, answerSeq: event.seq }, QUESTION_GAP_REASONS.channel); continue; }
            addRecord({
              kind: 'ptc-dispatch', callId: call.callId, seq: event.seq, verified: true,
              channel: FOREGROUND_CHANNEL, channelVerified: true,
              principal: OWNER_PRINCIPAL, principalVerified: true, sessionAuthority: true,
              questionSeq: start.event.seq, questionDigest: call.questionDigest,
              answerSeq: event.seq, answerDigest: answerDigestOf(info.answers),
            });
          }
          continue;
        }
        if (entry.kind === 'late-enqueue' || entry.kind === 'late-reply') {
          if (entry.kind === 'late-enqueue' && scoped.some(other => other.kind === 'late-reply'
            && other.callTag === entry.callTag && other.messageTag === entry.messageTag
            && other.questionSeq === entry.questionSeq)) continue;
          const callType = entry.callType === 'start' ? 'start' : 'call';
          const call = findCallByTag(events, indexHandle, sessionTag, entry.callTag, callType);
          if (call === undefined || call.event.seq !== entry.questionSeq) continue;
          if (indexHandle.tag('question', [sessionTag, call.questionDigest]) !== entry.questionTag) continue;
          const enqueueSeq = entry.kind === 'late-enqueue' ? entry.enqueueSeq : entry.enqueueSeq ?? entry.seq;
          if (!Number.isSafeInteger(enqueueSeq)) continue;
          const pendingSource = pendingSourceEvent(events, call, indexHandle, sessionTag, entry.callTag, enqueueSeq);
          if (pendingSource === undefined || pendingSource.continued !== true || pendingSource.conflicting === true) continue;
          const enqueueEvent = events.find(event => event.type === 'agent/inbox/spliced' && event.seq === enqueueSeq);
          if (enqueueEvent === undefined) continue;
          const enqueued = messagesFromEnqueueEvent(enqueueEvent, call.callId);
          if (enqueued === undefined) continue;
          if (!sameQuestions(enqueued.questions, call.questions) || enqueued.questionDigest !== call.questionDigest) continue;
          if (indexHandle.tag('message', [sessionTag, enqueued.message.id]) !== entry.messageTag) continue;
          if (indexHandle.tag('answer', [sessionTag, enqueued.answerDigest]) !== entry.answerTag) continue;
          if (otherReplyForCall(events, call.callId, enqueued.message.id, Number.MAX_SAFE_INTEGER)) continue;
          const verified = verifyReplyEvent(events, call, indexHandle, sessionTag, {
            enqueueSeq, messageTag: entry.messageTag, answerTag: entry.answerTag,
          }, enqueued.message.id, enqueued.message);
          if (verified === undefined) continue;
          if (!channelOk(entry, LATE_REPLY_CHANNEL)) {
            addGap({ kind: 'late-reply', callId: call.callId, seq: verified.event.seq, questionSeq: call.event.seq, answerSeq: verified.event.seq, messageId: enqueued.message.id }, QUESTION_GAP_REASONS.channel);
            continue;
          }
          addRecord({
            kind: 'late-reply', callId: call.callId, seq: verified.event.seq, verified: true,
            channel: LATE_REPLY_CHANNEL, channelVerified: true,
            principal: OWNER_PRINCIPAL, principalVerified: true, sessionAuthority: true,
            questionSeq: call.event.seq, questionDigest: call.questionDigest,
            answerSeq: verified.event.seq, messageId: enqueued.message.id, answerDigest: verified.answerDigest,
            consumedTurn: true,
          });
          if (entry.kind !== 'late-reply') {
            indexHandle.append({
              kind: 'late-reply',
              sessionTag,
              callTag: entry.callTag,
              messageTag: entry.messageTag,
              questionTag: entry.questionTag,
              answerTag: entry.answerTag,
              questionSeq: call.event.seq,
              enqueueSeq,
              answerSeq: verified.event.seq,
              seq: verified.event.seq,
              callType,
              channel: LATE_REPLY_CHANNEL, channelVerified: true,
              principal: OWNER_PRINCIPAL, principalVerified: true, sessionAuthority: true,
              rules: RULES_VERSION, hostVersion, createdAt: deps.now?.() ?? Date.now(),
            });
          }
          continue;
        }
      } catch { /* 单条损坏或不一致不影响其余条目。 */ }
    }
    // `settled` 投影：使用观察到的 asOfSeq；投影必须落在本次上界内，且逐项与原事件一致。
    const projection = sessionTarget.projection;
    const projectionUsable = projection !== null && projection !== undefined && !projection.error
      && Number.isSafeInteger(projection.asOfSeq) && projection.asOfSeq >= 0
      && projection.asOfSeq <= sessionTarget.cut;
    if (projectionUsable) {
      const rawView = projection.values?.userQuestions;
      const view = rawView?.questions ?? rawView;
      const settledList = Array.isArray(view?.settled) ? view.settled : undefined;
      const activeList = Array.isArray(view?.active) ? view.active : undefined;
      if (settledList !== undefined && activeList !== undefined) {
        const seenCall = new Set();
        for (const item of settledList) {
          try {
            if (item?.callId === undefined || typeof item.callId !== 'string') continue;
            if (seenCall.has(item.callId) || activeList.some(active => active?.callId === item.callId)) continue;
            seenCall.add(item.callId);
            const answers = normalizeAnswers(item.answers);
            if (answers === undefined || !positiveAnswers(answers)) continue;
            // 找到上界内最后的整份答复事件（前台工具结果或迟答用户消息）。
            const candidatesEvents = [];
            for (const event of events) {
              if (event.seq > projection.asOfSeq) break;
              if (event.type === 'tool/result') {
                const message = event.data?.message;
                if (message?.toolCallId !== item.callId || message?.isError === true || event.data?.error !== undefined) continue;
                const info = pendingPayloadOf('tool/result', event);
                if (info?.answers !== undefined && positiveAnswers(info.answers)) candidatesEvents.push({ event, type: 'tool/result', answers: info.answers, messageId: message.id });
              } else if (event.type === 'user/message') {
                const message = messageOf(event);
                if (message?.source?.kind !== 'user-question-reply' || message.source.callId !== item.callId) continue;
                if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue;
                const payload = parseRaw(textOf(message.content));
                const normalized = normalizeAnswers(payload?.answers);
                if (payload?.callId !== item.callId || normalized === undefined || !positiveAnswers(normalized)) continue;
                candidatesEvents.push({ event, type: 'user/message', answers: normalized, messageId: message.id, payload });
              }
            }
            if (candidatesEvents.length === 0) continue;
            // 同一 callId 在投影上界内只允许一份进入结果的正向答复；多份或替换不凭投影猜测。
            if (candidatesEvents.length > 1) {
              addGap({ kind: 'settled', callId: item.callId, seq: candidatesEvents.at(-1).event.seq, answerSeq: candidatesEvents.at(-1).event.seq }, QUESTION_GAP_REASONS.answerBindingMismatch);
              continue;
            }
            const last = candidatesEvents[0];
            if (stable(last.answers) !== stable(answers)) continue;
            const call = findCallForProjection(events, item.callId, last.event.seq);
            if (call === undefined) continue;
            const callTag = indexHandle.tag('call', [sessionTag, item.callId]);
            const answerDigestForEvent = answerDigestOf(last.answers);
            const questionDigest = call.questionDigest;
            const messageTag = last.messageId === undefined ? undefined : indexHandle.tag('message', [sessionTag, last.messageId]);
            const answerTag = indexHandle.tag('answer', [sessionTag, answerDigestForEvent]);
            const consumedTurn = last.type === 'user/message';
            const channel = consumedTurn ? LATE_REPLY_CHANNEL : FOREGROUND_CHANNEL;
            let channelEntry;
            let verifiedTurn;
            if (consumedTurn) {
              for (const entry of scoped) {
                if ((entry.kind !== 'late-enqueue' && entry.kind !== 'late-reply') || entry.callTag !== callTag) continue;
                if (!channelOk(entry, LATE_REPLY_CHANNEL)) continue;
                if (entry.messageTag !== messageTag || entry.answerTag !== answerTag) continue;
                if (indexHandle.tag('question', [sessionTag, questionDigest]) !== entry.questionTag) continue;
                if (!Number.isSafeInteger(entry.enqueueSeq) || entry.enqueueSeq >= last.event.seq) continue;
                const pendingSource = pendingSourceEvent(events, { ...call, callId: item.callId }, indexHandle, sessionTag, callTag, entry.enqueueSeq);
                if (pendingSource === undefined || pendingSource.continued !== true || pendingSource.conflicting === true) continue;
                const enqueueEvent = events.find(event => event.type === 'agent/inbox/spliced' && event.seq === entry.enqueueSeq);
                if (enqueueEvent === undefined) continue;
                const enqueued = messagesFromEnqueueEvent(enqueueEvent, item.callId);
                if (enqueued === undefined) continue;
                if (!sameQuestions(enqueued.questions, call.questions) || enqueued.questionDigest !== questionDigest) continue;
                const verified = verifyReplyEvent(events, call, indexHandle, sessionTag, {
                  enqueueSeq: entry.enqueueSeq, messageTag: entry.messageTag, answerTag: entry.answerTag,
                }, enqueued.message.id, enqueued.message);
                if (verified === undefined) continue;
                if (stable(verified.answers) !== stable(answers)) continue;
                channelEntry = entry;
                verifiedTurn = verified;
                break;
              }
            } else {
              for (const entry of scoped) {
                if (entry.callTag !== callTag) continue;
                if (entry.kind === 'settled') {
                  if (entry.answerSeq !== last.event.seq) continue;
                  if (!channelOk(entry, FOREGROUND_CHANNEL)) continue;
                  if (entry.answerTag !== answerTag) continue;
                  if (entry.messageTag !== undefined && entry.messageTag !== messageTag) continue;
                  if (indexHandle.tag('question', [sessionTag, questionDigest]) !== entry.questionTag) continue;
                  channelEntry = entry;
                  break;
                }
                if (entry.kind === 'foreground' && entry.answerSeq === last.event.seq && channelOk(entry, FOREGROUND_CHANNEL)
                  && entry.answerTag === answerTag && (entry.messageTag === undefined || entry.messageTag === messageTag)
                  && indexHandle.tag('question', [sessionTag, questionDigest]) === entry.questionTag) {
                  channelEntry = entry;
                  break;
                }
              }
            }
            if (channelEntry === undefined) {
              addGap({ kind: 'settled', callId: item.callId, seq: last.event.seq, questionSeq: call.event.seq, answerSeq: last.event.seq, ...(last.messageId === undefined ? {} : { messageId: last.messageId }) }, QUESTION_GAP_REASONS.channel);
              continue;
            }
            const answerDigest = answerDigestForEvent;
            const settledRecord = {
              kind: 'settled', callId: item.callId, seq: last.event.seq, verified: true,
              channel, channelVerified: true,
              principal: OWNER_PRINCIPAL, principalVerified: true, sessionAuthority: true,
              questionSeq: call.event.seq, questionDigest,
              answerSeq: last.event.seq, answerDigest,
              ...(last.messageId === undefined ? {} : { messageId: last.messageId }),
              ...(consumedTurn ? { consumedTurn: true } : {}),
            };
            addRecord(settledRecord);
            const alreadySettled = scoped.some(entry => entry.kind === 'settled' && entry.callTag === callTag
              && entry.answerSeq === last.event.seq && entry.answerTag === answerTag && entry.questionTag === indexHandle.tag('question', [sessionTag, questionDigest]));
            if (!alreadySettled) {
              indexHandle.append({
                kind: 'settled',
                sessionTag,
                callTag,
                messageTag,
                questionTag: indexHandle.tag('question', [sessionTag, questionDigest]),
                answerTag,
                questionSeq: call.event.seq,
                answerSeq: last.event.seq,
                seq: last.event.seq,
                projectionAsOfSeq: projection.asOfSeq,
                ...(verifiedTurn?.event?.seq !== undefined ? { enqueueSeq: channelEntry.enqueueSeq } : {}),
                callType: call.type,
                channel, channelVerified: true,
                principal: OWNER_PRINCIPAL, principalVerified: true, sessionAuthority: true,
                rules: RULES_VERSION, hostVersion, createdAt: deps.now?.() ?? Date.now(),
              });
            }
          } catch { /* 单项失败不影响其他项。 */ }
        }
      }
    }
    // 未被任何已核实记录覆盖的答复事件：登记明确缺口，不伪装为已核实或已撤销。
    const covered = new Set(records.map(record => `${record.callId}|${record.answerSeq ?? record.seq}`));
    for (const event of events) {
      try {
        if (event.type === 'tool/result') {
          const callId = event.data?.message?.toolCallId;
          if (typeof callId !== 'string') continue;
          const call = findCallForProjection(events, callId, event.seq);
          if (call === undefined || call.type === 'start') continue;
          const info = pendingPayloadOf('tool/result', event);
          if (info?.answers === undefined || !positiveAnswers(info.answers)) continue;
          if (covered.has(`${callId}|${event.seq}`)) continue;
          const kind = 'foreground';
          if (records.some(record => record.callId === callId && (record.kind === kind || record.kind === 'settled'))) continue;
          addGap({ kind, callId, seq: event.seq, questionSeq: call.event.seq, questionDigest: call.questionDigest, answerSeq: event.seq, answerDigest: answerDigestOf(info.answers), ...(typeof event.data?.message?.id === 'string' ? { messageId: event.data.message.id } : {}) }, QUESTION_GAP_REASONS.unverified);
        } else if (event.type === 'tool/ptc-dispatch') {
          if (event.data?.name !== ASK || typeof event.data?.subCallId !== 'string') continue;
          const callId = event.data.subCallId;
          const call = findCallForProjection(events, callId, event.seq, 'start');
          if (call === undefined) continue;
          const info = pendingPayloadOf('tool/ptc-dispatch', event);
          if (info?.answers === undefined || !positiveAnswers(info.answers)) continue;
          if (covered.has(`${callId}|${event.seq}`)) continue;
          addGap({ kind: 'ptc-dispatch', callId, seq: event.seq, questionSeq: call.event.seq, questionDigest: call.questionDigest, answerSeq: event.seq, answerDigest: answerDigestOf(info.answers) }, QUESTION_GAP_REASONS.unverified);
        } else if (event.type === 'user/message') {
          const message = messageOf(event);
          if (message?.source?.kind !== 'user-question-reply' || typeof message.source.callId !== 'string') continue;
          const callId = message.source.callId;
          const payload = parseRaw(textOf(message.content));
          const answers = normalizeAnswers(payload?.answers);
          if (answers === undefined || !positiveAnswers(answers)) continue;
          if (covered.has(`${callId}|${event.seq}`)) continue;
          const call = findCallForProjection(events, callId, event.seq);
          if (records.some(record => record.callId === callId && (record.kind === 'late-reply' || record.kind === 'settled') && record.answerSeq === event.seq)) continue;
          addGap({ kind: 'late-reply', callId, seq: event.seq, ...(call === undefined ? {} : { questionSeq: call.event.seq, questionDigest: call.questionDigest }), answerSeq: event.seq, answerDigest: answerDigestOf(answers), ...(typeof message.id === 'string' ? { messageId: message.id } : {}) }, call === undefined ? QUESTION_GAP_REASONS.questionUnavailable : QUESTION_GAP_REASONS.unverified);
        }
      } catch { /* 忽略 */ }
    }
    return { records, gaps };
  }

  function findCallForProjection(events, callId, beforeSeq, preferredType) {
    const ask = [];
    for (const event of events) {
      if (event.seq >= beforeSeq) break;
      const type = callTypeOf(event);
      if (type === undefined) continue;
      if (event.data?.name !== ASK) continue;
      if (callIdOfEvent(event) !== callId) continue;
      if (preferredType !== undefined && type !== preferredType) continue;
      const questions = toolQuestionsOf(event.data?.arguments) ?? questionsFromArguments(event.data?.arguments);
      if (questions === undefined) continue;
      ask.push({ event, callId, questions, questionDigest: questionDigestOf(questions), type });
    }
    if (ask.length === 0) return undefined;
    // 同一调用标识多次出现时取最靠近答复且在答复之前的一次；存在冲突时不猜。
    const valid = ask.filter(item => item.event.seq < beforeSeq);
    if (valid.length === 0) return undefined;
    const latest = valid.at(-1);
    return latest;
  }

  async function recoverApproval({ req, intake: intakeSnapshot, signal } = {}) {
    try {
      if (!accepting() || intakeSnapshot === undefined || intakeSnapshot === null) return intakeSnapshot;
      if (index === undefined || index.status?.().ok !== true) return intakeSnapshot;
      const query = service('sessionQuery');
      if (query === undefined) return intakeSnapshot;
      const facts = channelFacts();
      const nextMap = new Map();
      const keyOf = record => `${record.sessionId}|${record.kind}|${record.callId}`;
      for (const record of intakeSnapshot.questionQualifications ?? []) {
        if (record?.sessionId !== undefined && record?.kind !== undefined && record?.callId !== undefined) nextMap.set(keyOf(record), record);
      }
      // 装配或渠道变更后，旧渠道依据立即失效；已知渠道重新核实，其他记录原样保留。
      for (const [key, record] of [...nextMap.entries()]) {
        if (record?.verified !== true || typeof record.channel !== 'string') continue;
        if (!VERIFIED_CHANNELS.includes(record.channel)) continue;
        if (channelStillValid(record, facts)) continue;
        const gapRecord = {
          kind: record.kind, callId: record.callId, seq: record.seq, verified: false,
          gap: QUESTION_GAP_REASONS.channel,
          ...(Number.isSafeInteger(record.questionSeq) ? { questionSeq: record.questionSeq } : {}),
          ...(Number.isSafeInteger(record.answerSeq) ? { answerSeq: record.answerSeq } : {}),
          ...(typeof record.messageId === 'string' ? { messageId: record.messageId } : {}),
        };
        nextMap.set(key, gapRecord);
        publish(record.sessionId, gapRecord);
      }
      const loaded = index.load();
      const targets = sessionRecordsToCheck(intakeSnapshot, req);
      const bySessionTag = new Map();
      for (const entry of loaded) {
        if (entry.rules !== RULES_VERSION || entry.hostVersion !== hostVersion) continue;
        if (typeof entry.sessionTag !== 'string') continue;
        const list = bySessionTag.get(entry.sessionTag) ?? [];
        list.push(entry);
        bySessionTag.set(entry.sessionTag, list);
      }
      for (const target of targets) {
        if (!Number.isSafeInteger(target.cut) || target.cut < 0) continue;
        const observed = await observeForRecovery(query, target.sessionId, target.cut, signal);
        if (observed === undefined) continue;
        const sessionTag = index.tag('session', [sessionIdentityKey(observed.header)]);
        const entries = bySessionTag.get(sessionTag) ?? [];
        const { records, gaps } = recoverSession(index, {
          ...observed, cut: target.cut, header: observed.header ?? target.header,
        }, entries, facts);
        for (const record of [...records, ...gaps]) {
          const full = { ...record, sessionId: target.sessionId };
          const key = keyOf(full);
          const existing = nextMap.get(key);
          if (existing !== undefined && (existing.verified === true || record.verified !== true)) {
            if (existing.verified === true) continue;
            if (existing.gap !== undefined && existing.seq >= record.seq) continue;
          }
          nextMap.set(key, full);
          if (accepting()) publish(target.sessionId, full);
        }
      }
      const merged = [...nextMap.values()].map(record => Object.freeze(record));
      return Object.freeze({ ...intakeSnapshot, questionQualifications: Object.freeze(merged) });
    } catch {
      return intakeSnapshot;
    }
  }

  return {
    onUserQuestionRequest,
    onConnectionRequest,
    onExecute,
    onToolResult: onToolResultObserved,
    onSessionEvent,
    onSessionDisposed,
    onAgentDisposed,
    recoverApproval,
    revalidateChannels: () => {
      const facts = channelFacts();
      for (const state of states.values()) {
        for (const record of [...state.published.values()]) {
          if (record.verified !== true || !VERIFIED_CHANNELS.includes(record.channel)) continue;
          if (channelStillValid(record, facts)) continue;
          const gapRecord = { ...record, verified: false, gap: QUESTION_GAP_REASONS.channel };
          publishRecord(state.sessionId, gapRecord);
        }
      }
    },
    dispose,
    /** 测试与诊断：不暴露正文。 */
    status: () => ({ states: states.size, activeRequests: activeRequests.size, rules: RULES_VERSION }),
    channelFacts,
  };
}

export default createQuestionQualification;
