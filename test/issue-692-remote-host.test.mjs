// ISS-692：非本机执行的沙箱升权申请交回宿主（design §2.2 第 3 行、§2.3 第 2 条、§2.6「执行主机」）。
// 来源与对照：旁路缓存的 `exec.host` / `exec.parent.host`（pre-execute 写）、宿主公开服务
// `toolExecHosts.selectionOf` 的选择快照（switch 风格）、reason 文本的远程描述；缓存本机 + 理由远程不一致；
// 缓存/选择明确非本机 + 本机形态理由（程序级升权不写 host）仍按非本机交回；本机申请仍按既有接管流程处理；
// 非本机申请不查询本机同名对象。选择读取抛错不猜成本机、不抛给审批。
// 远程标识用替身字段模拟（宿主 0.3.0-rc.1/rc.2 的 ToolHostTarget），不依赖真实远程工具实例。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLifecycle } from '../lib/core/lifecycle.js';
import { createGate } from '../lib/gate.js';
import { createConfigGate } from '../lib/index.js';
import { Config } from '../lib/config.js';
import { makeCtx } from './helpers/core-ctx.mjs';
import { harness as runtimeHarness, escalationReq as rtEscalationReq, session as rtSession } from './helpers/runtime-harness.mjs';

const session = (id, header = {}) => ({ id, header: { id, ...header } });

/** 远程宿主标识替身：rc.1/rc.2 `ToolHostTarget` 形态（id 非本机标识，cwd 可选）。 */
const HOST_TARGET = Object.freeze({ id: 'ssh-devbox', cwd: '/home/dev/work' });

/**
 * 轻量 gate 环境：记录本机服务访问次数，供非本机申请「不查询本机同名对象」的断言使用。
 * `spied` 收集对 sessionQuery/workingDirectory/approval/permissionPresets/sessions 的调用。
 * `toolExecHosts` 可选：宿主公开服务 `ctx.toolExecHosts` 的替身（`{ selectionOf(session) }`）。
 */
function gateHarness({ config = Config({}), presets = new Map([['s1', 'auto-approve']]), review, humanHandoff, cwd = 'W:/', toolExecHosts } = {}) {
  const lifecycle = createLifecycle({ stopWaitMs: 100 });
  const live = [session('s1')];
  const spied = [];
  const notices = [];
  const auditEntries = [];
  const reviewCalls = [];
  const humanCalls = [];
  const permissionPresets = {
    current: (s) => { spied.push(['presets.current', s?.id]); return presets.get(s?.id); },
    resolve: (name) => { spied.push(['presets.resolve', name]); return name === 'auto-approve' ? { sandbox: 'workspace-write', approval: 'ask' } : undefined; },
    set: (s, name) => { spied.push(['presets.set', s?.id, name]); },
  };
  const sessionQuery = {
    observeSession: async (id) => { spied.push(['sessionQuery.observeSession', id]); return undefined; },
    readTitleSnapshot: async (id) => { spied.push(['sessionQuery.readTitleSnapshot', id]); return { session: { id } }; },
  };
  const workingDirectory = {
    get: (s) => { spied.push(['workingDirectory.get', s?.id]); return cwd; },
    ensure: async (agent) => { spied.push(['workingDirectory.ensure', agent?.session?.id]); return cwd; },
  };
  const approval = {
    request: async () => 'unavailable',
    setPolicy: (agent, policy) => { spied.push(['approval.setPolicy', agent?.session?.id, policy]); },
  };
  const agents = { get: (id) => { spied.push(['agents.get', id]); return undefined; }, list: () => live.map((item) => ({ id: item.id, session: item })) };
  const base = {
    sessionQuery: () => sessionQuery,
    workingDirectory: () => workingDirectory,
    permissionPresets: () => permissionPresets,
    approval: () => approval,
    agents: () => agents,
    sessions: () => ({ list: () => live, get: (id) => live.find((item) => item.id === id) }),
    shell: () => ({ sandboxMode: 'workspace-write' }),
    intake: () => undefined,
    ...(toolExecHosts === undefined ? {} : { toolExecHosts: () => toolExecHosts }),
  };
  const env = makeCtx();
  const gate = createGate({
    lifecycle,
    config: createConfigGate(config),
    services: base,
    review: async (binding) => { reviewCalls.push(binding); return review ? review(binding) : { kind: 'model-allow' }; },
    humanHandoff: async (binding) => { humanCalls.push(binding); return humanHandoff ? humanHandoff(binding) : { kind: 'human-unavailable' }; },
    log: env.ctx.logger,
    outlets: { audit: (line, entry) => auditEntries.push(entry ?? { reason: line }), notify: (payload) => notices.push(payload) },
  });
  return { env, gate, services: base, spied, notices, auditEntries, reviewCalls, humanCalls };
}

/** 经 tools/pre-execute 写缓存；`exec` 可带 `host` 与 `parent: { token, host }`（rc.1/rc.2 形状）。 */
async function preExecute(gate, sessionObj, callId, { name = 'pwsh', arguments: args = { command: 'Get-ChildItem' }, host, parent } = {}) {
  let nextCalled = 0;
  const result = await gate.onPreExecute({ name, arguments: args, callId, agent: { session: sessionObj }, ...(host === undefined ? {} : { host }), ...(parent === undefined ? {} : { parent }) }, async () => { nextCalled += 1; return 'next'; });
  assert.equal(result, 'next');
  assert.equal(nextCalled, 1, 'pre-execute 只写缓存并 next()');
}

/** 非本机申请交回宿主的共同断言：next() 原样结果、不送审、不交人工、无通知、跳过审计有记录。 */
async function assertHandedBack(h, req, expectedReason) {
  let nextCalls = 0;
  const nextResult = { sentinel: 'host-answer' };
  const outcome = await h.gate.onApprovalRequest(req, async () => { nextCalls += 1; return nextResult; });
  assert.equal(outcome, nextResult, '原样交回宿主，不改写 next() 的结果');
  assert.equal(nextCalls, 1, '只调用一次 next()');
  assert.equal(h.gate.stats.taken, 0, '不接管');
  assert.equal(h.gate.stats.passthrough, 1, '计入交回');
  assert.equal(String(h.gate.stats.lastDecision), `passthrough:${expectedReason}`, '交回原因稳定');
  assert.equal(h.reviewCalls.length, 0, '不调用模型审查');
  assert.equal(h.humanCalls.length, 0, '不交人工');
  assert.equal(h.notices.length, 0, '不发审批通知、不显示卡片');
  const skip = h.auditEntries.find((entry) => entry.action === 'skip' && entry.reason === expectedReason);
  assert.ok(skip, `跳过审计记录 ${expectedReason}`);
  assert.equal(skip.sid, 's1', '跳过审计带会话 id');
  assert.equal(skip.phase, 'screen', '跳过审计在 screen 阶段');
}

/** 断言本机服务没有因非本机申请被查询（design §2.3 第 2 条：不查询本机同名路径或进程）。 */
function assertNoLocalLookup(h) {
  assert.deepEqual(h.spied, [], `不得访问本机对象，实际访问：${JSON.stringify(h.spied)}`);
}

// ── ① 缓存命中且 exec.host 有值 ──────────────────────────────────────────
// （对照工具：`run_code` 这类 `host:'bound'` 工具的 `ToolExecution.host` 来自宿主 pre-execute 的入参；
// 理由为本机形态时同样按 `remote-host` 交回，见 ④）

test('ISS-692 ①：缓存命中且 exec.host 有值（理由为远程描述）→ 原样交回宿主，不送审、不写记录', async () => {
  const h = gateHarness();
  await preExecute(h.gate, session('s1'), 'c-host', { host: HOST_TARGET });
  const req = {
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-host',
    reason: 'escalate sandbox to workspace-write on devbox in /home/dev/work: 写入构建产物',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'remote-host');
  assertNoLocalLookup(h);
  // 缓存没被主机判定消费掉：动作绑定的 take 仍能命中，说明判定只读。
  assert.equal(h.gate.cache.take('s1', 'c-host', 'pwsh').status, 'hit');
});

// ── ② exec.parent.host 有值（程序内调用继承外层目标）────────────────────
// （`dsh-tools/src/pipeline.ts:283–294` 由 `resolveCallHost` 得到嵌套调用的 `exec.parent.host`；远程 `run_code`
// 程序内的工具调用据此继承外层目标）

test('ISS-692 ②：缓存命中且 exec.parent.host 有值（程序内嵌套调用）→ 原样交回宿主', async () => {
  const h = gateHarness();
  await preExecute(h.gate, session('s1'), 'c-parent-host', { parent: { token: { id: 'outer-token' }, host: HOST_TARGET } });
  const req = {
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-parent-host',
    reason: 'escalate sandbox to danger-full-access on devbox in /home/dev/work: 安装依赖',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'remote-parent-host');
  assertNoLocalLookup(h);
});

// ── ③ 缓存未命中，理由带 ` on <host> in <dir> ` 远程描述 ──────────────────

test('ISS-692 ③：缓存未命中而 reason 带远程描述 → 按非本机交回宿主，解析出目标与理由但不访问本机对象', async () => {
  const h = gateHarness();
  const remoteReason = 'escalate sandbox to workspace-write on devbox in /home/dev/work: 写入构建产物: 含冒号';
  const req = {
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-remote-reason',
    reason: remoteReason,
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'remote-reason');
  assertNoLocalLookup(h);
});

test('ISS-692 ③ 补充：远程描述主机或目录里带 `: ` 时缓存不可用仍交回宿主，不猜成本机', async () => {
  const h = gateHarness();
  const req = {
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-remote-colon',
    reason: 'escalate sandbox to workspace-write on dev:box in /home/dev/work: 写入构建产物',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'remote-reason');
  assertNoLocalLookup(h);
});

test('ISS-692 ③ 补充：reason 缺失而展示句为远程句式时同样交回宿主', async () => {
  const h = gateHarness();
  const req = {
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-display-remote',
    displayReason: { en: 'Allow this operation on devbox in /home/dev/work with workspace-write permissions: build output' },
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'remote-reason');
  assertNoLocalLookup(h);
});

// ── ④ 缓存与理由不一致 ───────────────────────────────────────────────────

test('ISS-692 ④：缓存显示本机（host/parentHost 为空）而 reason 为远程描述 → 不一致，交回并记录不一致', async () => {
  const h = gateHarness();
  // 本机缓存：host 与 parentHost 都为空（本机工具的 exec.host / exec.parent 为 undefined）。
  await preExecute(h.gate, session('s1'), 'c-mismatch-local-cache');
  const req = {
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-mismatch-local-cache',
    reason: 'escalate sandbox to workspace-write on devbox in /home/dev/work: 写入构建产物',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'host-reason-mismatch');
  assertNoLocalLookup(h);
});

test('ISS-692 ④：缓存带 `exec.host` 非本机目标而 reason 为本机形态（run_code 程序级升权不写 host 的实际形态）→ 按非本机交回，不改判为不一致', async () => {
  // 依据：`dsh-tool-registry-ptc/src/index.ts:232` 的 `run_code` 声明 `host: 'bound'`，`src/ptc.ts:399–407` 的
  // 程序级 `approveEscalation` 不带 `host`，所以远程执行主机上的 run_code 升权理由恒为本机形态
  // （`dsh-sandbox/src/escalation.ts:253–255` 只在 host 有值时写远程句式）。缓存里的 `exec.host` 是
  // pre-execute 真实收到的 `ToolExecution.host`（`ToolHostTarget`）；理由文本只是可被模型影响的显示文本，
  // 不能拿它把明确的非本机调用改判回本机。
  const h = gateHarness();
  await preExecute(h.gate, session('s1'), 'c-run-code-host', { name: 'run_code', host: HOST_TARGET });
  const req = {
    agent: { session: session('s1') },
    toolName: 'run_code',
    callId: 'c-run-code-host',
    reason: 'escalate sandbox to workspace-write: 编译并把输出写回工作区',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'remote-host');
  assertNoLocalLookup(h);
});

test('ISS-692 ④：缓存带 `exec.parent.host` 非本机目标而 reason 为本机形态（嵌套工具继承外层目标）→ 按非本机交回，不改判为不一致', async () => {
  const h = gateHarness();
  await preExecute(h.gate, session('s1'), 'c-run-code-parent', { name: 'pwsh', parent: { token: { id: 'outer-token' }, host: HOST_TARGET } });
  const req = {
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-run-code-parent',
    reason: 'escalate sandbox to workspace-write: 运行测试',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'remote-parent-host');
  assertNoLocalLookup(h);
});

// ── ⑤ 本机申请仍按既有接管流程处理（对照组）──────────────────────────────

test('ISS-692 ⑤：本机申请（exec.host 与 exec.parent 均为空、本机形态理由）→ 接管、送审、获准结算并记录不变', async () => {
  const h = gateHarness({ review: async () => ({ kind: 'model-allow' }) });
  const base = { name: 'pwsh', arguments: { command: 'npm run build' }, callId: 'c-local' };
  // 与宿主本机工具一致：exec.host 与 exec.parent 都是 undefined。
  await h.gate.onPreExecute({ ...base, agent: { session: session('s1') } }, async () => 'next');
  const req = {
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-local',
    reason: 'escalate sandbox to workspace-write: 写入构建产物',
    signal: new AbortController().signal,
  };
  let nextCalls = 0;
  const outcome = await h.gate.onApprovalRequest(req, async () => { nextCalls += 1; return 'passthrough'; });
  assert.equal(outcome, 'allowed-once', '接管后按模型结论结算，不再交宿主');
  assert.equal(nextCalls, 0, '接管后不调用 next()');
  assert.equal(h.gate.stats.taken, 1, '本机申请照常接管');
  assert.equal(h.gate.stats.passthrough, 0);
  assert.equal(h.reviewCalls.length, 1, '本机申请照常送审');
  assert.equal(h.reviewCalls[0].callId, 'c-local');
  assert.equal(h.reviewCalls[0].arguments.command, 'npm run build');
  assert.ok(h.notices.some((notice) => notice.kind === 'model-allow'), '照常发出结算通知');
  assert.equal(h.auditEntries.some((entry) => entry.action === 'skip'), false, '本机接管没有跳过审计');
  // 通过缓存写的最小记录字段仍与旧线相同：host/parentHost 为空、判定一致。
  const cached = h.gate.cache.take('s1', 'c-local', 'pwsh');
  assert.equal(cached.status, 'hit');
  assert.equal(cached.record.host, undefined);
  assert.equal(cached.record.parentHost, undefined);
});

test('ISS-692 ⑤ 补充：缓存通过 put 预置（无 host 字段）的本机申请仍接管，说明旧缓存形态不受影响', async () => {
  const h = gateHarness({ review: async () => ({ kind: 'model-allow' }) });
  h.gate.cache.put('s1', 'c-legacy', { name: 'pwsh', arguments: { command: 'Get-ChildItem' } });
  const out = await h.gate.onApprovalRequest({
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-legacy',
    reason: 'escalate sandbox to workspace-write: 列出文件',
    signal: new AbortController().signal,
  }, async () => 'passthrough');
  assert.equal(out, 'allowed-once');
  assert.equal(h.reviewCalls.length, 1);
});

// ── ⑥ 非本机申请不查询本机同名对象（路径/进程/日志/目录）────────────────

test('ISS-692 ⑥：非本机申请不查询本机同名对象——本机会话、目录、预设、策略服务都不被访问，含同名路径与进程字样的参数不引起本机调查', async () => {
  // 把本机服务全部换成一旦被调用就记一笔并抛错的实现：非本机申请根本不得到达它们。
  const accessed = [];
  const fail = (label) => () => { accessed.push(label); throw new Error(`must not ${label}`); };
  const services = {
    sessionQuery: () => ({ observeSession: fail('sessionQuery.observeSession'), readTitleSnapshot: fail('sessionQuery.readTitleSnapshot') }),
    workingDirectory: () => ({ get: fail('workingDirectory.get'), ensure: fail('workingDirectory.ensure') }),
    permissionPresets: () => ({ current: fail('permissionPresets.current'), resolve: fail('permissionPresets.resolve'), set: fail('permissionPresets.set') }),
    approval: () => ({ request: fail('approval.request'), setPolicy: fail('approval.setPolicy') }),
    agents: () => ({ get: fail('agents.get'), list: fail('agents.list') }),
    sessions: () => ({ list: fail('sessions.list'), get: fail('sessions.get') }),
    shell: () => ({ sandboxMode: 'workspace-write' }),
    // pre-execute 的接件登记不属于审批期查询：这里不提供，保证缓存写入不被替身干扰。
    intake: () => undefined,
  };
  const lifecycle = createLifecycle({ stopWaitMs: 100 });
  const auditEntries = [];
  const notices = [];
  const reviewCalls = [];
  const gate = createGate({
    lifecycle,
    config: createConfigGate(Config({})),
    services,
    review: async (binding) => { reviewCalls.push(binding); return { kind: 'model-allow' }; },
    log: { warn: () => {}, info: () => {} },
    outlets: { audit: (line, entry) => auditEntries.push(entry ?? { reason: line }), notify: (payload) => notices.push(payload) },
  });
  // 包含本机同名路径与本机进程名/命令字样的申请：这些字样不得引来任何本机查询或调查。
  const localLookingReason = 'escalate sandbox to workspace-write: Get-ChildItem C:\\work\\same-named; Stop-Process -Name node';
  // 这两个是 `ToolExecution.host`/`exec.parent.host` 非本机 + 本机形态理由（程序级升权不写 host）的对照：
  // 判定不依赖本机服务。非本机目标在缓存里时 verdict 是 remote-host / remote-parent-host。
  // 具体工具：`run_code`（`dsh-tool-registry-ptc/src/index.ts:232` `host:'bound'`；`src/ptc.ts:399–407` 程序级
  // 升权请求不带 host）；`pwsh`（`host:'bound'`）在程序内被 `run_code` 调用时继承 `exec.parent.host`。
  const cases = [
    { callId: 'c-nl-host', host: HOST_TARGET, reason: localLookingReason, verdict: 'remote-host' },
    { callId: 'c-nl-parent', parent: { token: { id: 'outer-token' }, host: HOST_TARGET }, reason: localLookingReason, verdict: 'remote-parent-host' },
    { callId: 'c-nl-reason', cache: false, reason: 'escalate sandbox to workspace-write on devbox in /home/dev/work: Get-ChildItem C:\\work\\same-named; Stop-Process -Name node', verdict: 'remote-reason' },
  ];
  for (const item of cases) {
    if (item.cache !== false) {
      const execution = { name: 'pwsh', arguments: { command: 'Get-ChildItem C:\\work\\same-named; Stop-Process -Name node' }, callId: item.callId, agent: { session: session('s1') } };
      if (item.host !== undefined) execution.host = item.host;
      if (item.parent !== undefined) execution.parent = item.parent;
      assert.equal(await gate.onPreExecute(execution, async () => 'next'), 'next');
    }
    let nextCalls = 0;
    const outcome = await gate.onApprovalRequest({
      agent: { session: session('s1') },
      toolName: 'pwsh',
      callId: item.callId,
      reason: item.reason,
      signal: new AbortController().signal,
    }, async () => { nextCalls += 1; return 'host'; });
    assert.equal(outcome, 'host', `${item.callId}: 原样交回宿主`);
    assert.equal(nextCalls, 1);
    assert.equal(String(gate.stats.lastDecision), `passthrough:${item.verdict}`, `${item.callId}: 原因`);
    assert.equal(accessed.length, 0, `${item.callId}: 不得访问任何本机对象，实际访问：${accessed.join(', ')}`);
    assert.equal(reviewCalls.length, 0, `${item.callId}: 不送审`);
    assert.equal(notices.length, 0, `${item.callId}: 无通知`);
    assert.ok(auditEntries.some((entry) => entry.action === 'skip' && entry.reason === item.verdict), `${item.callId}: 跳过审计`);
  }
});

test('ISS-692 ⑥ 本机对照：同样字样的本机申请照常进入预设读取与送审（证明上面的断言不是因为流程整体短路）', async () => {
  const h = gateHarness({ review: async () => ({ kind: 'model-allow' }) });
  await preExecute(h.gate, session('s1'), 'c-local-lookalike');
  const outcome = await h.gate.onApprovalRequest({
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-local-lookalike',
    reason: 'escalate sandbox to workspace-write: Get-ChildItem C:\\work\\same-named; Stop-Process -Name node',
    signal: new AbortController().signal,
  }, async () => 'passthrough');
  assert.equal(outcome, 'allowed-once');
  assert.equal(h.gate.stats.taken, 1);
  assert.ok(h.spied.some(([name]) => name === 'presets.current'), '本机申请确实读取了预设，随后送审');
  assert.equal(h.reviewCalls.length, 1);
});

// ── ⑦ 宿主公开接口 `toolExecHosts.selectionOf` 作为第三个来源 ───────────────

test('ISS-692 ⑦：缓存未命中而宿主公开 `toolExecHosts.selectionOf` 给出会话选择（switch 风格）→ 按非本机交回，理由为本机形态也不接管', async () => {
  // 依据：`dsh-tool-exec-host/src/service.ts:101–109` 的 `selectionOf(session)` 返回 `{host, cwd}` 或本机 `undefined`；
  // 只有 `switch` 风格注册该服务（`src/index.ts:93–99`）；`src/selection.ts:91–94` 读 `workingDirectory.host(session)`。
  const selectionCalls = [];
  const h = gateHarness({ toolExecHosts: { selectionOf: (s) => { selectionCalls.push(s?.id); return { host: 'ssh-devbox', cwd: '/home/dev/work' }; } } });
  // 先不写缓存（或写后删掉）：除选择外没有任何信息；理由为本机形态（程序级升权不写 host）。
  const sessionObj = session('s1');
  const execution = { name: 'run_code', arguments: { code: 'return 1' }, callId: 'c-selection', agent: { session: sessionObj } };
  await h.gate.onPreExecute(execution, async () => 'next');
  h.gate.cache.delete('s1', 'c-selection'); // 模拟缓存未命中/热重载；选择快照仍按同一次调用保留
  const req = {
    agent: { session: sessionObj },
    toolName: 'run_code',
    callId: 'c-selection',
    reason: 'escalate sandbox to workspace-write: 编译并把输出写回工作区',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'selection-remote-host');
  assertNoLocalLookup(h);
  assert.deepEqual(selectionCalls, ['s1'], '只查询一次选择');
  assert.equal(h.gate.hostSelections.take('s1', 'c-selection', 'run_code').status, 'hit', '快照是普通值、同键可读');
  // 调用审批入口后不再次查询宿主服务（快照已固定）。
  assert.deepEqual(selectionCalls, ['s1'], '审批时只用快照');
});

test('ISS-692 ⑦：缓存带本机 `exec.host`/`exec.parent.host` 而理由为本机形态，但选择说非本机（pre-execute 后选择被切换或缓存旧值）→ 按非本机交回', async () => {
  // 缓存命中且 host/parentHost 为空（本机工具），理由本机形态；选择快照给出非本机会话。选择是宿主公开的正向非本机证据，
  // 与缓存本机不矛盾（缓存可能是本机工具/更早的调用状态），选择优先交回，理由见 design §2.3 第 2 条。
  const selectionCalls = [];
  const h = gateHarness({ toolExecHosts: { selectionOf: (s) => { selectionCalls.push(s?.id); return { host: 'ssh-devbox', cwd: '/home/dev/work' }; } } });
  const sessionObj = session('s1');
  await preExecute(h.gate, sessionObj, 'c-selection-hit-local-cache');
  const req = {
    agent: { session: sessionObj },
    toolName: 'pwsh',
    callId: 'c-selection-hit-local-cache',
    reason: 'escalate sandbox to workspace-write: 写入构建产物',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'selection-remote-host');
  assert.deepEqual(selectionCalls, ['s1'], 'pre-execute 取一次选择，审批时不再调用');
  assert.equal(h.gate.cache.take('s1', 'c-selection-hit-local-cache', 'pwsh').status, 'hit', '缓存仍保留（判定只读）');
});

test('ISS-692 ⑦：选择读取抛错 → 不抛给审批、不误用选择；缓存未命中且本机形态理由仍进既有本机流程（未知动作按既有口径结算），远程形态理由仍按 remote-reason 交回', async () => {
  // 选择服务已注册但 selectionOf 抛错：读取失败按「没有结论」处理（不写入快照），判定下一步只有 reason。
  // 两次都构造「只靠选择（无缓存）」的未命中场景（缓存项在审批前清掉），确保判定确实不能误用选择，
  // 也不误读 `hostSelections` 里的旧快照。
  for (const [reason, expected] of [
    ['escalate sandbox to workspace-write: 写入构建产物', 'allowed-once'],
    ['escalate sandbox to workspace-write on devbox in /home/dev/work: 写入构建产物', 'passthrough:remote-reason'],
  ]) {
    const selectionCalls = [];
    const h = gateHarness({ toolExecHosts: { selectionOf: (s) => { selectionCalls.push(s?.id); throw new Error('selection unavailable'); } } });
    const sessionObj = session('s1');
    await preExecute(h.gate, sessionObj, 'c-selection-throws');
    assert.equal(h.gate.cache.take('s1', 'c-selection-throws', 'pwsh').status, 'hit', 'pre-execute 缓存仍写入（错误只在选择读取）');
    assert.equal(h.gate.hostSelections.take('s1', 'c-selection-throws', 'pwsh').status, 'miss', '读取抛错时没有写入选择快照');
    // 删除缓存项模拟缓存未命中/热重载，只剩 reason。
    await preExecute(h.gate, sessionObj, 'c-selection-throws');
    h.gate.cache.delete('s1', 'c-selection-throws');
    const req = { agent: { session: sessionObj }, toolName: 'pwsh', callId: 'c-selection-throws', reason, signal: new AbortController().signal };
    if (expected === 'allowed-once') {
      // 读取选择抛错发生在 pre-execute 期间（try/catch 包住，缓存仍写入）；审批前删除缓存项模拟未命中/热重载，
      // 只剩本机形态理由。判定进入既有本机接管流程（stats.taken 增加、未交回宿主）；缓存未命中时的动作回退
      // 按既有流程结算（没有可回退的 tool/call 就是 rejected），不因选择读取失败而抛错或改判为交回。
      const outcome = await h.gate.onApprovalRequest(req, async () => 'passthrough');
      assert.equal(outcome, 'rejected', '走既有本机接管流程（未知动作按既有流程结算）');
      assert.equal(h.gate.stats.taken, 1, '进入本机接管流程，而不是交回宿主');
      assert.equal(h.gate.stats.passthrough, 0, '不因选择读取失败交回宿主');
    } else {
      await assertHandedBack(h, req, 'remote-reason');
    }
    assert.deepEqual(selectionCalls, ['s1', 's1'], '每次 pre-execute 尝试读取一次，审批时不重试');
  }
});

test('ISS-692 ⑦：选择读取抛错而缓存命中（同次调用已有 exec.host 为空、本机形态理由）→ 不因选择读取失败阻碍既有接管流程，照常送审并结算', async () => {
  const selectionCalls = [];
  const h = gateHarness({ toolExecHosts: { selectionOf: (s) => { selectionCalls.push(s?.id); throw new Error('selection unavailable'); } } });
  const sessionObj = session('s1');
  await preExecute(h.gate, sessionObj, 'c-selection-throws-cached');
  const req = {
    agent: { session: sessionObj },
    toolName: 'pwsh',
    callId: 'c-selection-throws-cached',
    reason: 'escalate sandbox to workspace-write: 写入构建产物',
    signal: new AbortController().signal,
  };
  const outcome = await h.gate.onApprovalRequest(req, async () => 'passthrough');
  assert.equal(outcome, 'allowed-once', '缓存命中、选择读取失败仍按本机接管并送审获准');
  assert.equal(h.gate.stats.taken, 1);
  assert.equal(h.gate.stats.passthrough, 0);
  assert.equal(h.reviewCalls.length, 1, '读取失败不阻断送审');
  assert.deepEqual(selectionCalls, ['s1']);
  assert.equal(h.gate.hostSelections.take('s1', 'c-selection-throws-cached', 'pwsh').status, 'miss');
});

test('ISS-692 端到端：非本机申请不产生插件审查记录（reviews 无新行），跳过按既有口径聚合进入审计', async () => {
  let reviewCalls = 0;
  const h = runtimeHarness({
    config: { enabled: true, reviewer: { model: 'p/reviewer' }, trigger: { presets: ['auto-approve'] } },
    records: true,
    review: async () => { reviewCalls += 1; return { kind: 'model-allow' }; },
  });
  try {
    const requestSession = rtSession('s1', {});
    // ① 缓存带非本机目标（`ToolExecution.host = ToolHostTarget`，`run_code` 这类 `host:'bound'` 工具的
    // pre-execute 真实入参形态）；理由为本机形态（程序级升权不写 host）→ 按非本机交回（remote-host）。
    await h.runtime.onPreExecute({ name: 'run_code', arguments: { code: 'return 1' }, callId: 'c-e2e-host', agent: { session: requestSession }, host: HOST_TARGET }, async () => 'next');
    let nextCalls = 0;
    const out1 = await h.runtime.onApprovalRequest(rtEscalationReq(requestSession, 'c-e2e-host', 'run_code', {
      reason: 'escalate sandbox to workspace-write: 编译并把输出写回工作区',
    }), async () => { nextCalls += 1; return 'allowed-once'; });
    assert.equal(out1, 'allowed-once', '交回宿主，不改写 next 结果');
    assert.equal(nextCalls, 1);
    // ③ 缓存未命中、理由带远程描述 → 交回。
    const out2 = await h.runtime.onApprovalRequest(rtEscalationReq(requestSession, 'c-e2e-reason', 'pwsh', {
      reason: 'escalate sandbox to workspace-write on devbox in /home/dev/work: 写入构建产物',
    }), async () => 'allowed-once');
    assert.equal(out2, 'allowed-once');
    assert.equal(reviewCalls, 0, '两次都没有调用审查模型');
    await h.runtime.idle();
    // 审查记录目录没有任何 s1 行；目录不存在或为空都表示没有插件审查记录。
    const s1Records = join(h.recordsDir, 's1.jsonl');
    assert.equal(existsSync(s1Records), false, '没有写入插件审查记录');
    const listed = await h.runtime.traceRecords('s1');
    assert.equal(listed.status, 'ok', '读取记录列表正常');
    assert.equal(listed.records.length, 0, '插件审查记录为空');
    // 跳过按既有口径（sid+reason 聚合）在 flush 后进入审计出口；不要求逐条。
    await h.runtime.audit.flush();
    const skipLines = h.auditLines.filter((line) => /action=skip/u.test(line));
    assert.ok(skipLines.some((line) => /skipped x\d+: remote-host/u.test(line)), `非本机目标交回有聚合跳过审计，实际：${JSON.stringify(skipLines)}`);
    assert.ok(skipLines.some((line) => /skipped x\d+: remote-reason/u.test(line)), '远程描述交回有聚合跳过审计');
    assert.equal(skipLines.some((line) => /skipped x\d+: host-reason-mismatch/u.test(line)), false, '这两个对照都不记为不一致');
    for (const line of skipLines) assert.match(line, /sid=s1/u, '跳过审计行带 sid');
  } finally {
    await h.runtime.stop();
    h.cleanup();
  }
});
