// lib/core/sources.js — 审查材料的来源分级（design §3.1、§3.2）。
// 每个材料块带 sessionId、seq、事件类型、来源类别与取得方式；只有 user-authority 块能建立用户授权。

/** 材料类别闭集。 */
export const CATEGORIES = ['user-authority', 'task-context', 'tool-evidence', 'summary', 'pending-input', 'action'];

/** 来源角色：当前会话、直接父会话、根会话。 */
export const ROLES = ['current', 'parent', 'root'];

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
 * 判定一条会话事件的来源类别。
 * @param {{type: string, data?: any}} event
 * @returns {{category: typeof CATEGORIES[number] | 'skip', sourceKind?: string, unknown?: boolean}}
 */
export function classifyEvent(event) {
  const type = event?.type;
  const data = event?.data ?? {};
  const sourceKind = messageOf(event)?.source?.kind ?? (typeof data?.source?.kind === 'string' ? data.source.kind : undefined);
  switch (type) {
    case 'user/message': {
      if (sourceKind === COMPACT_CHECKPOINT_SOURCE) return { category: 'summary', sourceKind };
      if (sourceKind === HUMAN_SOURCE || sourceKind === INSTRUCTIONS_SOURCE || sourceKind === QUESTION_REPLY_SOURCE) return { category: 'user-authority', sourceKind };
      if (sourceKind === AGENT_MESSAGE_SOURCE) return { category: 'task-context', sourceKind };
      // 未知来源一律按执行证据处理并标注未知（design §3.2）。
      return { category: 'tool-evidence', sourceKind, unknown: true };
    }
    case 'developer/message':
      return { category: 'user-authority', sourceKind: 'developer' };
    case 'assistant/message':
      return { category: 'tool-evidence', sourceKind: 'model' };
    case 'tool/call':
    case 'tool/ptc-dispatch-start':
    case 'tool/result':
    case 'tool/ptc-dispatch':
      return { category: 'tool-evidence', sourceKind: 'tool' };
    case 'compaction/summary':
      return { category: 'summary', sourceKind: 'compaction' };
    case 'subagent/descriptor':
      return { category: 'task-context', sourceKind: 'subagent-descriptor' };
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
 * @returns {boolean}
 */
export function isRelevantChange(event) {
  const { category } = classifyEvent(event);
  return category === 'user-authority' || category === 'task-context' || category === 'summary';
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
  return message?.source?.kind === HUMAN_SOURCE && message.source.rpcId !== undefined;
}

/**
 * 从一批事件中提取锚点（design §3.3 第 5 步）。只保存定位与文本，不保存完整事件。
 * @param {readonly {seq: number, type: string, time?: number, data?: any, category?: string}[]} events - 按 seq 升序且已分类。
 * @param {'current' | 'parent' | 'root'} role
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
    return { seq: event.seq, time: event.time, type: event.type, sourceKind: event.sourceKind ?? message?.source?.kind, text: textOf(message?.content) };
  };
  for (const event of events) {
    anchors.counts.events += 1;
    switch (event.category) {
      case 'user-authority': {
        anchors.counts.userAuthority += 1;
        const message = messageOf(event);
        const kind = message?.source?.kind;
        const entry = item(event);
        if (kind === HUMAN_SOURCE) {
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
        if (event.sourceKind === AGENT_MESSAGE_SOURCE || event.type === 'subagent/descriptor') {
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
  const tail = (key, max) => [...(previous[key] ?? []), ...(next[key] ?? [])].slice(-max);
  const counts = {};
  for (const key of Object.keys(previous.counts ?? {})) counts[key] = (previous.counts?.[key] ?? 0) + (next.counts?.[key] ?? 0);
  return {
    role: next.role ?? previous.role,
    earliestUserDelegation: previous.earliestUserDelegation ?? next.earliestUserDelegation,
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
