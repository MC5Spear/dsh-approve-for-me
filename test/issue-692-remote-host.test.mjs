// ISS-692：非本机执行的沙箱升权申请交回宿主（design §2.2 第 3 行、§2.3 第 2 条、§2.6「执行主机」）。
// 来源与对照：旁路缓存的 `exec.host` / `exec.parent.host`（pre-execute 写）与 reason 文本的远程描述；
// 缓存本机 + 理由远程不一致；缓存明确非本机 + 本机形态理由（程序级升权不写 host）仍按非本机交回；
// 本机申请仍按既有接管流程处理；非本机申请不查询本机同名对象。
// 宿主形态：`pwsh` 未声明 host，只能本机运行；`run_code`、`bash`、`write` 等声明 host:'bound'，可运行在
// 远程执行主机上；嵌套在远程程序内的 host:'bound' 调用同时带 host 与 parent.host（见各段注释）。
// 远程标识用替身字段模拟（宿主 0.3.0-rc.1/rc.2 的 ToolHostTarget），不依赖真实远程工具实例。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLifecycle } from '../lib/core/lifecycle.js';
import { createGate } from '../lib/gate.js';
import { createConfigGate } from '../lib/index.js';
import { Config } from '../lib/config.js';
import { HOST_VERDICTS, classifyHost, hasHostTarget } from '../lib/core/host-selection.js';
import { identifyEscalation } from '../lib/core/escalation.js';
import { makeCtx, localToolDefinition, localActionRecord } from './helpers/core-ctx.mjs';
import { harness as runtimeHarness, escalationReq as rtEscalationReq, session as rtSession } from './helpers/runtime-harness.mjs';

const session = (id, header = {}) => ({ id, header: { id, ...header } });

/** 远程宿主标识替身：rc.1/rc.2 `ToolHostTarget` 形态（id 非本机标识，cwd 可选）。 */
const HOST_TARGET = Object.freeze({ id: 'ssh-devbox', cwd: '/home/dev/work' });

/**
 * 轻量 gate 环境：记录本机服务访问次数，供非本机申请「不查询本机同名对象」的断言使用。
 * `spied` 收集对 sessionQuery/workingDirectory/approval/permissionPresets/sessions 的调用。
 */
function gateHarness({ config = Config({}), presets = new Map([['s1', 'auto-approve']]), review, humanHandoff, cwd = 'W:/' } = {}) {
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
async function preExecute(gate, sessionObj, callId, { name = 'pwsh', arguments: args = { command: 'Get-ChildItem' }, host, parent, definition = localToolDefinition(name) } = {}) {
  let nextCalled = 0;
  const result = await gate.onPreExecute({ name, definition, arguments: args, callId, agent: { session: sessionObj }, ...(host === undefined ? {} : { host }), ...(parent === undefined ? {} : { parent }) }, async () => { nextCalled += 1; return 'next'; });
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
// （`bash` 声明 `host:'bound'`（rc.1/rc.2 `dsh-tool-bash/src/index.ts:600`），在远程执行主机上运行时
// `exec.host` 是本次调用目标，升权审批带执行主机（同文件 338–348 行；`dsh-sandbox/src/escalation.ts:253–255`
// 据此写远程句式）。`run_code` 程序级升权的理由恒为本机形态，见 ④）

test('ISS-692 ①：缓存命中且 exec.host 有值（理由为远程描述）→ 原样交回宿主，不送审、不写记录', async () => {
  const h = gateHarness();
  await preExecute(h.gate, session('s1'), 'c-host', { name: 'bash', arguments: { command: 'npm run build' }, host: HOST_TARGET });
  const req = {
    agent: { session: session('s1') },
    toolName: 'bash',
    callId: 'c-host',
    reason: 'escalate sandbox to workspace-write on devbox in /home/dev/work: 写入构建产物',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'remote-host');
  assertNoLocalLookup(h);
  // 缓存没被主机判定消费掉：动作绑定的 take 仍能命中，说明判定只读。
  assert.equal(h.gate.cache.take('s1', 'c-host', 'bash').status, 'hit');
});

// ── ② exec.parent.host 有值（远程程序内嵌套调用）──────────────────────────
// （远程 `run_code` 程序内的嵌套 `host:'bound'` 调用（如 `write`，`dsh-tool-fs/src/write.ts:109`）由
// `dsh-tool-registry-ptc/src/ptc.ts:576–577` 带上 `parent: { token, host: 外层执行主机 }`，
// `dsh-tools/src/pipeline.ts:283–293` 把 `exec.host` 也继承为 `exec.parent.host`；缓存里两者同时有值，
// 判定按顺序先看 host → remote-host。`pwsh` 未声明 host（`dsh-tool-pwsh/src/index.ts:429–430`），
// 远程程序内嵌套时会先被 `pipeline.ts:290–292` 以 HOST_UNSUPPORTED 拒绝，不会到达 pre-execute/审批）

test('ISS-692 ②：缓存命中且 exec.parent.host 有值（远程程序内嵌套调用）→ 按非本机原样交回宿主', async () => {
  const h = gateHarness();
  await preExecute(h.gate, session('s1'), 'c-parent-host', { name: 'write', arguments: { path: '/home/dev/work/out.txt', content: 'out' }, host: HOST_TARGET, parent: { token: { id: 'outer-token' }, host: HOST_TARGET } });
  const req = {
    agent: { session: session('s1') },
    toolName: 'write',
    callId: 'c-parent-host',
    reason: 'escalate sandbox to danger-full-access on devbox in /home/dev/work: 安装依赖',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'remote-host');
  assertNoLocalLookup(h);
  const cached = h.gate.cache.take('s1', 'c-parent-host', 'write');
  assert.equal(cached.status, 'hit', '判定只读，缓存仍可读');
  assert.equal(cached.record.host, HOST_TARGET, '嵌套调用继承的本次目标');
  assert.equal(cached.record.parentHost, HOST_TARGET, '外层调用目标');
});

test('ISS-692 ② 补充：缓存只有 parentHost 非本机（远程程序内嵌套 explicit/independent 调用的 pre-execute 形态）→ 判定保留 remote-parent-host 分支', () => {
  // `list_host` 声明 host:'independent'（`dsh-tool-exec-host/src/list-host.ts:14`）；远程程序内嵌套调用时
  // `pipeline.ts:284` 让 `exec.host` 为空，`ptc.ts:576–577` 仍把外层目标写进 `parent.host`。这些工具目前
  // 不发起沙箱升权，这里直接核对判定函数：host 为空而 parentHost 非本机时按 parentHost 交回，
  // 理由恒为本机形态也不改判为不一致；理由带远程形态时同样先按 parentHost。
  const local = identifyEscalation({ reason: 'escalate sandbox to workspace-write: 写入构建产物' });
  const remote = identifyEscalation({ reason: 'escalate sandbox to workspace-write on devbox in /home/dev/work: 写入构建产物' });
  for (const escalation of [local, remote]) {
    assert.deepEqual(
      classifyHost({ cacheStatus: 'hit', record: { host: undefined, parentHost: HOST_TARGET }, escalation }),
      { local: false, verdict: HOST_VERDICTS.remoteParentHost },
    );
  }
  // 对照：缓存明确本机（实际执行对象与工具定义证明本机）而理由为远程形态 → mismatch。
  assert.deepEqual(
    classifyHost({ cacheStatus: 'hit', record: localActionRecord({ name: 'pwsh', host: undefined, parentHost: undefined }), escalation: remote }),
    { local: false, verdict: HOST_VERDICTS.mismatch },
  );
});

test('ISS-692 ② 补充：hasHostTarget 只有 undefined/null 表示无目标，契约外取值按非本机交回', () => {
  assert.equal(hasHostTarget(HOST_TARGET), true, '对象');
  assert.equal(hasHostTarget('ssh-devbox'), true, '非空字符串');
  assert.equal(hasHostTarget(undefined), false, 'undefined 无目标');
  assert.equal(hasHostTarget(null), false, 'null 无目标');
  const contractOut = [false, true, 0, 1, Number.NaN, '', '   ', [], {}, { id: 123 }, { id: '' }];
  for (const value of contractOut) {
    assert.equal(hasHostTarget(value), true, `契约外取值按有目标：${JSON.stringify(value)}`);
  }
  const local = identifyEscalation({ reason: 'escalate sandbox to workspace-write: 写入构建产物' });
  for (const value of contractOut) {
    assert.deepEqual(
      classifyHost({ cacheStatus: 'hit', record: { host: value, parentHost: undefined }, escalation: local }),
      { local: false, verdict: HOST_VERDICTS.remoteHost },
      `host 契约外取值交回：${JSON.stringify(value)}`,
    );
    assert.deepEqual(
      classifyHost({ cacheStatus: 'hit', record: { host: undefined, parentHost: value }, escalation: local }),
      { local: false, verdict: HOST_VERDICTS.remoteParentHost },
      `parentHost 契约外取值交回：${JSON.stringify(value)}`,
    );
  }
});

// ── ② 补充：真实入口的 `remote-parent-host`（list_host 嵌套在远程程序内）──────

test('ISS-692 ② 补充：list_host 嵌套在远程程序内（只有 parent.host）经审批入口按 remote-parent-host 原样交回', async () => {
  // `list_host` 声明 host:'independent'（rc.1/rc.2 `dsh-tool-exec-host/src/list-host.ts:14`）；
  // 远程程序内嵌套调用时 `pipeline.ts:284` 让本次 `exec.host` 为空，`ptc.ts:576–577` 把外层执行
  // 主机写进 `parent.host`。这是 `remote-parent-host` 判定码在真实入口上的形态。
  const h = gateHarness();
  await preExecute(h.gate, session('s1'), 'c-list-host-parent', { name: 'list_host', arguments: {}, parent: { token: { id: 'outer-token' }, host: HOST_TARGET } });
  const req = {
    agent: { session: session('s1') },
    toolName: 'list_host',
    callId: 'c-list-host-parent',
    reason: 'escalate sandbox to workspace-write: 列出 /home/dev/work',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'remote-parent-host');
  assertNoLocalLookup(h);
  const cached = h.gate.cache.take('s1', 'c-list-host-parent', 'list_host');
  assert.equal(cached.status, 'hit', '判定只读，缓存仍可读');
  assert.equal(cached.record.host, undefined, '本次调用没有 host');
  assert.equal(cached.record.parentHost, HOST_TARGET, '外层程序目标');
});

// ── ③ 缓存未命中，理由带 ` on <host> in <dir> ` 远程描述 ──────────────────

test('ISS-692 ③：缓存未命中而 reason 带远程描述 → 按非本机交回宿主，解析出目标与理由但不访问本机对象', async () => {
  const h = gateHarness();
  const remoteReason = 'escalate sandbox to workspace-write on devbox in /home/dev/work: 写入构建产物: 含冒号';
  const req = {
    agent: { session: session('s1') },
    toolName: 'bash',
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
    toolName: 'bash',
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
    toolName: 'bash',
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

// ── ⑤ 本机申请仍按既有接管流程处理（对照组）──────────────────────────────

test('ISS-692 ⑤：本机申请（exec.host 与 exec.parent 均为空、本机形态理由）→ 接管、送审、获准结算并记录不变', async () => {
  const h = gateHarness({ review: async () => ({ kind: 'model-allow' }) });
  await preExecute(h.gate, session('s1'), 'c-local', { name: 'pwsh', arguments: { command: 'npm run build' } });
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

test('ISS-692 ⑤ 补充：工具定义无法证明本机执行（缺失、名称不符、explicit/independent、非法模式）→ 原样交回 unknown-host，不查询本机对象', async () => {
  const variants = [
    { label: 'definition-missing', definition: null },
    { label: 'definition-name-mismatch', definition: { name: 'bash', host: 'bound' } },
    { label: 'definition-explicit', definition: { name: 'pwsh', host: 'explicit' } },
    { label: 'definition-independent', definition: { name: 'pwsh', host: 'independent' } },
    { label: 'definition-invalid-mode', definition: { name: 'pwsh', host: 'elsewhere' } },
  ];
  for (const item of variants) {
    const h = gateHarness({ review: async () => ({ kind: 'model-allow' }) });
    await preExecute(h.gate, session('s1'), `c-${item.label}`, { name: 'pwsh', definition: item.definition });
    const req = {
      agent: { session: session('s1') },
      toolName: 'pwsh',
      callId: `c-${item.label}`,
      reason: 'escalate sandbox to workspace-write: 写入构建产物',
      signal: new AbortController().signal,
    };
    await assertHandedBack(h, req, 'unknown-host');
    assertNoLocalLookup(h);
    assert.equal(h.reviewCalls.length, 0, `${item.label}: 不送审`);
  }
});

test('ISS-692 ⑤ 补充：缓存未命中 + 本机形态理由不是本机证据 → 原样交回 unknown-host，不查询本机对象、不送审、不写记录', async () => {
  const h = gateHarness({ review: async () => { throw new Error('must not review'); } });
  const req = {
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-cache-miss-local',
    reason: 'escalate sandbox to workspace-write: 写入构建产物',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'unknown-host');
  assertNoLocalLookup(h);
  assert.equal(h.reviewCalls.length, 0);
  assert.equal(h.humanCalls.length, 0);
  assert.equal(h.notices.length, 0);
  // 缓存未命中无记录可被主机判定消费；后续同一请求仍按未知交回，不会因前一次变成缓存命中或写记录。
  h.gate.stats.passthrough = 0;
  await assertHandedBack(h, req, 'unknown-host');
});

test('ISS-692 ⑤ 补充：嵌套本机调用须带父执行令牌才能证明本机；缺父令牌交回 unknown-host，带令牌按本机接管', async () => {
  const missingToken = gateHarness({ review: async () => ({ kind: 'model-allow' }) });
  await preExecute(missingToken.gate, session('s1'), 'c-nested-no-token', { name: 'pwsh', parent: {} });
  await assertHandedBack(missingToken, {
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-nested-no-token',
    reason: 'escalate sandbox to workspace-write: 写入构建产物',
    signal: new AbortController().signal,
  }, 'unknown-host');
  assertNoLocalLookup(missingToken);

  const nested = gateHarness({ review: async () => ({ kind: 'model-allow' }) });
  await preExecute(nested.gate, session('s1'), 'c-nested-local', { name: 'write', parent: { token: { id: 'outer-token' } } });
  const outcome = await nested.gate.onApprovalRequest({
    agent: { session: session('s1') },
    toolName: 'write',
    callId: 'c-nested-local',
    reason: 'escalate sandbox to workspace-write: 写入构建产物',
    signal: new AbortController().signal,
  }, async () => 'passthrough');
  assert.equal(outcome, 'allowed-once', '外层本机、带父令牌的嵌套本机调用仍接管');
  assert.equal(nested.reviewCalls.length, 1);
});

test('ISS-692 ⑤ 补充：没有执行对象/定义证据的旧缓存形态不能证明本机，原样交回宿主且不查询本机对象', async () => {
  const h = gateHarness({ review: async () => ({ kind: 'model-allow' }) });
  h.gate.cache.put('s1', 'c-legacy', { name: 'pwsh', arguments: { command: 'Get-ChildItem' } });
  const req = {
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-legacy',
    reason: 'escalate sandbox to workspace-write: 列出文件',
    signal: new AbortController().signal,
  };
  await assertHandedBack(h, req, 'unknown-host');
  assertNoLocalLookup(h);
  assert.equal(h.reviewCalls.length, 0);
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
  const localLookingCommand = 'Get-ChildItem C:\\work\\same-named; Stop-Process -Name node';
  const localLookingReason = `escalate sandbox to workspace-write: ${localLookingCommand}`;
  const remoteLookingReason = `escalate sandbox to workspace-write on devbox in /home/dev/work: ${localLookingCommand}`;
  // 这三个是宿主会产生的非本机执行形态（判定不依赖本机服务）：
  // - `run_code` 声明 host:'bound'（`dsh-tool-registry-ptc/src/index.ts:232`），远程执行时 exec.host 是本次
  //   目标；程序级升权请求不带 host（`src/ptc.ts:399–407`），理由恒为本机形态 → remote-host。
  // - 远程 `run_code` 程序内的嵌套 `host:'bound'` 工具（`bash`，`dsh-tool-bash/src/index.ts:600`）由
  //   `ptc.ts:576–577` 带上 parent.host，`pipeline.ts:283–293` 把 exec.host 继承为同一目标；缓存里两者
  //   都有值，按顺序判为 remote-host（`pwsh` 未声明 host，`dsh-tool-pwsh/src/index.ts:429–430`，远程
  //   嵌套时在 `pipeline.ts:290–292` 被 HOST_UNSUPPORTED 拒绝，不会到达审批）。
  // - 缓存未命中、理由带远程描述（第三方直接发起等） → remote-reason。
  const cases = [
    { callId: 'c-nl-host', name: 'run_code', arguments: { code: localLookingCommand }, host: HOST_TARGET, reason: localLookingReason, verdict: 'remote-host' },
    { callId: 'c-nl-parent', name: 'bash', arguments: { command: localLookingCommand }, host: HOST_TARGET, parent: { token: { id: 'outer-token' }, host: HOST_TARGET }, reason: remoteLookingReason, verdict: 'remote-host' },
    { callId: 'c-nl-reason', name: 'pwsh', arguments: { command: localLookingCommand }, cache: false, reason: remoteLookingReason, verdict: 'remote-reason' },
  ];
  for (const item of cases) {
    if (item.cache !== false) {
      const execution = { name: item.name, definition: localToolDefinition(item.name), arguments: item.arguments, callId: item.callId, agent: { session: session('s1') } };
      if (item.host !== undefined) execution.host = item.host;
      if (item.parent !== undefined) execution.parent = item.parent;
      assert.equal(await gate.onPreExecute(execution, async () => 'next'), 'next');
    }
    let nextCalls = 0;
    const outcome = await gate.onApprovalRequest({
      agent: { session: session('s1') },
      toolName: item.name,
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

test('ISS-692 ⑥ 补充：可读日志里有同名动作请求但缓存未命中，位置未知仍交回宿主，不读日志、不查本机对象', async () => {
  const accessed = [];
  const fail = (label) => () => { accessed.push(label); throw new Error(`must not ${label}`); };
  const lifecycle = createLifecycle({ stopWaitMs: 100 });
  const auditEntries = [];
  const notices = [];
  const reviewCalls = [];
  const gate = createGate({
    lifecycle,
    config: createConfigGate(Config({})),
    services: {
      sessionQuery: () => ({
        observeSession: async () => {
          accessed.push('sessionQuery.observeSession');
          return {
            header: { id: 's1' },
            events: [{ type: 'tool/call', seq: 1, data: { callId: 'c-log-only', name: 'pwsh', arguments: '{"command":"Get-ChildItem"}' } }],
            [Symbol.dispose]: () => {},
          };
        },
        readTitleSnapshot: fail('sessionQuery.readTitleSnapshot'),
      }),
      workingDirectory: () => ({ get: fail('workingDirectory.get'), ensure: fail('workingDirectory.ensure') }),
      permissionPresets: () => ({ current: fail('permissionPresets.current'), resolve: fail('permissionPresets.resolve'), set: fail('permissionPresets.set') }),
      approval: () => ({ request: fail('approval.request'), setPolicy: fail('approval.setPolicy') }),
      agents: () => ({ get: fail('agents.get'), list: fail('agents.list') }),
      sessions: () => ({ list: fail('sessions.list'), get: fail('sessions.get') }),
      shell: () => ({ sandboxMode: 'workspace-write' }),
      intake: () => undefined,
    },
    review: async (binding) => { reviewCalls.push(binding); return { kind: 'model-allow' }; },
    log: { warn: () => {}, info: () => {} },
    outlets: { audit: (line, entry) => auditEntries.push(entry ?? { reason: line }), notify: (payload) => notices.push(payload) },
  });
  let nextCalls = 0;
  const sentinel = { host: 'answer' };
  const out = await gate.onApprovalRequest({
    agent: { session: session('s1') },
    toolName: 'pwsh',
    callId: 'c-log-only',
    reason: 'escalate sandbox to workspace-write: 列出目录',
    signal: new AbortController().signal,
  }, async () => { nextCalls += 1; return sentinel; });
  assert.equal(out, sentinel, '原样交回宿主');
  assert.equal(nextCalls, 1);
  assert.equal(gate.stats.taken, 0);
  assert.equal(String(gate.stats.lastDecision), 'passthrough:unknown-host');
  assert.deepEqual(accessed, [], `不读日志、不查本机对象，实际访问：${accessed.join(', ')}`);
  assert.equal(reviewCalls.length, 0);
  assert.equal(notices.length, 0);
  assert.ok(auditEntries.some((entry) => entry.action === 'skip' && entry.reason === 'unknown-host'));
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
    await h.runtime.onPreExecute({ name: 'run_code', definition: { name: 'run_code', host: 'bound' }, arguments: { code: 'return 1' }, callId: 'c-e2e-host', agent: { session: requestSession }, host: HOST_TARGET }, async () => 'next');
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
    // ④ 缓存未命中、理由为本机形态（丢失执行对象后从日志/回调恢复的典型形态）→ 位置未知交回，不盲接管。
    const out3 = await h.runtime.onApprovalRequest(rtEscalationReq(requestSession, 'c-e2e-local-miss', 'pwsh', {
      reason: 'escalate sandbox to workspace-write: 写入构建产物',
    }), async () => 'allowed-once');
    assert.equal(out3, 'allowed-once');
    assert.equal(String(h.runtime.gate.stats.lastDecision), 'passthrough:unknown-host');
    assert.equal(reviewCalls, 0, '三次都没有调用审查模型');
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
    assert.ok(skipLines.some((line) => /skipped x\d+: unknown-host/u.test(line)), '缓存未命中本机形态理由交回有聚合跳过审计');
    assert.equal(skipLines.some((line) => /skipped x\d+: host-reason-mismatch/u.test(line)), false, '这两个对照都不记为不一致');
    for (const line of skipLines) assert.match(line, /sid=s1/u, '跳过审计行带 sid');
  } finally {
    await h.runtime.stop();
    h.cleanup();
  }
});
