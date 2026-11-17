import assert from 'node:assert/strict';
import test from 'node:test';
import { isVolatile } from '@deepseek-ai/cosmokit';
import { Config, normalizeConfig } from '../lib/config.js';
import { createMode } from '../lib/mode.js';
import {
  createSubagentCoverage,
  isDelegated,
  latestPolicyOf,
  rootOf,
} from '../lib/subagents.js';

/**
 * 构造假会话：header（身份字段 parentSession/isSeeded/delegationDepth/origin）、事件流（permission/preset、approval/policy）、append 记录。
 * @param {object} [options] - 选项。
 * @returns {object} 假 session。
 */
function fakeSession(options = {}) {
  const events = [];
  for (const preset of options.presets ?? []) events.push({ type: 'permission/preset', data: { preset } });
  for (const policy of options.policies ?? []) {
    events.push({ type: 'approval/policy', data: policy === undefined ? { policy: 'never', source: 'delegation' } : policy });
  }
  if (options.appendThrows === true) {
    return {
      id: options.id ?? 's1',
      header: options.header ?? {},
      snapshotEvents: () => events,
      append() {
        throw new Error('append denied');
      },
    };
  }
  const appended = [];
  return {
    id: options.id ?? 's1',
    header: options.header ?? {},
    snapshotEvents: () => events,
    appended,
    append(type, data) {
      appended.push({ type, data });
    },
  };
}

/** 三级链：root（无父）← mid ← child；mid/child 用委派子会话的真实身份形态（design §2.2）。 */
function chain(options = {}) {
  const root = fakeSession({ id: 'root', presets: options.rootPresets ?? ['auto-approve'] });
  const mid = fakeSession({
    id: 'mid',
    header: { parentSession: 'root', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
  });
  const child = fakeSession({
    id: 'child',
    header: { parentSession: 'mid', isSeeded: false, delegationDepth: 2, origin: 'subagent' },
    policies: options.childPolicies ?? [undefined],
    appendThrows: options.appendThrows,
  });
  const list = [root, mid, child];
  return { root, mid, child, list };
}

/**
 * 构造覆盖装配。
 * @param {object} [options] - 选项：config、presetsById（服务读到的预设名）、sessions。
 * @returns {object} 句柄（coverage 与 audits）。
 */
function harness(options = {}) {
  const audits = [];
  const presetsById = options.presetsById ?? { root: 'auto-approve' };
  const list = options.list;
  const coverage = createSubagentCoverage({
    current: () => options.config ?? { trigger: { presets: ['auto-approve'], subagents: 'review' } },
    permissionPresets: () => ({ current: (session) => presetsById[session.id] }),
    sessionsOf: () => ({ list: () => list ?? [] }),
    audit: (fields) => audits.push(fields),
  });
  return { coverage, audits };
}

const ask = (session) => ({ agent: { session } });

test('isDelegated：按身份识别（design §2.2）——委派子会话恒 depth≥1，分叉会话为假', () => {
  // 非 seed 委派（depth 1）与 seed 式委派（isSeeded 真＋depth 2）都是委派子会话。
  assert.equal(
    isDelegated(fakeSession({ header: { parentSession: 'root', isSeeded: false, delegationDepth: 1, origin: 'subagent' } })),
    true,
  );
  assert.equal(
    isDelegated(fakeSession({ header: { parentSession: 'root', isSeeded: true, delegationDepth: 2, origin: 'subagent' } })),
    true,
    'seed 式委派 depth≥1，不得因 isSeeded 误判成分叉',
  );
  // 分叉会话：isSeeded 真且 depth 为 0（持久化回读）或缺席（内存新建主用例）。
  assert.equal(
    isDelegated(fakeSession({ header: { parentSession: 'root', isSeeded: true, delegationDepth: 0 } })),
    false,
  );
  assert.equal(
    isDelegated(fakeSession({ header: { parentSession: 'root', isSeeded: true } })),
    false,
    '内存新建分叉会话 delegationDepth 缺席',
  );
  // 非数值 depth 按缺席处理；残余组合按主会话对待。
  assert.equal(
    isDelegated(fakeSession({ header: { parentSession: 'root', isSeeded: true, delegationDepth: '1' } })),
    false,
  );
  assert.equal(isDelegated(fakeSession({ header: { parentSession: 'root' } })), false);
  // 主会话与缺形。
  assert.equal(isDelegated(fakeSession({ header: { isSeeded: false, delegationDepth: 0 } })), false);
  assert.equal(isDelegated(fakeSession()), false);
  assert.equal(isDelegated(undefined), false);
});

test('子代理观察登记容量：超 1000 会话后最旧淘汰（skip 行，design §8.3）', () => {
  const { coverage, audits } = harness({ list: [] });
  // 1001 个互不相干的委派子会话：根不可达 → 各写一行 skip（键 sub|id|-）。
  for (let index = 0; index < 1001; index += 1) {
    coverage.modeOf(
      ask(fakeSession({ id: `s${index}`, header: { parentSession: 'ghost', isSeeded: false, delegationDepth: 1, origin: 'subagent' } })),
    );
  }
  assert.equal(audits.length, 1001, '每个新会话各写一行 skip');
  coverage.modeOf(
    ask(fakeSession({ id: 's0', header: { parentSession: 'ghost', isSeeded: false, delegationDepth: 1, origin: 'subagent' } })),
  );
  assert.equal(audits.length, 1002, 's0 已被淘汰，再来＝新一行（变异：去掉容量淘汰 → 仍 1001）');
});

test('rootOf：沿委派边多级上溯到根；父不在表内 → undefined；委派环 → undefined', () => {
  const { root, mid, child, list } = chain();
  const lookup = (id) => list.find((item) => item.id === id);
  assert.equal(rootOf(child, lookup), root);
  assert.equal(rootOf(root, lookup), root);
  // 父不在活会话表：链断。
  assert.equal(rootOf(child, () => undefined), undefined);
  // 委派环：相邻委派会话互为父，按不可判定安全终止（非委派会话的自引用父标识不构成环——
  // 它就是根，见下方分叉边用例）。
  const loop = [
    { id: 'a', header: { parentSession: 'b', isSeeded: false, delegationDepth: 2, origin: 'subagent' } },
    { id: 'b', header: { parentSession: 'a', isSeeded: false, delegationDepth: 1, origin: 'subagent' } },
  ];
  assert.equal(rootOf(loop[0], (id) => loop.find((item) => item.id === id)), undefined);
});

test('rootOf 分叉边界：委派边终点即根——分叉会话不读分叉父标识；委派链穿过分叉同此', () => {
  // main ← fork（用户分叉，isSeeded 真无深度）← child（fork 的委派子代理）：根是 fork，不是 main。
  // 旧实现沿全部 parentSession 上溯会把 main 当根、按祖先预设判定——本组断言在旧实现下为红。
  const main = { id: 'main', header: {} };
  const fork = { id: 'fork', header: { parentSession: 'main', isSeeded: true } };
  const child = { id: 'child', header: { parentSession: 'fork', isSeeded: false, delegationDepth: 1, origin: 'subagent' } };
  const lookup = (id) => [main, fork, child].find((item) => item.id === id);
  assert.equal(rootOf(child, lookup), fork, '分叉会话即委派链根，不越过分叉父标识');
  assert.equal(rootOf(fork, lookup), fork, '分叉会话自身即根（按主会话处理）');
  // 持久化回读的分叉（depth 0）与内存新建（深度缺席）同为根。
  const forkDisk = { id: 'fork-disk', header: { parentSession: 'main', isSeeded: true, delegationDepth: 0 } };
  const childDisk = { id: 'child-disk', header: { parentSession: 'fork-disk', isSeeded: false, delegationDepth: 1, origin: 'subagent' } };
  assert.equal(
    rootOf(childDisk, (id) => [main, forkDisk, childDisk].find((item) => item.id === id)),
    forkDisk,
    'depth 0 的分叉同样是根',
  );
  // 委派链穿过分叉：main → 委派 A → A 的分叉 → 分叉的委派 B：B 的根＝分叉会话（不是 A 或 main）。
  const agentA = { id: 'A', header: { parentSession: 'main', isSeeded: false, delegationDepth: 1, origin: 'subagent' } };
  const forkA = { id: 'fork-A', header: { parentSession: 'A', isSeeded: true } };
  const agentB = { id: 'B', header: { parentSession: 'fork-A', isSeeded: false, delegationDepth: 1, origin: 'subagent' } };
  const through = [main, agentA, forkA, agentB];
  assert.equal(rootOf(agentB, (id) => through.find((item) => item.id === id)), forkA, 'B 的根是 A 的分叉会话');
});

test('rootOf 分叉边界：身份冲突（相邻委派会话深度未严格递减）→ 不可判定', () => {
  // 宿主不变式：子深度＝父有效深度＋1，链上父持久深度必须小于子深度；不满足即身份数据冲突。
  const main = { id: 'main', header: {} };
  const c = { id: 'c', header: { parentSession: 'd', isSeeded: false, delegationDepth: 1, origin: 'subagent' } };
  const d = { id: 'd', header: { parentSession: 'main', isSeeded: false, delegationDepth: 1, origin: 'subagent' } };
  const list = [main, c, d];
  assert.equal(rootOf(c, (id) => list.find((item) => item.id === id)), undefined, '父深度不小于子深度：不越界猜根');
});

test('latestPolicyOf：取最后一条 approval/policy；无事件 → undefined', () => {
  const s = fakeSession({ policies: [{ policy: 'never', source: 'delegation' }, { policy: 'ask' }] });
  assert.equal(latestPolicyOf(s), 'ask');
  assert.equal(latestPolicyOf(fakeSession()), undefined);
  assert.equal(latestPolicyOf(undefined), undefined);
});

test('onSessionCreated：根预设命中 → 恰好追加一条 {policy:"ask"}，无 source 字段', () => {
  const { child, list } = chain();
  const { coverage, audits } = harness({ list });
  coverage.onSessionCreated(child);
  assert.equal(child.appended.length, 1);
  assert.equal(child.appended[0].type, 'approval/policy');
  assert.deepEqual(child.appended[0].data, { policy: 'ask' });
  const cover = audits.find((entry) => entry.action === 'review');
  assert.equal(cover.preset, 'subagent');
  assert.match(cover.reason, /根会话权限预设「auto-approve」命中/);
});

test('onSessionCreated：幂等——已是 ask 则零追加', () => {
  const { child, list } = chain({ childPolicies: [{ policy: 'never', source: 'delegation' }, { policy: 'ask' }] });
  const { coverage } = harness({ list });
  coverage.onSessionCreated(child);
  assert.equal(child.appended.length, 0);
});

test('onSessionCreated：根预设不在名单 → 零追加 + skip 审计', () => {
  const { child, list } = chain({ rootPresets: ['workspace-write'] });
  const { coverage, audits } = harness({ list, presetsById: { root: 'workspace-write' } });
  coverage.onSessionCreated(child);
  assert.equal(child.appended.length, 0);
  const skip = audits.find((entry) => entry.action === 'skip');
  assert.equal(skip.preset, 'workspace-write');
  assert.match(skip.reason, /不在接管名单内/);
});

test('onSessionCreated：根不可达（父不在表）→ 零追加 + skip 审计', () => {
  const orphan = fakeSession({
    id: 'orphan',
    header: { parentSession: 'gone', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
    policies: [undefined],
  });
  const { coverage, audits } = harness({ list: [orphan] });
  coverage.onSessionCreated(orphan);
  assert.equal(orphan.appended.length, 0);
  const skip = audits.find((entry) => entry.action === 'skip');
  assert.match(skip.reason, /不可达/);
});

test('未接管 reason 如实化（未接管理由带实际策略）：首次未覆盖报真实 never；已覆盖后停止报保留 ask，不回写', () => {
  // 形态一：首次未覆盖——宿主钉死的 never 是真实值，文案如实报实际策略。
  const firstTime = chain({ rootPresets: ['workspace-write'] });
  const first = harness({ list: firstTime.list, presetsById: { root: 'workspace-write' } });
  first.coverage.onSessionCreated(firstTime.child);
  assert.equal(firstTime.child.appended.length, 0, '不翻写');
  assert.equal(latestPolicyOf(firstTime.child), 'never', '首次未覆盖：never 为真实值');
  const firstSkip = first.audits.find((entry) => entry.action === 'skip');
  assert.match(
    firstSkip.reason,
    /根会话权限预设「workspace-write」不在接管名单内，本次不接管，子会话现行审批策略为 never/u,
    '文案报实际策略值',
  );
  assert.equal(/保持 never 不接管/u.test(firstSkip.reason), false, '不再写「保持 never 不接管」式断言');

  // 形态二：已覆盖（策略已是 ask）后根预设不在名单——实际保留 ask，文案不再称 never、也不回写。
  const covered = chain({ rootPresets: ['workspace-write'], childPolicies: [{ policy: 'ask' }] });
  const second = harness({ list: covered.list, presetsById: { root: 'workspace-write' } });
  second.coverage.onSessionCreated(covered.child);
  assert.equal(covered.child.appended.length, 0, '不为迁就文案把 ask 回写（权限语义不变）');
  assert.equal(latestPolicyOf(covered.child), 'ask', '已写策略不回撤：实际保留 ask');
  const secondSkip = second.audits.find((entry) => entry.action === 'skip');
  assert.match(secondSkip.reason, /本次不接管，子会话现行审批策略为 ask/u, '文案报保留 ask');
  assert.equal(/never/u.test(secondSkip.reason), false, '文案不再称 never');

  // modeOf 复用同一 reason 判 'off'：行内同样携带实际策略状态。
  const viaMode = harness({ list: covered.list, presetsById: { root: 'workspace-write' } });
  assert.equal(viaMode.coverage.modeOf(ask(covered.child)), 'off');
  const modeSkip = viaMode.audits.find((entry) => entry.action === 'skip');
  assert.match(modeSkip.reason, /子会话现行审批策略为 ask/u, 'modeOf 判 off 的行补实际策略状态');
});

test('mode=off 期间创建/补扫：reason 如实报策略——never 会话报 never，已 ask 会话报 ask（sweep 同口径）', () => {
  // 形态一：off 期间创建的会话宿主钉 never（真实值），报实际值。
  const firstTime = chain();
  const first = harness({ list: firstTime.list, config: { mode: 'off' } });
  first.coverage.onSessionCreated(firstTime.child);
  assert.equal(firstTime.child.appended.length, 0, 'off 期间零追加');
  const firstSkip = first.audits.find((entry) => entry.action === 'skip');
  assert.equal(firstSkip.preset, 'mode-off');
  assert.match(firstSkip.reason, /mode=off 期间不翻子会话策略，子会话现行审批策略为 never/u);

  // 形态二：off 前已被覆盖翻 ask 的会话在 off 期间装载补扫——实际保留 ask，不反称 never。
  const covered = chain({ childPolicies: [{ policy: 'ask' }] });
  const second = harness({ list: covered.list, config: { mode: 'off' } });
  second.coverage.onSessionCreated(covered.child, 'sweep');
  assert.equal(covered.child.appended.length, 0, 'off 期间不回写');
  assert.equal(latestPolicyOf(covered.child), 'ask', '已写策略不回撤');
  const secondSkip = second.audits.find((entry) => entry.action === 'skip');
  assert.equal(secondSkip.preset, 'mode-off');
  assert.match(secondSkip.reason, /子会话现行审批策略为 ask/u);
  assert.equal(/never/u.test(secondSkip.reason), false, '不反称 never');

  // trigger.subagents=skip 的行不含策略断言——已 ask 会话不出现 never。
  const skipped = chain({ childPolicies: [{ policy: 'ask' }] });
  const third = harness({
    list: skipped.list,
    config: { trigger: { presets: ['auto-approve'], subagents: 'skip' } },
  });
  third.coverage.onSessionCreated(skipped.child);
  const thirdSkip = third.audits.find((entry) => entry.action === 'skip');
  assert.equal(thirdSkip.preset, 'subagent-skip');
  assert.equal(/never/u.test(thirdSkip.reason), false, 'skip 行不出现 never 断言');
});

test('策略现状尾注回退：snapshotEvents 缺席或抛错时只说「保留子会话现有审批策略」，不猜具体值', () => {
  const bare = {
    id: 'bare',
    header: { parentSession: 'root', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
    append() {},
  };
  const broken = {
    id: 'broken',
    header: { parentSession: 'root', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
    snapshotEvents() { throw new Error('snapshot failed'); },
    append() {},
  };
  for (const session of [bare, broken]) {
    const { coverage, audits } = harness({ list: [session], config: { mode: 'off' } });
    coverage.onSessionCreated(session);
    const skip = audits.find((entry) => entry.action === 'skip');
    assert.match(skip.reason, /mode=off 期间不翻子会话策略，保留子会话现有审批策略/u);
    assert.equal(/现行审批策略为/u.test(skip.reason), false, '读不到实际值时不出现具体策略值');
  }
});

test('子代理覆盖失败 catch：reason 如实报策略——current 抛错（ctx 拆除形态）时已 ask 会话报 ask', () => {
  const covered = chain({ childPolicies: [{ policy: 'ask' }] });
  const audits = [];
  const coverage = createSubagentCoverage({
    current() { throw new Error('ctx torn down'); },
    permissionPresets: () => ({ current: (session) => ({ root: 'auto-approve' })[session.id] }),
    sessionsOf: () => ({ list: () => covered.list }),
    audit: (fields) => audits.push(fields),
  });
  coverage.onSessionCreated(covered.child);
  const error = audits.find((entry) => entry.source === 'error');
  assert.match(error.reason, /子代理覆盖失败（ctx torn down），子会话现行审批策略为 ask/u);
  assert.equal(/never/u.test(error.reason), false, '失败行不断言 never');
  assert.equal(covered.child.appended.length, 0, '失败不追加改写');
});

test('未接管 reason 时序闭合：覆盖翻 ask → 根切出名单停止（报 ask）→ 根切回名单幂等不重复追加', () => {
  // live 会话：append 联动 snapshotEvents，latestPolicyOf 随翻写变化（生产事件流形态）。
  const events = [{ type: 'approval/policy', data: { policy: 'never', source: 'delegation' } }];
  const appended = [];
  const child = {
    id: 'child',
    header: { parentSession: 'mid', isSeeded: false, delegationDepth: 2, origin: 'subagent' },
    snapshotEvents: () => events,
    appended,
    append(type, data) { appended.push({ type, data }); events.push({ type, data }); },
  };
  const { root, mid } = chain();
  const list = [root, mid, child];
  const config = { mode: 'rules', trigger: { presets: ['auto-approve'], subagents: 'review' } };
  const { coverage, audits } = harness({ list, config, presetsById: { root: 'auto-approve' } });

  // 1) 覆盖：never → ask。
  coverage.onSessionCreated(child);
  assert.equal(latestPolicyOf(child), 'ask');
  assert.equal(appended.filter((entry) => entry.type === 'approval/policy').length, 1);

  // 2) 根预设切出名单（停止接管）：实际保留 ask，审计报 ask、零追加。
  config.trigger.presets = ['workspace-write'];
  coverage.onSessionCreated(child);
  assert.equal(appended.filter((entry) => entry.type === 'approval/policy').length, 1, '停止时零追加');
  assert.equal(latestPolicyOf(child), 'ask', '已写策略不回撤');
  const stopSkip = audits.filter((entry) => entry.action === 'skip').at(-1);
  assert.match(stopSkip.reason, /本次不接管，子会话现行审批策略为 ask/u);

  // 3) 根预设切回名单：幂等（已 ask 不再翻写）。
  config.trigger.presets = ['auto-approve'];
  coverage.onSessionCreated(child);
  assert.equal(appended.filter((entry) => entry.type === 'approval/policy').length, 1, '幂等不重复追加');
  assert.equal(latestPolicyOf(child), 'ask');
});

test('onSessionCreated：trigger.subagents=skip → 零追加 + skip 审计', () => {
  const { child, list } = chain();
  const { coverage, audits } = harness({
    list,
    config: { trigger: { presets: ['auto-approve'], subagents: 'skip' } },
  });
  coverage.onSessionCreated(child);
  assert.equal(child.appended.length, 0);
  const skip = audits.find((entry) => entry.action === 'skip');
  assert.equal(skip.preset, 'subagent-skip');
});

test('onSessionCreated：append 抛错 → 吞掉并写 error 审计，监听器本身不抛（同步监听器抛错会回滚会话挂载）', () => {
  const { child, list } = chain({ appendThrows: true });
  const { coverage, audits } = harness({ list });
  assert.doesNotThrow(() => coverage.onSessionCreated(child));
  const error = audits.find((entry) => entry.source === 'error');
  assert.match(error.reason, /append denied/);
});

test('onSessionCreated：非委派会话（主会话）→ 不追加、无审计', () => {
  const root = fakeSession({ id: 'root', presets: ['auto-approve'] });
  const { coverage, audits } = harness({ list: [root] });
  coverage.onSessionCreated(root);
  assert.equal(audits.length, 0);
});

test('sweep：对活表里的可覆盖委派会话补翻；主会话、分叉会话与已 ask 会话不动', () => {
  const { child, mid, root, list } = chain({ childPolicies: [undefined] });
  const alreadyAsk = fakeSession({
    id: 'asked',
    header: { parentSession: 'root', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
    policies: [{ policy: 'ask' }],
  });
  const fork = fakeSession({ id: 'forked', header: { parentSession: 'root', isSeeded: true }, policies: [undefined] });
  const full = [root, mid, child, alreadyAsk, fork];
  const { coverage } = harness({ list: full });
  coverage.sweep();
  assert.equal(child.appended.length, 1);
  assert.equal(alreadyAsk.appended.length, 0);
  assert.equal(root.appended.length, 0);
  assert.equal(mid.appended.length, 0);
  assert.equal(fork.appended.length, 0, '分叉会话（isSeeded 真、depth 缺席）不被补翻');
});

test('modeOf：委派 + 根命中 → auto，审计 preset=subagent 每会话一行', () => {
  const { child, list } = chain();
  const { coverage, audits } = harness({ list });
  assert.equal(coverage.modeOf(ask(child)), 'auto');
  assert.equal(coverage.modeOf(ask(child)), 'auto');
  const reviews = audits.filter((entry) => entry.action === 'review');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].preset, 'subagent');
});

test('modeOf：委派 + subagents=skip / 根不命中 → off', () => {
  const { child, list } = chain();
  const skipAll = harness({ list, config: { trigger: { presets: ['auto-approve'], subagents: 'skip' } } });
  assert.equal(skipAll.coverage.modeOf(ask(child)), 'off');
  const notListed = harness({ list, presetsById: { root: 'workspace-write' } });
  assert.equal(notListed.coverage.modeOf(ask(child)), 'off');
});

test('modeOf：非委派会话 → undefined（落回预设分支）', () => {
  const root = fakeSession({ id: 'root', presets: ['auto-approve'] });
  const { coverage } = harness({ list: [root] });
  assert.equal(coverage.modeOf(ask(root)), undefined);
  assert.equal(coverage.modeOf({}), undefined);
});

test('分叉会话（design §2.2 按主会话对待）：modeOf → undefined、不写子代理审计', () => {
  // 根会话在表且预设命中。若退回仅按 parentSession 判委派，分叉会被误接管，本组断言须红。
  const root = fakeSession({ id: 'root', presets: ['auto-approve'] });
  const list = [root];
  const { coverage, audits } = harness({ list, presetsById: { root: 'auto-approve' } });
  const liveForm = ask(fakeSession({ id: 'fork-live', header: { parentSession: 'root', isSeeded: true }, policies: [undefined] }));
  const reloadedForm = ask(
    fakeSession({ id: 'fork-disk', header: { parentSession: 'root', isSeeded: true, delegationDepth: 0 }, policies: [undefined] }),
  );
  assert.equal(coverage.modeOf(liveForm), undefined, '内存新建分叉（depth 缺席）＝主会话形态');
  assert.equal(coverage.modeOf(reloadedForm), undefined, '持久化回读分叉（depth 0）＝主会话形态');
  assert.equal(audits.length, 0, '分叉会话不得产生子代理 skip/review 审计行');
});

test('分叉会话：onSessionCreated → 不追加审批策略、无审计（人工通道由主会话分支保留）', () => {
  const root = fakeSession({ id: 'root', presets: ['auto-approve'] });
  const fork = fakeSession({
    id: 'forked',
    header: { parentSession: 'root', isSeeded: true },
    policies: [undefined],
  });
  const { coverage, audits } = harness({ list: [root, fork], presetsById: { root: 'auto-approve' } });
  coverage.onSessionCreated(fork);
  assert.equal(fork.appended.length, 0, '分叉会话保持宿主默认审批策略，不翻 ask');
  assert.equal(audits.length, 0);
});

test('分叉会话：presetOf → undefined（按主会话分支取名，不沿根链）', () => {
  const root = fakeSession({ id: 'root', presets: ['auto-approve'] });
  const fork = fakeSession({ id: 'forked', header: { parentSession: 'root', isSeeded: true }, policies: [undefined] });
  const { coverage } = harness({ list: [root, fork], presetsById: { root: 'auto-approve' } });
  assert.equal(coverage.presetOf(ask(fork)), undefined);
});

// ── 分叉根与委派边（design §2.2：委派只沿委派边上溯） ─────────────────

/**
 * 分叉场景：ancestor（主会话）← fork（用户分叉）← child（fork 的委派子代理）。
 * @param {object} [options] - 选项：ancestorPreset、forkPreset（服务 current 报告的预设名）。
 * @returns {object} {ancestor, fork, child, list, currentBy}。
 */
function forkDelegation(options = {}) {
  const ancestor = liveSession({ id: 'ancestor' });
  const fork = liveSession({ id: 'fork', header: { parentSession: 'ancestor', isSeeded: true } });
  const child = liveSession({
    id: 'child',
    header: { parentSession: 'fork', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
    policies: [undefined],
  });
  return {
    ancestor,
    fork,
    child,
    list: [ancestor, fork, child],
    currentBy: { ancestor: options.ancestorPreset ?? 'workspace-write', fork: options.forkPreset ?? 'auto-approve' },
  };
}

test('分叉根接管方向一：祖先 workspace-write、分叉 auto-approve → 分叉的委派子代理按分叉根接管', () => {
  const scene = forkDelegation({ ancestorPreset: 'workspace-write', forkPreset: 'auto-approve' });
  const h = identityHarness({ list: scene.list, currentBy: scene.currentBy });
  h.coverage.onSessionCreated(scene.child);
  assert.equal(
    scene.child.appended.some((row) => row.type === 'approval/policy' && row.data.policy === 'ask'),
    true,
    '策略按分叉根命中翻 ask（旧实现读祖先 workspace-write 会漏翻）',
  );
  assert.deepEqual(
    scene.child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data),
    [{ preset: 'auto-approve' }],
    '身份登记分叉根命中的预设，不写祖先预设',
  );
  assert.equal(h.coverage.modeOf(ask(scene.child)), 'auto', '请求接管按分叉根');
  assert.deepEqual(h.coverage.decisionOf(scene.child), { cover: true, preset: 'auto-approve' }, '状态折算同根');
  assert.equal(h.coverage.presetOf(ask(scene.child)), 'auto-approve', 'preset 上报分叉根名');
});

test('分叉根接管方向二：祖先 auto-approve、分叉 workspace-write → 不接管，子会话保持宿主原策略', () => {
  const scene = forkDelegation({ ancestorPreset: 'auto-approve', forkPreset: 'workspace-write' });
  const h = identityHarness({ list: scene.list, currentBy: scene.currentBy });
  h.coverage.onSessionCreated(scene.child);
  assert.equal(
    scene.child.appended.length,
    0,
    '不翻 ask、不写身份：子会话保持宿主钉死的 never（旧实现会按祖先命中误翻并写错身份）',
  );
  assert.equal(h.coverage.modeOf(ask(scene.child)), 'off');
  assert.deepEqual(h.coverage.decisionOf(scene.child), { cover: false, preset: 'workspace-write' }, '状态折算：不覆盖、上报分叉根名');
  assert.equal(h.coverage.presetOf(ask(scene.child)), 'workspace-write');
  const skip = h.audits.find((entry) => entry.action === 'skip');
  assert.match(skip.reason, /workspace-write」不在接管名单内/);
});

test('普通多层委派（不经分叉）：按最早主会话根判定，中间层自身预设不参与', () => {
  const root = liveSession({ id: 'root' });
  const mid = liveSession({
    id: 'mid',
    header: { parentSession: 'root', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
    policies: [undefined],
  });
  const child = liveSession({
    id: 'child',
    header: { parentSession: 'mid', isSeeded: false, delegationDepth: 2, origin: 'subagent' },
    policies: [undefined],
  });
  const list = [root, mid, child];
  // 根命中（即便中间层折算是 workspace-write）：接管。
  const hit = identityHarness({ list, currentBy: { root: 'auto-approve', mid: 'workspace-write', child: 'workspace-write' } });
  assert.equal(hit.coverage.modeOf(ask(child)), 'auto');
  assert.deepEqual(hit.coverage.decisionOf(child), { cover: true, preset: 'auto-approve' });
  // 根未命中（即便中间层折算是 auto-approve）：不接管——不按中间层预设猜根。
  const miss = identityHarness({ list, currentBy: { root: 'workspace-write', mid: 'auto-approve', child: 'auto-approve' } });
  assert.equal(miss.coverage.modeOf(ask(child)), 'off');
  assert.deepEqual(miss.coverage.decisionOf(child), { cover: false, preset: 'workspace-write' });
});

test('委派链穿过分叉：main → 委派A → A 的分叉 → 分叉的委派 B：判定随分叉根，不随 main/A', () => {
  const main = liveSession({ id: 'main' });
  const agentA = liveSession({
    id: 'A',
    header: { parentSession: 'main', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
    policies: [undefined],
  });
  const forkA = liveSession({ id: 'fork-A', header: { parentSession: 'A', isSeeded: true } });
  const agentB = liveSession({
    id: 'B',
    header: { parentSession: 'fork-A', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
    policies: [undefined],
  });
  const list = [main, agentA, forkA, agentB];
  // 分叉根不在名单（main/A 均为 auto-approve）：不接管——旧实现越过分叉根按 main 命中。
  const miss = identityHarness({ list, currentBy: { main: 'auto-approve', A: 'auto-approve', 'fork-A': 'workspace-write' } });
  miss.coverage.onSessionCreated(agentB);
  assert.equal(agentB.appended.length, 0, '分叉根未命中：B 不翻策略、不写身份');
  assert.deepEqual(miss.coverage.decisionOf(agentB), { cover: false, preset: 'workspace-write' });
  // 分叉根命中（main/A 均为 workspace-write）：以 fork-A 为根接管。
  const hit = identityHarness({ list, currentBy: { main: 'workspace-write', A: 'workspace-write', 'fork-A': 'auto-approve' } });
  hit.coverage.onSessionCreated(agentB);
  assert.equal(agentB.appended.some((row) => row.type === 'approval/policy' && row.data.policy === 'ask'), true, '分叉根命中：B 翻 ask');
  assert.deepEqual(
    agentB.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data),
    [{ preset: 'auto-approve' }],
    '身份登记分叉根预设',
  );
});

test('分叉根预设运行中变化后的跟随：随分叉根改写身份与接管；祖先切换不影响', () => {
  const scene = forkDelegation({ ancestorPreset: 'workspace-write', forkPreset: 'auto-approve' });
  const h = identityHarness({ list: scene.list, currentBy: scene.currentBy });
  h.coverage.onSessionCreated(scene.child);
  // 跟随表登记根＝fork（不是 ancestor）：fork 切到 plan-mode，子会话身份随根改写。
  h.serviceState.currentBy.fork = 'plan-mode';
  h.coverage.onSessionEvent(scene.fork, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.deepEqual(
    scene.child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset),
    ['auto-approve', 'plan-mode'],
    '分叉根切换后身份跟随改写',
  );
  // 祖先切换预设：没有以 ancestor 为根的跟随条目，子会话不受影响（不越过分叉根传播）。
  h.serviceState.currentBy.ancestor = 'auto-approve';
  h.coverage.onSessionEvent(scene.ancestor, { type: 'permission/preset', data: { preset: 'auto-approve' } });
  assert.equal(scene.child.appended.filter((row) => row.type === 'permission/preset').length, 2, '祖先事件不触发子会话改写');
  // 分叉根切出接管名单：身份跟随照常（与接管判定解耦），接管判定转 off。
  h.serviceState.currentBy.fork = 'workspace-write';
  h.coverage.onSessionEvent(scene.fork, { type: 'permission/preset', data: { preset: 'workspace-write' } });
  assert.deepEqual(
    scene.child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset),
    ['auto-approve', 'plan-mode', 'workspace-write'],
    '身份跟随与接管判定解耦：分叉根切出名单仍改写身份',
  );
  assert.equal(h.coverage.modeOf(ask(scene.child)), 'off', '分叉根不在名单：接管转 off（升权按宿主普通瀑布交人工）');
  // 分叉根切回名单：接管恢复（根查找每次现读分叉根预设）。
  h.serviceState.currentBy.fork = 'auto-approve';
  assert.equal(h.coverage.modeOf(ask(scene.child)), 'auto', '分叉根切回名单：接管恢复');
});

test('父链循环与身份冲突：按不可判定不覆盖（不翻策略、不写身份、preset 缺席）', () => {
  // 委派环：即使环上预设全部命中名单，也不越界猜根。
  const loopA = liveSession({
    id: 'loop-a',
    header: { parentSession: 'loop-b', isSeeded: false, delegationDepth: 2, origin: 'subagent' },
    policies: [undefined],
  });
  const loopB = liveSession({ id: 'loop-b', header: { parentSession: 'loop-a', isSeeded: false, delegationDepth: 1, origin: 'subagent' } });
  const hLoop = identityHarness({ list: [loopA, loopB], currentBy: { 'loop-a': 'auto-approve', 'loop-b': 'auto-approve' } });
  hLoop.coverage.onSessionCreated(loopA);
  assert.equal(loopA.appended.length, 0, '循环：不追加策略与身份');
  assert.equal(hLoop.coverage.modeOf(ask(loopA)), 'off');
  assert.deepEqual(hLoop.coverage.decisionOf(loopA), { cover: false }, '循环：preset 缺席（不可判定）');
  // 身份冲突（相邻委派深度未递减）：即使链上全部命中，同样不覆盖。
  const main = liveSession({ id: 'main' });
  const c1 = liveSession({
    id: 'c1',
    header: { parentSession: 'd1', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
    policies: [undefined],
  });
  const d1 = liveSession({ id: 'd1', header: { parentSession: 'main', isSeeded: false, delegationDepth: 1, origin: 'subagent' } });
  const hConflict = identityHarness({ list: [main, c1, d1], currentBy: { main: 'auto-approve', c1: 'auto-approve', d1: 'auto-approve' } });
  hConflict.coverage.onSessionCreated(c1);
  assert.equal(c1.appended.length, 0, '身份冲突：不追加策略与身份');
  assert.equal(hConflict.coverage.modeOf(ask(c1)), 'off');
  assert.deepEqual(hConflict.coverage.decisionOf(c1), { cover: false }, '身份冲突：preset 缺席（不可判定）');
});

test('createMode：coverage 先于预设分支；非委派不受影响', () => {
  const audits = [];
  const coverageStub = {
    modeOf(request) {
      if (request?.agent?.session?.id === 'child') return 'auto';
      return undefined;
    },
  };
  const mode = createMode({
    current: () => ({ trigger: { presets: ['auto-approve'], unknown: 'skip' } }),
    permissionPresets: () => ({ current: () => 'workspace-write' }),
    audit: (fields) => audits.push(fields),
    coverage: coverageStub,
  });
  // 委派子会话：coverage 直接接管（即便预设服务报的是 workspace-write）。
  assert.equal(mode.mode(ask({ id: 'child' })), 'auto');
  // 主会话：走原有预设分支（workspace-write → off）。
  assert.equal(mode.mode(ask({ id: 'root' })), 'off');
  // 无 coverage 时行为不变（旧调用形态）。
  const legacy = createMode({
    current: () => ({ trigger: { presets: ['auto-approve'], unknown: 'skip' } }),
    permissionPresets: () => ({ current: () => 'auto-approve' }),
    audit: () => {},
  });
  assert.equal(legacy.mode(ask({ id: 'root' })), 'auto');
});

test('config：trigger.subagents 默认 review；skip 合法；非法值被 schema 拒', () => {
  assert.equal(normalizeConfig({}).trigger.subagents, 'review');
  // raw resolve 的默认值是 volatile 引用——引用当前值是 review，归一化后解包。
  const rawDefault = Config({}).trigger.subagents;
  assert.equal(isVolatile(rawDefault), true, '默认值应是 volatile 引用（否则锚到的 schemastery <3.18.4）');
  assert.equal(rawDefault.get(), 'review');
  assert.equal(normalizeConfig({ trigger: { subagents: 'skip' } }).trigger.subagents, 'skip');
  assert.throws(() => Config({ trigger: { subagents: 'nope' } }));
});

// ── 委派子会话身份写入与跟随传播（需求增补 H4／design §12.2） ─────────────────

/**
 * 可演进会话：事件表可追加、`append` 同时落事件流（与宿主事件日志同形——写入后折叠身份随之更新）。
 * @param {object} [options] - 选项：id、header、初始 presets/policies、appendThrows。
 * @returns {object} 会话替身。
 */
function liveSession(options = {}) {
  const events = [];
  for (const preset of options.presets ?? []) events.push({ type: 'permission/preset', data: { preset } });
  for (const policy of options.policies ?? []) {
    events.push({ type: 'approval/policy', data: policy === undefined ? { policy: 'never', source: 'delegation' } : policy });
  }
  const appended = [];
  const state = { failIdentityAppend: options.failIdentityAppend === true };
  return {
    id: options.id ?? 's1',
    header: options.header ?? {},
    snapshotEvents: () => events,
    appended,
    state,
    /** 模拟用户在页面上改预设：只进事件流，不经插件。 */
    userSetsPreset(name) {
      events.push({ type: 'permission/preset', data: { preset: name } });
    },
    append(type, data) {
      if (options.appendThrows === true) throw new Error('append denied');
      if (state.failIdentityAppend && type === 'permission/preset') throw new Error('identity append denied');
      appended.push({ type, data });
      events.push({ type, data });
    },
  };
}

/**
 * 身份装配：权限预设服务带全量目录方法（names/specOf/permissionState 可演进）。
 * @param {object} [options] - 选项：list、config、catalog、specs、currentBy、stateBy。
 * @returns {object} 句柄（coverage、audits 与可变服务状态）。
 */
function identityHarness(options = {}) {
  const audits = [];
  const catalog = options.catalog ?? ['auto-approve', 'plan-mode', 'workspace-write'];
  const specs = options.specs ?? {
    'auto-approve': { sandbox: 'workspace-write', approval: 'ask' },
    'plan-mode': { sandbox: 'read-only', approval: 'ask' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'never' },
  };
  const currentBy = options.currentBy ?? { root: 'auto-approve' };
  const stateBy = options.stateBy ?? {};
  const serviceState = { catalog, specs, currentBy, stateBy };
  const list = options.list;
  const coverage = createSubagentCoverage({
    current: () => options.config ?? { mode: 'rules', trigger: { presets: ['auto-approve', 'ghost-preset', 'custom'], subagents: 'review' } },
    permissionPresets: () => ({
      current: (session) => serviceState.currentBy[session?.id],
      names: serviceState.catalog,
      specOf: (name) => serviceState.specs[name],
      permissionState: (session) => serviceState.stateBy[session?.id],
    }),
    sessionsOf: () => ({ list: () => list }),
    audit: (fields) => audits.push(fields),
  });
  return { coverage, audits, serviceState };
}

/** 委派子会话（父 root）＋ 根会话的最小组合。 */
function rootAndChild(childOptions = {}) {
  const root = liveSession({ id: 'root' });
  const child = liveSession({
    id: 'child',
    header: { parentSession: 'root', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
    policies: [undefined],
    ...childOptions,
  });
  return { root, child, list: [root, child] };
}

test('身份写入（create）：覆盖命中追加 permission/preset 身份事件；同值不重复追加', () => {
  // 子会话无身份事件：覆盖命中后追加身份（只写 preset 字段，不动旋钮——append('permission/preset', …)）。
  const fresh = rootAndChild();
  const freshH = identityHarness({ list: fresh.list });
  freshH.coverage.onSessionCreated(fresh.child);
  const identityFresh = fresh.child.appended.filter((row) => row.type === 'permission/preset');
  assert.equal(identityFresh.length, 1, '恰一条身份事件');
  assert.deepEqual(identityFresh[0].data, { preset: 'auto-approve' }, '身份只写 preset 字段（不写穿沙箱/审批旋钮）');
  assert.equal(fresh.child.appended.some((row) => row.type === 'approval/policy' && row.data.policy === 'ask'), true, '策略照常翻 ask');

  // 子会话已带同值身份事件（委派捕获带入）：不重复追加身份，但登记跟随（后续随根改写可观察）。
  const seeded = rootAndChild({ presets: ['auto-approve'] });
  const seededH = identityHarness({ list: seeded.list });
  seededH.coverage.onSessionCreated(seeded.child);
  assert.equal(seeded.child.appended.filter((row) => row.type === 'permission/preset').length, 0, '同值身份不重复追加');
  // 跟随已登记：根换到 plan-mode → 子会话改写（同值不追加但登记的直接证据）。
  seededH.serviceState.currentBy.root = 'plan-mode';
  seededH.coverage.onSessionEvent(seeded.root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.deepEqual(
    seeded.child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data),
    [{ preset: 'plan-mode' }],
    '同值创建也登记跟随：根切换后随根改写',
  );
});

test('身份写入例外：不可解析名与服务缺席不写身份、不进跟随表（需求 H4 例外条款）', () => {
  // 目录外名（ghost-preset 在接管名单内但不在宿主目录）：覆盖命中翻策略，但不写身份。
  const ghost = rootAndChild();
  const ghostH = identityHarness({ list: ghost.list, currentBy: { root: 'ghost-preset' } });
  ghostH.coverage.onSessionCreated(ghost.child);
  assert.equal(ghost.child.appended.some((row) => row.type === 'approval/policy'), true, '策略照常翻 ask');
  assert.equal(ghost.child.appended.some((row) => row.type === 'permission/preset'), false, '目录外名不写身份');
  // 未进跟随表：根随后切换到可解析名，子会话不被改写。
  ghostH.serviceState.currentBy.root = 'plan-mode';
  ghostH.coverage.onSessionEvent(ghost.root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.equal(ghost.child.appended.some((row) => row.type === 'permission/preset'), false, '未登记跟随：不随根改写');

  // 服务缺席（names 读不到）：目录为空 → 名不可解析 → 同一路径不写身份。
  const bare = rootAndChild();
  const bareH = identityHarness({ list: bare.list, catalog: [] });
  bareH.coverage.onSessionCreated(bare.child);
  assert.equal(bare.child.appended.some((row) => row.type === 'permission/preset'), false, '目录不可读不写身份');
});

test('身份写入失败只记审计：策略翻写与接管不受影响（需求 H4 失败处理）', () => {
  const pair = rootAndChild({ appendThrows: true });
  const h = identityHarness({ list: pair.list });
  // onSessionCreated 内层 try 包裹整体：策略 append 先抛 → 走 error 审计路径（不外抛）。
  assert.doesNotThrow(() => h.coverage.onSessionCreated(pair.child));
  const error = h.audits.find((entry) => entry.source === 'error');
  assert.ok(error, '写入失败应写 error 审计行');
});

test('装载补扫（sweep）：折叠身份缺失补写并登记；在场不等于待写名不改写不登记（保守）', () => {
  // 折叠身份缺失：补扫补写身份并登记跟随。
  const missing = rootAndChild();
  const missingH = identityHarness({ list: missing.list });
  missingH.coverage.onSessionCreated(missing.child, 'sweep');
  assert.deepEqual(
    missing.child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data),
    [{ preset: 'auto-approve' }],
    '补扫对无身份会话补写',
  );

  // 折叠身份在场且等于待写名：只登记、不重复写。
  const same = rootAndChild({ presets: ['auto-approve'] });
  const sameH = identityHarness({ list: same.list });
  sameH.coverage.onSessionCreated(same.child, 'sweep');
  assert.equal(same.child.appended.filter((row) => row.type === 'permission/preset').length, 0, '同值不重复写');
  sameH.serviceState.currentBy.root = 'plan-mode';
  sameH.coverage.onSessionEvent(same.root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.equal(
    same.child.appended.filter((row) => row.type === 'permission/preset').length,
    1,
    '同值补扫也登记跟随：随根改写到 plan-mode',
  );

  // 折叠身份在场且不等于待写名（用户单独设置或委派捕获）：不改写、不登记——
  // 补扫时点来源不可分辨，改写会破坏「用户单独改过的不跟随」。
  const diverged = rootAndChild({ presets: ['workspace-write'] });
  const divergedH = identityHarness({ list: diverged.list });
  divergedH.coverage.onSessionCreated(diverged.child, 'sweep');
  assert.equal(diverged.child.appended.filter((row) => row.type === 'permission/preset').length, 0, '不一致不补写身份');
  divergedH.serviceState.currentBy.root = 'plan-mode';
  divergedH.coverage.onSessionEvent(diverged.root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.equal(diverged.child.appended.filter((row) => row.type === 'permission/preset').length, 0, '未登记跟随：不随根改写');
});

test('跟随传播规则 1：根换到可解析名 → 仍在跟随的子会话改写新名并更新登记', () => {
  const { root, child, list } = rootAndChild();
  const h = identityHarness({ list });
  h.coverage.onSessionCreated(child);
  assert.deepEqual(child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset), ['auto-approve']);
  // 根换 plan-mode（目录内）：子会话改写新名。
  h.serviceState.currentBy.root = 'plan-mode';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.deepEqual(child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset), ['auto-approve', 'plan-mode']);
  // 条目已更新为新名：同值事件再到达不动作；切回旧名再改写（登记同步更新）。
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.equal(child.appended.filter((row) => row.type === 'permission/preset').length, 2, '与已写名相同不动作');
  h.serviceState.currentBy.root = 'auto-approve';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'auto-approve' } });
  assert.deepEqual(
    child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset),
    ['auto-approve', 'plan-mode', 'auto-approve'],
    '切回旧名照常改写（等值档名只是落点登记，不锁死）',
  );
});

test('跟随传播规则 2：子会话被单独设置 → 脱离跟随、不改写、审计一次', () => {
  const { root, child, list } = rootAndChild();
  const h = identityHarness({ list });
  h.coverage.onSessionCreated(child);
  // 用户在子会话页面单独改预设（不经插件）。
  child.userSetsPreset('workspace-write');
  h.serviceState.currentBy.root = 'plan-mode';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.deepEqual(
    child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset),
    ['auto-approve'],
    '单独设置后不随根改写',
  );
  const leave = h.audits.find((entry) => /单独设置/.test(entry.reason ?? ''));
  assert.ok(leave, '脱离跟随应审计');
  // 条目已删：根再切也不改写（不复活）。
  h.serviceState.currentBy.root = 'auto-approve';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'auto-approve' } });
  assert.equal(child.appended.filter((row) => row.type === 'permission/preset').length, 1, '脱离后不再跟随');
});

test('跟随传播规则 3：根切 custom／不可解析名 → 改写为等值档；无等值档不写并审计', () => {
  // 等值档：子会话折叠后的（沙箱，审批）二元组与 plan-mode 规格相等（声明顺序在 auto-approve 之后，
  // 且 auto-approve 规格不同——首个相等即 plan-mode，不因序早而误配）。
  const { root, child, list } = rootAndChild();
  const h = identityHarness({ list, stateBy: { child: { sandbox: 'read-only', approval: 'ask' } } });
  h.coverage.onSessionCreated(child);
  // 根切 custom：服务 current 报 'custom'（无目录身份），等值档查找按子会话权限设置。
  h.serviceState.currentBy.root = 'custom';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'custom' } });
  assert.deepEqual(
    child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset),
    ['auto-approve', 'plan-mode'],
    '不可解析名改写为等值档 plan-mode',
  );
  // 条目记录等值档名：以此为恢复基线——子会话再被改回非等值档（用户单独设置）即脱离。
  child.userSetsPreset('workspace-write');
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'custom' } });
  assert.equal(child.appended.filter((row) => row.type === 'permission/preset').length, 2, '等值档后单独设置照常脱离');

  // 无等值档：权限设置不匹配任何目录规格 → 不写、审计一次。
  const alone = rootAndChild();
  const aloneH = identityHarness({ list: alone.list, stateBy: { child: { sandbox: 'danger-full-access', approval: 'ask' } } });
  aloneH.coverage.onSessionCreated(alone.child);
  aloneH.serviceState.currentBy.root = 'custom';
  aloneH.coverage.onSessionEvent(alone.root, { type: 'permission/preset', data: { preset: 'custom' } });
  assert.equal(alone.child.appended.filter((row) => row.type === 'permission/preset').length, 1, '无等值档不写身份');
  assert.ok(aloneH.audits.some((entry) => /无等值预设档/.test(entry.reason ?? '')), '无等值档应审计');
});

test('跟随传播：子会话已不在活会话表 → 删条目并审计；不写入', () => {
  const { root, child } = rootAndChild();
  const list = [root, child];
  const h = identityHarness({ list });
  h.coverage.onSessionCreated(child);
  // 子会话离开活表（会话结束）：根事件到达时删条目、审计一次、不写入。
  const index = list.indexOf(child);
  list.splice(index, 1);
  h.serviceState.currentBy.root = 'plan-mode';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.equal(child.appended.filter((row) => row.type === 'permission/preset').length, 1, '已不在活表：不写入');
  const gone = h.audits.find((entry) => /不在活会话表/.test(entry.reason ?? ''));
  assert.ok(gone, '删条目应审计');
  // 子会话重新入表也不复活（条目已删）。
  list.push(child);
  h.serviceState.currentBy.root = 'workspace-write';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'workspace-write' } });
  assert.equal(child.appended.filter((row) => row.type === 'permission/preset').length, 1, '条目已删：重新入表不复活跟随');
});

test('跟随传播：三类触发事件之外的类型不动作；子会话事件不触发（无回路）', () => {
  const { root, child, list } = rootAndChild();
  const h = identityHarness({ list });
  h.coverage.onSessionCreated(child);
  // 非 Exposed 事件类型：不触发。
  h.coverage.onSessionEvent(root, { type: 'tool/call', data: {} });
  assert.equal(child.appended.filter((row) => row.type === 'permission/preset').length, 1, '无关事件不触发传播');
  // 事件挂在子会话（非登记根）上：没有以子会话为根的跟随条目，不动作——插件自己的改写事件
  // 经同一通道到达也不会形成回路。
  h.coverage.onSessionEvent(child, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.equal(child.appended.filter((row) => row.type === 'permission/preset').length, 1, '子会话事件不触发传播（无回路）');
  // sandbox/mode 与 approval/policy 事件同样触发（旋钮变化影响服务派生）。
  h.serviceState.currentBy.root = 'plan-mode';
  h.coverage.onSessionEvent(root, { type: 'sandbox/mode', data: { mode: 'read-only' } });
  assert.equal(child.appended.filter((row) => row.type === 'permission/preset').length, 2, 'sandbox/mode 事件触发重派生');
});

test('跟随传播监听自接：监听体内异常不外抛，写 error 审计（不影响宿主事件分发）', () => {
  const { root, child, list } = rootAndChild();
  const h = identityHarness({ list });
  h.coverage.onSessionCreated(child);
  assert.equal(child.appended.filter((row) => row.type === 'permission/preset').length, 1, '前置：身份已写');
  // 服务 current 抛错被 presetNameOf 自含（折叠承接，design §6.2 同形态）——那不是外层 catch 的场景。
  // 外层 catch 兜的是更早的畸形输入：会话对象 id 读取即抛（宿主侧破损对象）。
  const broken = new Proxy({}, { get(_target, key) { if (key === 'id') throw new Error('svc boom'); return undefined; } });
  assert.doesNotThrow(() => h.coverage.onSessionEvent(broken, { type: 'permission/preset', data: { preset: 'plan-mode' } }));
  const error = h.audits.find((entry) => entry.source === 'error' && /跟随传播监听异常/.test(entry.reason ?? ''));
  assert.ok(error, '应写跟随传播 error 审计行');
  assert.match(error.reason, /svc boom/u);
});

test('身份写入失败登记待写：策略翻写照常、首次失败有审计；下次根事件重试仍失败保持待写（需求 H4 失败处理）', () => {
  // 分离用例：只让 permission/preset 的 append 抛错（策略 append 成功）——钉住
  // 「失败轮不按成功登记跟随基线」：不登记跟随表的子会话不会被下次根事件误判为用户单独设置。
  const { root, child, list } = rootAndChild({ failIdentityAppend: true });
  const h = identityHarness({ list });
  h.coverage.onSessionCreated(child);
  // 策略照常翻 ask、身份写失败有审计行（沿用既有身份写入失败行）。
  assert.equal(child.appended.some((row) => row.type === 'approval/policy' && row.data.policy === 'ask'), true, '策略翻写不受身份失败影响');
  assert.equal(child.appended.some((row) => row.type === 'permission/preset'), false, '身份写入失败');
  assert.ok(h.audits.some((entry) => entry.source === 'error' && /身份事件写入失败/.test(entry.reason ?? '')), '失败应写审计');
  // 待写重试（验收决定：首次写入失败登记待写、根切换自动重试）：根切换触发重试——
  // append 仍失败，保持待写、留重试失败审计。
  h.serviceState.currentBy.root = 'plan-mode';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.equal(child.appended.some((row) => row.type === 'permission/preset'), false, '重试仍失败：不写身份');
  assert.ok(h.audits.some((entry) => entry.source === 'error' && /待写重试失败/.test(entry.reason ?? '')), '重试失败应写审计');
  // 再切换仍重试（待写保持）：恢复写入后补写成功（另例断言），本例保持失败态。
  h.serviceState.currentBy.root = 'auto-approve';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'auto-approve' } });
  assert.ok(h.audits.filter((entry) => entry.source === 'error' && /待写重试失败/.test(entry.reason ?? '')).length >= 2, '待写保持：下次根事件再次重试');
});

test('待写重试：待写重试成功 → 写入本次派生名并进跟随表，基线＝本次写入名', () => {
  const { root, child, list } = rootAndChild({ failIdentityAppend: true });
  const h = identityHarness({ list });
  h.coverage.onSessionCreated(child);
  assert.equal(child.appended.some((row) => row.type === 'permission/preset'), false, '前置：首次写入失败、待写在册');
  child.state.failIdentityAppend = false; // 恢复写入。
  h.serviceState.currentBy.root = 'plan-mode';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  const identities = child.appended.filter((row) => row.type === 'permission/preset');
  assert.deepEqual(identities.map((row) => row.data.preset), ['plan-mode'], '重试写入重派生名');
  assert.ok(h.audits.some((entry) => entry.action === 'review' && /待写重试成功.*plan-mode/.test(entry.reason ?? '')), '重试成功审计行（独立落、不进 cover 去重）');
  // 已进跟随表：根再切换时按跟随改写（基线＝上次成功写入名 plan-mode）。
  h.serviceState.currentBy.root = 'auto-approve';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'auto-approve' } });
  assert.deepEqual(child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset), ['plan-mode', 'auto-approve'], '跟随改写按基线工作');
});

test('待写重试：重试时折叠身份已等于重派生名 → 视为已同步，删待写直接进跟随表（不追加）', () => {
  const { root, child, list } = rootAndChild({ failIdentityAppend: true });
  const h = identityHarness({ list });
  h.coverage.onSessionCreated(child);
  child.state.failIdentityAppend = false;
  child.userSetsPreset('plan-mode'); // 用户（或残留）把子会话身份设成了下次的根预设名。
  h.serviceState.currentBy.root = 'plan-mode';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.equal(child.appended.some((row) => row.type === 'permission/preset'), false, '已同步：同值不追加');
  assert.ok(h.audits.some((entry) => entry.action === 'review' && /待写重试成功.*已等于/.test(entry.reason ?? '')), '已同步形态的成功审计');
  // 已进跟随表：后续根切换照常跟随改写。
  h.serviceState.currentBy.root = 'auto-approve';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'auto-approve' } });
  assert.deepEqual(child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset), ['auto-approve'], '登记跟随后照常改写');
});

test('待写重试：重试时折叠身份在场且不等于重派生名 → 删待写不覆盖写（补扫保守口径）', () => {
  const { root, child, list } = rootAndChild({ failIdentityAppend: true });
  const h = identityHarness({ list });
  h.coverage.onSessionCreated(child);
  child.state.failIdentityAppend = false;
  child.userSetsPreset('workspace-write'); // 捕获残留或用户单独设置——来源不可分辨。
  h.serviceState.currentBy.root = 'plan-mode';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.equal(child.appended.some((row) => row.type === 'permission/preset'), false, '不覆盖写在场身份');
  assert.ok(h.audits.some((entry) => entry.action === 'skip' && /待写脱离.*不改写/.test(entry.reason ?? '')), '脱离审计一行');
  // 待写已删：后续根事件不再重试、也不跟随。
  h.serviceState.currentBy.root = 'auto-approve';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'auto-approve' } });
  assert.equal(child.appended.some((row) => row.type === 'permission/preset'), false, '待写删后不再重试');
  assert.equal(h.audits.filter((entry) => /待写/.test(entry.reason ?? '')).length, 1, '无重复待写审计');
});

test('待写重试：子会话退出活会话表 → 重试时删待写并审计', () => {
  const { root, child, list } = rootAndChild({ failIdentityAppend: true });
  const h = identityHarness({ list: [root] }); // child 不在活会话表。
  h.coverage.onSessionCreated(child);
  h.serviceState.currentBy.root = 'plan-mode';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.ok(h.audits.some((entry) => /待写脱离.*已不在活会话表/.test(entry.reason ?? '')), '脱离审计在场');
  assert.equal(child.appended.some((row) => row.type === 'permission/preset'), false, '不写已退出会话（策略追加为创建时既有形态，不计）');
});

test('待写重试：重派生名不可判定（custom 且无等值档）→ 审计跳过、保持待写；有等值档 → 写等值档名', () => {
  const { root, child, list } = rootAndChild({ failIdentityAppend: true });
  const h = identityHarness({ list });
  h.coverage.onSessionCreated(child);
  child.state.failIdentityAppend = false;
  // custom 不可解析且子会话权限状态无匹配等值档：审计跳过、保持待写。
  h.serviceState.currentBy.root = 'custom';
  h.coverage.onSessionEvent(root, { type: 'sandbox/mode', data: { mode: 'custom' } });
  assert.equal(child.appended.some((row) => row.type === 'permission/preset'), false, '无等值档不写');
  assert.ok(h.audits.some((entry) => entry.action === 'skip' && /无等值预设档.*保持待写/.test(entry.reason ?? '')), '跳过审计一行');
  // 给子会话匹配 plan-mode 的权限状态：下次根事件重试写等值档名。
  h.serviceState.stateBy.child = { sandbox: 'read-only', approval: 'ask' };
  h.coverage.onSessionEvent(root, { type: 'approval/policy', data: { policy: 'ask' } });
  assert.deepEqual(child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset), ['plan-mode'], '等值档路径记等值档名');
  assert.ok(h.audits.some((entry) => entry.action === 'review' && /待写重试成功.*plan-mode/.test(entry.reason ?? '')), '等值档重试成功审计');
});

test('待写重试：待写容量淘汰（1000，超限删最旧）——被淘汰子会话不再重试', () => {
  const root = liveSession({ id: 'root' });
  const children = [];
  for (let index = 0; index <= 1000; index += 1) {
    children.push(liveSession({
      id: `c${index}`,
      header: { parentSession: 'root', isSeeded: false, delegationDepth: 1, origin: 'subagent' },
      policies: [undefined],
      failIdentityAppend: true,
    }));
  }
  const list = [root, ...children];
  const h = identityHarness({ list });
  for (const child of children) h.coverage.onSessionCreated(child);
  for (const child of children) child.state.failIdentityAppend = false; // 全部恢复写入。
  h.serviceState.currentBy.root = 'plan-mode';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.equal(children[0].appended.some((row) => row.type === 'permission/preset'), false, '最旧待写条目被淘汰：不重试');
  assert.equal(children[1000].appended.some((row) => row.type === 'permission/preset' && row.data.preset === 'plan-mode'), true, '最新待写条目照常重试');
});

test('待写重试：装载补扫补写失败同形登记待写（重建后经补扫恢复）', () => {
  const { root, child, list } = rootAndChild({ failIdentityAppend: true });
  const h = identityHarness({ list });
  h.coverage.sweep(); // 补扫：child 无折叠身份、覆盖命中 → 补写失败 → 登记待写。
  assert.equal(child.appended.some((row) => row.type === 'permission/preset'), false, '补写失败');
  child.state.failIdentityAppend = false;
  h.serviceState.currentBy.root = 'plan-mode';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.deepEqual(child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset), ['plan-mode'], '补扫登记的待写经根事件重试恢复');
});

// ── 纯判定入口 decisionOf（子代理覆盖判定：状态接口与请求接管共用覆盖依据） ─────────────────

test('子代理覆盖判定：decisionOf 纯判定——委派命中/未命中/不可达/skip 各形态，不写审计不碰去重', () => {
  const { root, child, list } = rootAndChild();
  const h = identityHarness({ list });
  const before = JSON.stringify(h.audits);
  assert.equal(h.coverage.decisionOf(root), undefined, '非委派会话返回 undefined');
  assert.equal(h.coverage.decisionOf(undefined), undefined, '无会话返回 undefined');
  assert.deepEqual(h.coverage.decisionOf(child), { cover: true, preset: 'auto-approve' }, '根命中：cover＋根预设名');
  h.serviceState.currentBy.root = 'workspace-write'; // 目录内但不在触发名单。
  assert.deepEqual(h.coverage.decisionOf(child), { cover: false, preset: 'workspace-write' }, '根未命中：不覆盖、仍上报根名');
  h.serviceState.currentBy.root = 'auto-approve';
  const orphan = liveSession({ id: 'orphan', header: { parentSession: 'gone', delegationDepth: 2 } });
  const h2 = identityHarness({ list: [root, child, orphan] });
  assert.deepEqual(h2.coverage.decisionOf(orphan), { cover: false }, '根不可达：不覆盖、preset 缺席');
  const hSkip = identityHarness({ list, config: { mode: 'rules', trigger: { presets: ['auto-approve'], subagents: 'skip' } } });
  assert.deepEqual(hSkip.coverage.decisionOf(child), { cover: false }, 'skip：不解析根预设、preset 缺席');
  assert.equal(JSON.stringify(h.audits), before, '纯判定不写任何审计');
});

test('子代理覆盖判定：decisionOf 与 modeOf 同条件一致（auto↔cover、off/skip↔不覆盖）', () => {
  const { root, child, list } = rootAndChild();
  const h = identityHarness({ list });
  const requestOf = (session) => ({ agent: { session } });
  // 根命中：判定 cover=true ↔ modeOf auto。
  assert.equal(h.coverage.decisionOf(child).cover, true);
  assert.equal(h.coverage.modeOf(requestOf(child)), 'auto');
  // 根未命中（名字在目录、不在名单）：cover=false ↔ modeOf off。
  h.serviceState.currentBy.root = 'workspace-write';
  assert.equal(h.coverage.decisionOf(child).cover, false);
  assert.equal(h.coverage.modeOf(requestOf(child)), 'off');
  // skip：cover=false ↔ modeOf off。
  const hSkip = identityHarness({ list, config: { mode: 'rules', trigger: { presets: ['auto-approve'], subagents: 'skip' } } });
  assert.equal(hSkip.coverage.decisionOf(child).cover, false);
  assert.equal(hSkip.coverage.modeOf(requestOf(child)), 'off');
});

test('跟随改写轮写入失败保持原基线：不误判单独设置，恢复后下次根事件按原基线重试', () => {
  const { root, child, list } = rootAndChild();
  const h = identityHarness({ list });
  h.coverage.onSessionCreated(child);
  assert.deepEqual(child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset), ['auto-approve']);
  // 改写轮身份 append 失败：条目保持旧基线 auto-approve，子会话折叠身份仍是 auto-approve。
  child.state.failIdentityAppend = true;
  h.serviceState.currentBy.root = 'plan-mode';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'plan-mode' } });
  assert.equal(child.appended.filter((row) => row.type === 'permission/preset').length, 1, '失败轮未写入');
  assert.ok(h.audits.some((entry) => entry.source === 'error' && /身份事件写入失败/.test(entry.reason ?? '')), '失败轮写审计');
  // 恢复写入后再来一次根事件：按旧基线判定（折叠身份＝基线，仍跟随）→ 改写成功并更新基线。
  child.state.failIdentityAppend = false;
  h.serviceState.currentBy.root = 'workspace-write';
  h.coverage.onSessionEvent(root, { type: 'permission/preset', data: { preset: 'workspace-write' } });
  assert.deepEqual(
    child.appended.filter((row) => row.type === 'permission/preset').map((row) => row.data.preset),
    ['auto-approve', 'workspace-write'],
    '失败不永久脱离：恢复后按原基线重试改写',
  );
  // 反证（变异死）：若失败轮把基线更新成了 plan-mode，折叠身份 auto-approve ≠ plan-mode 会
  // 被判「用户单独设置」而脱离——上面第二写就不会发生，断言即红。
});

test('mode=off 期间创建：不翻策略也不写身份（off 期间不新增接管）', () => {
  const { child, list } = rootAndChild();
  const h = identityHarness({ list, config: { mode: 'off', trigger: { presets: ['auto-approve'], subagents: 'review' } } });
  h.coverage.onSessionCreated(child);
  assert.equal(child.appended.length, 0, 'off 期间零追加（策略与身份都不写）');
  const skip = h.audits.find((entry) => entry.action === 'skip');
  assert.equal(skip.preset, 'mode-off');
});
