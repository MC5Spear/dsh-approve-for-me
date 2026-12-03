/**
 * TYPERT 清单一致性测试（W7 RPC 面）。
 *
 * 保留 11 个端点（design §10，含卡片全文 `pendingCommand`），另加迁移读取/接受 2 个最小命名
 * 端点（design §9.5.1）；7 个已退役 RPC 不得回到清单、服务模型或 schema。判据单源：
 * `tools/typert-contract.mjs`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TYPERT,
  acceptDataSendingResultSchema,
  getStateResultSchema,
  investigationStopDetailSchema,
  investigationStopSchema,
  migrationStateResultSchema,
  pendingCommandResultSchema,
  pendingStateResultSchema,
  traceRecordDetailSchema,
  traceRecordResultSchema,
} from '../typert.host.js';
import { ApproveForMeService, RETIRED_RPC_METHODS, RPC_METHODS } from '../lib/bridge.js';
import { checkCodec, checkInvocation } from '../tools/typert-contract.mjs';

/** 保留端点（顺序即清单顺序）。 */
const KEPT = [
  'getState',
  'setSessionModel',
  'modelEfforts',
  'modelCatalog',
  'pendingState',
  'pendingCommand',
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

test('TYPERT 清单：端点恰为 11 个保留 RPC 加 2 个迁移端点；7 个退役 RPC 不出现', () => {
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

test('bridge 服务注册与清单同步：当前 13 个方法可调用、7 个退役方法不注册', () => {
  assert.deepEqual(RPC_METHODS, [...KEPT, ...MIGRATION], 'bridge 清单与 TYPERT 保留端点一致');
  assert.deepEqual(RETIRED_RPC_METHODS, RETIRED, '退役清单单源');
  const ctx = { sessions: { get: () => undefined }, reflect: { provide() {} }, get: () => undefined };
  const service = new ApproveForMeService(ctx, { core: { state: 'unavailable' } });
  for (const method of RPC_METHODS) assert.equal(typeof service[method], 'function', `${method} 必须注册为服务方法`);
  for (const method of RETIRED) assert.equal(service[method], undefined, `退役方法 ${method} 不得注册`);
});

test('迁移状态 schema：完整承载接受状态、安装状态与两条路径的读取来源', () => {
  const state = migrationStateResultSchema.parse({
    ok: true,
    acceptedSchemaVersion: 2,
    hasPendingChange: true,
    pending: true,
    complete: false,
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
    choices: [{
      field: 'context.includeToolResults',
      value: false,
      unit: '',
      source: 'config',
      effect: 'tool-results-readable',
      scope: 'item',
      equivalent: false,
      incompatible: true,
      confirmed: false,
    }],
    acceptedChoices: [],
    unconfirmed: ['context.includeToolResults'],
    requiresConfirmation: true,
    ignored: {},
    evidence: [{ kind: 'legacy-records', detail: '1 个旧记录文件' }],
    legacyEvidencePresent: true,
    install: { status: 'complete' },
  });
  assert.equal(state.hasPendingChange, true);
  assert.equal(state.complete, false);
  assert.equal(state.choices[0].incompatible, true);
  assert.deepEqual(state.unconfirmed, ['context.includeToolResults']);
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

test('退役枚举：blockedBy 与 configHealth.takeover 不再接受 rule-only', () => {
  const state = {
    found: true,
    storeCorrupt: false,
    sessionModel: null,
    sessionEffort: '',
    globalDefault: '',
    globalEffort: '',
    modelIssues: [],
    effective: '',
    effectiveEffort: '',
    layer: 'unavailable',
    preset: null,
    active: true,
    blockedBy: null,
    trace: { capture: 'summary', ownView: true, turnSummary: true, legacyRow: false },
  };
  assert.equal(getStateResultSchema.parse({ ...state, blockedBy: 'migration-pending' }).blockedBy, 'migration-pending');
  assert.equal(getStateResultSchema.parse({ ...state, blockedBy: 'config-blocked' }).blockedBy, 'config-blocked');
  assert.throws(() => getStateResultSchema.parse({ ...state, blockedBy: 'config-rule-only' }), '退役的 config-rule-only 不在闭集');
  const migration = {
    ok: true,
    acceptedSchemaVersion: null,
    hasPendingChange: false,
    pending: false,
    complete: true,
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
    choices: [],
    acceptedChoices: [],
    unconfirmed: [],
    requiresConfirmation: false,
    ignored: {},
    evidence: [],
    legacyEvidencePresent: false,
    install: { status: 'complete' },
  };
  assert.equal(migrationStateResultSchema.parse({ ...migration, configHealth: { status: 'ok', takeover: 'active' } }).configHealth.takeover, 'active');
  assert.equal(migrationStateResultSchema.parse({ ...migration, configHealth: { status: 'invalid', takeover: 'blocked' } }).configHealth.takeover, 'blocked');
  assert.throws(() => migrationStateResultSchema.parse({ ...migration, configHealth: { status: 'invalid', takeover: 'rule-only' } }), '退役的 rule-only 不在闭集');
});

test('迁移旧选择 schema：退役名单与规则的效果码与逐项确认形态可穿过 strict codec', () => {
  const migration = {
    ok: true,
    acceptedSchemaVersion: 2,
    hasPendingChange: true,
    pending: true,
    complete: false,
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
    choices: [
      { field: 'tools', value: 2, unit: '条', source: 'config', effect: 'tool-list-removed', scope: 'item', equivalent: false, incompatible: true, redacted: true, confirmed: false, acceptedVia: null },
      { field: 'denyPatterns', value: 1, unit: '条', source: 'config', effect: 'deny-patterns-removed', scope: 'item', equivalent: false, incompatible: true, redacted: true, confirmed: true, acceptedVia: 'config' },
    ],
    acceptedChoices: [],
    configAcceptedChoices: ['denyPatterns'],
    unconfirmed: ['tools'],
    requiresConfirmation: true,
    ignored: {},
    evidence: [],
    legacyEvidencePresent: true,
    install: { status: 'complete' },
  };
  const parsed = migrationStateResultSchema.parse(migration);
  assert.equal(parsed.choices[0].effect, 'tool-list-removed');
  assert.equal(parsed.choices[1].effect, 'deny-patterns-removed');
  assert.equal(parsed.choices[1].acceptedVia, 'config');
  assert.deepEqual(parsed.unconfirmed, ['tools']);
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
    commandDigest: 'sha256:0123456789abcdef:8',
    commandBytes: 8,
    escalationReason: '跑测试',
    updatedAt: 1,
  };
  const pendingResult = (overrides) => ({ status: 'ok', revision: 1, entries: [{ ...pendingEntry, ...overrides }] });
  assert.equal(pendingStateResultSchema.parse(pendingResult({ deadlineKind: 'review' })).entries[0].deadlineKind, 'review');
  assert.equal(pendingStateResultSchema.parse(pendingResult({ deadlineKind: 'human', state: 'waiting-human', stage: 'waiting-human' })).entries[0].deadlineKind, 'human');
  assert.equal(pendingStateResultSchema.parse(pendingResult({ deadlineKind: null, deadlineAt: null, remainingMs: null })).entries[0].deadlineKind, null);
  assert.throws(() => pendingStateResultSchema.parse(pendingResult({ deadlineKind: 'queue' })), '倒计时类别闭集外被拒');
  // 端口故障码与复核缺项（ISS-606／D6）：可选；无故障码时不带该键，缺项按结构化项给出。
  const withGap = pendingStateResultSchema.parse(pendingResult({
    failureCode: 'recheck-incomplete',
    conclusion: {
      unverifiedFact: [{ role: 'session-material', kind: 'source-unreadable', sourceRole: 'parent', sessionId: 's0', detail: 'EACCES' }],
      continueFrom: [{ sessionId: 's0', sourceRole: 'parent', fromSeq: 7, toSeq: 9 }],
    },
  })).entries[0];
  assert.equal(withGap.failureCode, 'recheck-incomplete');
  assert.equal(withGap.conclusion.unverifiedFact[0].kind, 'source-unreadable');
  assert.equal(withGap.conclusion.continueFrom[0].fromSeq, 7);
  assert.equal(Object.hasOwn(pendingStateResultSchema.parse(pendingResult({})).entries[0], 'failureCode'), false, '无故障码时不带字段');
  assert.throws(() => pendingStateResultSchema.parse(pendingResult({ failureCode: 1 })), '故障码类型不符被拒');
  assert.throws(() => pendingStateResultSchema.parse(pendingResult({ conclusion: { unverifiedFact: 'x' } })), '缺项必须是数组');
  assert.throws(() => pendingStateResultSchema.parse(pendingResult({ conclusion: { continueFrom: [{ sessionId: 's0', fromSeq: -1, toSeq: 1 }] } })), '续核序号必须非负');
  // 清单类型声明同步新增字段。
  const types = TYPERT.model.services[0].types;
  assert.match(types.find((item) => item.name === 'PendingEntry').declaration, /failureCode\?: string \| null/u);
  assert.match(types.find((item) => item.name === 'Conclusion').declaration, /unverifiedFact\?: UnverifiedFact\[\]/u);
  assert.match(types.find((item) => item.name === 'Conclusion').declaration, /continueFrom\?: ContinueFrom\[\]/u);
  assert.ok(types.some((item) => item.name === 'UnverifiedFact'));
  assert.ok(types.some((item) => item.name === 'ContinueFrom'));
  // 预览/摘要/字节（design §10.4）：无文本时摘要为 null、字节为 0；缺摘要字段的旧形状被 strict 拒绝。
  assert.equal(pendingStateResultSchema.parse(pendingResult({ command: '', commandDigest: null, commandBytes: 0 })).entries[0].commandDigest, null);
  assert.throws(() => pendingStateResultSchema.parse(pendingResult({ commandDigest: undefined })), '缺摘要字段的旧形状被拒');
  // 卡片全文（design §10.1、§10.4）：成功返回完整动作与摘要；不存在/无文本/宽限期外为 not-found；
  // 状态闭集外或命令字段类型不符被拒；无文本时摘要与命令都为 null（不返回空串冒充全文）。
  const full = 'npm test '.repeat(300);
  const okCommand = pendingCommandResultSchema.parse({
    status: 'ok',
    approvalId: 'a1',
    command: full,
    commandDigest: 'sha256:0123456789abcdef:2700',
    commandBytes: Buffer.byteLength(full, 'utf8'),
  });
  assert.equal(okCommand.command, full);
  assert.equal(pendingCommandResultSchema.parse({ status: 'not-found', approvalId: 'a1', command: null, commandDigest: null, commandBytes: null, reason: 'not-found' }).status, 'not-found');
  assert.equal(pendingCommandResultSchema.parse({ status: 'failed', approvalId: 'a1', command: null, commandDigest: null, commandBytes: null, reason: 'runtime-unavailable' }).status, 'failed');
  assert.throws(() => pendingCommandResultSchema.parse({ status: 'ok', approvalId: 'a1', command: 1, commandDigest: null, commandBytes: 0 }), '命令必须是字符串');
  assert.throws(() => pendingCommandResultSchema.parse({ status: 'stale', approvalId: 'a1', command: null, commandDigest: null, commandBytes: null }), '状态闭集外被拒');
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

test('ISS-629 清单：调查残留三态 status／tracking／checks／slotReleased 与 PROCESS_RESIDUAL_LIMIT 在详情 RPC 与类型声明中登记', () => {
  const base = {
    approvalId: 'a1', sessionId: 's1', toolName: 'pwsh', origin: 'main', escalation: 'workspace-write',
    startedAt: 1, endedAt: 2, queueMs: 0, reviewMs: 1, humanWaitMs: 0, finalOutcome: 'rejected', decisionSource: 'model',
    modelOutcome: 'deny', actualModel: 'p/m', effort: 'low', risk: 'high', riskSource: 'model', authorization: 'none',
    authorizationSource: 'model', failureCategory: null, unpersisted: false,
  };
  const detail = traceRecordDetailSchema.parse({
    ...base,
    investigation: {
      rounds: 1, calls: 1, failures: 1,
      tools: [{ name: 'process_list', status: 'error', code: 'PROCESS_RESIDUAL_LIMIT' }],
      stop: {
        occurrences: 3, unconfirmed: 2, residual: 1, waitedMs: 5000,
        details: [
          { tool: 'process_list', reason: 'cancelled', method: 'taskkill-tree', direct: 'exited', descendants: 'unconfirmed', waitedMs: 5, pids: [1, 2], status: 'exited-late', checks: 3, slotReleased: true },
          { tool: 'process_list', reason: 'timeout', method: 'taskkill-tree', direct: 'unconfirmed', descendants: 'unconfirmed', waitedMs: 3, pids: [3], status: 'residual', checks: 1, slotReleased: true },
          { tool: 'process_list', reason: 'timeout', method: 'taskkill-tree', direct: 'unconfirmed', descendants: 'unconfirmed', waitedMs: 2, status: 'unconfirmed', tracking: 'expired', checks: 0, slotReleased: true },
        ],
      },
    },
  });
  const details = detail.investigation.stop.details;
  assert.equal(details[0].status, 'exited-late');
  assert.equal(details[0].checks, 3);
  assert.equal(details[0].slotReleased, true);
  assert.equal(details[1].status, 'residual');
  assert.equal(details[1].slotReleased, true);
  assert.equal(details[2].status, 'unconfirmed');
  assert.equal(details[2].tracking, 'expired');
  assert.equal(detail.investigation.stop.residual, 1);
  assert.equal(detail.investigation.tools[0].code, 'PROCESS_RESIDUAL_LIMIT', '稳定码在逐次调用里原样透传');
  // 三态与 tracking 是闭集：其他值在 RPC 边界被拒，不会被静默剥掉。
  assert.throws(() => investigationStopDetailSchema.parse({ status: 'running' }), 'status 闭集外被拒');
  assert.throws(() => investigationStopDetailSchema.parse({ tracking: 'active' }), 'tracking 只允许 expired');
  assert.throws(() => investigationStopDetailSchema.parse({ checks: -1 }), 'checks 非负');
  // 停止核对的其他字段（如 detailsOmitted、窗口内占位的 residual 计数）仍透传。
  const partial = investigationStopSchema.parse({ occurrences: 1, residual: 1, detailsOmitted: 2 });
  assert.equal(partial.residual, 1);
  assert.equal(partial.detailsOmitted, 2);
  // 清单类型声明同步登记。
  const types = TYPERT.model.services[0].types;
  const names = types.map((item) => item.name);
  for (const name of ['StreamExit', 'InvestigationStopDetail', 'InvestigationStop', 'InvestigationResidualLimitCode']) {
    assert.ok(names.includes(name), `类型声明缺 ${name}`);
  }
  const detailDecl = types.find((item) => item.name === 'InvestigationStopDetail').declaration;
  assert.match(detailDecl, /status\?: "residual" \| "unconfirmed" \| "exited-late"/u);
  assert.match(detailDecl, /tracking\?: "expired"/u);
  assert.match(detailDecl, /checks\?: number/u);
  assert.match(detailDecl, /slotReleased\?: boolean/u);
  assert.match(types.find((item) => item.name === 'InvestigationStop').declaration, /residual\?: number/u);
  assert.match(types.find((item) => item.name === 'InvestigationResidualLimitCode').declaration, /PROCESS_RESIDUAL_LIMIT/u);
});
