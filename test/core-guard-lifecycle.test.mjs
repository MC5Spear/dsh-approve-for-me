// 宿主守卫、生命周期与入口接线（design §2.10、§11.1、§11.4；INV-12）。
//
// 运行：node --import ./tools/_host-hooks.mjs --test --experimental-test-isolation=none test/core-guard-lifecycle.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { DATA_SENDING_BASELINE, GUARD_PACKAGES, STOP_WAIT_MS } from '../lib/core/constants.js';
import { admissionOf, checkHostTree, locatePackage, normalizeDeclaration, treeRootOf } from '../lib/core/host-guard.js';
import { createLifecycle } from '../lib/core/lifecycle.js';
import { Config, normalizeConfig } from '../lib/config.js';
import { apply, coreOf, createConfigGate, rawUserConfigOf } from '../lib/index.js';
import { makeCtx, memFs, withoutUncaught } from './helpers/core-ctx.mjs';

const SET = '0.2.1-rc.1 || 0.2.1-rc.2 || 0.2.1-rc.3 || 0.2.1-rc.4 || 0.2.1-rc.5';
const pkgOf = (engines = SET, llm = SET, typert = SET) => ({ engines: { dsh: engines }, peerDependencies: { '@deepseek-ai/dsh-llm': llm, '@deepseek-ai/dsh-typert-protocol': typert } });

/** 假宿主树：每个包一个物理目录，可指定版本与树名。 */
function fakeTree({ version = '0.2.1-rc.5', trees = {}, names = {}, missing = [] } = {}) {
  const roots = {};
  const resolve = (specifier) => {
    const short = specifier.split('/').at(-1);
    if (missing.includes(specifier)) throw new Error(`Cannot find package '${specifier}'`);
    const tree = trees[specifier] ?? 'host';
    const root = roots[tree] ??= pathToFileURL(`D:/fake/${tree}/node_modules/`).href;
    return `${root}${specifier}/lib/index.js`;
  };
  const readManifest = (packageDir) => {
    const short = packageDir.split('/').filter(Boolean).at(-1);
    const spec = GUARD_PACKAGES.find((name) => name.endsWith(`/${short}`));
    return { name: names[spec] ?? spec, version: typeof version === 'string' ? version : version[spec] };
  };
  return { resolve, readManifest, realpath: (p) => p };
}

// ── 宿主守卫 ───────────────────────────────────────────────────────────

test('准入声明归一：精确版本以 || 连接；缺席、范围、前导 v、构建元数据都拒绝', () => {
  assert.deepEqual(normalizeDeclaration(SET, 'x'), { ok: true, versions: ['0.2.1-rc.1', '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4', '0.2.1-rc.5'] });
  for (const bad of [undefined, null, 7, '', '^0.2.1-rc.2', 'v0.2.1-rc.2', '>=0.2.1', '0.2.1-rc.2+build', '0.2.1-rc.2 ||', '0.2.x']) {
    assert.equal(normalizeDeclaration(bad, 'x').ok, false, `${String(bad)} 应拒绝`);
  }
  assert.deepEqual(admissionOf(pkgOf()), { ok: true, members: ['0.2.1-rc.1', '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4', '0.2.1-rc.5'] });
  const diverged = admissionOf(pkgOf(`${SET} || 0.2.1-rc.6`));
  assert.equal(diverged.ok, false);
  assert.match(diverged.errors.join('；'), /仅 engines\.dsh 有 0\.2\.1-rc\.6/u);
  const missing = { engines: { dsh: SET }, peerDependencies: { '@deepseek-ai/dsh-llm': SET } };
  assert.equal(admissionOf(missing).errors[0], 'peerDependencies.@deepseek-ai/dsh-typert-protocol 未声明任何版本');
});

test('包目录定位：按 node_modules/@deepseek-ai/<name>/ 段定位，不逐级向上误命中外层 manifest', () => {
  const located = locatePackage('file:///D:/x/.pnpm/a/node_modules/@deepseek-ai/dsh-llm/lib/index.js', '@deepseek-ai/dsh-llm');
  assert.equal(located.packageDir, 'file:///D:/x/.pnpm/a/node_modules/@deepseek-ai/dsh-llm');
  assert.equal(located.treeDir, 'file:///D:/x/.pnpm/a/node_modules');
  assert.equal(locatePackage('file:///D:/x/other/index.js', '@deepseek-ai/dsh-llm'), undefined);
  assert.equal(locatePackage('', '@deepseek-ai/dsh-llm'), undefined);
});

test('树根推导（独立反例）：rc 与 pnpm 布局通过；符号链接指向不同发布目录判混树；realpath 失败退回字面路径', () => {
  assert.equal(treeRootOf('/releases/dsh-0.2.1-rc.5/node_modules/@deepseek-ai/dsh-llm'), '/releases/dsh-0.2.1-rc.5');
  assert.equal(treeRootOf('D:\\releases\\dsh-0.2.1-rc.5\\node_modules\\@deepseek-ai\\dsh-llm\\'), 'D:/releases/dsh-0.2.1-rc.5');
  assert.equal(treeRootOf('/app/node_modules/.pnpm/@deepseek-ai+dsh-llm@0.2.1-rc.5/node_modules/@deepseek-ai/dsh-llm'), '/app/node_modules', 'pnpm 各包展开后落在同一 node_modules 下');
  assert.equal(treeRootOf('/no/modules/here'), '/no/modules/here');
  const readManifest = (packageDir) => ({ name: `@deepseek-ai/${String(packageDir.replace(/\\/g, '/')).split('/').at(-1)}`, version: '0.2.1-rc.5' });
  const resolve = (name) => `file:///app/node_modules/${name}/lib/index.js`;
  // pnpm 布局：解析结果是符号链接，realpath 落到同一 .pnpm 下 → 同树通过（旧法按字面 treeDir 比较也能过，这里核对物理路径比较不放行错树）。
  const pnpm = checkHostTree({ pkg: pkgOf(), resolve, readManifest, realpath: (p) => `/app/node_modules/.pnpm/@deepseek-ai+${String(p).split('/').at(-1)}@0.2.1-rc.5/node_modules/@deepseek-ai/${String(p).split('/').at(-1)}` });
  assert.equal(pnpm.ok, true);
  assert.equal(pnpm.packages[0].tree, '/app/node_modules');
  // 同一字面 node_modules，但两个包的符号链接指向 rc.2 发布目录、另两个指向 rc.5：版本相同也必须判混树。
  const shortOf = (p) => String(p).split('/').at(-1);
  const split = checkHostTree({
    pkg: pkgOf(),
    resolve,
    readManifest,
    realpath: (p) => `/releases/${['dsh-llm', 'dsh-typert-protocol'].includes(shortOf(p)) ? 'rc.2' : 'rc.5'}/node_modules/@deepseek-ai/${shortOf(p)}`,
  });
  assert.equal(split.ok, false);
  assert.match(split.reason, /混树/u);
  assert.match(split.reason, /rc\.2 ≠ \/releases\/rc\.5|rc\.5 ≠ \/releases\/rc\.2/u, '原因写明两个物理树');
  // realpath 抛错：退回字面路径，不因此放行或误拒同树。
  const fallback = checkHostTree({ pkg: pkgOf(), resolve, readManifest, realpath: () => { throw new Error('EPERM'); } });
  assert.equal(fallback.ok, true);
  // 混版仍先于混树报告（按包序逐项核对）。
  const mixed = checkHostTree({ pkg: pkgOf(), resolve, readManifest: (packageDir) => ({ name: readManifest(packageDir).name, version: shortOf(packageDir) === 'dsh-llm' ? '0.2.1-rc.2' : '0.2.1-rc.5' }), realpath: (p) => `/releases/${shortOf(p) === 'dsh-llm' ? 'rc.2' : 'rc.5'}/node_modules/@deepseek-ai/${shortOf(p)}` });
  assert.equal(mixed.ok, false);
  assert.match(mixed.reason, /混版/u);
});

test('守卫判定：同版同树通过；混版、混树、不在集合、解析失败、包名不符都拒绝并给出原因', () => {
  const ok = checkHostTree({ pkg: pkgOf(), ...fakeTree() });
  assert.equal(ok.ok, true);
  assert.equal(ok.packages.length, GUARD_PACKAGES.length);
  assert.equal(ok.packages[0].version, '0.2.1-rc.5');

  const mixedVersion = checkHostTree({ pkg: pkgOf(), ...fakeTree({ version: { '@deepseek-ai/dsh-llm': '0.2.1-rc.4', '@deepseek-ai/dsh-typert-protocol': '0.2.1-rc.5', '@deepseek-ai/dsh-llm-deepseek': '0.2.1-rc.5', '@deepseek-ai/dsh-launch-environment': '0.2.1-rc.5' } }) });
  assert.equal(mixedVersion.ok, false);
  assert.match(mixedVersion.reason, /混版/u);
  assert.equal(mixedVersion.packages.length, GUARD_PACKAGES.length, '先核对全部实体再判定，失败时仍返回每个包的实际版本与来源');

  const mixedTree = checkHostTree({ pkg: pkgOf(), ...fakeTree({ trees: { '@deepseek-ai/dsh-llm-deepseek': 'other' } }) });
  assert.equal(mixedTree.ok, false);
  assert.match(mixedTree.reason, /混树/u);

  const outside = checkHostTree({ pkg: pkgOf(), ...fakeTree({ version: '0.2.1-rc.6' }) });
  assert.equal(outside.ok, false);
  assert.match(outside.reason, /不在准入集合/u);
  assert.equal(outside.members.includes('0.2.1-rc.6'), false);

  const unresolved = checkHostTree({ pkg: pkgOf(), ...fakeTree({ missing: ['@deepseek-ai/dsh-llm-deepseek'] }) });
  assert.equal(unresolved.ok, false);
  assert.match(unresolved.reason, /无法解析/u);

  const renamed = checkHostTree({ pkg: pkgOf(), ...fakeTree({ names: { '@deepseek-ai/dsh-typert-protocol': 'someone-else/dsh-typert-protocol' } }) });
  assert.equal(renamed.ok, false);
  assert.match(renamed.reason, /包名为/u);

  const badAdmission = checkHostTree({ pkg: pkgOf(SET, '^0.2.1-rc.5', SET), ...fakeTree() });
  assert.equal(badAdmission.ok, false);
  assert.match(badAdmission.reason, /准入声明不可解析/u);
});

test('守卫判定（真实解析树）：判定与实际解析到的版本、树一致；混版环境必须被拒绝', async (t) => {
  let resolvable = true;
  try {
    import.meta.resolve('@deepseek-ai/dsh-llm');
  } catch {
    resolvable = false;
  }
  if (!resolvable) {
    t.diagnostic('宿主包不可解析：离线环境，跳过真实树核对');
    t.skip('host packages not resolvable');
    return;
  }
  const { readFileSync, realpathSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { checkHostTree: check, readManifestFromUrl, defaultRealpath, locatePackage, treeRootOf } = await import('../lib/core/host-guard.js');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const result = check({ pkg, resolve: (s) => import.meta.resolve(s), readManifest: readManifestFromUrl, realpath: defaultRealpath });
  // 独立核对：按同样方式解析四个包，推导期望判定，再与守卫结论比对——不预设环境一定合法。
  const facts = GUARD_PACKAGES.map((name) => {
    const located = locatePackage(import.meta.resolve(name), name);
    const version = JSON.parse(readFileSync(new URL('package.json', `${located.packageDir}/`), 'utf8')).version;
    let tree = located.packageDir;
    try {
      tree = realpathSync(fileURLToPath(located.packageDir));
    } catch {
      tree = located.packageDir;
    }
    return { name, version, tree: treeRootOf(tree) };
  });
  const members = admissionOf(pkg).members;
  const expectedOk = facts.every((fact) => members.includes(fact.version) && fact.version === facts[0].version && fact.tree === facts[0].tree);
  assert.equal(result.ok, expectedOk, `守卫判定应为 ${expectedOk}：${result.ok ? '' : result.reason}；实际 ${facts.map((f) => `${f.name}=${f.version}@${f.tree}`).join(' | ')}`);
  if (!result.ok) {
    t.diagnostic(`当前解析环境不是合法准入环境（守卫已拒绝）：${result.reason}`);
    assert.match(result.reason, /混版|混树|不在准入集合/u);
    assert.equal(result.packages.length >= 2, true, '失败时仍返回已核对的实体');
  }
});

// ── 生命周期 ───────────────────────────────────────────────────────────

test('生命周期：停用可重复且返回同一 promise；停用后不再接收', async () => {
  const lifecycle = createLifecycle({ stopWaitMs: 50 });
  assert.equal(lifecycle.accepting(), true);
  assert.equal(lifecycle.state, 'accepting');
  const first = lifecycle.stop('test stop');
  const second = lifecycle.stop('again');
  assert.equal(first, second);
  const report = await first;
  assert.equal(report.reason, 'test stop');
  assert.equal(report.stopped, 0);
  assert.equal(report.residual, 0);
  assert.equal(lifecycle.state, 'stopped');
  assert.equal(lifecycle.accepting(), false);
  assert.equal(lifecycle.signal.aborted, true);
  const noop = lifecycle.enter();
  assert.equal(typeof noop, 'function');
  assert.equal(noop(), undefined, '不接收后 enter 返回空操作');
  assert.equal(lifecycle.inFlightCount, 0);
});

test('生命周期：停用等待有完成 promise 的在飞工作落定；无完成 promise 的登记按残留计', async () => {
  const lifecycle = createLifecycle({ stopWaitMs: 500 });
  let finish;
  const completion = new Promise((resolve) => {
    finish = resolve;
  });
  lifecycle.enter(completion);
  lifecycle.enter();
  const stop = lifecycle.stop();
  assert.equal(lifecycle.accepting(), false);
  setTimeout(finish, 20);
  const report = await stop;
  assert.equal(report.stopped, 1, '完成 promise 落定即视为退出');
  assert.equal(report.residual, 1, '只有 release、没有完成 promise 的登记无法等待，按残留计');
  assert.equal(lifecycle.inFlightCount, 0);
});

test('生命周期：release 与完成 promise 任一路径都解除登记，重复 release 安全', () => {
  const lifecycle = createLifecycle({ stopWaitMs: 50 });
  const releaseA = lifecycle.enter(new Promise(() => {}));
  assert.equal(lifecycle.inFlightCount, 1);
  releaseA();
  releaseA();
  assert.equal(lifecycle.inFlightCount, 0);
  lifecycle.enter(Promise.resolve(1));
  assert.equal(lifecycle.inFlightCount, 1);
  return Promise.resolve().then(() => {
    assert.equal(lifecycle.inFlightCount, 0, '已落定的完成 promise 解除登记');
  });
});

test('生命周期：停用等待有界——在飞工作迟迟不结束时按上限返回并记录残留', async () => {
  const lifecycle = createLifecycle({ stopWaitMs: 30 });
  lifecycle.enter(new Promise(() => {}));
  const started = Date.now();
  const report = await lifecycle.stop();
  assert.equal(report.residual, 1);
  assert.ok(Date.now() - started < STOP_WAIT_MS, '按注入的上限返回，不无限等待');
});

test('生命周期：停用钩子抛错只记录，不阻断后续钩子与等待', async () => {
  const lifecycle = createLifecycle({ stopWaitMs: 50 });
  const order = [];
  lifecycle.onStop(() => {
    order.push('a');
    throw new Error('hook a failed');
  });
  lifecycle.onStop(() => {
    order.push('b');
  });
  const report = await lifecycle.stop();
  assert.deepEqual(order, ['a', 'b']);
  assert.deepEqual(report.hookErrors, ['hook a failed']);
});

// ── 入口接线 ───────────────────────────────────────────────────────────

test('配置读取门：有效配置热改生效；无效时服务上一份有效值并标记来源；从未有效则失败', () => {
  const raw = Config({ mode: 'rules' });
  const gate = createConfigGate(raw);
  const first = gate.read();
  assert.equal(first.ok, true);
  assert.equal(first.cfg.mode, 'rules');
  assert.equal(gate.servedFrom, 'live');
  raw.mode = Config({ mode: 'off' }).mode;
  assert.equal(gate.read().cfg.mode, 'off');
  // 模拟 volatile 原地写入的坏值：引用指向非法值。
  raw.reviewer.timeoutMs = { [Symbol.for('cosmokit.volatile.write')]: () => {}, get: () => -1 };
  const degraded = gate.read();
  assert.equal(degraded.ok, true);
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.cfg.reviewer.timeoutMs, 180000, '服务上一份有效值');
  assert.equal(gate.servedFrom, 'previous-valid');
  assert.match(gate.lastError, /timeoutMs/u);
  const fresh = createConfigGate({ reviewer: { timeoutMs: -1 } }, { normalize: normalizeConfig });
  const failed = fresh.read();
  assert.equal(failed.ok, false);
  assert.equal(fresh.servedFrom, 'none');
});

test('原始用户层：fiber._config 在场且与入口值不同源时取它，否则退回入口值', () => {
  const config = { a: 1 };
  const raw = { b: 2 };
  assert.equal(rawUserConfigOf({ fiber: { _config: raw } }, config), raw);
  assert.equal(rawUserConfigOf({}, config), config);
  assert.equal(rawUserConfigOf({ fiber: { _config: config } }, config), config, '同源（直测替身）时不把生效值当用户实参');
  assert.equal(rawUserConfigOf({ fiber: { _config: null } }, config), config);
});

/** 通过守卫的注入结果与空数据目录：入口测试不依赖本机解析树是否为合法准入环境。 */
const HOST_OK = { ok: true, members: ['0.2.1-rc.5'], packages: [{ name: '@deepseek-ai/dsh-llm', version: '0.2.1-rc.5', tree: 'X:/node_modules' }] };
const OVERRIDES = { host: HOST_OK, home: 'C:/empty-home', fs: memFs() };

test('apply：enabled=false 时不注册监听（先于守卫）；配置无效时不接管；守卫失败时不接管', async () => {
  const disabled = makeCtx();
  apply(disabled.ctx, Config({ enabled: false }), { ...OVERRIDES, host: { ok: false, reason: '混版' } });
  assert.equal(coreOf(disabled.ctx).state, 'disabled');
  assert.equal(disabled.listeners.length, 0);
  assert.equal(disabled.effects.length, 0, '未进入生命周期就没有 effect');

  const invalid = makeCtx();
  apply(invalid.ctx, { reviewer: { timeoutMs: -1 } }, OVERRIDES);
  const core = coreOf(invalid.ctx);
  assert.equal(core.state, 'unavailable');
  assert.match(core.reason, /config-invalid/u);
  assert.equal(invalid.listeners.length, 0);
  assert.ok(invalid.warnings.length >= 1, '不接管原因写日志');
  await withoutUncaught(() => invalid.unload());

  const guarded = makeCtx();
  apply(guarded.ctx, Config({}), { ...OVERRIDES, host: { ok: false, reason: '混树：a 与 b', packages: [] } });
  assert.equal(coreOf(guarded.ctx).state, 'unavailable');
  assert.match(coreOf(guarded.ctx).reason, /host-guard: 混树/u);
  assert.equal(guarded.listeners.length, 0);
  assert.equal(guarded.effects.length, 0);
  assert.ok(guarded.warnings.some((line) => /混树/u.test(line)), '守卫失败原因写日志');
});

test('apply：正常接管时登记 lifecycle effect，卸载后状态 stopped，重复卸载无异常', async () => {
  const env = makeCtx();
  await withoutUncaught(async () => {
    apply(env.ctx, Config({}), OVERRIDES);
    const core = coreOf(env.ctx);
    assert.equal(core.state, 'accepting');
    assert.equal(env.effects.length, 1);
    assert.equal(env.effects[0].label, 'approve-for-me lifecycle');
    assert.equal(typeof env.effects[0].disposers[0], 'function', 'W0 骨架：最后一个处置器是异步停用序列');
    await env.unload();
    assert.equal(core.state, 'stopped');
    assert.equal(core.lifecycle.state, 'stopped');
    await env.unload();
    assert.equal(core.state, 'stopped');
  });
});

test('apply：运行状态快照暴露守卫结果、配置读取门与迁移状态，供记录/RPC 读取', () => {
  const env = makeCtx({}, { fiber: { _config: { reviewProtection: { enabled: true } } } });
  const fs = memFs({ 'C:/h/approve-for-me/reviews/old.jsonl': '{"kind":"review"}\n' });
  apply(env.ctx, Config({}), { host: HOST_OK, home: 'C:/h', fs });
  const core = coreOf(env.ctx);
  assert.equal(typeof core.pluginVersion, 'string');
  assert.equal(core.schemaVersion, 2);
  assert.equal(core.host.ok, true);
  assert.equal(core.dataSendingBaseline, DATA_SENDING_BASELINE);
  assert.equal(core.config.servedFrom, 'live');
  assert.equal(core.migration.pending, true, '退役保护曾启用且无接受记录 → 迁移待确认');
  assert.deepEqual(core.migration.items.map((item) => item.kind), ['retired-protection-enabled', 'legacy-records']);
  assert.equal(core.migration.statePath.replace(/\\/g, '/'), 'C:/h/approve-for-me/install-state.json');
  assert.equal(typeof core.config.retiredFields, 'function');
  assert.equal(coreOf({}), undefined);
  assert.ok(env.warnings.some((line) => /迁移待确认/u.test(line)), '待确认原因写日志');
  // 配置键接受路径（无头部署）：migration.dataSendingAccepted 精确等于当前基线即不再待确认。
  const accepted = makeCtx({}, { fiber: { _config: { reviewProtection: { enabled: true } } } });
  apply(accepted.ctx, Config({ migration: { dataSendingAccepted: DATA_SENDING_BASELINE } }), { host: HOST_OK, home: 'C:/h', fs });
  assert.equal(coreOf(accepted.ctx).migration.pending, false);
  assert.equal(coreOf(accepted.ctx).migration.acceptedVia, 'config');
  // 状态文件接受路径（设置页写入）。
  const acceptedFs = memFs({ 'C:/h/approve-for-me/install-state.json': JSON.stringify({ schemaVersion: 2, dataSendingAccepted: DATA_SENDING_BASELINE, source: 'settings', pluginVersion: 'x', requirementsBaseline: 'y', acceptedAt: 't' }) });
  const viaState = makeCtx({}, { fiber: { _config: { reviewProtection: { enabled: true } } } });
  apply(viaState.ctx, Config({}), { host: HOST_OK, home: 'C:/h', fs: acceptedFs });
  assert.equal(coreOf(viaState.ctx).migration.pending, false);
  assert.equal(coreOf(viaState.ctx).migration.acceptedVia, 'state-file');
  // 基线变了：旧接受只算已忽略，重新待确认。
  const stale = makeCtx({}, { fiber: { _config: { reviewProtection: { enabled: true } } } });
  apply(stale.ctx, Config({ migration: { dataSendingAccepted: '0000000:data-sending-v0' } }), { host: HOST_OK, home: 'C:/h', fs });
  assert.equal(coreOf(stale.ctx).migration.pending, true);
  assert.equal(coreOf(stale.ctx).migration.ignored.config, 'stale-baseline');
});

/** 可接管的宿主服务替身（与矩阵夹具同一口径）：主会话、auto-approve 预设、审批 ask。 */
const SERVICES = {
  sessionQuery: { observeSession: async () => ({ header: { id: 's1' }, events: [] }) },
  workingDirectory: { ensure: async () => 'W:/' },
  permissionPresets: { current: () => 'auto-approve', resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }), catalog: () => ['auto-approve'], set() {} },
  sessions: { list: () => [{ id: 's1', header: { id: 's1' } }] },
  shell: { sandboxMode: 'workspace-write' },
  sessionProjections: { stateOf: (session, key) => (key === 'permissions' ? { sandbox: 'workspace-write', approval: 'ask' } : undefined) },
  approval: { config: { policy: 'ask' }, setPolicy() {} },
};
const mainRequest = (callId) => ({ agent: { session: { id: 's1', header: { id: 's1' } } }, toolName: 'pwsh', callId, reason: 'escalate sandbox to workspace-write: probe', signal: new AbortController().signal });

test('apply：迁移待确认时不接管审批——请求原样下传、不进入绑定/审查；接受后恢复接管', async () => {
  const legacy = { fiber: { _config: { reviewProtection: { enabled: true } } } };
  const fs = memFs({ 'C:/h/approve-for-me/reviews/old.jsonl': '{"kind":"review"}\n' });
  const request = mainRequest('c1');
  const pending = makeCtx(SERVICES, legacy);
  apply(pending.ctx, Config({}), { host: HOST_OK, home: 'C:/h', fs });
  assert.equal(coreOf(pending.ctx).state, 'accepting', '插件本身正常运行，只是不接管');
  let nextCalls = 0;
  const outcome = await pending.handlersOf('approval/request')[0](request, async () => {
    nextCalls += 1;
    return 'unavailable';
  });
  assert.equal(nextCalls, 1, '迁移待确认：原样交宿主流程');
  assert.equal(outcome, 'unavailable');
  assert.match(coreOf(pending.ctx).gate.stats.lastDecision, /passthrough:migration-pending/u);
  assert.equal(coreOf(pending.ctx).gate.stats.taken, 0, '没有接管任何请求');
  await coreOf(pending.ctx).runtime.audit.flush();
  assert.ok(coreOf(pending.ctx).auditLog.some((line) => /migration-pending/u.test(line)), '不接管原因进审计');
  // 接受后（配置键）：恢复接管。
  const accepted = makeCtx(SERVICES, legacy);
  apply(accepted.ctx, Config({ migration: { dataSendingAccepted: DATA_SENDING_BASELINE } }), { host: HOST_OK, home: 'C:/h', fs });
  await accepted.handlersOf('approval/request')[0](request, async () => 'unavailable');
  assert.equal(coreOf(accepted.ctx).gate.stats.taken, 1, '接受后按正常流程接管');
  // 测试可关闭门控（仅供隔离验证）。
  const ungated = makeCtx(SERVICES, legacy);
  apply(ungated.ctx, Config({}), { host: HOST_OK, home: 'C:/h', fs, migrationGate: false });
  await ungated.handlersOf('approval/request')[0](request, async () => 'unavailable');
  assert.equal(coreOf(ungated.ctx).gate.stats.taken, 1);
});

test('apply：迁移待确认期间不做委派覆盖——新建子代理保持宿主默认审批策略；接受后对此后新建的子代理恢复覆盖', async () => {
  const legacy = { fiber: { _config: { reviewProtection: { enabled: true } } } };
  const fs = memFs({ 'C:/h/approve-for-me/reviews/old.jsonl': '{"kind":"review"}\n' });
  const writes = [];
  const services = {
    ...SERVICES,
    sessionQuery: { observeSession: async () => ({ header: { id: 'root' }, events: [] }), readTitleSnapshot: async (id) => ({ session: { id } }) },
    permissionPresets: { current: (s) => (s?.id === 'root' ? 'auto-approve' : undefined), resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }), catalog: () => ['auto-approve'], set: (s, name) => writes.push([s.id, name]) },
    sessions: { list: () => [{ id: 'root', header: { id: 'root' } }] },
    approval: { config: { policy: 'ask' }, setPolicy() { writes.push(['setPolicy', 'called']); } },
  };
  const subagentPayload = { agent: { session: { id: 'sub', header: { id: 'sub', parentSession: 'root', delegationDepth: 1, origin: 'subagent' } } } };
  const pending = makeCtx(services, legacy);
  apply(pending.ctx, Config({}), { host: HOST_OK, home: 'C:/h', fs });
  const core = coreOf(pending.ctx);
  assert.equal(core.migration.pending, true);
  await pending.handlersOf('agent/created')[0](subagentPayload, async () => 'unavailable');
  assert.deepEqual(writes, [], '待确认期间不改写子代理审批策略、不写预设身份');
  assert.equal(core.gate.stats.coverageAttempts, 0, '不计覆盖尝试');
  assert.equal(core.gate.registeredRootPreset.has('sub'), false);
  await core.runtime.audit.flush();
  assert.ok(core.auditLog.some((line) => /subagent-coverage-skip: takeover-gate migration-pending/u.test(line)), '跳过与原因进审计');
  // 接受后（配置键）：同样的负载恢复覆盖；只对此后新建的子代理生效，不回补此前已创建的。
  const accepted = makeCtx(services, legacy);
  apply(accepted.ctx, Config({ migration: { dataSendingAccepted: DATA_SENDING_BASELINE } }), { host: HOST_OK, home: 'C:/h', fs });
  assert.equal(coreOf(accepted.ctx).migration.pending, false);
  await accepted.handlersOf('agent/created')[0](subagentPayload, async () => 'unavailable');
  assert.deepEqual(writes, [['sub', 'auto-approve']], '接受后新子代理恢复覆盖');
  assert.equal(coreOf(accepted.ctx).gate.stats.coverageAttempts, 1);
  assert.equal(coreOf(accepted.ctx).gate.registeredRootPreset.get('sub'), 'auto-approve');
});

test('apply：审计内存日志有界，只保留最近行；通知出口接到结构化结论', async () => {
  const env = makeCtx(SERVICES);
  const notices = [];
  apply(env.ctx, Config({ denyPatterns: [] }), { host: HOST_OK, home: 'C:/clean', fs: memFs(), notify: (payload) => notices.push(payload) });
  const core = coreOf(env.ctx);
  core.gate.cache.put('s1', 'c2', { name: 'pwsh', arguments: { command: 'Remove-Item -Recurse -Force C:\\probe' } });
  await env.handlersOf('approval/request')[0](mainRequest('c2'), async () => 'unavailable');
  await core.runtime.audit.flush();
  await core.auditFile.flush();
  const decision = core.auditLog.find((line) => /phase=decide/u.test(line) && /outcome=rejected/u.test(line));
  assert.ok(decision !== undefined, '规则直拒由 runtime 结算审计记录一行（gate 只发通知）');
  assert.match(decision, /phase=decide/u);
  assert.match(decision, /outcome=rejected/u);
  core.auditLog.length = 0;
  for (let i = 0; i < 600; i += 1) core.auditLog.push(`line ${i}`);
  assert.equal(core.auditLog.length, 600, '直接 push 绕过有界入口只是测试夹具的行为，不是产品路径');
  assert.equal(notices.length, 1, '规则直拒也经通知出口');
  assert.equal(notices[0].kind, 'hard');
  assert.equal(notices[0].source, 'rule');
  assert.equal(notices[0].rule, 'H1');
  assert.equal(notices[0].stage, 'screened', '入队前的规则直拒记 screened');
  assert.equal(notices[0].language, 'en', '默认 language.agent=en：理由是英文文案');
  assert.match(notices[0].reason, /Hard rule H1 matched/u);
  assert.equal(notices[0].binding.callId, 'c2');
  // 有界入口：经出口写入的审计行超过上限时淘汰最旧的行（用迁移待确认的逐次审计触发）。
  const many = makeCtx(SERVICES, { fiber: { _config: { reviewProtection: { enabled: true } } } });
  apply(many.ctx, Config({ trigger: { auditEverySkip: true } }), { host: HOST_OK, home: 'C:/h', fs: memFs(), stderrWrite: () => {} });
  for (let i = 0; i < 520; i += 1) await many.handlersOf('approval/request')[0](mainRequest(`skip-${i}`), async () => 'unavailable');
  await coreOf(many.ctx).runtime.audit.flush();
  assert.ok(coreOf(many.ctx).auditLog.length <= 512, `审计行有界：${coreOf(many.ctx).auditLog.length}`);
  assert.ok(coreOf(many.ctx).auditLog.length > 0);
  assert.match(coreOf(many.ctx).auditLog.at(-1), /skip-519|migration-pending/u, '保留的是最近的行');
});
