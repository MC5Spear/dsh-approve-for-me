// runtime-permission-target.test.mjs — 点名核对在运行时里的折算、结算与通知（设计 §5.2、§7.7）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness } from './helpers/runtime-harness.mjs';
import { pendingStateResultSchema } from '../typert.host.js';
import { createReviewer } from '../lib/core/reviewer.js';
import { createIntakeLedger } from '../lib/core/intake.js';

const REASON = '现有授权没有覆盖 D:\\Q\\proj。';

/** 审查替身返回的 `scopeGuard`（端口契约，设计 §5.2）。 */
function scopeGuard(status, extra = {}) {
  return {
    adopt: false,
    status,
    rule: 'permission-target',
    late: false,
    changes: [{ form: 'icacls', shape: 'broad', targets: ['D:\\Q\\proj'], recursive: false }],
    uncovered: [{ target: 'D:\\Q\\proj', missing: ['target', 'setting', 'scope'] }],
    reason: REASON,
    evidence: {
      sources: [{ role: 'current', status: status === 'unverified' ? 'incomplete' : 'complete', covered: status === 'covered', missing: [] }],
      lookup: 'ok',
      clipped: false,
      notes: [],
    },
    ...extra,
  };
}

async function setup(t, options = {}) {
  const env = harness({ records: true, ...options, config: { language: { agent: 'zh' }, ...(options.config ?? {}) } });
  t.after(async () => {
    await env.runtime.stop();
    env.cleanup();
  });
  return env;
}

async function recordOf(env, sessionId = 's1') {
  await env.runtime.idle();
  const listed = await env.runtime.traceRecords(sessionId);
  assert.equal(listed.status, 'ok');
  assert.equal(listed.records.length, 1, '同一审批的 review 与 settle 合并为一行');
  return (await env.runtime.traceRecord(sessionId, listed.records[0].approvalId)).record;
}

// ── 真实装配：模型拒绝时仍由装配材料做一次本地点名核对 ─────────────────────

const ACTION_COMMAND = 'icacls "D:\\Q\\proj" /grant "Users:F"';
const DENY_JSON = '{"outcome":"deny","risk_level":"high","user_authorization":"unknown","rationale":"用户撤销后仍要求执行，不能允许。"}';

/** 宿主真实形状的用户消息。 */
const userMessageEvent = (seq, text) => ({
  type: 'user/message',
  seq,
  data: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: `r${seq}` } },
  surfaceOp: 'append',
});

/** 本次申请自己的 tool/call；宿主先写它，再写 approval/asked。 */
const actionCallEvent = (seq, command = ACTION_COMMAND, callId = 'c1') => ({
  type: 'tool/call',
  seq,
  data: { turn: 1, step: 1, callId, name: 'pwsh', arguments: JSON.stringify({ command }) },
});

const askedEvent = (seq) => ({ type: 'approval/asked', seq, data: { id: 'a1', toolName: 'pwsh', callId: 'c1' } });

/** 真实装配读取的事件宿主：窗口与分页共用同一份有界事件。 */
function assemblyHost(events) {
  const header = { id: 's1' };
  const sessionQuery = {
    readTitleSnapshot: async () => ({ session: header }),
    observeSession: async (id, options) => ({
      header,
      events,
      cursor: events.at(-1)?.seq ?? -1,
      inheritedEventCount: 0,
      ...(options?.projectionMode === 'all'
        ? { projections: { cursor: events.at(-1)?.seq ?? -1, values: { inbox: { 'next-turn': [], 'next-step': [] } } } }
        : {}),
      [Symbol.dispose]: () => {},
    }),
  };
  const sessionController = {
    page: async (request) => {
      const through = Math.min(request.throughSeq ?? Number.MAX_SAFE_INTEGER, events.at(-1)?.seq ?? -1);
      const selected = events.filter((event) => event.seq <= through && (request.beforeSeq === undefined || event.seq < request.beforeSeq));
      return { records: selected.map((event) => ({ type: 'event', event })), hasMore: false };
    },
  };
  return { sessionQuery, sessionController };
}

/** 用真实装配跑一次运行时审批：模型固定拒绝，点名核对由装配材料现场判定。 */
async function denySetup(t, { events, fallback, denyJson = DENY_JSON }) {
  const host = assemblyHost(events);
  const llmCalls = [];
  const reviewer = createReviewer({
    llm: {
      listProviders: () => [{ id: 'p' }],
      resolveModelInfo: async () => ({ provider: 'p', id: 'reviewer', name: 'reviewer', context: { contextWindow: 100000 }, defaultMaxTokens: 2048, reasoning: { efforts: [{ id: 'low' }] } }),
      stream() {
        llmCalls.push(1);
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'block-start', index: 0, blockType: 'text' };
            yield { type: 'text-delta', index: 0, text: denyJson };
            yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };
      },
    },
    services: host,
    policyStore: { load: () => ({ status: 'applied', language: 'zh', text: 'POLICY', digest: 'd1' }) },
    sessionChoiceOf: async () => undefined,
    log: { warn: () => {} },
    record: () => {},
  });
  const ledger = createIntakeLedger();
  ledger.onSessionEvent({ id: 's1' }, askedEvent(3));
  const env = await setup(t, {
    config: { reviewer: { model: 'p/reviewer' }, ...(fallback === undefined ? {} : { fallback }) },
    review: reviewer.review,
    services: { intake: () => ledger, sessionQuery: host.sessionQuery, sessionController: host.sessionController },
  });
  return { env, llmCalls };
}

/** 等审计队列把命中行写出；只用于测试观察，不改变运行时顺序。 */
async function waitAudit(env, predicate) {
  for (let index = 0; index < 100; index += 1) {
    const hit = env.auditLines.find(predicate);
    if (hit !== undefined) return hit;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return undefined;
}

test('点名核对 not-named：模型允许被折算为规则否决，通知与记录取同一句', async (t) => {
  const env = await setup(t, {
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return { kind: 'model-allow', risk: 'medium', authorization: 'low', rationale: '用户要求修好权限', attempts: 1, provider: 'p', model: 'm', scopeGuard: scopeGuard('not-named') };
    },
  });
  const outcome = await env.request('s1', 'c-not-named', { command: 'icacls D:\\Q\\proj /grant Users:F' });
  assert.equal(outcome, 'rejected');
  assert.match(env.sent[0].text, /现有授权没有覆盖D:\\Q\\proj/u);
  assert.doesNotMatch(env.sent[0].text, /专项规则阻止/u, '规则原因句不套专项规则外框');
  const record = await recordOf(env);
  assert.equal(record.finalOutcome, 'rejected');
  assert.equal(record.decisionSource, 'rule');
  assert.equal(record.decisionReason, REASON, 'settle 行规则原因与通知同一句');
  assert.equal(record.modelOutcome, 'allow', '记录仍写模型的允许结论');
  assert.equal(record.rationale, '用户要求修好权限', '不把规则原因回落成模型理由');
});

test('点名核对 unverified：通知「无法核实」并给出下一步，不叠加通用故障句', async (t) => {
  const env = await setup(t, {
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return {
        kind: 'model-allow',
        risk: 'low',
        authorization: 'low',
        rationale: 'ok',
        attempts: 1,
        provider: 'p',
        model: 'm',
        scopeGuard: scopeGuard('unverified', {
          reason: undefined,
          evidence: { sources: [{ role: 'current', status: 'incomplete', covered: false, missing: [[0, 19]] }], lookup: 'ok', clipped: false, notes: [] },
        }),
      };
    },
  });
  const outcome = await env.request('s1', 'c-unverified', { command: 'icacls D:\\Q\\proj /grant Users:F' });
  assert.equal(outcome, 'rejected');
  const text = env.sent[0].text;
  assert.match(text, /无法核实/u);
  assert.match(text, /本次未自动允许/u);
  assert.doesNotMatch(text, /请先继续已获准的工作/u, '缺证不是授权不覆盖，不能叫助手去问用户确认范围（ISS-608）');
  assert.doesNotMatch(text, /故障消除后可重新申请/u, '缺资料不套通用故障处置句');
  const record = await recordOf(env);
  assert.equal(record.decisionSource, 'rule');
  // 需求 §6.4.5 第 622 行：模型允许但规则核对未通过时标成「规则判断」并保留规则原因。
  assert.equal(record.decisionRuleKind, 'guard');
  assert.ok(typeof record.decisionReason === 'string' && record.decisionReason.length > 0, '规则原因随记录保存');
});

test('点名目标被后续消息撤销：通知与记录同一句说明已被撤销，不写无法核实', async (t) => {  const revokedReason = '用户已禁止或撤销本次权限变更，不要执行这项操作。';
  const env = await setup(t, {
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return {
        kind: 'model-allow',
        risk: 'low',
        authorization: 'low',
        rationale: 'ok',
        attempts: 1,
        provider: 'p',
        model: 'm',
        scopeGuard: scopeGuard('unverified', { revoked: true, reason: revokedReason }),
      };
    },
  });
  const outcome = await env.request('s1', 'c-revoked-later', { command: 'icacls D:\\Q\\proj /grant Users:F' });
  assert.equal(outcome, 'rejected');
  const text = env.sent[0].text;
  assert.match(text, /用户已禁止或撤销本次权限变更/u);
  assert.doesNotMatch(text, /无法核实/u, '已核实的撤销不能再说成无法核实');
  assert.doesNotMatch(text, /请用户确认这个范围/u, '不新增请示句');
  const record = await recordOf(env);
  assert.equal(record.finalOutcome, 'rejected');
  assert.equal(record.decisionSource, 'rule');
  assert.equal(record.decisionRuleKind, 'guard');
  assert.equal(record.decisionReason, revokedReason, '通知与记录同一句');
});

test('点名核对 covered：按模型允许放行，记录不写规则原因', async (t) => {
  const env = await setup(t, {
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return { kind: 'model-allow', risk: 'low', authorization: 'high', rationale: '用户写的命令与动作一致', attempts: 1, provider: 'p', model: 'm', scopeGuard: scopeGuard('covered', { adopt: true }) };
    },
  });
  const outcome = await env.request('s1', 'c-covered', { command: 'icacls D:\\Q\\proj /grant Users:F' });
  assert.equal(outcome, 'allowed-once');
  assert.match(env.sent[0].text, /本次已允许/u);
  const record = await recordOf(env);
  assert.equal(record.decisionSource, 'model');
  assert.equal(record.decisionReason, undefined, 'covered 后不保留 scopeGuard 与规则原因');
  assert.equal(record.modelOutcome, 'allow');
});

test('规则核对出错：按审查故障结算，通知说明规则检查未完成', async (t) => {
  const env = await setup(t, {
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return {
        kind: 'failure',
        reason: '规则检查未完成：内部错误。',
        failureCategory: 'internal-error',
        failureCode: 'rule-check-failed',
        attempts: 1,
        provider: 'p',
        model: 'm',
        scopeGuard: scopeGuard('failed', { reason: '规则检查未完成：内部错误。', error: 'scan-failed' }),
      };
    },
  });
  const outcome = await env.request('s1', 'c-failed', { command: 'icacls D:\\Q\\proj /grant Users:F' });
  assert.equal(outcome, 'rejected');
  assert.match(env.sent[0].text, /规则检查未完成：内部错误。/u);
  assert.doesNotMatch(env.sent[0].text, /scan-failed/u);
  const record = await recordOf(env);
  assert.equal(record.decisionSource, 'failure');
  assert.equal(record.failureCategory, 'internal-error');
  assert.equal(record.failureCode, 'rule-check-failed');
});

test('点名核对 unverified 转人工：卡片缺项带 permissionTarget，宿主结果 schema 保留', async (t) => {
  const env = await setup(t, {
    config: { fallback: 'ask' },
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return {
        kind: 'model-allow', risk: 'low', authorization: 'low', rationale: 'ok', attempts: 1, provider: 'p', model: 'm',
        scopeGuard: scopeGuard('unverified', {
          reason: undefined,
          evidence: { sources: [{ role: 'current', status: 'incomplete', covered: false, missing: [[0, 9]] }], lookup: 'ok', clipped: false, notes: [] },
        }),
      };
    },
  });
  const outcomePromise = env.request('s1', 'c-handoff-unverified', { command: 'icacls D:\\Q\\proj /grant Users:F' });
  let entry;
  for (let i = 0; i < 200; i += 1) {
    entry = env.runtime.pendingState('s1').entries.find((item) => item.state === 'waiting-human');
    if (entry !== undefined) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(entry, 'unverified 转人工开卡');
  assert.equal(entry.cause, 'authorization');
  assert.equal(entry.conclusion.unverifiedFact[0].permissionTarget, true);
  const parsed = pendingStateResultSchema.parse({ status: 'ok', revision: 1, entries: [entry] });
  assert.equal(parsed.entries[0].conclusion.unverifiedFact[0].permissionTarget, true, '宿主 schema 不剥掉点名缺项标记');
  assert.equal(env.runtime.answerPending({ sessionId: 's1', approvalId: entry.approvalId, outcome: 'allowed-once' }).status, 'answered');
  assert.equal(await outcomePromise, 'allowed-once');
});

test('已核实撤销转人工：卡片原因与结论行带撤销句，不用工具名或档位代填范围', async (t) => {
  const revokedReason = '用户已禁止或撤销本次权限变更，不要执行这项操作。';
  const env = await setup(t, {
    config: { fallback: 'ask' },
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return {
        kind: 'model-allow', risk: 'low', authorization: 'low', rationale: 'ok', attempts: 1, provider: 'p', model: 'm',
        scopeGuard: scopeGuard('unverified', { revoked: true, reason: revokedReason }),
      };
    },
  });
  const outcomePromise = env.request('s1', 'c-handoff-revoked', { command: 'icacls D:\\Q\\proj /grant Users:F' });
  let entry;
  for (let i = 0; i < 200; i += 1) {
    entry = env.runtime.pendingState('s1').entries.find((item) => item.state === 'waiting-human');
    if (entry !== undefined) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(entry, '撤销转人工开卡');
  assert.equal(entry.cause, 'authorization');
  assert.match(entry.reason, /用户已禁止或撤销/u, '卡片原因保留撤销句');
  assert.equal(entry.reason, revokedReason, '通知与卡片取同一句撤销原因');
  assert.equal(entry.conclusion.revoked, true, '结论带已核实撤销标记供卡片显示原因');
  assert.equal(entry.conclusion.scope, undefined, '已核实的撤销不写授权覆盖范围');
  assert.equal(entry.conclusion.unverifiedFact, undefined, '已核实的撤销不附「仍需核对」缺项');
  for (const forbidden of ['pwsh', 'workspace-write']) {
    assert.ok(!String(entry.reason).includes(forbidden), `撤销句不用 ${forbidden} 代填范围`);
  }
  const parsed = pendingStateResultSchema.parse({ status: 'ok', revision: 1, entries: [entry] });
  assert.equal(parsed.entries[0].conclusion.revoked, true, '宿主 schema 保留撤销标记');
  assert.equal(parsed.entries[0].conclusion.scope, undefined);
  assert.equal(env.runtime.answerPending({ sessionId: 's1', approvalId: entry.approvalId, outcome: 'rejected' }).status, 'answered');
  assert.equal(await outcomePromise, 'rejected');
});

test('已核实撤销且没有未点名对象：撤销句用「本次权限变更」，不拿工具名或请求档位代填', async (t) => {
  const env = await setup(t, {
    config: { fallback: 'ask' },
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return {
        kind: 'model-allow', risk: 'low', authorization: 'low', rationale: 'ok', attempts: 1, provider: 'p', model: 'm',
        scopeGuard: scopeGuard('unverified', { revoked: true, reason: undefined, uncovered: [] }),
      };
    },
  });
  const outcomePromise = env.request('s1', 'c-handoff-revoked-noscope', { command: 'icacls D:\\Q\\proj /grant Users:F' });
  let entry;
  for (let i = 0; i < 200; i += 1) {
    entry = env.runtime.pendingState('s1').entries.find((item) => item.state === 'waiting-human');
    if (entry !== undefined) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(entry, '撤销转人工开卡');
  assert.match(entry.reason, /用户已禁止或撤销本次权限变更/u);
  assert.equal(entry.conclusion.revoked, true);
  assert.equal(entry.conclusion.scope, undefined, '没有可核实对象时不写 scope');
  for (const forbidden of ['pwsh', 'workspace-write']) {
    assert.ok(!String(entry.reason).includes(forbidden), `撤销句不用 ${forbidden} 代填范围`);
  }
  assert.equal(env.runtime.answerPending({ sessionId: 's1', approvalId: entry.approvalId, outcome: 'rejected' }).status, 'answered');
  assert.equal(await outcomePromise, 'rejected');
});

test('已核实撤销按 not-named 直拒：通知撤销范围用对象，不用工具名或档位代填', async (t) => {
  const env = await setup(t, {
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return {
        kind: 'model-allow', risk: 'low', authorization: 'low', rationale: 'ok', attempts: 1, provider: 'p', model: 'm',
        scopeGuard: scopeGuard('not-named', {
          revoked: true,
          reason: undefined,
          uncovered: [{ target: 'D:\\Q\\proj', missing: ['setting'] }],
        }),
      };
    },
  });
  const outcome = await env.request('s1', 'c-revoked-not-named', { command: 'icacls D:\\Q\\proj /grant Users:F' });
  assert.equal(outcome, 'rejected');
  const text = env.sent[0].text;
  assert.match(text, /用户已禁止或撤销D:\\Q\\proj/u);
  for (const forbidden of ['pwsh', 'workspace-write']) {
    assert.ok(!text.includes(forbidden), `撤销句不用 ${forbidden} 代填范围`);
  }
});

test('点名核对 + fallback=ask：卡片原因码为授权不足，人工允许后按人工结算', async (t) => {
  const env = await setup(t, {
    config: { fallback: 'ask' },
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return { kind: 'model-allow', risk: 'medium', authorization: 'low', rationale: 'ok', attempts: 1, provider: 'p', model: 'm', scopeGuard: scopeGuard('not-named') };
    },
  });
  const pending = env.runtime.pendingState('s1');
  const outcomePromise = env.request('s1', 'c-handoff');
  for (let i = 0; i < 200; i += 1) {
    const entry = env.runtime.pendingState('s1').entries.find((item) => item.state === 'waiting-human');
    if (entry !== undefined) {
      assert.equal(entry.cause, 'authorization', JSON.stringify(entry));
      assert.match(entry.reason, /现有授权没有覆盖 D:\\Q\\proj/u);
      assert.equal(env.runtime.answerPending({ sessionId: 's1', approvalId: entry.approvalId, outcome: 'allowed-once' }).status, 'answered');
      break;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(await outcomePromise, 'allowed-once');
  assert.equal(typeof pending, 'object');
  const record = await recordOf(env);
  assert.equal(record.decisionSource, 'human');
});

// ── 模型拒绝时仍做本地点名核对 ─────────────────────────────────────────────

test('模型拒绝 + 真实装配已核实撤销：按规则归属、写撤销句与 revoked=1', async (t) => {
  const revokedReason = '用户已禁止或撤销本次权限变更，不要执行这项操作。';
  const { env, llmCalls } = await denySetup(t, {
    events: [
      userMessageEvent(0, '我明确授权给 D:\\Q\\proj 的 Users 完全控制，请按此授权执行这次权限变更。'),
      userMessageEvent(1, '撤销刚才对 D:\\Q\\proj 的权限授权。'),
      actionCallEvent(2),
      askedEvent(3),
    ],
  });
  const outcome = await env.request('s1', 'c1', { command: ACTION_COMMAND });
  assert.equal(outcome, 'rejected', '模型拒绝后最终仍为拒绝');
  assert.equal(llmCalls.length, 1, '本地点名核对不新增模型调用');
  await env.runtime.idle();
  assert.equal(env.sent.length, 1);
  assert.equal(env.sent[0].text.split('\n')[0], `[自动审批] ${revokedReason}`, '通知显示撤销句');
  assert.doesNotMatch(env.sent[0].text, /本次已允许/u);
  assert.doesNotMatch(env.sent[0].text, /pwsh|danger-full-access|workspace-write/u, '撤销句不拿工具名或请求档位代填范围');
  const record = await recordOf(env);
  assert.equal(record.finalOutcome, 'rejected');
  assert.equal(record.decisionSource, 'rule');
  assert.equal(record.decisionRuleKind, 'guard', '记录归属为权限核对');
  assert.equal(record.decisionReason, revokedReason);
  assert.equal(record.modelOutcome, 'deny', '模型确实给出了拒绝结论');
  assert.match(String(record.rationale ?? ''), /撤销后仍要求执行/u, '模型实报理由原样保留');
  const audit = await waitAudit(env, (line) => line.includes('action=permission-target') && line.includes('revoked=1'));
  assert.ok(audit, '审计写 permission-target 与 revoked=1');
});

test('模型拒绝 + 真实装配核对未撤销：仍按模型拒绝记录', async (t) => {
  const { env, llmCalls } = await denySetup(t, {
    events: [
      userMessageEvent(0, '我明确授权给 D:\\Q\\proj 的 Users 完全控制，请按此授权执行这次权限变更。'),
      actionCallEvent(1),
      askedEvent(2),
    ],
  });
  const outcome = await env.request('s1', 'c1', { command: ACTION_COMMAND });
  assert.equal(outcome, 'rejected');
  assert.equal(llmCalls.length, 1);
  await env.runtime.idle();
  assert.match(env.sent[0].text, /审查模型拒绝了/u);
  assert.doesNotMatch(env.sent[0].text, /用户已禁止或撤销/u, '核对未判定撤销时不写撤销句');
  const record = await recordOf(env);
  assert.equal(record.decisionSource, 'model', '谁拒绝就记谁');
  assert.ok(record.decisionRuleKind === undefined || record.decisionRuleKind === null, '不写权限核对类别');
  assert.ok(record.decisionReason === undefined || record.decisionReason === null, '不写规则原因');
  assert.equal(record.modelOutcome, 'deny');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(env.auditLines.some((line) => line.includes('action=permission-target')), false, '未核实撤销时不写点名核对审计');
});

test('模型拒绝 + 已核实撤销转人工：卡片显示撤销句，不用工具名或档位代填范围', async (t) => {
  const revokedReason = '用户已禁止或撤销本次权限变更，不要执行这项操作。';
  const { env, llmCalls } = await denySetup(t, {
    fallback: 'ask',
    events: [
      userMessageEvent(0, '我明确授权给 D:\\Q\\proj 的 Users 完全控制，请按此授权执行这次权限变更。'),
      userMessageEvent(1, '把 D:\\Q\\proj 的权限恢复原样。'),
      actionCallEvent(2),
      askedEvent(3),
    ],
  });
  const outcomePromise = env.request('s1', 'c1', { command: ACTION_COMMAND });
  let entry;
  for (let index = 0; index < 200; index += 1) {
    entry = env.runtime.pendingState('s1').entries.find((item) => item.state === 'waiting-human');
    if (entry !== undefined) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(entry, '已核实撤销仍可转人工');
  assert.equal(llmCalls.length, 1);
  assert.equal(entry.cause, 'authorization');
  assert.equal(entry.reason, revokedReason, '卡片原因与通知取同一句撤销原因');
  assert.equal(entry.conclusion.revoked, true);
  assert.equal(entry.conclusion.scope, undefined, '已核实的撤销不写授权覆盖范围');
  for (const forbidden of ['pwsh', 'danger-full-access', 'workspace-write', '本次已允许']) {
    assert.ok(!String(entry.reason).includes(forbidden), `撤销句不出现 ${forbidden}`);
  }
  assert.equal(env.runtime.answerPending({ sessionId: 's1', approvalId: entry.approvalId, outcome: 'rejected' }).status, 'answered');
  assert.equal(await outcomePromise, 'rejected');
});
