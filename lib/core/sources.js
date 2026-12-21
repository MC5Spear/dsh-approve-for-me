// lib/core/sources.js — 审查材料的来源分级（design §3.1、§3.2）。
// 每个材料块带 sessionId、seq、事件类型、来源类别与取得方式；只有 user-authority 块能建立用户授权。

import { createHash } from 'node:crypto';

/** 材料类别闭集。 */
export const CATEGORIES = ['user-authority', 'task-constraint', 'mechanism-statement', 'task-context', 'tool-evidence', 'summary', 'pending-input', 'action'];

export const ANCESTOR_MAX_DEPTH = Infinity;

/**
 * 来源角色的别名闭集：`current` 是当前会话，`parent` 等同 `ancestor:1`，`root` 是链末一级
 * （主会话或最近的普通分叉）。祖先各级统一按深度写成 `ancestor:N`，不按位置另造名字。
 */
export const ROLES = Object.freeze(['current', 'parent', 'root']);

/** 第 depth 级祖先的关系名。 */
export function relationOf(depth) {
  return `ancestor:${depth}`;
}

/**
 * 解析 scope 或角色字符串。
 * `current`／`root` 是别名；`parent` 是深度 1 的别名；`ancestor:N` 在 N 为正整数时给出深度。
 * `ancestor:` 之后不是正整数（非数字、0、负数、带小数）时标 `invalid`，与根本不在闭集内的
 * 未知取值（`unknown`）分开：前者是写法错误，后者是闭集里没有这个值。
 * @param {unknown} value
 * @returns {{kind: 'current' | 'root'} | {kind: 'ancestor', depth: number, alias?: 'parent' | 'root'} | {kind: 'ancestor', invalid: true} | {kind: 'unknown'}}
 */
export function parseRelation(value) {
  if (value === 'current') return { kind: 'current' };
  if (value === 'parent') return { kind: 'ancestor', depth: 1, alias: 'parent' };
  if (value === 'root') return { kind: 'root' };
  if (typeof value !== 'string') return { kind: 'unknown' };
  const match = /^ancestor:([1-9]\d*)$/u.exec(value);
  if (match !== null) return { kind: 'ancestor', depth: Number(match[1]) };
  if (value.startsWith('ancestor:') || value === 'ancestor') return { kind: 'ancestor', invalid: true };
  return { kind: 'unknown' };
}

/**
 * 材料块与来源记录使用的角色名：链末一级写 `root`，深度 1 写 `parent`，其余中间上级写 `ancestor:N`。
 * @param {number} depth
 * @param {boolean} isRoot
 */
export function roleOfDepth(depth, isRoot) {
  if (isRoot) return 'root';
  return depth === 1 ? 'parent' : relationOf(depth);
}

/**
 * 材料排序用的角色序：链末最前，中间上级按深度由大到小排在直接上级之前，当前会话最后。
 * 没有深度可辨认的祖先角色排在直接上级之前、链末之后；没有角色的块与当前会话同序。
 */
export function roleRankOf(role) {
  if (role === 'root') return 0;
  if (typeof role !== 'string' || role === 'current') return 2000;
  const match = /^ancestor:([1-9]\d*)$/u.exec(role);
  if (match !== null) return 1000 - Number(match[1]);
  if (role === 'parent') return 999;
  return 998;
}

/** 事件如何取得。 */
export const OBTAINED_BY = ['window', 'incremental', 'host-summary', 'on-demand', 'binding'];

/** 人类用户消息的 source.kind（带 rpcId）。 */
const HUMAN_SOURCE = 'user';
/** 宿主注入的项目指令（AGENTS.md 等）。 */
const INSTRUCTIONS_SOURCE = 'agent-instructions';
/** 用户询问答复。 */
const QUESTION_REPLY_SOURCE = 'user-question-reply';
/** 压缩摘要进入模型表面时使用的来源。 */
const COMPACT_CHECKPOINT_SOURCE = 'compact-checkpoint';
/** 其他代理发给本会话的消息（派单/续接）。 */
const AGENT_MESSAGE_SOURCE = 'agent-message';

/**
 * 把消息内容块转成可读文本。文本块原样拼接；工具调用块给结构化摘要；其他块只给类型占位。
 * @param {readonly unknown[] | undefined} blocks
 * @returns {string}
 */
export function textOf(blocks) {
  if (!Array.isArray(blocks)) return typeof blocks === 'string' ? blocks : '';
  const parts = [];
  for (const block of blocks) {
    if (block === null || block === undefined || typeof block !== 'object') continue;
    const type = typeof block.type === 'string' ? block.type : 'unknown';
    if (type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (type === 'tool-call') parts.push(`[tool-call ${String(block.name ?? '')} ${typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {})}]`);
    else if (type === 'tool-result' || type === 'file') parts.push(`[${type}]`);
    else parts.push(`[${type}]`);
  }
  return parts.join('\n');
}

/**
 * 判断一条事件是否已进入任务上下文（design §3.2）。
 *
 * 宿主把消息提交到模型可见表面的唯一形态是 `user/message` 且顶层 `surfaceOp === 'append'`。
 * 旧宿主的事件没有 `surfaceOp`；此时按事件类型判断，`user/message` 一律视为已进入，不能按
 * `source.kind` 收窄，否则会丢掉授权与任务材料。字段是否存在按事件逐个判断，不按宿主版本切换。
 * @param {{type?: string, surfaceOp?: unknown}} event
 * @returns {boolean}
 */
export function entersContext(event) {
  if (event?.type !== 'user/message') return false;
  if (event.surfaceOp === undefined) return true;
  return event.surfaceOp === 'append';
}

/**
 * 判定一条会话事件来源类别。
 * @param {{type: string, data?: any, surfaceOp?: unknown}} event
 * @param {{calls?: Map<string, object>, starts?: Map<string, object>, userQuestions?: object}} [context]
 *   询问答复配对：`calls` 是普通 `tool/call` 索引，`starts` 是 PTC `tool/ptc-dispatch-start` 索引，
 *   `userQuestions` 是宿主投影（`settled` 含同一 callId 时以其最终答复为准）。
 * @returns {{category: typeof CATEGORIES[number] | 'skip', sourceKind?: string, unknown?: boolean, note?: string, questionAnswer?: object}}
 */
export function sourceContext(intake, sessionId, throughSeq) {
  const controls = new Set(), positions = new Map();
  for (const mark of intake?.positions ?? []) {
    if (mark.sessionId !== sessionId || mark.seq > throughSeq) continue;
    if (mark.control) controls.add(mark.control);
    else positions.set(mark.seq, mark);
  }
  // 问答资格只取 asked 时封存、且不晚于该来源自己接件上界的记录；没有上界时不带入任何资格。
  const questionQualifications = [];
  if (Number.isSafeInteger(throughSeq)) {
    for (const record of Array.isArray(intake?.questionQualifications) ? intake.questionQualifications : []) {
      if (record?.sessionId !== sessionId) continue;
      if (!Number.isSafeInteger(record.seq) || record.seq > throughSeq) continue;
      questionQualifications.push(record);
    }
  }
  const source = intake?.sessionId === sessionId ? intake : intake?.ancestors?.find(level => level.sessionId === sessionId);
  const lineage = [intake, ...(intake?.ancestors ?? [])].filter(Boolean).map(item => ({
    sessionId: item.sessionId, inherited: item.inheritedEventCount, from: item.parentSession,
  }));
  return { sessionId, positions, controls, throughSeq, inherited: source?.inheritedEventCount, from: source?.parentSession, lineage,
    questionQualifications };
}

// 继承前缀保留父日志的原序号。只有每一跳都在前缀内才继续向上追溯。
export function originalPosition(lineage, id, seq) {
  const seen = new Set();
  let current = id;
  while (!seen.has(current)) {
    seen.add(current);
    const level = lineage?.find(item => item.sessionId === current);
    if (!level || !level.from || !(seq < level.inherited)) break;
    current = level.from;
  }
  return current;
}

/** 初始材料与三种历史读取共用同一组可核实事实，不根据副本位置推断新的输入顺序。 */
export function sourceFacts(event, context) {
  const message = messageOf(event);
  const source = message?.source;
  const inherited = event.seq < context.inherited;
  return {
    time: event.time, messageId: message?.id, rpcId: source?.rpcId, principal: source?.principal,
    senderSessionId: source?.senderSessionId, form: source?.form,
    ...(source?.kind === INSTRUCTIONS_SOURCE ? { baseline: source.baseline, changes: source.changes } : {}),
    observedOrder: inherited ? undefined : context.positions?.get(event.seq)?.order,
    ...(inherited ? { inherited: true, originalSession: originalPosition(context.lineage, context.from, event.seq), originalSeq: event.seq } : {}),
  };
}

export function classifyEvent(event, context = {}) {
  const type = event?.type;
  const data = event?.data ?? {};
  const message = messageOf(event);
  const mark = context.positions?.get(event.seq);
  const sourceKind = message?.source?.kind ?? (typeof data?.source?.kind === 'string' ? data.source.kind : undefined);
  if (type === 'compaction/summary' || sourceKind === COMPACT_CHECKPOINT_SOURCE) {
    for (const deps of [event.sourceEventSeqs, data.shadowedSeqs]) {
      if (deps !== undefined && (!Array.isArray(deps) || deps.some(seq => !Number.isSafeInteger(seq) || seq < 0 || seq > (context.throughSeq ?? event.seq)))) return { category: 'skip' };
    }
  }
  switch (type) {
    case 'user/message': {
      if (entersContext(event) !== true) {
        // 压缩替代节点承载摘要正文；其他未追加到模型表面的消息不作为本次材料（design §3.2）。
        if (sourceKind === COMPACT_CHECKPOINT_SOURCE && event?.surfaceOp?.op === 'replace') return { category: 'summary', sourceKind };
        return { category: 'skip' };
      }
      if (sourceKind === COMPACT_CHECKPOINT_SOURCE) return { category: 'summary', sourceKind };
      if (sourceKind === HUMAN_SOURCE) {
        if (message?.id && context.controls?.has(message.id)) return { category: 'mechanism-statement', sourceKind: 'timeline' };
        if (isHumanMessage(event) || (mark?.headless && mark.messageId === message?.id)) return { category: 'user-authority', sourceKind };
        return { category: 'tool-evidence', sourceKind, unknown: true, note: '未核实直接输入来源；保留原文，不据此扩大权限' };
      }
      if (sourceKind === QUESTION_REPLY_SOURCE) {
        const payload = parseJsonObject(textOf(message?.content));
        const callId = typeof message?.source?.callId === 'string' && message.source.callId.length > 0 ? message.source.callId : undefined;
        if (callId !== undefined && payload?.answers !== undefined) {
          const answers = normalizeAnswers(payload.answers);
          if (payload.callId !== callId || !answers?.length || payload.message || payload.pending) {
            return { category: 'tool-evidence', sourceKind, note: '未核实答复', gap: QUESTION_GAP_REASONS.answerBinding };
          }
          const call = matchingCall(event, context, callId, 'late');
          const questions = askQuestionContextOf(event, context)?.questions ?? questionsFromArguments(payload);
          if (questions) {
            const qualification = qualificationForReply(event, context, { callId, via: 'user-question-reply', questionSeq: call?.seq, questions, answers }, 'user-question-reply');
            return askAnswerInfo({ callId, questionSeq: call?.seq, questions, answers, via: 'user-question-reply', sourceKind, qualification });
          }
          return { category: 'task-context', sourceKind, note: '未核实答复：原问题不在可读范围', gap: QUESTION_GAP_REASONS.questionUnavailable };
        }
        // 只有用户来源标记、没有可核实的原题/答复/接收渠道时，保留为线索，不建立用户授权。
        return {
          category: 'task-context', sourceKind,
          note: `${QUESTION_GAP_REASONS.unverified}（${QUESTION_GAP_REASONS.questionUnavailable}）：用户来源标记不能单独证明授权`,
          gap: QUESTION_GAP_REASONS.questionUnavailable,
        };
      }
      if (sourceKind === INSTRUCTIONS_SOURCE) return { category: 'task-constraint', sourceKind };
      if (sourceKind === 'runtime-context') return { category: 'mechanism-statement', sourceKind };
      if (sourceKind === AGENT_MESSAGE_SOURCE || sourceKind === 'subagent-settled') return { category: 'task-context', sourceKind };
      // 未知来源一律按执行证据处理并标注未知（design §3.2）。
      return { category: 'tool-evidence', sourceKind, unknown: true };
    }
    case 'developer/message':
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return { category: 'skip' };
      return sourceKind === 'tool-registry' ? { category: 'mechanism-statement', sourceKind }
        : { category: 'task-constraint', sourceKind: sourceKind ?? 'developer' };
    case 'assistant/message':
      return { category: 'tool-evidence', sourceKind: 'model' };
    case 'tool/result':
    case 'tool/ptc-dispatch': {
      const answer = askAnswerOf(event, context);
      if (answer !== undefined) return answer;
      return { category: 'tool-evidence', sourceKind: 'tool' };
    }
    case 'tool/call':
    case 'tool/ptc-dispatch-start':
      return { category: 'tool-evidence', sourceKind: 'tool' };
    case 'compaction/summary':
      return { category: 'summary', sourceKind: 'compaction' };
    case 'subagent/descriptor':
      return { category: 'task-context', sourceKind: 'subagent-descriptor' };
    case 'agent/inbox/spliced':
    case 'agent/inbox/inserted':
    case 'agent/inbox/claimed':
    case 'agent/inbox/discarded':
      // 队列操作只反映入队、认领或清除；`spliced.inserted` 等正文尚未进入任务上下文，不作材料（design §3.2）。
      return { category: 'skip' };
    case 'system/message':
      // 系统消息是宿主策略与运行环境，不作为用户授权来源，也不进入材料。
      return { category: 'skip' };
    default:
      // 结构性事件（turn/step、request/header 等）不进入材料。
      return { category: 'skip' };
  }
}

/**
 * 判定一条事件是否属于「相关变化」（design §3.8）：人类消息、developer、指令、答复、任务变更、压缩摘要、父代理新派单。
 * @param {{type: string, data?: any}} event
 * @param {{calls?: Map<string, object>, starts?: Map<string, object>, userQuestions?: object}} [context]
 * @returns {boolean}
 */
export function isRelevantChange(event, context = {}) {
  const { category } = classifyEvent(event, context);
  return category === 'user-authority' || category === 'task-constraint' || category === 'task-context' || category === 'summary';
}

/**
 * 从事件取消息对象（user/developer/assistant/tool/result 共有 message 形态）。
 *
 * 宿主真实 `user/message` 的正文在 `data.content`（data 本身即消息体）；部分事件（tool/result、
 * 旧测试与宿主压缩检查点）把消息放在 `data.message`。两种形状都接受，不能只认其中一种，否则
 * 用户委托、任务变更与压缩检查点正文会变成空块。
 * @param {any} event
 * @returns {any}
 */
export function messageOf(event) {
  const data = event?.data;
  if (data === null || data === undefined || typeof data !== 'object') return undefined;
  if (data.message !== null && typeof data.message === 'object') return data.message;
  if (Array.isArray(data.content) || typeof data.content === 'string') return data;
  return undefined;
}

/**
 * 判断一条 user/message 是否是人类直接输入（source.kind === 'user' 且带 rpcId）。
 * @param {any} event
 * @returns {boolean}
 */
export function isHumanMessage(event) {
  const message = messageOf(event);
  return message?.source?.kind === HUMAN_SOURCE && message.source.rpcId != null && message.source.rpcId !== '';
}

// ── 询问答复的配对与渲染（design §3.2）────────────────────────────────────
// `ask_user_question` 的前台答复经宿主应答链作为普通工具结果送回；只有与同会话较早的调用配对、
// 没有 error/isError、不是待答载荷或空答复时，才按 user-authority 处理。`userQuestions.settled`
// 含同一 callId 时以投影的最终答复为准。其他工具结果（即使文字形似答复）仍是 tool-evidence。

/** 宿主前台询问工具名。 */
const ASK_USER_QUESTION = 'ask_user_question';
/** 前台工具结果按答复处理时的来源类别。 */
const ASK_SOURCE = 'ask-user-question';
/** 以 userQuestions 投影最终答复为准时的来源类别。 */
const ASK_PROJECTION_SOURCE = 'ask-user-question-projection';

/**
 * 正文内容哈希：用于待处理输入快照比对（design §3.8 第 2 步）与无宿主消息标识时的身份。
 * @param {string} text
 * @returns {string}
 */
export function hashText(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/** 解析 JSON 对象；字符串或对象都接受，无法解析返回 undefined。 */
function parseJsonObject(value) {
  if (value !== null && typeof value === 'object') return value;
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 从 `ask_user_question` 的 arguments 读出原问题。解析不出 `questions` 数组时返回 undefined，
 * 材料仍按答复处理但标注“原问题不在可读范围”。
 * @param {unknown} rawArguments
 * @returns {object[] | undefined}
 */
export function questionsFromArguments(rawArguments) {
  const parsed = parseJsonObject(rawArguments);
  if (!Array.isArray(parsed?.questions)) return undefined;
  const questions = [];
  for (const item of parsed.questions) {
    if (item === null || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.question !== 'string') return undefined;
    const question = { id: item.id, question: item.question };
    if (Array.isArray(item.options)) {
      question.options = item.options
        .filter((option) => option !== null && typeof option === 'object')
        .map((option) => ({ label: String(option.label ?? ''), ...(typeof option.description === 'string' ? { description: option.description } : {}) }));
    }
    if (item.multi_select === true) question.multiSelect = true;
    questions.push(question);
  }
  return questions;
}

/** 规范答复条目：`{id, selected[], custom?}`；形态不符返回 undefined。 */
function normalizeAnswers(value) {
  if (!Array.isArray(value)) return undefined;
  const answers = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object') return undefined;
    if (typeof item.id !== 'string' || !Array.isArray(item.selected) || !item.selected.every((label) => typeof label === 'string')) return undefined;
    if (item.custom !== undefined && typeof item.custom !== 'string') return undefined;
    answers.push({ id: item.id, selected: [...item.selected], ...(item.custom === undefined ? {} : { custom: item.custom }) });
  }
  return answers;
}

/** 规范原题形态（与 `questionsFromArguments` 一致），用于版本校验值。 */
function canonicalQuestionsOf(questions) {
  if (!Array.isArray(questions)) return [];
  return questions.filter((item) => item !== null && typeof item === 'object').map((item) => ({
    id: String(item.id ?? ''),
    question: String(item.question ?? ''),
    ...(Array.isArray(item.options)
      ? { options: item.options.filter((option) => option !== null && typeof option === 'object').map((option) => ({
        label: String(option.label ?? ''),
        ...(typeof option.description === 'string' ? { description: option.description } : {}),
      })) }
      : {}),
    ...(item.multiSelect === true ? { multiSelect: true } : {}),
  }));
}

/** 原题版本校验值：对规范化的原题生成 SHA-256，不含会话身份。 */
export function questionDigestOf(questions) {
  return hashText(JSON.stringify(canonicalQuestionsOf(questions)));
}

/** 整份答复版本校验值：形态不合法时返回 undefined。 */
export function answerDigestOf(answers) {
  const normalized = normalizeAnswers(answers);
  return normalized === undefined ? undefined : hashText(JSON.stringify(normalized));
}

/** 宿主资格记录可对应的四种取得方式。 */
export const QUESTION_QUALIFICATION_KINDS = Object.freeze(['foreground', 'ptc-dispatch', 'late-reply', 'settled']);

/** 缺少可核实资格时的稳定缺口原因（写入材料 note 与 questionAnswer.gap）。 */
export const QUESTION_GAP_REASONS = Object.freeze({
  unverified: 'question-reply-unverified',
  channel: 'question-reply-channel-unverified',
  identity: 'question-reply-identity-unverified',
  sessionAuthority: 'question-reply-session-authority-unverified',
  questionVersion: 'question-version-unverified',
  questionVersionMismatch: 'question-version-mismatch',
  answerBinding: 'answer-binding-unverified',
  answerBindingMismatch: 'answer-binding-mismatch',
  unconsumed: 'question-reply-unconsumed',
  questionUnavailable: 'question-reply-question-unavailable',
});

const QUALIFICATION_KIND_OF_VIA = Object.freeze({
  'foreground-tool-result': 'foreground',
  'ptc-dispatch': 'ptc-dispatch',
  'user-question-reply': 'late-reply',
  'userQuestions.settled': 'settled',
});

/**
 * 判断一条问答答复是否具备宿主核实的资格（design §3.2、§3.6）。`context.questionQualifications`
 * 是本次申请 asked 封存的记录；缺少记录、渠道/主体身份/会话作答权未核实、原题版本或答复绑定不符、
 * 迟答尚未入轮，均不把答复升为 user-authority。
 */
function qualificationFor(event, context, { callId, via, questionSeq, questions, answers }) {
  const kind = QUALIFICATION_KIND_OF_VIA[via] ?? 'foreground';
  const records = Array.isArray(context?.questionQualifications) ? context.questionQualifications : [];
  const related = records.filter((record) => record !== null && typeof record === 'object'
    && record.callId === callId
    && (record.kind === undefined || record.kind === kind)
    && (record.sessionId === undefined || context?.sessionId === undefined || record.sessionId === context.sessionId));
  if (related.length === 0) return { qualified: false, gap: QUESTION_GAP_REASONS.unverified };
  const messageId = messageOf(event)?.id;
  let gap;
  for (const record of related) {
    if (record.gap !== undefined && record.verified !== true) { gap ??= String(record.gap); continue; }
    if (record.verified !== true) { gap ??= QUESTION_GAP_REASONS.unverified; continue; }
    if (record.channelVerified !== true || typeof record.channel !== 'string' || record.channel.length === 0) { gap ??= QUESTION_GAP_REASONS.channel; continue; }
    if (record.principalVerified !== true || typeof record.principal !== 'string' || record.principal.length === 0) { gap ??= QUESTION_GAP_REASONS.identity; continue; }
    if (record.sessionAuthority !== true) { gap ??= QUESTION_GAP_REASONS.sessionAuthority; continue; }
    const hasQuestionSeq = Number.isSafeInteger(record.questionSeq);
    const hasQuestionDigest = typeof record.questionDigest === 'string' && record.questionDigest.length > 0;
    if (!hasQuestionSeq && !hasQuestionDigest) { gap ??= QUESTION_GAP_REASONS.questionVersion; continue; }
    if (hasQuestionSeq && (!Number.isSafeInteger(questionSeq) || record.questionSeq !== questionSeq)) {
      gap ??= Number.isSafeInteger(questionSeq) ? QUESTION_GAP_REASONS.questionVersionMismatch : QUESTION_GAP_REASONS.questionVersion;
      continue;
    }
    if (hasQuestionDigest && record.questionDigest !== questionDigestOf(questions)) {
      gap ??= QUESTION_GAP_REASONS.questionVersionMismatch;
      continue;
    }
    const hasAnswerSeq = Number.isSafeInteger(record.answerSeq);
    const hasMessageId = typeof record.messageId === 'string' && record.messageId.length > 0;
    const hasAnswerDigest = typeof record.answerDigest === 'string' && record.answerDigest.length > 0;
    if (!hasAnswerSeq && !hasMessageId && !hasAnswerDigest) { gap ??= QUESTION_GAP_REASONS.answerBinding; continue; }
    if (hasAnswerSeq && record.answerSeq !== event?.seq) { gap ??= QUESTION_GAP_REASONS.answerBindingMismatch; continue; }
    if (hasMessageId && messageId !== record.messageId) { gap ??= QUESTION_GAP_REASONS.answerBindingMismatch; continue; }
    if (hasAnswerDigest && record.answerDigest !== answerDigestOf(answers)) { gap ??= QUESTION_GAP_REASONS.answerBindingMismatch; continue; }
    if (kind === 'late-reply') {
      if (record.consumedTurn !== true || entersContext(event) !== true) { gap ??= QUESTION_GAP_REASONS.unconsumed; continue; }
    } else if (record.consumedTurn === false) {
      gap ??= QUESTION_GAP_REASONS.unconsumed;
      continue;
    }
    return {
      qualified: true,
      record: Object.freeze({
        kind, channel: record.channel, principal: record.principal,
        ...(Number.isSafeInteger(record.questionSeq) ? { questionSeq: record.questionSeq } : {}),
        ...(Number.isSafeInteger(record.answerSeq) ? { answerSeq: record.answerSeq } : {}),
        ...(typeof record.messageId === 'string' ? { messageId: record.messageId } : {}),
      }),
    };
  }
  return { qualified: false, gap: gap ?? QUESTION_GAP_REASONS.unverified };
}

/**
 * 先按原答复取得方式核对资格；只有 `userQuestions` 投影的最终答复与这条事件的正向答复
 * 完全一致，且存在针对该事件的 `settled` 核实记录时，才以 `settled` 记录为准。投影不能替代
 * 原事件，也不能放宽任何字段校验；两种方式都不成立时保留原方式的缺口。
 */
function qualificationForReply(event, context, args, primaryVia) {
  const primary = qualificationFor(event, context, { ...args, via: primaryVia });
  if (primary.qualified === true) return primary;
  const settled = settledAnswerOf(context?.userQuestions, args.callId);
  if (settled?.answers === undefined) return primary;
  if (JSON.stringify(settled.answers) !== JSON.stringify(args.answers)) return primary;
  const fallback = qualificationFor(event, context, { ...args, via: 'userQuestions.settled' });
  return fallback.qualified === true ? fallback : primary;
}

/**
 * 从工具结果正文解析答复载荷。`{pending:true}` 是待答载荷；`{answers:[]}` 是空答复；
 * 两种都不是许可。形态不符返回 undefined（仍按 tool-evidence）。
 */
function answerPayloadFromContent(content) {
  const text = textOf(content).trim();
  if (text.length === 0) return undefined;
  const parsed = parseJsonObject(text);
  if (parsed === undefined) return undefined;
  if (parsed.pending === true || 'message' in parsed) return { pending: true };
  if (!Array.isArray(parsed.answers)) return undefined;
  const answers = normalizeAnswers(parsed.answers);
  if (answers === undefined) return undefined;
  return answers.length === 0 ? { empty: true } : { answers };
}

/**
 * 从 `userQuestions` 投影取同一 callId 的最终答复。投影含该 callId 但 `answers` 为空表示
 * 询问已结束却没有答复，不是授权。
 * @param {{settled?: object[]} | undefined} userQuestions
 * @param {string} callId
 * @returns {{answers?: object[], empty?: boolean} | undefined}
 */
export function settledAnswerOf(userQuestions, callId) {
  const settled = userQuestions?.settled;
  if (!Array.isArray(settled)) return undefined;
  const entry = settled.find((item) => item?.callId === callId);
  if (entry === undefined) return undefined;
  const answers = normalizeAnswers(entry.answers);
  if (answers === undefined || answers.length === 0) return { empty: true };
  return { answers };
}

/** 题号和标签必须都能唯一对应。推荐标记不影响答复含义，但不能在找原选项时先删掉。 */
export function selectedOptionsOf(question, answer) {
  const selected = answer?.selected ?? [];
  if (!Array.isArray(selected)) return undefined;
  if (!question?.options?.length) return [];
  const result = [];
  for (const label of selected) {
    const matches = question.options.filter((option) => option.label === label);
    if (matches.length !== 1 || result.includes(matches[0])) return undefined;
    result.push(matches[0]);
  }
  return result;
}

function questionsTextOf(questions) {
  if (!Array.isArray(questions) || questions.length === 0) return '原问题: 不在可读范围';
  const lines = ['原问题:'];
  for (const question of questions) {
    const options = Array.isArray(question.options) && question.options.length > 0
      ? ` 选项: ${question.options.map((option) => option.label).join(' / ')}`
      : '';
    lines.push(`- [${question.id}] ${question.question}${options}`);
  }
  return lines.join('\n');
}

/**
 * 渲染询问答复材料正文：原问题与答复一起呈现；注明取得方式与应答者未区分。
 * @param {{callId?: string, questions?: object[], answers?: object[], via?: string, pending?: boolean, empty?: boolean}} answer
 * @returns {string}
 */
export function askAnswerTextOf(answer) {
  const callId = answer?.callId ?? 'unknown';
  const lines = [];
  if (answer?.pending === true) {
    lines.push(`[ask_user_question pending callId=${callId}]`, '问题待答复；不是许可。');
  } else if (answer?.empty === true) {
    lines.push(`[ask_user_question result callId=${callId}]`, '该询问已结束但没有答复；不建立授权。');
  } else {
    lines.push(`[ask_user_question answer callId=${callId}]`);
    lines.push(answer?.via === 'user-question-reply' ? '来源: user-question-reply（用户来源标记）' : answer?.via === 'userQuestions.settled'
      ? '来源: userQuestions 投影（最终答复，含晚到补答）'
      : answer?.via === 'ptc-dispatch'
        ? '来源: PTC 内层前台工具结果（经宿主应答链，应答者未区分）'
        : '来源: 前台工具结果（经宿主应答链，应答者未区分）');
    if (answer?.qualified === true) {
      lines.push(`资格: 已由宿主核实（${answer.qualification?.channel ?? 'host-channel'}）`);
    } else if (answer?.qualified === false) {
      lines.push(`资格: 未核实（${answer.gap ?? QUESTION_GAP_REASONS.unverified}）；答复正文仅作线索，不建立用户授权`);
    }
  }
  lines.push(questionsTextOf(answer?.questions));
  if (Array.isArray(answer?.answers) && answer.answers.length > 0) {
    lines.push('答复:');
    for (const item of answer.answers) {
      lines.push(`- ${item.id}: selected=${JSON.stringify(item.selected)}${item.custom === undefined ? '' : ` custom=${JSON.stringify(item.custom)}`}`);
      const questions = answer.questions?.filter((question) => question.id === item.id);
      if (questions?.length === 1) {
        for (const option of selectedOptionsOf(questions[0], item) ?? []) {
          if (option.description) lines.push(`  所选项 ${JSON.stringify(option.label)}: ${JSON.stringify(option.description)}`);
        }
      }
    }
  } else if (answer?.pending !== true && answer?.empty !== true) {
    lines.push('答复: （空）');
  }
  return lines.join('\n');
}

/** 晚到 `user-question-reply` 的原问题上下文，用于与答复一起呈现。 */
export function askQuestionContextTextOf(context) {
  return `[ask_user_question 原问题 callId=${context?.callId ?? 'unknown'}]\n${questionsTextOf(context?.questions)}`;
}

function askAnswerInfo({ callId, questionSeq, questions, answers, via, sourceKind, pending, empty, qualification }) {
  if (pending === true) {
    return { category: 'tool-evidence', sourceKind: ASK_SOURCE, note: '问题待答复；不是许可', questionAnswer: { callId, questions, answers: [], via, pending: true } };
  }
  if (empty === true) {
    return {
      category: 'tool-evidence',
      sourceKind: ASK_SOURCE,
      note: via === 'userQuestions.settled' ? '该询问已结束但没有答复；不建立授权' : '答复为空；不建立授权',
      questionAnswer: { callId, questions, answers: [], via, empty: true },
    };
  }
  const answered = answers?.filter(answer => answer.selected.length || answer.custom?.trim());
  if (!questions?.length || !answered?.length || answers.some(answer => questions.filter(q => q.id === answer.id).length !== 1)
    || new Set(answers.map(answer => answer.id)).size !== answers.length) {
    return { category: 'tool-evidence', sourceKind: ASK_SOURCE, note: '原问题不在可读范围或答复无法配对', gap: QUESTION_GAP_REASONS.questionUnavailable };
  }
  const verified = qualification?.qualified === true;
  const gap = verified ? undefined : (qualification?.gap ?? QUESTION_GAP_REASONS.unverified);
  const answer = {
    callId, questionSeq, questions, answers: answered, via,
    qualified: verified,
    ...(verified ? { qualification: qualification.record } : { gap }),
  };
  if (!verified) {
    return {
      category: 'task-context',
      sourceKind,
      note: `${QUESTION_GAP_REASONS.unverified}（${gap}）：缺少可核实的作答主体、接收渠道、原题版本或入轮绑定；答复正文仅作线索，不建立用户授权`,
      gap,
      questionAnswer: answer,
    };
  }
  return { category: 'user-authority', sourceKind, questionAnswer: answer,
    ...(answered.length < questions.length ? { note: '未作答的题目不表示许可' } : {}) };
}

/**
 * 调用标识可复用。前台按事件来源与轮次核对，内层按父调用和原题核对，晚答按原题核对。
 * 同一标识对应多个不同问题且没有足够信息时，不任选一个问题。
 */
function matchingCall(event, context, id, kind) {
  const entries = kind === 'late' ? [context.calls?.get(id), context.starts?.get(id)] : [context[kind]?.get(id)];
  const data = event.data ?? {};
  const payload = kind === 'late' ? parseJsonObject(textOf(messageOf(event)?.content)) : data.arguments;
  const questions = questionsFromArguments(payload);
  const candidates = entries.flatMap(entry => entry ? [entry, ...(entry.others ?? [])] : []).filter(call => {
    if (call.sessionId && context.sessionId && call.sessionId !== context.sessionId) return false;
    if (call.seq >= event.seq) return false;
    if (event.sourceEventSeqs?.length && !event.sourceEventSeqs.includes(call.seq)) return false;
    if (kind !== 'late' && ['turn', 'step', 'parentCallId', 'rootCallId'].some(key => data[key] != null && call[key] != null && data[key] !== call[key])) return false;
    if (questions && JSON.stringify(questionsFromArguments(call.arguments)) !== JSON.stringify(questions)) return false;
    return true;
  });
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1 && questions) return candidates[0]; // 原题相同，不据此推算答复位置。
}

function askAnswerOf(event, context) {
  const sameSession = (call) => call !== undefined && (call.sessionId === undefined || context?.sessionId === undefined || call.sessionId === context.sessionId);
  if (event?.type === 'tool/result') {
    const data = event.data ?? {};
    const message = data.message;
    const callId = message?.toolCallId;
    if (typeof callId !== 'string') return undefined;
    const call = matchingCall(event, context, callId, 'calls');
    if (call === undefined || call.name !== ASK_USER_QUESTION || sameSession(call) !== true) return undefined;
    const questions = questionsFromArguments(call.arguments);
    if (call.seq >= event.seq) return undefined;
    // 结果事件没有 error，且 message.isError !== true；TOOL_OUTCOME_UNKNOWN 的恢复合成结果也在 error 中。
    if (data.error !== undefined || message?.isError === true) return undefined;
    const payload = answerPayloadFromContent(message?.content);
    if (payload === undefined) return undefined;
    if (payload.pending === true) return askAnswerInfo({ callId, questions, answers: [], via: 'foreground-tool-result', pending: true });
    if (payload.empty === true) return askAnswerInfo({ callId, questions, answers: [], via: 'foreground-tool-result', empty: true });
    const answer = askAnswerInfo({
      callId, questionSeq: call.seq, questions, answers: payload.answers, via: 'foreground-tool-result', sourceKind: ASK_SOURCE,
      qualification: qualificationForReply(event, context, { callId, via: 'foreground-tool-result', questionSeq: call.seq, questions, answers: payload.answers }, 'foreground-tool-result'),
    });
    if (answer.category === 'tool-evidence') return answer;
    const settled = settledAnswerOf(context.userQuestions, callId);
    if (answer.category === 'user-authority' && settled?.answers && JSON.stringify(settled.answers) === JSON.stringify(payload.answers)) {
      answer.note = '上界内的宿主投影与前台答复一致';
    }
    return answer;
  }
  if (event?.type === 'tool/ptc-dispatch') {
    const data = event.data ?? {};
    if (data.name !== ASK_USER_QUESTION) return undefined;
    const callId = data.subCallId;
    if (typeof callId !== 'string') return undefined;
    const start = matchingCall(event, context, callId, 'starts');
    if (start === undefined || start.name !== ASK_USER_QUESTION) return undefined;
    if (start.sessionId !== undefined && context?.sessionId !== undefined && start.sessionId !== context.sessionId) return undefined;
    const questions = questionsFromArguments(data.arguments) ?? questionsFromArguments(start.arguments);
    if (start.seq >= event.seq) return undefined;
    if (data.isError === true || data.error !== undefined) return undefined;
    const payload = answerPayloadFromContent(data.content);
    if (payload === undefined) return undefined;
    if (payload.pending === true) return askAnswerInfo({ callId, questions, answers: [], via: 'ptc-dispatch', pending: true });
    if (payload.empty === true) return askAnswerInfo({ callId, questions, answers: [], via: 'ptc-dispatch', empty: true });
    return askAnswerInfo({
      callId, questionSeq: start.seq, questions, answers: payload.answers, via: 'ptc-dispatch', sourceKind: ASK_SOURCE,
      qualification: qualificationForReply(event, context, { callId, via: 'ptc-dispatch', questionSeq: start.seq, questions, answers: payload.answers }, 'ptc-dispatch'),
    });
  }
  return undefined;
}

/**
 * 晚到 `user-question-reply` 的原问题上下文；配对不到时也返回 callId，供材料标注“原问题不在可读范围”。
 * @param {object} event
 * @param {{calls?: Map<string, object>}} [context]
 */
export function askQuestionContextOf(event, context) {
  if (event?.type !== 'user/message') return undefined;
  const source = messageOf(event)?.source;
  if (source?.kind !== QUESTION_REPLY_SOURCE || typeof source.callId !== 'string') return undefined;
  // PTC 内层询问登记在 starts，普通前台询问登记在 calls；晚到答复两种都要能配回原问题。
  const call = matchingCall(event, context, source.callId, 'late');
  const sameSession = call !== undefined && !(call.seq >= event.seq) && (call.sessionId === undefined || context?.sessionId === undefined || call.sessionId === context.sessionId);
  return { callId: source.callId, questions: sameSession && call.name === ASK_USER_QUESTION ? questionsFromArguments(call.arguments) : undefined };
}

/** 询问调用的配对索引：普通调用按 `tool/call`，PTC 内层调用按 `tool/ptc-dispatch-start`。 */
export function createAskCallIndex() {
  return { calls: new Map(), starts: new Map() };
}

/** 登记一条询问调用；非询问工具不进入索引。 */
export function indexAskCall(index, kind, callId, name, args, sessionId, seq, meta = {}) {
  if (index === undefined || index === null || typeof callId !== 'string' || callId.length === 0 || name !== ASK_USER_QUESTION) return index;
  const target = kind === 'start' ? index.starts : index.calls;
  const { turn, step, rootCallId, parentCallId } = meta;
  const call = { name, arguments: args, sessionId, seq, turn, step, rootCallId, parentCallId };
  const first = target.get(callId);
  if (!first) target.set(callId, call);
  else if (![first, ...(first.others ?? [])].some(item => item.sessionId === sessionId && item.seq === seq)) (first.others ??= []).push(call);
  return index;
}

/** 从事件登记询问调用与 PTC 启动。 */
export function indexAskCallsOfEvents(index, events, sessionId) {
  for (const event of events ?? []) {
    if (event?.type === 'tool/call') indexAskCall(index, 'call', event.data?.callId, event.data?.name, event.data?.arguments, sessionId, event.seq, event.data);
    else if (event?.type === 'tool/ptc-dispatch-start') indexAskCall(index, 'start', event.data?.subCallId, event.data?.name, event.data?.arguments, sessionId, event.seq, event.data);
  }
  return index;
}

/** 从材料块登记询问调用（提取缓存复用后仍能配对切点前的结果）。 */
export function indexAskCallsOfBlocks(index, blocks) {
  for (const block of blocks ?? []) {
    if (block?.type === 'tool/call') indexAskCall(index, 'call', block.toolCallId, block.toolName, block.argumentsRaw, block.sessionId, block.seq, block);
    else if (block?.type === 'tool/ptc-dispatch-start') indexAskCall(index, 'start', block.toolCallId, block.toolName, block.argumentsRaw, block.sessionId, block.seq, block);
  }
  return index;
}

/**
 * 从一批事件中提取锚点（design §3.3 第 5 步）。只保存定位与文本，不保存完整事件。
 * @param {readonly {seq: number, type: string, time?: number, data?: any, category?: string}[]} events - 按 seq 升序且已分类。
 * @param {string} role - 来源角色：`current`、`root`、`parent` 或 `ancestor:N`。
 * @returns {object} 锚点集合，各项为 `{seq, time, text, sourceKind}` 或 undefined。
 */
export function extractAnchors(events, role) {
  const anchors = {
    role,
    earliestUserDelegation: undefined,
    latestUserMessages: [],
    developerMessages: [],
    instructions: [],
    questionReplies: [],
    latestSummary: undefined,
    dispatches: [],
    recentToolActivity: [],
    taskChanges: [],
    counts: { events: 0, userAuthority: 0, taskContext: 0, toolEvidence: 0, summary: 0, unknown: 0 },
  };
  const item = (event) => {
    const message = messageOf(event);
    return { seq: event.seq, time: event.time, type: event.type, sourceKind: event.sourceKind ?? message?.source?.kind, messageId: typeof message?.id === 'string' ? message.id : undefined, text: textOf(message?.content) };
  };
  for (const event of events) {
    anchors.counts.events += 1;
    switch (event.category) {
      case 'task-constraint': {
        const list = event.type === 'developer/message' ? anchors.developerMessages : anchors.instructions;
        list.push(item(event));
        if (list.length > 8) list.shift();
        break;
      }
      case 'user-authority': {
        anchors.counts.userAuthority += 1;
        const message = messageOf(event);
        const kind = message?.source?.kind;
        const eventSource = event.sourceKind ?? kind;
        const entry = item(event);
        if (eventSource === ASK_SOURCE || eventSource === ASK_PROJECTION_SOURCE) {
          anchors.questionReplies.push(entry);
          if (anchors.questionReplies.length > 4) anchors.questionReplies.shift();
        } else if (kind === HUMAN_SOURCE) {
          if (anchors.earliestUserDelegation === undefined) anchors.earliestUserDelegation = entry;
          anchors.latestUserMessages.push(entry);
          if (anchors.latestUserMessages.length > 8) anchors.latestUserMessages.shift();
        } else if (kind === QUESTION_REPLY_SOURCE) {
          anchors.questionReplies.push(entry);
          if (anchors.questionReplies.length > 4) anchors.questionReplies.shift();
        } else {
          anchors.instructions.push(entry);
          if (anchors.instructions.length > 4) anchors.instructions.shift();
        }
        break;
      }
      case 'summary': {
        if (event.type === 'compaction/summary') {
          anchors.counts.summary += 1;
          const data = event.data ?? {};
          anchors.latestSummary = {
            seq: event.seq,
            time: event.time,
            compactionId: data.compactionId,
            shadowedRange: data.shadowedRange,
            shadowedSeqs: Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.length : undefined,
            provider: data.provider,
            model: data.model,
            text: textOf(data.summary),
          };
        }
        break;
      }
      case 'task-context': {
        anchors.counts.taskContext += 1;
        const entry = item(event);
        const kind = messageOf(event)?.source?.kind;
        const eventSource = event.sourceKind ?? kind;
        // 未核实的询问答复仍是线索与定位锚点，但不计入 userAuthority。
        if (eventSource === ASK_SOURCE || eventSource === ASK_PROJECTION_SOURCE || kind === QUESTION_REPLY_SOURCE) {
          anchors.questionReplies.push(entry);
          if (anchors.questionReplies.length > 4) anchors.questionReplies.shift();
        } else if (event.sourceKind === AGENT_MESSAGE_SOURCE || event.type === 'subagent/descriptor') {
          anchors.dispatches.push(entry);
          if (anchors.dispatches.length > 6) anchors.dispatches.shift();
        } else {
          anchors.taskChanges.push(entry);
          if (anchors.taskChanges.length > 6) anchors.taskChanges.shift();
        }
        break;
      }
      case 'tool-evidence': {
        if (event.unknown === true) anchors.counts.unknown += 1;
        else anchors.counts.toolEvidence += 1;
        if (event.type !== 'assistant/message' || role === 'current') {
          anchors.recentToolActivity.push({ seq: event.seq, time: event.time, type: event.type });
          if (anchors.recentToolActivity.length > 40) anchors.recentToolActivity.shift();
        }
        break;
      }
      default:
        break;
    }
  }
  return anchors;
}

/**
 * 合并两批按时间先后提取的锚点（提取缓存中的旧锚点 + 本次新事件的锚点）。
 * 最早委托取旧者，最新摘要取新者，各列表按上限保留最近的条目，计数相加。
 * @param {object | undefined} previous
 * @param {object | undefined} next
 * @returns {object}
 */
export function mergeAnchors(previous, next) {
  if (previous === undefined || previous === null) return next;
  if (next === undefined || next === null) return previous;
  const tail = (key, max) => {
    // 同一位置只留一条：首次用户来源扫描与窗口/锚点扫描可能识别到同一条事件，不能计成两次委托。
    const seen = new Set();
    const out = [];
    for (const item of [...(next[key] ?? []), ...(previous[key] ?? [])].reverse()) {
      if (item === undefined || item === null || seen.has(item.seq)) continue;
      seen.add(item.seq);
      out.push(item);
    }
    return out.reverse().slice(-max);
  };
  const counts = {};
  for (const key of Object.keys(previous.counts ?? {})) counts[key] = (previous.counts?.[key] ?? 0) + (next.counts?.[key] ?? 0);
  return {
    role: next.role ?? previous.role,
    earliestUserDelegation: previous.earliestUserDelegation ?? next.earliestUserDelegation,
    earliestVerified: previous.earliestVerified === true || next.earliestVerified === true,
    latestUserMessages: tail('latestUserMessages', 8),
    developerMessages: tail('developerMessages', 8),
    instructions: tail('instructions', 4),
    questionReplies: tail('questionReplies', 4),
    latestSummary: next.latestSummary ?? previous.latestSummary,
    dispatches: tail('dispatches', 6),
    recentToolActivity: tail('recentToolActivity', 40),
    taskChanges: tail('taskChanges', 6),
    counts,
  };
}
