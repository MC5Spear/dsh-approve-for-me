import assert from 'node:assert/strict';
import test from 'node:test';
import { APPROVED_REVIEWER_DEFAULTS, BUDGET_CANDIDATES, BUDGET_ITEMS, MODEL_BUDGET_ITEMS, createBudget, evidenceLimitsOf } from '../lib/budget.mjs';

test('计量项表覆盖 L373 全部计量项（design §3.6）：计数、字节、单次与累计对、token 与耗时观测', () => {
  const expected = [
    'toolRounds',
    'toolCalls',
    'modelCalls',
    'capturedEvents',
    'scannedEvents',
    'capturedBytes',
    'scannedBytes',
    'directories',
    'fileCandidates',
    'modelOutputBytes',
    'cumulativeModelOutputBytes',
    'resultBytes',
    'returnedBytes',
    'modelInputBytes',
    'cumulativeModelInputBytes',
  ];
  assert.deepEqual(Object.keys(BUDGET_ITEMS).sort(), [...expected].sort());
  // 单次项与累计项成对在场：单流输出/输入、单次返回。
  assert.equal(BUDGET_ITEMS.modelOutputBytes.window, 'single');
  assert.equal(BUDGET_ITEMS.modelInputBytes.window, 'single');
  assert.equal(BUDGET_ITEMS.resultBytes.window, 'single');
  assert.equal(BUDGET_ITEMS.cumulativeModelOutputBytes.window, undefined);
  // 每项都声明配置路径。
  for (const spec of Object.values(BUDGET_ITEMS)) assert.match(spec.limit, /^(reviewer|evidence)\./u);
});

test('snapshot 含全部 L373 观测位：用量/预扣/单窗、越界、未完成原因、耗时与 token（未提供 null）', async () => {
  const clock = { now: 1000 };
  const budget = createBudget({ limits: {}, now: () => clock.now });
  clock.now = 2500;
  const snap = budget.snapshot();
  assert.deepEqual(snap.used, {});
  assert.deepEqual(snap.exceeded, []);
  assert.equal(snap.unfinishedReason, undefined);
  assert.equal(snap.elapsedMs, 1500);
  assert.deepEqual(snap.tokens, { input: null, output: null, reasoning: null });
  assert.deepEqual(snap.tokensTotal, { input: 0, output: 0, reasoning: 0 });
});

test('reserve→settle 全流程：预扣占额、结清按实际归还与落账', () => {
  const budget = createBudget({ limits: { scannedEvents: 100, capturedBytes: 64 } });
  const r1 = budget.reserve('scannedEvents', 50);
  assert.equal(r1.ok, true);
  // 预扣计入投影：100 − 50 已扣，再预 60 越界。
  const r2 = budget.reserve('scannedEvents', 60);
  assert.equal(r2.ok, false);
  // 实际只用了 30：结清归还预扣、按实际落账，后续仍可预。
  assert.equal(budget.settle('scannedEvents', 30).ok, true);
  assert.equal(budget.reserve('scannedEvents', 70).ok, true);
  assert.equal(budget.snapshot().used.scannedEvents, 30);
  // 最后一笔预扣仍在场：结清前 snapshot 如实反映未结预扣。
  assert.deepEqual(budget.snapshot().reserved, { scannedEvents: 70 });
  assert.equal(budget.settle('scannedEvents', 70).ok, true);
  assert.deepEqual(budget.snapshot().reserved, {});
});

test('到界停止新增工作（不溢出后裁成成功）：reserve 投影越界拒绝、exceeded 项拒绝一切新增', () => {
  const budget = createBudget({ limits: { modelCalls: 3 } });
  assert.equal(budget.reserve('modelCalls', 2).ok, true);
  assert.equal(budget.reserve('modelCalls', 2).ok, false); // 2+2 > 3
  assert.equal(budget.settle('modelCalls', 2).ok, true);
  assert.equal(budget.reserve('modelCalls', 1).ok, true); // 恰用满
  assert.equal(budget.settle('modelCalls', 1).ok, true);
  // 实际越界的结清不回裁成成功：ok=false、记入 exceeded、unfinishedReason 保留首次。
  const over = budget.settle('modelCalls', 1);
  assert.equal(over.ok, false);
  assert.deepEqual(budget.snapshot().exceeded, ['modelCalls']);
  budget.exhaust('model-output-limit');
  budget.exhaust('later-reason');
  assert.equal(budget.snapshot().unfinishedReason, 'model-output-limit');
  // exceeded 后新增工作一律拒绝。
  assert.equal(budget.reserve('modelCalls', 1).ok, false);
});

test('meter 照常累计：重复读、分页、错误返回与重试不豁免，越界如实落账并拒绝', () => {
  const budget = createBudget({ limits: { scannedEvents: 10 } });
  assert.equal(budget.meter('scannedEvents', 3).ok, true); // 首次读
  assert.equal(budget.meter('scannedEvents', 3).ok, true); // 重复读同一文件
  assert.equal(budget.meter('scannedEvents', 3).ok, true); // 翻页
  assert.equal(budget.meter('scannedEvents', 3).ok, false); // 12 > 10：到界即拒，但用量照记
  assert.equal(budget.snapshot().used.scannedEvents, 12);
  assert.deepEqual(budget.snapshot().exceeded, ['scannedEvents']);
  assert.equal(budget.meter('scannedEvents', 1).ok, false); // 越界后的重试仍照常计量
  assert.equal(budget.snapshot().used.scannedEvents, 13); // 仍如实累计，不静默丢弃
});

test('单次项开新窗：单流/单次返回只约束窗内用量，累计对独立计数', () => {
  const budget = createBudget({
    limits: { modelOutputBytes: 100, cumulativeModelOutputBytes: 200, resultBytes: 50 },
  });
  assert.equal(budget.meter('modelOutputBytes', 80).ok, true);
  assert.equal(budget.meter('modelOutputBytes', 30).ok, false); // 同一流超单次 100
  budget.meter('cumulativeModelOutputBytes', 80);
  budget.nextWindow('modelOutputBytes'); // 下一条流：单窗重置
  assert.equal(budget.meter('modelOutputBytes', 90).ok, true); // 新流不背旧流
  assert.equal(budget.meter('modelOutputBytes', 20).ok, false); // 但累计对越界可见
  budget.meter('cumulativeModelOutputBytes', 90 + 20);
  const snap = budget.snapshot();
  assert.equal(snap.window.modelOutputBytes, 90 + 20);
  assert.equal(snap.used.modelOutputBytes, 80 + 30 + 90 + 20); // 单次项的 used 亦全程累计（观测量）
  assert.equal(snap.used.cumulativeModelOutputBytes, 80 + 90 + 20);
  // 单次返回：两次返回各按 50 判定，累计 returnedBytes 另行累计。
  assert.equal(budget.meter('resultBytes', 50).ok, true);
  budget.nextWindow('resultBytes');
  assert.equal(budget.meter('resultBytes', 50).ok, true);
});

test('零值界：limit 0 下任何正量立即拒绝；正值照常', () => {
  const budget = createBudget({ limits: { toolCalls: 0, scannedBytes: 10 } });
  assert.equal(budget.reserve('toolCalls', 1).ok, false);
  assert.equal(budget.meter('toolCalls', 1).ok, false);
  assert.equal(budget.reserve('scannedBytes', 10).ok, true);
});

test('token 计量：最新一次覆盖、总量累计、未提供为 null', () => {
  const budget = createBudget({ limits: {} });
  budget.meterTokens('input', 1200);
  budget.meterTokens('output', 300);
  budget.meterTokens('input', 800);
  budget.meterTokens('reasoning', null);
  const snap = budget.snapshot();
  assert.equal(snap.tokens.input, 800);
  assert.equal(snap.tokens.output, 300);
  assert.equal(snap.tokens.reasoning, null);
  assert.deepEqual(snap.tokensTotal, { input: 2000, output: 300, reasoning: 0 });
});

test('候选常量表独立导出并注明「实施候选、未经长会话验证」；候选值不写入用户配置', () => {
  assert.match(BUDGET_CANDIDATES.note, /实施候选、未经长会话验证/u);
  const limits = BUDGET_CANDIDATES.limits;
  // design §3.6 表内若干锚点值（MiB＝1048576）。
  assert.equal(limits.maxCapturedBytes, 64 * 1048576);
  assert.equal(limits.maxScannedBytes, 64 * 1048576);
  assert.equal(limits.maxModelOutputBytes, 128 * 1024);
  assert.equal(limits.maxCumulativeModelInputBytes, 4 * 1048576);
  assert.equal(limits.maxReturnedBytes, 1048576);
  assert.equal(limits.timeoutMsBaseline, 90000);
});

test('evidenceLimitsOf 以生效配置为源：缺项按候选缺省设界（缺项不是不设上限），全部计量项在场', () => {
  const limits = evidenceLimitsOf({});
  // 全部计量项都取到上限：缺项＝候选缺省，不再返回无界（design §3.6 L409）。
  assert.deepEqual(Object.keys(limits).sort(), Object.keys(BUDGET_ITEMS).sort());
  // 工具轮缺项回落已批准生效缺省（APPROVED_REVIEWER_DEFAULTS.maxToolSteps＝6，与 config.js
  // 缺省同一常量源）；候选 24 与旧基准 4 都只是对照组。
  assert.equal(limits.toolRounds, APPROVED_REVIEWER_DEFAULTS.maxToolSteps);
  assert.equal(limits.toolCalls, BUDGET_CANDIDATES.limits.maxToolCalls);
  assert.equal(limits.modelCalls, BUDGET_CANDIDATES.limits.maxModelCalls);
  assert.equal(limits.capturedEvents, BUDGET_CANDIDATES.limits.maxCapturedEvents);
  assert.equal(limits.scannedEvents, BUDGET_CANDIDATES.limits.maxScannedEvents);
  assert.equal(limits.capturedBytes, BUDGET_CANDIDATES.limits.maxCapturedBytes);
  assert.equal(limits.scannedBytes, BUDGET_CANDIDATES.limits.maxScannedBytes);
  assert.equal(limits.directories, BUDGET_CANDIDATES.limits.maxDirectories);
  assert.equal(limits.fileCandidates, BUDGET_CANDIDATES.limits.maxFileCandidates);
  assert.equal(limits.modelOutputBytes, BUDGET_CANDIDATES.limits.maxModelOutputBytes);
  assert.equal(limits.cumulativeModelOutputBytes, BUDGET_CANDIDATES.limits.maxCumulativeModelOutputBytes);
  assert.equal(limits.resultBytes, BUDGET_CANDIDATES.limits.maxResultBytes);
  assert.equal(limits.returnedBytes, BUDGET_CANDIDATES.limits.maxReturnedBytes);
  assert.equal(limits.modelInputBytes, BUDGET_CANDIDATES.limits.maxModelInputBytes);
  assert.equal(limits.cumulativeModelInputBytes, BUDGET_CANDIDATES.limits.maxCumulativeModelInputBytes);
});

test('evidenceLimitsOf 显式覆盖优先（含 0），非法值不采用、按缺项回落候选缺省', () => {
  const explicit = evidenceLimitsOf({ reviewer: { maxToolSteps: 5 }, evidence: { maxModelCalls: 2 } });
  assert.equal(explicit.toolRounds, 5, '用户显式覆盖优先生效');
  assert.equal(explicit.modelCalls, 2);
  assert.equal(explicit.toolCalls, BUDGET_CANDIDATES.limits.maxToolCalls, '未覆盖项仍取候选缺省');
  // 0 是合法显式值（0 立即到点），不是缺省。
  assert.equal(evidenceLimitsOf({ evidence: { maxToolCalls: 0 } }).toolCalls, 0);
  // 负值、非整数、字符串、非安全整数：非法不采用（不静默钳制），按缺项取候选缺省。
  const invalid = evidenceLimitsOf({
    evidence: {
      maxToolCalls: -1,
      maxModelCalls: 'x',
      maxScannedEvents: 3.5,
      maxCapturedEvents: 9007199254740993,
    },
  });
  assert.equal(invalid.toolCalls, BUDGET_CANDIDATES.limits.maxToolCalls);
  assert.equal(invalid.modelCalls, BUDGET_CANDIDATES.limits.maxModelCalls);
  assert.equal(invalid.scannedEvents, BUDGET_CANDIDATES.limits.maxScannedEvents);
  assert.equal(invalid.capturedEvents, BUDGET_CANDIDATES.limits.maxCapturedEvents);
});

test('中止标志（取消传播）：abort 后 reserve 拒绝新增、meter/settle 照常落账，首次原因保留', () => {
  const budget = createBudget({ limits: { scannedEvents: 10 } });
  assert.equal(budget.isAborted(), false);
  assert.equal(budget.reserve('scannedEvents', 5).ok, true);
  budget.meter('scannedEvents', 2);
  assert.equal(budget.abort('cancelled'), 'cancelled');
  assert.equal(budget.isAborted(), true);
  // 首次原因保留（后续改写无效）。
  assert.equal(budget.abort('request-settled'), 'cancelled');
  const refused = budget.reserve('scannedEvents', 1);
  assert.equal(refused.ok, false, '中止后不再接受新增预扣');
  assert.equal(refused.aborted, true);
  // 已发生用量照常计量与结清（在飞作业按 §3.5.1 时限终止，不因中止丢计量）。
  assert.equal(budget.meter('scannedEvents', 3).ok, true);
  assert.equal(budget.settle('scannedEvents', 5).ok, true);
  const snap = budget.snapshot();
  assert.equal(snap.aborted, 'cancelled');
  assert.equal(snap.used.scannedEvents, 2 + 3 + 5);
  assert.deepEqual(snap.reserved, {}, '结清后无预扣残留');
});

test('atLimit 到界探询：已用满或越界为真，有余量为假；单次项按当前单窗', () => {
  const budget = createBudget({ limits: { modelCalls: 3, modelOutputBytes: 10 } });
  assert.equal(budget.atLimit('modelCalls'), false);
  budget.meter('modelCalls', 3);
  assert.equal(budget.atLimit('modelCalls'), true, '恰用满即无余量');
  assert.equal(budget.atLimit('toolCalls'), false, '无上限项恒假');
  budget.meter('modelOutputBytes', 8);
  assert.equal(budget.atLimit('modelOutputBytes'), false);
  budget.nextWindow('modelOutputBytes');
  assert.equal(budget.atLimit('modelOutputBytes'), false, '单次项开新窗后按窗判定');
  budget.meter('modelOutputBytes', 12);
  assert.equal(budget.atLimit('modelOutputBytes'), true, '越界项恒真');
});

// ── wouldExceed 只读投影（design §3.6 流中检查点：同一笔量随后仍按 settle 结清，不双计） ──

test('wouldExceed 到界只读投影：与 reserve 同基准但不落预扣、不查中止；越界项恒真', () => {
  const budget = createBudget({ limits: { modelOutputBytes: 100, modelCalls: 3 } });
  // 与 reserve 同基准：累计项＝已落账＋未结预扣。
  assert.equal(budget.reserve('modelCalls', 2).ok, true);
  assert.equal(budget.wouldExceed('modelCalls', 1), false, '2＋1 ≤ 3');
  assert.equal(budget.wouldExceed('modelCalls', 2), true, '预扣计入投影：2＋2 > 3');
  // 只读：投影不落预扣、不写任何账——snapshot 不变。
  assert.deepEqual(budget.snapshot().reserved, { modelCalls: 2 });
  assert.deepEqual(budget.snapshot().used, {});
  // 与 reserve 不同点①：不查中止标志（流中检查点只判量，收尾路径另行结算）。
  budget.abort('cancelled');
  assert.equal(budget.wouldExceed('modelCalls', 1), false, '中止不改变只读投影');
  assert.equal(budget.reserve('modelCalls', 1).ok, false, '中止后 reserve 仍拒绝（对照）');
  // 与 reserve 不同点②：已越界项对任何正量恒真；0 增量恒假；无上限／未知项恒假。
  budget.meter('modelOutputBytes', 120);
  assert.equal(budget.wouldExceed('modelOutputBytes', 1), true, '越界项恒真');
  assert.equal(budget.wouldExceed('modelOutputBytes', 0), false, '零增量不问界');
  assert.equal(budget.wouldExceed('toolCalls', 1e9), false, '无上限项恒假');
  assert.equal(budget.wouldExceed('nonexistentItem', 5), false, '未知项恒假且不设账');
  // 单次项按当前单窗（与 reserve 单次基准同口径）。
  const windowed = createBudget({ limits: { modelOutputBytes: 100 } });
  windowed.meter('modelOutputBytes', 90);
  windowed.nextWindow('modelOutputBytes');
  assert.equal(windowed.wouldExceed('modelOutputBytes', 90), false, '开新窗后按窗投影');
});

// ── MODEL_BUDGET_ITEMS 项类划分的描述性导出（非结算否决集；结算为全预算口径，requirements 3.1.5） ──

test('MODEL_BUDGET_ITEMS 恰含五个模型类项：流次、单/累计输入、单/累计输出；材质类与工具类不在场', () => {
  assert.deepEqual(
    [...MODEL_BUDGET_ITEMS].sort(),
    ['cumulativeModelInputBytes', 'cumulativeModelOutputBytes', 'modelCalls', 'modelInputBytes', 'modelOutputBytes'],
  );
  // 冻结导出：防调用方增删改。
  assert.ok(Object.isFrozen(MODEL_BUDGET_ITEMS));
  // 材质类（捕获/扫描/目录/候选）与工具类（轮次/调用）不进该划分——结算否决按
  // BUDGET_ITEMS 全集判定（全预算口径），本导出仅是项类划分的描述性清单。
  for (const absent of ['toolRounds', 'toolCalls', 'capturedEvents', 'scannedEvents', 'capturedBytes', 'scannedBytes', 'directories', 'fileCandidates', 'resultBytes', 'returnedBytes']) {
    assert.equal(MODEL_BUDGET_ITEMS.includes(absent), false, `${absent} 不在模型类划分`);
  }
  // 集内每项都在 BUDGET_ITEMS 表内（键名拼写单源）。
  for (const item of MODEL_BUDGET_ITEMS) assert.notEqual(BUDGET_ITEMS[item], undefined);
});

test('生效缺省与对照分离：已批准 120000／6 生效，旧基准 4 与候选 24 保留对照；三值互不覆盖', () => {
  assert.deepEqual(APPROVED_REVIEWER_DEFAULTS, { timeoutMs: 120000, maxToolSteps: 6 }, '已批准生效缺省（requirements §5.3 批准组，已实现）');
  assert.equal(BUDGET_CANDIDATES.limits.maxToolStepsBaseline, 4, '旧批准基准（对照实验身份，不再是生效缺省）');
  assert.equal(BUDGET_CANDIDATES.limits.timeoutMsBaseline, 90000, '旧时限基准（对照实验身份，不再是生效缺省）');
  assert.equal(BUDGET_CANDIDATES.limits.maxToolSteps, 24, '实施候选（验证对照组，不作生效缺省）');
  assert.notEqual(BUDGET_CANDIDATES.limits.maxToolStepsBaseline, APPROVED_REVIEWER_DEFAULTS.maxToolSteps);
  assert.notEqual(BUDGET_CANDIDATES.limits.maxToolSteps, APPROVED_REVIEWER_DEFAULTS.maxToolSteps);
});
