import assert from 'node:assert/strict';
import test from 'node:test';
import { createReviewer } from '../lib/core/reviewer.js';
import {
  conditionsOf,
  createCrossApprovalExperiment,
  pastAnalysisText,
  receiverCodeOf,
  taskIdentityOf,
} from '../lib/core/cross-approval.js';
import { attachHostPrepareCall } from './helpers/host-llm.mjs';

const header = { id: 's1', createdAt: '2026-12-21T00:00:00.000Z', origin: 'main', parentSession: undefined, isSeeded: false, cwd: 'D:/workspace', delegationDepth: 0 };

function blocks({ start = 'm1', goal, plan, extra = [] } = {}) {
  const list = [
    { sessionId: 's1', role: 'current', seq: 1, type: 'user/message', sourceKind: 'user', messageId: start, text: '请完成写入并核对结果', category: 'user-authority' },
    ...extra,
  ];
  if (goal !== undefined) {
    list.push({ sessionId: 's1', role: 'current', seq: 4, type: 'goal/change', sourceKind: 'goal-change', category: 'task-context', text: JSON.stringify(goal), messageId: undefined });
  }
  if (plan !== undefined) {
    list.push({ sessionId: 's1', role: 'current', seq: 5, type: 'tool/result', sourceKind: 'plan-review', category: 'task-context', text: JSON.stringify(plan) });
  }
  return list;
}

function identityOf(options = {}, historyComplete = true) {
  return taskIdentityOf({ header, sessionId: 's1', kind: 'main', blocks: blocks(options), historyComplete });
}

function materialsOf(identity) {
  return {
    sessionId: 's1',
    incomplete: false,
    taskIdentity: identity,
    chain: { levels: [] },
    materialStatus: { sources: [{ sessionId: 's1', role: 'current', via: 'window', hasMore: false }], readFailures: [], omissions: [], notes: [] },
  };
}

function bindingOf(overrides = {}) {
  return {
    permissions: { preset: 'ask', sandbox: 'workspace-write', approval: 'ask', shareReads: false },
    ...overrides,
  };
}

function config(overrides = {}) {
  return {
    reviewer: { reusePastAnalyses: true, allowShareReads: false, ...(overrides.reviewer ?? {}) },
    ui: { trace: { capture: 'summary', ...(overrides.trace ?? {}) } },
  };
}

function receiver(overrides = {}) {
  return { provider: 'p', model: 'reviewer', retryPolicy: {}, modelSignature: 'sig', epoch: 3, ...overrides };
}

function fakeStore(records = new Map()) {
  return {
    records,
    async detail(sessionId, approvalId) {
      const row = this.records.get(`${sessionId}:${approvalId}`);
      return row === undefined ? { status: 'not-found' } : { status: 'complete', record: row };
    },
  };
}

test('任务身份：同一存活实例与起点消息稳定；换直接委托、目标或计划改变即换身份；历史不完整或起点不明时不确认', () => {
  const first = identityOf();
  assert.equal(first.ok, true);
  assert.equal(first.start.messageId, 'm1');
  assert.equal(identityOf().key, first.key, '同一输入重复计算得到同一任务身份');
  assert.notEqual(identityOf({ start: 'm2' }).key, first.key, '新的直接委托改变任务身份');
  const goal = { operation: 'set', goal: { id: 'g1', revision: 2, phase: 'active', objective: '完成写入' } };
  const withGoal = identityOf({ goal });
  assert.equal(withGoal.ok, true, '目标可核对时仍是同一任务');
  assert.notEqual(withGoal.key, first.key, '目标改变后不沿用旧身份');
  assert.notEqual(withGoal.key, identityOf({ goal: { ...goal, goal: { ...goal.goal, revision: 3 } } }).key, '目标修订变化即换身份');
  const plan = { decision: 'Plan approved', callId: 'call-1', planSeq: 1, plan: '- step one' };
  assert.notEqual(identityOf({ plan }).key, withGoal.key, '新增批准计划改变身份');
  assert.equal(identityOf({ start: 'm1', extra: [{ sessionId: 's1', role: 'current', seq: 1, type: 'user/message', sourceKind: 'user', messageId: 'm9', text: '另一个任务' }] }).ok, false, '同一输入无法区分多个独立任务起点时不确认');
  assert.equal(identityOf({}, false).ok, false, '历史未完整覆盖时不确认');
  assert.equal(taskIdentityOf({
    header,
    sessionId: 's1',
    kind: 'main',
    historyComplete: true,
    blocks: [
      { sessionId: 's1', role: 'current', seq: 1, type: 'user/message', sourceKind: 'user', messageId: 'm1', text: '任务', category: 'user-authority' },
      { sessionId: 's1', role: 'current', seq: 4, type: 'goal/change', sourceKind: 'goal-change', note: '目标版本或历史不完整', text: JSON.stringify(goal), category: 'task-context' },
    ],
  }).ok, false, '目标历史不完整不确认');
  assert.equal(taskIdentityOf({ header, sessionId: 's1', kind: 'main', blocks: [], historyComplete: true }).ok, false, '没有起点消息不确认');
  const sub = { ...header, origin: 'subagent', parentSession: 'p1', id: 'child', delegationDepth: 1 };
  assert.equal(taskIdentityOf({ header: sub, sessionId: 'child', kind: 'subagent', blocks: [{ sessionId: 'child', role: 'current', seq: 1, type: 'user/message', sourceKind: 'agent-message', messageId: 'am1', facts: { senderSessionId: 'p1' }, text: '任务' }], historyComplete: true }).ok, true, '同父会话的委派起点可核对');
  assert.equal(taskIdentityOf({ header: sub, sessionId: 'child', kind: 'subagent', blocks: [{ sessionId: 'child', role: 'current', seq: 1, type: 'user/message', sourceKind: 'agent-message', messageId: 'am1', facts: { senderSessionId: 'other' }, text: '任务' }], historyComplete: true }).ok, false, '委派起点来自非父会话不确认');
});

test('适用条件：缺任务、权限或可读来源时不引用；来源不完整与跨会话链按快照保存', () => {
  const identity = identityOf();
  const materials = materialsOf(identity);
  const ok = conditionsOf({ binding: bindingOf(), materials });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.conditions.sources.sessions, [{ sessionId: 's1', role: 'current', relation: 'current' }]);
  assert.equal(conditionsOf({ binding: bindingOf({ permissions: undefined }), materials }).reason, 'recipient-unclear');
  assert.equal(conditionsOf({ binding: bindingOf({ permissions: { preset: 'auto', sandbox: 'workspace-write', approval: 'ask', shareReads: false } }), materials }).detail, 'official-auto', '官方 auto 不建立跨审批引用');
  assert.equal(conditionsOf({ binding: bindingOf(), materials: { ...materials, taskIdentity: identityOf({}, false) } }).reason, 'task-unclear');
  const withReadFailure = { ...materials, materialStatus: { ...materials.materialStatus, readFailures: [{ kind: 'session-read', reason: '读不到' }] } };
  assert.equal(conditionsOf({ binding: bindingOf(), materials: withReadFailure }).reason, 'task-unclear');
  const withChain = { ...materials, chain: { levels: [{ sessionId: 'root', role: 'ancestor', relation: 'delegation-root' }] } };
  const chained = conditionsOf({ binding: bindingOf(), materials: withChain });
  assert.equal(chained.ok, true);
  assert.deepEqual(chained.conditions.sources.sessions.map((source) => source.sessionId), ['s1', 'root']);
});

test('默认关闭不复用、不记录引用；开启后同一任务与接收方取得原记录实际 rationale，发送前重新核对可失效', async () => {
  const identity = identityOf();
  const materials = materialsOf(identity);
  const binding = bindingOf();
  const recipient = receiverCodeOf(receiver());
  assert.equal(typeof recipient, 'string');
  const store = fakeStore();
  const port = createCrossApprovalExperiment({ getConfig: () => config() });
  port.attachStore(store);

  const off = await port.select({ cfg: { reviewer: { reusePastAnalyses: false }, ui: { trace: { capture: 'summary' } } }, binding, materials, recipientCode: recipient });
  assert.equal(off.status, 'off');
  assert.equal(port.lastUse(), null, '关闭时不记录任何引用或模型正文');

  const first = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  assert.equal(first.status, 'none');
  assert.equal(first.reason, 'no-analysis');
  assert.equal(store.records.size, 0);
  const row = {
    approvalId: 'a1', sessionId: 's1', toolName: 'pwsh', startedAt: 1, modelOutcome: 'allow', rationale: '先检查目标目录，再写入结果。',
    rationaleSource: 'model', capture: 'summary', crossApproval: first.record,
  };
  store.records.set('s1:a1', row);
  port.remember({ row });
  assert.equal(port.lastUse().outcome, 'none');

  const used = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  assert.equal(used.status, 'used');
  assert.equal(used.refs.length, 1);
  assert.equal(used.refs[0].rationale, row.rationale, '正文取自原记录，不存副本');
  assert.equal(used.refs[0].rationaleSource, 'model');
  assert.deepEqual(used.record.references.map((ref) => ref.approvalId), ['a1']);
  assert.equal(JSON.stringify(used.record).includes('先检查目标目录'), false, '引用记录只留标识与条件，不复制理由正文');
  assert.equal(JSON.stringify(port.lastUse()).includes('先检查目标目录'), false, '最近使用事实也不含理由正文');
  assert.equal(Object.prototype.hasOwnProperty.call(port, 'references'), false, '端口不暴露内部引用正文');
  assert.equal(port.lastUse().outcome, 'used');

  const same = await port.recheck({ selection: used, recipientCode: recipient, liveCfg: config() });
  assert.equal(same.ok, true);
  const changed = await port.recheck({ selection: used, recipientCode: receiverCodeOf(receiver({ epoch: 4 })), liveCfg: config() });
  assert.equal(changed.ok, false);
  assert.equal(changed.reason, 'recipient-changed');
  // 仅重新选回同名模型（新代次）不能恢复：后续选择把旧引用失效，再回原代号也没有可用项。
  const changedSelect = await port.select({ cfg: config(), binding, materials, recipientCode: receiverCodeOf(receiver({ epoch: 4 })) });
  assert.equal(changedSelect.status, 'none');
  assert.equal(changedSelect.reason, 'recipient-unclear');
  const back = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  assert.equal(back.status, 'none', '重新选回同名模型不恢复已失效引用');
});

test('同任务多条可用记录只带入最近一份，记录与最近使用事实都只列实际发送的那份', async () => {
  const materials = materialsOf(identityOf());
  const binding = bindingOf();
  const recipient = receiverCodeOf(receiver());
  const store = fakeStore();
  const port = createCrossApprovalExperiment({ getConfig: () => config() });
  port.attachStore(store);
  const initial = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  const base = { sessionId: 's1', toolName: 'pwsh', startedAt: 1, modelOutcome: 'allow', rationale: '旧理由一', rationaleSource: 'model', capture: 'summary', crossApproval: initial.record };
  const first = { ...base, approvalId: 'a1' };
  const second = { ...base, approvalId: 'a2', startedAt: 2, rationale: '旧理由二' };
  store.records.set('s1:a1', first);
  store.records.set('s1:a2', second);
  port.remember({ row: first });
  port.remember({ row: second });
  const used = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  assert.equal(used.status, 'used');
  assert.equal(used.refs.length, 1, '一个申请只带入一份原理由');
  assert.equal(used.refs[0].approvalId, 'a2');
  assert.deepEqual(used.record.references.map((ref) => ref.approvalId), ['a2']);
  assert.equal(port.lastUse().references.length, 1, '最近使用事实不列未实际发送的旧记录');
  assert.equal(JSON.stringify(used.record).includes('旧理由'), false, '记录不复制理由正文');
});

test('原记录正文被清理或采集改为 off 时不再引用；记录条件不一致时重新核对失败', async () => {
  const identity = identityOf();
  const materials = materialsOf(identity);
  const binding = bindingOf();
  const recipient = receiverCodeOf(receiver());
  const store = fakeStore();
  const port = createCrossApprovalExperiment({ getConfig: () => config() });
  port.attachStore(store);
  const initial = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  const row = { approvalId: 'a1', sessionId: 's1', toolName: 'pwsh', startedAt: 1, modelOutcome: 'allow', rationale: '旧理由', rationaleSource: 'model', capture: 'summary', crossApproval: initial.record };
  store.records.set('s1:a1', row);
  port.remember({ row });
  const used = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  assert.equal(used.status, 'used');

  // 旧记录没有获准保存的适用条件与接收方代号时，不能凭现有理由正文补成可用分析。
  delete row.crossApproval;
  const legacy = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  assert.equal(legacy.status, 'none');
  assert.equal(legacy.reason, 'no-analysis', '未获准采集的旧记录不作为往次分析');
  row.crossApproval = initial.record;

  row.rationale = '';
  const cleared = await port.recheck({ selection: used, recipientCode: recipient, liveCfg: config() });
  assert.equal(cleared.ok, false, '原记录正文已清理时不能继续引用');
  assert.equal(cleared.reason, 'rationale-cleared');
  const noContent = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  assert.equal(noContent.status, 'none', '正文已清理的记录不再作为分析引用');
  assert.equal(noContent.reason, 'no-analysis');
  row.rationale = '旧理由';

  row.capture = 'off';
  const captureOff = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  assert.equal(captureOff.status, 'none');
  assert.equal(captureOff.reason, 'no-analysis');
  row.capture = 'summary';

  // 关闭详情采集时新审批不用旧分析；这不是把开关关成“实验关闭”。
  const offCapture = await port.select({ cfg: config({ trace: { capture: 'off' } }), binding, materials, recipientCode: recipient });
  assert.equal(offCapture.status, 'none');
  assert.equal(offCapture.reason, 'capture-off');
});

test('关闭详情采集、任务或权限事件、来源变化和记录条件变化都使引用不可用；关闭实验后新审批不再引用', async () => {
  const identity = identityOf();
  const materials = materialsOf(identity);
  const binding = bindingOf();
  const recipient = receiverCodeOf(receiver());
  const store = fakeStore();
  const port = createCrossApprovalExperiment({ getConfig: () => config() });
  port.attachStore(store);
  const initial = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  const row = { approvalId: 'a1', sessionId: 's1', toolName: 'pwsh', startedAt: 1, modelOutcome: 'allow', rationale: '旧理由', rationaleSource: 'model', capture: 'summary', crossApproval: initial.record };
  store.records.set('s1:a1', row);
  port.remember({ row });
  const used = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  assert.equal(used.status, 'used');

  port.onSessionEvent({ id: 's1' }, { type: 'permission/preset' });
  const afterPermission = await port.select({ cfg: config(), binding, materials, recipientCode: recipient });
  assert.equal(afterPermission.status, 'none', '权限变化后旧引用失效');
  const recheckAfterPermission = await port.recheck({ selection: used, recipientCode: recipient, liveCfg: config() });
  assert.equal(recheckAfterPermission.ok, false, '在途选择在权限事件后也不能继续');

  const newTask = identityOf({ start: 'm2' });
  const switched = await port.select({ cfg: config(), binding, materials: materialsOf(newTask), recipientCode: recipient });
  assert.equal(switched.status, 'none', '新直接委托不引用旧任务分析');

  const offCfg = { reviewer: { reusePastAnalyses: false }, ui: { trace: { capture: 'summary' } } };
  const afterOff = await port.select({ cfg: offCfg, binding, materials: materialsOf(newTask), recipientCode: recipient });
  assert.equal(afterOff.status, 'off');
  assert.equal(port.lastUse().outcome, 'none', '关闭后新审批不再引用，不删除原记录');
  assert.equal(store.records.has('s1:a1'), true);

  port.onSessionDisposed({ id: 's1' });
  const disposedRecheck = await port.recheck({ selection: used, recipientCode: recipient, liveCfg: config() });
  assert.equal(disposedRecheck.ok, false, '会话释放后在途引用失效');
});

test('接收方代号取自第 6 章绑定字段，换同名模型的新代次得到不同代号', () => {
  const draft = receiver();
  const a = receiverCodeOf(draft);
  assert.equal(typeof a, 'string');
  assert.equal(receiverCodeOf(draft), a, '同一重试策略对象与代次得到同代号');
  assert.notEqual(receiverCodeOf(receiver({ epoch: 4 })), a);
  assert.notEqual(receiverCodeOf(receiver({ model: 'other' })), a);
  assert.equal(receiverCodeOf({ provider: 'p', model: 'm' }), undefined);
});

// ── 审查器实际发送内容：往次分析的标记、出处与条件必须进入本次模型输入 ─────────

function reviewerHost() {
  return {
    observeSession: async (id, options) => ({
      header: { id },
      events: [],
      cursor: -1,
      ...(options?.projectionMode === 'all'
        ? { projections: { cursor: -1, values: { inbox: { 'next-turn': [], 'next-step': [] } } } }
        : {}),
    }),
    page: async () => ({ records: [], hasMore: false }),
  };
}

function modelFake(text) {
  const calls = [];
  const llm = {
    calls,
    listProviders: () => [{ id: 'p' }],
    resolveModelInfo: async () => ({
      provider: 'p', id: 'reviewer', context: { contextWindow: 100000 }, defaultMaxTokens: 2048,
      reasoning: { efforts: [{ id: 'low' }] },
    }),
    stream(options) {
      calls.push(options);
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'text-delta', index: 0, text };
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  };
  return attachHostPrepareCall(llm);
}

function sentMaterialsText(options) {
  return (options?.messages ?? [])
    .map((message) => (message?.content ?? []).map((part) => (typeof part?.text === 'string' ? part.text : '')).join(''))
    .join('\n');
}

function reviewContext(host) {
  const events = [];
  return {
    sessionQuery: { observeSession: host.observeSession },
    sessionController: { page: host.page },
  };
}

function reviewerCfg(overrides = {}) {
  return {
    language: { agent: 'en' },
    reviewer: { model: 'p/reviewer', timeoutMs: 10000, reusePastAnalyses: true, allowShareReads: false, ...overrides },
    concurrency: { models: [] },
    ui: { trace: { capture: 'summary' } },
  };
}

function callBinding() {
  return {
    sessionId: 's1', callId: 'c1', toolName: 'pwsh', arguments: { command: 'Set-Content out.txt done' },
    cwdKnown: true, cwd: 'C:/workspace', approvalId: 'a2', startedAt: Date.now(),
    requester: { inbox: { nextTurn: [], nextStep: [] } },
    permissions: bindingOf().permissions,
  };
}

test('实际发送：只带入一份同一任务的原理由，保留出处与原条件并标注历史分析；采纳前失效则不采用', async () => {
  const ref = {
    approvalId: 'a9', sessionId: 's1', toolName: 'pwsh', startedAt: 1,
    rationale: '先确认输出目录，再写入 out.txt。',
    rationaleSource: 'model', rationaleTruncated: false, capture: 'summary',
    conditions: {
      task: {
        key: 'k1', start: { messageId: 'm1', seq: 1, sourceKind: 'user' }, goal: null, plan: null, planMode: null,
        session: { id: 's1', createdAt: '2026-12-21T00:00:00.000Z', origin: 'main', parentSession: null, isSeeded: false, cwd: 'C:/workspace', delegationDepth: 0 },
      },
      permission: { preset: 'ask', sandbox: 'workspace-write', approval: 'ask', shareReads: false },
      sources: { complete: true, sessions: [{ sessionId: 's1', role: 'current', relation: 'current' }] },
      recipient: 'r1',
    },
    recipient: 'r1',
  };
  const refsText = pastAnalysisText('en', [ref]);
  for (const required of [
    'This analysis comes from a past review and may be wrong or outdated.',
    'Past analysis source: approval a9',
    'Original conditions:',
    'Incomplete marker:',
    'not guidance for this request',
    'do not carry over its permissions, file states, or conclusions about locations',
  ]) {
    assert.ok(refsText.includes(required), `实际发送块缺少：${required}`);
  }
  assert.ok(refsText.includes(ref.rationale), '只引用原记录实际保存的理由正文');

  const host = reviewerHost();
  const llm = modelFake('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"within the standing delegation"}');
  let rechecks = 0;
  const port = {
    currentConfig: () => reviewerCfg(),
    async select() {
      return {
        status: 'used', refs: [ref], recipientCode: 'r1', conditions: ref.conditions,
        record: { setting: 'on', outcome: 'used', recipient: 'r1', references: [{ approvalId: 'a9', sessionId: 's1' }], conditions: ref.conditions },
      };
    },
    async recheck() {
      rechecks += 1;
      return rechecks === 1 ? { ok: true } : { ok: false, reason: 'recipient-changed' };
    },
  };
  const reviewer = createReviewer({
    llm,
    services: { ...reviewContext(host), crossApproval: port },
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd1' }) },
    sessionChoiceOf: async () => undefined,
    log: { warn: () => {} },
    record: () => {},
  });
  const verdict = await reviewer.review(callBinding(), { cfg: reviewerCfg(), signal: new AbortController().signal });
  assert.equal(llm.calls.length, 1, `引用往次分析不另调模型、不重试：${JSON.stringify(verdict)}`);
  const sent = sentMaterialsText(llm.calls[0]);
  assert.ok(sent.includes('Past analysis source: approval a9'), '原记录出处进入本次模型输入');
  assert.ok(sent.includes('Original conditions:'), '原适用条件进入本次模型输入');
  assert.ok(sent.includes(ref.rationale), '原记录正文只在本次请求中引用，不另存副本');
  assert.equal(verdict.failureCode, 'cross-approval-invalidated', '模型已允许但采纳前接收方变化，不采用旧结论');
  assert.equal(verdict.reason, 'The conditions for using earlier analyses changed, so the old conclusion cannot be used.');
  assert.equal(verdict.kind, 'failure');
  assert.equal(verdict.crossApproval?.outcome, 'invalidated');
  assert.match(String(verdict.crossApproval?.detail), /^adopt:recipient-changed/u);
  assert.equal(rechecks, 2, '发送前与采纳前各核对一次');
});

test('正常引用：发送与采纳复核都有效时，模型输入与记录都标为实际引用', async () => {
  const ref = {
    approvalId: 'a9', sessionId: 's1', toolName: 'pwsh', startedAt: 1,
    rationale: '旧理由已核实。', rationaleSource: 'model', rationaleTruncated: false, capture: 'summary',
    conditions: {
      task: {
        key: 'k1', start: { messageId: 'm1', seq: 1, sourceKind: 'user' }, goal: null, plan: null, planMode: null,
        session: { id: 's1', createdAt: '2026-12-21T00:00:00.000Z', origin: 'main', parentSession: null, isSeeded: false, cwd: 'C:/workspace', delegationDepth: 0 },
      },
      permission: { preset: 'ask', sandbox: 'workspace-write', approval: 'ask', shareReads: false },
      sources: { complete: true, sessions: [{ sessionId: 's1', role: 'current', relation: 'current' }] },
      recipient: 'r1',
    },
    recipient: 'r1',
  };
  const llm = modelFake('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"within the standing delegation"}');
  const port = {
    currentConfig: () => reviewerCfg(),
    async select() {
      return {
        status: 'used', refs: [ref], recipientCode: 'r1', conditions: ref.conditions,
        record: { setting: 'on', outcome: 'used', recipient: 'r1', references: [{ approvalId: 'a9', sessionId: 's1' }], conditions: ref.conditions },
      };
    },
    async recheck() { return { ok: true }; },
  };
  const reviewer = createReviewer({
    llm,
    services: { ...reviewContext(reviewerHost()), crossApproval: port },
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd1' }) },
    sessionChoiceOf: async () => undefined,
    log: { warn: () => {} },
    record: () => {},
  });
  const verdict = await reviewer.review(callBinding(), { cfg: reviewerCfg(), signal: new AbortController().signal });
  assert.equal(llm.calls.length, 1);
  assert.ok(sentMaterialsText(llm.calls[0]).includes('Past analysis source: approval a9'));
  assert.equal(verdict.kind, 'model-allow');
  assert.equal(verdict.crossApproval?.outcome, 'used');
  assert.deepEqual(verdict.crossApproval?.references?.map((item) => item.approvalId), ['a9']);
});

test('发送前复核失效：不发出已带入旧分析的模型请求，也不把旧结论当本次结论', async () => {
  const ref = {
    approvalId: 'a9', sessionId: 's1', toolName: 'pwsh', startedAt: 1,
    rationale: '旧理由', rationaleSource: 'model', rationaleTruncated: true, capture: 'summary',
    conditions: {
      task: { key: 'k1', start: { messageId: 'm1', seq: 1, sourceKind: 'user' }, goal: null, plan: null, planMode: null, session: { id: 's1' } },
      permission: { preset: 'ask', sandbox: 'workspace-write', approval: 'ask', shareReads: false },
      sources: { complete: true, sessions: [{ sessionId: 's1', role: 'current', relation: 'current' }] },
      recipient: 'r1',
    },
    recipient: 'r1',
  };
  const llm = modelFake('{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"ok"}');
  const port = {
    currentConfig: () => reviewerCfg(),
    async select() {
      return {
        status: 'used', refs: [ref], recipientCode: 'r1', conditions: ref.conditions,
        record: { setting: 'on', outcome: 'used', recipient: 'r1', references: [{ approvalId: 'a9', sessionId: 's1' }], conditions: ref.conditions },
      };
    },
    async recheck() { return { ok: false, reason: 'permission-changed' }; },
  };
  const reviewer = createReviewer({
    llm,
    services: { ...reviewContext(reviewerHost()), crossApproval: port },
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd1' }) },
    sessionChoiceOf: async () => undefined,
    log: { warn: () => {} },
    record: () => {},
  });
  const verdict = await reviewer.review(callBinding(), { cfg: reviewerCfg(), signal: new AbortController().signal });
  assert.equal(llm.calls.length, 0, '发送前已失效时不发起模型调用');
  assert.equal(verdict.kind, 'failure');
  assert.equal(verdict.failureCode, 'cross-approval-invalidated');
  assert.equal(verdict.reason, 'The conditions for using earlier analyses changed, so the old conclusion cannot be used.');
  assert.equal(verdict.crossApproval?.outcome, 'invalidated');
  assert.match(String(verdict.crossApproval?.detail), /^send:permission-changed/u);
});

