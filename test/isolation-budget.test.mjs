/**
 * 隔离计量接线与取消传播（design §3.6 预算接线）。
 *
 * 覆盖：isolation.mjs 两相位计量合同（派发前检查可拒绝＋结算记录含输入／模式／输出字节，
 * 计量回调保持「每作业恰一条结算记录」的既有合同）、账本中止后不再派发、生产装配（apply）
 * 注入派发前检查与计量两个回调并把隔离输入路由进请求账本（wired 替身端到端：显式小预算
 * 耗尽后送模前脱敏被拒，参数段换稳定占位、未脱敏原文不送模）。
 *
 * 负例验法（§10.6「移除任一接线对应测试变红」）：
 * - 缺项取缺省：`test/budget.test.mjs` 的 evidenceLimitsOf 全项断言——移除候选回落即红；
 * - 预扣结清：`test/review-arguments.test.mjs` 的捕获预扣／无残留断言——移除 settle 即红；
 * - 取消不派发：本文件 dispatch 拒绝断言（isolation.mjs 的派发前检查或 budget 的中止拒绝
 *   任一侧移除即红）；生产侧 abort 接线由源码钉住断言覆盖（index.js 变异即红）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 审查记录目录钉到临时目录：不落真 home，也不触发沙箱对工作区外路径的拒写。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'afm-iso-home-'));
import { apply } from '../lib/index.js';
import { ISOLATION_CODES, redactText, setIsolationDispatchCheck, setIsolationMeter } from '../lib/isolation.mjs';
import { createBudget } from '../lib/budget.mjs';
import { createReadonlyTools } from '../lib/readonly-tools.js';

/**
 * 生产回调的路由形状替身（与 lib/index.js 的 isolationDispatchCheck／isolationMeterSink
 * 同合同）：派发前检查预扣 `scannedBytes`、账本中止或到界拒绝派发；结算记录按实际输入
 * 结清（未启动的作业只清预扣、不落账）。
 * @param {object} budget - 共享账本。
 * @returns {object} 记录缓冲与两个回调。
 */
function routingHooks(budget) {
  const records = [];
  const dispatchCheck = (record) => {
    records.push(record);
    if (record.finalize === true) return undefined;
    if (budget.isAborted()) return { ok: false, code: ISOLATION_CODES.CANCELLED };
    const reserved = budget.reserve('scannedBytes', record.inputBytes ?? 0);
    if (reserved.ok !== true) return { ok: false, code: ISOLATION_CODES.BUDGET };
    return undefined;
  };
  const meterSink = (record) => {
    records.push(record);
    // 与生产同判据：实际启动过（queued）按实际输入结清；未启动只清预扣、不落账。
    if (record.queued === true) budget.settle('scannedBytes', record.inputBytes ?? 0);
    else budget.settle('scannedBytes', 0);
  };
  return { records, dispatchCheck, meterSink };
}

test('隔离计量两相位（§3.6）：派发前检查预扣 scannedBytes、结算记录按实际输入结清；模式与输出字节随记录可观测', async () => {
  const budget = createBudget({ limits: { scannedBytes: 4096 } });
  const { records, dispatchCheck, meterSink } = routingHooks(budget);
  const previousCheck = setIsolationDispatchCheck(dispatchCheck);
  const previousMeter = setIsolationMeter(meterSink);
  try {
    const result = await redactText('password=secret', ['password=\\S+'], {
      budgetMs: 5000,
      meta: { correlation: 'review-input:req-meter' },
    });
    assert.equal(result.ok, true);
  } finally {
    setIsolationDispatchCheck(previousCheck);
    setIsolationMeter(previousMeter);
  }
  const dispatches = records.filter((record) => record.phase === 'dispatch');
  const settles = records.filter((record) => record.phase === 'settle');
  assert.equal(dispatches.length, 1, '派发恰一次询问');
  assert.equal(settles.length, 1, '结算恰一条记录（既有「每作业一条」合同保持）');
  assert.equal(dispatches[0].inputBytes, Buffer.byteLength('password=secret', 'utf8'), '输入字节随派发询问在场');
  assert.ok(settles[0].patternBytes > 0, '模式长度经计量可观测（§3.5.1 资源类别）');
  assert.ok(settles[0].outputBytes > 0, '输出容量经计量可观测（redact 有正文输出）');
  const snap = budget.snapshot();
  assert.equal(snap.used.scannedBytes, Buffer.byteLength('password=secret', 'utf8'), '预扣结清按实际输入落账');
  assert.deepEqual(snap.reserved, {}, '结清后无预扣残留');
});

test('派发前检查拒绝（§3.6 到界）：账本余量不足回稳定码 E_ISOLATION_BUDGET，作业未开始即失败、不静默跳过', async () => {
  const budget = createBudget({ limits: { scannedBytes: 4 } });
  const { records, dispatchCheck, meterSink } = routingHooks(budget);
  const previousCheck = setIsolationDispatchCheck(dispatchCheck);
  const previousMeter = setIsolationMeter(meterSink);
  try {
    const result = await redactText('password=much-longer-than-four-bytes', ['password=\\S+'], {
      budgetMs: 5000,
      meta: { correlation: 'review-input:req-veto' },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, ISOLATION_CODES.BUDGET, '按稳定码失败（占位语义与既有失败路径一致）');
  } finally {
    setIsolationDispatchCheck(previousCheck);
    setIsolationMeter(previousMeter);
  }
  assert.ok(
    records.some((record) => record.phase === 'settle' && record.outcome === ISOLATION_CODES.BUDGET),
    '被拒作业仍各有一条结算记录（可观测）',
  );
  assert.equal(budget.snapshot().used.scannedBytes ?? 0, 0, '未开始的作业不落账扫描量（预扣已清）');
});

test('取消传播（§3.6）：账本中止后派发即拒（CANCELLED）——隔离队列不再派发新作业', async () => {
  const budget = createBudget({ limits: { scannedBytes: 4096 } });
  budget.abort('cancelled');
  assert.equal(budget.isAborted(), true);
  const { dispatchCheck, meterSink } = routingHooks(budget);
  const previousCheck = setIsolationDispatchCheck(dispatchCheck);
  const previousMeter = setIsolationMeter(meterSink);
  try {
    const result = await redactText('any input', ['pattern'], {
      budgetMs: 5000,
      meta: { correlation: 'review-input:req-cancel' },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, ISOLATION_CODES.CANCELLED, '中止后新作业不派发，按取消稳定码失败');
  } finally {
    setIsolationDispatchCheck(previousCheck);
    setIsolationMeter(previousMeter);
  }
});

test('生产装配接线钉住（源码断言，变异即红）：计量回调注入、路由登记／移除、取消与结算处置位、事实面注入账本', () => {
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  // 每条钉住自带合成串自证正则能命中（防恒不匹配，与 test/index.test.mjs 同法）。
  const pins = [
    [/setIsolationDispatchCheck\(isolationDispatchCheck\)/u, 'setIsolationDispatchCheck(isolationDispatchCheck);', 'apply 注入派发前检查回调（预扣／取消传播）'],
    [/setIsolationMeter\(isolationMeterSink\)/u, 'setIsolationMeter(isolationMeterSink);', 'apply 注入隔离计量回调'],
    [/isolationBudgetRoutes\.set\(routeKey, requestBudget\)/u, 'isolationBudgetRoutes.set(routeKey, requestBudget)', '装配登记隔离计量路由'],
    [/isolationBudgetRoutes\.delete\(routeKey\)/u, 'isolationBudgetRoutes.delete(routeKey);', '请求结算移除路由'],
    [/requestBudget\.abort\?\.\('cancelled'\)/u, "requestBudget.abort?.('cancelled')", '请求取消处置位置账本中止标志'],
    [/requestBudget\.abort\?\.\('request-settled'\)/u, "requestBudget.abort?.('request-settled')", '任一路径结算处置位置账本中止标志'],
    [/budget: historyBudget/u, 'budget: historyBudget,', 'hostSessionFacts 注入共享账本（捕获预扣）'],
    [/共享账本缺席：隔离作业按机制上限运行、共享字节计量未接入/u, 'reason: 共享账本缺席：隔离作业按机制上限运行、共享字节计量未接入', '计量缺席审计在场（不静默）'],
    [/toolContext\.budget = requestBudget \?\? undefined/u, 'toolContext.budget = requestBudget ?? undefined;', 'toolContext 挂请求共享账本（只读工具本地计量）'],
    [/toolContext\.correlationKey = routeKey/u, 'toolContext.correlationKey = routeKey;', 'toolContext 挂请求键（只读工具隔离作业 correlation 前缀化路由）'],
  ];
  for (const [pattern, sample, why] of pins) {
    assert.ok(pattern.test(sample), `正则应能命中（${why}）`);
    assert.ok(pattern.test(source), `生产源码必须包含该接线（${why}）`);
  }
});

test('只读工具隔离作业路由（§3.6 本地计量）：correlation 按请求键前缀化，read-file-whole／tool-result 经两相位计量进同一账本', async () => {
  const budget = createBudget({ limits: { scannedBytes: 1 << 20 } });
  const { records, dispatchCheck, meterSink } = routingHooks(budget);
  const previousCheck = setIsolationDispatchCheck(dispatchCheck);
  const previousMeter = setIsolationMeter(meterSink);
  const root = mkdtempSync(join(tmpdir(), 'afm-ro-route-'));
  writeFileSync(join(root, 'note.txt'), 'token sk-abcdef123456 end\n');
  const tools = createReadonlyTools({ rootDir: root, timeoutMs: 30000 });
  try {
    // 请求绑定上下文携带请求键（生产形态＝toolContext.correlationKey，装配挂入）。
    const context = {
      rootDir: root,
      lang: 'zh',
      toolTimeoutMs: 30000,
      redactPatterns: ['sk-[A-Za-z0-9]+'],
      correlationKey: 'req-readonly',
    };
    const read = await tools.run('read_file', { path: 'note.txt' }, undefined, context);
    assert.equal(read.isError, false);
    const listed = await tools.run('list_dir', { path: root }, undefined, context);
    assert.equal(listed.isError, false);
  } finally {
    setIsolationDispatchCheck(previousCheck);
    setIsolationMeter(previousMeter);
  }
  const dispatches = records.filter((record) => record.phase === 'dispatch');
  const settles = records.filter((record) => record.phase === 'settle');
  assert.ok(dispatches.some((record) => record.correlation === 'read-file-whole:req-readonly'), '整份脱敏作业 correlation 前缀化请求键（可被 isolationRouteKeyOf 路由）');
  assert.ok(settles.some((record) => record.correlation === 'read-file-whole:req-readonly' && record.queued === true), '整份脱敏作业按实际输入结清');
  assert.ok(settles.some((record) => record.correlation === 'tool-result:req-readonly' && record.queued === true), '工具结果脱敏作业同样前缀化路由');
  assert.ok((budget.snapshot().used.scannedBytes ?? 0) > 0, '只读工具隔离输入经请求键路由进共享账本 scannedBytes');
  assert.deepEqual(budget.snapshot().reserved, {}, '结清后无预扣残留');
});

/**
 * wired 替身（与 test/review-arguments.test.mjs 同法）：真实 apply 接线，stream 捕获首条
 * 请求的完整 options。
 * @param {object} [options] - config 覆盖。
 * @returns {object} 请求入口与捕获的送模 options。
 */
function wiredHarness(options = {}) {
  const handlers = new Map();
  const options_ = [];
  const services = {
    permissionPresets: { current: () => 'auto-approve' },
    sessions: { list: () => [] },
  };
  const ctx = {
    effect: (f) => { f(); return () => {}; },
    on: (e, f) => { handlers.set(e, f); return () => {}; },
    get: (n) => services[n],
    llm: {
      listProviders: () => [{ id: 'syn' }],
      resolveModelInfo: async () => ({}),
      stream: (o) => {
        options_.push(o);
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: JSON.stringify({ outcome: 'deny', risk_level: 'high', user_authorization: 'unknown', rationale: 'checked' }) };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      },
    },
  };
  const cfg = {
    reviewer: { model: 'syn/model', timeoutMs: 10000 },
    ui: { humanCardDuringReview: false, trace: { capture: 'off' } },
    audit: { enabled: false },
    ...options,
  };
  apply(ctx, cfg);
  return { request: handlers.get('approval/request'), options: options_ };
}

test('端到端（wired 替身）：显式 maxScannedBytes 耗尽后送模前脱敏作业被拒——参数段换稳定占位、未脱敏原文不送模', async () => {
  const w = wiredHarness({
    context: { redactPatterns: ['SEKRIT-[A-Z]+'] },
    evidence: { maxScannedBytes: 8 },
  });
  await w.request(
    {
      agent: {
        session: {
          id: 'iso-e2e',
          header: { cwd: 'D:/synthetic/workspace' },
          snapshotEvents: () => [
            { type: 'user/message', data: { content: [{ type: 'text', text: 'Please perform only the specific safe task in my current workspace.' }] } },
            { type: 'tool/ptc-dispatch-start', data: { subCallId: 'call-iso', name: 'write', arguments: { file_path: 'D:/synthetic/ISO.txt', note: 'SEKRIT-XYZ tokens here' } } },
          ],
        },
        inject: () => {},
      },
      toolName: 'write',
      callId: 'call-iso',
      reason: 'escalate sandbox to danger-full-access: isolation budget e2e',
    },
    () => new Promise(() => {}),
  );
  assert.ok(w.options.length >= 1, '实际发起了模型调用');
  const actionText = w.options[0].messages[1].content[0].text;
  assert.ok(actionText.includes('E_ISOLATION_BUDGET'), '送模前脱敏作业按共享账本到界被拒，参数段换稳定占位');
  assert.ok(!actionText.includes('SEKRIT-XYZ'), '未脱敏原文不送模（占位不泄漏正文）');
});
