// test/index-integration.test.mjs — 新入口接线：运行时、bridge 12 端点、宿主事件与迁移即时生效。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply, coreOf } from '../lib/index.js';
import { RPC_METHODS } from '../lib/bridge.js';

const ALLOW_JSON = '{"outcome":"allow","risk_level":"low","user_authorization":"medium","rationale":"The command is a read-only listing within the recorded workspace delegation."}';

function chunks(chunks) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

function allowStream() {
  return chunks([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: ALLOW_JSON },
    { type: 'usage', usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
}

function makeCtx(home) {
  const listeners = [];
  const provided = {};
  const audits = [];
  const sent = [];
  let cleanup;
  const live = new Map([['s1', { id: 's1', header: { id: 's1', cwd: 'W:/work', agentPreset: 'auto-approve' } }]]);
  const llm = {
    listProviders: () => [{ id: 'p' }],
    resolveModelInfo: async (provider, model) => ({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 100000 },
      defaultMaxTokens: 2048,
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
    }),
    listModels: () => [{ id: 'reviewer' }],
    stream: () => allowStream(),
  };
  const fs = {
    resolve: async (value, options = {}) => ({ target: value, displayPath: value, cwd: options.cwd }),
    stat: async () => ({ type: 'file', size: 0 }),
    readText: async () => '',
    readByteRange: async () => new Uint8Array(),
    lstat: async () => undefined,
    listDir: async () => [],
  };
  const services = {
    sessionQuery: {
      observeSession: async (id) => ({ header: live.get(id)?.header ?? { id }, events: [], cursor: -1 }),
      readTitleSnapshot: async (id) => ({ session: live.get(id)?.header ?? { id } }),
    },
    sessionController: { page: async () => ({ records: [], hasMore: false }) },
    permissionPresets: {
      current: (session) => (session?.header?.agentPreset === 'auto-approve' ? 'auto-approve' : undefined),
      resolve: (name) => (name === 'auto-approve' ? { sandbox: 'workspace-write', approval: 'ask' } : undefined),
      catalog: () => ['auto-approve', 'workspace-write'],
      presets: { 'auto-approve': { name: '自动审批', description: '与 workspace-write 相同' } },
      names: ['auto-approve', 'workspace-write'],
    },
    workingDirectory: { get: () => 'W:/work', ensure: async () => 'W:/work' },
    sessions: { get: (id) => live.get(id), list: () => [...live.values()] },
    approval: { request: async () => 'unavailable' },
    fs,
    llm,
  };
  const ctx = {
    logger: { warn: (line) => audits.push(line), info: () => {} },
    llm,
    fs,
    sessions: services.sessions,
    permissionPresets: services.permissionPresets,
    workingDirectory: services.workingDirectory,
    get: (name) => services[name],
    on(event, handler, options) {
      const entry = { event, handler, options };
      listeners.push(entry);
      return () => {
        const index = listeners.indexOf(entry);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    reflect: {
      provide(name, instance) {
        provided[name] = instance;
      },
    },
    effect(fn) {
      const iterator = fn();
      cleanup = async () => {
        let step = iterator.next();
        while (step.done !== true) {
          if (typeof step.value === 'function') await step.value();
          step = iterator.next();
        }
      };
      return cleanup;
    },
  };
  return { ctx, listeners, provided, audits, sent, home, cleanup: () => cleanup?.(), dispose: () => cleanup?.() };
}

function requestOf(sessionId = 's1', callId = 'c1') {
  const session = { id: sessionId, header: { id: sessionId, cwd: 'W:/work', agentPreset: 'auto-approve' } };
  return {
    agent: { session, inject: (message) => message },
    toolName: 'pwsh',
    callId,
    reason: 'escalate sandbox to workspace-write: write build output',
    signal: new AbortController().signal,
  };
}

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'afm-index-'));
}

test('入口接线：五个观众注册、bridge 服务与 12 端点、卸载幂等', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' } }, { host: { ok: true }, home });
    assert.deepEqual(env.listeners.map((entry) => entry.event), [
      'approval/request',
      'tools/pre-execute',
      'tools/result',
      'agent/created',
      'agent/disposed',
    ]);
    const service = env.provided.approveForMe;
    assert.ok(service !== undefined, 'bridge service 应注册为 approveForMe');
    assert.deepEqual(RPC_METHODS, [
      'getState', 'setSessionModel', 'modelEfforts', 'modelCatalog', 'pendingState', 'answerPending',
      'pendingSessions', 'presetCatalog', 'traceRecords', 'traceRecord', 'migrationState', 'acceptDataSending',
    ]);
    for (const method of RPC_METHODS) assert.equal(typeof service[method], 'function', `RPC ${method} 必须存在`);
    assert.ok(coreOf(env.ctx)?.runtime !== undefined);
    assert.ok(coreOf(env.ctx)?.gate === coreOf(env.ctx)?.runtime.gate);

    // agent 事件：运行时监听器可调用且不抛出。
    for (const entry of env.listeners.filter((item) => item.event.startsWith('agent/'))) {
      await entry.handler({ session: requestOf().agent.session, options: {} });
    }

    // 停用：移除全部监听，重复调用不抛。
    await env.dispose();
    await env.dispose();
    assert.equal(env.listeners.length, 0);
    assert.equal(coreOf(env.ctx)?.state, 'stopped');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('入口接线：pre-execute 写缓存后 approval/request 命中并走 W5 审查（假 LLM）', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home });
    const request = requestOf('s1', 'c-cache');
    const pre = env.listeners.find((entry) => entry.event === 'tools/pre-execute');
    const approval = env.listeners.find((entry) => entry.event === 'approval/request');
    assert.ok(pre !== undefined && approval !== undefined);
    assert.equal(await pre.handler({ name: 'pwsh', arguments: { command: 'Get-ChildItem' }, callId: 'c-cache', agent: { session: request.agent.session } }, async () => 'next'), 'next');
    const outcome = await approval.handler(request, async () => 'passthrough');
    assert.equal(outcome, 'allowed-once');
    const core = coreOf(env.ctx);
    assert.match(core.auditLog.join('\n'), /outcome=allowed-once/u);
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('迁移接受即时生效：acceptDataSending 后 takeoverGate 与 migrationState 同步解除待确认', async () => {
  const home = tempHome();
  const reviews = join(home, 'approve-for-me', 'reviews');
  mkdirSync(reviews, { recursive: true });
  writeFileSync(join(reviews, 's1.jsonl'), `${JSON.stringify({ sessionId: 's1', approvalId: 'old-1', outcome: 'allowed-once' })}\n`, 'utf8');
  const env = makeCtx(home);
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' } }, { host: { ok: true }, home });
    const core = coreOf(env.ctx);
    assert.equal(core.migration.pending, true, '旧记录应形成待确认迁移');
    assert.equal(core.takeoverGate().ok, false);
    const service = env.provided.approveForMe;
    assert.equal(service.migrationState().hasPendingChange, true, JSON.stringify(service.migrationState()));
    const accepted = service.acceptDataSending();
    assert.equal(accepted.ok, true);
    assert.equal(core.migration.pending, false, '接受后不应要求重载插件');
    assert.equal(core.takeoverGate().ok, true);
    assert.equal(service.migrationState().pending, false);
    assert.equal(service.acceptDataSending().changed, false, '再次接受幂等');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('审计出口：文件与 stderr 同写单行，敏感内容脱敏，内存环形日志保留', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  const stderrLines = [];
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' } }, { host: { ok: true }, home, stderrWrite: (line) => stderrLines.push(line) });
    const core = coreOf(env.ctx);
    assert.equal(core.auditLogPath, join(home, 'approve-for-me', 'audit.log'));
    core.runtime.audit.record({
      phase: 'decide',
      sid: 's1',
      id: 'a-audit',
      tool: 'pwsh',
      stage: 'reviewing',
      source: 'model',
      outcome: 'allowed-once',
      ms: 12,
      reason: 'password=supersecret-token',
    });
    await core.runtime.audit.flush();
    await core.auditFile.flush();
    const line = stderrLines.at(-1);
    assert.match(line, /^\[approve-for-me\] /u);
    assert.match(line, / phase=decide /u);
    assert.match(line, / tool=pwsh /u);
    assert.match(line, / source=model /u);
    assert.match(line, / outcome=allowed-once /u);
    assert.match(line, / ms=12 /u);
    assert.doesNotMatch(line, /supersecret-token/u);
    assert.match(line, /reason="\[redacted\]"/u);
    const fileText = readFileSync(core.auditLogPath, 'utf8');
    assert.equal(fileText.trimEnd(), line, '文件与 stderr 同一行审计');
    assert.equal(core.auditLog.at(-1), line, '内存环形日志保留同一行');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('会话级模型选择持久化：设置后重建入口仍读回；损坏文件按空选择降级并记录原因', async () => {
  const home = tempHome();
  const path = join(home, 'approve-for-me', 'session-models.json');
  let env = makeCtx(home);
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' } }, { host: { ok: true }, home });
    const first = env.provided.approveForMe;
    assert.deepEqual(first.setSessionModel('s1', 'p/reviewer', 'high'), { ok: true });
    assert.equal(existsSync(path), true, '选择写入插件自己的文件载体');
    await env.dispose();

    // 模拟重启：同一 home 重新 apply，必须从文件读回同一选择。
    env = makeCtx(home);
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' } }, { host: { ok: true }, home });
    const restarted = env.provided.approveForMe;
    assert.deepEqual(restarted.choiceFor('s1').choice, { kind: 'set', model: 'p/reviewer', effort: 'high' });
    await env.dispose();

    // 损坏载体：读为空选择、状态标损坏、日志记录降级，不抛错也不阻断插件加载。
    const corruptHome = tempHome();
    mkdirSync(join(corruptHome, 'approve-for-me'), { recursive: true });
    writeFileSync(join(corruptHome, 'approve-for-me', 'session-models.json'), '{not valid json', 'utf8');
    const corruptEnv = makeCtx(corruptHome);
    try {
      apply(corruptEnv.ctx, { enabled: true, reviewer: { model: 'p/reviewer' } }, { host: { ok: true }, home: corruptHome });
      const service = corruptEnv.provided.approveForMe;
      assert.equal(service.choiceFor('s1').choice, undefined, '损坏文件按空选择降级');
      const state = await service.getState('s1');
      assert.equal(state.storeCorrupt, true);
      assert.ok(corruptEnv.audits.some((line) => /损坏/.test(line)), '降级原因写入日志');
      const recovered = service.setSessionModel('s1', 'p/reviewer', 'high');
      assert.equal(recovered.ok, true, '损坏文件不阻断后续保存');
      assert.equal(typeof recovered.backupFile, 'string', '写前备份损坏载体');
      assert.deepEqual(service.choiceFor('s1').choice, { kind: 'set', model: 'p/reviewer', effort: 'high' });
    } finally {
      await corruptEnv.dispose();
      rmSync(corruptHome, { recursive: true, force: true });
    }
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});
