/**
 * bridge RPC 执行路径（design §10.1、§7.2、§8.2、§8.6、§2.2）。
 *
 * `test/typert-manifest.test.mjs` 核对注册与清单，`test/runtime-rpc.test.mjs` 用桩运行时核对委托形状；
 * 本文件补两件事：
 * 1. 15 个 RPC 在运行时**未注入**（`undefined`）、**未就绪**（`null`——装配早期 `core.runtime` 的初值；
 *    缺方法的空对象）与**已停止**时的真实失败形态：依赖运行时的 6 个端点返回 `runtime-unavailable` 而不是
 *    抛未捕获异常，其余 5 个不依赖运行时；每个返回值都能被 Typert strict schema 接受（网关不会在
 *    序列化时二次报错）。迁移 RPC 已退役（design §12.2），不在清单内。
 * 2. bridge → 真实 `createRuntime` 的端到端：`pendingCommand` 的同会话全文／跨会话与未知 `not-found`／
 *    结算后 30 秒宽限期；`answerPending` 的 answered／已结算 no-pending／会话不匹配；`traceRecord(s)` 的
 *    同会话 ok、跨会话 not-found、窗口；以及跳过路径（预设不在名单、`trigger.unknown` 两态、
 *    `trigger.subagents=skip`）的 `next()`、审计聚合与逐条、`getState.active` 的一致性。
 * 3. `getState` 与审批同源解析（ISS-624）：实际接收方取审批路由的同一函数（五种来源，含工具能力表回退），
 *    回退原因以 `modelIssues` 条目交给客户端；目录／执行模型／选择更新后重新解析。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';

import { ApproveForMeService, ReadOnlyApproveForMeService, RPC_METHODS, concurrencySnapshotOf, deliverySnapshotOf, installStatusOf, pendingReviewsSnapshotOf, reconcileModelIssues } from '../lib/bridge.js';
import { runWithFileWriteQueue } from '../lib/runtime/trace-store.js';
import { createToolSupportTable, resolveReviewerRoute } from '../lib/core/review-model.js';
import { COMMAND_GRACE_MS } from '../lib/runtime/human-channel.js';
import { Config, normalizeConfig } from '../lib/config.js';
import {
  answerPendingResultSchema,
  getStateResultSchema,
  modelCatalogResultSchema,
  modelEffortsResultSchema,
  pendingCommandResultSchema,
  pendingSessionsResultSchema,
  pendingStateResultSchema,
  presetCatalogResultSchema,
  presetRepairResultSchema,
  setSessionModelResultSchema,
  setUiLanguageResultSchema,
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
  setUiLanguage: ['zh'],
  modelEfforts: ['p', 'm'],
  modelCatalog: [],
  pendingState: ['s1'],
  pendingCommand: ['s1', 'a1'],
  answerPending: ['s1', 'a1', 'rejected'],
  pendingSessions: [['s1']],
  presetCatalog: [],
  presetRepairState: [],
  presetRepairPreview: ['page-0000000000'],
  presetRepairConfirm: ['page-0000000000', 'op-0000000000'],
  presetRepairCancel: ['page-0000000000', 'op-0000000000'],
  traceRecords: ['s1'],
  traceRecord: ['s1', 'a1'],
});

/** 每个 RPC 结果的 strict schema（网关按它序列化）。 */
const SCHEMA = Object.freeze({
  getState: getStateResultSchema,
  setSessionModel: setSessionModelResultSchema,
  setUiLanguage: setUiLanguageResultSchema,
  modelEfforts: modelEffortsResultSchema,
  modelCatalog: modelCatalogResultSchema,
  pendingState: pendingStateResultSchema,
  pendingCommand: pendingCommandResultSchema,
  answerPending: answerPendingResultSchema,
  pendingSessions: pendingSessionsResultSchema,
  presetCatalog: presetCatalogResultSchema,
  presetRepairState: presetRepairResultSchema,
  presetRepairPreview: presetRepairResultSchema,
  presetRepairConfirm: presetRepairResultSchema,
  presetRepairCancel: presetRepairResultSchema,
  traceRecords: traceRecordsResultSchema,
  traceRecord: traceRecordResultSchema,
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

test('运行时未注入／未就绪：15 个 RPC 都不抛异常，依赖运行时的 6 个返回 runtime-unavailable 且结果过 strict schema', async () => {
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

test('运行时部分就绪：只有提供的端口可用，其余端点各自按 runtime-unavailable 返回', () => {
  const service = makeService({ core: { state: 'constructing', runtime: { pendingState: () => ({ entries: [], revision: 7 }) } } });
  assert.deepEqual(pendingStateResultSchema.parse(service.pendingState('s1')), { status: 'ok', entries: [], revision: 7 });
  for (const method of RUNTIME_RPC.filter((name) => name !== 'pendingState')) {
    const value = service[method](...ARGS[method]);
    assert.equal(value.status, 'failed', method);
    assert.equal(value.reason, 'runtime-unavailable', method);
  }
});

test('不依赖运行时的 5 个端点在运行时缺席时返回各自的真实结果；迁移 RPC 不在原型上', async () => {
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
  // 迁移 RPC 已退役（design §12.2）：原型上没有这两个方法。
  assert.equal(typeof service.migrationState, 'undefined');
  assert.equal(typeof service.acceptDataSending, 'undefined');
});

test('ISS-702 启用路径：宿主启动时已装配为 complete；运行中才启用如实报 restart-required，不把启用写成服务已恢复', () => {
  assert.deepEqual(installStatusOf({ state: 'accepting', startedAtBoot: true }), { status: 'complete' },
    '启动时已在 startedBundles 中的插件可按完整安装呈现');
  assert.deepEqual(installStatusOf({ state: 'accepting', startedAtBoot: false }), {
    status: 'restart-required', reason: 'enabled-after-host-start',
  }, '宿主启动后才启用时带出重启要求，不报 complete');
  assert.deepEqual(installStatusOf({ state: 'disabled' }), { status: 'incomplete', reason: 'plugin-disabled' },
    '停用状态不写成安装完成');
  // 未提供 startedBundles（旧装配/替身）时不额外加重启要求，保持原状态。
  assert.deepEqual(installStatusOf({ state: 'accepting' }), { status: 'complete' });
});

test('presetCatalog：官方 auto 存活时名称/说明与 resolve 的实时声明同源，不退回匿名 id', () => {
  const liveAuto = { sandbox: 'danger-full-access', approval: 'never', name: '自动审查', description: '官方自动审查' };
  const permissionPresets = {
    presets: { 'auto-approve': { sandbox: 'workspace-write', approval: 'ask' }, 'workspace-write': { sandbox: 'workspace-write', approval: 'ask' } },
    names: ['auto-approve', 'workspace-write', 'auto'],
    defaultPreset: 'auto-approve',
    resolve: (name) => (name === 'auto' ? liveAuto : permissionPresets.presets[name]),
  };
  const service = makeService({ core: { state: 'accepting', runtime: null }, ctx: makeCtx({ permissionPresets }), config: configGate({ trigger: { presets: ['auto-approve'] } }) });
  const catalog = presetCatalogResultSchema.parse(service.presetCatalog());
  const auto = catalog.presets.find((row) => row.id === 'auto');
  assert.equal(auto?.label, '自动审查', '官方 auto 的名称取实时声明');
  assert.equal(auto?.description, '官方自动审查', '说明同样取实时声明');
  assert.equal(auto?.sandbox, 'danger-full-access');
  assert.equal(auto?.approval, 'never');
  assert.equal(catalog.presets.find((row) => row.id === 'auto-approve')?.label, 'auto-approve', '配置项仍按原名称呈现');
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

test('bridge → 真实运行时：旧 maxRecords=1 配置下记录列表仍返回全部条目，详情经完整文件核对为 ok', async (t) => {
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
  assert.equal(list.records.length, 2, '旧 maxRecords 不再裁剪列表条目');
  assert.ok(list.records.some((row) => row.approvalId === first), '较早的一条仍在列表');
  const latest = list.records.at(-1);
  assert.notEqual(latest.approvalId, first, '列表仍包含最新的一条');
  assert.equal((traceRecordResultSchema.parse(await service.traceRecord('s1', latest.approvalId))).status, 'ok');
  assert.equal((traceRecordResultSchema.parse(await service.traceRecord('s1', first))).status, 'ok', '较早的详情同样经文件核对为 ok');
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

test('跳过路径：预设不在名单时不接管、不调模型，审计按会话与原因聚合为一行；退役的 auditEverySkip 不再逐条', async (t) => {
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

  // 退役的 auditEverySkip 不再生效：旧配置保留时仍按会话与原因聚合。
  const every = harness({
    presets: new Map([['s1', 'auto-approve']]),
    config: { trigger: { presets: ['workspace-write'], auditEverySkip: true } },
    review: mustNotReview,
  });
  t.after(() => every.cleanup());
  for (let index = 0; index < 3; index += 1) assert.equal(await every.request('s1', `c-every-${index}`), 'passthrough');
  await every.runtime.stop();
  const lines = every.auditLines.filter((line) => /action=skip/u.test(line));
  assert.equal(lines.length, 1, '退役开关不再逐条记录');
  assert.match(lines[0], /skipped x3: preset-not-listed:auto-approve/u);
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

test('ISS-636 getState.active 不越过全局阻断：blockedBy 明示原因，客户端不声称已接管；0.3.0 线没有 migration-pending', async () => {
  const presets = new Map([['s1', 'auto-approve']]);
  const ctx = makeCtx({ sessions: { get: (id) => ({ id }), list: () => [{ id: 's1' }] }, permissionPresets: { current: (s) => presets.get(s?.id), defaultPreset: 'auto-approve', presets: {}, names: ['auto-approve'] } });
  // 旧线的 core.migration 字段即使残留也无效：没有待确认门，控件按会话资格正常显示。
  const legacy = await makeService({ core: { state: 'accepting', runtime: null, migration: { pending: true } }, ctx, config: configGate({ trigger: { presets: ['auto-approve'] } }) }).getState('s1');
  assert.equal(legacy.blockedBy, null, '残留的 migration.pending 不再阻断');
  assert.equal(legacy.active, true);
  const ready = await makeService({ core: { state: 'accepting', runtime: null }, ctx, config: configGate({ trigger: { presets: ['auto-approve'] } }) }).getState('s1');
  assert.equal(ready.blockedBy, null);
  assert.equal(ready.active, true);
  assert.deepEqual(ready.takeover, { active: true, blocked: false, reason: null }, '全局接管状态只看配置健康');
  assert.equal(ready.platform, process.platform, '下发改写平台信息供设置页决定是否显示平台限制');
  // 空会话按默认预设判定为 preset-not-listed 时，全局 takeover 仍是已启用：设置页摘要不因此显示未知。
  {
    const emptyCtx = makeCtx({ sessions: { get: () => undefined, list: () => [] }, permissionPresets: { current: () => 'workspace-write', defaultPreset: 'workspace-write', presets: {}, names: ['auto-approve', 'workspace-write'] } });
    const empty = getStateResultSchema.parse(await makeService({ core: { state: 'accepting', runtime: null }, ctx: emptyCtx, config: configGate({ trigger: { presets: ['auto-approve'] } }) }).getState(''));
    assert.equal(empty.active, false);
    assert.equal(empty.blockedBy, 'preset-not-listed');
    assert.deepEqual(empty.takeover, { active: true, blocked: false, reason: null });
  }
  // 生效配置整体无效（config-blocked）：同样不得声称已接管，blockedBy 给客户端说明原因。
  for (const takeover of ['blocked']) {
    const cfg = normalizeConfig(Config({ trigger: { presets: ['auto-approve'] } }));
    const config = { read: () => ({ ok: true, cfg: { ...cfg, configHealth: { takeover } } }) };
    const state = await makeService({ core: { state: 'accepting', runtime: null }, ctx, config }).getState('s1');
    assert.equal(state.blockedBy, `config-${takeover}`, `${takeover} 的原因为 config-${takeover}`);
    assert.equal(state.active, false, `${takeover} 时 gate 不接管`);
    assert.deepEqual(state.takeover, { active: false, blocked: true, reason: 'config-blocked' }, '全局状态显示配置受阻');
  }
  // 已退役的 rule-only 状态不再被接受：不在 blockedBy 闭集内，客户端按未知值处理也不自称已接管。
  const ruleOnlyCfg = normalizeConfig(Config({ trigger: { presets: ['auto-approve'] } }));
  const ruleOnly = await makeService({ core: { state: 'accepting', runtime: null }, ctx, config: { read: () => ({ ok: true, cfg: { ...ruleOnlyCfg, configHealth: { takeover: 'rule-only' } } }) } }).getState('s1');
  assert.equal(ruleOnly.blockedBy, null, 'rule-only 不再是受支持的原因');
  assert.equal(ruleOnly.active, true, '只有 active 与会话条件决定是否显示为已接管');
});

test('官方 auto 排除：会话当前预设为 auto 时 blockedBy=official-auto，即使名单含 auto、defaultPreset 在名单内', async () => {
  // 官方 auto 不在 trigger.presets 名单也照样排除；名单里写了 auto 也不接管（design §2.2、§10.3）。
  const presets = new Map([['s1', 'auto']]);
  const ctx = makeCtx({ sessions: { get: (id) => ({ id }), list: () => [{ id: 's1' }] }, permissionPresets: { current: (s) => presets.get(s?.id), defaultPreset: 'auto-approve', presets: {}, names: ['auto-approve', 'auto'] } });
  const state = await makeService({ core: { state: 'accepting', runtime: null }, ctx, config: configGate({ trigger: { presets: ['auto-approve', 'auto'] } }) }).getState('s1');
  assert.equal(state.blockedBy, 'official-auto');
  assert.equal(state.active, false);
  // 预设服务读取抛错按不是官方 auto，不改变其他判定。
  const throwing = makeCtx({ sessions: { get: (id) => ({ id }), list: () => [{ id: 's1' }] }, permissionPresets: { current() { throw new Error('boom'); }, defaultPreset: 'auto-approve', presets: {}, names: ['auto-approve'] } });
  const fallback = await makeService({ core: { state: 'accepting', runtime: null }, ctx: throwing, config: configGate({ trigger: { presets: ['auto-approve'] } }) }).getState('s1');
  assert.equal(fallback.blockedBy, null);
});

test('官方 auto 先于预设名单与子代理覆盖判定（design §10.3 顺序）：委派根为 auto 时子代理自身预设不在名单也报 official-auto；链不可读时仍只按本会话原因折算', async () => {
  // 主会话 root 与委派子代理 sub（parentSession=root、delegationDepth=1）；会话对象自带 header。
  const rootHeader = { id: 'root' };
  const subHeader = { id: 'sub', parentSession: 'root', delegationDepth: 1 };
  const current = { root: 'auto', sub: 'workspace-write' };
  const ctxOf = (headers) => makeCtx({
    sessions: {
      get: (id) => (headers[id] === undefined ? undefined : { id: headers[id].id, header: headers[id] }),
      list: () => Object.values(headers).map((header) => ({ id: header.id, header })),
    },
    permissionPresets: { current: (s) => current[s?.id], defaultPreset: 'auto-approve', presets: {}, names: ['auto-approve', 'workspace-write', 'auto'] },
  });
  const stateOf = async (headers, overrides) =>
    getStateResultSchema.parse(await makeService({ core: { state: 'accepting', runtime: null }, ctx: ctxOf(headers), config: configGate(overrides) }).getState('sub'));
  const withAuto = { trigger: { presets: ['auto-approve', 'auto'] } };
  // 差异场景：子代理自身预设 workspace-write 不在名单、委派根正在用官方 auto。按 design §10.3，official-auto
  // 先于 preset-not-listed，客户端据此显示“本插件不生效”提醒，而不是只隐藏控件。
  const state = await stateOf({ root: rootHeader, sub: subHeader }, withAuto);
  assert.equal(state.preset, 'workspace-write', '预设照常上报子代理自身的预设');
  assert.equal(state.blockedBy, 'official-auto', '委派根为官方 auto 时先于 preset-not-listed 命中');
  assert.equal(state.active, false);
  // 对照：根切出官方 auto 后才轮到本会话的预设名单判定。
  current.root = 'auto-approve';
  assert.equal((await stateOf({ root: rootHeader, sub: subHeader }, withAuto)).blockedBy, 'preset-not-listed');
  // official-auto 同样先于 subagents-skip：子代理覆盖关闭时，根为官方 auto 仍报 official-auto。
  current.root = 'auto';
  assert.equal((await stateOf({ root: rootHeader, sub: subHeader }, { trigger: { presets: ['auto-approve', 'auto'], subagents: 'skip' } })).blockedBy, 'official-auto');
  // 委派链不可读（父会话头取不到）：不据根下结论——本会话自身的原因照常返回，不冒充 official-auto；
  // 自身预设在名单内、走到需要根的判定时才返回 null。
  assert.equal((await stateOf({ sub: subHeader }, withAuto)).blockedBy, 'preset-not-listed', '链不可读时仍按本会话预设折算');
  current.sub = 'auto-approve';
  assert.equal((await stateOf({ sub: subHeader }, withAuto)).blockedBy, null, '链不可读且需要根才能判定时不下结论');
});

test('委派深链一致：bridge 会话控件与根模型继承在 15—18 层都走到根，环与缺父不冒充根', async () => {
  for (const depth of [15, 16, 17, 18]) {
    const headers = new Map([['root', { id: 'root' }]]);
    for (let index = 1; index <= depth; index += 1) {
      headers.set(`n${index}`, { id: `n${index}`, parentSession: index === 1 ? 'root' : `n${index - 1}`, origin: 'subagent', delegationDepth: index });
    }
    const current = new Map([['root', 'auto']]);
    for (let index = 1; index <= depth; index += 1) current.set(`n${index}`, 'workspace-write');
    const ctx = makeCtx({
      sessions: {
        get: (id) => (headers.has(id) ? { id, header: headers.get(id) } : undefined),
        list: () => [...headers.values()].map((header) => ({ id: header.id, header })),
      },
      permissionPresets: { current: (session) => current.get(session?.id), defaultPreset: 'auto-approve', presets: {}, names: ['auto', 'auto-approve', 'workspace-write'] },
    });
    const sessionStore = {
      read: (id) => (id === 'root' ? { model: 'zai/glm-5.3', effort: 'high' } : undefined),
      corrupt: () => false,
    };
    const cfg = normalizeConfig(Config({ reviewer: { model: 'zai/glm-5.3' }, trigger: { presets: ['auto', 'auto-approve', 'workspace-write'], subagents: 'review' } }));
    const service = new ApproveForMeService(ctx, { core: { state: 'accepting', runtime: null }, config: { read: () => ({ ok: true, cfg }) }, sessionStore });
    const state = getStateResultSchema.parse(await service.getState(`n${depth}`));
    assert.equal(state.blockedBy, 'official-auto', `深度 ${depth} 根预设官方 auto 被读到`);
    assert.equal(state.active, false);
    assert.equal(state.sessionModel, null);
    assert.equal(state.rootChoiceModel, 'zai/glm-5.3', `深度 ${depth} 继承根的显式模型选择`);
    assert.equal(state.rootChoiceEffort, 'high');
  }
  const cyclicHeaders = new Map([
    ['a', { id: 'a', parentSession: 'b', origin: 'subagent' }],
    ['b', { id: 'b', parentSession: 'a', origin: 'subagent' }],
  ]);
  const cyclicCtx = makeCtx({
    sessions: { get: (id) => (cyclicHeaders.has(id) ? { id, header: cyclicHeaders.get(id) } : undefined), list: () => [...cyclicHeaders.values()].map((header) => ({ id: header.id, header })) },
    permissionPresets: { current: (session) => (session?.id === 'a' ? 'workspace-write' : 'auto'), defaultPreset: 'auto-approve', presets: {}, names: ['auto', 'auto-approve', 'workspace-write'] },
  });
  const cyclic = new ApproveForMeService(cyclicCtx, {
    core: { state: 'accepting', runtime: null },
    config: configGate({ trigger: { presets: ['auto', 'auto-approve', 'workspace-write'] } }),
    sessionStore: { read: () => undefined, corrupt: () => false },
  });
  const cyclicState = getStateResultSchema.parse(await cyclic.getState('a'));
  assert.equal(cyclicState.blockedBy, null, '环不可读时不下根结论，也不冒充 official-auto');
  assert.equal(await cyclic.rootChoiceOf({ id: 'a', header: cyclicHeaders.get('a') }), undefined);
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

test('ISS-624 开箱执行模型回退：会话选择投影（宿主 getState 返回 {value,meta}）→宿主默认→null，任一层异常/缺形状继续下一层', async () => {
  const cfg = normalizeConfig(Config({ reviewer: { model: 'g/global' } }));
  const sessionOf = (getState) => ({ id: 's1', header: { id: 's1' }, data: { getState } });
  const serviceOf = ({ session, getState, hostDefault, agent }) => {
    const ctx = {
      sessions: { get: () => session, list: () => (session === undefined ? [] : [session]) },
      reflect: { provide() {} },
      get: (name, strict) => (name === 'agentDefaultModel' && strict === false ? hostDefault : undefined),
      ...(agent === undefined ? {} : { agents: { get: () => agent } }),
    };
    return new ApproveForMeService(ctx, { core: { state: 'accepting' }, config: { read: () => ({ ok: true, cfg }) } });
  };

  // 1) 首条消息前：会话已选模（宿主 0.3.0 投影）优先，getState 必须解开 {value,meta}。
  const pendingSession = sessionOf((key) => (key === 'modelSelection'
    ? { value: { pending: { provider: 'zai', model: 'glm-5.4', reasoningEffort: 'high' }, lastUsed: { provider: 'zai', model: 'old' } }, meta: { seq: 1 } }
    : undefined));
  let state = getStateResultSchema.parse(await serviceOf({ session: pendingSession }).getState('s1'));
  assert.deepEqual(state.executionModel, { provider: 'zai', model: 'glm-5.4' });
  assert.equal(state.executionModelSource, 'session-selection');

  // pending 缺席/空时取 lastUsed；兼容直接返回状态对象的替身。
  const lastUsedSession = sessionOf(() => ({ pending: null, lastUsed: { provider: 'zai', model: 'last' } }));
  state = getStateResultSchema.parse(await serviceOf({ session: lastUsedSession }).getState('s1'));
  assert.deepEqual(state.executionModel, { provider: 'zai', model: 'last' });
  assert.equal(state.executionModelSource, 'session-selection');

  // 投影读取抛错（Cordis 未声明属性等）不阻断：落到宿主默认模型服务。
  const throwingSession = sessionOf(() => { throw new Error('cannot get property'); });
  const hostDefault = { currentSelection: () => ({ provider: 'deepseek', model: 'chat', reasoningEffort: 'medium' }) };
  state = getStateResultSchema.parse(await serviceOf({ session: throwingSession, hostDefault }).getState('s1'));
  assert.deepEqual(state.executionModel, { provider: 'deepseek', model: 'chat' });
  assert.equal(state.executionModelSource, 'host-default');

  // 活动 Agent 的请求头优先于会话投影与宿主默认。
  const agent = { session: { requestHeader: () => ({ config: { provider: 'agent-provider', model: 'agent-model' } }) }, options: {} };
  state = getStateResultSchema.parse(await serviceOf({ session: pendingSession, hostDefault, agent }).getState('s1'));
  assert.deepEqual(state.executionModel, { provider: 'agent-provider', model: 'agent-model' });
  assert.equal(state.executionModelSource, 'request-header');

  // 三层都不可得 → null，不臆造。
  state = getStateResultSchema.parse(await serviceOf({ session: undefined, hostDefault: { currentSelection: () => { throw new Error('no config'); } } }).getState('s1'));
  assert.equal(state.executionModel, null);
  assert.equal(state.executionModelSource, null);
});

test('reconcileModelIssues 直调：没有回退前目标（规则重复等）的不可用不补条目，不伪造空默认；目录条目原样保留', () => {
  const base = [{ scope: 'global', ruleProvider: null, ruleModel: '', configured: 'zai/glm-5.3', reason: 'resolveModelInfo failed: x', effectiveLayer: 'unavailable', effectiveModel: '' }];
  const kept = reconcileModelIssues(base, { ok: false, layer: 'unavailable', reasonCode: 'duplicate-parent-rule', reason: '父模型映射规则存在重复匹配条件。' }, { effective: '', layer: 'unavailable', sessionChoice: undefined });
  assert.deepEqual(kept, base, '无回退前目标时不追加条目');
  const untouched = reconcileModelIssues(base, { ok: true, layer: 'global', provider: 'zai', model: 'glm-5.3', effort: 'low' }, { effective: 'zai/glm-5.3', layer: 'global', sessionChoice: undefined });
  assert.deepEqual(untouched, base, '无回退时目录条目原样保留');
  assert.deepEqual(reconcileModelIssues([42, null, { scope: 'rule', ruleProvider: null, ruleModel: '', configured: 'zai/x', reason: 'r', effectiveLayer: 'unavailable', effectiveModel: '' }], undefined, {}), [{ scope: 'rule', ruleProvider: null, ruleModel: '', configured: 'zai/x', reason: 'r', effectiveLayer: 'unavailable', effectiveModel: '' }], 'resolution 缺失时只过滤非对象条目');
});

test('v8 getState concurrency/delivery：预留位、运行/排队、交付事件与失败摘要按登记表读数，配置刷新/运行时重建不清零', async () => {
  // 登记表替身：P1 的进程级登记表尚未合入，这里按 design §7.4 的快照形态给出最小读数（保留位逐笔条目、熔断路由、阈值）；
  // 合入后改用真实登记表构造同样的读数。
  const REG_KEY = Symbol.for('approve-for-me.stream-residual-registry');
  const previous = globalThis[REG_KEY];
  const p = 2;
  let cfg = normalizeConfig(Config({ concurrency: { max: 2, perTask: 1 } }));
  const gate = { read: () => ({ ok: true, cfg }) };
  try {
    globalThis[REG_KEY] = {
      snapshot: () => ({
        unconfirmedStreams: 2,
        unconfirmedStreamsOverflowed: 1,
        routeSuspended: [{ provider: 'p', model: 'm', unconfirmedOutstanding: 2 }],
        reservedSlots: [
          { provider: 'p', model: 'm', reservationId: 'rs1', callKey: 'k1', reviewId: 'r1', approvalId: 'a1', admittedCap: 2 },
          { provider: 'p', model: 'm', reservationId: 'rs2', callKey: 'k2', reviewId: 'r2', approvalId: 'a2', admittedCap: 4 },
          { provider: 'q', model: 'n', count: 1, admittedCap: 2 },
        ],
        streamSuspendThreshold: p,
      }),
    };
    const runtime = {
      stats: () => ({
        scheduler: { running: 1, queued: 2 },
        residuals: [{ kind: 'stream', route: { provider: 'z', model: 'w' }, admittedCap: 1 }],
      }),
      pendingReviews: [{ reservationId: 'rs1', callKey: 'k1', reviewId: 'r1', approvalId: 'a1', route: { provider: 'p', model: 'm' }, status: 'reserved', residualId: null, admittedCap: 2 }],
      deliverySnapshot: () => ({
        events: [
          { eventId: 'e1', residualId: 'r1', eventKind: 'exited-late', recordState: 'done', auditState: 'writing' },
          { eventId: 'e2', residualId: 'r2', eventKind: 'unconfirmed', recordState: 'done', auditState: 'done' },
          { eventId: 'e3', residualId: 'r3', eventKind: 'unconfirmed', recordDone: false, auditDone: false, writingOutlets: ['record'] },
        ],
        failures: [
          { eventId: 'e4', residualId: 'r4', outlet: 'audit', state: 'failed', attempts: 3, lastError: 'disk full' },
          { eventId: 'e5', residualId: 'r5', outlet: 'record', state: 'uncertain', attempts: 1, lastError: 'partial write' },
          { eventId: '', residualId: '', outlet: 'audit-file', state: 'failed', attempts: 3, lastError: 'EPERM: rename', path: 'C:/tmp/audit.log', operation: 'rotate' },
        ],
        failureOverflowed: 5,
        fileWriters: [{ path: 'C:/tmp/audit.log', operation: 'audit-append', queued: 2 }, { path: 'C:/tmp/audit.log.2', headOperation: 'delete', queued: 0 }],
      }),
    };
    const service = makeService({ core: { state: 'accepting', runtime }, config: gate });
    let state = getStateResultSchema.parse(await service.getState('s1'));
    assert.equal(state.concurrency.max, 2);
    assert.equal(state.concurrency.perTask, 1);
    assert.equal('queueMax' in state.concurrency, false);
    assert.equal('queueTimeoutMs' in state.concurrency, false);
    assert.equal('queueCountsTowardReview' in state.concurrency, false);
    assert.equal('perSession' in state.concurrency, false);
    assert.equal(state.concurrency.running, 4, '调度器当前运行 1 加登记表转存的 3 个路由保留位');
    assert.equal(state.concurrency.queued, 2);
    assert.equal(state.concurrency.unconfirmedStreams, 2);
    assert.equal(state.concurrency.unconfirmedStreamsOverflowed, 1);
    assert.equal(state.concurrency.streamSuspendThreshold, 2);
    assert.deepEqual(state.concurrency.routeSuspended, [{ provider: 'p', model: 'm', unconfirmedOutstanding: 2 }]);
    assert.deepEqual(state.concurrency.reservedSlots, [
      { provider: 'p', model: 'm', count: 2, admittedCap: 4 },
      { provider: 'q', model: 'n', count: 1, admittedCap: 2 },
    ]);
    assert.equal(state.concurrency.globalReserved, 3, '登记表没有给出总数时按各路由保留位之和');
    // 登记表快照没有 `capMax`：按保留位与残留条目所带 admittedCap 推导（下界），并注明来源。
    assert.deepEqual(state.concurrency.capMax, [
      { provider: 'p', model: 'm', capMax: 4 },
      { provider: 'q', model: 'n', capMax: 2 },
      { provider: 'z', model: 'w', capMax: 1 },
    ]);
    assert.equal(state.concurrency.capMaxSource, 'derived');
    assert.deepEqual(state.delivery.events.map((event) => event.eventId), ['e1', 'e3'], '两个出口都终结的事件不留在活动列表');
    assert.deepEqual(state.delivery.events[0], {
      eventId: 'e1', residualId: 'r1', eventKind: 'exited-late', recordDone: true, auditDone: false, writingOutlets: ['audit'],
    });
    assert.deepEqual(state.delivery.events[1], {
      eventId: 'e3', residualId: 'r3', eventKind: 'unconfirmed', recordDone: false, auditDone: false, writingOutlets: ['record'],
    });
    assert.deepEqual(state.delivery.failures, [
      { eventId: 'e4', residualId: 'r4', outlet: 'audit', state: 'failed', attempts: 3, lastError: 'disk full' },
      { eventId: 'e5', residualId: 'r5', outlet: 'record', state: 'uncertain', attempts: 1, lastError: 'partial write' },
      { eventId: '', residualId: '', outlet: 'audit-file', state: 'failed', attempts: 3, lastError: 'EPERM: rename', path: 'C:/tmp/audit.log', operation: 'rotate' },
    ], '运行时正常审计触发的轮转失败没有 eventId/residualId，带 path 与 operation');
    assert.equal(state.delivery.failureOverflowed, 5);
    assert.deepEqual(state.delivery.fileWriters, [
      { path: 'C:/tmp/audit.log', headOperation: 'append', queued: 2 },
      { path: 'C:/tmp/audit.log.2', headOperation: 'delete', queued: 0 },
    ], '队首操作类型归一为 append/rotate/delete');
    assert.deepEqual(pendingReviewsSnapshotOf(service.runtime, service.core), runtime.pendingReviews, '待决审查条目透传 callKey（可为 null）与 admittedCap');

    // 登记表给出 `capMax` 与 `globalReserved` 时直接采用登记表读数（含在途审查与残留条目）。
    globalThis[REG_KEY].snapshot = () => ({
      unconfirmedStreams: 2,
      unconfirmedStreamsOverflowed: 1,
      routeSuspended: [{ provider: 'p', model: 'm', unconfirmedOutstanding: 2 }],
      reservedSlots: [{ provider: 'p', model: 'm', count: 2, admittedCap: 4 }, { provider: 'q', model: 'n', count: 1 }],
      globalReserved: 3,
      capMax: [{ provider: 'p', model: 'm', capMax: 5 }],
      streamSuspendThreshold: p,
    });
    state = getStateResultSchema.parse(await service.getState('s1'));
    assert.equal(state.concurrency.globalReserved, 3);
    assert.deepEqual(state.concurrency.capMax, [{ provider: 'p', model: 'm', capMax: 5 }]);
    assert.equal(state.concurrency.capMaxSource, 'registry');
    assert.deepEqual(state.concurrency.reservedSlots, [
      { provider: 'p', model: 'm', count: 2, admittedCap: 4 },
      { provider: 'q', model: 'n', count: 1 },
    ], '没有 admittedCap 的路由汇总条目不带该字段');

    // 配置刷新：并发上限随生效层更新，登记表读数与预留位不清零。
    cfg = normalizeConfig(Config({ concurrency: { max: 4, perTask: 2 } }));
    state = getStateResultSchema.parse(await service.getState('s1'));
    assert.equal(state.concurrency.max, 4);
    assert.equal(state.concurrency.perTask, 2);
    assert.equal('queueMax' in state.concurrency, false);
    assert.equal(state.concurrency.running, 4, '配置刷新不重置当前运行数与保留位');
    assert.deepEqual(state.concurrency.reservedSlots.map((slot) => slot.count), [2, 1]);
    assert.equal(state.concurrency.globalReserved, 3);

    // 运行时实例重建（同进程热重载/重启用）：新实例没有本地读数时仍读进程级登记表。
    const rebuiltService = makeService({ core: { state: 'accepting', runtime: { stats: () => ({ scheduler: { running: 0, queued: 0 } }) } }, config: gate });
    state = getStateResultSchema.parse(await rebuiltService.getState('s1'));
    assert.equal(state.concurrency.unconfirmedStreams, 2, '新实例首次 getState 从登记表读出未确认数');
    assert.equal(state.concurrency.unconfirmedStreamsOverflowed, 1);
    assert.equal(state.concurrency.routeSuspended.length, 1, '熔断路由保留');
    assert.deepEqual(state.concurrency.reservedSlots, [
      { provider: 'p', model: 'm', count: 2, admittedCap: 4 },
      { provider: 'q', model: 'n', count: 1 },
    ], '新实例按登记表预留位扣除准入');
    assert.equal(state.concurrency.running, 3, '新实例当前运行数包含转存的保留位');
  } finally {
    if (previous === undefined) delete globalThis[REG_KEY];
    else globalThis[REG_KEY] = previous;
  }
});

test('v8 getState concurrency：reservedSlots.reasonCounts 按原因分别计数，多原因不相加成名额；缺 explicit 时按 reservations 推导', async () => {
  const REG_KEY = Symbol.for('approve-for-me.stream-residual-registry');
  const previous = globalThis[REG_KEY];
  const cfg = normalizeConfig(Config({ concurrency: { max: 2, perTask: 1 } }));
  const gate = { read: () => ({ ok: true, cfg }) };
  try {
    globalThis[REG_KEY] = {
      snapshot: () => ({
        unconfirmedStreams: 0,
        unconfirmedStreamsOverflowed: 0,
        routeSuspended: [],
        streamSuspendThreshold: 2,
        reservedSlots: [
          {
            provider: 'p', model: 'm', count: 2,
            reasonCounts: { 'model-wait': 1, investigation: 2, 'host-read': 0, 'other-work': 0 },
          },
          {
            provider: 'q', model: 'n',
            reservations: [
              { reservationId: 'a', holdReasons: ['other-work'] },
              { reservationId: 'b', holdReasons: ['host-read', 'other-work'] },
            ],
            admittedCap: 3,
          },
        ],
      }),
    };
    const runtime = { stats: () => ({ scheduler: { running: 0, queued: 0 } }), pendingReviews: [] };
    const service = makeService({ core: { state: 'accepting', runtime }, config: gate });
    const state = getStateResultSchema.parse(await service.getState('s1'));
    assert.equal(state.concurrency.reservedSlots.length, 2);
    assert.deepEqual(state.concurrency.reservedSlots[0], {
      provider: 'p', model: 'm', count: 2,
      reasonCounts: { 'model-wait': 1, investigation: 2, 'host-read': 0, 'other-work': 0 },
    });
    assert.equal(state.concurrency.reservedSlots[0].count, 2, '一个作业可有两个原因，分类数不累加为名额');
    assert.deepEqual(state.concurrency.reservedSlots[1], {
      provider: 'q', model: 'n', count: 2,
      reasonCounts: { 'host-read': 1, 'other-work': 2 },
      admittedCap: 3,
    });
    assert.equal(state.concurrency.reservedSlots[1].reasonCounts['model-wait'], undefined, '缺失原因不推测为 model-wait');
  } finally {
    if (previous === undefined) delete globalThis[REG_KEY];
    else globalThis[REG_KEY] = previous;
  }
});

test('v13 getState.delivery：审计文件的轮转/删除失败摘要并入 failures，溢出计数与登记表分列相加', async () => {
  const auditPath = `mem-v13-audit-${Date.now()}.log`;
  const failures = [
    { eventId: '', residualId: '', outlet: 'audit-file', path: auditPath, operation: 'rotate', state: 'failed', attempts: 3, lastError: 'EPERM: operation not permitted, rename' },
    { eventId: '', residualId: '', outlet: 'audit-file', path: `${auditPath}.2`, operation: 'delete', state: 'failed', attempts: 3, lastError: 'EPERM: operation not permitted, unlink' },
  ];
  // 同进程前面的用例可能留下真实登记表（它优先于运行时实例的读数，溢出计数为 0）：本用例核对“登记表来源 +
  // 审计文件来源”的分列相加，登记表来源由注入的运行时提供，所以先摘掉进程级登记表，结束后恢复。
  const REG_KEY = Symbol.for('approve-for-me.stream-residual-registry');
  const previous = globalThis[REG_KEY];
  delete globalThis[REG_KEY];
  try {
    const core = {
      state: 'accepting',
      auditFile: { deliverySnapshot: () => ({ failures, failureOverflowed: 2 }) },
      runtime: null,
    };
    const state = getStateResultSchema.parse(await makeService({ core, config: { read: () => ({ ok: true, cfg: normalizeConfig(Config()) }) } }).getState('s1'));
    assert.deepEqual(state.delivery.failures, failures, 'audit-file 条目带 path/operation，eventId/residualId 为空串并经 strict schema 保留');
    assert.equal(state.delivery.failureOverflowed, 2);
    // 同一份摘要若已由运行时带回（登记表与运行时可能都带），按键去重不重复列出；溢出计数按来源分列相加。
    core.runtime = { deliveryState: () => ({ events: [], failures, failureOverflowed: 2, fileWriters: [] }) };
    const merged = getStateResultSchema.parse(await makeService({ core, config: { read: () => ({ ok: true, cfg: normalizeConfig(Config()) }) } }).getState('s1'));
    assert.deepEqual(merged.delivery.failures, failures);
    assert.equal(merged.delivery.failureOverflowed, 4, '运行时带回的溢出计数与审计文件自己的溢出计数相加');
  } finally {
    if (previous === undefined) delete globalThis[REG_KEY];
    else globalThis[REG_KEY] = previous;
  }
});

test('v8 文件写队列：getState.delivery.fileWriters 反映本进程未空闲队列项并经 strict schema 保留', async () => {
  const path = `mem-v8-bridge-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = runWithFileWriteQueue(path, async () => { await gate; }, 'append');
  const second = runWithFileWriteQueue(path, async () => undefined, 'audit-append');
  try {
    const state = getStateResultSchema.parse(await makeService({ core: { state: 'accepting', runtime: null } }).getState('s1'));
    assert.deepEqual(state.delivery.fileWriters.find((item) => item.path === path), { path, headOperation: 'append', queued: 1 });
  } finally {
    release();
    await Promise.allSettled([first, second]);
  }
  const after = getStateResultSchema.parse(await makeService({ core: { state: 'accepting', runtime: null } }).getState('s1'));
  assert.equal(after.delivery.fileWriters.some((item) => item.path === path), false, '队列空闲后不再列出');
});

test('v8 独立宿主进程：新进程没有本进程的登记表与文件写队列，getState 读数从零开始', async () => {
  const bridgeUrl = new URL('../lib/bridge.js', import.meta.url).href;
  const script = `const { parentPort } = require('node:worker_threads');
const { register } = require('node:module');
register(${JSON.stringify(new URL('../tools/_host-hooks.mjs', import.meta.url).href)});
(async () => {
  const { concurrencySnapshotOf, deliverySnapshotOf } = await import(${JSON.stringify(bridgeUrl)});
  parentPort.postMessage({ concurrency: concurrencySnapshotOf(null, null), delivery: deliverySnapshotOf(null, null) });
})();`;
  const parsed = await new Promise((resolve, reject) => {
    const worker = new Worker(script, { eval: true });
    let settled = false;
    worker.once('message', (message) => {
      settled = true;
      worker.terminate().then(() => resolve(message), () => resolve(message));
    });
    worker.once('error', (error) => {
      if (!settled) reject(error);
    });
    worker.once('exit', (code) => {
      if (!settled && code !== 0) reject(new Error(`worker exited ${code}`));
    });
  });
  assert.equal(parsed.concurrency.unconfirmedStreams, 0);
  assert.equal(parsed.concurrency.unconfirmedStreamsOverflowed, 0);
  assert.deepEqual(parsed.concurrency.routeSuspended, []);
  assert.deepEqual(parsed.concurrency.reservedSlots, []);
  assert.equal(parsed.concurrency.globalReserved, 0);
  assert.deepEqual(parsed.concurrency.capMax, []);
  assert.equal(parsed.concurrency.capMaxSource, undefined, '没有可推导的路由时不注明来源');
  assert.equal(parsed.concurrency.running, 0);
  assert.equal(parsed.concurrency.queued, 0);
  assert.deepEqual(parsed.delivery, {
    events: [],
    failures: [],
    failureOverflowed: 0,
    fileWriters: [],
    // 普通记录暂存读数同样从零开始（design §8.5 第 5 条）：新进程没有旧进程的暂存行、丢失计数与不确定行。
    records: {
      rows: 0, bytes: 0, maxRows: 1024, maxBytes: 32 * 1024 * 1024, reservedRows: 256, reservedBytes: 2 * 1024 * 1024,
      uncertain: 0, pendingWriters: 0, dropped: { detail: 0, stage: 0, base: 0 }, lost: [], lostOverflowed: 0,
    },
  });
});

test('bridge 离线父级与离线根：stat 核实创建链，继承根显式选择，不读取标题/列表/事件；根当前预设不可核实按根未命中', async () => {
  const headers = new Map([
    ['R', { id: 'R' }],
    ['M', { id: 'M', parentSession: 'R', delegationDepth: 1, origin: 'subagent' }],
    ['C', { id: 'C', parentSession: 'M', delegationDepth: 2, origin: 'subagent' }],
  ]);
  const make = ({ liveIds, currentMap, statImpl }) => {
    const calls = { stat: [], title: 0, list: 0, observe: 0, current: [] };
    const sessions = {
      get: (id) => (liveIds.includes(id) && headers.has(id) ? { id, header: headers.get(id) } : undefined),
      list: () => liveIds.filter((id) => headers.has(id)).map((id) => ({ id, header: headers.get(id) })),
    };
    const permissionPresets = {
      current: (s) => { calls.current.push(s?.id); return currentMap.get(s?.id); },
      defaultPreset: 'auto-approve',
      presets: {},
      names: ['auto', 'auto-approve', 'workspace-write'],
    };
    const ctx = makeCtx({ sessions, permissionPresets });
    ctx.sessionPersistence = {
      stat: async (id, options = {}) => {
        calls.stat.push({ id, signal: options.signal });
        if (statImpl !== undefined) return statImpl(id);
        return headers.has(id) ? { header: headers.get(id), revision: 2 } : undefined;
      },
    };
    ctx.sessionQuery = {
      readTitleSnapshot: async () => { calls.title += 1; throw new Error('must not read title'); },
      listSessions: async () => { calls.list += 1; throw new Error('must not list'); },
      observeSession: async () => { calls.observe += 1; throw new Error('must not observe when stat succeeds'); },
    };
    const cfg = normalizeConfig(Config({
      reviewer: { model: 'zai/glm-5.3' },
      trigger: { presets: ['auto', 'auto-approve', 'workspace-write'], subagents: 'review' },
    }));
    const sessionStore = {
      read: (id) => (id === 'R' ? { model: 'zai/glm-5.3', effort: 'high' } : undefined),
      corrupt: () => false,
    };
    const service = new ApproveForMeService(ctx, {
      core: { state: 'accepting', runtime: null },
      config: { read: () => ({ ok: true, cfg }) },
      sessionStore,
    });
    return { service, calls };
  };

  // 根 R 存活、中间父 M 离线：创建链经 stat 核实，根当前官方 auto 照常阻断；不读事件正文。
  const middle = make({ liveIds: ['R', 'C'], currentMap: new Map([['R', 'auto'], ['C', 'workspace-write']]) });
  const middleState = getStateResultSchema.parse(await middle.service.getState('C'));
  assert.equal(middleState.blockedBy, 'official-auto');
  assert.equal(middleState.active, false);
  assert.equal(middleState.sessionModel, null);
  assert.equal(middleState.rootChoiceModel, 'zai/glm-5.3');
  assert.equal(middleState.rootChoiceEffort, 'high');
  assert.deepEqual(middle.calls.stat.map((call) => call.id), ['M']);
  assert.ok(middle.calls.stat.every((call) => call.signal instanceof AbortSignal));
  assert.equal(middle.calls.title + middle.calls.list + middle.calls.observe, 0);
  assert.equal(middle.calls.current.includes('M'), false, '不为离线 M 构造合成会话调用 current');

  // 根 R 与 M 都离线，只有 C 存活：按创建链核实到根 id，根显式模型选择不丢失；根当前预设不可核实，不冒充官方 auto。
  const offline = make({ liveIds: ['C'], currentMap: new Map([['R', 'auto'], ['C', 'workspace-write']]) });
  const offlineState = getStateResultSchema.parse(await offline.service.getState('C'));
  assert.equal(offlineState.blockedBy, 'root-not-takeover');
  assert.equal(offlineState.active, false);
  assert.equal(offlineState.sessionModel, null);
  assert.equal(offlineState.rootChoiceModel, 'zai/glm-5.3', '根离线仍按已核实根 id 继承显式模型选择');
  assert.equal(offlineState.rootChoiceEffort, 'high');
  assert.deepEqual(offline.calls.stat.map((call) => call.id).sort(), ['M', 'R']);
  assert.equal(offline.calls.title + offline.calls.list + offline.calls.observe, 0);
  assert.equal(offline.calls.current.includes('R'), false, '离线根不拿合成会话调用 current');
});

test('bridge 根当前预设读取失败、custom/名单外不声称接管；创建链不可读证据不足 active=false', async () => {
  const headers = new Map([
    ['R', { id: 'R' }],
    ['M', { id: 'M', parentSession: 'R', delegationDepth: 1, origin: 'subagent' }],
    ['C', { id: 'C', parentSession: 'M', delegationDepth: 2, origin: 'subagent' }],
  ]);
  const make = ({ liveIds, current, statImpl }) => {
    const calls = { stat: [], title: 0, list: 0, observe: 0, current: [] };
    const sessions = {
      get: (id) => (liveIds.includes(id) && headers.has(id) ? { id, header: headers.get(id) } : undefined),
      list: () => liveIds.filter((id) => headers.has(id)).map((id) => ({ id, header: headers.get(id) })),
    };
    const permissionPresets = {
      current: (s) => { calls.current.push(s?.id); return current(s); },
      defaultPreset: 'auto-approve',
      presets: {},
      names: ['auto', 'auto-approve', 'workspace-write'],
    };
    const ctx = makeCtx({ sessions, permissionPresets });
    ctx.sessionPersistence = {
      stat: async (id, options = {}) => {
        calls.stat.push({ id, signal: options?.signal });
        if (statImpl !== undefined) return statImpl(id);
        return headers.has(id) ? { header: headers.get(id), revision: 2 } : undefined;
      },
    };
    ctx.sessionQuery = {
      readTitleSnapshot: async () => { calls.title += 1; throw new Error('must not read title'); },
      listSessions: async () => { calls.list += 1; throw new Error('must not list'); },
      observeSession: async () => { calls.observe += 1; throw new Error('must not observe when stat succeeds'); },
    };
    const cfg = normalizeConfig(Config({ trigger: { presets: ['auto-approve', 'workspace-write'], subagents: 'review' } }));
    const sessionStore = {
      read: (id) => (id === 'R' ? { model: 'zai/glm-5.3', effort: 'high' } : undefined),
      corrupt: () => false,
    };
    const service = new ApproveForMeService(ctx, {
      core: { state: 'accepting', runtime: null },
      config: { read: () => ({ ok: true, cfg }) },
      sessionStore,
    });
    return { service, calls };
  };

  // 活根 header 仍在，但 permissionPresets.current(root) 抛错。
  let rootCalls = 0;
  const failing = make({
    liveIds: ['R', 'C'],
    current: (s) => {
      if (s?.id === 'R') { rootCalls += 1; throw new Error('root current unavailable'); }
      return s?.id === 'C' ? 'workspace-write' : undefined;
    },
  });
  const failingState = getStateResultSchema.parse(await failing.service.getState('C'));
  assert.equal(failingState.blockedBy, 'root-not-takeover');
  assert.equal(failingState.active, false);
  assert.equal(failingState.currentOfficialAuto, false);
  assert.equal(failingState.rootChoiceModel, 'zai/glm-5.3', '根 id 已核实时根显式选择仍可继承');
  assert.ok(rootCalls > 0, '读取失败不被旧默认或合成值代替');
  assert.equal(failing.calls.title + failing.calls.list + failing.calls.observe, 0);

  // 根切到 custom 或名单外：按根未命中阻断，不覆盖子会话名单内预设。
  for (const target of ['custom', 'danger-full-access']) {
    const state = getStateResultSchema.parse(await make({
      liveIds: ['R', 'C'],
      current: (s) => (s?.id === 'R' ? target : s?.id === 'C' ? 'auto-approve' : undefined),
    }).service.getState('C'));
    assert.equal(state.blockedBy, 'root-not-takeover', `${target}: 根未命中`);
    assert.equal(state.active, false);
    assert.equal(state.currentOfficialAuto, false);
  }

  // 链不可读（离线父头缺失）：不猜根、不继承根选择；证据不足保持 blockedBy=null，但 active 必须为 false。
  const missing = make({
    liveIds: ['C'],
    current: (s) => (s?.id === 'C' ? 'auto-approve' : undefined),
    statImpl: () => undefined,
  });
  const missingState = getStateResultSchema.parse(await missing.service.getState('C'));
  assert.equal(missingState.blockedBy, null);
  assert.equal(missingState.active, false, '链未核实时不声称已接管');
  assert.equal(missingState.rootChoiceModel, null, '根未核实不猜根选择');
  assert.equal(missing.calls.title + missing.calls.list + missing.calls.observe, 0);
});

test('bridge 离线头读取有界：stat 挂起时 getState 在有限等待后返回、信号中止且不读标题/列表', async () => {
  const headers = new Map([
    ['R', { id: 'R' }],
    ['M', { id: 'M', parentSession: 'R', delegationDepth: 1, origin: 'subagent' }],
    ['C', { id: 'C', parentSession: 'M', delegationDepth: 2, origin: 'subagent' }],
  ]);
  const signals = [];
  let title = 0;
  let list = 0;
  const ctx = makeCtx({
    sessions: { get: (id) => (id === 'C' ? { id: 'C', header: headers.get('C') } : undefined), list: () => [{ id: 'C', header: headers.get('C') }] },
    permissionPresets: { current: (s) => (s?.id === 'C' ? 'auto-approve' : undefined), defaultPreset: 'auto-approve', presets: {}, names: ['auto-approve'] },
  });
  ctx.sessionPersistence = {
    stat: (id, options = {}) => {
      signals.push({ id, signal: options.signal });
      return new Promise(() => {});
    },
  };
  ctx.sessionQuery = {
    readTitleSnapshot: async () => { title += 1; throw new Error('no title'); },
    listSessions: async () => { list += 1; throw new Error('no list'); },
    observeSession: async () => { throw new Error('must not observe while stat pending'); },
  };
  const cfg = normalizeConfig(Config({ trigger: { presets: ['auto-approve'], subagents: 'review' } }));
  const service = new ApproveForMeService(ctx, {
    core: { state: 'accepting', runtime: null },
    config: { read: () => ({ ok: true, cfg }) },
    sessionStore: { read: () => undefined, corrupt: () => false },
  });
  const started = Date.now();
  const state = getStateResultSchema.parse(await service.getState('C'));
  const elapsed = Date.now() - started;
  assert.equal(signals.length, 1, '根选择与控件共用一次根核实');
  assert.equal(signals[0].id, 'M');
  assert.equal(signals[0].signal.aborted, true);
  assert.ok(elapsed >= 350 && elapsed < 1500, `有界等待（实际 ${elapsed}ms）`);
  assert.equal(state.active, false);
  assert.equal(state.rootChoiceModel, null);
  assert.equal(title + list, 0);
});

test('配置无效只读服务同样经离线 stat 核实中间父链，不读标题/列表', async () => {
  const headers = new Map([
    ['R', { id: 'R' }],
    ['M', { id: 'M', parentSession: 'R', delegationDepth: 1, origin: 'subagent' }],
    ['C', { id: 'C', parentSession: 'M', delegationDepth: 2, origin: 'subagent' }],
  ]);
  let title = 0;
  let list = 0;
  let observe = 0;
  const statIds = [];
  const ctx = makeCtx({
    sessions: {
      get: (id) => (id === 'R' || id === 'C' ? { id, header: headers.get(id) } : undefined),
      list: () => [{ id: 'R', header: headers.get('R') }, { id: 'C', header: headers.get('C') }],
    },
    permissionPresets: { current: (s) => (s?.id === 'R' ? 'auto' : s?.id === 'C' ? 'workspace-write' : undefined), defaultPreset: 'auto-approve', presets: {}, names: ['auto', 'auto-approve'] },
  });
  ctx.sessionPersistence = {
    stat: async (id, options = {}) => {
      statIds.push(id);
      assert.ok(options.signal instanceof AbortSignal);
      return headers.has(id) ? { header: headers.get(id), revision: 1 } : undefined;
    },
  };
  ctx.sessionQuery = {
    readTitleSnapshot: async () => { title += 1; throw new Error('no title'); },
    listSessions: async () => { list += 1; throw new Error('no list'); },
    observeSession: async () => { observe += 1; throw new Error('must not observe when stat succeeds'); },
  };
  const service = new ReadOnlyApproveForMeService(ctx, {
    facts: () => ({ enabled: true, mode: 'rules', presets: ['auto', 'auto-approve'], subagents: 'review' }),
    identityOf: () => ({ rootSessionId: 'R', identity: 'auto-approve' }),
    hostReady: true,
  });
  const state = getStateResultSchema.parse(await service.getState('C'));
  assert.equal(state.blockedBy, 'official-auto');
  assert.deepEqual(statIds, ['M']);
  assert.equal(title + list + observe, 0);
});

test('bridge 离线根读取沿用生命周期取消与总预算：快速返回且不按父级层数累加', async () => {
  const headers = new Map([
    ['R', { id: 'R' }],
    ['M', { id: 'M', parentSession: 'R', delegationDepth: 1, origin: 'subagent' }],
    ['N', { id: 'N', parentSession: 'M', delegationDepth: 2, origin: 'subagent' }],
    ['C', { id: 'C', parentSession: 'N', delegationDepth: 3, origin: 'subagent' }],
  ]);
  let title = 0;
  let list = 0;
  const signals = [];
  const ctx = makeCtx({
    sessions: { get: (id) => (id === 'C' ? { id: 'C', header: headers.get('C') } : undefined), list: () => [{ id: 'C', header: headers.get('C') }] },
    permissionPresets: { current: (s) => (s?.id === 'C' ? 'auto-approve' : undefined), defaultPreset: 'auto-approve', presets: {}, names: ['auto-approve'] },
  });
  ctx.sessionPersistence = {
    stat: (id, options = {}) => {
      signals.push({ id, signal: options.signal });
      return new Promise(() => {});
    },
  };
  ctx.sessionQuery = {
    readTitleSnapshot: async () => { title += 1; throw new Error('no title'); },
    listSessions: async () => { list += 1; throw new Error('no list'); },
    observeSession: async () => { throw new Error('must not observe'); },
  };
  const cfg = normalizeConfig(Config({ trigger: { presets: ['auto-approve'], subagents: 'review' } }));
  const controller = new AbortController();
  const service = new ApproveForMeService(ctx, {
    core: { state: 'accepting', runtime: null },
    config: { read: () => ({ ok: true, cfg }) },
    sessionStore: { read: () => undefined, corrupt: () => false },
    lifecycleSignal: controller.signal,
  });
  const started = Date.now();
  const pending = service.getState('C');
  setTimeout(() => controller.abort(), 20);
  const state = getStateResultSchema.parse(await pending);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 140, `生命周期取消不等待离线 stat（实际 ${elapsed}ms）`);
  assert.equal(state.active, false);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].id, 'N');
  assert.equal(signals[0].signal.aborted, true, '生命周期信号传到宿主离线读取');
  assert.equal(title + list, 0);

  // 无每请求信号时仍有总预算：多个慢父级按共享截止等待，不逐层各等完整上限。
  const budgetSignals = [];
  const budgetCtx = makeCtx({
    sessions: { get: (id) => (id === 'C' ? { id: 'C', header: headers.get('C') } : undefined), list: () => [{ id: 'C', header: headers.get('C') }] },
    permissionPresets: { current: (s) => (s?.id === 'C' ? 'auto-approve' : undefined), defaultPreset: 'auto-approve', presets: {}, names: ['auto-approve'] },
  });
  budgetCtx.sessionPersistence = {
    stat: (id, options = {}) => {
      budgetSignals.push({ id, signal: options.signal });
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ header: headers.get(id), revision: 1 }), 300);
        timer.unref?.();
      });
    },
  };
  budgetCtx.sessionQuery = {
    readTitleSnapshot: async () => { throw new Error('no title'); },
    listSessions: async () => { throw new Error('no list'); },
    observeSession: async () => { throw new Error('must not observe'); },
  };
  const budgetService = new ApproveForMeService(budgetCtx, {
    core: { state: 'accepting', runtime: null },
    config: { read: () => ({ ok: true, cfg }) },
    sessionStore: { read: () => undefined, corrupt: () => false },
  });
  const budgetStarted = Date.now();
  const budgetState = getStateResultSchema.parse(await budgetService.getState('C'));
  const budgetElapsed = Date.now() - budgetStarted;
  assert.ok(budgetElapsed >= 400 && budgetElapsed < 700, `离线根链共享总预算（实际 ${budgetElapsed}ms）`);
  assert.deepEqual(budgetSignals.map((item) => item.id), ['N', 'M']);
  assert.equal(budgetSignals[0].signal.aborted, false);
  assert.equal(budgetSignals[1].signal.aborted, true);
  assert.equal(budgetState.active, false);
});
