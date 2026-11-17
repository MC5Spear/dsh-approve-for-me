import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyConfigMigration,
  historyClosureOf,
  legacyHistoryCapsOf,
  normalizeExtraDirectories,
  extraWorkspaceKey,
  LEGACY_BACKFILL_KEYS,
} from '../lib/config-migration.mjs';
import { BUDGET_CANDIDATES, APPROVED_REVIEWER_DEFAULTS } from '../lib/budget.mjs';
import { normalizeConfig, EVIDENCE_BUDGET_KEYS } from '../lib/config.js';

/**
 * 构造迁移测试的归一层＋用户层组合（§6.1 迁移表逐行）：用户层＝raw 层语义（生产实参
 * `ctx.fiber._config`；测试里同一对象兼作归一输入——显式键在两层同值）。
 * @param {object} user - 用户层原始配置（测试里＝apply 收到的对象）。
 * @returns {object} 迁移后的 effective 配置。
 */
const migrate = (user = {}) => applyConfigMigration(normalizeConfig(user), user);

test('§6.1 默认态：历史工具开、跨轮授权关、额外目录空；预算键经 schema 缺省进生效配置', () => {
  const cfg = migrate();
  assert.equal(cfg.evidence.history.enabled, true, 'evidence.history.enabled 默认开');
  assert.equal(cfg.authorization.allowCrossTurn, false, 'authorization.allowCrossTurn 默认关');
  assert.deepEqual(cfg.evidence.local.extraDirectoriesByWorkspace, [], '额外目录默认空');
  assert.deepEqual(cfg.migration.historyClosedReasons, [], '默认无关闭原因');
  assert.deepEqual(cfg.migration.degradedMarkers, [], '默认无降级标记');
  // §3.6 预算 14 键经 Config schema 缺省材料化（与 BUDGET_CANDIDATES 同一常量源）：
  // 材料化值即生效值——缺项不是不设上限，候选值不写入用户 YAML（见纯读取测试）。
  for (const key of EVIDENCE_BUDGET_KEYS) {
    assert.equal(cfg.evidence[key], BUDGET_CANDIDATES.limits[key], `evidence.${key} 缺省＝候选`);
  }
  // reviewer.maxToolSteps 同源：schema 缺省＝已批准生效缺省 6（APPROVED_REVIEWER_DEFAULTS；
  // 旧基准 4 与候选 24 都只是对照组值，不作缺省）。
  assert.equal(cfg.reviewer.maxToolSteps, APPROVED_REVIEWER_DEFAULTS.maxToolSteps);
});

test('§3.6 预算键显式覆盖优先（含 0）；非法值装载即拒、无「回落候选＋notes」回退', () => {
  // 用户层显式非负安全整数经 schema 进材料化层——包括显式 0（0 是合法上限，不是缺省）。
  const explicit = migrate({ evidence: { maxToolCalls: 3, maxScannedEvents: 0 }, reviewer: { maxToolSteps: 7 } });
  assert.equal(explicit.evidence.maxToolCalls, 3);
  assert.equal(explicit.evidence.maxScannedEvents, 0);
  assert.equal(explicit.reviewer.maxToolSteps, 7, '显式工具轮次（含显式 4）原样生效');
  assert.equal(explicit.evidence.maxModelCalls, BUDGET_CANDIDATES.limits.maxModelCalls, '未覆盖键仍取缺省');
  assert.deepEqual(explicit.migration.notes, [], '合法显式值不产生 notes');
  // 显式 4（与旧 schema 默认同值）经 schema 材料化原样生效——显式判定不再需要 raw 层在场性
  // 特判（值即来源：材料化层显式键与缺省同途）。
  const explicitFour = migrate({ reviewer: { maxToolSteps: 4 } });
  assert.equal(explicitFour.reviewer.maxToolSteps, 4);
  // 非法显式值不回退候选（§6.1 装载即拒）：Config schema 拒负数/非整数/字符串——整包加载
  // 失败、报错可见；volatile 原地写入（绕过 schema）由读取层 NAT_BOUND_FIELDS 复查拒绝。
  assert.throws(() => normalizeConfig({ evidence: { maxToolCalls: -5 } }), /maxToolCalls/u, '负数装载即拒');
  assert.throws(() => normalizeConfig({ evidence: { maxScannedEvents: 'many' } }), /maxScannedEvents/u, '字符串装载即拒');
  assert.throws(() => normalizeConfig({ reviewer: { maxToolSteps: 2.5 } }), /maxToolSteps/u, '非整数装载即拒');
});

test('§6.1 context.maxEntries=0：最高优先级关闭全部会话上下文、可信初始与所有历史工具', () => {
  const cfg = migrate({ context: { maxEntries: 0 } });
  assert.equal(cfg.evidence.history.enabled, false, '历史工具关闭');
  assert.deepEqual(cfg.migration.historyClosedReasons, ['context.maxEntries=0']);
  // 即使新开关写 true 也不能越过关闭（恢复须显式改回 maxEntries）。
  const forced = migrate({ context: { maxEntries: 0 }, evidence: { history: { enabled: true } } });
  assert.equal(forced.evidence.history.enabled, false, 'enabled=true 不能越过 maxEntries=0');
});

test('§6.1 context.trustedMaxEntries=0：同时关闭可信采集与历史工具', () => {
  const cfg = migrate({ context: { trustedMaxEntries: 0 } });
  assert.equal(cfg.evidence.history.enabled, false, '历史工具随可信关闭而关闭');
  assert.deepEqual(cfg.migration.historyClosedReasons, ['context.trustedMaxEntries=0']);
});

test('§6.1 旧补取任一零值：历史关闭并记 legacy-history-disabled，enabled=true 不越过；非零不关闭', () => {
  for (const key of LEGACY_BACKFILL_KEYS) {
    const cfg = migrate({ context: { [key]: 0 } });
    assert.equal(cfg.evidence.history.enabled, false, `${key}=0 关闭历史工具`);
    assert.deepEqual(cfg.migration.historyClosedReasons, ['legacy-backfill-zero'], `${key} 的关闭原因`);
    assert.deepEqual(cfg.migration.degradedMarkers, ['legacy-history-disabled'], `${key}=0 记 §8.2 状态词`);
    const forced = migrate({ context: { [key]: 0 }, evidence: { history: { enabled: true } } });
    assert.equal(forced.evidence.history.enabled, false, `${key}=0 时 enabled=true 不生效`);
  }
  const positive = migrate({ context: { backfillMaxCalls: 4, backfillMaxScanEvents: 2000, backfillMaxEntries: 40 } });
  assert.equal(positive.evidence.history.enabled, true, '旧补取正数（含默认值形态）不关闭历史');
  assert.deepEqual(positive.migration.degradedMarkers, [], '无关闭标记');
});

test('§6.1 旧补取正数兼容上限：折进 evidence 预算键并与新总界取较小值；字段缺席不材料化旧默认', () => {
  // 用户层显式写正数 → 兼容上限生效。
  const explicit = migrate({ context: { backfillMaxCalls: 6, backfillMaxScanEvents: 300 } });
  assert.equal(explicit.evidence.maxToolCalls, 6, 'backfillMaxCalls → maxToolCalls 上限');
  assert.equal(explicit.evidence.maxScannedEvents, 300, 'backfillMaxScanEvents → maxScannedEvents 上限');
  assert.equal(explicit.migration.legacyHistoryCaps.returnedEntries, undefined, '返回事件无预算键（由装配层执行）');
  // 与新总界取较小值：用户另写更大的新界 → 仍受旧上限钳制；更小的新界保持。
  const minWithNew = migrate({ context: { backfillMaxCalls: 6 }, evidence: { maxToolCalls: 3 } });
  assert.equal(minWithNew.evidence.maxToolCalls, 3, '新旧取较小值（新界更小保持）');
  const minWithNew2 = migrate({ context: { backfillMaxCalls: 6 }, evidence: { maxToolCalls: 9 } });
  assert.equal(minWithNew2.evidence.maxToolCalls, 6, '新旧取较小值（旧上限更小钳制）');
  // 字段缺席（用户层没写旧键）不材料化旧默认去钳住新默认：新界独享。
  const absent = migrate({ evidence: { maxToolCalls: 100 } });
  assert.equal(absent.evidence.maxToolCalls, 100, '旧键缺席时新界不受旧默认钳制');
  // 显式旧正数可回读（用户清除旧覆盖才采用新预算）。
  assert.deepEqual(legacyHistoryCapsOf({ context: { backfillMaxCalls: 6 } }), { calls: 6 }, 'caps 可回读');
});

test('§6.1 evidence.history.enabled=false：显式关闭历史（零值关闭之外的最后开关）', () => {
  const cfg = migrate({ evidence: { history: { enabled: false } } });
  assert.equal(cfg.evidence.history.enabled, false);
  assert.deepEqual(cfg.migration.historyClosedReasons, ['evidence.history.enabled=false']);
  assert.deepEqual(cfg.migration.degradedMarkers, [], '显式关闭不记 legacy 状态词');
});

test('§6.1 authorization.allowCrossTurn：默认 false，无旧文本自动迁移；非布尔记 notes 并回落默认', () => {
  assert.equal(migrate().authorization.allowCrossTurn, false, '默认关');
  assert.equal(migrate({ authorization: { allowCrossTurn: true } }).authorization.allowCrossTurn, true, '显式开');
  const malformed = migrate({ authorization: { allowCrossTurn: 'yes' } });
  assert.equal(malformed.authorization.allowCrossTurn, false, '非布尔回落默认（不静默钳制）');
  assert.deepEqual(malformed.migration.notes, ['authorization.allowCrossTurn="yes"'], '原始非法值入 notes 可回读');
  const badHistory = migrate({ evidence: { history: { enabled: 1 } } });
  assert.equal(badHistory.evidence.history.enabled, true, '开关非布尔按默认开继续');
  assert.ok(badHistory.migration.notes.some((note) => note.startsWith('evidence.history.enabled=')), '开关非法值入 notes');
});

test('§6.1 额外取证目录：合法行生效、重复工作区/非绝对路径/缺目录不入生效集合并记原因', () => {
  const raw = [
    { workspace: 'D:\\ws', directories: ['D:\\取证', '/srv/evidence'] },
    { workspace: 'D:\\ws', directories: ['E:\\dup'] },
    { workspace: '', directories: ['E:\\x'] },
    { workspace: 'E:\\other', directories: ['relative/path'] },
    { workspace: 'E:\\empty', directories: [] },
    'not-an-object',
  ];
  const cfg = migrate({ evidence: { local: { extraDirectoriesByWorkspace: raw } } });
  assert.deepEqual(
    cfg.evidence.local.extraDirectoriesByWorkspace,
    [{ workspace: 'D:\\ws', directories: ['D:\\取证', '/srv/evidence'] }],
    '只有合法行进入生效集合',
  );
  const reasons = cfg.migration.extraDirectoryIssues.map((issue) => issue.reason);
  assert.deepEqual(
    [...reasons].sort(),
    ['directories-empty', 'directory-not-absolute', 'not-an-object', 'workspace-duplicate', 'workspace-missing'],
    '非法行逐行记原因（index 随行可回读）',
  );
  // 归一函数直测：非数组与空输入。
  assert.deepEqual(normalizeExtraDirectories(undefined), { rows: [], issues: [] });
  assert.deepEqual(normalizeExtraDirectories('x'), { rows: [], issues: [{ index: -1, reason: 'not-an-array' }] });
});

test('§6.1 额外取证目录：槽位占用只认目录合法行；非字符串字段按专属原因记', () => {
  // 目录非法的行不占工作区槽位：占位被坏行挡住会把同工作区的后续合法授权误报成重复。
  const reclaimed = normalizeExtraDirectories([
    { workspace: 'D:\\ws', directories: ['relative'] },
    { workspace: 'D:\\ws', directories: ['D:\\取证'] },
  ]);
  assert.deepEqual(reclaimed.rows, [{ workspace: 'D:\\ws', directories: ['D:\\取证'] }], '坏行不占槽位，同工作区后续合法行生效');
  assert.deepEqual(reclaimed.issues, [{ index: 0, reason: 'directory-not-absolute' }], '坏行原因照记');
  // 空目录行同样不占槽位。
  const reclaimedEmpty = normalizeExtraDirectories([
    { workspace: 'E:\\w', directories: [] },
    { workspace: 'E:\\w', directories: ['/srv/evidence'] },
  ]);
  assert.deepEqual(reclaimedEmpty.rows, [{ workspace: 'E:\\w', directories: ['/srv/evidence'] }], '空目录行不占槽位');
  assert.deepEqual(reclaimedEmpty.issues, [{ index: 0, reason: 'directories-empty' }], '空目录行原因照记');
  // 非字符串按专属原因：workspace 在场但非字符串≠缺失；directories 元素非字符串≠相对路径。
  const typed = normalizeExtraDirectories([
    { workspace: 42, directories: ['D:\\x'] },
    { workspace: 'D:\\w2', directories: ['D:\\x', 7] },
  ]);
  assert.deepEqual(
    typed.issues.map((issue) => issue.reason),
    ['workspace-invalid', 'directory-invalid'],
    '非字符串字段按专属原因记',
  );
  assert.deepEqual(typed.rows, [], '类型非法行不入生效集合');
});

test('§6.1 额外取证目录：相对工作区按行拒绝留痕，同一工作区不同拼写按规范身份键判重', () => {
  const cfg = migrate({
    evidence: {
      local: {
        extraDirectoriesByWorkspace: [
          { workspace: 'relative-project', directories: ['D:\\x'] },
          { workspace: 'C:/Project', directories: ['D:\\a'] },
          { workspace: 'c:\\project\\', directories: ['D:\\b'] },
        ],
      },
    },
  });
  assert.deepEqual(
    cfg.evidence.local.extraDirectoriesByWorkspace,
    [{ workspace: 'C:/Project', directories: ['D:\\a'] }],
    '只保留首个合法行，异拼写重复行不静默择一保留',
  );
  assert.deepEqual(
    cfg.migration.extraDirectoryIssues,
    [
      { index: 0, reason: 'workspace-not-absolute' },
      { index: 2, reason: 'workspace-duplicate' },
    ],
    '相对工作区与异拼写重复按行拒绝并留痕',
  );
  // 直接归一入口同判：大小写、分隔符、尾分隔符与点段折叠后的变体同键。
  const folded = normalizeExtraDirectories([
    { workspace: 'D:\\repo', directories: ['D:\\a'] },
    { workspace: 'd:/REPO/', directories: ['D:\\b'] },
    { workspace: 'D:\\x\\.\\..\\repo', directories: ['D:\\c'] },
  ]);
  assert.deepEqual(folded.rows, [{ workspace: 'D:\\repo', directories: ['D:\\a'] }], '点段折叠后仍判同一工作区');
  assert.deepEqual(
    folded.issues.map((issue) => issue.reason),
    ['workspace-duplicate', 'workspace-duplicate'],
    '两个后续变体行都按重复留痕',
  );
});

test('§6.1 extraWorkspaceKey：词法归一＋小写折叠（与运行匹配 containmentKey 同语义）', () => {
  assert.equal(extraWorkspaceKey('C:/Project'), 'c:\\project', '正斜杠归一并小写');
  assert.equal(extraWorkspaceKey('c:\\project\\'), 'c:\\project', '尾分隔符剥除');
  assert.equal(extraWorkspaceKey('C:\\'), 'c:\\', '盘根保留单分隔符');
  assert.equal(extraWorkspaceKey('D:\\a\\..\\b'), 'd:\\b', '.. 折叠');
  assert.equal(extraWorkspaceKey('D:\\a\\.\\b'), 'd:\\a\\b', '. 段丢弃');
  assert.equal(extraWorkspaceKey('\\\\Server\\Share\\dir\\'), '\\\\server\\share\\dir', 'UNC 小写归一并剥尾');
  assert.equal(extraWorkspaceKey('\\\\server\\share\\..\\other'), '\\\\server\\share\\other', '共享根处 .. 钳制');
  assert.equal(extraWorkspaceKey('D:\\取证 目录'), 'd:\\取证 目录', '非 ASCII 段保真');
  assert.notEqual(extraWorkspaceKey('C:/Project'), extraWorkspaceKey('C:/Project2'), '不同工作区不同键');
});

test('§6.1 迁移层纯读取：不改用户层对象、不改归一层入参、幂等', () => {
  const user = { context: { backfillMaxCalls: 5 }, evidence: { history: { enabled: false } } };
  const frozenUser = JSON.stringify(user);
  const effective = normalizeConfig(user);
  const frozenEffective = JSON.stringify(effective);
  const once = applyConfigMigration(effective, user);
  const twice = applyConfigMigration(once, user);
  assert.equal(JSON.stringify(user), frozenUser, '用户层原对象不被改写');
  assert.equal(JSON.stringify(effective), frozenEffective, '归一层入参不被改写');
  assert.equal(JSON.stringify(twice.evidence), JSON.stringify(once.evidence), '重复迁移幂等');
  assert.equal(once.evidence.history.enabled, false);
  assert.equal(once.evidence.maxToolCalls, 5);
  // §3.6 候选缺省只进生效层：用户层不获得任何预算键（normalizeConfig 的用户层语义不变，
  // 候选值不写入用户 YAML）。
  for (const key of EVIDENCE_BUDGET_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(user.evidence ?? {}, key), false, `用户层不材料化 ${key}`);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(user, 'reviewer'), false, '用户层不材料化 reviewer.maxToolSteps');
});

test('§6.1 volatile 引用形态：fiber 配置的引用叶子按解包值判定，真机保存值不失真', () => {
  // 宿主把 .volatile() 字段解析为 cosmokit 引用对象（冻结的 { get } + 全局符号上的 write），
  // 离线替身不带引用形态测不出本路径——真机上跨轮开关保存 true 曾恒判 false、额外目录行
  // 恒判 not-an-array、显式关闭历史恒失效。
  const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');
  const ref = (value) => {
    const handle = { get: () => value };
    Object.defineProperty(handle, VOLATILE_WRITE, { value: () => {}, enumerable: false });
    return Object.freeze(handle);
  };
  const user = {
    authorization: { allowCrossTurn: ref(true) },
    evidence: {
      history: { enabled: ref(false) },
      local: { extraDirectoriesByWorkspace: ref([{ workspace: 'D:\\ws', directories: ['D:\\取证'] }]) },
    },
    context: { backfillMaxCalls: ref(7) },
  };
  const cfg = applyConfigMigration(normalizeConfig({}), user);
  assert.equal(cfg.authorization.allowCrossTurn, true, '引用形态的跨轮开关 true 按解包值生效');
  assert.equal(cfg.evidence.history.enabled, false, '引用形态的显式关闭历史生效');
  assert.deepEqual(
    cfg.migration.historyClosedReasons,
    ['evidence.history.enabled=false'],
    '关闭原因归因到显式开关',
  );
  assert.deepEqual(
    cfg.evidence.local.extraDirectoriesByWorkspace,
    [{ workspace: 'D:\\ws', directories: ['D:\\取证'] }],
    '引用形态的额外目录行按解包数组归一',
  );
  assert.deepEqual(cfg.migration.extraDirectoryIssues, [], '合法行不误报 not-an-array');
  assert.equal(cfg.evidence.maxToolCalls, 7, '引用形态的旧补取正数作为兼容上限');
  // 开关默认（引用 false）与非法引用值（get 返回字符串）仍按原口径：false 生效、notes 记原值。
  const off = applyConfigMigration(normalizeConfig({}), { authorization: { allowCrossTurn: ref(false) } });
  assert.equal(off.authorization.allowCrossTurn, false, '引用形态 false 保持默认关');
  const invalid = applyConfigMigration(normalizeConfig({}), { authorization: { allowCrossTurn: ref('x') } });
  assert.equal(invalid.authorization.allowCrossTurn, false, '非法引用值不产生开启');
  assert.equal(invalid.migration.notes.length, 1, '非法值记入 notes 供回读');
});

test('§6.1 关闭优先级：maxEntries=0 高于 trustedMaxEntries=0 高于旧补取零值高于显式关闭', () => {
  const all = migrate({
    context: { maxEntries: 0, trustedMaxEntries: 0, backfillMaxCalls: 0 },
    evidence: { history: { enabled: false } },
  });
  assert.equal(all.migration.historyClosedReasons[0], 'context.maxEntries=0', '最高优先级在前');
  const trusted = historyClosureOf(normalizeConfig({ context: { trustedMaxEntries: 0, backfillMaxCalls: 0 } }), { context: { trustedMaxEntries: 0, backfillMaxCalls: 0 } });
  assert.equal(trusted.closed[0], 'context.trustedMaxEntries=0', 'trusted 零值优先于旧补取零值');
});

// ── 缺 raw 用户层回退（design §6.1「用户覆盖来源」：_config 缺席或与材料化配置同源）──

test('§6.1 缺 raw 层回退：正数兼容上限一律不启用＋raw-layer-unavailable 标记，不把生效值当用户实参', () => {
  // 材料化层折出旧补取正数（4/2000/40 或显式值）而 raw 层缺席＝来源不可辨认：
  // 宁可不收窄新预算，不误钳——caps 空集、预算键取候选缺省。
  const cfg = applyConfigMigration(normalizeConfig({ context: { backfillMaxCalls: 4, backfillMaxScanEvents: 2000, backfillMaxEntries: 40 } }), undefined);
  assert.deepEqual(cfg.migration.legacyHistoryCaps, {}, '正数兼容上限一律不启用');
  assert.equal(cfg.evidence.maxToolCalls, BUDGET_CANDIDATES.limits.maxToolCalls, '预算不受旧默认钳制');
  assert.equal(cfg.evidence.maxScannedEvents, BUDGET_CANDIDATES.limits.maxScannedEvents, '扫描界不受旧默认钳制');
  assert.ok(cfg.migration.degradedMarkers.includes('raw-layer-unavailable'), '来源不可辨认记 raw-layer-unavailable');
  // 对照：raw 层在场（用户确实写有旧键）时显式正数照常钳制、无该标记。
  const explicit = applyConfigMigration(
    normalizeConfig({ context: { backfillMaxCalls: 4 } }),
    { context: { backfillMaxCalls: 4 } },
  );
  assert.equal(explicit.evidence.maxToolCalls, 4, 'raw 层在场的显式旧正数照常生效');
  assert.deepEqual(explicit.migration.degradedMarkers, [], 'raw 层在场无回退标记');
  // 空 raw 层（用户什么都没写）＝可用来源：不启用 caps 也无标记（fresh 配置形态）。
  const fresh = applyConfigMigration(normalizeConfig({}), {});
  assert.deepEqual(fresh.migration.legacyHistoryCaps, {}, 'fresh 配置无兼容上限');
  assert.deepEqual(fresh.migration.degradedMarkers, [], 'fresh 配置无回退标记');
});

test('§6.1 缺 raw 层回退：零值关闭与显式布尔按归一值承接（这些值只能来自显式写入）', () => {
  // 归一默认全为正数/true/false，0 与 false 只能来自显式写入——按归一值承接不失真。
  const zero = applyConfigMigration(normalizeConfig({ context: { backfillMaxCalls: 0 } }), undefined);
  assert.equal(zero.evidence.history.enabled, false, '旧补取零值关闭仍按归一值判定');
  assert.deepEqual(zero.migration.historyClosedReasons, ['legacy-backfill-zero']);
  const off = applyConfigMigration(normalizeConfig({ evidence: { history: { enabled: false } } }), undefined);
  assert.deepEqual(off.migration.historyClosedReasons, ['evidence.history.enabled=false'], '显式关闭历史按归一值承接');
  const cross = applyConfigMigration(normalizeConfig({ authorization: { allowCrossTurn: true } }), undefined);
  assert.equal(cross.authorization.allowCrossTurn, true, '显式跨轮开关按归一值承接（默认 false，true 只能来自显式）');
  const dirs = applyConfigMigration(
    normalizeConfig({ evidence: { local: { extraDirectoriesByWorkspace: [{ workspace: 'D:\\ws', directories: ['D:\\取证'] }] } } }),
    undefined,
  );
  assert.deepEqual(
    dirs.evidence.local.extraDirectoriesByWorkspace,
    [{ workspace: 'D:\\ws', directories: ['D:\\取证'] }],
    '额外目录行按归一行承接',
  );
});
