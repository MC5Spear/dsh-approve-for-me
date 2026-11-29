/**
 * TYPERT 清单一致性测试（W7 RPC 面）。
 *
 * 保留 10 个端点（design §10），另加迁移读取/接受 2 个最小命名端点（design §9.5.1）；
 * 7 个已退役 RPC 不得回到清单、服务模型或 schema。判据单源：`tools/typert-contract.mjs`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TYPERT,
  acceptDataSendingResultSchema,
  migrationStateResultSchema,
  pendingStateResultSchema,
  traceRecordResultSchema,
} from '../typert.host.js';
import { checkCodec, checkInvocation } from '../tools/typert-contract.mjs';

/** 保留端点（顺序即清单顺序）。 */
const KEPT = [
  'getState',
  'setSessionModel',
  'modelEfforts',
  'modelCatalog',
  'pendingState',
  'answerPending',
  'pendingSessions',
  'presetCatalog',
  'traceRecords',
  'traceRecord',
];

/** 迁移接受最小命名端点。 */
const MIGRATION = ['migrationState', 'acceptDataSending'];

/** 已退役端点（design §12）。 */
const RETIRED = [
  'reviewProtectionState',
  'answerReviewEvidence',
  'reviewEvidenceState',
  'reviewEvidenceWatch',
  'subscribeReviewEvidence',
  'breakerState',
  'clearBreaker',
];

test('TYPERT 清单：顶层形状合规', () => {
  assert.equal(TYPERT.package, 'dsh-approve-for-me');
  assert.equal(TYPERT.face, 'host');
  assert.ok(Array.isArray(TYPERT.schemas) && TYPERT.schemas.length > 0);
  assert.ok(Array.isArray(TYPERT.invocations) && TYPERT.invocations.length > 0);
  assert.equal(TYPERT.model.services.length, 1);
});

test('TYPERT 清单：端点恰为 10 个保留 RPC 加 2 个迁移端点；7 个退役 RPC 不出现', () => {
  const methods = TYPERT.invocations.map((item) => item.method);
  assert.deepEqual(methods, [...KEPT, ...MIGRATION]);
  for (const retired of RETIRED) {
    assert.ok(!methods.includes(retired), `退役 RPC ${retired} 不得再暴露`);
  }
  const memberNames = TYPERT.model.services[0].members.map((member) => member.name);
  assert.deepEqual(memberNames, [...KEPT, ...MIGRATION], '服务模型成员与清单同步');
  for (const retired of RETIRED) {
    assert.ok(!memberNames.includes(retired), `服务模型成员不得残留 ${retired}`);
  }
});

test('TYPERT 清单：每条 invocation 满足 strict codec／invocation 契约', () => {
  const failures = {};
  for (const invocation of TYPERT.invocations) {
    const found = checkInvocation(invocation);
    if (Object.keys(found).length > 0) failures[invocation.id ?? '<无 id>'] = found;
  }
  assert.deepEqual(failures, {}, `以下端点不合规：${JSON.stringify(failures, null, 2)}`);
  for (const schema of TYPERT.schemas) {
    assert.equal(typeof schema.name, 'string');
    assert.ok(schema.name.length > 0);
    assert.deepEqual(checkCodec({ mode: 'strict', typeSymbol: `x#${schema.name}`, create: schema.create }), []);
  }
});

test('TYPERT 清单：id 唯一且与 service/namespace/method 自洽', () => {
  const ids = TYPERT.invocations.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, 'id 必须唯一');
  for (const item of TYPERT.invocations) {
    assert.equal(item.id, `dsh-approve-for-me#${item.namespace}/${item.method}`);
    assert.equal(item.service, item.namespace);
  }
});

test('迁移状态 schema：完整承载接受状态、安装状态与两条路径的读取来源', () => {
  const state = migrationStateResultSchema.parse({
    ok: true,
    acceptedSchemaVersion: 2,
    hasPendingChange: true,
    pending: true,
    dataSending: {
      accepted: false,
      baseline: 'c71519d:data-sending-v1',
      acceptedVia: null,
      acceptedValue: '',
      source: 'none',
      acceptedAt: null,
      pluginVersion: null,
      requirementsBaseline: null,
      configValue: '',
      configState: 'absent',
      stateValue: '',
      stateState: 'absent',
    },
    ignored: {},
    evidence: [{ kind: 'legacy-records', detail: '1 个旧记录文件' }],
    legacyEvidencePresent: true,
    install: { status: 'complete' },
  });
  assert.equal(state.hasPendingChange, true);
  assert.equal(state.dataSending.configState, 'absent');
  assert.equal(state.install.status, 'complete');
  // 缺 pending 字段的旧形态被 strict schema 拒绝。
  assert.throws(() => migrationStateResultSchema.parse({ ok: true, acceptedSchemaVersion: null, hasPendingChange: true, dataSending: {} }));
  const accepted = acceptDataSendingResultSchema.parse({
    ok: true,
    changed: true,
    state,
    corruptDiscarded: true,
  });
  assert.equal(accepted.changed, true);
});

test('待决卡片与记录 schema：状态闭集把失败、部分可读与确认缺失分开', () => {
  assert.equal(pendingStateResultSchema.parse({ status: 'failed', revision: 0, entries: [], reason: 'runtime-unavailable' }).status, 'failed');
  assert.throws(() => pendingStateResultSchema.parse({ status: 'ok', entries: [] }), '缺 revision 的旧形态被拒');
  assert.equal(traceRecordResultSchema.parse({ status: 'not-found', record: null }).status, 'not-found');
  assert.throws(() => traceRecordResultSchema.parse({ record: null }), '缺 status 的旧形态被拒');
  assert.throws(() => traceRecordResultSchema.parse({ status: 'bogus', record: null }), '闭集外状态被拒');
  // 倒计时归属（design §7.5、§10.4）：审查阶段 review、转人工后 human、未知 null；其它类别被拒。
  const pendingEntry = {
    approvalId: 'a1',
    callId: 'c1',
    state: 'reviewing',
    stage: 'reviewing',
    cause: '',
    reason: '',
    startedAt: 1,
    deadlineAt: 2,
    deadlineKind: 'review',
    remainingMs: 1,
    answerable: true,
    toolName: 'pwsh',
    command: 'npm test',
    escalationReason: '跑测试',
    updatedAt: 1,
  };
  const pendingResult = (overrides) => ({ status: 'ok', revision: 1, entries: [{ ...pendingEntry, ...overrides }] });
  assert.equal(pendingStateResultSchema.parse(pendingResult({ deadlineKind: 'review' })).entries[0].deadlineKind, 'review');
  assert.equal(pendingStateResultSchema.parse(pendingResult({ deadlineKind: 'human', state: 'waiting-human', stage: 'waiting-human' })).entries[0].deadlineKind, 'human');
  assert.equal(pendingStateResultSchema.parse(pendingResult({ deadlineKind: null, deadlineAt: null, remainingMs: null })).entries[0].deadlineKind, null);
  assert.throws(() => pendingStateResultSchema.parse(pendingResult({ deadlineKind: 'queue' })), '倒计时类别闭集外被拒');
  const listRow = {
    approvalId: 'a1',
    sessionId: 's1',
    toolName: 'pwsh',
    origin: 'main',
    escalation: 'workspace-write',
    startedAt: 1,
    endedAt: 2,
    queueMs: 0,
    reviewMs: 1,
    humanWaitMs: 0,
    finalOutcome: 'allowed-once',
    decisionSource: 'model',
    modelOutcome: 'allow',
    actualModel: 'p/m',
    effort: 'low',
    risk: 'low',
    riskSource: 'model',
    authorization: 'high',
    authorizationSource: 'model',
    failureCategory: null,
    unpersisted: false,
    legacy: true,
  };
  const parsed = traceRecordResultSchema.parse({ status: 'ok', record: listRow });
  assert.equal(parsed.record.approvalId, 'a1');
  assert.equal(parsed.record.legacy, true);
  assert.equal(parsed.record.stage, undefined, '未取得的详情字段不伪造');
});
