/**
 * bridge RPC 执行路径（design §10.1、§7.2、§8.2、§8.6、§2.2）。
 *
 * `test/typert-manifest.test.mjs` 核对注册与清单，`test/runtime-rpc.test.mjs` 用桩运行时核对委托形状；
 * 本文件补两件事：
 * 1. 13 个 RPC 在运行时**未注入**（`undefined`）、**未就绪**（`null`——装配早期 `core.runtime` 的初值；
 *    缺方法的空对象）与**已停止**时的真实失败形态：依赖运行时的 6 个端点返回 `runtime-unavailable` 而不是
 *    抛未捕获异常，其余 7 个不依赖运行时；每个返回值都能被 Typert strict schema 接受（网关不会在
 *    序列化时二次报错）。
 * 2. bridge → 真实 `createRuntime` 的端到端：`pendingCommand` 的同会话全文／跨会话与未知 `not-found`／
 *    结算后 30 秒宽限期；`answerPending` 的 answered／已结算 no-pending／会话不匹配；`traceRecord(s)` 的
 *    同会话 ok、跨会话 not-found、窗口；以及跳过路径（预设不在名单、`trigger.unknown` 两态、
 *    `trigger.subagents=skip`）的 `next()`、审计聚合与逐条、`getState.active` 的一致性。
 * 3. `getState` 与审批同源解析（ISS-624）：实际接收方取审批路由的同一函数（含工具能力表回退），
 *    回退原因以 `modelIssues` 条目交给客户端；目录／父模型／选择更新后重新解析。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ApproveForMeService, RPC_METHODS, reconcileModelIssues } from '../lib/bridge.js';
import { createDriveTypesHealth } from '../lib/core/drive-types.js';
import { createToolSupportTable, resolveReviewerRoute } from '../lib/core/review-model.js';
import { COMMAND_GRACE_MS } from '../lib/runtime/human-channel.js';
import { Config, normalizeConfig } from '../lib/config.js';
import {
  acceptDataSendingResultSchema,
  answerPendingResultSchema,
  getStateResultSchema,
  migrationStateResultSchema,
  modelCatalogResultSchema,
  modelEffortsResultSchema,
  pendingCommandResultSchema,
  pendingSessionsResultSchema,
  pendingStateResultSchema,
  presetCatalogResultSchema,
  setSessionModelResultSchema,
  traceRecordResultSchema,
  traceRecordsResultSchema,
} from '../typert.host.js';
import { escalationReq, fakeClock, harness, session } from './helpers/runtime-harness.mjs';

/** 依赖运行时端口的 6 个端点；缺席时必须返回 `failed` + `runtime-unavailable`。 */
const RUNTIME_RPC = Object.freeze(['pendingState', 'pendingCommand', 'answerPending', 'pendingSessions', 'traceRecords', 'traceRecord']);

/** 每个 RPC 的一组合法实参。 */
const ARGS = Object.freeze({
  getState: ['s1'],
  setSessionModel: ['s1', null],
  modelEfforts: ['p', 'm'],
  modelCatalog: [],
  pendingState: ['s1'],
  pendingCommand: ['s1', 'a1'],
  answerPending: ['s1', 'a1', 'rejected'],
  pendingSessions: [['s1']],
  presetCatalog: [],
  traceRecords: ['s1'],
  traceRecord: ['s1', 'a1'],
  migrationState: [],
  acceptDataSending: [],
});

/** 每个 RPC 结果的 strict schema（网关按它序列化）。 */
const SCHEMA = Object.freeze({
  getState: getStateResultSchema,
  setSessionModel: setSessionModelResultSchema,
  modelEfforts: modelEffortsResultSchema,
  modelCatalog: modelCatalogResultSchema,
  pendingState: pendingStateResultSchema,
  pendingCommand: pendingCommandResultSchema,
  answerPending: answerPendingResultSchema,
  pendingSessions: pendingSessionsResultSchema,
  presetCatalog: presetCatalogResultSchema,
  traceRecords: traceRecordsResultSchema,
  traceRecord: traceRecordResultSchema,
  migrationState: migrationStateResultSchema,
  acceptDataSending: acceptDataSendingResultSchema,
});

/** 最小 cordis 上下文：`TypertRemoteService` 构造只需 reflect；`ctx.sessions` 供 `sessionOf` 读取。 */
function makeCtx({ sessions = { get: () => undefined, list: () => [] }, permissionPresets } = {}) {
  const ctx = { sessions, reflect: { provide() {} }, get: () => undefined };
  if (permissionPresets !== undefined) ctx.permissionPresets = permissionPresets;
  return ctx;
}

/** 配置读取门（经 normalizeConfig 补默认值）。 */
const configGate = (overrides = {}) => {
  const cfg = normalizeConfig(Config(overrides));
  return { read: () => ({ ok: true, cfg }) };
};

/** 用生产装配的形状建立服务：运行时来自 `core.runtime`。 */
function makeService({ core = {}, ctx, config } = {}) {
  return new ApproveForMeService(ctx ?? makeCtx(), { core, config: config ?? configGate() });
}

/** 等一个微任务轮次，直到条件成立（真实计时器，测试专用）。 */
async function waitFor(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** 可阻塞的审查替身：由测试 resolve；按端口契约先上报 `reviewing`。 */
function blockingReview() {
  let resolveReview;
  let rejectReview;
  const started = { count: 0 };
  const promise = new Promise((resolve, reject) => {
    resolveReview = resolve;
    rejectReview = reject;
  });
  const review = (binding, ctx) => {
    started.count += 1;
    ctx?.onStage?.('reviewing');
    const onAbort = () => rejectReview(new Error('review aborted'));
    if (ctx?.signal?.aborted === true) onAbort();
    else ctx?.signal?.addEventListener?.('abort', onAbort, { once: true });
    return promise;
  };
  return { review, resolve: resolveReview, reject: rejectReview, started };
}

/** 不该被调用的审查替身。 */
const mustNotReview = async () => {
  throw new Error('must not review');
};

const MODEL_ALLOW = { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '委托范围内', attempts: 1, provider: 'p', model: 'm' };

test('RPC 清单与 schema 一一对应；运行时端点闭集恰为 6 个', () => {
  assert.deepEqual([...RPC_METHODS].sort(), Object.keys(ARGS).sort());
  assert.deepEqual([...RPC_METHODS].sort(), Object.keys(SCHEMA).sort());
  for (const method of RUNTIME_RPC) assert.ok(RPC_METHODS.includes(method), method);
});

test('运行时未注入／未就绪：13 个 RPC 都不抛异常，依赖运行时的 6 个返回 runtime-unavailable 且结果过 strict schema', async () => {
  const states = [
    { label: '未注入（core.runtime 缺省）', runtime: undefined, omit: true },
    { label: '未就绪（core.runtime 为 null，即装配早期的初值）', runtime: null },
    { label: '未就绪（空对象，无任何端口）', runtime: {} },
    { label: '未就绪（端口不是函数）', runtime: { pendingState: 'nope', pendingCommand: 42 } },
  ];
  for (const state of states) {
    const core = { state: 'constructing' };
    if (!state.omit) core.runtime = state.runtime;
    const service = makeService({ core });
    assert.equal(service.runtime, state.runtime, `${state.label}：服务持有的运行时与注入一致`);
    for (const method of RPC_METHODS) {
      const value = await service[method](...ARGS[method]);
      assert.ok(value !== null && typeof value === 'object', `${state.label}：${method} 返回对象`);
      SCHEMA[method].parse(value);
      if (RUNTIME_RPC.includes(method)) {
        assert.equal(value.status, 'failed', `${state.label}：${method} 状态为 failed`);
        assert.equal(value.reason, 'runtime-unavailable', `${state.label}：${method} 原因为 runtime-unavailable`);
      } else {
        assert.notEqual(value.status, 'failed', `${state.label}：${method} 不依赖运行时`);
      }
    }
  }
});

test('getState 下发盘符类型查询的健康快照（design §10.2）：服务有记录器时取其快照，没有时下发“没有失败记录”，都过 strict schema', async () => {
  const health = createDriveTypesHealth();
  health.record({ status: 'timeout' });
  health.record({ status: 'timeout' });
  const reported = getStateResultSchema.parse(await makeService({ core: { state: 'constructing', runtime: null, driveTypesHealth: health } }).getState('s1'));
  assert.deepEqual(reported.driveTypes, { unavailable: true, failures: 2, reason: 'timeout', timeoutMs: 3000 }, '连续两次失败的快照原样下发');
  const bare = getStateResultSchema.parse(await makeService({ core: { state: 'constructing', runtime: null } }).getState('s1'));
  assert.deepEqual(bare.driveTypes, { unavailable: false, failures: 0, reason: null, timeoutMs: 3000 }, '没有记录器时不缺失，也不冒充故障');
  // 退役或未知的原因类别过不了 schema：原因闭集与设置页的文案键一致。
  assert.throws(() => getStateResultSchema.parse({ ...bare, driveTypes: { ...bare.driveTypes, reason: 'spawn-error' } }));
});

test('运行时部分就绪：只有提供的端口可用，其余端点各自按 runtime-unavailable 返回', () => {
  const service = makeService({ core: { state: 'constructing', runtime: { pendingState: () => ({ entries: [], revision: 7 }) } } });
  assert.deepEqual(pendingStateResultSchema.parse(service.pendingState('s1')), { status: 'ok', entries: [], revision: 7 });
  for (const method of RUNTIME_RPC.filter((name) => name !== 'pendingState')) {
    const value = service[method](...ARGS[method]);
    assert.equal(value.status, 'failed', method);
    assert.equal(value.reason, 'runtime-unavailable', method);
  }
});

test('不依赖运行时的 7 个端点在运行时缺席时返回各自的真实结果', async () => {
  const service = makeService({ core: { state: 'constructing', runtime: null }, config: configGate({ trigger: { presets: ['auto-approve', 'workspace-write'] } }) });
  const state = getStateResultSchema.parse(await service.getState('s1'));
  assert.equal(state.found, false, '会话不存在如实报告 found=false');
  assert.equal(state.layer, 'unavailable', '没有 llm 时选择层为 unavailable，不伪造生效模型');
  assert.equal(setSessionModelResultSchema.parse(service.setSessionModel('s1', null)).error, 'session-store-unwritable', '没有文件载体时写入失败带稳定错误码');
  assert.deepEqual(modelEffortsResultSchema.parse(await service.modelEfforts('p', 'm')), { efforts: [], defaultEffort: '' });
  assert.deepEqual(modelCatalogResultSchema.parse(await service.modelCatalog()), { providers: [] });
  const catalog = presetCatalogResultSchema.parse(service.presetCatalog());
  assert.deepEqual(catalog.presets, [], '预设服务缺失时目录为空');
  assert.deepEqual(catalog.configured, ['auto-approve', 'workspace-write'], '配置回显不受服务缺失影响');
  const migration = migrationStateResultSchema.parse(service.migrationState());
  assert.equal(migration.ok, false);
  assert.equal(migration.reason, 'migration-unavailable');
  // ISS-618：configHealth 必须穿过 strict codec，设置页才能显示生效配置受损的提示。
  assert.deepEqual(migration.configHealth, { status: 'ok', takeover: 'active' });
  const accepted = acceptDataSendingResultSchema.parse(service.acceptDataSending());
  assert.equal(accepted.ok, false);
  assert.equal(accepted.changed, false);
  assert.equal(accepted.error, 'migration-unavailable');
});

test('参数校验在进入运行时前拒绝：缺 id、非法 outcome、会话名单不是 1..64 个字符串', () => {
  const calls = [];
  const runtime = Object.fromEntries(RUNTIME_RPC.map((name) => [name, (value) => { calls.push(name); return { status: 'failed' }; }]));
  const service = makeService({ core: { state: 'accepting', runtime } });
  assert.throws(() => service.pendingCommand('', 'a1'), /requires sessionId/u);
  assert.throws(() => service.pendingCommand('s1', ''), /requires approvalId/u);
  assert.throws(() => service.answerPending('s1', '', 'rejected'), /requires approvalId/u);
  assert.throws(() => service.answerPending('s1', 'a1', 'cancel'), /allowed-once or rejected/u);
  assert.throws(() => service.answerPending('s1', 'a1', undefined), /allowed-once or rejected/u);
  assert.throws(() => service.pendingSessions([]), /1\.\.64/u);
  assert.throws(() => service.pendingSessions('s1'), /1\.\.64/u);
  assert.throws(() => service.pendingSessions(Array.from({ length: 65 }, (_, index) => `s${index}`)), /1\.\.64/u);
  assert.deepEqual(calls, [], '参数不合法时不触碰运行时');
});

test('bridge → 真实运行时：卡片全文、人工应答、宽限期与记录详情的同会话／跨会话／未知形态', async (t) => {
  const clock = fakeClock();
  const blocked = blockingReview();
  const env = harness({ records: true, clock, config: { fallback: 'ask' }, review: blocked.review });
  t.after(async () => {
    await env.runtime.stop();
    env.cleanup();
  });
  const service = makeService({ core: { state: 'accepting', runtime: env.runtime }, config: env.config });
  // 不能命中 H1—H3 硬拒绝（例如带 -Recurse 的删除动词会在 screened 阶段被规则直接拒绝，不开卡）。
  const command = 'node tools/build.mjs --minify';
  const outcomePromise = env.request('s1', 'c-1', { command });
  await waitFor(() => service.pendingState('s1').entries.length === 1, '审查中卡片出现');

  // 审查中：卡片可读、全文可取、侧栏标记可作答。
  const card = pendingStateResultSchema.parse(service.pendingState('s1')).entries[0];
  assert.equal(card.state, 'reviewing');
  assert.equal(card.answerable, true);
  const full = pendingCommandResultSchema.parse(service.pendingCommand('s1', card.approvalId));
  assert.equal(full.status, 'ok');
  assert.equal(full.command, command, '返回完整动作文本而不是预览');
  assert.match(full.commandDigest, /^sha256:[0-9a-f]+:\d+$/u);
  assert.equal(full.commandBytes, Buffer.byteLength(command, 'utf8'));
  const sideBar = pendingSessionsResultSchema.parse(service.pendingSessions(['s1']));
  assert.equal(sideBar.status, 'ok');
  assert.equal(sideBar.entries[0].actionable, true);

  // 跨会话与未知审批：不以预览或空串冒充全文，也不能借全文探测别的会话是否存在该审批。
  for (const [sid, aid] of [['other', card.approvalId], ['s1', 'no-such-approval']]) {
    const miss = pendingCommandResultSchema.parse(service.pendingCommand(sid, aid));
    assert.equal(miss.status, 'not-found', `${sid}/${aid}`);
    assert.equal(miss.command, null, `${sid}/${aid} 不带文本`);
    assert.equal(miss.commandBytes, null, `${sid}/${aid} 不带字节`);
  }
  // 会话不匹配或审批未知的应答：no-pending，不影响在途审批。
  assert.deepEqual(answerPendingResultSchema.parse(service.answerPending('other', card.approvalId, 'allowed-once')), { status: 'no-pending' });
  assert.deepEqual(answerPendingResultSchema.parse(service.answerPending('s1', 'no-such-approval', 'rejected')), { status: 'no-pending' });
  assert.equal(pendingStateResultSchema.parse(service.pendingState('s1')).entries[0].approvalId, card.approvalId, '无效应答不撤卡');

  // 模型拒绝 + fallback=ask：转人工后仍是同一审批 id，全文仍可取。
  blocked.resolve({ kind: 'model-deny', risk: 'high', rationale: '越权写入', attempts: 1 });
  await waitFor(() => service.pendingState('s1').entries[0]?.state === 'waiting-human', '转人工卡片');
  assert.equal(pendingCommandResultSchema.parse(service.pendingCommand('s1', card.approvalId)).status, 'ok');
  assert.deepEqual(answerPendingResultSchema.parse(service.answerPending('s1', card.approvalId, 'rejected')), { status: 'answered' });
  assert.equal(await outcomePromise, 'rejected');
  // 已结算：再次作答无效；全文进入 30 秒宽限期。
  assert.deepEqual(answerPendingResultSchema.parse(service.answerPending('s1', card.approvalId, 'allowed-once')), { status: 'no-pending' }, '结算后重复点击无效');
  assert.equal(pendingStateResultSchema.parse(service.pendingState('s1')).entries.length, 0, '结算后卡片撤回');
  const retained = pendingCommandResultSchema.parse(service.pendingCommand('s1', card.approvalId));
  assert.equal(retained.status, 'ok', '宽限期内仍可取全文');
  assert.equal(retained.command, command);
  clock.advance(COMMAND_GRACE_MS + 1);
  const expired = pendingCommandResultSchema.parse(service.pendingCommand('s1', card.approvalId));
  assert.deepEqual(expired, { status: 'not-found', approvalId: card.approvalId, command: null, commandDigest: null, commandBytes: null, reason: 'not-found' }, '超过宽限期按 not-found 回收全文');
  await env.runtime.idle();

  // 记录：同会话 ok；跨会话读不到别的会话的审批；未知 not-found；无效会话 failed。
  const list = traceRecordsResultSchema.parse(await service.traceRecords('s1'));
  assert.equal(list.status, 'ok');
  assert.equal(list.records.length, 1, '同一审批的 review 与 settle 合并为一行');
  assert.equal(list.records[0].approvalId, card.approvalId);
  assert.equal(list.records[0].finalOutcome, 'rejected');
  assert.equal(list.records[0].decisionSource, 'human');
  const detail = traceRecordResultSchema.parse(await service.traceRecord('s1', card.approvalId));
  assert.equal(detail.status, 'ok');
  assert.equal(detail.record.approvalId, card.approvalId);
  for (const [sid, aid] of [['other', card.approvalId], ['s1', 'no-such-approval']]) {
    assert.deepEqual(traceRecordResultSchema.parse(await service.traceRecord(sid, aid)), { status: 'not-found', record: null }, `${sid}/${aid}`);
  }
  assert.deepEqual(traceRecordsResultSchema.parse(await service.traceRecords('')), { status: 'failed', records: [], hasUnpersisted: false, reason: 'invalid-session-id' });
  assert.deepEqual(traceRecordResultSchema.parse(await service.traceRecord('s1', '')), { status: 'failed', record: null, reason: 'invalid-arguments' });
});

test('bridge → 真实运行时：记录列表按 maxRecords 取最近窗口，窗口外的详情仍经完整文件核对为 ok', async (t) => {
  const env = harness({ records: true, config: { ui: { trace: { maxRecords: 1 } } }, review: async () => MODEL_ALLOW });
  t.after(async () => {
    await env.runtime.stop();
    env.cleanup();
  });
  const service = makeService({ core: { state: 'accepting', runtime: env.runtime }, config: env.config });
  assert.equal(await env.request('s1', 'c-old'), 'allowed-once');
  await env.runtime.idle();
  const first = traceRecordsResultSchema.parse(await service.traceRecords('s1')).records[0].approvalId;
  assert.equal(await env.request('s1', 'c-new'), 'allowed-once');
  await env.runtime.idle();
  const list = traceRecordsResultSchema.parse(await service.traceRecords('s1'));
  assert.equal(list.status, 'ok');
  assert.equal(list.records.length, 1, '窗口只保留最近 1 条');
  assert.notEqual(list.records[0].approvalId, first, '窗口内是最新的一条');
  assert.equal((traceRecordResultSchema.parse(await service.traceRecord('s1', list.records[0].approvalId))).status, 'ok');
  // 窗口外的那条：列表不显示不等于不存在，详情经完整文件核对仍为 ok。
  assert.equal((traceRecordResultSchema.parse(await service.traceRecord('s1', first))).status, 'ok', '窗口外的详情经完整文件核对仍为 ok');
});

test('运行时已停止：6 个端点仍返回结构化结果而不是异常，卡片与全文已回收', async (t) => {
  const env = harness({ records: true, review: async () => MODEL_ALLOW });
  const service = makeService({ core: { state: 'accepting', runtime: env.runtime }, config: env.config });
  assert.equal(await env.request('s1', 'c-1'), 'allowed-once');
  await env.runtime.idle();
  const approvalId = (await service.traceRecords('s1')).records[0].approvalId;
  await env.runtime.stop();
  t.after(() => env.cleanup());
  const cleared = pendingStateResultSchema.parse(service.pendingState('s1'));
  assert.equal(cleared.status, 'ok');
  assert.deepEqual(cleared.entries, [], '停止撤回全部登记');
  assert.ok(Number.isSafeInteger(cleared.revision), '修订号仍为非负整数');
  assert.equal(pendingCommandResultSchema.parse(service.pendingCommand('s1', approvalId)).status, 'not-found', '停止时宽限期全文一并释放');
  assert.deepEqual(answerPendingResultSchema.parse(service.answerPending('s1', approvalId, 'rejected')), { status: 'no-pending' });
  const sidebar = pendingSessionsResultSchema.parse(service.pendingSessions(['s1']));
  assert.equal(sidebar.status, 'ok');
  assert.equal(sidebar.entries[0].actionable, false);
  assert.equal((traceRecordsResultSchema.parse(await service.traceRecords('s1'))).records.length, 1, '停止后记录仍可读');
  assert.equal((traceRecordResultSchema.parse(await service.traceRecord('s1', approvalId))).status, 'ok');
});

test('跳过路径：预设不在名单时不接管、不调模型，审计按会话与原因聚合为一行；auditEverySkip 时逐条', async (t) => {
  const aggregated = harness({
    presets: new Map([['s1', 'auto-approve']]),
    config: { trigger: { presets: ['workspace-write'] } },
    review: mustNotReview,
  });
  t.after(() => aggregated.cleanup());
  for (let index = 0; index < 3; index += 1) assert.equal(await aggregated.request('s1', `c-skip-${index}`), 'passthrough', '原样交宿主');
  await aggregated.runtime.stop();
  const skips = aggregated.auditLines.filter((line) => /action=skip/u.test(line));
  assert.equal(skips.length, 1, '同一会话同一原因聚合为一行');
  assert.match(skips[0], /sid=s1/u);
  assert.match(skips[0], /skipped x3: preset-not-listed:auto-approve/u);

  const every = harness({
    presets: new Map([['s1', 'auto-approve']]),
    config: { trigger: { presets: ['workspace-write'], auditEverySkip: true } },
    review: mustNotReview,
  });
  t.after(() => every.cleanup());
  for (let index = 0; index < 3; index += 1) assert.equal(await every.request('s1', `c-every-${index}`), 'passthrough');
  await every.runtime.stop();
  const lines = every.auditLines.filter((line) => /action=skip/u.test(line));
  assert.equal(lines.length, 3, 'auditEverySkip 逐条记录');
  for (const line of lines) {
    assert.match(line, /preset-not-listed:auto-approve/u);
    assert.doesNotMatch(line, /skipped x/u, '逐条模式不聚合');
  }
});

test('跳过路径：预设不可判定时 trigger.unknown 两态——默认 skip 不接管并写审计，review 继续审查', async (t) => {
  const skip = harness({ presets: new Map(), config: {}, review: mustNotReview });
  t.after(() => skip.cleanup());
  assert.equal(await skip.request('s1', 'c-unknown'), 'passthrough');
  await skip.runtime.stop();
  assert.ok(skip.auditLines.some((line) => /action=skip/u.test(line) && /preset-unknown/u.test(line)), '默认 skip 留下 preset-unknown 审计');

  const reviewCalls = [];
  const review = harness({
    records: true,
    presets: new Map(),
    config: { trigger: { unknown: 'review' } },
    review: async (binding, ctx) => { reviewCalls.push(binding); ctx.onStage('reviewing'); return MODEL_ALLOW; },
  });
  t.after(async () => {
    await review.runtime.stop();
    review.cleanup();
  });
  assert.equal(await review.request('s1', 'c-unknown-review'), 'allowed-once', 'trigger.unknown=review 时预设未知也接管');
  assert.equal(reviewCalls.length, 1);
  await review.runtime.idle();
  const listed = await review.runtime.traceRecords('s1');
  assert.equal(listed.records[0].finalOutcome, 'allowed-once');
});

test('跳过路径：trigger.subagents=skip 时子代理审批原样交宿主并写 subagents-skip 审计；默认 review 时按根预设接管', async (t) => {
  const headers = new Map([['sub', { parentSession: 's0', delegationDepth: 1 }]]);
  const skipped = harness({
    headers,
    sessions: ['sub'],
    presets: new Map([['sub', 'auto-approve']]),
    config: { trigger: { subagents: 'skip' } },
    review: mustNotReview,
  });
  t.after(() => skipped.cleanup());
  assert.equal(await skipped.request('sub', 'c-sub'), 'passthrough');
  await skipped.runtime.stop();
  assert.ok(skipped.auditLines.some((line) => /action=skip/u.test(line) && /subagents-skip/u.test(line)));

  const covered = harness({
    headers,
    sessions: ['s0', 'sub'],
    presets: new Map([['s0', 'auto-approve'], ['sub', 'auto-approve']]),
    review: async (binding, ctx) => { ctx.onStage('reviewing'); return MODEL_ALLOW; },
  });
  t.after(async () => {
    await covered.runtime.stop();
    covered.cleanup();
  });
  const outcome = await covered.request('sub', 'c-sub-covered');
  assert.notEqual(outcome, 'passthrough', '默认 trigger.subagents=review 时根预设命中名单则接管');
  await covered.runtime.idle();
});

test('getState.active 与跳过判定同一口径：预设不在名单、mode=off、预设不可判定按 trigger.unknown 折算', async () => {
  const presets = new Map([['s1', 'auto-approve']]);
  const permissionPresets = {
    current: (s) => presets.get(s?.id),
    defaultPreset: 'auto-approve',
    presets: {},
    names: ['auto-approve', 'workspace-write'],
  };
  const ctx = makeCtx({ sessions: { get: (id) => ({ id }), list: () => [{ id: 's1' }] }, permissionPresets });
  const stateOf = async (overrides) => getStateResultSchema.parse(await makeService({ core: { state: 'accepting', runtime: null }, ctx, config: configGate(overrides) }).getState('s1'));

  const matched = await stateOf({ trigger: { presets: ['auto-approve'] } });
  assert.equal(matched.found, true);
  assert.equal(matched.preset, 'auto-approve');
  assert.equal(matched.active, true);

  const mismatched = await stateOf({ trigger: { presets: ['workspace-write'] } });
  assert.equal(mismatched.preset, 'auto-approve', '预设名照常上报');
  assert.equal(mismatched.active, false, '不在名单：不接管，客户端不显示插件控件');

  const off = await stateOf({ mode: 'off' });
  assert.equal(off.preset, 'auto-approve', 'mode=off 短路时预设仍上报');
  assert.equal(off.active, false);

  presets.delete('s1');
  const unknownSkip = await stateOf({ trigger: { unknown: 'skip' } });
  assert.equal(unknownSkip.preset, 'auto-approve', '服务读不到时回退 defaultPreset');
  assert.equal(unknownSkip.active, true, 'defaultPreset 在名单内');
  const unknownReview = await stateOf({ trigger: { presets: [], unknown: 'review' } });
  assert.equal(unknownReview.active, false, 'defaultPreset 可读时按名单判定，不按 unknown 折算');
});

test('ISS-636 getState.active 不越过迁移待接受：blockedBy 明示原因，客户端不声称已接管', async () => {
  const presets = new Map([['s1', 'auto-approve']]);
  const ctx = makeCtx({ sessions: { get: (id) => ({ id }), list: () => [{ id: 's1' }] }, permissionPresets: { current: (s) => presets.get(s?.id), defaultPreset: 'auto-approve', presets: {}, names: ['auto-approve'] } });
  const pending = await makeService({ core: { state: 'accepting', runtime: null, migration: { pending: true } }, ctx, config: configGate({ trigger: { presets: ['auto-approve'] } }) }).getState('s1');
  assert.equal(pending.blockedBy, 'migration-pending');
  assert.equal(pending.active, false, '迁移待接受时 gate 原样交宿主，不显示为已接管');
  const ready = await makeService({ core: { state: 'accepting', runtime: null, migration: { pending: false } }, ctx, config: configGate({ trigger: { presets: ['auto-approve'] } }) }).getState('s1');
  assert.equal(ready.blockedBy, null);
  assert.equal(ready.active, true);
  // 生效配置整体无效（config-blocked）：同样不得声称已接管，blockedBy 给客户端说明原因。
  for (const takeover of ['blocked']) {
    const cfg = normalizeConfig(Config({ trigger: { presets: ['auto-approve'] } }));
    const config = { read: () => ({ ok: true, cfg: { ...cfg, configHealth: { takeover } } }) };
    const state = await makeService({ core: { state: 'accepting', runtime: null, migration: { pending: false } }, ctx, config }).getState('s1');
    assert.equal(state.blockedBy, `config-${takeover}`, `${takeover} 的原因为 config-${takeover}`);
    assert.equal(state.active, false, `${takeover} 时 gate 不接管`);
  }
  // 已退役的 rule-only 状态不再被接受：不在 blockedBy 闭集内，客户端按未知值处理也不自称已接管。
  const ruleOnlyCfg = normalizeConfig(Config({ trigger: { presets: ['auto-approve'] } }));
  const ruleOnly = await makeService({ core: { state: 'accepting', runtime: null, migration: { pending: false } }, ctx, config: { read: () => ({ ok: true, cfg: { ...ruleOnlyCfg, configHealth: { takeover: 'rule-only' } } }) } }).getState('s1');
  assert.equal(ruleOnly.blockedBy, null, 'rule-only 不再是受支持的原因');
  assert.equal(ruleOnly.active, true, '只有 active 与会话条件决定是否显示为已接管');
});

test('gate 跳过时 next() 收到原请求且不注入任何插件决定', async (t) => {
  const env = harness({ presets: new Map([['s1', 'auto-approve']]), config: { trigger: { presets: [] } }, review: mustNotReview });
  t.after(async () => {
    await env.runtime.stop();
    env.cleanup();
  });
  const req = escalationReq(session('s1'), 'c-next', 'pwsh');
  let received;
  const sentinel = Symbol('host-decision');
  const result = await env.runtime.onApprovalRequest(req, async (nextReq) => { received = nextReq; return sentinel; });
  assert.equal(result, sentinel, '宿主应答者的返回值原样透传');
  assert.equal(received, undefined, 'next 不带参数：调用方沿用原请求');
  assert.equal(env.sent.length, 0, '不接管不发送通知');
  assert.equal(env.runtime.stats().human.opened, 0, '不接管不打开卡片');
});

// ── ISS-624：getState 与审批同源解析（含工具能力表回退） ─────────────────────────────

/**
 * ISS-624 用的 llm 替身：目录里 A（规则目标）与 B（全局）都可解析；工具能力另由能力表表达。
 * @returns {object} llm 替身。
 */
function routeLlm() {
  return {
    listProviders: () => [{ id: 'zai' }],
    resolveModelInfo: async (provider, model) => ({
      provider,
      id: model,
      context: { contextWindow: 100000 },
      defaultMaxTokens: 2048,
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
    }),
  };
}

/** 父模型为 zai/parent、带可替换 `model/selection` 事件的会话替身。 */
function routeSession(parentModel) {
  const events = [{ type: 'model/selection', data: { provider: 'zai', model: parentModel } }];
  return { id: 's1', header: { id: 's1' }, snapshotEvents: () => events, switchParent: (model) => { events.push({ type: 'model/selection', data: { provider: 'zai', model } }); } };
}

/**
 * 建立带工具能力表的 bridge 服务（ISS-624 装配形状：审批与状态共用同一能力表）。
 * @param {object} options - 选项。
 * @param {object} options.toolSupport - 工具能力表。
 * @param {object} options.session - 会话替身。
 * @param {object} [options.sessionStore] - 会话级选择载体。
 * @param {object} [options.reviewer] - `reviewer` 分节覆盖。
 * @returns {object} 服务。
 */
function routeService({ toolSupport, session, sessionStore, reviewer = {} }) {
  const ctx = { sessions: { get: () => session, list: () => [session] }, reflect: { provide() {} }, get: () => undefined, llm: routeLlm() };
  const cfg = normalizeConfig(Config({ reviewer: { model: 'zai/glm-5.3', ...reviewer } }));
  return new ApproveForMeService(ctx, { core: { state: 'accepting' }, config: { read: () => ({ ok: true, cfg }) }, sessionStore, toolSupport });
}

const RULE_A = { match: { provider: 'zai', model: 'parent' }, target: { provider: 'zai', model: 'rule-a' }, effort: '' };

test('ISS-624 ①：规则目标目录可解析但审批因不支持调查工具回退到全局——getState 显示全局 B 并以 rule 条目说明回退原因', async () => {
  const toolSupport = createToolSupportTable();
  toolSupport.set('zai', 'rule-a', 'unsupported');
  const service = routeService({ toolSupport, session: routeSession('parent'), reviewer: { parentModelRules: [RULE_A] } });
  const state = getStateResultSchema.parse(await service.getState('s1'));
  assert.equal(state.effective, 'zai/glm-5.3', '实际接收方是回退后的全局 B，不是目录可解析的 A');
  assert.equal(state.layer, 'global');
  assert.equal(state.sessionModel, null, '会话没有自己的选择');
  const ruleIssue = state.modelIssues.find((issue) => issue.scope === 'rule');
  assert.ok(ruleIssue !== undefined, '映射回退有 rule 条目');
  assert.equal(ruleIssue.configured, 'zai/rule-a', '条目给出回退前目标');
  assert.equal(ruleIssue.ruleProvider, 'zai');
  assert.equal(ruleIssue.ruleModel, 'parent');
  assert.equal(ruleIssue.reason, '所选模型不支持本次审查需要的调查工具。', '原因是审批实际回退的原因');
  assert.equal(ruleIssue.effectiveLayer, 'global', '实际生效层与 state.layer 一致');
  assert.equal(ruleIssue.effectiveModel, 'zai/glm-5.3', '实际接收方与 state.effective 一致');
  // 同源：审批路由的同一函数、同一能力表给出同一接收方。
  const approval = await resolveReviewerRoute({ llm: routeLlm(), reviewer: { model: 'zai/glm-5.3', parentModelRules: [RULE_A] }, parent: { provider: 'zai', model: 'parent' }, toolSupport });
  assert.equal(approval.ok, true);
  assert.equal(`${approval.route.provider}/${approval.route.model}`, state.effective, '状态与审批解析同源');
  assert.equal(approval.route.fallbackReason, 'parent-map:tools-unsupported');
});

test('ISS-624 ②：规则目标正常可用——显示 A、无回退条目', async () => {
  const toolSupport = createToolSupportTable();
  toolSupport.set('zai', 'rule-a', 'supported');
  const service = routeService({ toolSupport, session: routeSession('parent'), reviewer: { parentModelRules: [RULE_A] } });
  const state = getStateResultSchema.parse(await service.getState('s1'));
  assert.equal(state.effective, 'zai/rule-a');
  assert.equal(state.layer, 'parent-map');
  assert.equal(state.modelIssues.some((issue) => issue.scope === 'rule' || issue.scope === 'session'), false, '没有回退条目');
  // 没有记录能力（unknown）时也照常使用 A。
  const unknown = getStateResultSchema.parse(await routeService({ toolSupport: createToolSupportTable(), session: routeSession('parent'), reviewer: { parentModelRules: [RULE_A] } }).getState('s1'));
  assert.equal(unknown.effective, 'zai/rule-a');
  assert.equal(unknown.modelIssues.some((issue) => issue.scope === 'rule'), false);
});

test('ISS-624 ③：会话选择写入后重新解析——会话层目标被跳过时直退全局并以 session 条目说明', async () => {
  const toolSupport = createToolSupportTable();
  const store = { read: () => undefined, corrupt: () => false };
  const service = routeService({ toolSupport, session: routeSession('parent'), sessionStore: store });
  let state = getStateResultSchema.parse(await service.getState('s1'));
  assert.equal(state.effective, 'zai/glm-5.3', '未选择时走全局');
  toolSupport.set('zai', 'glm-5.3', 'unsupported');
  store.read = () => ({ model: 'zai/glm-5.3', effort: 'high' });
  state = getStateResultSchema.parse(await service.getState('s1'));
  assert.equal(state.sessionModel, 'zai/glm-5.3');
  assert.equal(state.effective, '', '会话选择与全局都是不支持调查工具的路由：没有可用接收方，不伪造');
  assert.equal(state.layer, 'unavailable');
  const sessionIssue = state.modelIssues.find((issue) => issue.scope === 'session');
  assert.ok(sessionIssue !== undefined, '会话层回退有 session 条目');
  assert.equal(sessionIssue.configured, 'zai/glm-5.3');
  assert.equal(sessionIssue.reason, '所选模型不支持本次审查需要的调查工具。');
  assert.equal(sessionIssue.effectiveLayer, 'unavailable');
  // 改选一个可用模型后重新解析为它。
  store.read = () => ({ model: 'zai/rule-a', effort: '' });
  state = getStateResultSchema.parse(await service.getState('s1'));
  assert.equal(state.effective, 'zai/rule-a');
  assert.equal(state.layer, 'session');
  assert.equal(state.modelIssues.some((issue) => issue.scope === 'session'), false);
});

test('ISS-624 ④：父模型变化后重新解析——映射命中随父模型改变，能力表回退随之变化', async () => {
  const toolSupport = createToolSupportTable();
  toolSupport.set('zai', 'rule-a', 'unsupported');
  const session = routeSession('parent');
  const rules = [RULE_A, { match: { provider: 'zai', model: 'other' }, target: { provider: 'zai', model: 'rule-b' }, effort: '' }];
  const service = routeService({ toolSupport, session, reviewer: { parentModelRules: rules } });
  let state = getStateResultSchema.parse(await service.getState('s1'));
  assert.equal(state.effective, 'zai/glm-5.3', '父模型 parent 命中规则 A（不支持）→ 回退全局');
  assert.equal(state.modelIssues.find((issue) => issue.scope === 'rule')?.configured, 'zai/rule-a');
  session.switchParent('other');
  state = getStateResultSchema.parse(await service.getState('s1'));
  assert.equal(state.effective, 'zai/rule-b', '父模型切到 other 后命中规则 B（可用）');
  assert.equal(state.layer, 'parent-map');
  assert.equal(state.modelIssues.some((issue) => issue.scope === 'rule'), false);
  // 审批同源：同一函数、同一父模型给出同一接收方。
  const approval = await resolveReviewerRoute({ llm: routeLlm(), reviewer: { model: 'zai/glm-5.3', parentModelRules: rules }, parent: { provider: 'zai', model: 'other' }, toolSupport });
  assert.equal(`${approval.route.provider}/${approval.route.model}`, state.effective);
});

test('ISS-624 目录变化后重新解析：全局目标从可解析变为目录不可解析时按 unavailable 呈现并保留目录原因', async () => {
  const toolSupport = createToolSupportTable();
  const service = routeService({ toolSupport, session: routeSession('parent') });
  let state = getStateResultSchema.parse(await service.getState('s1'));
  assert.equal(state.effective, 'zai/glm-5.3');
  service.ctx.llm.resolveModelInfo = async () => {
    throw Object.assign(new Error('model not found'), { code: 'MODEL_NOT_FOUND' });
  };
  state = getStateResultSchema.parse(await service.getState('s1'));
  assert.equal(state.layer, 'unavailable', '全局已设置但目录不可解析＝故障，不换别的模型');
  assert.equal(state.effective, '');
  assert.equal(state.modelIssues.some((issue) => issue.scope === 'global' && issue.effectiveLayer === 'unavailable' && issue.reason.includes('resolveModelInfo failed')), true, '原因来自目录诊断');
});

test('ISS-624 旧形状兼容：注入的 resolver 没有 ok 字段时按 layer 判定路由，仍对齐 strict schema', async () => {
  const injected = new ApproveForMeService(makeCtx(), {
    core: { state: 'accepting' },
    config: configGate(),
    resolver: { selectFor: async () => ({ provider: 'p', model: 'm', effort: 'low', layer: 'session' }) },
  });
  assert.equal(getStateResultSchema.parse(await injected.getState('s1')).effective, 'p/m');
});

test('ISS-624 会话 A 不支持、全局 B 可用：显示 B 并以 session 条目说明 A 被跳过的原因', async () => {
  const toolSupport = createToolSupportTable();
  toolSupport.set('zai', 'rule-a', 'unsupported');
  const service = routeService({ toolSupport, session: routeSession('parent'), sessionStore: { read: () => ({ model: 'zai/rule-a', effort: 'high' }), corrupt: () => false } });
  const state = getStateResultSchema.parse(await service.getState('s1'));
  assert.equal(state.sessionModel, 'zai/rule-a', '座位显示会话所选');
  assert.equal(state.effective, 'zai/glm-5.3', '实际接收方是全局 B');
  assert.equal(state.layer, 'global');
  const sessionIssue = state.modelIssues.find((issue) => issue.scope === 'session');
  assert.ok(sessionIssue !== undefined, '会话层回退有 session 条目');
  assert.equal(sessionIssue.configured, 'zai/rule-a');
  assert.equal(sessionIssue.reason, '所选模型不支持本次审查需要的调查工具。', '原因是 A 被跳过的原因');
  assert.equal(sessionIssue.effectiveLayer, 'global');
  assert.equal(sessionIssue.effectiveModel, 'zai/glm-5.3');
  assert.equal(state.modelIssues.some((issue) => issue.scope === 'rule'), false, '不涉及映射行');
});

test('ISS-624 会话 A 不支持且全局 B 目录不可解析：不可用；session 条目说 A 的原因，global 条目说 B 的原因', async () => {
  const toolSupport = createToolSupportTable();
  toolSupport.set('zai', 'rule-a', 'unsupported');
  const service = routeService({ toolSupport, session: routeSession('parent'), sessionStore: { read: () => ({ model: 'zai/rule-a', effort: '' }), corrupt: () => false } });
  service.ctx.llm.resolveModelInfo = async (provider, model) => {
    if (model === 'glm-5.3') throw Object.assign(new Error('model not found'), { code: 'MODEL_NOT_FOUND' });
    return { provider, id: model, context: { contextWindow: 100000 }, defaultMaxTokens: 2048, reasoning: { efforts: [{ id: 'low' }] } };
  };
  const state = getStateResultSchema.parse(await service.getState('s1'));
  assert.equal(state.layer, 'unavailable');
  assert.equal(state.effective, '');
  const sessionIssue = state.modelIssues.find((issue) => issue.scope === 'session');
  assert.equal(sessionIssue?.reason, '所选模型不支持本次审查需要的调查工具。', 'session 条目说 A 被跳过的原因，不是 B 的失败');
  assert.equal(sessionIssue?.effectiveLayer, 'unavailable');
  const globalIssue = state.modelIssues.find((issue) => issue.scope === 'global' && issue.configured === 'zai/glm-5.3');
  assert.ok(globalIssue !== undefined, 'global 条目由目录诊断给出 B 不可用');
  assert.match(globalIssue.reason, /resolveModelInfo failed/u);
});

test('ISS-624 设置页（无会话求值）：全局默认被记不支持调查工具 → 不可用，以 global 条目给出原因，不产生 rule 幽灵条目', async () => {
  const toolSupport = createToolSupportTable();
  toolSupport.set('zai', 'glm-5.3', 'unsupported');
  const service = routeService({ toolSupport, session: undefined });
  service.ctx.sessions.get = () => undefined;
  const state = getStateResultSchema.parse(await service.getState(''));
  assert.equal(state.found, false);
  assert.equal(state.layer, 'unavailable');
  const globalIssue = state.modelIssues.find((issue) => issue.scope === 'global');
  assert.ok(globalIssue !== undefined, '全局层回退以 global 条目说明');
  assert.equal(globalIssue.configured, 'zai/glm-5.3');
  assert.equal(globalIssue.reason, '所选模型不支持本次审查需要的调查工具。');
  assert.equal(globalIssue.effectiveLayer, 'unavailable');
  assert.equal(state.modelIssues.some((issue) => issue.scope === 'rule'), false, '没有映射行就不该有 rule 条目');
  assert.equal(state.modelIssues.some((issue) => issue.scope === 'global' && issue.configured === ''), false, '不伪造「全局默认未设置」');
});

test('ISS-624 多条坏规则：回退条目的 configured 与 ruleProvider 取实际命中的规则，不串到别的坏行', async () => {
  const toolSupport = createToolSupportTable();
  toolSupport.set('zai', 'rule-a', 'unsupported');
  // 规则 A：精确条件 zai/parent → zai/rule-a（不支持）；规则 C：通用条件 other → nope/x（目录不可解析）。
  const rules = [
    RULE_A,
    { match: { provider: null, model: 'other' }, target: { provider: 'nope', model: 'x' }, effort: '' },
  ];
  const service = routeService({ toolSupport, session: routeSession('parent'), reviewer: { parentModelRules: rules } });
  const state = getStateResultSchema.parse(await service.getState('s1'));
  // 回退条目：由路由补发（目录对 A 无条目），按 configured 认领。
  const ruleIssue = state.modelIssues.find((issue) => issue.scope === 'rule' && issue.configured === 'zai/rule-a');
  assert.ok(ruleIssue !== undefined, '实际回退条目在场');
  assert.equal(ruleIssue.reason, '所选模型不支持本次审查需要的调查工具。', '原因是路由实际原因');
  assert.equal(ruleIssue.effectiveLayer, 'global');
  assert.equal(ruleIssue.effectiveModel, 'zai/glm-5.3');
  assert.equal(ruleIssue.ruleProvider, 'zai', '精确规则的条件 provider');
  assert.equal(ruleIssue.ruleModel, 'parent');
  // 别的坏行（目录不可解析）条目照常保留供设置页配对，没有被回退条目顶掉。
  const otherRow = state.modelIssues.find((issue) => issue.scope === 'rule' && issue.configured === 'nope/x');
  assert.ok(otherRow !== undefined, '别的坏行条目照常保留供设置页配对');
  assert.equal(otherRow.ruleModel, 'other');
  assert.notEqual(otherRow.reason, ruleIssue.reason, '各行说各自的原因');
  // 通用规则（条件 provider 为空）：ruleProvider 为 null，与设置页行条件键 [null, 'parent'] 同口径。
  const generic = routeService({ toolSupport, session: routeSession('parent'), reviewer: { parentModelRules: [{ match: { provider: null, model: 'parent' }, target: { provider: 'zai', model: 'rule-a' }, effort: '' }] } });
  const genericState = getStateResultSchema.parse(await generic.getState('s1'));
  const genericIssue = genericState.modelIssues.find((issue) => issue.scope === 'rule' && issue.configured === 'zai/rule-a');
  assert.equal(genericIssue?.ruleProvider, null, '通用规则条件 provider 为 null');
  assert.equal(genericIssue?.ruleModel, 'parent');
});

test('reconcileModelIssues 直调：没有回退前目标（规则重复等）的不可用不补条目，不伪造空默认；目录条目原样保留', () => {
  const base = [{ scope: 'global', ruleProvider: null, ruleModel: '', configured: 'zai/glm-5.3', reason: 'resolveModelInfo failed: x', effectiveLayer: 'unavailable', effectiveModel: '' }];
  const kept = reconcileModelIssues(base, { ok: false, layer: 'unavailable', reasonCode: 'duplicate-parent-rule', reason: '父模型映射规则存在重复匹配条件。' }, { effective: '', layer: 'unavailable', sessionChoice: undefined });
  assert.deepEqual(kept, base, '无回退前目标时不追加条目');
  const untouched = reconcileModelIssues(base, { ok: true, layer: 'global', provider: 'zai', model: 'glm-5.3', effort: 'low' }, { effective: 'zai/glm-5.3', layer: 'global', sessionChoice: undefined });
  assert.deepEqual(untouched, base, '无回退时目录条目原样保留');
  assert.deepEqual(reconcileModelIssues([42, null, { scope: 'rule', ruleProvider: null, ruleModel: '', configured: 'zai/x', reason: 'r', effectiveLayer: 'unavailable', effectiveModel: '' }], undefined, {}), [{ scope: 'rule', ruleProvider: null, ruleModel: '', configured: 'zai/x', reason: 'r', effectiveLayer: 'unavailable', effectiveModel: '' }], 'resolution 缺失时只过滤非对象条目');
});
