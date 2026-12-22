/**
 * 本次审查的任务身份（design §12.1 迁移后的纯函数）。
 *
 * 从装配上界内的材料与当前会话头确定任务身份；跨审批参考往次分析已移入暂缓，
 * 但任务身份仍由材料装配记录并随提取缓存保留。无法确认或历史不完整时标记
 * `ok:false`，不为旧分析重建身份。
 *
 * @module dsh-approve-for-me/core/task-identity
 */
import { createHash } from 'node:crypto';

function digestOf(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 24);
}

function parseJson(text) {
  if (typeof text !== 'string') return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

/**
 * 从本次装配上界内的材料与当前会话头确定任务身份（design §12.1）。
 * 无法确认或历史不完整时标记 `ok:false`，调用方据此不复用旧分析，也不为旧分析重建身份。
 */
export function taskIdentityOf({ header, sessionId, kind, blocks, historyComplete = false, priorComplete }) {
  const list = Array.isArray(blocks) ? blocks.filter((block) => block?.sessionId === sessionId && block?.role === 'current') : [];
  const session = {
    id: sessionId,
    createdAt: typeof header?.createdAt === 'string' ? header.createdAt : null,
    origin: typeof header?.origin === 'string' ? header.origin : null,
    parentSession: typeof header?.parentSession === 'string' ? header.parentSession : null,
    isSeeded: header?.isSeeded === true,
    cwd: typeof header?.cwd === 'string' ? header.cwd : null,
    delegationDepth: header?.delegationDepth ?? null,
  };
  if (kind !== 'main' && kind !== 'fork' && kind !== 'subagent') {
    return { ok: false, reason: 'session-kind-ambiguous', session, kind: kind ?? 'ambiguous' };
  }
  const taskBlocks = list.filter((block) => block.type === 'user/message' && typeof block.messageId === 'string' && block.messageId.length > 0);
  let start;
  if (kind === 'subagent') {
    const starts = taskBlocks.filter((block) => block.sourceKind === 'agent-message' && (!session.parentSession || block.facts?.senderSessionId === session.parentSession));
    starts.sort((a, b) => (b.seq ?? -1) - (a.seq ?? -1));
    start = starts[0];
    if (start === undefined) return { ok: false, reason: 'task-start-missing', session, kind };
    if (session.parentSession === null) return { ok: false, reason: 'delegation-unverified', session, kind };
  } else {
    const starts = taskBlocks.filter((block) => block.sourceKind === 'user');
    starts.sort((a, b) => (b.seq ?? -1) - (a.seq ?? -1));
    start = starts[0];
    if (start === undefined) return { ok: false, reason: 'task-start-missing', session, kind };
  }
  const sameSeq = taskBlocks.filter((block) => block.seq === start.seq && block.messageId !== start.messageId);
  if (sameSeq.length > 0) return { ok: false, reason: 'multiple-task-starts', session, kind };

  let goalValid = true;
  let goalBlock;
  for (const block of list) {
    if (block.sourceKind !== 'goal-change') continue;
    if (typeof block.note === 'string' && block.note.includes('版本或历史不完整')) goalValid = false;
    if (goalBlock === undefined || (block.seq ?? -1) >= (goalBlock.seq ?? -1)) goalBlock = block;
  }
  let goal = null;
  if (goalBlock !== undefined) {
    const data = parseJson(goalBlock.text);
    if (data === undefined || typeof data.operation !== 'string') return { ok: false, reason: 'goal-unverified', session, kind };
    if (data.operation !== 'clear') {
      const g = data.goal;
      if (!g || typeof g.id !== 'string' || !Number.isSafeInteger(g.revision)) return { ok: false, reason: 'goal-unverified', session, kind };
      goal = { id: g.id, revision: g.revision, phase: typeof g.phase === 'string' ? g.phase : null };
    }
    if (!goalValid) return { ok: false, reason: 'goal-history-incomplete', session, kind };
  }
  let planModeBlock;
  let planBlock;
  for (const block of list) {
    if (block.sourceKind === 'plan-mode' && (planModeBlock === undefined || (block.seq ?? -1) >= (planModeBlock.seq ?? -1))) planModeBlock = block;
    if (block.sourceKind === 'plan-review') {
      const data = parseJson(block.text);
      if (data !== undefined && typeof data.plan === 'string' && typeof data.callId === 'string') {
        if (planBlock === undefined || (block.seq ?? -1) >= (planBlock.seq ?? -1)) planBlock = { seq: block.seq ?? -1, data };
      }
    }
  }
  const planMode = planModeBlock === undefined ? null : digestOf(planModeBlock.text ?? '');
  const plan = planBlock === undefined ? null : { callId: planBlock.data.callId, planSeq: planBlock.data.planSeq ?? null, digest: digestOf(planBlock.data.plan) };
  const controlComplete = historyComplete === true && (priorComplete === undefined || priorComplete === true);
  if (!controlComplete) return { ok: false, reason: 'control-history-incomplete', session, kind };
  const taskKey = digestOf({
    session,
    kind,
    start: {
      messageId: start.messageId,
      seq: start.seq ?? null,
      sourceKind: start.sourceKind,
      senderSessionId: start.facts?.senderSessionId ?? null,
      ...(start.facts?.rpcId === undefined ? {} : { rpcId: start.facts.rpcId }),
      ...(start.facts?.principal === undefined ? {} : { principal: start.facts.principal }),
    },
    goal,
    planMode,
    plan,
  });
  return {
    ok: true,
    session,
    kind,
    key: taskKey,
    controlComplete: true,
    start: {
      messageId: start.messageId,
      seq: start.seq ?? null,
      sourceKind: start.sourceKind,
      ...(start.facts?.senderSessionId === undefined ? {} : { senderSessionId: start.facts.senderSessionId }),
      ...(start.facts?.rpcId === undefined ? {} : { rpcId: start.facts.rpcId }),
      ...(start.facts?.principal === undefined ? {} : { principal: start.facts.principal }),
    },
    goal,
    plan,
    planMode,
  };
}
