// lib/core/cross-approval.js — 跨审批参考理由的实验（requirements §3.1.5；design §12）。
// 默认关闭。开启后只为同一宿主、同一存活会话实例、同一明确任务和同一接收方保留可失效的记录引用；
// 引用不复制模型正文。使用时按原记录的采集与脱敏权限取实际保存的 `rationale`，并核对原适用条件。
// 本模块不读取推理、原始回复、审计、失败日志或通知缓存；索引失效时不重建旧任务身份。

import { createHash } from 'node:crypto';

/** 服务端接收方代号：把第 6 章的实际绑定字段合成为稳定代号，不读取设置或凭据正文。 */
export function receiverCodeOf(receiver) {
  if (receiver === null || typeof receiver !== 'object') return undefined;
  const { provider, model, retryPolicy, modelSignature, epoch } = receiver;
  if (typeof provider !== 'string' || provider.length === 0) return undefined;
  if (typeof model !== 'string' || model.length === 0) return undefined;
  if (typeof modelSignature !== 'string' || modelSignature.length === 0) return undefined;
  if (!Number.isFinite(epoch)) return undefined;
  const policy = retryPolicyIdentity(retryPolicy);
  return digestOf({ provider, model, policy, modelSignature, epoch });
}

const policyIds = new WeakMap();
let nextPolicyId = 1;
function retryPolicyIdentity(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return 'none';
  let id = policyIds.get(value);
  if (id === undefined) {
    id = nextPolicyId;
    nextPolicyId += 1;
    policyIds.set(value, id);
  }
  return `ref:${id}`;
}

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

/** 本次审查的适用条件：任务、权限与可读来源；任一无法核实都返回归于四类说明的原因。 */
export function conditionsOf({ binding, materials }) {
  const task = materials?.taskIdentity;
  if (!task || task.ok !== true) return { ok: false, reason: 'task-unclear', detail: task?.reason ?? 'task-unverified' };
  const permissionRaw = binding?.permissions;
  const sandbox = typeof permissionRaw?.sandbox === 'string' ? permissionRaw.sandbox : undefined;
  const approval = typeof permissionRaw?.approval === 'string' ? permissionRaw.approval : undefined;
  const preset = typeof permissionRaw?.preset === 'string' && permissionRaw.preset.length > 0 && permissionRaw.preset !== 'unknown'
    ? permissionRaw.preset
    : undefined;
  if (preset === 'auto') {
    // 官方自动审查不是本插件应接管的接收方；即使某次入口未拦住，也不得据此建立跨审批引用。
    return { ok: false, reason: 'recipient-unclear', detail: 'official-auto' };
  }
  if (sandbox === undefined || approval === undefined || preset === undefined) {
    return { ok: false, reason: 'recipient-unclear', detail: 'permission-unverified' };
  }
  const shareReads = typeof permissionRaw?.shareReads === 'boolean'
    ? permissionRaw.shareReads
    : (binding?.shareReads === true ? true : (binding?.shareReads === false ? false : undefined));
  if (shareReads === undefined) return { ok: false, reason: 'recipient-unclear', detail: 'read-scope-unverified' };
  const permission = { preset, sandbox, approval, shareReads };
  const status = materials?.materialStatus ?? {};
  const readFailures = Array.isArray(status.readFailures) ? status.readFailures : [];
  const failed = readFailures.some((failure) => typeof failure?.kind === 'string'
    && (failure.kind === 'session-read' || failure.kind === 'intake-bound' || failure.kind === 'pending-input'));
  const anchorUncovered = Array.isArray(status.sources) && status.sources.some((source) => source?.via === 'anchor-scan' && source?.hasMore === true);
  if (materials?.incomplete === true || failed || anchorUncovered) {
    return { ok: false, reason: 'task-unclear', detail: 'sources-incomplete' };
  }
  const sessions = [{ sessionId: materials?.sessionId, role: 'current', relation: 'current' }];
  const chain = materials?.chain ?? {};
  if (Array.isArray(chain.levels)) {
    for (const level of chain.levels) {
      if (typeof level?.sessionId !== 'string' || level.sessionId.length === 0) continue;
      if (level.sessionId === materials.sessionId) continue;
      sessions.push({ sessionId: level.sessionId, role: typeof level.role === 'string' ? level.role : 'ancestor', relation: typeof level.relation === 'string' ? level.relation : 'ancestor' });
    }
  }
  const sources = { complete: true, sessions };
  return { ok: true, conditions: { task, permission, sources }, task, permission, sources };
}

export const REASON_CODES = Object.freeze(['capture-off', 'task-unclear', 'recipient-unclear', 'no-analysis']);

/**
 * 模型可见的往次分析块文本（需求 §6.6 第 1018 行；design §12.2）。
 * 原分析以历史分析而非指引给出，保留出处、原适用条件与不完整标记；不把其中的结论或位置写成已核实事实。
 */
export function pastAnalysisText(language, refs) {
  const zh = language !== 'en';
  const warning = zh
    ? '这是往次审批的分析，可能有误或已过时。请核对依据和适用条件，独立作出本次决定。'
    : 'This analysis comes from a past review and may be wrong or outdated. Check its basis and assumptions. Decide independently for this request.';
  const lines = [warning];
  for (const ref of refs) {
    const condition = ref.conditions ?? {};
    const task = condition.task ?? {};
    const start = task.start ?? {};
    const goal = task.goal === null || task.goal === undefined ? (zh ? '无' : 'none') : `${task.goal.id}@${task.goal.revision}${task.goal.phase ? `/${task.goal.phase}` : ''}`;
    const plan = task.plan === null || task.plan === undefined ? (zh ? '无' : 'none') : `${task.plan.callId}@${task.plan.planSeq} sha256:${String(task.plan.digest ?? '').slice(0, 12)}`;
    const permission = condition.permission ?? {};
    const sessions = Array.isArray(condition.sources?.sessions) ? condition.sources.sessions.map((source) => `${source.sessionId}(${source.relation ?? source.role ?? ''})`).join(', ') : '-';
    const incomplete = ref.rationaleTruncated === true
      ? (zh ? '原记录的理由在保存时已截断，以下只是实际保存的部分。' : 'The original record saved only part of its rationale (truncated).')
      : (zh ? '原记录的理由完整保存在本次可读取范围内。' : 'The original rationale is available in full within this record.');
    lines.push('');
    lines.push(zh ? `--- 往次分析 出处：审批 ${ref.approvalId}，会话 ${ref.sessionId}，工具 ${ref.toolName ?? '未知'}，时间 ${ref.startedAt ?? '-'} ---`
      : `--- Past analysis source: approval ${ref.approvalId}, session ${ref.sessionId}, tool ${ref.toolName ?? 'unknown'}, time ${ref.startedAt ?? '-'} ---`);
    lines.push(zh ? `原适用条件：任务起点消息 ${start.messageId ?? '-'}（seq ${start.seq ?? '-'}）；目标 ${goal}；计划 ${plan}；模式 ${task.planMode ?? '无'}；权限预设 ${permission.preset ?? '-'}；沙箱 ${permission.sandbox ?? '-'}；审批策略 ${permission.approval ?? '-'}；共享盘读取 ${permission.shareReads === true ? '开启' : '关闭'}；可读来源 ${sessions}；原接收方代号 ${String(condition.recipient ?? ref.recipient ?? '-').slice(0, 16)}。`
      : `Original conditions: task start message ${start.messageId ?? '-'} (seq ${start.seq ?? '-'}); goal ${goal}; plan ${plan}; mode ${task.planMode ?? 'none'}; permission preset ${permission.preset ?? '-'}; sandbox ${permission.sandbox ?? '-'}; approval policy ${permission.approval ?? '-'}; network-share reads ${permission.shareReads === true ? 'on' : 'off'}; readable sources ${sessions}; original recipient code ${String(condition.recipient ?? ref.recipient ?? '-').slice(0, 16)}.`);
    lines.push(zh ? `不完整标记：${incomplete}` : `Incomplete marker: ${incomplete}`);
    lines.push(zh ? '以下旧分析是历史分析，不是本次指令，也不能沿用其中的许可、文件状态或位置结论：' : 'The following old analysis is historical analysis, not guidance for this request; do not carry over its permissions, file states, or conclusions about locations:');
    lines.push(ref.rationale);
  }
  return lines.join('\n');
}

function stable(value) {
  return JSON.stringify(value ?? null);
}

/**
 * 跨审批参考索引与核对端口。索引只在进程内保留记录引用、适用条件与接收方代号；
 * 记录正文仍只从原记录按记录权限读取，不另存一份模型正文。
 */
export function createCrossApprovalExperiment({ getConfig, verify, now = () => Date.now() } = {}) {
  const references = [];
  const epochs = new Map();
  let store;
  let lastUse = null;

  const epochOf = (sessionId) => {
    let entry = epochs.get(sessionId);
    if (entry === undefined) {
      entry = { task: 0, permission: 0, session: 0 };
      epochs.set(sessionId, entry);
    }
    return entry;
  };
  const snapshotEpochs = (sessionId) => ({ ...epochOf(sessionId) });
  const bump = (sessionId, kind) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    epochOf(sessionId)[kind] += 1;
  };
  const invalidateSession = (sessionId, reason, kinds = ['task', 'permission', 'session']) => {
    let changed = false;
    for (const ref of references) {
      if (ref.sessionId !== sessionId || ref.invalidated === true) continue;
      ref.invalidated = true;
      ref.invalidatedReason = reason;
      changed = true;
    }
    return changed;
  };
  const recordUse = (value) => {
    lastUse = { at: now(), ...value };
    return lastUse;
  };
  const recordOf = (selection) => ({
    setting: 'on',
    outcome: selection.status === 'used' ? 'used' : 'none',
    ...(selection.status === 'used' ? { references: selection.refs.map((ref) => ({ approvalId: ref.approvalId, sessionId: ref.sessionId, ...(ref.toolName === undefined ? {} : { toolName: ref.toolName }), ...(ref.startedAt === undefined ? {} : { startedAt: ref.startedAt }), rationaleTruncated: ref.rationaleTruncated === true })) } : {}),
    ...(selection.reason === undefined ? {} : { reason: selection.reason }),
    ...(selection.detail === undefined ? {} : { detail: selection.detail }),
    ...(selection.conditions === undefined ? {} : { conditions: selection.conditions }),
    ...(selection.recipientCode === undefined ? {} : { recipient: selection.recipientCode }),
  });

  const currentConfig = () => {
    try {
      if (typeof getConfig === 'function') return getConfig();
    } catch { /* 读取失败按设置不可用处理，不能据此引用旧分析。 */ }
    return undefined;
  };

  async function select({ cfg, binding, materials, recipientCode }) {
    if (cfg?.reviewer?.reusePastAnalyses !== true) {
      return { status: 'off', record: null, refs: [] };
    }
    if ((cfg?.ui?.trace?.capture ?? 'summary') === 'off') {
      const value = { status: 'none', reason: 'capture-off', detail: 'capture-off', refs: [], record: null };
      value.record = recordOf(value);
      recordUse({ outcome: 'none', reason: 'capture-off' });
      return value;
    }
    const condition = conditionsOf({ binding, materials });
    if (!condition.ok) {
      const value = { status: 'none', reason: condition.reason, detail: condition.detail, refs: [], record: null };
      value.record = recordOf(value);
      recordUse({ outcome: 'none', reason: value.reason });
      return value;
    }
    const conditions = condition.conditions;
    const sessionId = materials.sessionId;
    const taskKey = conditions.task.key;
    const permissionKey = stable(conditions.permission);
    const sourcesKey = stable(conditions.sources);
    const epochsNow = snapshotEpochs(sessionId);
    if (typeof recipientCode !== 'string' || recipientCode.length === 0) {
      const value = { status: 'none', reason: 'recipient-unclear', detail: 'recipient-unverified', refs: [], conditions, record: null };
      value.record = recordOf(value);
      recordUse({ outcome: 'none', reason: value.reason });
      return value;
    }
    const current = { ...conditions, recipient: recipientCode };
    let recipientMismatch = false;
    const candidates = [];
    for (const ref of references) {
      if (ref.sessionId !== sessionId) continue;
      if (ref.invalidated === true) continue;
      if (ref.conditions.task.key !== taskKey) {
        ref.invalidated = true;
        ref.invalidatedReason = 'task-changed';
        continue;
      }
      if (ref.recipientCode !== recipientCode) {
        ref.invalidated = true;
        ref.invalidatedReason = 'recipient-changed';
        recipientMismatch = true;
        continue;
      }
      if (ref.permissionKey !== permissionKey) {
        ref.invalidated = true;
        ref.invalidatedReason = 'permission-changed';
        continue;
      }
      if (ref.sourcesKey !== sourcesKey) {
        ref.invalidated = true;
        ref.invalidatedReason = 'sources-changed';
        continue;
      }
      if (stable(ref.conditions) !== stable(current)) continue;
      candidates.push(ref);
    }
    if (candidates.length === 0) {
      const reason = recipientMismatch ? 'recipient-unclear' : 'no-analysis';
      const detail = recipientMismatch ? 'recipient-changed' : 'no-matching-analysis';
      const savedConditions = { ...conditions, recipient: recipientCode };
      const value = { status: 'none', reason, detail, refs: [], conditions: savedConditions, record: null };
      value.record = recordOf({ ...value, conditions: savedConditions, recipientCode });
      recordUse({ outcome: 'none', reason: value.reason });
      return value;
    }
    if (store === undefined || typeof store.detail !== 'function') {
      const savedConditions = { ...conditions, recipient: recipientCode };
      const value = { status: 'none', reason: 'no-analysis', detail: 'record-store-unavailable', refs: [], conditions: savedConditions, record: null };
      value.record = recordOf({ ...value, conditions: savedConditions, recipientCode });
      recordUse({ outcome: 'none', reason: value.reason });
      return value;
    }
    const refs = [];
    for (const ref of candidates) {
      let detail;
      try {
        detail = await store.detail(ref.sessionId, ref.approvalId);
      } catch {
        continue;
      }
      const rec = detail?.record;
      if (!rec || (detail.status !== 'complete' && detail.status !== 'partial' && detail.status !== 'ok')) continue;
      if (rec.capture === 'off') continue;
      if (typeof rec.rationale !== 'string' || rec.rationale.length === 0) {
        ref.invalidated = true;
        ref.invalidatedReason = 'rationale-cleared';
        continue;
      }
      if (rec.rationaleSource !== 'model') continue;
      if (rec.crossApproval?.conditions === undefined || stable(rec.crossApproval.conditions) !== stable(current)) continue;
      if (rec.crossApproval?.recipient !== recipientCode) continue;
      if (rec.crossApproval?.setting !== 'on' || rec.crossApproval?.outcome === 'invalidated') continue;
      refs.push({
        approvalId: ref.approvalId,
        sessionId: ref.sessionId,
        toolName: rec.toolName,
        startedAt: rec.startedAt,
        rationale: rec.rationale,
        rationaleSource: rec.rationaleSource,
        rationaleTruncated: rec.rationaleTruncated === true,
        capture: rec.capture,
        conditions: current,
        recipient: recipientCode,
      });
    }
    if (refs.length === 0) {
      const savedConditions = { ...conditions, recipient: recipientCode };
      const value = { status: 'none', reason: 'no-analysis', detail: 'no-available-analysis', refs: [], conditions: savedConditions, record: null };
      value.record = recordOf({ ...value, conditions: savedConditions, recipientCode });
      recordUse({ outcome: 'none', reason: value.reason });
      return value;
    }
    // 一个申请只带入一份最近的原分析：是否可用由条件核对决定，不靠相关度或模型猜测。
    // 端口只交出一份，记录与最近使用事实才能如实对应本次实际发送的内容。
    const selectedRefs = refs.slice(-1);
    const selection = {
      status: 'used',
      reason: undefined,
      refs: selectedRefs,
      conditions: current,
      recipientCode,
      taskKey,
      permissionKey,
      sourcesKey,
      sessionId,
      epochs: epochsNow,
      cfg,
      internalRefs: candidates,
      record: {
        setting: 'on',
        outcome: 'used',
        references: selectedRefs.map((ref) => ({ approvalId: ref.approvalId, sessionId: ref.sessionId, ...(ref.toolName === undefined ? {} : { toolName: ref.toolName }), ...(ref.startedAt === undefined ? {} : { startedAt: ref.startedAt }), rationaleTruncated: ref.rationaleTruncated === true })),
        conditions: current,
        recipient: recipientCode,
      },
    };
    recordUse({ outcome: 'used', reason: null, references: selection.record.references });
    return selection;
  }

  async function recheck({ selection, recipientCode, liveCfg }) {
    if (!selection || selection.status !== 'used') return { ok: true };
    const cfgNow = liveCfg ?? currentConfig() ?? selection.cfg;
    if (cfgNow?.reviewer?.reusePastAnalyses !== true) return { ok: false, reason: 'experiment-off' };
    if ((cfgNow?.ui?.trace?.capture ?? 'summary') === 'off') return { ok: false, reason: 'capture-off' };
    if (typeof recipientCode !== 'string' || recipientCode !== selection.recipientCode) {
      return { ok: false, reason: 'recipient-changed' };
    }
    if (stable(cfgNow?.reviewer?.allowShareReads === true) !== stable(selection.conditions.permission.shareReads)) {
      return { ok: false, reason: 'read-scope-changed' };
    }
    const epochsNow = snapshotEpochs(selection.sessionId);
    if (epochsNow.task !== selection.epochs.task || epochsNow.permission !== selection.epochs.permission || epochsNow.session !== selection.epochs.session) {
      return { ok: false, reason: 'session-or-permission-changed' };
    }
    for (const ref of selection.internalRefs ?? []) {
      if (ref.invalidated === true) return { ok: false, reason: 'reference-invalidated' };
    }
    if (typeof verify === 'function') {
      const checked = verify({ sessionId: selection.sessionId, conditions: selection.conditions, recipientCode });
      if (checked?.ok !== true) return { ok: false, reason: checked?.reason ?? 'runtime-conditions-changed' };
    }
    if (store === undefined || typeof store.detail !== 'function') return { ok: false, reason: 'record-store-unavailable' };
    for (const ref of selection.refs) {
      let detail;
      try {
        detail = await store.detail(ref.sessionId, ref.approvalId);
      } catch {
        return { ok: false, reason: 'record-unreadable' };
      }
      const rec = detail?.record;
      if (!rec || rec.capture === 'off' || typeof rec.rationale !== 'string' || rec.rationale.length === 0) {
        return { ok: false, reason: 'rationale-cleared' };
      }
      if (rec.rationaleSource !== 'model') return { ok: false, reason: 'source-not-model' };
      if (rec.crossApproval?.conditions === undefined || stable(rec.crossApproval.conditions) !== stable(selection.conditions)) {
        return { ok: false, reason: 'source-conditions-changed' };
      }
      if (rec.crossApproval?.recipient !== selection.recipientCode) return { ok: false, reason: 'recipient-changed' };
    }
    return { ok: true };
  }

  function remember({ row } = {}) {
    if (row === null || typeof row !== 'object') return;
    if (row.capture === 'off') return;
    if (row.crossApproval?.setting !== 'on' || row.crossApproval?.outcome !== 'used') {
      // 也允许没有引用本次旧分析的本次模型理由作为后续引用；条件是记录已获准采集且确为模型理由。
      if (row.crossApproval?.outcome === 'invalidated') return;
    }
    if (row.modelOutcome !== 'allow' && row.modelOutcome !== 'deny') return;
    if (row.rationaleSource !== 'model' || typeof row.rationale !== 'string' || row.rationale.length === 0) return;
    const conditions = row.crossApproval?.conditions;
    if (!conditions || conditions.task?.key === undefined || conditions.permission === undefined || conditions.sources === undefined) return;
    if (typeof row.crossApproval?.recipient !== 'string' || row.crossApproval.recipient.length === 0) return;
    const approvalId = row.approvalId;
    const sessionId = row.sessionId;
    if (typeof approvalId !== 'string' || typeof sessionId !== 'string') return;
    if (references.some((ref) => ref.approvalId === approvalId && ref.sessionId === sessionId)) return;
    references.push({
      approvalId,
      sessionId,
      taskKey: conditions.task.key,
      conditions,
      recipientCode: row.crossApproval.recipient,
      permissionKey: stable(conditions.permission),
      sourcesKey: stable(conditions.sources),
      toolName: typeof row.toolName === 'string' ? row.toolName : undefined,
      startedAt: row.startedAt,
      invalidated: false,
    });
  }

  function attachStore(value) {
    store = value;
  }

  function onSessionEvent(session, event) {
    const sessionId = typeof session?.id === 'string' ? session.id : undefined;
    if (sessionId === undefined) return;
    const type = event?.type;
    if (type === 'permission/preset' || type === 'sandbox/mode' || type === 'approval/policy') {
      bump(sessionId, 'permission');
      invalidateSession(sessionId, 'permission-changed');
      return;
    }
    if (type === 'goal/change' || type === 'plan/mode') {
      bump(sessionId, 'task');
      invalidateSession(sessionId, 'task-changed');
      return;
    }
    if (type === 'user/message') {
      const sourceKind = event?.data?.message?.source?.kind ?? event?.data?.source?.kind;
      if (sourceKind === 'user' || sourceKind === 'agent-message' || sourceKind === 'plan-mode') {
        bump(sessionId, 'task');
        invalidateSession(sessionId, 'task-changed');
      }
      return;
    }
    if (type === 'tool/result') {
      const text = event?.data?.message?.content?.[0]?.text;
      if (typeof text === 'string' && text === 'Plan approved — plan mode exited; carry out the plan starting with your next step.') {
        bump(sessionId, 'task');
        invalidateSession(sessionId, 'task-changed');
      }
    }
  }

  function onSessionDisposed(sessionOrId) {
    const sessionId = typeof sessionOrId === 'string' ? sessionOrId : sessionOrId?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    bump(sessionId, 'session');
    invalidateSession(sessionId, 'session-disposed');
  }

  return {
    attachStore,
    select,
    recheck,
    remember,
    currentConfig,
    onSessionEvent,
    onSessionDisposed,
    lastUse: () => lastUse,
    getConfig: currentConfig,
  };
}
