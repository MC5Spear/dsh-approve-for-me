// runtime-rpc.test.mjs — W7 RPC 服务：11 个保留端点与迁移接受（design §8.6、§9.5.1、§10.5）。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSessionChoiceReader, RPC_METHODS, RETIRED_RPC_METHODS, ApproveForMeService } from '../lib/bridge.js';
import { createInstallState } from '../lib/runtime/install-state.js';
import { defaultFs, legacyEvidenceOf, writeMigrationState } from '../lib/config-migration.mjs';
import { DATA_SENDING_BASELINE, MIGRATION_STATE_FILE, REQUIREMENTS_BASELINE } from '../lib/core/constants.js';
import {
  pendingCommandResultSchema,
  pendingStateResultSchema,
  pendingSessionsResultSchema,
  traceRecordsResultSchema,
  traceRecordResultSchema,
  migrationStateResultSchema,
  getStateResultSchema,
} from '../typert.host.js';
import { normalizeConfig, Config } from '../lib/config.js';

/** 不跑构造器直接组服务实例（与旧测试同一口径，避免宿主 Typert 基类依赖）。 */
function makeService({ deps = {}, ctx = {}, config, runtime, core, installState } = {}) {
  const service = Object.create(ApproveForMeService.prototype);
  service.ctx = ctx;
  service.deps = deps;
  service.core = core;
  service.runtime = runtime ?? deps.runtime;
  service.config = config;
  service.choiceOf = createSessionChoiceReader(deps.sessionStore);
  service.install = installState;
  return service;
}

const configGate = (overrides = {}) => {
  const cfg = normalizeConfig(Config(overrides));
  return { read: () => ({ ok: true, cfg }) };
};

test('RPC 面：保留 11 个端点、迁移 2 个端点；7 个退役端点不再注册', () => {
  const descriptor = ApproveForMeService.prototype['@deepseek-ai/dsh-typert-protocol/remote-methods'];
  assert.deepEqual(descriptor.methods.map((entry) => entry.method), RPC_METHODS);
  assert.equal(RPC_METHODS.length, 13);
  assert.equal(RETIRED_RPC_METHODS.length, 7);
  for (const retired of RETIRED_RPC_METHODS) {
    assert.equal(typeof ApproveForMeService.prototype[retired], 'undefined', `退役 RPC ${retired} 不应再是服务方法`);
  }
});

test('presetCatalog：配置读取门含 trigger.presets 时返回该清单，不把 this.config 当函数调用', () => {
  const service = makeService({
    config: configGate({ trigger: { presets: ['auto-approve', 'workspace-write'] } }),
    ctx: {
      get: (name) => (name === 'permissionPresets'
        ? {
          presets: {
            'auto-approve': { name: '自动审批' },
            'workspace-write': { name: '工作区写入' },
          },
          names: ['auto-approve', 'workspace-write'],
          defaultPreset: 'auto-approve',
        }
        : undefined),
    },
  });
  const catalog = service.presetCatalog();
  assert.deepEqual(catalog.configured, ['auto-approve', 'workspace-write']);
  assert.deepEqual(catalog.presets.map((row) => row.id), ['auto-approve', 'workspace-write']);
  assert.equal(catalog.presets[0].isDefault, true);
});

test('acceptDataSending：无待接受变更（全新安装/已接受）返回 changed=false 且不写盘', () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-accept-noop-'));
  try {
    // 全新安装：无旧证据，hasPendingChange=false；接受不得写 install-state.json。
    const freshPath = join(dir, 'fresh-install-state.json');
    const freshInstall = createInstallState({
      statePath: freshPath,
      probe: () => ({ evidence: { present: false, items: [] }, configValue: '', install: { status: 'complete' } }),
    });
    const fresh = makeService({
      core: { state: 'accepting', migration: { statePath: freshPath, items: [] } },
      config: configGate(),
      installState: freshInstall,
    });
    const freshResult = fresh.acceptDataSending();
    assert.equal(freshResult.ok, true);
    assert.equal(freshResult.changed, false);
    assert.equal(freshResult.state.hasPendingChange, false);
    assert.equal(existsSync(freshPath), false, '全新安装无待接受变更不写状态文件');

    // 已接受：再次接受不写盘，状态文件字节不变。
    const acceptedPath = join(dir, 'accepted-install-state.json');
    const acceptedInstall = createInstallState({
      statePath: acceptedPath,
      pluginVersion: '0.2.2-alpha.3+dsh.0.2.1-rc',
      requirementsBaseline: REQUIREMENTS_BASELINE,
      probe: () => ({ evidence: { present: true, items: [{ kind: 'legacy-records', detail: '旧记录' }] }, configValue: '' }),
    });
    const accepted = makeService({
      core: { state: 'accepting', migration: { statePath: acceptedPath, items: [{ kind: 'legacy-records', detail: '旧记录' }] } },
      config: configGate(),
      installState: acceptedInstall,
    });
    const first = accepted.acceptDataSending();
    assert.equal(first.ok, true);
    assert.equal(first.changed, true, '待确认时首次接受写盘');
    const bytes = readFileSync(acceptedPath, 'utf8');
    const again = accepted.acceptDataSending();
    assert.equal(again.ok, true);
    assert.equal(again.changed, false, '已接受后 changed=false');
    assert.equal(readFileSync(acceptedPath, 'utf8'), bytes, '已接受后不重写状态文件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H4 身份状态文件：重载后恢复身份与根映射，损坏按空映射降级', () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-h4-'));
  try {
    const statePath = join(dir, 'install-state.json');
    const state = createInstallState({ statePath, probe: () => ({ evidence: { present: false, items: [] } }) });
    assert.deepEqual(state.rememberIdentity({ sessionId: 'child', identity: 'auto-approve', rootSessionId: 'root', rootPreset: 'auto-approve' }), { ok: true, changed: true });
    const reloaded = createInstallState({ statePath, probe: () => ({ evidence: { present: false, items: [] } }) });
    assert.equal(reloaded.identities().child.identity, 'auto-approve');
    assert.equal(reloaded.identities().child.rootPreset, 'auto-approve');
    assert.equal(reloaded.identities().child.rootSessionId, 'root');
    // 接受迁移状态与 H4 身份共用同一文件，保存身份不丢接受字段。
    const raw = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(raw.schemaVersion, 2);
    assert.equal(typeof raw.h4Identities, 'object');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getState：会话/全局/生效层/接管判定与记录开关；不返回退役字段', async () => {
  const sessionStore = { read: () => ({ model: 'session/p', effort: 'low' }), corrupt: () => false };
  const service = makeService({
    deps: {
      sessionStore,
      resolver: { selectFor: async () => ({ provider: 'p', model: 'm', effort: 'low', layer: 'session' }) },
      settingsSnapshot: () => ({ value: { trigger: { presets: ['auto-approve'], unknown: 'skip' }, mode: 'rules', reviewer: { model: 'p/global' }, ui: { trace: { capture: 'full', ownView: false, turnSummary: true, legacyRow: true } } } }),
    },
    ctx: {
      get: (name) => (name === 'permissionPresets' ? { current: () => 'auto-approve', presets: {}, names: ['auto-approve'] } : undefined),
      sessions: { get: () => ({ id: 's1', header: { id: 's1' } }), list: () => [{ id: 's1' }] },
      llm: {},
    },
  });
  const state = await service.getState('s1');
  const parsed = getStateResultSchema.parse(state);
  assert.equal(parsed.found, true);
  assert.equal(parsed.active, true);
  assert.equal(parsed.preset, 'auto-approve');
  assert.equal(parsed.sessionModel, 'session/p');
  assert.equal(parsed.effective, 'p/m');
  assert.equal(parsed.layer, 'session');
  assert.equal(parsed.trace.capture, 'full');
  assert.equal(parsed.trace.ownView, false);
  assert.equal(parsed.trace.legacyRow, true);
  for (const retired of ['issuing', 'localFileEvidence', 'sourceMatrix', 'protection']) {
    assert.equal(retired in parsed, false, `退役字段 ${retired} 不得出现`);
  }
  // 配置读取降级：不抛错，按 configError 呈现。
  const broken = makeService({ deps: {}, config: { read: () => { throw new Error('boom'); } } });
  const degraded = await broken.getState('s1');
  assert.equal(degraded.active, false);
  assert.equal(degraded.configError, 'config-unavailable');
});

test('setSessionModel：稳定错误码与成功写入（只写文件载体）', () => {
  const writes = [];
  const service = makeService({
    deps: {
      sessionStore: {
        read: () => undefined,
        write: (id, model, effort) => {
          writes.push({ id, model, effort });
          return true;
        },
      },
    },
  });
  for (const bad of ['   ', 'glm-5.3', '/glm-5.3', 'zai/', '/']) {
    assert.deepEqual(service.setSessionModel('s1', bad, ''), { ok: false, error: 'invalid-model-ref' }, bad);
  }
  assert.equal(writes.length, 0, '残缺引用不能覆盖原有会话选择');
  assert.deepEqual(service.setSessionModel('s1', 'p/m', 'low'), { ok: true });
  assert.deepEqual(writes, [{ id: 's1', model: 'p/m', effort: 'low' }]);
  const unwritable = makeService({ deps: { sessionStore: { write: () => false, lastWriteIssue: () => ({ issue: 'capacity-full' }) } } });
  assert.deepEqual(unwritable.setSessionModel('s1', 'p/m', ''), { ok: false, error: 'session-store-capacity-full' });
});

test('pendingState / pendingCommand / answerPending / pendingSessions 委托运行时；运行时缺席时报 failed 而非空成功', async () => {
  const calls = [];
  const runtime = {
    pendingState: (sessionId) => ({ entries: [{ approvalId: 'a1', callId: 'c1', state: 'waiting-human', stage: 'waiting-human', cause: 'timeout', reason: '到点', startedAt: 1, deadlineAt: 2, deadlineKind: 'human', remainingMs: 1, answerable: true, toolName: 'pwsh', actionKind: 'command', command: 'x', commandDigest: 'sha256:abc:1', commandBytes: 1, escalationReason: 'y', updatedAt: 1 }], revision: 4 }),
    pendingCommand: (value) => { calls.push(['command', value]); return { status: 'ok', approvalId: value.approvalId, command: 'x'.repeat(3000), commandDigest: 'sha256:abc:3000', commandBytes: 3000 }; },
    answerPending: (value) => { calls.push(['answer', value]); return { status: 'answered' }; },
    pendingSessions: (ids) => { calls.push(['sessions', ids]); return { status: 'ok', entries: [{ sessionId: 's1', actionable: true, revision: 4 }], revision: 4 }; },
  };
  const service = makeService({ runtime });
  assert.equal(pendingStateResultSchema.parse(service.pendingState('s1')).entries[0].approvalId, 'a1');
  const command = pendingCommandResultSchema.parse(service.pendingCommand('s1', 'a1'));
  assert.equal(command.status, 'ok');
  assert.equal(command.commandDigest, 'sha256:abc:3000');
  assert.deepEqual(calls[0], ['command', { sessionId: 's1', approvalId: 'a1' }]);
  assert.deepEqual(service.answerPending('s1', 'a1', 'rejected'), { status: 'answered' });
  assert.deepEqual(calls[1], ['answer', { sessionId: 's1', approvalId: 'a1', outcome: 'rejected' }]);
  assert.equal(pendingSessionsResultSchema.parse(service.pendingSessions(['s1'])).entries[0].actionable, true);
  assert.throws(() => service.answerPending('s1', 'a1', 'cancel'), /allowed-once or rejected/u);
  assert.throws(() => service.pendingCommand('', 'a1'), /requires sessionId/u);
  assert.throws(() => service.pendingCommand('s1', ''), /requires approvalId/u);
  assert.throws(() => service.pendingSessions([]), /session ids/u);
  const missing = makeService({});
  assert.equal(missing.pendingState('s1').status, 'failed');
  assert.equal(missing.pendingCommand('s1', 'a1').status, 'failed');
  assert.equal(missing.pendingCommand('s1', 'a1').reason, 'runtime-unavailable');
  assert.equal(missing.answerPending('s1', 'a1', 'rejected').status, 'failed');
  assert.equal(missing.pendingSessions(['s1']).status, 'failed');
  // 结果按 strict schema 统一形状：not-found 不带文本，畸形运行时结果降为 failed 而不是透出未声明字段。
  const notFound = makeService({ runtime: { pendingCommand: () => ({ status: 'not-found', reason: 'not-found' }) } });
  assert.deepEqual(notFound.pendingCommand('s1', 'a1'), { status: 'not-found', approvalId: 'a1', command: null, commandDigest: null, commandBytes: null, reason: 'not-found' });
  const malformed = makeService({ runtime: { pendingCommand: () => ({ status: 'weird', command: 7, commandDigest: null, commandBytes: -1 }) } });
  assert.deepEqual(malformed.pendingCommand('s1', 'a1'), { status: 'failed', approvalId: 'a1', command: null, commandDigest: null, commandBytes: null });
});

test('traceRecords / traceRecord 委托运行时并保持状态闭集；缺席时 failed；ISS-562 三态字段通过 schema 且闭集外被拒', async () => {
  const listValue = {
    status: 'partial',
    records: [{
      approvalId: 'a1', sessionId: 's1', toolName: 'pwsh', origin: 'main', escalation: 'workspace-write',
      startedAt: 1, endedAt: 2, queueMs: 0, reviewMs: 1, humanWaitMs: 0, finalOutcome: 'allowed-once',
      decisionSource: 'model', modelOutcome: 'allow', actualModel: null, effort: null, risk: null,
      riskSource: 'not-provided', authorization: null, authorizationSource: 'not-provided',
      failureCategory: null, decisionRuleKind: null, unpersisted: false, legacy: true,
    }],
    hasUnpersisted: false,
    reason: 'corrupt-lines',
    readState: 'partial',
    damagedLines: 1,
    tornLastLine: false,
  };
  const detailValue = {
    status: 'partial',
    record: { ...listValue.records[0], legacy: undefined, finalOutcome: null, stage: 'reviewing' },
    reason: 'corrupt-lines',
    readState: 'partial',
    damagedLines: 1,
    tornLastLine: false,
    missing: ['settle'],
  };
  const runtime = {
    traceRecords: () => listValue,
    traceRecord: () => detailValue,
  };
  const service = makeService({ runtime });
  const parsedList = traceRecordsResultSchema.parse(service.traceRecords('s1'));
  assert.equal(parsedList.status, 'partial');
  assert.equal(parsedList.records[0].legacy, true);
  assert.equal(parsedList.readState, 'partial', 'ISS-562：三态字段经 RPC 面原样透传');
  assert.equal(parsedList.damagedLines, 1);
  assert.equal(parsedList.tornLastLine, false);
  const parsedDetail = traceRecordResultSchema.parse(service.traceRecord('s1', 'a1'));
  assert.equal(parsedDetail.readState, 'partial');
  assert.equal(parsedDetail.record.finalOutcome, null);
  assert.deepEqual(parsedDetail.missing, ['settle'], '结算行丢失且读取不完整：列为无法确认');
  // 闭集外被拒；缺省（旧服务端、参数非法回退、运行时未接入）仍可解析。
  assert.throws(() => traceRecordsResultSchema.parse({ ...listValue, readState: 'broken' }), 'readState 闭集外被拒');
  assert.throws(() => traceRecordsResultSchema.parse({ ...listValue, damagedLines: -1 }), '损坏行数不得为负');
  assert.throws(() => traceRecordResultSchema.parse({ ...detailValue, missing: ['output'] }), 'missing 只认 review/settle');
  const notFound = traceRecordResultSchema.parse({ status: 'not-found', record: null });
  assert.equal(notFound.readState, undefined, 'not-found 原形态不带三态');
  assert.equal(traceRecordResultSchema.parse(service.traceRecord('s1', 'no-such')).readState, 'partial');
  const missing = makeService({});
  const missingList = traceRecordsResultSchema.parse(missing.traceRecords('s1'));
  assert.equal(missingList.status, 'failed');
  assert.equal(missingList.readState, undefined, '运行时未接入的回退不带 readState，客户端按 status 推导');
  assert.equal(traceRecordResultSchema.parse(missing.traceRecord('s1', 'a1')).status, 'failed');
});

test('迁移读取：无旧证据时全新安装不待确认；配置路径与状态文件任一命中即接受', () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-mig-'));
  try {
    const statePath = join(dir, MIGRATION_STATE_FILE);
    const service = makeService({
      core: { state: 'accepting', migration: { statePath, items: [] } },
      config: { read: () => ({ ok: true, cfg: normalizeConfig(Config({})) }) },
    });
    service.install = createInstallState({
      statePath,
      pluginVersion: '0.2.2-alpha.2+dsh.0.2.1-rc',
      requirementsBaseline: REQUIREMENTS_BASELINE,
      probe: () => ({ evidence: { present: false, items: [] }, configValue: '', install: { status: 'complete' } }),
    });
    const fresh = service.migrationState();
    const parsedFresh = migrationStateResultSchema.parse(fresh);
    assert.equal(parsedFresh.hasPendingChange, false, '全新安装不进入待确认');
    assert.equal(parsedFresh.dataSending.accepted, false);
    assert.equal(parsedFresh.install.status, 'complete');

    // 配置路径接受：状态文件缺席，配置精确等于基线即有效。
    const viaConfig = createInstallState({
      statePath,
      probe: () => ({
        evidence: { present: true, items: [{ kind: 'legacy-records', detail: '旧记录' }] },
        configValue: DATA_SENDING_BASELINE,
        install: { status: 'complete' },
      }),
    });
    const acceptedConfig = migrationStateResultSchema.parse(viaConfig.status());
    assert.equal(acceptedConfig.dataSending.accepted, true);
    assert.equal(acceptedConfig.dataSending.acceptedVia, 'config');
    assert.equal(acceptedConfig.hasPendingChange, false);

    // 状态文件路径接受：写盘后读回，来源 settings。
    const accepting = createInstallState({
      statePath,
      pluginVersion: '0.2.2-alpha.2+dsh.0.2.1-rc',
      requirementsBaseline: REQUIREMENTS_BASELINE,
      now: () => '2026-11-29T00:00:00.000Z',
      probe: () => ({ evidence: { present: true, items: [{ kind: 'legacy-records', detail: '旧记录' }] }, configValue: '' }),
    });
    const accepted = accepting.accept();
    assert.equal(accepted.ok, true);
    assert.equal(accepted.changed, true);
    assert.equal(accepted.state.hasPendingChange, false);
    assert.equal(accepted.state.dataSending.source, 'settings');
    assert.equal(accepted.state.dataSending.acceptedAt, '2026-11-29T00:00:00.000Z');
    const raw = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(raw.dataSendingAccepted, DATA_SENDING_BASELINE);
    assert.equal(raw.schemaVersion > 0, true);
    // 幂等：再次接受不写盘、changed=false。
    const again = accepting.accept();
    assert.equal(again.changed, false);
    // 配置/状态两边都是旧基线时保持待确认，并显示忽略原因。
    const stalePath = join(dir, 'other-install-state.json');
    writeMigrationState(defaultFs, stalePath, { dataSendingAccepted: 'older-baseline' });
    const stale = createInstallState({
      statePath: stalePath,
      probe: () => ({ evidence: { present: true, items: [{ kind: 'legacy-records', detail: '旧记录' }] }, configValue: 'old-baseline' }),
    });
    const pending = migrationStateResultSchema.parse(stale.status());
    assert.equal(pending.hasPendingChange, true);
    assert.equal(pending.dataSending.accepted, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISS-609 显式旧选择：只有一种旧值且无旧记录也待确认；逐项确认后才写盘，重启后保持；资料同意不替代费用同意', () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-explicit-choice-'));
  try {
    const raw = { context: { includeToolResults: false }, evidence: { maxCumulativeModelInputBytes: 1024 } };
    const evidence = legacyEvidenceOf({ rawUserConfig: raw });
    const probe = () => ({ evidence, configValue: '', install: { status: 'complete' } });
    const statePath = join(dir, MIGRATION_STATE_FILE);
    const state = createInstallState({
      statePath,
      pluginVersion: '0.2.2-alpha.3+dsh.0.2.1-rc',
      requirementsBaseline: REQUIREMENTS_BASELINE,
      now: () => '2026-11-30T00:00:00.000Z',
      probe,
    });

    const pending = migrationStateResultSchema.parse(state.status());
    assert.equal(pending.hasPendingChange, true, '只有一种旧值且无旧记录也要进入待确认');
    assert.equal(pending.complete, false);
    assert.equal(pending.requiresConfirmation, true);
    assert.deepEqual(pending.unconfirmed, ['context.includeToolResults', 'evidence.maxCumulativeModelInputBytes']);
    assert.equal(pending.dataSending.accepted, false, '资料发送基线与逐项选择分开');
    const choice = pending.choices.find((row) => row.field === 'context.includeToolResults');
    assert.equal(choice.effect, 'tool-results-readable');
    assert.equal(choice.confirmed, false);

    // 未逐项确认：接受动作不写盘。
    const refused = state.accept();
    assert.equal(refused.ok, false);
    assert.equal(refused.changed, false);
    assert.equal(refused.error, 'confirmation-required');
    assert.equal(existsSync(statePath), false, '未逐项确认不得写入接受记录');
    const partial = state.accept(['context.includeToolResults']);
    assert.equal(partial.ok, false, '只确认一项仍不得写入');
    assert.equal(existsSync(statePath), false);

    // 逐项确认后写入；重新读取与重启后都显示已接受。
    const accepted = state.accept([{ field: 'context.includeToolResults' }, 'evidence.maxCumulativeModelInputBytes']);
    assert.equal(accepted.ok, true);
    assert.equal(accepted.changed, true);
    assert.equal(accepted.state.hasPendingChange, false);
    assert.equal(accepted.state.complete, true);
    assert.equal(accepted.state.dataSending.accepted, true);
    assert.deepEqual(accepted.state.acceptedChoices, ['context.includeToolResults', 'evidence.maxCumulativeModelInputBytes']);
    assert.ok(accepted.state.choices.every((row) => row.confirmed === true));
    const rawState = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.deepEqual(rawState.acceptedChoices, ['context.includeToolResults', 'evidence.maxCumulativeModelInputBytes']);
    const restarted = createInstallState({ statePath, probe });
    const afterRestart = migrationStateResultSchema.parse(restarted.status());
    assert.equal(afterRestart.hasPendingChange, false, '重启后仍保持接受');
    assert.equal(afterRestart.requiresConfirmation, false);
    assert.ok(afterRestart.choices.every((row) => row.confirmed === true));
    assert.equal(restarted.accept().changed, false, '已接受后再次接受不写盘');

    // 部署配置只接受原资料发送范围时不解释费用／资料变化：仍待确认，页面确认后才解除。
    const configOnlyPath = join(dir, 'config-only-install-state.json');
    const configOnly = createInstallState({
      statePath: configOnlyPath,
      probe: () => ({ evidence, configValue: DATA_SENDING_BASELINE, install: { status: 'complete' } }),
    });
    const viaConfig = migrationStateResultSchema.parse(configOnly.status());
    assert.equal(viaConfig.dataSending.accepted, true);
    assert.equal(viaConfig.dataSending.acceptedVia, 'config');
    assert.equal(viaConfig.hasPendingChange, true, '资料发送同意不能替代费用／资料变化同意');
    assert.equal(viaConfig.requiresConfirmation, true);
    assert.equal(existsSync(configOnlyPath), false);

    // 设置页一次接受原资料发送范围（送审保护变化）：不额外要求基线之外的逐项确认。
    const protectionPath = join(dir, 'protection-install-state.json');
    const protection = createInstallState({
      statePath: protectionPath,
      probe: () => ({ evidence: legacyEvidenceOf({ rawUserConfig: { reviewProtection: { enabled: true } } }), configValue: '', install: { status: 'complete' } }),
    });
    const protectionPending = migrationStateResultSchema.parse(protection.status());
    assert.equal(protectionPending.hasPendingChange, true);
    assert.equal(protectionPending.requiresConfirmation, false);
    assert.deepEqual(protectionPending.unconfirmed, []);
    assert.equal(protectionPending.choices[0].scope, 'data-sending');
    const protectionAccepted = protection.accept();
    assert.equal(protectionAccepted.ok, true);
    assert.equal(protectionAccepted.changed, true);
    assert.equal(protectionAccepted.state.hasPendingChange, false);

    // 只有等效保留项时不打扰用户，也不写状态文件。
    const preservedPath = join(dir, 'preserved-install-state.json');
    const preserved = createInstallState({
      statePath: preservedPath,
      probe: () => ({ evidence: legacyEvidenceOf({ rawUserConfig: { context: { includeToolResults: true } } }), configValue: '', install: { status: 'complete' } }),
    });
    const quiet = migrationStateResultSchema.parse(preserved.status());
    assert.equal(quiet.hasPendingChange, false, '等效保留项不触发确认');
    assert.equal(quiet.choices[0].equivalent, true);
    assert.equal(preserved.accept().changed, false);
    assert.equal(existsSync(preservedPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISS-609 设置页接受：RPC 透传逐项确认；未确认拒绝，确认后即时解除待确认', () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-accept-confirm-'));
  try {
    const evidence = legacyEvidenceOf({ rawUserConfig: { context: { includeToolResults: false } } });
    const statePath = join(dir, MIGRATION_STATE_FILE);
    const installState = createInstallState({
      statePath,
      probe: () => ({ evidence, configValue: '', install: { status: 'complete' } }),
    });
    const service = makeService({
      core: { state: 'accepting', migration: { statePath, items: evidence.items } },
      config: configGate(),
      installState,
    });
    assert.equal(service.migrationState().requiresConfirmation, true);
    const refused = service.acceptDataSending();
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'confirmation-required');
    assert.equal(service.migrationState().hasPendingChange, true, '未确认时不得写入或解除');
    const accepted = service.acceptDataSending(['context.includeToolResults']);
    assert.equal(accepted.ok, true);
    assert.equal(accepted.changed, true);
    assert.equal(service.migrationState().hasPendingChange, false, '逐项确认后即时解除');
    assert.deepEqual(service.migrationState().acceptedChoices, ['context.includeToolResults']);
    assert.equal(existsSync(statePath), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISS-612 安装状态：文件读取服务状态三态独立于安装结论，只有确认不可用才带 FS_UNAVAILABLE', () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-fs-service-'));
  try {
    const statePath = join(dir, MIGRATION_STATE_FILE);
    const probe = () => ({ evidence: { present: false, items: [] }, configValue: '', install: { status: 'complete' } });
    const available = createInstallState({ statePath, probe, fileService: () => 'available' });
    const normal = available.status();
    assert.equal(normal.install.status, 'complete', '安装结论与文件服务状态分列');
    assert.deepEqual(normal.install.fileService, { status: 'available' }, '正常环境不带故障码');
    assert.deepEqual(migrationStateResultSchema.parse(normal).install.fileService, { status: 'available' });

    const unavailable = createInstallState({ statePath, probe, fileService: () => 'unavailable' });
    const broken = unavailable.status();
    assert.equal(broken.install.status, 'complete', '文件服务不可用不改变安装结论');
    assert.deepEqual(broken.install.fileService, { status: 'unavailable', code: 'FS_UNAVAILABLE' },
      '已确认不可用只带状态与失败码，不带恢复动作或组件字段');
    assert.deepEqual(migrationStateResultSchema.parse(broken).install.fileService, { status: 'unavailable', code: 'FS_UNAVAILABLE' });

    // 探测缺失、探测抛错与闭集外取值一律 unknown：不冒充可用，也不冒充已确认故障。
    for (const fileService of [undefined, () => { throw new Error('probe boom'); }, () => 'broken', 'unknown']) {
      const view = createInstallState({ statePath, probe, fileService }).status();
      assert.deepEqual(view.install.fileService, { status: 'unknown' }, '取不到文件服务状态时为未知');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移写失败：如实返回错误并保留当前状态，不伪造接受', () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-mig-fail-'));
  try {
    const statePath = join(dir, MIGRATION_STATE_FILE);
    // 以目录占位 install-state.json，使写文件失败。
    mkdirSync(statePath);
    const service = makeService({
      core: { state: 'unavailable', reason: 'host guard failed', migration: { statePath, items: [] } },
      config: { read: () => ({ ok: true, cfg: normalizeConfig(Config({})) }) },
    });
    service.install = createInstallState({
      statePath,
      probe: () => ({ evidence: { present: true, items: [{ kind: 'legacy-records', detail: 'x' }] }, configValue: '', install: { status: 'failed', reason: 'host guard failed' } }),
    });
    const result = service.acceptDataSending();
    assert.equal(result.ok, false);
    assert.equal(result.changed, false);
    assert.ok(typeof result.error === 'string' && result.error.length > 0);
    assert.equal(result.state.install.status, 'failed');
    assert.equal(result.state.dataSending.accepted, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
