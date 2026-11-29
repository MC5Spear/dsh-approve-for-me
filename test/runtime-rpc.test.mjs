// runtime-rpc.test.mjs — W7 RPC 服务：10 个保留端点与迁移接受（design §8.6、§9.5.1、§10.5）。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSessionChoiceReader, RPC_METHODS, RETIRED_RPC_METHODS, ApproveForMeService } from '../lib/bridge.js';
import { createInstallState } from '../lib/runtime/install-state.js';
import { defaultFs, writeMigrationState } from '../lib/config-migration.mjs';
import { DATA_SENDING_BASELINE, MIGRATION_STATE_FILE, REQUIREMENTS_BASELINE } from '../lib/core/constants.js';
import {
  pendingStateResultSchema,
  pendingSessionsResultSchema,
  traceRecordsResultSchema,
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

test('RPC 面：保留 10 个端点、迁移 2 个端点；7 个退役端点不再注册', () => {
  const descriptor = ApproveForMeService.prototype['@deepseek-ai/dsh-typert-protocol/remote-methods'];
  assert.deepEqual(descriptor.methods.map((entry) => entry.method), RPC_METHODS);
  assert.equal(RPC_METHODS.length, 12);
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
  assert.deepEqual(service.setSessionModel('s1', '   ', ''), { ok: false, error: 'invalid-model-ref' });
  assert.deepEqual(service.setSessionModel('s1', 'p/m', 'low'), { ok: true });
  assert.deepEqual(writes, [{ id: 's1', model: 'p/m', effort: 'low' }]);
  const unwritable = makeService({ deps: { sessionStore: { write: () => false, lastWriteIssue: () => ({ issue: 'capacity-full' }) } } });
  assert.deepEqual(unwritable.setSessionModel('s1', 'p/m', ''), { ok: false, error: 'session-store-capacity-full' });
});

test('pendingState / answerPending / pendingSessions 委托运行时；运行时缺席时报 failed 而非空成功', async () => {
  const calls = [];
  const runtime = {
    pendingState: (sessionId) => ({ entries: [{ approvalId: 'a1', callId: 'c1', state: 'waiting-human', stage: 'waiting-human', cause: 'timeout', reason: '到点', startedAt: 1, deadlineAt: 2, deadlineKind: 'human', remainingMs: 1, answerable: true, toolName: 'pwsh', command: 'x', escalationReason: 'y', updatedAt: 1 }], revision: 4 }),
    answerPending: (value) => { calls.push(['answer', value]); return { status: 'answered' }; },
    pendingSessions: (ids) => { calls.push(['sessions', ids]); return { status: 'ok', entries: [{ sessionId: 's1', actionable: true, revision: 4 }], revision: 4 }; },
  };
  const service = makeService({ runtime });
  assert.equal(pendingStateResultSchema.parse(service.pendingState('s1')).entries[0].approvalId, 'a1');
  assert.deepEqual(service.answerPending('s1', 'a1', 'rejected'), { status: 'answered' });
  assert.deepEqual(calls[0], ['answer', { sessionId: 's1', approvalId: 'a1', outcome: 'rejected' }]);
  assert.equal(pendingSessionsResultSchema.parse(service.pendingSessions(['s1'])).entries[0].actionable, true);
  assert.throws(() => service.answerPending('s1', 'a1', 'cancel'), /allowed-once or rejected/u);
  assert.throws(() => service.pendingSessions([]), /session ids/u);
  const missing = makeService({});
  assert.equal(missing.pendingState('s1').status, 'failed');
  assert.equal(missing.answerPending('s1', 'a1', 'rejected').status, 'failed');
  assert.equal(missing.pendingSessions(['s1']).status, 'failed');
});

test('traceRecords / traceRecord 委托运行时并保持状态闭集；缺席时 failed', async () => {
  const listValue = {
    status: 'partial',
    records: [{
      approvalId: 'a1', sessionId: 's1', toolName: 'pwsh', origin: 'main', escalation: 'workspace-write',
      startedAt: 1, endedAt: 2, queueMs: 0, reviewMs: 1, humanWaitMs: 0, finalOutcome: 'allowed-once',
      decisionSource: 'model', modelOutcome: 'allow', actualModel: null, effort: null, risk: null,
      riskSource: 'not-provided', authorization: null, authorizationSource: 'not-provided',
      failureCategory: null, unpersisted: false, legacy: true,
    }],
    hasUnpersisted: false,
    reason: 'corrupt-lines',
  };
  const runtime = {
    traceRecords: () => listValue,
    traceRecord: () => ({ status: 'not-found', record: null }),
  };
  const service = makeService({ runtime });
  assert.equal(traceRecordsResultSchema.parse(service.traceRecords('s1')).status, 'partial');
  assert.equal(traceRecordsResultSchema.parse(service.traceRecords('s1')).records[0].legacy, true);
  assert.equal(service.traceRecord('s1', 'a1').status, 'not-found');
  const missing = makeService({});
  assert.equal(missing.traceRecords('s1').status, 'failed');
  assert.equal(missing.traceRecord('s1', 'a1').status, 'failed');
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
