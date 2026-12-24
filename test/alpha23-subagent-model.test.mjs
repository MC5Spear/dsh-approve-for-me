// test/alpha23-subagent-model.test.mjs — ISS-672 alpha.23 定点返修：
// 委派子代理继承路由时同步根会话的选择损坏与恢复状态（根损坏同样 fail-closed，根重选后新子代理正常继承）。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply, coreOf } from '../lib/index.js';
import { createSessionStore } from '../lib/session-store.js';
import { attachHostPrepareCall } from './helpers/host-llm.mjs';

const ALLOW_JSON = '{"outcome":"allow","risk_level":"low","user_authorization":"medium","rationale":"The command is a read-only listing within the recorded workspace delegation."}';
const GLOBAL_MODEL = 'backup/default-review';
const ROOT_MODEL = 'chosen/selected';
const CHILD_MODEL = 'own/model';
const OTHER_MODEL = 'other/session-model';

function chunks(list) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of list) yield chunk;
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

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'afm-alpha23-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function storeFile(home) {
  return join(home, 'approve-for-me', 'session-models.json');
}

function writeEntries(home, entries) {
  mkdirSync(join(home, 'approve-for-me'), { recursive: true });
  writeFileSync(storeFile(home), JSON.stringify({ version: 1, entries }), 'utf8');
}

/** 建立一次子代理或根的损坏状态：先写入原表，再外部损坏文件，最后由其他会话保存触发备份重建（lostAll）。 */
function makeLostAllState(home) {
  const file = storeFile(home);
  mkdirSync(join(home, 'approve-for-me'), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, entries: { seed: { model: 'seed/model', effort: '', updatedAt: 1 } } }), 'utf8');
  writeFileSync(file, '{ not valid json', 'utf8');
  const store = createSessionStore({ file });
  assert.equal(store.write('other-seed', 'seed/model', ''), true, '损坏文件经保存重建为 lostAll');
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(disk.lostAll, true);
  assert.deepEqual(disk.entries, { 'other-seed': { model: 'seed/model', effort: '', updatedAt: disk.entries['other-seed'].updatedAt } });
}

/** 新建宿主上下文替身（与 index-integration 同样的最小接线）并 apply 插件。 */
function startPlugin(home, sessionList) {
  const listeners = [];
  const calls = [];
  const makeLive = (id, header) => {
    const delegated = header.origin === 'subagent';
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
      append(type, data = {}) {
        const event = { type, seq: events.length, data };
        events.push(event);
        return event;
      },
      isOwnSeq: (seq) => typeof seq !== 'number' || seq >= 0,
    };
  };
  const live = new Map();
  for (const entry of sessionList) {
    live.set(entry.id, makeLive(entry.id, { id: entry.id, cwd: 'W:/work', ...entry.header }));
  }
  const table = {
    'auto-approve': { sandbox: 'workspace-write', approval: 'ask' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  };
  const permissionPresets = {
    current: (session) => session?.header?.agentPreset,
    resolve: (name) => table[name],
    set: async (session, name) => {
      if (session?.header !== undefined) session.header.agentPreset = name;
    },
    permissionState: (session) => {
      let sandbox = 'workspace-write';
      let approval = 'ask';
      for (const event of session?.events ?? []) {
        if (event?.type === 'sandbox/mode' && typeof event.data?.mode === 'string') sandbox = event.data.mode;
        if (event?.type === 'approval/policy' && (event.data?.policy === 'ask' || event.data?.policy === 'never')) approval = event.data.policy;
      }
      return { sandbox, approval };
    },
    catalog: () => Object.keys(table),
    presets: { 'auto-approve': { name: 'auto-approve', description: '' }, 'workspace-write': { name: 'workspace-write', description: '' } },
    names: Object.keys(table),
  };
  const llm = {
    listProviders: () => [{ id: 'chosen' }, { id: 'backup' }, { id: 'own' }, { id: 'other' }, { id: 'exec' }],
    listConfigurableProviders: () => [],
    resolveModelInfo: async (provider, model) => ({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 100000 },
      defaultMaxTokens: 2048,
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
    }),
    listModels: () => [],
    stream: (options) => {
      calls.push(`${options.provider}/${options.model}`);
      return allowStream();
    },
  };
  attachHostPrepareCall(llm);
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
      observeSession: async (id) => {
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
          dispose() {},
        };
        observation[Symbol.dispose] = () => {};
        return observation;
      },
      readTitleSnapshot: async (id) => ({ session: live.get(id)?.header ?? { id } }),
    },
    sessionController: { page: async () => ({ records: [], hasMore: false }) },
    permissionPresets,
    workingDirectory: { get: () => 'W:/work', ensure: async () => 'W:/work' },
    sessions: { get: (id) => live.get(id), list: () => [...live.values()] },
    approval: { request: async () => 'unavailable' },
    driveTypes: { lookup: async () => ({ class: 'local', source: 'query' }), state: {} },
    fs,
    llm,
  };
  let cleanup;
  const ctx = {
    logger: { warn: () => {}, info: () => {} },
    llm,
    fs,
    sessions: services.sessions,
    permissionPresets,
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
      provide() {},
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
  const config = {
    enabled: true,
    mode: 'rules',
    fallback: 'reject',
    reviewer: { model: GLOBAL_MODEL },
    trigger: { presets: ['auto-approve'], subagents: 'review' },
    language: { ui: 'en', prompt: 'en' },
  };
  apply(ctx, config, { host: { ok: true }, home, stderrWrite: () => {} });
  const listenerOf = (event) => listeners.find((entry) => entry.event === event)?.handler;
  return { ctx, listeners, calls, listenerOf, dispose: async () => { await cleanup?.(); } };
}

/**
 * 走真实入口发一笔被接管的申请：先经 tools/pre-execute 写动作缓存，再交 approval/request。
 * 子代理先触发 subagent/start（与宿主创建子会话顺序一致）。
 */
async function approve(env, sessionId, callId, { subagentStart = false } = {}) {
  if (subagentStart) {
    const start = env.listenerOf('subagent/start');
    if (start !== undefined) start({ id: sessionId, parentSessionId: env.ctx.sessions.get(sessionId)?.header?.parentSession });
  }
  const session = env.ctx.sessions.get(sessionId);
  assert.ok(session !== undefined, `测试会话 ${sessionId} 应在场`);
  const agent = { session, options: { provider: 'exec', model: 'runner' }, inject: (message) => message };
  const pre = env.listenerOf('tools/pre-execute');
  const approval = env.listenerOf('approval/request');
  assert.ok(pre !== undefined && approval !== undefined, '插件应登记审批监听器');
  await pre({ name: 'pwsh', definition: { name: 'pwsh' }, arguments: { command: 'Get-ChildItem' }, callId, agent }, async () => 'next');
  return approval({
    agent,
    toolName: 'pwsh',
    callId,
    reason: 'escalate sandbox to workspace-write: write build output',
    signal: new AbortController().signal,
  }, async () => 'passthrough');
}

const ROOT = { id: 'root', header: { agentPreset: 'auto-approve' } };
const childOf = (id, rootId = 'root') => ({
  id,
  header: { parentSession: rootId, delegationDepth: 1, origin: 'subagent', agentPreset: 'workspace-write' },
});

test('根单条条目损坏 + 子代理（自身无选择）→ fail-closed 且不调用任何模型；根自身同样 fail-closed', async (t) => {
  const home = tempHome(t);
  writeEntries(home, { root: { nope: 1 } });
  const child = childOf('child');
  const env = startPlugin(home, [ROOT, child]);
  try {
    const childOutcome = await approve(env, 'child', 'c-child', { subagentStart: true });
    assert.equal(childOutcome, 'rejected', '子代理继承损坏根时 fail-closed');
    assert.deepEqual(env.calls, [], '根损坏时子代理不得调用任何模型（含全局默认）');
    const rootOutcome = await approve(env, 'root', 'c-root');
    assert.equal(rootOutcome, 'rejected', '根会话自身仍 fail-closed');
    assert.deepEqual(env.calls, [], '根会话损坏同样不调用模型');
    const service = coreOf(env.ctx).service;
    const childState = await service.getState('child');
    assert.equal(childState.sessionStoreState, 'damaged', '子代理状态同步根的损坏态');
    assert.equal(childState.fallbackReason, 'session-choice-damaged');
    assert.equal(childState.rootChoiceModel, null);
    const rootState = await service.getState('root');
    assert.equal(rootState.sessionStoreState, 'damaged');
    assert.equal(rootState.fallbackReason, 'session-choice-damaged');
  } finally {
    await env.dispose();
  }
});

test('根整文件损坏重建（lostAll 未恢复）+ 子代理 → fail-closed，不调用任何模型', async (t) => {
  const home = tempHome(t);
  makeLostAllState(home);
  const child = childOf('child');
  const env = startPlugin(home, [ROOT, child]);
  try {
    assert.equal(await approve(env, 'child', 'c-child', { subagentStart: true }), 'rejected');
    assert.deepEqual(env.calls, [], 'lostAll 未恢复时子代理不得改发全局默认');
    assert.equal(await approve(env, 'root', 'c-root'), 'rejected');
    assert.deepEqual(env.calls, []);
  } finally {
    await env.dispose();
  }
});

test('根显式重选恢复（重启后 store 带 recovered）+ 新派子代理 → 继承根的 provider/model 并正常审查调用', async (t) => {
  const home = tempHome(t);
  makeLostAllState(home);
  const store = createSessionStore({ file: storeFile(home) });
  assert.equal(store.write('root', ROOT_MODEL, 'high'), true, '根显式重选写入 recovered');
  const disk = JSON.parse(readFileSync(storeFile(home), 'utf8'));
  assert.equal(disk.lostAll, true, '整文件损坏的全局标记保留');
  assert.ok(disk.recovered.includes('root'), '根键记为已恢复');
  assert.equal(disk.recovered.includes('child-new'), false, '新子代理不在 recovered 中');
  assert.equal(disk.entries.root.model, ROOT_MODEL);
  // 模拟重启：同一 home 新建存储实例与插件装配；新子代理 ID 不在 recovered 中。
  const child = childOf('child-new');
  const env = startPlugin(home, [ROOT, child]);
  try {
    const outcome = await approve(env, 'child-new', 'c-child-new', { subagentStart: true });
    assert.equal(outcome, 'allowed-once', '新子代理正常继承根选择并进入审查调用');
    assert.deepEqual(env.calls, [ROOT_MODEL], '实际调用根的 provider/model，而不是全局默认');
    const state = await coreOf(env.ctx).service.getState('child-new');
    assert.equal(state.sessionStoreState, 'none', '新子代理不被自身不在 recovered 的 lostAll 推断判为损坏');
    assert.equal(state.rootChoiceModel, ROOT_MODEL);
    assert.equal(state.effective, ROOT_MODEL);
    assert.equal(state.layer, 'root');
    assert.equal(state.fallbackReason, undefined);
  } finally {
    await env.dispose();
  }
});

test('健康根 / 自身有显式选择的子代理 / 其他健康会话不受影响', async (t) => {
  const home = tempHome(t);
  writeEntries(home, {
    root: { model: ROOT_MODEL, effort: 'high', updatedAt: 1 },
    child: { model: CHILD_MODEL, effort: '', updatedAt: 2 },
    other: { model: OTHER_MODEL, effort: '', updatedAt: 3 },
  });
  const child = childOf('child');
  const inheritChild = childOf('child-inherit');
  const other = { id: 'other', header: { agentPreset: 'auto-approve' } };
  const env = startPlugin(home, [ROOT, child, inheritChild, other]);
  try {
    // 健康根 + 无自身选择的子代理：继承根选择。
    assert.equal(await approve(env, 'child-inherit', 'c-inherit', { subagentStart: true }), 'allowed-once');
    assert.deepEqual(env.calls, [ROOT_MODEL]);
    // 自身有显式选择的子代理：用自己的选择。
    assert.equal(await approve(env, 'child', 'c-own', { subagentStart: true }), 'allowed-once');
    assert.deepEqual(env.calls, [ROOT_MODEL, CHILD_MODEL]);
    // 其他健康会话：照常使用自己的选择。
    assert.equal(await approve(env, 'other', 'c-other'), 'allowed-once');
    assert.deepEqual(env.calls, [ROOT_MODEL, CHILD_MODEL, OTHER_MODEL]);
  } finally {
    await env.dispose();
  }
});

test('根损坏时自身有显式选择的子代理与其他会话仍各自正常；根仍 fail-closed', async (t) => {
  const home = tempHome(t);
  writeEntries(home, {
    root: { nope: 1 },
    child: { model: CHILD_MODEL, effort: '', updatedAt: 2 },
    other: { model: OTHER_MODEL, effort: '', updatedAt: 3 },
  });
  const child = childOf('child');
  const other = { id: 'other', header: { agentPreset: 'auto-approve' } };
  const env = startPlugin(home, [ROOT, child, other]);
  try {
    assert.equal(await approve(env, 'child', 'c-own', { subagentStart: true }), 'allowed-once', '自身健康显式选择不受根损坏影响');
    assert.equal(await approve(env, 'other', 'c-other'), 'allowed-once', '其他健康会话不受影响');
    assert.deepEqual(env.calls, [CHILD_MODEL, OTHER_MODEL]);
    assert.equal(await approve(env, 'root', 'c-root'), 'rejected', '根自身仍 fail-closed');
    assert.deepEqual(env.calls, [CHILD_MODEL, OTHER_MODEL], '根损坏不调用任何模型');
  } finally {
    await env.dispose();
  }
});

test('根会话选择文件不可读（路径被目录占用）+ 子代理 → fail-closed，不调用任何模型', async (t) => {
  const home = tempHome(t);
  mkdirSync(join(home, 'approve-for-me'), { recursive: true });
  mkdirSync(storeFile(home)); // 路径是目录：读失败 = unreadable。
  const child = childOf('child');
  const env = startPlugin(home, [ROOT, child]);
  try {
    assert.equal(await approve(env, 'child', 'c-child', { subagentStart: true }), 'rejected');
    assert.deepEqual(env.calls, []);
  } finally {
    await env.dispose();
  }
});
