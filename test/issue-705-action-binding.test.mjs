// ISS-705：动作绑定与审批依据指向同一次执行（design §2.2 第 1–2 条、§2.3「动作绑定」）。
// 同键多条记录不能取最新一条混合；位置判定取到的缓存记录就是绑定的参数来源；日志多义/错配按未知处理。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindAction, readToolCallFromLog } from '../lib/core/binding.js';
import { localActionRecord } from './helpers/core-ctx.mjs';
import { harness as runtimeHarness, escalationReq as rtEscalationReq, session as rtSession } from './helpers/runtime-harness.mjs';

const runtimeOptions = (review) => ({
  config: { enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] } },
  review,
});

const localExec = (session, callId, command, token) => ({
  name: 'pwsh',
  definition: { name: 'pwsh' },
  arguments: { command },
  callId,
  token,
  agent: { session },
});

test('ISS-705 审批依据固定为进入判定时的那份动作记录：等待预设解析期间同键写入的新执行不替换参数', async () => {
  const reviewed = [];
  const h = runtimeHarness(runtimeOptions(async (binding) => { reviewed.push(binding); return { kind: 'model-allow' }; }));
  try {
    const session = rtSession('s1', {});
    const callId = 'c-snapshot';
    const tokenA = { id: 'exec-a' };
    await h.runtime.onPreExecute(localExec(session, callId, 'Get-ChildItem A', tokenA), async () => 'next');
    const req = rtEscalationReq(session, callId, 'pwsh', { reason: 'escalate sandbox to workspace-write: 第一笔执行' });
    let nextCalls = 0;
    // 进入审批入口时先取定本次记录；随后（预设解析的等待期间）同会话、同调用号又写入一笔不同执行。
    const pending = h.runtime.onApprovalRequest(req, async () => { nextCalls += 1; return 'passthrough'; });
    await h.runtime.onPreExecute(localExec(rtSession('s1', {}), callId, 'Remove-Item B', { id: 'exec-b' }), async () => 'next');
    const outcome = await pending;
    assert.equal(outcome, 'allowed-once', '仍按本机执行接管');
    assert.equal(nextCalls, 0, '接管后不下传');
    assert.equal(reviewed.length, 1);
    assert.equal(reviewed[0].callId, callId);
    assert.deepEqual(reviewed[0].arguments, { command: 'Get-ChildItem A' }, '审查的是进入判定时的执行参数，不是后来写入的同键参数');
    assert.equal(reviewed[0].argumentsSource, 'cache');
    // 同键现已有两笔不同执行：后续同一请求不能挑一条混合，交回宿主。
    const afterMix = await h.runtime.onApprovalRequest(rtEscalationReq(session, callId, 'pwsh', { reason: 'escalate sandbox to workspace-write: 第一笔执行' }), async () => 'passthrough');
    assert.equal(afterMix, 'passthrough');
    assert.equal(String(h.runtime.gate.stats.lastDecision), 'passthrough:unknown-host');
  } finally {
    await h.runtime.stop();
    h.cleanup();
  }
});

test('ISS-705 同调用号出现不同执行（参数不同、工具名不同）时缓存按歧义未命中，原样交回宿主且不送审', async () => {
  for (const variant of [
    { secondName: 'pwsh', secondCommand: 'Remove-Item B' },
    { secondName: 'bash', secondCommand: 'rm -rf B' },
  ]) {
    let reviewCalls = 0;
    const h = runtimeHarness(runtimeOptions(async () => { reviewCalls += 1; return { kind: 'model-allow' }; }));
    try {
      const session = rtSession('s1', {});
      const callId = 'c-mix';
      await h.runtime.onPreExecute(localExec(session, callId, 'Get-ChildItem A', { id: 'exec-a' }), async () => 'next');
      await h.runtime.onPreExecute({
        name: variant.secondName,
        definition: { name: variant.secondName },
        arguments: { command: variant.secondCommand },
        callId,
        token: { id: 'exec-b' },
        agent: { session: rtSession('s1', {}) },
      }, async () => 'next');
      let nextCalls = 0;
      const outcome = await h.runtime.onApprovalRequest(
        rtEscalationReq(session, callId, 'pwsh', { reason: 'escalate sandbox to workspace-write: 尝试写入' }),
        async () => { nextCalls += 1; return 'passthrough'; },
      );
      assert.equal(outcome, 'passthrough', `${variant.secondName}: 同键多笔不同动作不猜`);
      assert.equal(nextCalls, 1);
      assert.equal(reviewCalls, 0, `${variant.secondName}: 不送审`);
      assert.equal(String(h.runtime.gate.stats.lastDecision), 'passthrough:unknown-host');
      assert.equal(h.runtime.gate.stats.taken, 0);
    } finally {
      await h.runtime.stop();
      h.cleanup();
    }
  }
});

test('ISS-705 bindAction 使用调用方传入的同一份缓存查询结果，不重查缓存或回读日志', async () => {
  const cacheCalls = [];
  const cache = {
    take: (...args) => { cacheCalls.push(args); return { status: 'miss' }; },
  };
  const snapshot = {
    status: 'hit',
    record: localActionRecord({
      name: 'pwsh',
      arguments: { command: 'Get-ChildItem snapshot' },
      rootCallId: 'root-1',
      header: { id: 's1', cwd: 'W:/work' },
      toolCallSeq: 3,
    }),
  };
  const bound = await bindAction({
    req: rtEscalationReq(rtSession('s1', { cwd: 'W:/work' }), 'c-bind-snapshot'),
    cache,
    cachedLookup: snapshot,
    sessionQuery: { observeSession: async () => { throw new Error('must not read log'); } },
    workingDirectory: { get: async () => 'W:/work', ensure: async () => { throw new Error('must not ensure'); } },
  });
  assert.equal(bound.ok, true);
  assert.equal(bound.binding.argumentsSource, 'cache');
  assert.equal(bound.binding.cache, 'hit');
  assert.deepEqual(bound.binding.arguments, { command: 'Get-ChildItem snapshot' });
  assert.equal(bound.binding.rootCallId, 'root-1');
  assert.equal(bound.binding.toolCallSeq, 3);
  assert.deepEqual(cacheCalls, [], '绑定不再单独查询缓存');
});

test('ISS-705 日志回读：同一调用号多笔事件、工具名错配或与 PTC 事件冲突都按歧义/错配处理，不取同名的一条', async () => {
  const events = [
    { type: 'tool/call', seq: 1, data: { callId: 'c-conflict', name: 'pwsh', arguments: '{"command":"a"}' } },
    { type: 'tool/call', seq: 2, data: { callId: 'c-conflict', name: 'bash', arguments: '{"command":"b"}' } },
    { type: 'tool/ptc-dispatch-start', seq: 3, data: { rootCallId: 'r1', parentCallId: 'p1', subCallId: 'c-ptc-mismatch', name: 'read_file', arguments: { path: 'x' } } },
    { type: 'tool/ptc-dispatch-start', seq: 4, data: { rootCallId: 'r1', parentCallId: 'p2', subCallId: 'c-ptc-dup', name: 'read_file', arguments: { path: 'a' } } },
    { type: 'tool/ptc-dispatch-start', seq: 5, data: { rootCallId: 'r1', parentCallId: 'p2', subCallId: 'c-ptc-dup', name: 'read_file', arguments: { path: 'b' } } },
    { type: 'tool/call', seq: 6, data: { callId: 'c-both', name: 'pwsh', arguments: '{"command":"a"}' } },
    { type: 'tool/ptc-dispatch-start', seq: 7, data: { rootCallId: 'r1', parentCallId: 'p1', subCallId: 'c-both', name: 'read_file', arguments: { path: 'x' } } },
  ];
  const sessionQuery = {
    observeSession: async (id) => ({ header: { id }, events, [Symbol.dispose]: () => {} }),
  };
  const read = (callId, toolName) => readToolCallFromLog({ sessionQuery, sessionId: 's', callId, toolName });
  assert.equal((await read('c-conflict', 'pwsh')).status, 'ambiguous', '同调用号不同工具名不得挑同名的一条');
  assert.equal((await read('c-ptc-mismatch', 'pwsh')).status, 'mismatch', 'PTC 子调用工具名错配不当作未找到后继续猜');
  assert.equal((await read('c-ptc-dup', 'read_file')).status, 'ambiguous', '同子调用号多条 PTC 事件按歧义');
  assert.equal((await read('c-both', 'pwsh')).status, 'ambiguous', '同调用号既有 tool/call 又有 PTC 事件按歧义');
  assert.equal((await read('c-conflict', 'pwsh')).candidates.length, 2);
});
