/**
 * TYPERT 清单一致性测试。
 *
 * 判据单源：typert 契约（strict codec 与 invocation 检查）住在 `tools/typert-contract.mjs`，本文件与
 * `tools/check-typert-manifest.mjs` 共用同一份（清单结构＋逐条 invocation 的
 * strict codec／invocation 契约检查），避免两处各自维护而漂移。
 * 契约依据：`dsh-typert-loader` 的注册期校验（`lib/index.js` 的 register 路径）与
 * `dsh-typert-registry` 的 `create()` 返回值约定（返回值即 schema，须为 zod v4 实例）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TYPERT } from '../typert.host.js';
import { checkCodec, checkInvocation } from '../tools/typert-contract.mjs';

test('TYPERT 清单：顶层形状合规', () => {
  assert.equal(TYPERT.package, 'dsh-approve-for-me');
  assert.equal(TYPERT.face, 'host');
  assert.ok(Array.isArray(TYPERT.schemas), 'schemas 必须是数组');
  assert.ok(Array.isArray(TYPERT.invocations) && TYPERT.invocations.length > 0, 'invocations 必须非空');
});

test('TYPERT 清单：每条 invocation 满足 strict codec／invocation 契约（含 create() 工厂）', () => {
  const failures = {};
  for (const invocation of TYPERT.invocations) {
    const found = checkInvocation(invocation);
    if (Object.keys(found).length > 0) failures[invocation.id ?? '<无 id>'] = found;
  }
  assert.deepEqual(failures, {}, `以下端点不合规：${JSON.stringify(failures, null, 2)}`);
});

test('TYPERT 清单：端点 id 唯一且与 service/namespace/method 自洽', () => {
  const ids = TYPERT.invocations.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, 'id 必须唯一');
  for (const item of TYPERT.invocations) {
    assert.equal(item.id, `dsh-approve-for-me#${item.namespace}/${item.method}`, `${item.id} 与 namespace/method 不自洽`);
    assert.equal(item.service, item.namespace, `${item.id} 的 service 与 namespace 不一致`);
  }
});

test('TYPERT 清单：checkCodec 本身能失败（对照，防恒真）', () => {
  // 反面对照：缺 create 的 codec 必须被判不合规——正是装载失败的形状。
  const legacy = { mode: 'strict', typeSymbol: 'x#y', schema: {} };
  assert.deepEqual(checkCodec(legacy), ['create 缺失或不是函数（rc.1 要求 create() 工厂）']);
  assert.ok(checkCodec({ mode: 'strict', typeSymbol: 'x#y', create: () => ({}) }).some((item) => item.includes('_zod')));
  assert.deepEqual(checkCodec({ mode: 'strict', typeSymbol: 'x#y', create: () => ({ _zod: {} }) }), []);
  // 正面：真实清单里的 codec 逐个通过（与上一测试同源，此处示证 checkCodec 不恒真也不恒假）。
  for (const item of TYPERT.invocations) {
    assert.deepEqual(checkCodec(item.result), [], `${item.id} result 应合规`);
  }
});

// ── getState 结果扩展（design §7.1 三处同步／§7.2.0 modelIssues） ─────────────

/** 从清单取 getState 的 invocation。 */
function getStateInvocation() {
  return TYPERT.invocations.find((item) => item.method === 'getState');
}

/** 从服务模型取 getState 的成员声明与 GetStateResult 类型声明。 */
function getStateDeclarations() {
  const serviceModel = TYPERT.model.services.find((entry) => entry.key === 'approveForMe');
  const member = serviceModel.members.find((entry) => entry.name === 'getState');
  const type = serviceModel.types.find((entry) => entry.name === 'GetStateResult');
  const issue = serviceModel.types.find((entry) => entry.name === 'ModelIssue');
  return { member, type, issue };
}

test('getState 结果 schema：modelIssues 七字段不被校验或投影丢失，结果不含 byParentModel', () => {
  const invocation = getStateInvocation();
  const schema = invocation.result.create();
  const sample = {
    found: true,
    storeCorrupt: false,
    issuing: 'open',
    sessionModel: 'zai/glm-5.3',
    sessionEffort: 'low',
    globalDefault: 'zai/glm-5.3',
    globalEffort: '',
    modelIssues: [
      {
        scope: 'rule',
        ruleProvider: null,
        ruleModel: 'anthropic/claude-3',
        configured: 'ghost/nope',
        reason: 'unknown provider ghost',
        effectiveLayer: 'follow-parent',
        effectiveModel: '',
      },
      { scope: 'global', ruleProvider: null, ruleModel: '', configured: 'ghost/x', reason: 'unknown provider ghost', effectiveLayer: 'unavailable', effectiveModel: '' },
    ],
    effective: 'zai/glm-5.3',
    effectiveEffort: 'low',
    layer: 'global',
    preset: null,
    active: true,
    trace: { capture: 'summary', ownView: true, turnSummary: true, legacyRow: false },
  };
  const parsed = schema.parse(sample);
  // 七字段逐个在场：缺任何一处声明都会在校验或投影环节丢失（design §7.1）。
  for (const field of ['scope', 'ruleProvider', 'ruleModel', 'configured', 'reason', 'effectiveLayer', 'effectiveModel']) {
    assert.equal(field in parsed.modelIssues[0], true, `modelIssues.${field} 必须保留`);
  }
  assert.equal(parsed.modelIssues.length, 2);
  // 损坏标记（requirements §5.1）：必填布尔，缺失即被校验拒绝——网关不得剥除该投影。
  assert.equal(parsed.storeCorrupt, false);
  assert.throws(() => schema.parse({ ...sample, storeCorrupt: undefined }));
  // 协调域发放状态（design §5.1.1 状态读回一致性）：必填字符串，真实暂停时不冒称普通发放。
  assert.equal(parsed.issuing, 'open');
  assert.equal(schema.parse({ ...sample, issuing: 'plugin-unavailable' }).issuing, 'plugin-unavailable');
  assert.throws(() => schema.parse({ ...sample, issuing: undefined }), 'issuing 必填，缺失即被校验拒绝');
  // 结果 schema 不含 byParentModel：该键仍是配置输入（compat 读取），仅结果 schema 侧不投影。
  assert.equal('byParentModel' in parsed, false);
  assert.equal(JSON.stringify(schema).includes('byParentModel'), false);
  // 缺 modelIssues 的载荷必须被校验拒绝（必填，不是可选扩展）。
  assert.throws(() => schema.parse({ ...sample, modelIssues: undefined }));
});

test('getState 三处同步：类型声明与成员描述都含 modelIssues 与 storeCorrupt，不含 byParentModel', () => {
  const { member, type, issue } = getStateDeclarations();
  assert.match(type.declaration, /modelIssues: \{ scope: string; ruleProvider: string \| null; ruleModel: string; configured: string; reason: string; effectiveLayer: string; effectiveModel: string \}\[\]/u);
  assert.match(type.declaration, /storeCorrupt: boolean/u, 'GetStateResult 类型含损坏标记（三处同步缺一会被 strict 网关剥除）');
  assert.match(type.declaration, /issuing: string/u, 'GetStateResult 类型含协调域发放状态（三处同步缺一会被 strict 网关剥除）');
  assert.doesNotMatch(type.declaration, /byParentModel/u, 'GetStateResult 类型不含 byParentModel（结果侧不投影；配置输入仍兼容读取）');
  assert.match(issue.declaration, /scope: string; ruleProvider: string \| null; ruleModel: string; configured: string; reason: string; effectiveLayer: string; effectiveModel: string/u);
  // 成员描述：签名为 Promise（getState 异步选择），jsDoc 提及 modelIssues、storeCorrupt 与 issuing。
  assert.match(member.signature, /Promise<GetStateResult>/u);
  assert.match(member.jsDoc, /modelIssues/u);
  assert.match(member.jsDoc, /storeCorrupt/u);
  assert.match(member.jsDoc, /issuing/u, '成员描述提及协调域发放状态读回');
  assert.match(member.summary, /diagnostics/u);
});

test('setSessionModel 结果扩展三处同步：backupFile 可选出现在 schema、类型声明与成员描述', () => {
  const serviceModel = TYPERT.model.services.find((entry) => entry.key === 'approveForMe');
  const invocation = TYPERT.invocations.find((item) => item.method === 'setSessionModel');
  const schema = invocation.result.create();
  const member = serviceModel.members.find((entry) => entry.name === 'setSessionModel');
  const type = serviceModel.types.find((entry) => entry.name === 'SetSessionModelResult');
  // 备份文件名可选：普通成功无此字段，备份重建成功携带（requirements §5.1）。
  assert.deepEqual(schema.parse({ ok: true }), { ok: true });
  assert.deepEqual(schema.parse({ ok: false, error: 'session-store-backup-failed' }), { ok: false, error: 'session-store-backup-failed' });
  assert.deepEqual(schema.parse({ ok: true, backupFile: 'session-models.corrupt-20260101T000000000.json' }), {
    ok: true,
    backupFile: 'session-models.corrupt-20260101T000000000.json',
  });
  assert.match(type.declaration, /backupFile\?: string/u);
  assert.match(member.jsDoc, /backupFile/u);
});

// ── traceRecord 详情 capture 字段（design §8.2 词汇表，三处同步） ────────

/** 从清单取 traceRecord 的 invocation 与服务模型声明。 */
function getTraceRecordParts() {
  const invocation = TYPERT.invocations.find((item) => item.method === 'traceRecord');
  const serviceModel = TYPERT.model.services.find((entry) => entry.key === 'approveForMe');
  const member = serviceModel.members.find((entry) => entry.name === 'traceRecord');
  const type = serviceModel.types.find((entry) => entry.name === 'TraceRecordResult');
  return { invocation, member, type };
}

test('traceRecord 三处同步：结果 schema、类型声明与成员描述都含 capture 生效标记', () => {
  const { invocation, member, type } = getTraceRecordParts();
  assert.ok(invocation, 'traceRecord invocation 应在清单');
  // ① 结果 schema：capture 为可选字符串，能透传三档值（缺任何一处声明该字段在校验或投影环节丢失）。
  const schema = invocation.result.create();
  const base = {
    record: {
      approvalId: 'a-1', callId: null, toolName: null, origin: null, escalation: null,
      startedAt: 1, endedAt: 2, queueMs: 0, reviewMs: 0, humanWaitMs: null,
      decision: 'rejected', outcome: 'rejected', source: 'llm', model: null, effort: null,
      risk: null, auth: null, reason: '', subject: null, truncated: false, persisted: true,
    },
  };
  for (const tier of ['off', 'summary', 'full']) {
    const parsed = schema.parse({ record: { ...base.record, capture: tier } });
    assert.equal(parsed.record.capture, tier, `capture=${tier} 应通过校验并保留`);
  }
  const without = schema.parse(base);
  assert.equal('capture' in without.record, false, '旧记录无 capture 应照常通过（可选字段）');
  assert.equal('persisted' in without.record, true, 'persisted 是必填布尔（写失败未持久化标注，design §8.5）');
  // ② 类型声明串：`capture?: string;` 紧随 `tools`、后接 `fieldsDefaulted`；`persisted: boolean;` 紧随 `truncated`。
  assert.match(type.declaration, /tools\?: number; capture\?: string; fieldsDefaulted\?: string;/u, 'TraceRecordResult 类型声明应含 capture（tools 后）');
  assert.match(type.declaration, /truncated: boolean; persisted: boolean;/u, '类型声明应含 persisted（truncated 后）');
  // ③ 成员 jsDoc：提及写入时采集档与未持久化标注。
  assert.match(member.jsDoc, /capture/u, 'traceRecord 成员 jsDoc 应提及 capture 采集档');
  assert.match(member.jsDoc, /off\/summary\/full/u, 'jsDoc 应写明三档取值与缺省');
  assert.match(member.jsDoc, /persisted/u, 'jsDoc 应提及 persisted 未持久化标注');
});

test('traceRecord 三处同步：引用身份绑定与查询覆盖投影字段齐备（design §8.2-binding/coverage）', () => {
  const { invocation, member, type } = getTraceRecordParts();
  // ① 结果 schema：五个投影字段可选；refs 联合收数字旧形态与绑定数组新形态（含
  // hashUnavailable 的 seq 形态——hash 与 hashUnavailable 互斥由 union 分支各自承载）。
  const schema = invocation.result.create();
  const base = {
    record: {
      approvalId: 'a-1', callId: null, toolName: null, origin: null, escalation: null,
      startedAt: 1, endedAt: 2, queueMs: 0, reviewMs: 0, humanWaitMs: null,
      decision: 'rejected', outcome: 'rejected', source: 'llm', model: null, effort: null,
      risk: null, auth: null, reason: '', subject: null, truncated: false, persisted: true,
      authorizationBasis: {
        status: 'ok', basis: 'trusted-original', effect: 'substantive', refs: [
          {
            ref: 'hr_t1', session: 'sess-x', origin: 'this-session', evidenceVersion: 'v@1:0', seq: 4,
            inputIndex: 0,
            kind: 'user/message', turn: 1, eligibility: 'cross-turn-enabled', sourceVerified: true,
            hash: 'a'.repeat(40), delivered: [{ start: 0, end: 100 }], totalBytes: 100,
          },
          {
            ref: null, session: 'sess-x', origin: 'this-session', evidenceVersion: 'v@1:0', seq: 5,
            kind: 'user/message', turn: null, eligibility: 'unverified', hashUnavailable: true,
            deliveredComplete: false,
          },
        ],
        refsOmitted: 1, policyCategories: [], registeredBy: 'model',
      },
      evidenceQueries: [{ tool: 'history_search', status: 'ok', query: 'deploy', cursorOpen: true }],
      evidenceQueriesOmitted: 0,
      coverage: {
        scopes: [{ session: 'sess-x', origin: 'this-session', scanned: [{ start: 1, end: 9 }], unscanned: [{ start: 10, end: null }], reachedStart: true, reachedEnd: false, reason: 'cursor-open' }],
        citations: [{ ref: 'hr_t1', seq: 4, complete: true }],
        citationsComplete: true,
      },
      materialScope: {
        sealedAt: 1234, coverage: 'complete',
        sources: [{ sessionId: 'sess-x', origin: 'this-session', sealOrder: 1, evidenceVersion: 'v@1:0', capturedEvents: 3, coverage: 'complete', retention: 'kept' }],
        chain: 1,
      },
      settlementChecks: {
        basis: { passed: true }, budget: { passed: false, items: ['modelCalls'] }, cancel: { passed: true },
        identity: { passed: true }, fixedVersion: { passed: true },
        designated: { allPassed: true, perToken: [{ token: 'lref_a', passed: true, reason: 'ok' }] },
      },
    },
  };
  const parsed = schema.parse(base);
  assert.equal(parsed.record.authorizationBasis.refs.length, 2, '绑定数组按新形态通过');
  assert.equal(parsed.record.authorizationBasis.refs[1].hashUnavailable, true);
  assert.equal(parsed.record.authorizationBasis.refs[0].inputIndex, 0, '逐输入条目下标随绑定通过（§3.2.2 refs 投影）');
  assert.equal(parsed.record.evidenceQueries.length, 1);
  assert.equal(parsed.record.coverage.scopes.length, 1);
  assert.equal(parsed.record.materialScope.coverage, 'complete');
  assert.equal(parsed.record.settlementChecks.designated.allPassed, true);
  // refs 数字旧形态照常通过联合另一分支；互斥负面：hash 形态不得同时带 hashUnavailable。
  const legacy = schema.parse({
    record: { ...base.record, authorizationBasis: { status: 'ok', basis: 'trusted-original', effect: 'substantive', refs: 2, policyCategories: [], registeredBy: 'model' } },
  });
  assert.equal(legacy.record.authorizationBasis.refs, 2, '旧计数形态照常通过');
  const bothPresent = structuredClone(base);
  bothPresent.record.authorizationBasis.refs[0].hashUnavailable = true;
  assert.throws(() => schema.parse(bothPresent), /hash/u, 'hash 与 hashUnavailable 同时不在场合法形态之外');
  // 投影自洽负例：防御分支对非法子字段按省略（而非 null）——null 子字段形态
  // 被封闭字段集拒绝，投影侧与 schema 侧同口径。
  const segmentNull = structuredClone(base);
  segmentNull.record.authorizationBasis.refs[0].segment = null;
  assert.throws(() => schema.parse(segmentNull), /segment/u, 'segment null 不进合法形态（非法片段序按省略处理）');
  const designatedNull = structuredClone(base);
  designatedNull.record.authorizationBasis.refs[0].designated = null;
  assert.throws(() => schema.parse(designatedNull), /designated/u, 'designated null 不进合法形态（半截关联按整组省略）');
  // ② 类型声明串：五个投影字段与 refsOmitted 均可选在场。
  for (const field of ['evidenceQueries?', 'evidenceQueriesOmitted?', 'coverage?', 'materialScope?', 'settlementChecks?']) {
    assert.match(type.declaration, new RegExp(`${field.replace('?', '\\?')}:`, 'u'), `TraceRecordResult 类型声明应含 ${field}`);
  }
  assert.match(type.declaration, /refsOmitted\?: number;/u, '类型声明应含 refsOmitted');
  assert.match(type.declaration, /inputIndex\?: number;/u, '类型声明应含 inputIndex（逐输入绑定三处同步之一）');
  // ③ 成员 jsDoc：提及投影与绑定。
  assert.match(member.jsDoc, /evidenceQueries/u, 'jsDoc 应提及取证查询投影');
  assert.match(member.jsDoc, /settlementChecks/u, 'jsDoc 应提及结算检查投影');
  assert.match(member.jsDoc, /refs/u, 'jsDoc 应提及引用身份绑定（refs 联合形态）');
});

// ── 冷却徽标与手动解除端点（需求增补 H5／design §12.3，三处同步） ─────────────

test('traceRecords 三处同步：结果 schema、类型声明与成员描述都含 writeFailed 未持久化标记', () => {
  const invocation = TYPERT.invocations.find((item) => item.method === 'traceRecords');
  const serviceModel = TYPERT.model.services.find((entry) => entry.key === 'approveForMe');
  const member = serviceModel.members.find((entry) => entry.name === 'traceRecords');
  const type = serviceModel.types.find((entry) => entry.name === 'TraceRecordsResult');
  assert.ok(invocation, 'traceRecords invocation 应在清单');
  // ① 结果 schema：writeFailed 必填布尔——生产门面漏委托时经装配的调用路径会在校验层暴露。
  const schema = invocation.result.create();
  schema.parse({ records: [], readFailed: false, writeFailed: false });
  assert.throws(() => schema.parse({ records: [], readFailed: false }), /writeFailed/u, 'writeFailed 缺失应被校验拒绝');
  // ② 类型声明串：writeFailed 紧随 readFailed。
  assert.match(type.declaration, /readFailed: boolean; writeFailed: boolean;/u, 'TraceRecordsResult 类型声明应含 writeFailed');
  // ③ 成员 jsDoc：提及未持久化标记。
  assert.match(member.jsDoc, /writeFailed/u, 'traceRecords 成员 jsDoc 应提及 writeFailed');
});

/** 从清单取 breakerState/clearBreaker 的 invocation 与服务模型声明。 */
function getBreakerParts(method, typeName) {
  const invocation = TYPERT.invocations.find((item) => item.method === method);
  const serviceModel = TYPERT.model.services.find((entry) => entry.key === 'approveForMe');
  const member = serviceModel.members.find((entry) => entry.name === method);
  const type = serviceModel.types.find((entry) => entry.name === typeName);
  return { invocation, member, type };
}

test('breakerState 三处同步：结果 schema 校验四字段快照、类型声明与成员描述齐备', () => {
  const { invocation, member, type } = getBreakerParts('breakerState', 'BreakerState');
  assert.ok(invocation, 'breakerState invocation 应在清单');
  // ① 结果 schema：四字段必填——快照缺任一字段（如实现退回裸布尔）在校验层即红。
  const schema = invocation.result.create();
  const sample = { open: true, openedAt: 1719_000_000_000, cooldownMs: 600_000, remainingMs: 240_000 };
  assert.deepEqual(schema.parse(sample), sample);
  assert.deepEqual(
    schema.parse({ open: false, openedAt: null, cooldownMs: 600_000, remainingMs: 0 }),
    { open: false, openedAt: null, cooldownMs: 600_000, remainingMs: 0 },
    '未冷却形状（openedAt=null）照常通过',
  );
  for (const dropped of ['open', 'openedAt', 'cooldownMs', 'remainingMs']) {
    assert.throws(() => schema.parse({ ...sample, [dropped]: undefined }), `缺 ${dropped} 必须被校验拒绝`);
  }
  // ② 类型声明：与 schema 同构（三处同步——zod schema、invocation、模型类型）。
  assert.match(type.declaration, /open: boolean; openedAt: number \| null; cooldownMs: number; remainingMs: number;/u);
  // ③ 成员描述：无参、直接返回（同步方法），jsDoc 提及徽标用途与实例口径。
  assert.match(member.signature, /breakerState\(args: \{\}\): BreakerState/u);
  assert.match(member.jsDoc, /cooldown/u);
  assert.match(member.jsDoc, /shared across sessions within one plugin instance/u, 'jsDoc 应写明实例内共享口径');
});

test('clearBreaker 三处同步：结果 schema 只收 ok、类型声明与成员描述齐备', () => {
  const { invocation, member, type } = getBreakerParts('clearBreaker', 'ClearBreakerResult');
  assert.ok(invocation, 'clearBreaker invocation 应在清单');
  // ① 结果 schema：只投影 ok——计数快照只进审计行，不进 RPC 结果（design §12.3）；
  // 与本清单其余 zod object 同口径，多余字段被剥离（strip）而非报错。
  const schema = invocation.result.create();
  assert.deepEqual(schema.parse({ ok: true }), { ok: true });
  assert.deepEqual(schema.parse({ ok: true, consecutive: 3 }), { ok: true }, '多余字段被剥离，不出现在结果');
  assert.throws(() => schema.parse({}), '缺 ok 必须被拒绝');
  assert.throws(() => schema.parse({ ok: 'yes' }), 'ok 非布尔必须被拒绝');
  // ② 类型声明。
  assert.match(type.declaration, /ok: boolean;/u);
  // ③ 成员描述：无参、直接返回，jsDoc 说明未冷却时同样成功。
  assert.match(member.signature, /clearBreaker\(args: \{\}\): ClearBreakerResult/u);
  assert.match(member.jsDoc, /clearing while closed/u, 'jsDoc 应说明未冷却时的等价成功');
});

// ── 人工通道改型端点与条目扩展（需求增补 H7／design §12.5，三处同步） ───────────

/** 从清单取 answerPending 的 invocation 与服务模型声明。 */
function getAnswerPendingParts() {
  const invocation = TYPERT.invocations.find((item) => item.method === 'answerPending');
  const serviceModel = TYPERT.model.services.find((entry) => entry.key === 'approveForMe');
  const member = serviceModel.members.find((entry) => entry.name === 'answerPending');
  const type = serviceModel.types.find((entry) => entry.name === 'AnswerPendingResult');
  return { invocation, member, type };
}

test('answerPending 三处同步：参数闭集校验、结果双态、类型声明与成员描述齐备', () => {
  const { invocation, member, type } = getAnswerPendingParts();
  assert.ok(invocation, 'answerPending invocation 应在清单');
  // ① 参数：outcome 是闭集 enum——非闭集值在网关校验层即红（bridge 二次校验同向）。
  const outcomeParam = invocation.parameters.find((item) => item.name === 'outcome');
  assert.ok(outcomeParam, 'outcome 参数应在声明里');
  assert.throws(() => outcomeParam.codec.create?.().parse?.('allow'), '闭集外 outcome 应被 zod 拒绝');
  assert.equal(outcomeParam.codec.create?.().parse?.('allowed-once'), 'allowed-once');
  assert.equal(outcomeParam.codec.create?.().parse?.('rejected'), 'rejected');
  // ② 结果 schema：answered/no-pending 双态闭集。
  const schema = invocation.result.create();
  assert.deepEqual(schema.parse({ status: 'answered' }), { status: 'answered' });
  assert.deepEqual(schema.parse({ status: 'no-pending' }), { status: 'no-pending' });
  assert.throws(() => schema.parse({ status: 'maybe' }), '闭集外 status 必须被拒绝');
  assert.throws(() => schema.parse({}), '缺 status 必须被拒绝');
  // ③ 类型声明与成员描述：三处同步。
  assert.match(type.declaration, /status: "answered" \| "no-pending";/u);
  assert.match(member.signature, /answerPending\(sessionId: string, approvalId: string, outcome: "allowed-once" \| "rejected"\): AnswerPendingResult/u);
  assert.match(member.jsDoc, /no-pending/u, 'jsDoc 应写明迟到应答的 no-pending 语义');
  assert.match(member.jsDoc, /races review, cancellation and deadlines/u, 'jsDoc 应写明与审查、取消、时限竞速');
});

test('pendingState 条目扩展三处同步：approvalId/toolName/command/escalationReason 在 schema 与类型声明里齐备', () => {
  const invocation = TYPERT.invocations.find((item) => item.method === 'pendingState');
  assert.ok(invocation, 'pendingState invocation 应在清单');
  // ① 结果 schema：四字段必填——缺声明即在校验/投影环节丢失（design §12.5 卡片自带内容）。
  // escalationReason 是 `string | {en, zh?}` union（design §12.5）：字符串支兼容旧后端，
  // 对象支承载 LocalizedText 分支（en 必填回退键、zh 可选）。
  const schema = invocation.result.create();
  const base = {
    callId: 'c1',
    state: 'waiting-human',
    cause: 'deny',
    reason: 'risky',
    startedAt: 1719_000_000_000,
    deadlineAt: null,
    deadlineKind: null,
    materialFixed: true,
    approvalId: 'a1',
    toolName: 'pwsh',
    command: 'npm i',
    escalationReason: 'escalate sandbox',
    updatedAt: 1719_000_000_001,
  };
  const parsed = schema.parse({ entries: [base] });
  assert.equal(parsed.entries[0].approvalId, 'a1');
  assert.equal(parsed.entries[0].toolName, 'pwsh');
  assert.equal(parsed.entries[0].command, 'npm i');
  assert.equal(parsed.entries[0].escalationReason, 'escalate sandbox');
  // union 对象支：{en, zh} 与单 {en} 都合法（zh 可选）。
  assert.deepEqual(
    schema.parse({ entries: [{ ...base, escalationReason: { en: 'Allow with danger-full-access', zh: '允许使用 danger-full-access' } }] }).entries[0].escalationReason,
    { en: 'Allow with danger-full-access', zh: '允许使用 danger-full-access' },
    '对象双分支通过校验',
  );
  assert.deepEqual(
    schema.parse({ entries: [{ ...base, escalationReason: { en: 'EN only' } }] }).entries[0].escalationReason,
    { en: 'EN only' },
    '单 en 分支通过校验（zh 可选）',
  );
  // union 外形态拒绝：en 缺席（zh-only 不是 LocalizedText）、分支非字符串、原始类型。
  assert.throws(() => schema.parse({ entries: [{ ...base, escalationReason: { zh: '仅中文' } }] }), '缺 en 回退键的对象必须被拒绝');
  assert.throws(() => schema.parse({ entries: [{ ...base, escalationReason: { en: 1, zh: 'x' } }] }), '非字符串分支必须被拒绝');
  assert.throws(() => schema.parse({ entries: [{ ...base, escalationReason: 5 }] }), '原始类型必须被拒绝');
  for (const dropped of ['approvalId', 'toolName', 'command', 'escalationReason', 'materialFixed']) {
    assert.throws(() => schema.parse({ entries: [{ ...base, [dropped]: undefined }] }), `缺 ${dropped} 必须被校验拒绝`);
  }
  // materialFixed 三值布尔（design §7.4）：true/false/null 都合法，非布尔拒绝（防投影丢字段
  // 与脏值冒充）。
  assert.equal(schema.parse({ entries: [{ ...base, materialFixed: false }] }).entries[0].materialFixed, false, 'false 通过校验');
  assert.equal(schema.parse({ entries: [{ ...base, materialFixed: null }] }).entries[0].materialFixed, null, 'null（未投影）通过校验');
  assert.throws(() => schema.parse({ entries: [{ ...base, materialFixed: 'yes' }] }), '非布尔必须被拒绝');
  // ② 类型声明：五字段在场；escalationReason 声明为 union、materialFixed 声明为 boolean | null。
  const serviceModel = TYPERT.model.services.find((entry) => entry.key === 'approveForMe');
  const type = serviceModel.types.find((entry) => entry.name === 'PendingState');
  assert.match(type.declaration, /approvalId: string; toolName: string; command: string;/u);
  assert.match(type.declaration, /escalationReason: string \| \{ en: string; zh\?: string \};/u, '类型声明承载 string | LocalizedText union');
  assert.match(type.declaration, /materialFixed: boolean \| null;/u, '类型声明承载 materialFixed 三值布尔');
  // ③ 成员 jsDoc：提及应答寻址、卡片内容、理由 union 的按页解析与材料固定投影。
  const member = serviceModel.members.find((entry) => entry.name === 'pendingState');
  assert.match(member.jsDoc, /approvalId for answering/u);
  assert.match(member.jsDoc, /localized branches/u, 'jsDoc 应写明理由 union 的分支形态');
  assert.match(member.jsDoc, /each client page/u, 'jsDoc 应写明按客户端页面语言解析');
  assert.match(member.jsDoc, /materialFixed/u, 'jsDoc 应写明 materialFixed 投影（true 固定／false 排队或未审查／null 未投影）');
});
