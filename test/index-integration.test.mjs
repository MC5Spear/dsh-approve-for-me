// test/index-integration.test.mjs — 新入口接线：运行时、bridge 11 端点、宿主事件；0.3.0 线没有迁移状态机。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createVolatile, updateVolatile, volatileEntries } from '@deepseek-ai/cosmokit';
import { apply, coreOf } from '../lib/index.js';
import { Config as PluginConfig } from '../lib/config.js';
import { resetResidualRegistry } from '../lib/runtime/runtime.js';
import { RPC_METHODS, ReadOnlyApproveForMeService } from '../lib/bridge.js';
import { getStateResultSchema } from '../typert.host.js';
import { attachHostPrepareCall } from './helpers/host-llm.mjs';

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

function makeCtx(home, { liveSessions = [], filesystem = true, driveTypes } = {}) {
  const listeners = [];
  const provided = {};
  const audits = [];
  const sent = [];
  /** permissionPresets.set 的调用记录（子会话覆盖时核对写入的会话与预设）。 */
  const presetWrites = [];
  let cleanup;
  // `liveSessions` 可传 id 字符串（根会话默认 header）或 `{ id, header }`（例如带 `parentSession`/`delegationDepth` 的委派子会话）。
  const makeLive = (id, header) => {
    const delegated = header?.origin === 'subagent';
    const events = delegated
      ? [
        { type: 'sandbox/mode', seq: 0, data: { mode: 'workspace-write', source: 'delegation' } },
        { type: 'approval/policy', seq: 1, data: { policy: 'never', source: 'delegation' } },
      ]
      : [];
    return {
      id,
      header,
      events,
      inheritedEventCount: 0,
      appended: [],
      append(type, data = {}) {
        const event = { type, seq: events.length, data };
        events.push(event);
        this.appended.push(event);
        return event;
      },
      isOwnSeq: (seq) => typeof seq !== 'number' || seq >= 0,
    };
  };
  const live = new Map([
    ['s1', makeLive('s1', { id: 's1', cwd: 'W:/work', agentPreset: 'auto-approve' })],
    ...liveSessions.map((entry) => (typeof entry === 'string'
      ? [entry, makeLive(entry, { id: entry, cwd: 'W:/work', agentPreset: 'auto-approve' })]
      : [entry.id, makeLive(entry.id, entry.header)])),
  ]);
  const llm = {
    listProviders: () => [{ id: 'p' }],
    // 可配置供应商目录（design §6.2）：供应商设置命名空间用于接收方代次；此替身与默认路由 p 对应。
    listConfigurableProviders: () => [{ provider: 'p', settingsNs: 'llm-pi-ai/p', nativeAuth: { env: ['P_API_KEY'], oauth: false } }],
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
  attachHostPrepareCall(llm);
  // 文件读取服务（design §4.7）：`filesystem=false` 模拟宿主没有 `ctx.fs`，此时调查工具会返回 FS_UNAVAILABLE。
  const fs = filesystem
    ? {
      resolve: async (value, options = {}) => ({ target: value, displayPath: value, cwd: options.cwd }),
      stat: async () => ({ type: 'file', size: 0 }),
      readText: async () => '',
      readByteRange: async () => new Uint8Array(),
      lstat: async () => undefined,
      listDir: async () => [],
    }
    : undefined;
  const services = {
    sessionQuery: {
      observeSession: async (id, options) => {
        const target = live.get(id);
        const events = target?.events ?? [];
        const observation = {
          header: target?.header ?? { id },
          revision: 1,
          inheritedEventCount: target?.inheritedEventCount ?? 0,
          cursor: events.length - 1,
          persistedEventCount: events.length,
          events,
          data: { readEvents: (from, toExclusive) => events.filter((event) => event.seq >= from && event.seq < toExclusive) },
          ...(options?.projectionMode === 'all' ? { projections: { cursor: -1, values: { inbox: { 'next-turn': [], 'next-step': [] } } } } : {}),
          dispose() {},
        };
        observation[Symbol.dispose] = () => {};
        return observation;
      },
      readTitleSnapshot: async (id) => ({ session: live.get(id)?.header ?? { id } }),
    },
    sessionController: { page: async () => ({ records: [], hasMore: false }) },
    permissionPresets: {
      current: (session) => (session?.header?.agentPreset === 'auto-approve' ? 'auto-approve' : undefined),
      resolve: (name) => (name === 'auto-approve' ? { sandbox: 'workspace-write', approval: 'ask' } : undefined),
      // 委派子会话覆盖（design §2.4）要经 `set` 写入等值预设并经 `permissionState` 读回；桩直接回显写入值。
      set: async (session, name) => { presetWrites.push([session?.id ?? String(session), name]); },
      permissionState: (session) => {
        let sandbox = 'workspace-write';
        let approval = 'ask';
        for (const event of session?.events ?? []) {
          if (event?.type === 'sandbox/mode' && typeof event.data?.mode === 'string') sandbox = event.data.mode;
          if (event?.type === 'approval/policy' && (event.data?.policy === 'ask' || event.data?.policy === 'never')) approval = event.data.policy;
        }
        return { sandbox, approval };
      },
      catalog: () => ['auto-approve', 'workspace-write'],
      presets: { 'auto-approve': { name: '自动审批', description: '与 workspace-write 相同' } },
      names: ['auto-approve', 'workspace-write'],
    },
    workingDirectory: { get: () => 'W:/work', ensure: async () => 'W:/work' },
    sessions: { get: (id) => live.get(id), list: () => [...live.values()] },
    approval: { request: async () => 'unavailable' },
    // 盘符表替身：测试不启动子进程。自动补读与文件工具的盘符查询都走它；工作目录 `W:` 报本机盘，相对路径照常核对。
    // 传入 `driveTypes` 时改用调用方的替身（例如带失败结局的，用来核对健康记录的接线）。
    driveTypes: driveTypes ?? { lookup: async () => ({ class: 'local', source: 'query' }), state: {} },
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
  return { ctx, listeners, provided, audits, sent, home, presetWrites, cleanup: () => cleanup?.(), dispose: () => cleanup?.() };
}

function requestOf(sessionId = 's1', callId = 'c1') {
  const session = { id: sessionId, header: { id: sessionId, cwd: 'W:/work', agentPreset: 'auto-approve' } };
  return {
    agent: { session, inject: (message) => message, inbox: { nextTurn: [], nextStep: [] } },
    toolName: 'pwsh',
    callId,
    reason: 'escalate sandbox to workspace-write: write build output',
    signal: new AbortController().signal,
  };
}

test('apply：停用撤销清扫定时器，已开始复核的删除也不得沿用旧限额', async (t) => {
  resetResidualRegistry();
  const home = tempHome();
  const dir = join(home, 'approve-for-me', 'reviews');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'ended.jsonl');
  writeFileSync(file, 'x'.repeat(10000));
  const env = makeCtx(home);
  const next = makeCtx(home);
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let now = Date.now();
  let checks = 0;
  let removed = 0;
  let stopped = false;
  const recordFs = { ...fsp, async stat(path) {
    const result = await fsp.stat(path);
    if (path.endsWith('ended.jsonl') && ++checks === 2) { entered.resolve(); await gate.promise; }
    return result;
  }, async unlink(path) { removed += 1; return fsp.unlink(path); } };
  const start = (instance, diskMaxBytes) => apply(instance.ctx, { enabled: true, ui: { trace: { diskKeepSessions: 0, diskMaxBytes } } }, {
    host: { ok: true }, home, now: () => now, recordFs, stderrWrite: () => {},
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    start(env, 8192);
    const store = coreOf(env.ctx).runtime.store;
    assert.ok((await store.sweep()).followUpMs > 0);
    now += 601000;
    checks = 0;
    const sweeping = store.sweep();
    await entered.promise;
    await env.dispose();
    stopped = true;
    start(next, 0);
    gate.resolve();
    await sweeping;
    now += 601000;
    t.mock.timers.tick(601000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await store.sweep()).reason, 'stopped');
    assert.equal(removed, 0);
    assert.equal(readFileSync(file).length, 10000);
    assert.equal((await coreOf(next.ctx).runtime.store.sweep()).reason, 'disabled');
  } finally {
    gate.resolve();
    t.mock.timers.reset();
    if (!stopped) await env.dispose();
    await next.dispose();
    resetResidualRegistry();
    rmSync(home, { recursive: true, force: true });
  }
});

for (const enabled of [false, true]) {
  test(`apply：装载枚举遵守 audit.enabled=${enabled} 和 20 字节上限`, async () => {
    const home = tempHome();
    const env = makeCtx(home);
    const lines = [];
    const get = env.ctx.get;
    let listed = false;
    env.ctx.get = (name) => name !== 'agents' ? get(name) : { list() {
      listed = true;
      return [{ session: { id: 'sub', header: { id: 'sub', origin: 'subagent', parentSession: 's1', delegationDepth: 1 } } }];
    } };
    try {
      apply(env.ctx, { mode: 'off', audit: { enabled, maxLineBytes: 20 } }, { home, host: { ok: true }, stderrWrite: (line) => lines.push(line) });
      await waitFor(() => listed, '已枚举存活子会话');
      const core = coreOf(env.ctx);
      await core.runtime.audit.flush();
      await core.auditFile.flush();
      assert.equal(lines.length, enabled ? 1 : 0);
      assert.ok(lines.every((line) => Buffer.byteLength(line) <= 20));
      assert.equal(existsSync(core.auditLogPath), enabled);
      if (enabled) assert.equal(readFileSync(core.auditLogPath, 'utf8'), `${lines[0]}\n`);
    } finally { await env.dispose(); rmSync(home, { recursive: true, force: true }); }
  });
}

for (const mode of ['uncertain', 'failed']) {
  test(`apply：初始残留记录 ${mode} 后，迟到退出和普通写入均不重放原行`, async () => {
    resetResidualRegistry();
    const home = tempHome();
    const env = makeCtx(home);
    const streams = gatedStreams([]);
    env.ctx.llm.stream = streams.stream;
    let attempts = 0;
    const recordFs = { ...fsp, async appendFile(path, data) {
      if (!String(data).includes('"status":"unconfirmed"')) return fsp.appendFile(path, data);
      attempts += 1;
      if (mode === 'failed') throw Object.assign(new Error('ENOSPC'), { bytesWritten: 0 });
      await fsp.appendFile(path, data);
      throw new Error('close failed after append');
    } };
    try {
      apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer', timeoutMs: 300 }, trigger: { presets: ['auto-approve'] } }, { home, host: { ok: true }, stderrWrite: () => {}, recordFs });
      const core = coreOf(env.ctx);
      const request = entererOf(env);
      await request('s1', 'late');
      await waitFor(() => attempts > 0 && !core.runtime.deliveryState().events.length, '初始记录交付结束');
      const failure = (await core.service.getState('s1')).delivery.failures.find((f) => f.outlet === 'record');
      assert.equal(failure.state, mode);
      assert.equal(failure.attempts, mode === 'uncertain' ? 1 : 3);
      streams.release(0);
      await waitFor(() => !core.runtime.streamConcurrency().unconfirmedStreams && !core.runtime.deliveryState().events.length, '退出记录交付结束');
      env.ctx.llm.stream = allowStream;
      assert.equal(await request('s1', 'next'), 'allowed-once');
      await core.runtime.idle();
      await core.auditFile.flush();
      const rows = readFileSync(join(home, 'approve-for-me', 'reviews', 's1.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      const recordFailures = (await core.service.getState('s1')).delivery.failures.filter((item) => item.outlet === 'record');
      assert.equal(recordFailures.length, 1, '只有初始 stream-exit-unconfirmed 的记录出口失败');
      assert.ok(recordFailures.every((item) => item.state === mode && item.attempts === (mode === 'uncertain' ? 1 : 3)));
      assert.deepEqual(core.runtime.deliveryState().failures.filter((item) => item.outlet === 'record').map((item) => item.eventKind), ['stream-exit-unconfirmed']);
      assert.equal(attempts, recordFailures.reduce((sum, item) => sum + item.attempts, 0));
      if (mode === 'uncertain') {
        const updates = rows.filter((row) => row.streamExit);
        assert.deepEqual(updates.map((row) => [row.streamExit.status, row.streamExit.slotReleased, typeof row.residualId]), [
          ['unconfirmed', false, 'string'],
          ['exited-late', true, 'string'],
        ]);
        assert.equal(updates[0].residualId, updates[1].residualId, '初始与 exited-late 更新行共用 residualId');
      } else {
        const updates = rows.filter((row) => row.streamExit);
        assert.deepEqual(updates.map((row) => [row.streamExit.status, row.streamExit.slotReleased, typeof row.residualId]), [
          ['exited-late', true, 'string'],
        ], '初始记录未写入，迟到退出行仍带 residualId');
      }
      assert.equal(globalThis[Symbol.for('approve-for-me.stream-residual-registry')].fileQueues.size, 0);
    } finally { streams.release(0); await env.dispose(); resetResidualRegistry(); rmSync(home, { recursive: true, force: true }); }
  });
}

test('apply：模型发起后宿主立即取消且没有退出路径，结算记录仍带残留更新', async () => {
  resetResidualRegistry();
  const home = tempHome();
  const env = makeCtx(home);
  const controller = new AbortController();
  env.ctx.llm.stream = () => { controller.abort(); return undefined; };
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home, stderrWrite: () => {} });
    const core = coreOf(env.ctx);
    const req = { ...requestOf(), signal: controller.signal };
    const handler = (name) => env.listeners.find((entry) => entry.event === name).handler;
    await handler('tools/pre-execute')({ name: 'pwsh', definition: { name: 'pwsh' }, arguments: { command: 'Get-ChildItem' }, callId: req.callId, agent: req.agent }, async () => 'next');
    const outcome = await handler('approval/request')(req, async () => 'passthrough');
    await waitFor(() => core.runtime.streamConcurrency().unconfirmedStreams === 1 && !core.runtime.deliveryState().events.length, '残留已登记且两出口交付完成');
    await core.runtime.idle();
    const rows = readFileSync(join(home, 'approve-for-me', 'reviews', 's1.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.map((row) => row.streamExit?.status ?? row.kind), ['review', 'settle', 'unconfirmed']);
    const residualRows = rows.filter((row) => row.streamExit);
    assert.deepEqual(residualRows.map((row) => [row.streamExit.status, row.streamExit.exitPath, row.streamExit.slotReleased, typeof row.residualId]), [
      ['unconfirmed', 'unavailable', false, 'string'],
    ]);
    assert.ok(residualRows.every((row) => row.finalOutcome === outcome));
    const residual = core.runtime.residualStreams().find((entry) => entry.residualId === residualRows[0].residualId);
    assert.equal(residual.slotReleased, true, '执行位实际归还后内存读数反映当前值');
  } finally {
    await env.dispose();
    resetResidualRegistry();
    rmSync(home, { recursive: true, force: true });
  }
});

test('apply：审计文件排空期间释放的保留位不计入停用报告', async () => {
  resetResidualRegistry();
  const home = tempHome();
  const env = makeCtx(home);
  const calls = [];
  const streams = gatedStreams(calls);
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  try {
    env.ctx.llm.stream = streams.stream;
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] } }, {
      host: { ok: true }, home, stderrWrite: () => {},
      auditFs: { ...fsp, async appendFile(...args) { await gate.promise; return fsp.appendFile(...args); } },
    });
    const core = coreOf(env.ctx);
    const pending = entererOf(env)('s1', 'return-on-flush');
    await waitFor(() => calls.length === 1, '模型流已开始');
    const flush = core.auditFile.flush;
    core.auditFile.flush = () => { entered.resolve(); return flush(); };
    const stopping = env.dispose();
    await entered.promise;
    assert.equal(core.runtime.streamConcurrency().globalReserved, 1);
    streams.release(0);
    await waitFor(() => core.runtime.streamConcurrency().globalReserved === 0, '保留位已释放');
    gate.resolve();
    await stopping;
    await pending;
    assert.equal(core.stopReport.globalReserved, 0);
    assert.deepEqual(core.stopReport.pendingReviews, []);
    assert.deepEqual(core.stopReport.reservedSlots, []);
  } finally {
    streams.release(0);
    gate.resolve();
    resetResidualRegistry();
    rmSync(home, { recursive: true, force: true });
  }
});

for (const mode of ['disabled', 'record', 'ordinary']) {
  test(`apply：${mode} 的审计与记录失败在停用和只读服务显示一致`, async () => {
    resetResidualRegistry();
    const home = tempHome();
    const env = makeCtx(home);
    const bad = makeCtx(home);
    const lines = [];
    let attempts = 0;
    env.ctx.llm.stream = () => undefined;
    try {
      apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] }, audit: { enabled: mode !== 'disabled' } }, {
        host: { ok: true }, home, stderrWrite: (line) => lines.push(line),
        recordFs: { ...fsp, async appendFile(path, data) {
          if (mode === 'record' && String(data).includes('"streamExit"')) {
            attempts += 1;
            throw Object.assign(new Error('ENOSPC'), { bytesWritten: 0 });
          }
          return fsp.appendFile(path, data);
        } },
        auditFs: { ...fsp, async appendFile(path, data) {
          if (mode !== 'ordinary') return fsp.appendFile(path, data);
          await fsp.appendFile(path, 'torn');
          throw new Error('ENOSPC');
        } },
      });
      const core = coreOf(env.ctx);
      if (mode === 'ordinary') {
        core.auditFile.write('first');
        assert.equal((await core.auditFile.flush()).ok, false);
      }
      await entererOf(env)('s1', mode);
      await waitFor(() => core.runtime.streamConcurrency().unconfirmedStreams === 1 && !core.runtime.deliveryState().events.length, '两出口交付完成');
      await core.runtime.idle();
      await core.auditFile.flush();
      const current = getStateResultSchema.parse(await core.service.getState('s1'));
      await env.dispose();
      apply(bad.ctx, { reviewer: { timeoutMs: -1 } }, { host: { ok: true }, home });
      const after = getStateResultSchema.parse(await coreOf(bad.ctx).service.getState('s1'));
      assert.deepEqual(after.delivery.failures, current.delivery.failures);
      assert.deepEqual(core.stopReport.deliveryFailures, current.delivery.failures);
      if (mode === 'disabled') {
        assert.deepEqual(lines, []);
        assert.equal(existsSync(core.auditLogPath), false);
      } else if (mode === 'record') {
        assert.equal(attempts, 3);
        const recordFailures = after.delivery.failures.filter((f) => f.outlet === 'record');
        assert.equal(recordFailures.length, 1, '只有初始 stream-exit-unconfirmed 记录事件');
        assert.ok(recordFailures.every((f) => f.state === 'failed' && f.attempts === 3));
      } else {
        assert.equal(core.stopReport.auditFile.ok, false);
        assert.ok(after.delivery.failures.some((f) => f.operation === 'append' && f.state === 'uncertain'));
        assert.match(readFileSync(core.auditLogPath, 'utf8'), /^\[approve-for-me\] .*action=stream-exit-unconfirmed/mu);
      }
    } finally {
      if (coreOf(env.ctx)?.state !== 'stopped') await env.dispose();
      await bad.dispose();
      resetResidualRegistry();
      rmSync(home, { recursive: true, force: true });
    }
  });
}

for (const mode of ['ENOSPC', 'partial', 'full']) {
  test(`apply 残留审计：${mode} 时按实际追加结果报告，配置无效仍能读取`, async () => {
    resetResidualRegistry();
    const home = tempHome();
    const env = makeCtx(home);
    const blocked = makeCtx(home);
    const resumed = makeCtx(home);
    const streams = gatedStreams([]);
    env.ctx.llm.stream = streams.stream;
    const gate = Promise.withResolvers();
    const mirrored = [];
    let attempts = 0;
    const auditFs = {
      ...fsp,
      async appendFile(...args) {
        if (mode === 'full') await gate.promise;
        return fsp.appendFile(...args);
      },
      async open(path, flags) {
        if (flags !== 'a') return fsp.open(path, flags);
        attempts += 1;
        if (mode === 'ENOSPC') throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        const handle = await fsp.open(path, flags);
        if (mode === 'full') {
          if (attempts > 1) return handle;
          return { write: async () => ({ bytesWritten: 0 }), close: () => handle.close() };
        }
        return {
          write: async (data, offset) => offset === 0 ? handle.write(data, 0, 10) : { bytesWritten: 0 },
          close: () => handle.close(),
        };
      },
    };
    try {
      apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer', timeoutMs: 300 }, trigger: { presets: ['auto-approve'] } }, {
        host: { ok: true }, home, auditFs, stderrWrite: (line) => mirrored.push(line),
      });
      const core = coreOf(env.ctx);
      if (mode === 'full') {
        for (let n = 0; n < 513; n += 1) core.auditFile.write(`ordinary-${n}`);
        assert.equal(core.auditFile.stats().dropped, 1);
      }
      assert.equal(await entererOf(env)('s1', `audit-${mode}`), 'rejected');
      await waitFor(() => mirrored.some((line) => line.includes('action=stream-exit-unconfirmed')), '审查超时后登记残留', 10000);
      apply(blocked.ctx, { reviewer: { timeoutMs: -1 } }, { host: { ok: true }, home });
      const state = async () => getStateResultSchema.parse(await coreOf(blocked.ctx).service.getState('s1'));
      assert.equal((await state()).concurrency.unconfirmedStreams, 1);
      if (mode === 'full') {
        const pending = (await state()).delivery;
        assert.ok(pending.events.some((event) => !event.auditDone && event.writingOutlets.includes('audit')));
        assert.ok(pending.fileWriters.some((writer) => writer.path === core.auditLogPath && writer.queued >= 1));
        assert.equal(attempts, 0);
        await env.dispose();
        assert.ok(core.stopReport.residualEvents.some((event) => !event.auditDone && event.writingOutlets.includes('audit')));
        assert.ok(core.stopReport.fileWriters.some((writer) => writer.path === core.auditLogPath));
        gate.resolve();
        assert.equal((await core.auditFile.flush({ waitMs: 30000 })).ok, true);
        // 放行后旧实例只完成已认领的初始审计；归还执行位不再产生第二条审计事件。
        apply(resumed.ctx, { enabled: true, reviewer: { model: 'p/reviewer', timeoutMs: 300 }, trigger: { presets: ['auto-approve'] } }, {
          host: { ok: true }, home, auditFs, stderrWrite: (line) => mirrored.push(line),
        });
      }
      await waitFor(() => core.runtime.deliveryState().events.length === 0, '交付结束');
      const delivery = (await state()).delivery;
      assert.deepEqual(delivery.failures, (await core.service.getState('s1')).delivery.failures);
      if (mode !== 'full') {
        const auditFailures = delivery.failures.filter((item) => item.outlet === 'audit');
        assert.equal(auditFailures.length, 1, '只有初始 stream-exit-unconfirmed 残留审计事件');
        assert.ok(auditFailures.every((item) => item.state === (mode === 'partial' ? 'uncertain' : 'failed')
          && item.attempts === (mode === 'partial' ? 1 : 3)));
        core.auditFile.write('after-failure');
        await env.dispose();
        assert.deepEqual(core.stopReport.deliveryFailures, delivery.failures);
      } else assert.deepEqual(delivery.failures, []);
      assert.equal(attempts, { ENOSPC: 3, partial: 1, full: 2 }[mode]);
      const lines = readFileSync(core.auditLogPath, 'utf8').split('\n');
      assert.ok(lines.includes(mode === 'full' ? 'ordinary-511' : 'after-failure'));
      assert.equal(lines.filter((line) => line.includes('action=stream-exit-unconfirmed')).length, mode === 'full' ? 1 : 0);
      assert.equal(mirrored.filter((line) => line.includes('action=stream-exit-unconfirmed')).length, 1);
    } finally {
      gate.resolve();
      if (coreOf(env.ctx)?.state !== 'stopped') await env.dispose();
      streams.release(0);
      await blocked.dispose();
      await resumed.dispose();
      resetResidualRegistry();
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test('审计轮转持续失败：已达上限的文件不再增长，普通与残留审计分别报告失败且审批不受影响；改名恢复后轮转成功并继续写入', async () => {
  resetResidualRegistry();
  const home = tempHome();
  const env = makeCtx(home);
  const blocked = makeCtx(home);
  const streams = gatedStreams([]);
  env.ctx.llm.stream = streams.stream;
  const mirrored = [];
  let renameWorks = false;
  let renameCalls = 0;
  const auditFs = {
    ...fsp,
    async rename(from, to) {
      renameCalls += 1;
      if (!renameWorks) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' });
      return fsp.rename(from, to);
    },
  };
  try {
    // 预置恰好 2 MiB 的审计文件：下一条审计行（普通或残留）追加前必须轮转（design §8.2）。
    mkdirSync(join(home, 'approve-for-me'), { recursive: true });
    const auditPath = join(home, 'approve-for-me', 'audit.log');
    writeFileSync(auditPath, `${'x'.repeat(4095)}\n`.repeat(512), 'utf8');
    assert.equal(statSync(auditPath).size, 2 * 1024 * 1024);
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer', timeoutMs: 300 }, trigger: { presets: ['auto-approve'] } }, {
      host: { ok: true }, home, auditFs, stderrWrite: (line) => mirrored.push(line),
    });
    const core = coreOf(env.ctx);
    assert.equal(await entererOf(env)('s1', 'audit-rotate-fail'), 'rejected', '审计文件故障不改变审批结果');
    await waitFor(() => mirrored.some((line) => line.includes('action=stream-exit-unconfirmed')), '审查超时后登记残留', 10000);
    await waitFor(() => core.runtime.deliveryState().events.length === 0, '交付结束');
    await core.auditFile.flush();
    assert.equal(statSync(auditPath).size, 2 * 1024 * 1024, '已达上限的文件在轮转失败期间不再增长');
    assert.deepEqual(readdirSync(join(home, 'approve-for-me')).filter((name) => name.startsWith('audit.log')), ['audit.log'], '没有轮转文件，也没有堆积暂存文件');
    assert.equal(core.auditFile.stats().written, 0);
    assert.ok(core.auditFile.stats().stopped >= 1, '普通审计行因轮转未完成而停止追加');
    assert.equal(core.auditFile.stats().rotationFailed, renameCalls, '每次改名失败都是一次确认未执行的轮转');
    apply(blocked.ctx, { reviewer: { timeoutMs: -1 } }, { host: { ok: true }, home });
    const state = getStateResultSchema.parse(await coreOf(blocked.ctx).service.getState('s1'));
    const failures = state.delivery.failures;
    // 残留审计：保留事件编号与出口 audit，轮转未完成即停止、未调用确认追加，attempts 如实为 0，
    // 登记表按 stopped 直接标 failed、不重新派发同一行（design §8.5）。
    const residual = failures.filter((item) => item.outlet === 'audit');
    assert.equal(residual.length, 1, JSON.stringify(failures));
    assert.ok(residual.every((item) => item.eventId && item.residualId));
    assert.ok(residual.every((item) => item.state === 'failed' && item.attempts === 0));
    assert.ok(residual.every((item) => /audit append stopped: rotation not completed/.test(item.lastError)));
    assert.deepEqual(core.runtime.deliveryState().failures.filter((item) => item.outlet === 'audit').map((item) => item.eventKind),
      ['stream-exit-unconfirmed']);
    // 普通审计：轮转失败与停止追加分别按 rotate/append 进入摘要，没有 eventId/residualId（design §8.2）。
    const fileFailures = failures.filter((item) => item.outlet === 'audit-file');
    assert.deepEqual(fileFailures.map((item) => [item.operation, item.state, item.eventId, item.residualId]), [['rotate', 'failed', '', ''], ['append', 'failed', '', '']]);
    assert.equal(fileFailures[0].path, auditPath);
    assert.equal(fileFailures[1].attempts, 0, '停止的普通行没有调用追加，不把未执行尝试写成已发生');
    assert.match(fileFailures[1].lastError, /audit append stopped: rotation not completed/);
    assert.equal(readFileSync(auditPath, 'utf8').includes('action=stream-exit-unconfirmed'), false, '被停止的残留审计行没有写进文件');
    assert.equal(mirrored.filter((line) => line.includes('action=stream-exit-unconfirmed')).length, 1, 'stderr 镜像不受影响');
    // 改名恢复：退避按写出行数计（故障期间三次失败后退避 32 行），退避结束后的下一条普通审计追加前轮转成功，
    // 原有 2 MiB 完整保留为 .1，rotate 失败撤销、append 失败保留；退避期间的行同样按停止报告。
    renameWorks = true;
    let recovered = -1;
    for (let index = 0; index < 64 && core.auditFile.stats().rotated === 0; index += 1) {
      recovered = index;
      core.auditFile.write(`after-recovery-${index}`);
      await core.auditFile.flush();
    }
    assert.equal(core.auditFile.stats().rotated, 1, '退避结束后轮转成功');
    assert.equal(core.auditFile.stats().written, 1, '触发轮转的那一行写入新文件');
    assert.deepEqual(await core.auditFile.flush(), { ok: false, queued: 0, writing: 0 }, '成功的后续行不抹掉先前的追加失败');
    assert.equal(statSync(`${auditPath}.1`).size, 2 * 1024 * 1024, '原有内容完整保留为 .1');
    assert.equal(readFileSync(auditPath, 'utf8'), `after-recovery-${recovered}\n`);
    assert.deepEqual(core.auditFile.deliverySnapshot().failures.map((item) => item.operation), ['append']);
    const after = getStateResultSchema.parse(await core.service.getState('s1'));
    assert.deepEqual(after.delivery.failures.map((item) => [item.outlet, item.operation ?? 'audit', item.state]),
      [['audit', 'audit', 'failed'], ['audit-file', 'append', 'failed']],
      '恢复后只撤销 rotate 失败；残留审计失败与普通追加失败保留');
    await env.dispose();
    assert.equal(core.stopReport.auditFile.ok, false);
    assert.ok(env.audits.some((line) => /停用：.*审计文件未正常落盘/u.test(line)),
      '普通审计停止且队列已排空时，停用摘要仍由 auditFile.ok=false 触发告警');
    assert.deepEqual(core.stopReport.deliveryFailures, after.delivery.failures, '停用报告列出同一份失败摘要');
  } finally {
    if (coreOf(env.ctx)?.state !== 'stopped') await env.dispose();
    streams.release(0);
    await blocked.dispose();
    resetResidualRegistry();
    rmSync(home, { recursive: true, force: true });
  }
});

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'afm-index-'));
}

/** 走真实入口造一次被接管的申请：先经 tools/pre-execute 写动作缓存，再交 approval/request。 */
function entererOf(env) {
  const pre = env.listeners.find((entry) => entry.event === 'tools/pre-execute');
  const approval = env.listeners.find((entry) => entry.event === 'approval/request');
  return async (sessionId, callId, command = 'Get-ChildItem') => {
    const request = requestOf(sessionId, callId);
    await pre.handler({ name: 'pwsh', definition: { name: 'pwsh' }, arguments: { command }, callId, agent: { session: request.agent.session } }, async () => 'next');
    return approval.handler(request, async () => 'passthrough');
  };
}

/**
 * 计数模型调用，并让每次调用停在测试控制的闸门上：用来占住在途执行位，直到测试主动放行。
 * @param {string[]} calls - 每次调用的 `provider/model` 记账。
 */
function gatedStreams(calls) {
  /** @type {Array<() => void>} */
  const gates = [];
  return {
    stream: (options) => {
      calls.push(`${options.provider}/${options.model}`);
      const index = calls.length - 1;
      const gate = new Promise((resolve) => {
        gates[index] = resolve;
      });
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'block-start', index: 0, blockType: 'text' };
          await gate;
          yield { type: 'text-delta', index: 0, text: ALLOW_JSON };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
    release: (index) => gates[index]?.(),
  };
}

for (const language of ['zh', 'en']) {
  test(`审查模型收到的人工审批说明随申请会话和当前设置变化 (${language})`, async () => {
    const home = tempHome();
    const header = { id: 'sub', cwd: 'W:/work', agentPreset: 'auto-approve', parentSession: 's1', delegationDepth: 1, origin: 'subagent' };
    const env = makeCtx(home, { liveSessions: [{ id: 'sub', header }] });
    const config = { enabled: true, reviewer: { model: 'p/reviewer' }, language: { agent: language }, fallback: 'ask', ui: { humanCardDuringReview: true } };
    const prompts = [];
    env.ctx.llm.stream = ({ system }) => { prompts.push(system); return allowStream(); };
    try {
      apply(env.ctx, config, { host: { ok: true }, home, stderrWrite: () => {} });
      const listener = (event) => env.listeners.find(entry => entry.event === event).handler;
      listener('subagent/start')({ id: 'sub', parentSessionId: 's1' });
      const check = async (id, during, after) => {
        const request = requestOf(id, `request-${prompts.length}`);
        request.agent.session = env.ctx.sessions.get(id);
        await listener('tools/pre-execute')({ name: 'pwsh', definition: { name: 'pwsh' }, arguments: { command: 'Get-ChildItem' }, callId: request.callId, agent: request.agent }, async () => 'next');
        const count = prompts.length;
        assert.equal(await listener('approval/request')(request, async () => 'host'), 'allowed-once');
        assert.equal(prompts.length, count + 1);
        const system = prompts.at(-1);
        assert.equal(system.includes(language === 'zh' ? '人工可同时作答' : 'Human and automatic review can run in parallel'), during);
        assert.equal(system.includes(language === 'zh' ? '可按设置转人工' : 'human fallback is configured'), after);
        if (!after) assert.match(system, /未允许时不转人工|There is no human fallback/u);
        assert.doesNotMatch(system, /拒绝或交给人工决定|deny or hand it to a human/u);
      };
      await check('s1', true, true);
      await check('sub', false, false);
      config.ui.humanCardDuringReview = false;
      await check('s1', false, true);
      config.ui.humanCardDuringReview = true;
      config.fallback = 'reject';
      await check('s1', true, false);
    } finally {
      await env.cleanup();
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test('同一步只重算已登记项：首次关闭后恢复父子说明，再关闭无重复，停用撤销登记', async () => {
  const home = tempHome();
  const header = { id: 'sub', agentPreset: 'auto-approve', parentSession: 's1', delegationDepth: 1, origin: 'subagent' };
  const env = makeCtx(home, { liveSessions: [{ id: 'sub', header }] });
  const providers = new Map();
  env.ctx.systemPrompt = { context(provider) {
    providers.set(provider.name, provider);
    return () => providers.delete(provider.name);
  } };
  const config = { enabled: true, mode: 'rules', trigger: { presets: ['auto-approve'], subagents: 'review' } };
  try {
    apply(env.ctx, config, { host: { ok: true }, home, stderrWrite: () => {} });
    const listener = event => env.listeners.find(entry => entry.event === event).handler;
    listener('subagent/start')({ id: 'sub', parentSessionId: 's1' });
    const mode = value => { config.mode = value; listener('loader/volatile-update')([['mode']]); };
    mode('off');
    const accepted = async id => {
      const session = env.ctx.sessions.get(id);
      const contexts = [...providers.values()].map(({ name, text }) => ({ name, text: text({ session }) }));
      if (id === 'sub') contexts.push({ name: 'subagent:delegation', text: 'host never' });
      const assembly = { contexts, sections: [], variables: {} };
      const result = await listener('system-prompt/assemble')(assembly, { session }, async () => assembly);
      return () => result.contexts.map(row => providers.get(row.name)?.text({ session }) ?? row.text).filter(Boolean);
    };
    const root = await accepted('s1');
    const child = await accepted('sub');
    const rootOff = root();
    const childOff = child();
    assert.equal(rootOff.length, 1, '设置关闭时父代理仍看到当前适用条件与上级列表');
    assert.match(rootOff[0], /"sub": effective policy ask, handled by DSH's configured approval answerer/u);
    assert.equal(childOff.length, 3, '子会话看到状态句、父侧说明与当前委派句');
    assert.match(childOff[0], /host's configured approval answerer/u);
    assert.match(childOff[2], /approval answerer decides/u);
    mode('rules');
    assert.equal(root().length, 1);
    assert.match(root()[0], /"sub": effective policy ask, handled by independent approve-for-me review/u);
    assert.equal(child().length, 3);
    assert.match(child()[0], /independent approve-for-me review/u);
    assert.match(child()[2], /resubmit the same operation once/u);
    const policy = async approval => {
      env.ctx.permissionPresets.permissionState = () => ({ sandbox: 'workspace-write', approval });
      await coreOf(env.ctx).gate.onSessionEventForPresets(env.ctx.sessions.get('sub'), { type: 'approval/policy', data: { policy: approval } });
    };
    await policy('never');
    assert.equal(child().length, 2, '有效审批 never 时状态句为空被滤掉，只留父侧说明与宿主原文');
    assert.equal(child()[1], 'host never', '有效审批 never 透传宿主原文');
    assert.match(child()[0], /^Where escalation is available/u);
    assert.match(root()[0], /"sub": effective policy never; the host does not permit escalation requests/u);
    await policy('ask');
    assert.equal(child().length, 3);
    assert.match(child()[0], /independent approve-for-me review/u);
    assert.match(child()[2], /resubmit the same operation once/u);
    assert.match(root()[0], /"sub": effective policy ask, handled by independent approve-for-me review/u);
    mode('off');
    assert.equal(root().length, 1);
    assert.match(root()[0], /"sub": effective policy ask, handled by DSH's configured approval answerer/u);
    assert.match(child()[0], /host's configured approval answerer/u);
  } finally {
    await env.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
  assert.equal(providers.size, 0);
});

test('动态提供者登记缺口：systemPrompt.context 不可用或部分登记时按现有日志记录，不把装配瀑布替换当成动态提供者已生效', async () => {
  const home = tempHome();
  const envs = [];
  try {
    const missing = makeCtx(home);
    envs.push(missing);
    apply(missing.ctx, { enabled: true, mode: 'rules', trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home, stderrWrite: () => {} });
    assert.equal(missing.audits.some((line) => /无法登记委派说明动态提供者/u.test(line) && /systemPrompt\.context/u.test(line)), true, '服务缺失时记录缺口');
    await missing.cleanup();
    envs.splice(envs.indexOf(missing), 1);

    const noContext = makeCtx(home);
    envs.push(noContext);
    noContext.ctx.systemPrompt = {};
    apply(noContext.ctx, { enabled: true, mode: 'rules', trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home, stderrWrite: () => {} });
    assert.equal(noContext.audits.some((line) => /无法登记委派说明动态提供者/u.test(line) && /systemPrompt\.context/u.test(line)), true, '没有 context 方法时同样记录');
    await noContext.cleanup();
    envs.splice(envs.indexOf(noContext), 1);

    const partial = makeCtx(home);
    envs.push(partial);
    partial.ctx.systemPrompt = {
      context(provider) {
        if (provider.name === 'approve-for-me:delegation-guidance') throw new Error('scope unavailable');
        return () => {};
      },
    };
    apply(partial.ctx, { enabled: true, mode: 'rules', trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home, stderrWrite: () => {} });
    assert.equal(partial.audits.some((line) => /无法登记委派说明动态提供者 approve-for-me:delegation-guidance/u.test(line)), true, '单个登记失败记录具体项');
    assert.equal(partial.audits.some((line) => /委派说明动态提供者仅登记 2\/3/u.test(line)), true, '部分登记时记录未登记缺口');
    await partial.cleanup();
    envs.splice(envs.indexOf(partial), 1);
  } finally {
    for (const env of envs) await env.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test('入口接线：装配 waterfall 读取归一后的当前配置并追加根侧委派说明', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  try {
    const config = PluginConfig({ enabled: true, trigger: { presets: ['auto-approve'] } });
    apply(env.ctx, config, { host: { ok: true }, home });
    const assemble = env.listeners.find((entry) => entry.event === 'system-prompt/assemble');
    assert.equal(assemble.options?.global, true, '装配监听器须跨作用域接收子会话装配');
    const session = { id: 's1', header: { id: 's1', cwd: 'W:/work', agentPreset: 'auto-approve' } };
    const assembly = { sections: [], contexts: [{ name: 'approval:policy', order: 115, text: 'x' }], variables: {} };
    const result = await assemble.handler(assembly, { session }, async () => assembly);
    assert.ok(result.contexts.some((item) => item.name === 'approve-for-me:delegation-guidance'), '根侧说明进入装配');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('入口接线：委派子会话经 subagent/start 覆盖后，以子会话身份走装配 waterfall——替换宿主固定委派句并补状态句（design §2.8、§5.1）', async () => {
  const home = tempHome();
  const subHeader = { id: 'sub', cwd: 'W:/work', agentPreset: 'auto-approve', parentSession: 's1', delegationDepth: 1, origin: 'subagent' };
  const env = makeCtx(home, { liveSessions: [{ id: 'sub', header: subHeader }] });
  try {
    const config = PluginConfig({ enabled: true, trigger: { presets: ['auto-approve'] } });
    apply(env.ctx, config, { host: { ok: true }, home });
    const assemble = env.listeners.find((entry) => entry.event === 'system-prompt/assemble');
    const subagentStart = env.listeners.find((entry) => entry.event === 'subagent/start');
    assert.equal(assemble.options?.global, true, '装配监听器须跨作用域接收子会话装配');
    // 先经 subagent/start 登记覆盖：此时子会话已存在且可写，根为 s1、预设 auto-approve 在名单内。
    subagentStart.handler({ id: 'sub', parentSessionId: 's1' }, { id: 's1', session: { id: 's1', header: { id: 's1', cwd: 'W:/work', agentPreset: 'auto-approve' } } });
    const core = coreOf(env.ctx);
    assert.equal(core.gate.promptStateOf('sub')?.managed, true, 'subagent/start 后子会话由插件管理状态句');
    assert.deepEqual(env.presetWrites, [['sub', 'auto-approve']], '覆盖经 permissionPresets.set 写入等值预设');
    // 以子会话身份走装配：宿主固定句 `subagent:delegation` 在场，`approval:policy` 在场。
    const session = { id: 'sub', header: subHeader };
    const assembly = {
      sections: [],
      contexts: [
        { name: 'subagent:delegation', order: 120, text: '需要审批的操作会被自动拒绝。' },
        { name: 'approval:policy', order: 115, text: 'x' },
      ],
      variables: {},
    };
    const result = await assemble.handler(assembly, { session }, async () => assembly);
    const names = result.contexts.map((item) => item.name);
    assert.equal(names.includes('subagent:delegation'), false, '宿主固定委派句被替换');
    const delegation = result.contexts.find((item) => item.name === 'approve-for-me:delegation');
    assert.ok(delegation, '插件委派说明接管固定句的位置');
    assert.equal(delegation.order, 120, '沿用固定句的 order');
    assert.equal(/approval answerer decides/u.test(delegation.text), true, '委派说明写明由本会话的审批应答者决定');
    assert.equal(/sandbox_permissions/u.test(delegation.text), true, '委派说明给出升权重送的操作方式');
    assert.equal(/rejected automatically|automatically rejected/u.test(delegation.text), false, '不再声称升权会被自动拒绝');
    const status = result.contexts.find((item) => item.name === 'approve-for-me:status');
    assert.ok(status, '状态句进入子会话装配');
    assert.equal(/independent approve-for-me review/u.test(status.text), true, 'covered 状态句写明由独立审查作答');
    assert.equal(result.contexts.indexOf(status), result.contexts.indexOf(result.contexts.find((item) => item.name === 'approval:policy')) + 1, '状态句紧跟 approval:policy');
    assert.equal(names.includes('approve-for-me:delegation-guidance'), true, '子会话自身非官方 auto 也可见父侧适用条件');
    assert.match(result.contexts.find((item) => item.name === 'approve-for-me:delegation-guidance').text, /^Where escalation is available/u);
    // 调用方对象不被原地改写。
    assert.equal(assembly.contexts[0].name, 'subagent:delegation', '宿主装配对象保持原样');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('入口接线：接件与审批监听器注册、bridge 服务与 15 端点、卸载幂等', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' } }, { host: { ok: true }, home });
    assert.deepEqual(env.listeners.map((entry) => entry.event), [
      'connection/request',
      'session/event',
      'session/disposed',
      'agent/created',
      'approval/request',
      'tools/pre-execute',
      'tools/result',
      'tools/post-execute',
      'tools/result',
      'tools/ptc-dispatch-log',
      'session/event',
      'session/disposed',
      'agent/created',
      'subagent/start',
      'subagent/end',
      'llm/adapters-updated',
      'llm/models-updated',
      'settings/document-updated',
      'app-boot/config-reload',
      'credentials/reference-updated',
      'credentials/record-updated',
      'system-prompt/assemble',
      'agent/disposed',
      'session/event',
      'loader/volatile-update',
      'internal/config',
      'internal/config',
      'session/event',
      'session/disposed',
      'agent/disposed',
      'tools/result',
      'tools/execute',
      'user-questions/request',
      'connection/request',
    ]);
    const service = env.provided.approveForMe;
    assert.ok(service !== undefined, 'bridge service 应注册为 approveForMe');
    assert.deepEqual(RPC_METHODS, [
      'getState', 'setSessionModel', 'modelEfforts', 'modelCatalog', 'pendingState', 'pendingCommand', 'answerPending',
      'pendingSessions', 'presetCatalog', 'presetRepairState', 'presetRepairPreview', 'presetRepairConfirm',
      'presetRepairCancel', 'traceRecords', 'traceRecord',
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

test('入口接线：盘符类型查询的健康记录器经审查入口累计、经 getState 下发（design §10.2）——连续两次审查的查询失败后才算持续不可用', async () => {
  const home = tempHome();
  // 盘符表替身带上失败结局：审查入口在每次审查结束时读它的 state 上报给插件级的记录器。
  const failing = { lookup: async () => ({ class: 'unknown', source: 'unavailable' }), state: { status: 'timeout' } };
  const env = makeCtx(home, { driveTypes: failing });
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' } }, { host: { ok: true }, home });
    const service = env.provided.approveForMe;
    const healthOf = async () => getStateResultSchema.parse(await service.getState('s1')).driveTypes;
    assert.deepEqual(await healthOf(), { unavailable: false, failures: 0, reason: null, timeoutMs: 3000 }, '还没有审查：没有失败记录');
    const enter = entererOf(env);
    assert.equal(await enter('s1', 'c-health-1'), 'allowed-once');
    assert.deepEqual(await healthOf(), { unavailable: false, failures: 1, reason: 'timeout', timeoutMs: 3000 }, '一次失败：记下原因，还不算持续不可用');
    assert.equal(await enter('s1', 'c-health-2'), 'allowed-once');
    assert.deepEqual(await healthOf(), { unavailable: true, failures: 2, reason: 'timeout', timeoutMs: 3000 }, '连续第二次失败：设置页经 getState 读到持续不可用');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-601 入口接线：loader/volatile-update 只在磁盘保留键变化时刷新保留参数（并安排延迟清扫）；无关键与异常载荷不触发', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  try {
    // 启动时两个维度都关闭：存储按 0/0 运行、不安排清扫。配置对象由测试持有：改它的字段即模拟宿主对 volatile 引用的原地更新。
    const config = { enabled: true, reviewer: { model: 'p/reviewer' }, ui: { trace: { diskKeepSessions: 0, diskMaxBytes: 0 } } };
    apply(env.ctx, config, { host: { ok: true }, home });
    const runtime = coreOf(env.ctx).runtime;
    const volatile = env.listeners.find((entry) => entry.event === 'loader/volatile-update');
    assert.ok(volatile !== undefined, '登记 loader/volatile-update 监听');
    assert.notEqual(volatile.options?.prepend, true, '不前插：设置保存没有先后顺序要求');
    await runtime.store.init();
    assert.equal(runtime.store.stats().keepSessions, 0);
    assert.equal(runtime.store.stats().maxDiskBytes, 0);
    // 设置页先把 diskMaxBytes 改为非零，但事件只带保留键之外的键：入口不转发保留参数，存储不得得知新值
    // （其余键在下次请求进入或读取时现读）。并发容量键只唤醒调度器、不碰保留参数（ISS-614），同样不得刷新。
    // 去掉路径过滤这里就会变红。
    config.ui.trace.diskMaxBytes = 4096;
    await volatile.handler([['reviewer', 'model']]);
    await volatile.handler([['ui', 'trace', 'capture'], ['concurrency', 'max']]);
    assert.equal(runtime.store.stats().maxDiskBytes, 0, '非保留键不刷新保留参数');
    // 保留键的事件：入口转发给运行时，保留参数按当前配置刷新。
    await volatile.handler([['ui', 'trace', 'diskMaxBytes']]);
    assert.equal(runtime.store.stats().maxDiskBytes, 4096, '保留参数已按当前配置刷新');
    // 同一保存里同时带无关键与保留键照样触发；载荷形态异常时不抛错、不改动。
    config.ui.trace.diskKeepSessions = 3;
    await volatile.handler([['reviewer', 'model'], ['ui', 'trace', 'diskKeepSessions']]);
    assert.equal(runtime.store.stats().keepSessions, 3);
    await volatile.handler(undefined);
    await volatile.handler('ui.trace.diskKeepSessions');
    assert.equal(runtime.store.stats().keepSessions, 3);
    assert.equal(runtime.store.stats().maxDiskBytes, 4096);
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-614 入口接线：设置页放宽全局 concurrency.max 后 loader/volatile-update 唤醒旧排队项；收紧不抢占在途审查', async () => {
  const home = tempHome();
  const env = makeCtx(home, { liveSessions: ['s2'] });
  try {
    const calls = [];
    const streams = gatedStreams(calls);
    env.ctx.llm.stream = streams.stream;
    const config = {
      enabled: true,
      reviewer: { model: 'p/reviewer' },
      trigger: { presets: ['auto-approve'] },
      concurrency: { max: 1, perSession: 4, queueTimeoutMs: 20000, queueMax: 4 },
    };
    apply(env.ctx, config, { host: { ok: true }, home });
    const runtime = coreOf(env.ctx).runtime;
    const volatile = env.listeners.find((entry) => entry.event === 'loader/volatile-update');
    const enter = entererOf(env);
    const first = enter('s1', 'c-max-1');
    await waitFor(() => calls.length === 1, '第一个请求占住唯一的全局执行位');
    const second = enter('s2', 'c-max-2');
    await waitFor(() => runtime.scheduler.stats().queued === 1, '第二个请求因全局上限排队');
    assert.equal(runtime.scheduler.stats().running, 1);
    // 设置页放宽全局上限：只派发 volatile 事件——不加入新请求，也不释放原来的执行位。
    config.concurrency.max = 2;
    await volatile.handler([['concurrency', 'max']]);
    await waitFor(() => calls.length === 2, '放宽后旧排队项在排队时限内自行开始审查');
    assert.equal(runtime.scheduler.stats().running, 2, '两个执行位都在用');
    assert.equal(runtime.scheduler.stats().queued, 0);
    // 收紧容量不抢占在途审查：调用不被中断，执行位计数不回退，也不追加调用。
    config.concurrency.max = 1;
    await volatile.handler([['concurrency', 'max']]);
    assert.equal(runtime.scheduler.stats().running, 2, '收紧后已在途的两个审查继续占用执行位');
    assert.equal(runtime.scheduler.stats().queued, 0);
    assert.equal(calls.length, 2, '收紧不产生新调用');
    streams.release(0);
    streams.release(1);
    assert.equal(await first, 'allowed-once');
    assert.equal(await second, 'allowed-once');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-614 入口接线：放宽 concurrency.perSession 后同会话的旧排队项被唤醒，不需要新请求或释放原占位', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  try {
    const calls = [];
    const streams = gatedStreams(calls);
    env.ctx.llm.stream = streams.stream;
    const config = {
      enabled: true,
      reviewer: { model: 'p/reviewer' },
      trigger: { presets: ['auto-approve'] },
      concurrency: { max: 4, perSession: 1, queueTimeoutMs: 20000, queueMax: 4 },
    };
    apply(env.ctx, config, { host: { ok: true }, home });
    const runtime = coreOf(env.ctx).runtime;
    const volatile = env.listeners.find((entry) => entry.event === 'loader/volatile-update');
    const enter = entererOf(env);
    const first = enter('s1', 'c-ps-1');
    await waitFor(() => calls.length === 1, '第一个请求占住本会话的执行位');
    const second = enter('s1', 'c-ps-2');
    await waitFor(() => runtime.scheduler.stats().queued === 1, '同会话的第二个请求因 perSession 排队');
    config.concurrency.perSession = 2;
    await volatile.handler([['concurrency', 'perSession']]);
    await waitFor(() => calls.length === 2, '放宽 perSession 后同会话的旧排队项自行开始审查');
    assert.equal(runtime.scheduler.stats().runningBySession.s1, 2, '同会话两个执行位都在用');
    streams.release(0);
    streams.release(1);
    assert.equal(await first, 'allowed-once');
    assert.equal(await second, 'allowed-once');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-614 入口接线：放宽 concurrency.models 路由容量（嵌套路径事件）同样唤醒旧排队项', async () => {
  const home = tempHome();
  const env = makeCtx(home, { liveSessions: ['s2'] });
  try {
    const calls = [];
    const streams = gatedStreams(calls);
    env.ctx.llm.stream = streams.stream;
    const config = {
      enabled: true,
      reviewer: { model: 'p/reviewer' },
      trigger: { presets: ['auto-approve'] },
      concurrency: { max: 4, perSession: 4, models: [{ provider: 'p', model: 'reviewer', max: 1 }], queueTimeoutMs: 20000, queueMax: 4 },
    };
    apply(env.ctx, config, { host: { ok: true }, home });
    const runtime = coreOf(env.ctx).runtime;
    const volatile = env.listeners.find((entry) => entry.event === 'loader/volatile-update');
    const enter = entererOf(env);
    const first = enter('s1', 'c-model-1');
    await waitFor(() => calls.length === 1, '第一个请求占住 p/reviewer 路由的唯一执行位');
    const second = enter('s2', 'c-model-2');
    await waitFor(() => runtime.scheduler.stats().queued === 1, '第二个请求因路由上限排队');
    config.concurrency.models = [{ provider: 'p', model: 'reviewer', max: 2 }];
    // 宿主可能只报模型表某一行的字段路径：嵌套形态同样要唤醒。
    await volatile.handler([['concurrency', 'models', 0, 'max']]);
    await waitFor(() => calls.length === 2, '放宽路由容量后旧排队项自行开始审查');
    assert.equal(runtime.scheduler.stats().runningByRoute['p/reviewer'], 2, '路由两个执行位都在用');
    streams.release(0);
    streams.release(1);
    assert.equal(await first, 'allowed-once');
    assert.equal(await second, 'allowed-once');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-632 入口接线：旧版合写模型并发行（model="供应商/模型"）升级后仍装载并注册路由上限', async () => {
  const home = tempHome();
  const env = makeCtx(home, { liveSessions: ['s1'] });
  try {
    apply(env.ctx, {
      enabled: true,
      reviewer: { model: 'p/reviewer' },
      trigger: { presets: ['auto-approve'] },
      concurrency: { max: 2, perSession: 1, models: [{ model: 'p/reviewer', max: 0 }], queueMax: 8, queueTimeoutMs: 30000 },
    }, { host: { ok: true }, home });
    const runtime = coreOf(env.ctx).runtime;
    assert.deepEqual(runtime.scheduler.stats().limits.models, { 'p/reviewer': 0 }, '旧行按首个 / 拆成 provider/model，max=0 保留');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-632 入口接线：配置无效不接管时在 stderr 留下可定位原因；夹带用户文本的错误不复制到终端', async () => {
  const original = process.stderr.write;
  let captured = '';
  process.stderr.write = (chunk, ...rest) => {
    captured += String(chunk);
    return original.call(process.stderr, chunk, ...rest);
  };
  const homes = [];
  try {
    // 旧版合写行拆不出 provider：终端给出可信的字段路径。
    const legacy = makeCtx(tempHome(), { liveSessions: ['s1'] });
    homes.push(legacy.home);
    apply(legacy.ctx, { enabled: true, concurrency: { models: [{ model: 'glm-5.3', max: 1 }] } }, { host: { ok: true }, home: legacy.home });
    assert.equal(coreOf(legacy.ctx).state, 'unavailable');
    assert.match(captured, /approve-for-me: 配置无效，不接管审批：concurrency\.models\[0\]\.provider 必须是非空字符串/u);
    await legacy.dispose();
    // 夹带用户文本的错误（重复预设含换行与伪造前缀）：终端只写一行固定提示、不出现原文；
    // 宿主日志与终端使用相同的安全说明。
    const mark = 'SECRET-MARK\napprove-for-me: forged line';
    const injected = makeCtx(tempHome(), { liveSessions: ['s1'] });
    homes.push(injected.home);
    captured = '';
    apply(injected.ctx, { enabled: true, trigger: { presets: [mark, mark] } }, { host: { ok: true }, home: injected.home });
    assert.equal(coreOf(injected.ctx).state, 'unavailable');
    const lines = captured.replace(/\n$/u, '').split('\n');
    assert.equal(lines.length, 1, '终端只写一行，换行不能伪造第二条提示');
    assert.equal(lines[0], 'approve-for-me: 配置无效，不接管审批：trigger.presets[1] 存在重复条目');
    assert.equal(captured.includes('SECRET-MARK'), false, '不复制用户文本');
    assert.equal(captured.includes('forged'), false, '不复制用户文本');
    assert.deepEqual(injected.audits, lines);
    assert.equal(JSON.stringify(await injected.provided.approveForMe.getState('s1')).includes('SECRET-MARK'), false);
    await injected.dispose();
  } finally {
    process.stderr.write = original;
    for (const home of homes) rmSync(home, { recursive: true, force: true });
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
    assert.equal(await pre.handler({ name: 'pwsh', definition: { name: 'pwsh' }, arguments: { command: 'Get-ChildItem' }, callId: 'c-cache', agent: { session: request.agent.session } }, async () => 'next'), 'next');
    const outcome = await approval.handler(request, async () => 'passthrough');
    assert.equal(outcome, 'allowed-once');
    const core = coreOf(env.ctx);
    // 结果交宿主不等记录写入（ISS-639）；审计出口本来就是异步写出（design §8.2），最终结果行仍必须写出。
    await waitFor(() => /outcome=allowed-once/u.test(core.auditLog.join('\n')), 'decide 审计行写出');
    assert.match(core.auditLog.join('\n'), /outcome=allowed-once/u);
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('通知语言：设置页把 language.agent 改成 zh 后（宿主原地更新 volatile 引用并派发 loader/volatile-update，插件不重启），下一次申请的通知即改用中文', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  try {
    // 与宿主装载相同的配置形态：经 schemastery 解析，语言字段是 volatile 引用。
    const config = PluginConfig({ enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] } });
    apply(env.ctx, config, { host: { ok: true }, home });
    const pre = env.listeners.find((entry) => entry.event === 'tools/pre-execute');
    const approval = env.listeners.find((entry) => entry.event === 'approval/request');
    const volatile = env.listeners.find((entry) => entry.event === 'loader/volatile-update');
    const injected = [];
    const enter = async (callId) => {
      const request = requestOf('s1', callId);
      request.agent.inject = (message) => {
        injected.push(message.content[0].text);
        return message;
      };
      await pre.handler({ name: 'pwsh', definition: { name: 'pwsh' }, arguments: { command: 'Get-ChildItem' }, callId, agent: { session: request.agent.session } }, async () => 'next');
      return approval.handler(request, async () => 'passthrough');
    };
    // 没有设置语言时是默认档 en（requirements §6.1）。通知在结算后异步注入，等它送达再核对。
    assert.equal(await enter('c-lang-default'), 'allowed-once');
    await waitFor(() => injected.length === 1, '默认档通知注入');
    assert.match(injected[0], /^\[auto-approve\] Approved for this call: pwsh \(requested workspace-write\)\. You can proceed\./u, '默认档通知是英文');
    const entry = volatileEntries(config).find((item) => item.path.join('.') === 'language.agent');
    assert.ok(entry !== undefined, 'language.agent 是 volatile 字段');
    updateVolatile(entry.ref, createVolatile('zh'));
    await volatile.handler([['language', 'agent']]);
    assert.equal(await enter('c-lang-zh'), 'allowed-once');
    await waitFor(() => injected.length === 2, '中文通知注入');
    assert.match(injected[1], /^\[自动审批\] 本次已允许：pwsh（请求 workspace-write）。可以继续执行。/u, '设置保存后的下一次申请即用中文');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

/** 等一个事件循环轮次，直到条件成立（测试专用）。 */
async function waitFor(predicate, label, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('ISS-591 入口接线：排队期间改会话模型只作用于后续请求；已排队请求的调用、限流与记录都是进入时绑定的路由', async () => {
  const home = tempHome();
  const env = makeCtx(home, { liveSessions: ['s2'] });
  try {
    const calls = [];
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const llm = env.ctx.llm;
    llm.listProviders = () => [{ id: 'p' }, { id: 'q' }];
    llm.stream = (options) => {
      calls.push(`${options.provider}/${options.model}`);
      if (calls.length === 1) {
        // 第一个请求占住唯一的执行位，直到测试放行。
        return { async *[Symbol.asyncIterator]() { yield { type: 'block-start', index: 0, blockType: 'text' }; await firstGate; yield { type: 'text-delta', index: 0, text: ALLOW_JSON }; yield { type: 'finish', reason: { kind: 'stop' } }; } };
      }
      return allowStream();
    };
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/global' }, trigger: { presets: ['auto-approve'] }, concurrency: { max: 1, queueTimeoutMs: 10000, queueMax: 4 } }, { host: { ok: true }, home });
    const core = coreOf(env.ctx);
    const service = env.provided.approveForMe;
    const pre = env.listeners.find((entry) => entry.event === 'tools/pre-execute');
    const approval = env.listeners.find((entry) => entry.event === 'approval/request');
    const enter = async (sessionId, callId) => {
      const request = requestOf(sessionId, callId);
      await pre.handler({ name: 'pwsh', definition: { name: 'pwsh' }, arguments: { command: 'Get-ChildItem' }, callId, agent: { session: request.agent.session } }, async () => 'next');
      return approval.handler(request, async () => 'passthrough');
    };
    // 两个会话都选了 q/chosen；全局默认 p/global 只在没有会话选择时参与。
    assert.equal(service.setSessionModel('s1', 'q/chosen', 'low').ok, true);
    assert.equal(service.setSessionModel('s2', 'q/chosen', 'low').ok, true);
    const first = enter('s1', 'c-q1');
    await waitFor(() => calls.length === 1, '第一个请求发起模型调用');
    const second = enter('s2', 'c-q2');
    await waitFor(() => core.runtime.pendingState('s2').entries.some((entry) => entry.stage === 'queued'), '第二个请求进入排队');
    // 排队期间改 s2 的会话模型：已绑定的第二个请求不受影响。
    assert.equal(service.setSessionModel('s2', 'p/other', 'low').ok, true);
    releaseFirst();
    assert.equal(await first, 'allowed-once');
    assert.equal(await second, 'allowed-once');
    assert.deepEqual(calls, ['q/chosen', 'q/chosen'], '排队的第二个请求仍按进入时绑定的 q/chosen 调用，不是排队期间改成的 p/other');
    const queued = (await service.traceRecords('s2')).records[0];
    const detail = await service.traceRecord('s2', queued.approvalId);
    assert.equal(detail.record.requestedProvider, 'q');
    assert.equal(detail.record.requestedModel, 'chosen');
    assert.equal(detail.record.actualProvider, 'q', '记录的 actual 与调用、限流同源');
    assert.equal(detail.record.actualModel, 'chosen');
    assert.equal(detail.record.routeLayer, 'session');
    // 后续请求才使用新选择。
    assert.equal(await enter('s2', 'c-q3'), 'allowed-once');
    assert.equal(calls[2], 'p/other');
    const later = (await service.traceRecords('s2')).records.at(-1);
    assert.ok(later, '第三个请求的记录存在');
    const laterDetail = await service.traceRecord('s2', later.approvalId);
    assert.equal(laterDetail.record.callId, 'c-q3');
    assert.equal(laterDetail.record.actualModel, 'other');
    assert.equal(laterDetail.record.routeLayer, 'session');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('入口接线：设置文档事件只在插件自身命名空间变化时判为接收方变化', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  try {
    const calls = [];
    const llm = env.ctx.llm;
    const originalPrepare = llm.prepareCall;
    let armGate = null;
    let pendingOwnGate = null;
    let emptyFirstOwn = false;
    const makePrepareGate = () => {
      let enter;
      let release;
      const entered = new Promise((resolve) => { enter = resolve; });
      const wait = new Promise((resolve) => { release = resolve; });
      return { entered, wait, arm: () => enter(), release: () => release() };
    };
    llm.stream = (options) => {
      calls.push(`${options.provider}/${options.model}`);
      if (emptyFirstOwn) {
        emptyFirstOwn = false;
        armGate = pendingOwnGate;
        return (async function* emptyReply() { yield { type: 'finish', reason: { kind: 'stop' } }; })();
      }
      return allowStream();
    };
    llm.prepareCall = async (...args) => {
      if (armGate !== null) {
        const gate = armGate;
        armGate = null;
        gate.arm();
        await gate.wait;
      }
      return originalPrepare(...args);
    };
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/global' }, trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home });
    const pre = env.listeners.find((entry) => entry.event === 'tools/pre-execute');
    const approval = env.listeners.find((entry) => entry.event === 'approval/request');
    const settingsUpdated = env.listeners.find((entry) => entry.event === 'settings/document-updated');
    const enter = async (callId) => {
      const request = requestOf('s1', callId);
      await pre.handler({ name: 'pwsh', definition: { name: 'pwsh' }, arguments: { command: 'Get-ChildItem' }, callId, agent: { session: request.agent.session } }, async () => 'next');
      return approval.handler(request, async () => 'passthrough');
    };
    // 其他命名空间的设置事件不影响在途审查的接收方绑定。
    const runGated = async (callId, fire) => {
      emptyFirstOwn = true;
      armGate = null;
      const gate = makePrepareGate();
      pendingOwnGate = gate;
      const promise = enter(callId);
      await gate.entered;
      fire();
      gate.release();
      return promise;
    };
    const unrelated = await runGated('c-other-settings', () => settingsUpdated.handler('some-other-plugin', 1));
    assert.equal(unrelated, 'allowed-once', '其他命名空间设置更新不使本次审查失败');
    assert.equal(calls.length, 2, '空回复后按原路由重试一次');
    // 本插件自己的设置（界面语言、记录档位、时限）按进入时快照生效，不改变在途接收方（需求 5.3、7.4）。
    const beforeOwn = calls.length;
    const own = await runGated('c-own-settings', () => settingsUpdated.handler('approve-for-me', 2));
    assert.equal(own, 'allowed-once', '本插件配置变化不影响在途审查');
    assert.equal(calls.length, beforeOwn + 2, '重试请求照常按原路由发送');
    // 被使用供应商的设置命名空间变化才改变接收方：同一模型同一路由，但实际服务绑定可能已变。
    const beforeProvider = calls.length;
    const provider = await runGated('c-provider-settings', () => settingsUpdated.handler('llm-pi-ai/p', 3));
    assert.equal(provider, 'rejected', '供应商设置变化按接收方变化拒绝');
    assert.equal(calls.length, beforeProvider + 1, '第一次尝试后不再发起重试请求');
    const providerRow = (await env.provided.approveForMe.traceRecords('s1')).records.at(-1);
    const providerDetail = await env.provided.approveForMe.traceRecord('s1', providerRow.approvalId);
    assert.equal(providerDetail.record.failureCode, 'receiver-changed', '记录具体失败码');
    // Web 登录/设备凭据记录与模型路由无关；该路由自己的凭据记录变化才改变接收方。
    const credentialUpdated = env.listeners.find((entry) => entry.event === 'credentials/record-updated');
    const beforeLogin = calls.length;
    const browserLogin = await runGated('c-browser-login', () => credentialUpdated.handler('client-connection/browser-session'));
    assert.equal(browserLogin, 'allowed-once', '新增 Web 登录记录不中断在途审查');
    assert.equal(calls.length, beforeLogin + 2);
    const beforeCredential = calls.length;
    const providerCredential = await runGated('c-provider-credential', () => credentialUpdated.handler('llm-pi-ai/p'));
    assert.equal(providerCredential, 'rejected', '该路由凭据记录变化按接收方变化拒绝');
    assert.equal(calls.length, beforeCredential + 1);
    const credentialRow = (await env.provided.approveForMe.traceRecords('s1')).records.at(-1);
    const credentialDetail = await env.provided.approveForMe.traceRecord('s1', credentialRow.approvalId);
    assert.equal(credentialDetail.record.failureCode, 'receiver-changed');
    // 环境凭据引用按供应商归属：其他引用的变化不中断在途审查；该路由认证读取的引用变化才停。
    const referenceUpdated = env.listeners.find((entry) => entry.event === 'credentials/reference-updated');
    const beforeUnrelatedRef = calls.length;
    const unrelatedRef = await runGated('c-unrelated-ref', () => referenceUpdated.handler('OTHER_API_KEY'));
    assert.equal(unrelatedRef, 'allowed-once', '其他供应商/无关凭据引用变化不中断在途审查');
    assert.equal(calls.length, beforeUnrelatedRef + 2, '无关引用变化后仍按原路由重试');
    const beforeProviderRef = calls.length;
    const providerRef = await runGated('c-provider-ref', () => referenceUpdated.handler('P_API_KEY'));
    assert.equal(providerRef, 'rejected', '该路由认证读取的引用变化按接收方变化拒绝');
    assert.equal(calls.length, beforeProviderRef + 1, '第一次尝试后不再发起重试请求');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-591 入口接线：会话选择进入时不可用时，快照保留回退前 requested 与回退原因；记录 actual 取实际调用', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/global' }, trigger: { presets: ['auto-approve'] }, concurrency: { max: 1, queueTimeoutMs: 10000 } }, { host: { ok: true }, home });
    const core = coreOf(env.ctx);
    const service = env.provided.approveForMe;
    // 会话选择指向目录里不存在的 q/missing：进入时校验失败，回退全局 p/global。
    assert.equal(service.setSessionModel('s1', 'q/missing', 'high').ok, true);
    const pre = env.listeners.find((entry) => entry.event === 'tools/pre-execute');
    const approval = env.listeners.find((entry) => entry.event === 'approval/request');
    const request = requestOf('s1', 'c-fallback');
    await pre.handler({ name: 'pwsh', definition: { name: 'pwsh' }, arguments: { command: 'Get-ChildItem' }, callId: 'c-fallback', agent: { session: request.agent.session } }, async () => 'next');
    assert.equal(await approval.handler(request, async () => 'passthrough'), 'allowed-once');
    await core.runtime.idle();
    const row = (await service.traceRecords('s1')).records[0];
    const detail = await service.traceRecord('s1', row.approvalId);
    assert.equal(detail.record.requestedProvider, 'q', 'requested 记回退前的会话选择');
    assert.equal(detail.record.requestedModel, 'missing');
    assert.equal(detail.record.actualProvider, 'p', 'actual 取实际调用');
    assert.equal(detail.record.actualModel, 'global');
    assert.equal(detail.record.routeLayer, 'global');
    assert.equal(detail.record.fallbackReason, 'session:unknown-provider');
    assert.equal(detail.record.effort, 'none', '未指定强度时不代选 low，记录保持未指定（自动）');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-612 入口接线：已启用插件在宿主缺少文件读取服务时带出 FS_UNAVAILABLE 影响；正常环境为 available', async () => {
  const homes = [tempHome(), tempHome()];
  const withFs = makeCtx(homes[0]);
  const withoutFs = makeCtx(homes[1], { filesystem: false });
  try {
    const config = { enabled: true, reviewer: { model: 'p/reviewer' } };
    apply(withFs.ctx, config, { host: { ok: true }, home: homes[0] });
    apply(withoutFs.ctx, config, { host: { ok: true }, home: homes[1] });
    const normal = await withFs.provided.approveForMe.getState('s1');
    assert.equal(normal.install.status, 'complete');
    assert.deepEqual(normal.install.fileService, { status: 'available' }, '正常环境不提示文件服务故障');
    const broken = await withoutFs.provided.approveForMe.getState('s1');
    assert.equal(broken.install.status, 'complete', '文件服务缺失不把安装写成未完成');
    assert.deepEqual(broken.install.fileService, { status: 'unavailable', code: 'FS_UNAVAILABLE' },
      '已确认不可用时带出与调查工具失败码同源的 FS_UNAVAILABLE');
    assert.equal(broken.install.fileService.action, undefined, '不提供没有验证过的恢复动作');
    assert.equal(broken.install.fileService.component, undefined, '不把文件服务故障写成缺组件');
  } finally {
    await withFs.dispose();
    await withoutFs.dispose();
    for (const home of homes) rmSync(home, { recursive: true, force: true });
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
      assert.deepEqual(service.choiceFor('s1').choice, { kind: 'unreadable', state: 'corrupt' }, '损坏文件按选择不可读降级');
      const state = await service.getState('s1');
      assert.equal(state.storeCorrupt, true);
      assert.equal(state.sessionStoreState, 'corrupt');
      assert.equal(state.fallbackReason, 'session-choice-damaged');
      assert.ok(state.modelIssues.some((issue) => issue.scope === 'session'
        && issue.reason === '会话模型选择文件已损坏。下次保存会先备份该文件；原有选择需要重新设置。'), '控件故障行说明整文件损坏');
      assert.ok(corruptEnv.audits.some((line) => /损坏/.test(line)), '降级原因写入日志');
      const recovered = service.setSessionModel('s1', 'p/reviewer', 'high');
      assert.equal(recovered.ok, true, '损坏文件不阻断后续保存');
      assert.equal(typeof recovered.backupFile, 'string', '写前备份损坏载体');
      assert.equal(recovered.backupKind, 'corrupt');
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

test('ISS-593 入口接线：agent/disposed 先清 gate 缓存，再释放记录内存视图；列表与详情从磁盘读取', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home });
    const core = coreOf(env.ctx);
    const service = env.provided.approveForMe;
    const pre = env.listeners.find((entry) => entry.event === 'tools/pre-execute');
    const approval = env.listeners.find((entry) => entry.event === 'approval/request');
    const disposed = env.listeners.find((entry) => entry.event === 'agent/disposed');
    assert.ok(pre !== undefined && approval !== undefined && disposed !== undefined);
    const request = requestOf('s1', 'c-dispose');
    await pre.handler({ name: 'pwsh', definition: { name: 'pwsh' }, arguments: { command: 'Get-ChildItem' }, callId: 'c-dispose', agent: { session: request.agent.session } }, async () => 'next');
    assert.equal(await approval.handler(request, async () => 'passthrough'), 'allowed-once');
    await core.runtime.idle();
    assert.equal(core.runtime.store.stats().sessions, 1, '审批记录写入后登记项驻留内存');
    // 再登记一个旁路缓存：事件路径仍须先调用 gate 的清理，而不是只做存储释放。
    await pre.handler({ name: 'pwsh', definition: { name: 'pwsh' }, arguments: { command: 'Get-ChildItem' }, callId: 'c-after-dispose', agent: { session: request.agent.session } }, async () => 'next');
    assert.ok(core.gate.cache.size > 0, '事件前存在 gate 缓存的会话登记');
    disposed.handler({ agent: { session: request.agent.session } });
    assert.equal(core.gate.cache.size, 0, '运行时先调用 gate.onAgentDisposed');
    assert.equal(core.runtime.store.stats().sessions, 0, '随后转发 store.release；无后续写入也释放');
    // 释放只清内存视图：列表与详情仍从磁盘重放同一审批。
    const listed = await service.traceRecords('s1');
    assert.equal(listed.status, 'ok');
    assert.equal(listed.records.length, 1);
    assert.equal(listed.records[0].unpersisted, false);
    const detail = await service.traceRecord('s1', listed.records[0].approvalId);
    assert.equal(detail.status, 'ok');
    assert.equal(detail.record.modelOutcome, 'allow');
    await core.runtime.idle();
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-593 入口接线：有未持久化行时 agent/disposed 只登记待释放，不清掉唯一副本', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  const failingFs = {
    ...fsp,
    appendFile: async (path, data, options) => {
      if (String(path).includes('approve-for-me')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return fsp.appendFile(path, data, options);
    },
  };
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home, recordFs: failingFs });
    const core = coreOf(env.ctx);
    const service = env.provided.approveForMe;
    const pre = env.listeners.find((entry) => entry.event === 'tools/pre-execute');
    const approval = env.listeners.find((entry) => entry.event === 'approval/request');
    const disposed = env.listeners.find((entry) => entry.event === 'agent/disposed');
    const request = requestOf('s1', 'c-unpersisted');
    await pre.handler({ name: 'pwsh', definition: { name: 'pwsh' }, arguments: { command: 'Get-ChildItem' }, callId: 'c-unpersisted', agent: { session: request.agent.session } }, async () => 'next');
    assert.equal(await approval.handler(request, async () => 'passthrough'), 'allowed-once');
    await core.runtime.idle();
    assert.equal(core.runtime.store.stats().sessions, 1);
    assert.equal(core.runtime.store.hasUnpersisted('s1'), true);
    disposed.handler({ agent: { session: request.agent.session } });
    assert.equal(core.runtime.store.stats().sessions, 1, '未持久化行不能被释放');
    assert.equal(core.runtime.store.hasUnpersisted('s1'), true);
    const listed = await service.traceRecords('s1');
    assert.equal(listed.status, 'ok');
    assert.equal(listed.hasUnpersisted, true);
    assert.equal(listed.records.length, 1);
    assert.equal(listed.records[0].unpersisted, true);
    const detail = await service.traceRecord('s1', listed.records[0].approvalId);
    assert.equal(detail.record.persisted, false, '详情仍如实标未持久化');
    await core.runtime.idle();
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-616 入口接线：模型目录解析挂起时请求按审查预算到点结算，目录读取收到中止信号，不启动模型调用', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  const signals = [];
  let streamCalls = 0;
  // 宿主目录读取永不返回：生产 resolveRoute 把运行时给的信号原样透传到这里。
  env.ctx.llm.resolveModelInfo = (provider, model, signal) => { signals.push(signal); return new Promise(() => {}); };
  env.ctx.llm.stream = () => { streamCalls += 1; return allowStream(); };
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer', timeoutMs: 150 }, trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home });
    const core = coreOf(env.ctx);
    const startedAt = Date.now();
    // 有界等待：解析挂起而运行时没有约束时，用例应失败而不是永久卡住。
    const outcome = await Promise.race([entererOf(env)('s1', 'c-route-hang'), new Promise((resolve) => setTimeout(() => resolve('probe-timeout'), 3000))]);
    const elapsed = Date.now() - startedAt;
    assert.notEqual(outcome, 'probe-timeout', '请求没有无限等待目录解析');
    assert.equal(outcome, 'rejected', '按默认 fallback=reject 结束');
    assert.ok(elapsed >= 140 && elapsed < 1500, `请求在审查预算附近结算（实际 ${elapsed}ms），不等目录解析`);
    assert.equal(signals.length, 1, '同一请求只解析一次目录，到点后不重发');
    assert.equal(signals[0]?.aborted, true, '到点时中止传给宿主目录读取的信号');
    assert.equal(streamCalls, 0, '没有启动任何模型调用');
    const listed = await core.runtime.traceRecords('s1');
    assert.equal(listed.records[0].finalOutcome, 'rejected');
    assert.equal(listed.records[0].decisionSource, 'timeout');
    assert.equal(listed.records[0].failureCategory, 'assemble-timeout', '入队前耗尽按装配环节超时归类');
    const detail = await core.runtime.traceRecord('s1', listed.records[0].approvalId);
    assert.ok(!detail.record.stages.some((entry) => entry.stage === 'queued'), '请求没有进过队列');
    assert.equal(core.runtime.pendingState('s1').entries.length, 0, '没有留下排队卡片');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-621 入口接线：停用时记录写入迟到完成——有限时间内返回、报告不标丢失，审计文件报告随停用结果交出', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  let releaseWrite;
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  const delayedFs = {
    ...fsp,
    appendFile: async (path, data, options) => {
      if (String(path).includes('approve-for-me')) await writeGate;
      return fsp.appendFile(path, data, options);
    },
  };
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home, recordFs: delayedFs });
    const core = coreOf(env.ctx);
    assert.equal(await entererOf(env)('s1', 'c-late-write'), 'allowed-once', '结算后的短等待到期即应答，记录写入仍在途');
    assert.equal(core.runtime.store.hasUnpersisted('s1'), true, '写入未完成前如实标未持久化');
    // 写入在停用等待期间迟到完成：停用不丢弃它，也不为它无限等待。
    setTimeout(releaseWrite, 150);
    const startedAt = Date.now();
    await env.dispose();
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 5000, `停用在写入完成后即返回（实际 ${elapsed}ms）`);
    const report = core.stopReport;
    assert.equal(core.state, 'stopped');
    assert.equal(report.drained, true, '登记工作在期限内排空');
    assert.equal(report.pendingExtras, 0);
    assert.equal(report.ok, true);
    assert.equal(report.unpersisted, 0, '迟到完成的写入没有丢失');
    assert.equal(report.auditFlushed, true);
    assert.equal(report.auditQueued, 0);
    assert.deepEqual(report.auditFile, { ok: true, queued: 0, writing: 0 }, '审计文件落盘结果与在途行随停用报告交出');
    assert.deepEqual(report.residuals, []);
    assert.deepEqual(report.reservedSlots, [], '停用报告单列路由保留位，未占用时为空');
    assert.deepEqual(report.pendingReviews, [], '停用报告单列仍持保留位的待决审查');
    assert.deepEqual(report.residualEvents, [], '停用报告列出在途残留交付事件');
    assert.deepEqual(report.deliveryFailures, [], '停用报告列出有界交付失败/不确定摘要');
    assert.equal(report.failureOverflowed, 0);
    assert.deepEqual(report.fileWriters, [], '停用交出文件写队列未空闲项');
    assert.equal(report.unconfirmedStreams, 0);
    assert.ok(!env.audits.some((line) => /未持久化记录 [1-9]|未写出审计行 [1-9]/u.test(line)), '没有丢失时不告警');
    const reviewsDir = join(home, 'approve-for-me', 'reviews');
    const [name] = readdirSync(reviewsDir).filter((item) => item.endsWith('.jsonl'));
    assert.ok(name !== undefined, '会话记录文件已建立');
    const text = readFileSync(join(reviewsDir, name), 'utf8');
    assert.equal(text.trimEnd().split('\n').length, 2, '审查行与结算行都已落盘');
  } finally {
    releaseWrite();
    rmSync(home, { recursive: true, force: true });
  }
});

test('v8 入口接线：停用报告交出登记表预留位、待决审查、交付事件/失败摘要与文件写队列快照；读后不清除', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  // 进程级登记表跨用例保留：先清空，停用报告里只有本用例制造的读数。
  resetResidualRegistry();
  const calls = [];
  const streams = gatedStreams(calls);
  try {
    env.ctx.llm.stream = streams.stream;
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home });
    const core = coreOf(env.ctx);
    const runtime = core.runtime;
    // 经真实入口让一次审查停在模型流上（已越过模型发起点）：停用时它在途的路由位同步转存为登记表保留位，
    // 待决审查仍在等任务返回；保留位不计未确认数，也不产生残留交付事件。
    const pending = entererOf(env)('s1', 'c-v8-stop');
    await waitFor(() => calls.length === 1, '审查发起模型调用后停在流上');
    await env.dispose();
    const report = core.stopReport;
    assert.equal(core.state, 'stopped');
    assert.equal(report.unconfirmedStreams, 0, '保留位不计入未确认数');
    assert.equal(report.reservedSlots.length, 1, '停用报告从登记表交出路由保留位');
    assert.equal(report.reservedSlots[0].provider, 'p');
    assert.equal(report.reservedSlots[0].model, 'reviewer');
    assert.equal(report.reservedSlots[0].count, 1);
    assert.ok(Number.isSafeInteger(report.reservedSlots[0].admittedCap) && report.reservedSlots[0].admittedCap > 0, '保留位带取得路由位时该路由的有效上限');
    assert.equal(report.reservedSlots[0].reservations[0].sessionId, 's1', '逐笔保留位带会话，清扫保护按会话查');
    assert.equal(report.pendingReviews.length, 1, '停用报告单列仍持保留位的待决审查');
    const review = report.pendingReviews[0];
    assert.equal(review.status, 'reserved');
    assert.equal(review.sessionId, 's1');
    assert.equal(typeof review.reservationId, 'string');
    assert.equal(typeof review.callKey, 'string');
    assert.equal(review.route?.provider, 'p');
    assert.equal(review.route?.model, 'reviewer');
    assert.equal(review.residualId, null, '待决审查不是未确认残留');
    assert.deepEqual(report.residualEvents, [], '没有残留时交付事件为空');
    assert.deepEqual(report.deliveryFailures, [], '没有出口失败时失败摘要为空');
    assert.equal(report.failureOverflowed, 0);
    assert.deepEqual(report.fileWriters, [], '停用交出文件写队列未空闲项');
    // 停用报告是停用返回时的快照副本：读后不清除，登记表读数仍在，供重新启用的实例扣除准入。
    const after = runtime.streamConcurrency();
    assert.equal(after.reservedSlots[0]?.count, 1);
    assert.equal(after.pendingReviews.length, 1);
    const snapshot = globalThis[Symbol.for('approve-for-me.stream-residual-registry')].snapshot();
    assert.equal(snapshot.globalReserved, 1);
    const blocked = makeCtx(home);
    apply(blocked.ctx, { reviewer: { timeoutMs: -1 } }, { host: { ok: true }, home });
    const readOnly = coreOf(blocked.ctx).service;
    const occupied = getStateResultSchema.parse(await readOnly.getState('s1'));
    assert.equal(occupied.concurrency.globalReserved, 1);
    assert.equal(occupied.concurrency.reservedSlots[0].count, 1);
    assert.equal(occupied.concurrency.running, 1);
    assert.equal(snapshot.pendingReviews.length, 1);
    // 停用把在途审批按 plugin-stopped 结算为 rejected（审查任务未返回，记 review-stream-pending，三层占用由
    // 登记表保留位持有）；之后放行模型流，旧任务确认退出只释放保留位，不登记残留、不改写已结算的审批。
    assert.equal(await pending, 'rejected');
    streams.release(0);
    await waitFor(() => runtime.streamConcurrency().reservedSlots.length === 0, '确认退出后释放保留位');
    assert.equal(runtime.streamConcurrency().unconfirmedStreams, 0, '确认退出不产生残留');
    assert.equal((await readOnly.getState('s1')).concurrency.globalReserved, 0);
    await blocked.dispose();
  } finally {
    streams.release(0);
    rmSync(home, { recursive: true, force: true });
    resetResidualRegistry();
  }
});

test('v13 顶层 disposer：在 lifecycle.stop 的第一个 await 之前同步转存在途路由位，不等停用钩子与在途审查', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  let releaseHook = () => {};
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home });
    const core = coreOf(env.ctx);
    const runtime = core.runtime;
    // 运行时的幂等转存入口 `reserveInFlightRouteSlotsSync` 由运行时提供；这里用 spy 记录调用时序，只核对顶层 disposer
    // 的同步段，不依赖转存内部实现。挂起的停用钩子让旧实例停在 `lifecycle.stop` 内，模拟 Cordis `fiber.dispose()`
    // 已清 `uid`、新实例可能立即重新启用的窗口（design §7.4「停用时转存的保留位与三层扣除」）。
    const order = [];
    const hookGate = new Promise((resolve) => { releaseHook = resolve; });
    let hookEntered;
    const entered = new Promise((resolve) => { hookEntered = resolve; });
    runtime.reserveInFlightRouteSlotsSync = () => { order.push('reserve'); };
    const lifecycle = core.lifecycle;
    const originalStop = lifecycle.stop.bind(lifecycle);
    lifecycle.stop = (reason) => {
      order.push('lifecycle-stop');
      return originalStop(reason);
    };
    lifecycle.onStop(async () => {
      order.push('stop-hook-entered');
      hookEntered();
      await hookGate;
      order.push('stop-hook-released');
    });
    const disposing = env.dispose();
    // `env.dispose()` 返回时同步段已结束：转存已经发生一次，且早于 `lifecycle.stop` 被调用（它的第一个 `await` 更晚）。
    assert.deepEqual(order, ['reserve', 'lifecycle-stop'], '转存在 lifecycle.stop 之前的同一同步段完成');
    await entered;
    assert.deepEqual(order, ['reserve', 'lifecycle-stop', 'stop-hook-entered'], '旧实例停在 lifecycle.stop 的停用钩子里时，转存早已完成');
    assert.equal(order.filter((item) => item === 'reserve').length, 1, 'lifecycle.stop 之前恰好转存一次');
    releaseHook();
    await disposing;
    assert.ok(order.indexOf('stop-hook-released') > order.indexOf('stop-hook-entered'), '钩子放行后停用继续到结束');
    assert.equal(core.state, 'stopped');
    assert.ok(core.stopReport, '停用报告仍交出');
  } finally {
    releaseHook();
    rmSync(home, { recursive: true, force: true });
  }
});

test('v13 入口接线：审计文件的轮转/删除失败摘要并入 getState.delivery 与停用报告，读后不清除', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] } }, { host: { ok: true }, home });
    const core = coreOf(env.ctx);
    const auditPath = core.auditLogPath;
    const failures = [{
      eventId: '', residualId: '', outlet: 'audit-file', path: auditPath, operation: 'rotate', state: 'failed', attempts: 3, lastError: 'EPERM: operation not permitted, rename',
    }];
    // 审计文件句柄由入口建立（core.auditFile）；这里替换它的交付快照，核对 bridge 与停用报告读到同一份摘要。
    core.auditFile.deliverySnapshot = () => ({ failures: failures.map((entry) => ({ ...entry })), failureOverflowed: 1 });
    const state = getStateResultSchema.parse(await env.provided.approveForMe.getState('s1'));
    assert.deepEqual(state.delivery.failures, failures, 'getState.delivery.failures 带 path/operation 并经 strict schema 保留');
    assert.equal(state.delivery.failureOverflowed, 1);
    await env.dispose();
    assert.deepEqual(core.stopReport.deliveryFailures, failures, '停用报告列出审计文件失败摘要');
    assert.equal(core.stopReport.failureOverflowed, 1);
    assert.deepEqual(core.auditFile.deliverySnapshot().failures, failures, '读取不清除');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-618 入口接线：宿主三处写入口的 internal/config 校验拒绝坏出口清单并保留原有效值；退役旧字段与外来 fiber 透传', async () => {
  const home = tempHome();
  const env = makeCtx(home);
  try {
    apply(env.ctx, { enabled: true, reviewer: { model: 'p/reviewer' }, context: { redactPatterns: ['ok'] } }, { host: { ok: true }, home });
    const guard = env.listeners.find((entry) => entry.event === 'internal/config' && entry.options?.prepend);
    assert.ok(guard !== undefined, '登记 internal/config 监听');
    assert.equal(guard.options?.prepend, true, '校验位于 loader 全局钩子外层');
    const fiber = { state: 2, runtime: { Config: PluginConfig } };
    const call = (fiber, cfg) => guard.handler(fiber, () => cfg);
    const before = coreOf(env.ctx).config.read().cfg;
    assert.deepEqual(before.context.redactPatterns, ['ok'], '初始有效出口清单');
    const bad = [
      ['['],
      ['/abc/x', 'ok'],
      ['/abc/ii'],
      [''],
      Array.from({ length: 65 }, (_, index) => `p${index}`),
      ['x'.repeat(257)],
      Array.from({ length: 64 }, () => 'é'.repeat(256)),
    ];
    for (const redactPatterns of bad) {
      assert.throws(
        () => call(fiber, { context: { redactPatterns } }),
        (error) => error.code === 'config-write-invalid' && error.message.startsWith('[approve-for-me/config-write-invalid] ') && !error.message.includes('\n'),
        `坏清单应被拒：${redactPatterns.slice(0, 2).join(',')}`,
      );
      const after = coreOf(env.ctx).config.read().cfg;
      assert.deepEqual(after.context.redactPatterns, ['ok'], '拒绝后原有效清单继续生效');
    }
    // 与坏清单同一次更新里的其他非法项同样被拒（不是只查清单）。
    assert.throws(() => call(fiber, { context: { redactPatterns: ['['] }, concurrency: { max: -1 } }), (error) => error.code === 'config-write-invalid' && /context\.redactPatterns/u.test(error.message) && /concurrency/u.test(error.message));
    // 合法更新通过，生效值原样返回。
    assert.deepEqual(call(fiber, { context: { redactPatterns: ['ok', '/foo/i'] } }), { context: { redactPatterns: ['ok', '/foo/i'] } });
    // 装载态（0/1）宽松：外部坏清单不阻断装载，由装载读取按整份配置无效报告。
    assert.deepEqual(call({ state: 1, runtime: fiber.runtime }, { context: { redactPatterns: ['['] } }), { context: { redactPatterns: ['['] } });
    // 其他插件的 fiber 透传。
    assert.deepEqual(call({ state: 2, runtime: { Config: {} } }, { context: { redactPatterns: ['['] } }), { context: { redactPatterns: ['['] } });
    // 用户层残留的退役字段（含旧坏正则）随整份配置进来时不拒绝，只校验生效值。
    assert.deepEqual(
      call(fiber, { reviewProtection: { enabled: true }, tools: ['bash'], denyPatterns: ['['] }),
      { reviewProtection: { enabled: true }, tools: ['bash'], denyPatterns: ['['] },
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('入口接线：接管设置 volatile 变化即时刷新子会话状态句（design §2.8 第 11 步、§9.3）——不改权限预设、不唤醒会话、旧消息不动', async () => {
  const home = tempHome();
  const subHeader = { id: 'sub', cwd: 'W:/work', agentPreset: 'auto-approve', parentSession: 's1', delegationDepth: 1, origin: 'subagent' };
  const env = makeCtx(home, { liveSessions: [{ id: 'sub', header: subHeader }] });
  try {
    const config = { enabled: true, mode: 'rules', trigger: { presets: ['auto-approve'], subagents: 'review' } };
    apply(env.ctx, config, { host: { ok: true }, home });
    const core = coreOf(env.ctx);
    const subagentStart = env.listeners.find((entry) => entry.event === 'subagent/start');
    const volatile = env.listeners.find((entry) => entry.event === 'loader/volatile-update');
    const assemble = env.listeners.find((entry) => entry.event === 'system-prompt/assemble');
    subagentStart.handler({ id: 'sub', parentSessionId: 's1' }, { id: 's1', session: { id: 's1', header: { id: 's1', cwd: 'W:/work', agentPreset: 'auto-approve' } } });
    assert.equal(core.gate.statusOf('sub'), 'covered', '初始：子会话由独立审查覆盖');
    assert.equal(core.gate.promptStateOf('sub').status, 'covered');
    const writesBefore = JSON.parse(JSON.stringify(env.presetWrites));
    const statusTextOf = async () => {
      const assembly = { sections: [], contexts: [{ name: 'approval:policy', order: 115, text: 'x' }], variables: {} };
      const result = await assemble.handler(assembly, { session: { id: 'sub', header: subHeader } }, async () => assembly);
      return result.contexts.find((item) => item.name === 'approve-for-me:status')?.text ?? '';
    };
    assert.match(await statusTextOf(), /independent approve-for-me review/u, '初始装配状态句写明独立审查');

    config.mode = 'off';
    volatile.handler([['mode']]);
    assert.equal(core.gate.statusOf('sub'), 'uncovered', 'mode=off 立即改口');
    assert.equal(core.gate.promptStateOf('sub').status, 'uncovered', 'promptStates 同步更新');
    assert.deepEqual(env.presetWrites, writesBefore, '不调用 permissionPresets.set 写身份');
    assert.doesNotMatch(await statusTextOf(), /independent approve-for-me review/u, '下一次装配用新状态句');

    config.mode = 'rules';
    volatile.handler([['mode']]);
    assert.equal(core.gate.statusOf('sub'), 'covered', '恢复 mode 后已登记子会话回到 covered');
    config.trigger.subagents = 'skip';
    volatile.handler([['trigger', 'subagents']]);
    assert.equal(core.gate.statusOf('sub'), 'uncovered', 'trigger.subagents=skip 立即改口');
    config.trigger.subagents = 'review';
    volatile.handler([['trigger', 'subagents']]);
    assert.equal(core.gate.statusOf('sub'), 'covered');
    config.trigger.presets = ['other'];
    volatile.handler([['trigger', 'presets']]);
    assert.equal(core.gate.statusOf('sub'), 'uncovered', '根预设移出名单立即改口');
    config.trigger.presets = ['auto-approve'];
    volatile.handler([['trigger', 'presets']]);
    assert.equal(core.gate.statusOf('sub'), 'covered', '根预设恢复名单后回到 covered');
    assert.deepEqual(env.presetWrites, writesBefore, '全程没有新增权限预设写入或身份写入');

    // 无关键不触发刷新：配置对象变化但未收到相关路径时不改状态句。
    config.mode = 'off';
    volatile.handler([['ui', 'trace', 'diskKeepSessions']]);
    assert.equal(core.gate.statusOf('sub'), 'covered', '非接管设置键不刷新状态句');
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('真实 Entry.update：显式 null 不启用接管，移除覆盖可恢复默认或继承值', async () => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { Entry } = await import('@deepseek-ai/cordis-plugin-loader');
  for (const [init, invalid, inherited] of [
    [{ mode: 'off' }, { mode: null }, { mode: 'rules' }],
    [{ trigger: { presets: [] } }, { trigger: { presets: null } }, { trigger: { presets: ['auto-approve'] } }],
  ]) {
    const home = tempHome();
    const env = makeCtx(home);
    const ctx = new Context();
    const entry = new Entry({ ctx });
    entry.parent = { ctx };
    entry.options = { id: 'probe', config: init };
    try {
      entry.fiber = entry.ctx.plugin({
        Config: PluginConfig,
        apply(c, cfg) {
          env.ctx.fiber = c.fiber;
          apply(env.ctx, cfg, { host: { ok: true }, home });
          for (const guard of env.listeners.filter((item) => item.event === 'internal/config')) {
            c.on(guard.event, guard.handler, guard.options);
          }
        },
      }, init);
      await entry.fiber.await();
      const service = env.provided.approveForMe;
      const active = async () => (await service.getState('s1')).active;
      assert.equal(await active(), false);
      assert.throws(() => entry.fiber.resolveConfig(invalid), { code: 'config-write-invalid' });
      assert.throws(() => entry.fiber.resolveConfig({ trigger: { presets: ['a', 'a'] } }), { code: 'config-write-invalid' });
      for (const valid of [inherited, {}]) {
        await entry.update({ config: invalid });
        assert.equal(await active(), false, '非法候选不替换运行中的值');
        assert.doesNotThrow(() => entry.fiber.resolveConfig(valid), '失败的 rawConfig 不妨碍新候选');
        await entry.update({ config: valid });
        assert.equal(await active(), true, '移除覆盖后应用上层值或默认值');
        await entry.update({ config: init });
        assert.equal(await active(), false);
      }
    } finally {
      await entry.fiber?.dispose();
      await env.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('只读诊断区分未设置与宿主替显式空值补的默认，stderr 不可写也能查询', async () => {
  const home = tempHome();
  const original = process.stderr.write;
  try {
    process.stderr.write = () => { throw new Error('closed'); };
    // Cordis 在调用 apply 前先经过标准 schema；此处拒绝时不存在插件 RPC。
    for (const raw of [{ mode: 'oops' }, { reviewer: { timeoutMs: -1 } }]) {
      assert.ok(PluginConfig['~standard'].validate(raw).issues?.length > 0);
    }
    for (const [rawConfig, path, blockedBy] of [
      [{ enabled: null }, 'enabled', null],
      [{ trigger: null }, 'trigger', null],
      [{ trigger: { presets: null } }, 'trigger.presets', null],
      [{ mode: null }, 'mode', null],
      [{ reviewer: { timeoutMs: null } }, 'reviewer.timeoutMs', 'config-blocked'],
      [{ concurrency: { models: [{ model: 'invalid', max: 1 }] } }, 'concurrency.models[0].provider', 'config-blocked'],
    ]) {
      const env = makeCtx(home);
      env.ctx.fiber = { rawConfig };
      const result = PluginConfig['~standard'].validate(rawConfig);
      assert.equal(result.issues, undefined, path);
      apply(env.ctx, result.value, { host: { ok: true }, home });
      assert.ok(env.provided.approveForMe instanceof ReadOnlyApproveForMeService);
      assert.deepEqual(env.listeners, []);
      const state = await env.provided.approveForMe.getState('s1');
      assert.equal(state.install.detail, path);
      assert.equal(state.blockedBy, blockedBy);
      await env.dispose();
    }
  } finally {
    process.stderr.write = original;
    rmSync(home, { recursive: true, force: true });
  }
});

test('只读诊断按当前会话、实际委派关系及独立校验的已保存字段判断，不补写覆盖', async () => {
  const home = tempHome();
  const env = makeCtx(home, { liveSessions: [
    { id: 'child', header: { id: 'child', parentSession: 's1', delegationDepth: 1 } },
    { id: 'fork', header: { id: 'fork', parentSession: 's1', isSeeded: true } },
    { id: 'unknown', header: { id: 'unknown', parentSession: 'missing', delegationDepth: 1 } },
  ] });
  const config = { enabled: true, mode: 'rules', trigger: { presets: ['auto-approve', 'auto'] }, concurrency: { models: [{ model: 'invalid' }] } };
  const current = { s1: 'auto-approve', child: 'auto-approve', fork: 'auto-approve', unknown: 'auto-approve' };
  env.ctx.permissionPresets.current = (session) => current[session.id];
  try {
    apply(env.ctx, config, { host: { ok: true }, home });
    const read = (id) => env.provided.approveForMe.getState(id);
    const check = async (id, expected) => {
      const state = getStateResultSchema.parse(await read(id));
      assert.equal(state.active, false);
      assert.equal(state.triggerPresets, null);
      assert.equal(state.blockedBy, expected, id);
      return state;
    };
    await check('missing', 'preset-unknown');
    await check('unknown', 'subagents-unknown');
    await check('child', 'config-blocked');
    current.s1 = 'other';
    await check('child', 'root-not-takeover');
    await check('fork', 'config-blocked');
    current.s1 = 'auto';
    assert.equal((await check('child', 'official-auto')).currentOfficialAuto, false);
    config.mode = 'off';
    const conflict = await check('s1', 'mode-off');
    assert.equal(conflict.currentOfficialAuto && conflict.savedAutoListed, true);
    config.mode = 'rules';
    current.s1 = 'auto-approve';
    config.trigger.subagents = 'skip';
    await check('child', 'subagents-skip');
    config.trigger.subagents = 'invalid';
    await check('child', 'subagents-unknown');
    await check('s1', 'config-blocked');
    config.trigger.presets = [];
    await check('s1', 'preset-not-listed');
    config.trigger.presets = ['auto-approve', ''];
    await check('s1', null);
    config.trigger = null;
    await check('s1', null);
    config.trigger = {};
    config.enabled = false;
    await check('s1', null);
    config.enabled = true;
    env.ctx.permissionPresets.current = () => { throw new Error('not readable'); };
    await check('s1', 'preset-unknown');
    assert.deepEqual(env.presetWrites, []);
    assert.deepEqual(env.listeners, []);
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISS-632 入口接线：配置无效时只读 getState 可达——安装/接管/阻断/文件服务/并发/名单字段齐全，写与目录端点不注册、零落盘', async () => {
  const home = tempHome();
  const env = makeCtx(home, { filesystem: false });
  try {
    apply(env.ctx, { enabled: true, reviewer: { timeoutMs: -1 } }, { host: { ok: true }, home });
    const core = coreOf(env.ctx);
    assert.equal(core.state, 'unavailable');
    assert.equal(core.reasonCode, 'config-invalid');
    assert.equal(env.listeners.length, 0, '配置无效不注册任何监听器/审批入口');
    assert.equal(env.presetWrites.length, 0, '不写任何权限预设');
    assert.equal(existsSync(join(home, 'approve-for-me')), false, '不建记录、状态或身份文件');
    const service = env.provided.approveForMe;
    assert.ok(service instanceof ReadOnlyApproveForMeService);
    for (const method of RPC_METHODS) {
      if (method === 'getState') continue;
      assert.equal(typeof service[method], 'undefined', `${method} 端点不注册`);
    }
    const state = await service.getState('s1');
    assert.equal(state.install.status, 'failed');
    assert.equal(state.install.reason, 'config-invalid');
    assert.match(state.install.detail, /timeoutMs/u, '安装详情带校验原因');
    assert.deepEqual(state.install.fileService, { status: 'unavailable', code: 'FS_UNAVAILABLE' });
    assert.equal(state.takeover.active, false);
    assert.equal(state.takeover.blocked, true);
    assert.equal(state.takeover.reason, 'config-blocked');
    assert.deepEqual(state.configHealth, { takeover: 'blocked', reason: 'config-invalid', detail: state.install.detail });
    assert.equal(state.blockedBy, 'config-blocked');
    assert.equal(state.triggerPresets, null, '配置无效不下发不可信名单');
    assert.equal(state.found, true);
    assert.equal(state.concurrency.unconfirmedStreams, 0);
    assert.equal(state.concurrency.unconfirmedStreamsOverflowed, 0);
    assert.deepEqual(state.concurrency.routeSuspended, []);
    assert.deepEqual(state.concurrency.reservedSlots, []);
    assert.equal(state.concurrency.streamSuspendThreshold, 2);
    // 交付视图（design §8.5 第 5 条）：登记表没有活动事件、失败与未决写者；普通记录暂存读数按进程合计，
    // 本用例不产生记录，`rows`／`uncertain` 只可能来自同一进程里先前用例仍在缓冲的行，不在这里断言数值。
    assert.deepEqual(state.delivery.events, []);
    assert.deepEqual(state.delivery.failures, []);
    assert.equal(state.delivery.failureOverflowed, 0);
    assert.deepEqual(state.delivery.fileWriters, []);
    assert.equal(typeof state.delivery.records?.rows, 'number', '普通记录暂存读数随 getState 下发，不在 RPC 边界被剥掉');
    assert.equal(state.delivery.records.maxRows, 1024);
    assert.equal(state.delivery.records.maxBytes, 32 * 1024 * 1024);
    assert.equal(state.delivery.records.reservedRows, 256);
    assert.equal(state.delivery.records.reservedBytes, 2 * 1024 * 1024);
    assert.deepEqual(Object.keys(state.delivery.records.dropped).sort(), ['base', 'detail', 'stage']);
    assert.equal(Array.isArray(state.delivery.records.lost), true);
    assert.equal(typeof state.delivery.records.lostOverflowed, 'number');
    assert.equal(Array.isArray(state.modelIssues), true);
    assert.equal(state.sessionModel, null);
    assert.equal(getStateResultSchema.parse(state).install.reason, 'config-invalid', '返回形状通过 Typert strict schema');

    // 官方 auto 仍由宿主 current() 核实，不依赖名单：只对该会话返回 official-auto，其余会话另判。
    env.ctx.permissionPresets.current = () => 'auto';
    const autoState = await service.getState('s1');
    assert.equal(autoState.blockedBy, 'official-auto');
    assert.equal(autoState.takeover.blocked, true);
    assert.equal(autoState.takeover.reason, 'config-blocked');
    env.ctx.permissionPresets.current = () => 'auto-approve';

    // 路径未知时由客户端选择本地化说明。
    const bare = makeCtx(home);
    const missing = new ReadOnlyApproveForMeService(bare.ctx, {});
    const bareState = await missing.getState('s1');
    assert.equal(bareState.install.detail, undefined);
    assert.equal(bareState.blockedBy, null);
    assert.equal(bareState.configHealth.detail, undefined);
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('系统提示装配：关系准备停止或共用总预算耗尽后不进入同步覆盖写入', async () => {
  const home = tempHome();
  const childHeader = { id: 'sub', cwd: 'W:/work', agentPreset: 'auto-approve', parentSession: 's1', delegationDepth: 1, origin: 'subagent' };
  const env = makeCtx(home, { liveSessions: [{ id: 'sub', header: childHeader }] });
  try {
    const clock = { now: 10000 };
    const config = { enabled: true, mode: 'rules', trigger: { presets: ['auto-approve'], subagents: 'review' } };
    apply(env.ctx, config, { host: { ok: true }, home, now: () => clock.now });
    const core = coreOf(env.ctx);
    const assemble = env.listeners.find((entry) => entry.event === 'system-prompt/assemble').handler;
    const assembly = { sections: [], contexts: [], variables: {} };
    const session = env.ctx.sessions.get('sub');
    const originalPrepare = core.runtime.prepareAssemblyRelations;
    const originalChild = core.runtime.gate.prepareChildPolicy;
    const originalCover = core.runtime.coverAtAssembly;
    const calls = { relations: 0, child: 0, cover: 0 };
    const seen = [];
    core.runtime.coverAtAssembly = (target) => {
      calls.cover += 1;
      return originalCover(target);
    };
    try {
      // 关系准备返回停止（取消/停止/关系预算耗尽），声明为 true 时不得再写。
      core.runtime.prepareAssemblyRelations = async (target, options) => {
        calls.relations += 1;
        seen.push(options);
        return true;
      };
      core.runtime.gate.prepareChildPolicy = async (target, options) => {
        calls.child += 1;
        seen.push(options);
      };
      await assemble(assembly, { session }, async () => assembly);
      assert.deepEqual(calls, { relations: 1, child: 0, cover: 0 }, '关系准备停止后不调用来源核实与同步覆盖');
      assert.deepEqual(env.presetWrites, [], '停止后不写身份或预设');

      // 正常继续时，来源核实与关系准备共用同一个 deadline 与 signal。
      calls.relations = 0; calls.child = 0; calls.cover = 0;
      seen.length = 0;
      core.runtime.coverAtAssembly = () => { calls.cover += 1; };
      core.runtime.prepareAssemblyRelations = async (target, options) => {
        calls.relations += 1;
        seen.push(options);
        return false;
      };
      core.runtime.gate.prepareChildPolicy = async (target, options) => {
        calls.child += 1;
        seen.push(options);
      };
      await assemble(assembly, { session }, async () => assembly);
      assert.deepEqual(calls, { relations: 1, child: 1, cover: 1 });
      assert.equal(seen[0].deadline, seen[1].deadline, '关系准备与子会话来源核实共用同一总预算的截止');
      assert.equal(seen[0].signal, seen[1].signal);
      assert.equal(seen[0].deadline, clock.now + 500, '截止从本次装配起算');

      // 关系准备本身未停止，但共享总预算在等待中耗尽：同样不得继续核实或同步写入。
      calls.relations = 0; calls.child = 0; calls.cover = 0;
      core.runtime.prepareAssemblyRelations = async (target, options) => {
        calls.relations += 1;
        clock.now = options.deadline;
        return false;
      };
      await assemble(assembly, { session }, async () => assembly);
      assert.deepEqual(calls, { relations: 1, child: 0, cover: 0 }, '总预算耗尽后不调用来源核实与同步覆盖');
      assert.deepEqual(env.presetWrites, [], '总预算耗尽后不写身份或预设');
    } finally {
      core.runtime.prepareAssemblyRelations = originalPrepare;
      core.runtime.gate.prepareChildPolicy = originalChild;
      core.runtime.coverAtAssembly = originalCover;
    }
  } finally {
    await env.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

