// runtime-rpc.test.mjs — W7 RPC 服务：16 个当前端点（0.3.0 线没有迁移接受端点；design §10、§11.3）。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSessionChoiceReader, RPC_METHODS, RETIRED_RPC_METHODS, ApproveForMeService } from '../lib/bridge.js';
import { createSessionStore } from '../lib/session-store.js';
import { createInstallState } from '../lib/runtime/install-state.js';
import {
  pendingCommandResultSchema,
  pendingStateResultSchema,
  pendingSessionsResultSchema,
  traceRecordsResultSchema,
  traceRecordResultSchema,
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

test('RPC 面：16 个当前端点；迁移端点与 9 个退役端点不再注册', () => {
  const descriptor = ApproveForMeService.prototype['@deepseek-ai/dsh-typert-protocol/remote-methods'];
  assert.deepEqual(descriptor.methods.map((entry) => entry.method), RPC_METHODS);
  assert.equal(RPC_METHODS.length, 16);
  assert.equal(RETIRED_RPC_METHODS.length, 9);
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
  const settingsSnapshot = () => ({ value: { trigger: { presets: ['auto-approve'], unknown: 'skip' }, mode: 'rules', reviewer: { model: 'p/global' }, ui: { trace: { capture: 'full', ownView: false, turnSummary: true, legacyRow: true } } } });
  const service = makeService({
    deps: {
      sessionStore,
      resolver: { selectFor: async () => ({ provider: 'p', model: 'm', effort: 'low', layer: 'session' }) },
      settingsSnapshot,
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
  assert.equal('legacyRow' in parsed.trace, false, 'ui.trace.legacyRow 已退役，不在 getState 中下发');
  for (const retired of ['issuing', 'localFileEvidence', 'sourceMatrix', 'protection']) {
    assert.equal(retired in parsed, false, `退役字段 ${retired} 不得出现`);
  }
  // 配置读取降级：不抛错，按 configError 呈现。
  const broken = makeService({ deps: {}, config: { read: () => { throw new Error('boom'); } } });
  const degraded = await broken.getState('s1');
  assert.equal(degraded.active, false);
  assert.equal(degraded.configError, 'config-unavailable');
  // design §10.2「重新读取」的新鲜来源：读取成功时 getState 带 configEffective（服务端现算的生效配置），
  // 与 settingsSnapshot 读到的同一份值一致；降级（configError 有值）时不下发（客户端不用于核对）。
  const healthy = await service.getState('s1');
  assert.deepEqual(healthy.configEffective, settingsSnapshot().value, 'configEffective 是本次调用的生效配置');
  assert.equal(healthy.configError, undefined);
  assert.equal(Object.hasOwn(degraded, 'configEffective'), false, '降级时不带 configEffective');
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
  // 损坏选择文件备份成功时返回备份文件名与类型；备份失败保留原文件并给出稳定码。
  const backups = [];
  const recovered = makeService({
    deps: {
      sessionStore: {
        write: () => true,
        clear: () => true,
        lastBackupFile: () => 'session-models.corrupt-20250101T000000001.json',
        lastBackupKind: () => 'damaged',
      },
    },
  });
  const recoveredResult = recovered.setSessionModel('s1', 'p/m', '');
  backups.push(recoveredResult);
  assert.deepEqual(recoveredResult, { ok: true, backupFile: 'session-models.corrupt-20250101T000000001.json', backupKind: 'damaged' });
  assert.deepEqual(recovered.setSessionModel('s1', null, ''), { ok: true, backupFile: 'session-models.corrupt-20250101T000000001.json', backupKind: 'damaged' });
  const backupFailed = makeService({ deps: { sessionStore: { write: () => false, lastWriteIssue: () => ({ issue: 'backup-failed', error: '备份目录不可创建' }) } } });
  assert.deepEqual(backupFailed.setSessionModel('s1', 'p/m', ''), { ok: false, error: 'session-store-backup-failed' });
});

test('getState：五态会话选择读取与损坏/不可读回退原因及故障行通过 strict schema', async () => {
  for (const state of ['unreadable', 'corrupt', 'damaged']) {
    const storeState = state === 'damaged' ? { state, damagedKeys: ['s1', 'other'] } : { state };
    const service = makeService({
      deps: {
        sessionStore: { read: () => storeState, corrupt: () => state === 'corrupt' },
        resolver: { selectFor: async () => ({ provider: 'p', model: 'm', effort: 'low', layer: 'global' }) },
        settingsSnapshot: () => ({ value: { trigger: { presets: ['auto-approve'] }, mode: 'rules', reviewer: { model: 'p/global' }, ui: {} } }),
      },
      ctx: {
        get: (name) => (name === 'permissionPresets' ? { current: () => 'auto-approve', presets: {}, names: ['auto-approve'] } : undefined),
        sessions: { get: () => ({ id: 's1', header: { id: 's1' } }), list: () => [{ id: 's1' }] },
        llm: {},
      },
    });
    const stateView = await service.getState('s1');
    const parsed = getStateResultSchema.parse(stateView);
    assert.equal(parsed.sessionStoreState, state);
    assert.equal(parsed.sessionModel, null, '损坏/不可读时不声称有可用选择');
    assert.equal(parsed.fallbackReason, state === 'unreadable' ? 'session-choice-unreadable' : 'session-choice-damaged');
    assert.equal(parsed.modelIssues[0].scope, 'session');
    assert.match(parsed.modelIssues[0].reason, state === 'unreadable' ? /未能读取会话/u : state === 'corrupt' ? /选择文件已损坏/u : /部分会话/u);
  }
});

test('ISS-672 损坏选择文件：保存其他会话后受影响会话仍报 damaged 与重选提示，显式重选后才恢复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-iss672-'));
  try {
    const file = join(dir, 'session-models.json');
    writeFileSync(file, JSON.stringify({
      version: 1,
      entries: { A: { model: 'p/a', effort: '', updatedAt: 1 }, bad: { nope: 1 } },
    }), 'utf8');
    const sessionStore = createSessionStore({ file });
    const service = makeService({
      deps: {
        sessionStore,
        settingsSnapshot: () => ({ value: { trigger: { presets: ['auto-approve'] }, mode: 'rules', reviewer: { model: 'p/global' }, ui: {} } }),
      },
      ctx: {
        get: (name) => (name === 'permissionPresets' ? { current: () => 'auto-approve', presets: {}, names: ['auto-approve'] } : undefined),
        sessions: { get: (id) => ({ id, header: { id } }), list: () => [{ id: 'A' }, { id: 'bad' }] },
        llm: {},
      },
    });
    const saved = service.setSessionModel('B', 'p/b', '');
    assert.equal(saved.ok, true);
    assert.equal(saved.backupKind, 'damaged');
    assert.deepEqual(saved.lostSessions, ['bad'], '保存结果带出仍需重选的会话');
    const badBefore = getStateResultSchema.parse(await service.getState('bad'));
    assert.equal(badBefore.sessionStoreState, 'damaged');
    assert.equal(badBefore.fallbackReason, 'session-choice-damaged');
    assert.match(badBefore.modelIssues[0].reason, /部分会话/u, '受影响会话保留重选提示');
    // 保存其他健康会话不清除受影响会话的重选提示。
    const other = service.setSessionModel('A', 'p/a2', 'high');
    assert.equal(other.ok, true);
    assert.deepEqual(other.lostSessions, ['bad']);
    assert.equal(getStateResultSchema.parse(await service.getState('bad')).sessionStoreState, 'damaged');
    // 受影响会话被显式写入后恢复为正常选择。
    const recovered = service.setSessionModel('bad', 'p/recovered', '');
    assert.equal(recovered.ok, true);
    assert.ok(!('lostSessions' in recovered), '最后一个丢失键清除后不再带 lostSessions');
    const after = getStateResultSchema.parse(await service.getState('bad'));
    assert.equal(after.sessionStoreState, 'set');
    assert.equal(after.sessionModel, 'p/recovered');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test('ISS-612 安装状态：文件读取服务状态三态独立于安装结论，只有确认不可用才带 FS_UNAVAILABLE', () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-fs-service-'));
  try {
    const statePath = join(dir, 'install-state.json');
    const probe = () => ({ install: { status: 'complete' } });
    const available = createInstallState({ statePath, probe, fileService: () => 'available' });
    const normal = available.view();
    assert.equal(normal.status, 'complete', '安装结论与文件服务状态分列');
    assert.deepEqual(normal.fileService, { status: 'available' }, '正常环境不带故障码');

    const unavailable = createInstallState({ statePath, probe, fileService: () => 'unavailable' });
    const broken = unavailable.view();
    assert.equal(broken.status, 'complete', '文件服务不可用不改变安装结论');
    assert.deepEqual(broken.fileService, { status: 'unavailable', code: 'FS_UNAVAILABLE' },
      '已确认不可用只带状态与失败码，不带恢复动作或组件字段');

    // 探测缺失、探测抛错与闭集外取值一律 unknown：不冒充可用，也不冒充已确认故障。
    for (const fileService of [undefined, () => { throw new Error('probe boom'); }, () => 'broken', 'unknown']) {
      const view = createInstallState({ statePath, probe, fileService }).view();
      assert.deepEqual(view.fileService, { status: 'unknown' }, '取不到文件服务状态时为未知');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

