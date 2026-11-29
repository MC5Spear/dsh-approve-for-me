import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDomain, processRegistry } from '../lib/coordinator.mjs';
import { createTraceStore as rawCreateTraceStore, reviewIdOf } from '../lib/trace-store.js';
import { rmTree } from './helpers/rm-tree.mjs';

/**
 * 活表替身包装（design B §3「清扫取实际占用」）：纯存储单测无宿主挂载——默认空表＝全部
 * 会话按已关闭候选收敛（清扫与内存淘汰照常）；需要「活跃会话受保护」语义的用例在 options
 * 里覆盖 `activeSessionsOf`；活表不可得（探针缺席／抛错）不删的守卫另行专测。
 * @param {object} [options] - 原样透传 createTraceStore 的构造参数。
 * @returns {object} 存储实例。
 */
const createTraceStore = (options = {}) =>
  rawCreateTraceStore({ activeSessionsOf: () => [], ...options });

/**
 * 受控加载插件入口（与 test/index.test.mjs 同口径）：`lib/index.js` 导入 `@deepseek-ai/*`，
 * 只有宿主解析环境能加载；离线跑测试时导入失败，跨代 provider 用例整体跳过而不是假绿。
 * 只吞「宿主包解析不到」这一种失败，其余导入错误照常抛出。
 * @returns {Promise<object | undefined>} 模块；宿主包不可解析时为 `undefined`。
 */
async function loadPlugin() {
  try {
    return await import('../lib/index.js');
  } catch (error) {
    const message = String(error?.message ?? error);
    const hostPackageMissing = error?.code === 'ERR_MODULE_NOT_FOUND' && message.includes('@deepseek-ai/');
    if (hostPackageMissing) return undefined;
    throw error;
  }
}

/**
 * 建一个测试用临时目录；用例结束自动清理。
 * @param {object} t - `node:test` 的上下文。
 * @returns {string} 目录路径。
 */
function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsafm-trace-'));
  t.after(() => rmTree(dir));
  return dir;
}

/**
 * 组装一条完整的待落盘审查记录；`overrides` 覆盖任意字段（含用 `undefined` 抹掉）。
 * @param {object} [overrides] - 覆盖项。
 * @returns {object} 记录入参。
 */
function makeEntry(overrides = {}) {
  return {
    sessionId: 's1',
    kind: 'review',
    approvalId: 'a1',
    callId: 'c1',
    toolName: 'pwsh',
    origin: 'main',
    startedAt: 1700000000000,
    endedAt: 1700000000213,
    queueMs: 12,
    reviewMs: 201,
    humanWaitMs: 0,
    decision: 'allowed-once',
    model: 'zai/glm-5.3',
    effort: 'low',
    tokens: 128,
    prompt: 'prompt text',
    input: 'input text',
    reasoning: 'reasoning text',
    output: 'output text',
    ...overrides,
  };
}

/**
 * 读 JSONL 文件的非空行。
 * @param {string} file - 文件路径。
 * @returns {string[]} 行数组。
 */
function readLines(file) {
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0);
}

/** 收集降级审计行的回调替身。 */
function makeSink() {
  const rows = [];
  return { rows, onDegrade: (fields) => rows.push(fields) };
}

test('reviewIdOf 四段规则：kind 与 approvalId 进键', () => {
  assert.equal(reviewIdOf('s1', 'c1', 'review', 'a1'), 's1:c1:review:a1');
  assert.equal(reviewIdOf('s1', undefined, 'settle', 'a1'), 's1:-:settle:a1');
  assert.equal(reviewIdOf('s1', 'c1', 'review', undefined, 1700000000999), 's1:c1:review:1700000000999');
});

test('detail 完整文件核对（design B §4）：窗口命中即 ok、窗口外由详情补齐、确认缺失与读取失败分开', async (t) => {
  const dir = makeDir(t);
  // 窗口上限 2：写入 a1/a2/a3 三笔后窗口只剩 a2/a3——a1 只在文件里（窗口外）。
  const store = createTraceStore({ dir, maxRecords: 2 });
  for (const id of ['a1', 'a2', 'a3']) {
    await store.record(makeEntry({ approvalId: id, callId: `c-${id}` }));
  }
  await store.flush();
  // 窗口命中：完整核对语义直接给 ok（行数未超读窗时同判，本例窗口满但文件可完整读取）。
  const inWindow = store.detail('s1', 'a2');
  assert.equal(inWindow.status, 'ok');
  assert.equal(inWindow.pair.review.approvalId, 'a2');
  // 窗口外：详情重读完整持久文件补齐（approval() 窗口内查询对 a1 返回 null，detail 不是）。
  assert.equal(store.approval('s1', 'a1'), null, '对照：窗口内查询对滚出窗口的行为 null');
  const outside = store.detail('s1', 'a1');
  assert.equal(outside.status, 'ok');
  assert.equal(outside.pair.review.approvalId, 'a1', '配对行只在读窗外时由详情补齐');
  // 完整读取后确认无该审批＝not-found（不是读取失败）。
  assert.deepEqual(store.detail('s1', 'nope'), { status: 'not-found', pair: null });
  // 无文件会话（没有历史）：同样确认缺失。
  assert.deepEqual(store.detail('s-other', 'nope'), { status: 'not-found', pair: null });
  // 参数非法：failed＋稳定原因。
  assert.deepEqual(store.detail('s1', ''), { status: 'failed', reason: 'invalid-arguments', pair: null });
  assert.deepEqual(store.detail('', 'a1'), { status: 'failed', reason: 'invalid-arguments', pair: null });
});

test('detail 部分可读语义（design B §4）：坏行不凭部分读取确认缺失；读失败只剩窗口内存行时如实按 partial', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.record(makeEntry({ approvalId: 'a1', callId: 'c-a1' }));
  await store.flush();
  const file = join(dir, 's1.jsonl');
  // 文件中部坏行：目标未见（a2）不能确认缺失＝partial＋pair:null；目标在场（a1）＝partial＋实际内容。
  writeFileSync(file, `${readLines(file)[0]}\n{"broken":\n`);
  const miss = createTraceStore({ dir }).detail('s1', 'a2');
  assert.equal(miss.status, 'partial');
  assert.equal(miss.reason, 'corrupt-lines');
  assert.equal(miss.pair, null);
  const hit = createTraceStore({ dir }).detail('s1', 'a1');
  assert.equal(hit.status, 'partial');
  assert.equal(hit.pair.review.approvalId, 'a1', '保留实际取得的部分');
  // 读失败（文件不可读）而窗口内存行仍有内容：partial＋窗口残留；无窗口内容＝failed。
  const blocked = join(dir, 'blocked');
  mkdirSync(blocked);
  mkdirSync(join(blocked, 's-empty.jsonl')); // s-empty 的 JSONL 路径是目录 → 读失败、窗口无内容。
  const failedStore = createTraceStore({ dir: blocked });
  assert.deepEqual(failedStore.detail('s-empty', 'any'), { status: 'failed', reason: 'read-failed', pair: null });
  // 读失败但窗口内存行仍有内容：同一实例先写入成功（窗口有行、行数已超读窗上限），
  // 随后文件被占位为目录——详情核对走文件重读、读失败时如实按 partial 携带窗口残留。
  const memDir = join(dir, 'mem');
  mkdirSync(memDir);
  const memStore = createTraceStore({ dir: memDir, maxRecords: 1 });
  await memStore.record(makeEntry({ sessionId: 'sm', approvalId: 'am1', callId: 'c-am1' }));
  await memStore.record(makeEntry({ sessionId: 'sm', approvalId: 'am2', callId: 'c-am2' }));
  await memStore.flush();
  rmSync(join(memDir, 'sm.jsonl'));
  mkdirSync(join(memDir, 'sm.jsonl'));
  const memRead = memStore.detail('sm', 'am2');
  assert.equal(memRead.status, 'partial');
  assert.equal(memRead.reason, 'read-failed');
  assert.equal(memRead.pair.review.approvalId, 'am2', '窗口残留内存行如实按部分呈现');
});

test('降级口径按实际读取范围判定：坏中间行落在窗口内时 degraded 与详情同步降级，窗口大小不改变详情判定', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, maxRecords: 20 });
  for (const id of ['a1', 'a2', 'a3']) {
    assert.equal(await store.record(makeEntry({ approvalId: id, callId: `c-${id}` })), true);
  }
  await store.flush();
  const file = join(dir, 's1.jsonl');
  const lines = readLines(file);
  // 坏中间行：a1 之后、a2 之前；末行完整，不落末行撕裂口径。
  writeFileSync(file, `${lines[0]}\n{"broken":\n${lines[1]}\n${lines[2]}\n`, 'utf8');

  // 大窗口的跨度覆盖坏行：窗口少了这条坏记录，降级必须可观测——不能只按非空行数未超
  // 窗口上限就宣称完整（坏行被窗口丢弃，行数却仍计入）。
  const wide = createTraceStore({ dir, maxRecords: 20 });
  assert.equal(wide.degraded('s1'), true, '坏行在窗口跨度内→degraded');
  const wideDetail = wide.detail('s1', 'a2');
  assert.equal(wideDetail.status, 'partial');
  assert.equal(wideDetail.reason, 'corrupt-lines');
  assert.equal(wideDetail.pair.review.approvalId, 'a2', 'partial 仍携带实际取得的配对行');

  // 小窗口把坏行排除在窗口跨度外：窗口本身完整（不置降级），但详情是完整文件核对，
  // 仍须看到坏行并报 partial——同一文件的详情投影不随窗口大小改变。
  const narrow = createTraceStore({ dir, maxRecords: 1 });
  assert.equal(narrow.degraded('s1'), false, '坏行在窗口跨度外→窗口本身完整，不置降级');
  const narrowDetail = narrow.detail('s1', 'a2');
  assert.equal(narrowDetail.status, 'partial', '窗口大小不改变坏行的详情判定');
  assert.equal(narrowDetail.reason, 'corrupt-lines');
  assert.deepEqual(narrowDetail, wideDetail, 'maxRecords=20 与 1 的详情投影一致');
  assert.equal(narrow.detail('s1', 'a3').status, 'partial', '窗口内目标也不得因窗口外坏行报全量 ok');
});

test('坏行在窗口跨度外时不得报全量 ok：窗口覆盖全部有效记录也不能当成完整核对通过', async (t) => {
  const dir = makeDir(t);
  const first = createTraceStore({ dir, maxRecords: 20 });
  assert.equal(await first.record(makeEntry({ approvalId: 'only', callId: 'c-only' })), true);
  await first.flush();
  const file = join(dir, 's1.jsonl');
  // 坏行在第一条有效记录之前：窗口跨度从第一条保留记录开始，坏行落在跨度外；非空行数
  // （2）未超窗口上限（20），旧实现因此命中窗口命中捷径而报 ok。
  writeFileSync(file, `{"broken":\n${readLines(file)[0]}\n`, 'utf8');
  const restarted = createTraceStore({ dir, maxRecords: 20 });
  assert.equal(restarted.degraded('s1'), false, '坏行在窗口跨度外：窗口内记录完整');
  const detail = restarted.detail('s1', 'only');
  assert.equal(detail.status, 'partial', '窗口外坏行同样使全量核对不可证');
  assert.equal(detail.reason, 'corrupt-lines');
  assert.equal(detail.pair.review.approvalId, 'only');
});

test('正常记录不误报降级：窗口内外的详情均为 ok', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, maxRecords: 2 });
  for (const id of ['c1', 'c2', 'c3']) {
    assert.equal(await store.record(makeEntry({ approvalId: id, callId: `x-${id}` })), true);
  }
  await store.flush();
  const restarted = createTraceStore({ dir, maxRecords: 2 });
  assert.equal(restarted.degraded('s1'), false);
  assert.equal(restarted.detail('s1', 'c1').status, 'ok', '窗口外目标经完整文件核对为 ok');
  assert.equal(restarted.detail('s1', 'c3').status, 'ok', '窗口内目标为 ok');
  const wide = createTraceStore({ dir, maxRecords: 20 });
  assert.equal(wide.degraded('s1'), false);
  assert.equal(wide.detail('s1', 'c3').status, 'ok');
});

test('写入后 list 读回：产品字段齐、JSONL 一行一条', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  assert.equal(await store.record(makeEntry()), true);
  await store.flush();

  const rows = store.list('s1');
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.reviewId, 's1:c1:review:a1');
  assert.equal(row.kind, 'review');
  assert.equal(row.approvalId, 'a1');
  assert.equal(row.decision, 'allowed-once');
  assert.equal(row.model, 'zai/glm-5.3');
  assert.equal(row.effort, 'low');
  assert.equal(row.toolName, 'pwsh');
  assert.equal(row.origin, 'main');
  assert.equal(row.startedAt, 1700000000000);
  assert.equal(row.endedAt, 1700000000213);
  assert.equal(row.queueMs, 12);
  assert.equal(row.reviewMs, 201);

  const lines = readLines(join(dir, 's1.jsonl'));
  assert.equal(lines.length, 1);
  const onDisk = JSON.parse(lines[0]);
  assert.equal(onDisk.reviewId, 's1:c1:review:a1');
});

test('重启可见性：新实例从 JSONL 重放窗口，缺失会话返回空且不建文件', async (t) => {
  const dir = makeDir(t);
  const first = createTraceStore({ dir });
  for (let i = 1; i <= 3; i += 1) await first.record(makeEntry({ approvalId: `a${i}` }));
  await first.flush();

  const second = createTraceStore({ dir });
  const rows = second.list('s1');
  assert.deepEqual(
    rows.map((row) => row.reviewId),
    ['s1:c1:review:a1', 's1:c1:review:a2', 's1:c1:review:a3'],
  );
  assert.equal(second.approval('s1', 'a2').review.decision, 'allowed-once');
  assert.deepEqual(second.list('missing'), []);
  assert.equal(second.approval('missing', 'x'), null);
  assert.equal(second.degraded('missing'), false, '文件缺失是合法的没有历史，不算降级');
  assert.deepEqual(readdirSync(dir), ['s1.jsonl']);
});

test('同一 reviewId 不重复追加；review 与 settle 各一条', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  assert.equal(await store.record(makeEntry()), true);
  assert.equal(await store.record(makeEntry({ decision: 'rejected' })), false);
  await store.flush();

  const lines = readLines(join(dir, 's1.jsonl'));
  assert.equal(lines.length, 1);
  assert.equal(store.list('s1').length, 1);
  // 同一审批的结算记录：kind 不同 → reviewId 不同 → 恰一条结算。
  assert.equal(await store.record(makeEntry({ kind: 'settle', outcome: 'allowed-once', source: 'llm' })), true);
  assert.equal(await store.record(makeEntry({ kind: 'settle', outcome: 'rejected', source: 'human' })), false);
  await store.flush();
  assert.equal(readLines(join(dir, 's1.jsonl')).length, 2);
  const pair = store.approval('s1', 'a1');
  assert.equal(pair.review.kind, 'review');
  assert.equal(pair.settle.kind, 'settle');
  assert.equal(pair.settle.source, 'llm', '重复结算不覆盖首条');
  // 去重看的是 reviewId：同会话同 approvalId 但不同 callId 是两条不同审批。
  assert.equal(await store.record(makeEntry({ callId: 'c2' })), true);
  await store.flush();
  assert.equal(readLines(join(dir, 's1.jsonl')).length, 3);
});

test('键位回退：callId 缺失用 -；approvalId 缺失落 startedAt', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.record(makeEntry({ callId: undefined }));
  await store.record(makeEntry({ callId: undefined, approvalId: undefined, startedAt: 1700000000999, sessionId: 's2' }));
  await store.flush();

  const [withId] = store.list('s1');
  assert.equal(withId.reviewId, 's1:-:review:a1');
  assert.equal(withId.callId, undefined);

  const [noId] = store.list('s2');
  assert.equal(noId.reviewId, 's2:-:review:1700000000999');
});

test('session- 前缀归一化：两种 id 形态指向同一文件与同一 approval 查询', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.record(makeEntry({ sessionId: 'session-abc', approvalId: 'a7' }));
  await store.flush();

  assert.deepEqual(readdirSync(dir), ['abc.jsonl']);
  assert.equal(store.list('abc')[0].reviewId, 'abc:c1:review:a7');
  assert.equal(store.approval('session-abc', 'a7').review.decision, 'allowed-once');
});

test('capture=off/summary 只落产品字段，full 才落详情', async (t) => {
  const dir = makeDir(t);
  const entry = makeEntry({ approvalId: 'a3' });
  await createTraceStore({ dir, capture: 'off' }).record({ ...entry, sessionId: 'off' });
  const summaryStore = createTraceStore({ dir, capture: 'summary' });
  await summaryStore.record({ ...entry, sessionId: 'sum' });
  const fullStore = createTraceStore({ dir, capture: 'full' });
  await fullStore.record({ ...entry, sessionId: 'full' });
  await Promise.all([summaryStore.flush(), fullStore.flush()]);

  for (const key of ['off', 'sum']) {
    const row = createTraceStore({ dir }).approval(key, 'a3').review;
    assert.equal(row.decision, 'allowed-once', `${key} 档应保留产品字段`);
    for (const field of ['prompt', 'input', 'reasoning', 'output']) {
      assert.equal(row[field], undefined, `${key} 档不应落 ${field}`);
    }
    assert.equal(row.truncated, false);
  }
  const full = fullStore.approval('full', 'a3').review;
  assert.equal(full.prompt, 'prompt text');
  assert.equal(full.input, 'input text');
  assert.equal(full.reasoning, 'reasoning text');
  assert.equal(full.output, 'output text');
});

test('capture 标记字段专测：随摘要字段落盘，重放回读在场（design §8.2/§8.5.1）', async (t) => {
  const dir = makeDir(t);
  const writer = createTraceStore({ dir, capture: 'full' });
  await writer.record(makeEntry({ approvalId: 'a1', capture: 'full' }));
  await writer.flush();

  // 落盘形态：标记随摘要字段词汇表进 JSONL 行（不属详情字段，不随档位裁剪消失）。
  const [line] = readLines(join(dir, 's1.jsonl'));
  const raw = JSON.parse(line);
  assert.equal(raw.capture, 'full', 'capture 标记随行落盘');
  assert.equal(raw.prompt, 'prompt text', 'full 档详情字段同段落盘');

  // 回读形态：新实例重放窗口后标记仍在场——详情缺段分派的「未开启全文采集」判定依赖它。
  const reader = createTraceStore({ dir });
  const rows = reader.list('s1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].capture, 'full', 'capture 标记经重放回读');
  assert.equal(rows[0].prompt, 'prompt text');
});

test('full 档超 maxBytes 截断并置 truncated，多字节字符不切成残字', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, capture: 'full', maxBytes: 16 });
  await store.record(makeEntry({ approvalId: 'a1', output: 'x'.repeat(64), reasoning: '密'.repeat(64) }));
  await store.flush();

  const row = store.approval('s1', 'a1').review;
  assert.equal(row.truncated, true);
  assert.ok(Buffer.byteLength(row.output, 'utf8') <= 16);
  assert.ok(Buffer.byteLength(row.reasoning, 'utf8') <= 16);
  assert.ok(!row.reasoning.includes('\uFFFD'), '不应在截断边界产生替换字符');
  // 未超限的短字段原样保留。
  assert.equal(row.prompt, 'prompt text');
});

test('reviewData 摘要专测（design §8.2.1）：随摘要字段落盘、重放回读在场——上游组装不被白名单剥离', async (t) => {
  const dir = makeDir(t);
  const writer = createTraceStore({ dir });
  const reviewData = {
    contentPolicy: 'not-retained-by-policy',
    modes: { operation: { mode: 'redacted', source: 'listed' } },
    failures: [],
    asked: 'not-asked',
    recipient: { provider: 'p', model: 'm', recipientLabel: 'p/m' },
    delivery: 'unknown',
  };
  await writer.record(makeEntry({ approvalId: 'a1', reviewData }));
  await writer.flush();

  // 落盘形态：结构化对象随 SUMMARY_FIELDS 恒落盘（盲审中-3：此前被白名单静默剥离）。
  const [line] = readLines(join(dir, 's1.jsonl'));
  const raw = JSON.parse(line);
  assert.deepEqual(raw.reviewData, reviewData, 'reviewData 随行落盘且对象形态不压字符串');

  // 回读形态：新实例重放窗口后仍在场（详情投影经 bridge TRACE_DETAIL_EXTRA 透出）。
  const reader = createTraceStore({ dir });
  const rows = reader.list('s1');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].reviewData, reviewData, 'reviewData 经重放回读');
});

test('modelReplyStop 停流细因随摘要字段落盘、重放回读在场（design A-3）', async (t) => {
  const dir = makeDir(t);
  const writer = createTraceStore({ dir });
  const modelReplyStop = [{
    code: 'plugin-single-output-bytes', stage: 'model', item: 'modelOutputBytes',
    limitBytes: 64, countedBytes: 90, projectedBytes: 90,
    contentBytes: { text: 80, reasoning: 10, toolArguments: 0 }, source: 'explicit', sourceVerified: true,
  }];
  await writer.record(makeEntry({ approvalId: 'a-stop', modelReplyStop }));
  const unknownZero = [{
    code: 'legacy-zero-reject', stage: 'model', item: 'modelOutputBytes',
    source: 'unknown', sourceVerified: false,
  }];
  await writer.record(makeEntry({ approvalId: 'a-stop-unknown-zero', modelReplyStop: unknownZero }));
  await writer.flush();

  // 落盘形态：细因随 SUMMARY_FIELDS 恒落盘（此前只在审查器回调对象里，未进存储白名单）。
  const [line, zeroLine] = readLines(join(dir, 's1.jsonl'));
  const raw = JSON.parse(line);
  assert.deepEqual(raw.modelReplyStop, modelReplyStop, '停流细因随行落盘且保留来源层、已核实标记与内容分项');
  assert.deepEqual(JSON.parse(zeroLine).modelReplyStop, unknownZero, '来源未核实的旧零对照随行落盘');

  // 回读形态：新实例重放后仍在场，详情可按它归因选句。
  const reader = createTraceStore({ dir });
  const rows = reader.list('s1');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].modelReplyStop, modelReplyStop, 'modelReplyStop 经重放回读');
  assert.deepEqual(rows[1].modelReplyStop, unknownZero, '未知来源旧零经重放仍保留 sourceVerified=false');
});

test('full 档沿用传入的脱敏函数（截断前套用）', async (t) => {
  const dir = makeDir(t);
  const seen = [];
  const store = createTraceStore({
    dir,
    capture: 'full',
    redact: (text) => {
      seen.push(text);
      return text.replaceAll('SECRET', '***');
    },
  });
  await store.record(makeEntry({ approvalId: 'a2', output: 'keep SECRET hidden' }));
  await store.flush();

  assert.ok(seen.some((text) => text.includes('SECRET')), '脱敏函数应见到详情原文');
  assert.equal(store.approval('s1', 'a2').review.output, 'keep *** hidden');
});

test('详情脱敏注入兼容异步返回（design §3.5.1）：Promise 在串行写队列内等待后才落盘', async (t) => {
  const dir = makeDir(t);
  let pending = 0;
  const store = createTraceStore({
    dir,
    capture: 'full',
    redact: async (text) => {
      pending += 1;
      await new Promise((resolve) => setImmediate(resolve));
      return text.replaceAll('SECRET', '***');
    },
  });
  const wrote = store.record(makeEntry({ approvalId: 'a4', output: 'async SECRET value' }));
  await wrote;
  await store.flush();

  const row = store.approval('s1', 'a4').review;
  assert.ok(pending > 0, '异步注入被实际调用');
  assert.equal(row.output, 'async *** value', '等待 Promise 的脱敏结果后落盘，不落未脱敏原文');
  // 同步与异步注入可在同一目录上并存（旧注入不被迫同步换线）。
  const legacy = createTraceStore({ dir, capture: 'full', redact: (text) => text.replaceAll('SECRET', '###') });
  await legacy.record(makeEntry({ approvalId: 'a5', output: 'sync SECRET value' }));
  await legacy.flush();
  assert.equal(legacy.approval('s1', 'a5').review.output, 'sync ### value');
});

test('异步脱敏注入拒绝 → 该字段换固定占位、记录照常落盘（不写未脱敏原文、不丢整条）', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({
    dir,
    capture: 'full',
    redact: async (text) => {
      throw new Error('isolation unavailable');
    },
  });
  const appended = await store.record(makeEntry({ approvalId: 'a6', output: 'sensitive SECRET body' }));
  await store.flush();

  assert.equal(appended, true, '注入故障不升级成整条丢失');
  const row = store.approval('s1', 'a6').review;
  assert.equal(row.output, '[redaction-unavailable]', '字段换固定占位');
  assert.notEqual(row.prompt, undefined, '其余字段照常在场');
  assert.ok(!JSON.stringify(readLines(join(dir, 's1.jsonl'))).includes('SECRET'), '未脱敏原文不得落盘');
});

test('记录自带 truncated=true 时与详情截断并入场级标记', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, capture: 'summary' });
  await store.record(makeEntry({ truncated: true }));
  await store.flush();
  assert.equal(store.approval('s1', 'a1').review.truncated, true);
});

test('并发 20 条写：串行队列不丢行、每行可解析、顺序即调用顺序', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => store.record(makeEntry({ approvalId: `a${i + 1}` }))),
  );
  assert.equal(results.filter(Boolean).length, 20);
  await store.flush();

  const lines = readLines(join(dir, 's1.jsonl'));
  assert.equal(lines.length, 20);
  const parsed = lines.map((line) => JSON.parse(line));
  assert.deepEqual(
    parsed.map((row) => row.reviewId),
    Array.from({ length: 20 }, (_, i) => `s1:c1:review:a${i + 1}`),
  );
  assert.equal(store.list('s1').length, 20);
});

test('轮转取磁盘行不取读窗（design B §3）：行数超 fileMaxLines 才轮转、保留常量 200 行、去重不依赖读窗', async (t) => {
  const dir = makeDir(t);
  // 读窗 5、阈值 205：第 206 行触发轮转（>205），保留最新 FILE_KEEP_LINES=200 行（a7..a206）。
  const store = createTraceStore({ dir, maxRecords: 5, fileMaxLines: 205 });
  for (let i = 1; i <= 206; i += 1) await store.record(makeEntry({ approvalId: `a${i}` }));
  await store.flush();
  const lines = readLines(join(dir, 's1.jsonl'));
  assert.equal(lines.length, 200, '轮转保留 FILE_KEEP_LINES 常量行');
  const ids = lines.map((line) => JSON.parse(line).reviewId);
  assert.equal(ids[0], 's1:c1:review:a7');
  assert.equal(ids[ids.length - 1], 's1:c1:review:a206');
  // 读窗独立于磁盘：窗口只给最近 5 条，磁盘保留 200 行（design B §3「独立读窗与磁盘保留」）。
  assert.equal(store.list('s1').length, 5);
  assert.deepEqual(
    store.list('s1').map((row) => row.reviewId),
    ['s1:c1:review:a202', 's1:c1:review:a203', 's1:c1:review:a204', 's1:c1:review:a205', 's1:c1:review:a206'],
  );
  // 去重按磁盘现存行核实：a10 仍在保留行内但早已滚出读窗，重录不得追加。
  assert.equal(await store.record(makeEntry({ approvalId: 'a10' })), false, '写入去重不依赖读窗大小');
  // 阈值内继续追加不再次轮转（201 ≤ 205）；轮转后的文件对后续写入与重放都还是正常 JSONL。
  await store.record(makeEntry({ approvalId: 'a207' }));
  await store.flush();
  assert.equal(readLines(join(dir, 's1.jsonl')).length, 201);
  assert.equal(createTraceStore({ dir, maxRecords: 5 }).list('s1').length, 5);
});

test('reviews/ 文件数超 diskKeepSessions 删最旧', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, diskKeepSessions: 2 });
  for (const key of ['a', 'b', 'c', 'd']) {
    await store.record(makeEntry({ sessionId: key, approvalId: 'a1' }));
    await store.flush();
  }

  assert.deepEqual(readdirSync(dir).sort(), ['c.jsonl', 'd.jsonl']);
  // 内存侧与磁盘侧同数量级口径（design §8.3）——被淘汰会话的窗口一并回收，文件已删、重放为空；
  // 留在限内的会话照常可查。
  assert.equal(store.list('a').length, 0);
  assert.equal(store.list('c').length, 1);
});

test('可见期语义（requirements §7）：显式 diskKeepSessions=50 时保留最近 50 个有记录的会话，触发逐出的新会话不受影响', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, diskKeepSessions: 50 }); // 默认 0 是关闭清扫，需要容量时必须显式设置。
  for (let i = 0; i < 50; i += 1) {
    await store.record(makeEntry({ sessionId: `s${i}`, approvalId: `a${i}` }));
    await store.flush();
  }
  // 第 51 个有记录的会话触发逐出：最旧的 s0 出了可见期，其余 50 个会话照常可见。
  await store.record(makeEntry({ sessionId: 's50', approvalId: 'a50' }));
  await store.flush();
  assert.equal(store.list('s0').length, 0, '被逐出会话的记录不再可见');
  assert.equal(store.list('s1').length, 1, '可见期内最旧会话仍可查（可见期＝最近 50 个有记录的会话）');
  assert.equal(store.list('s50').length, 1, '触发逐出的新会话记录在场（不得误删刚创建的触发文件）');
  assert.equal(readdirSync(dir).length, 50, '磁盘文件数保持在上限');
});

test('写失败：不抛错、返回 false、记录留在内存、审计一行 file-store-failed', async (t) => {
  const dir = makeDir(t);
  const blocked = join(dir, 'blocker');
  writeFileSync(blocked, 'not a directory', 'utf8');
  const sink = makeSink();
  const store = createTraceStore({ dir: blocked, onDegrade: sink.onDegrade });

  assert.equal(await store.record(makeEntry()), false);
  assert.equal(store.list('s1').length, 1, '写失败仍留在内存窗口');
  const write = sink.rows.find((row) => row.degraded === 'file-store-failed');
  assert.ok(write, '应审计一行写失败');
  assert.equal(write.phase, 'trace');
});

test('flush 持久化屏障（design §8.3 写失败未持久化状态）：有只在内存的行时 ok=false 并逐行逐会话计数；行滚出窗口后恢复 ok', async (t) => {
  const dir = makeDir(t);
  // 会话文件位置被目录占位：appendFile 失败（根本身是合法目录，建根成功）。
  mkdirSync(join(dir, 's1.jsonl'));
  mkdirSync(join(dir, 's2.jsonl'));
  const store = createTraceStore({ dir, maxRecords: 1 });
  assert.deepEqual(await store.flush(), { ok: true, unpersisted: 0, sessions: 0 }, '没有写入：屏障通过');
  assert.equal(await store.record(makeEntry({ approvalId: 'a1', callId: 'c1' })), false);
  // 屏障与 writeFailed 同一口径：写失败行留在内存窗口并带未持久化标记，落定不等于已持久化。
  assert.deepEqual(
    await store.flush(),
    { ok: false, reason: 'unpersisted-records', unpersisted: 1, sessions: 1 },
    '写失败行只在内存：屏障如实报告',
  );
  assert.equal(store.writeFailed('s1'), true);
  assert.equal(await store.record(makeEntry({ sessionId: 's2', approvalId: 'a2', callId: 'c2' })), false);
  assert.deepEqual(
    await store.flush(),
    { ok: false, reason: 'unpersisted-records', unpersisted: 2, sessions: 2 },
    '逐行逐会话计数',
  );
  // 障碍解除后一次成功写入把 s1 的失败行滚出窗口（maxRecords=1）：s1 恢复、s2 仍在内存。
  rmdirSync(join(dir, 's1.jsonl'));
  rmdirSync(join(dir, 's2.jsonl'));
  assert.equal(await store.record(makeEntry({ approvalId: 'a3', callId: 'c3' })), true);
  assert.deepEqual(await store.flush(), { ok: false, reason: 'unpersisted-records', unpersisted: 1, sessions: 1 });
  assert.equal(store.writeFailed('s1'), false);
  assert.equal(await store.record(makeEntry({ sessionId: 's2', approvalId: 'a4', callId: 'c4' })), true);
  assert.deepEqual(await store.flush(), { ok: true, unpersisted: 0, sessions: 0 }, '未持久化行全部滚出窗口：屏障恢复通过');
});

test('读失败：返回空列表、审计 read-failed 且 degraded 为真；末行撕裂只丢末行、审计 torn-line 且 degraded 为真', async (t) => {
  const dir = makeDir(t);
  // JSONL 路径被目录占位：读得到错误（EISDIR，非 ENOENT），走读失败降级而不是「无历史」。
  mkdirSync(join(dir, 's1.jsonl'));
  const readSink = makeSink();
  const broken = createTraceStore({ dir, onDegrade: readSink.onDegrade });
  assert.deepEqual(broken.list('s1'), []);
  assert.equal(readSink.rows.filter((row) => row.degraded === 'read-failed').length, 1);
  assert.equal(broken.degraded('s1'), true, '读失败必须可观测（design §8.3）');

  // 末行撕裂：跨进程短写被打断的残迹，跳过该行、保留前面的完整行。
  writeFileSync(
    join(dir, 's2.jsonl'),
    `${JSON.stringify({ reviewId: 's2:c1:1', decision: 'rejected' })}\n{"reviewId":"s2:c1:2","decis`,
    'utf8',
  );
  const tornSink = makeSink();
  const store = createTraceStore({ dir, onDegrade: tornSink.onDegrade });
  const rows = store.list('s2');
  assert.deepEqual(rows.map((row) => row.reviewId), ['s2:c1:1']);
  assert.equal(tornSink.rows.filter((row) => row.degraded === 'torn-line').length, 1);
  assert.equal(store.degraded('s2'), true, '撕裂后窗口可能不完整');
  // 撕裂行不挡后续写入：追加前先补分隔（换行），新记录不粘进残行，重放也不丢；
  // 但降级标记只在整文件重写成功后解除。
  assert.equal(await store.record(makeEntry({ sessionId: 's2', approvalId: 'a3' })), true);
  await store.flush();
  assert.equal(store.list('s2').length, 2);
  assert.equal(createTraceStore({ dir }).list('s2').length, 2);
  assert.equal(store.degraded('s2'), true, '追加时补分隔不清降级标记');
});

test('末行撕裂审计不携带行文：reason 只有固定码与元数据（物理行号、残迹 UTF-8 字节数）', async (t) => {
  const dir = makeDir(t);
  // 残迹是写方被打断前已序列化的记录前缀：这里让它同时含敏感标记、字段名、值前缀与多字节
  // 字符（字节数≠字符数，用来核对元数据口径）。前面留一个空行，核物理行号。
  const marker = 'SYNTH_TORN_SECRET_7f3a9c';
  const residue = `{"reviewId":"s9:c1:2","reason":"${marker}","subject":"bearer-token-密钥-${marker}`;
  writeFileSync(
    join(dir, 's9.jsonl'),
    `${JSON.stringify({ reviewId: 's9:c1:1', decision: 'rejected' })}\n\n${residue}`,
    'utf8',
  );
  const sink = makeSink();
  const store = createTraceStore({ dir, onDegrade: sink.onDegrade });
  assert.deepEqual(store.list('s9').map((row) => row.reviewId), ['s9:c1:1'], '末行撕裂只丢末行');
  const torn = sink.rows.filter((row) => row.degraded === 'torn-line');
  assert.equal(torn.length, 1, '审计恰一行 torn-line');
  assert.equal(torn[0].sessionId, 's9', '会话键照常可定位');
  assert.equal(
    torn[0].reason,
    `json-parse-failed; line=3; bytes=${Buffer.byteLength(residue, 'utf8')}`,
    'reason＝固定码＋物理行号＋残迹 UTF-8 字节数',
  );
  assert.ok(Buffer.byteLength(residue, 'utf8') > residue.length, '前置：残迹含多字节字符（字节≠字符）');
  // 整份审计序列化后不含残迹的任何片段：敏感标记、字段名、值前缀、残行自己的 reviewId 都不出现。
  const audited = JSON.stringify(sink.rows);
  for (const fragment of [marker, 'bearer-token', '密钥', 'reviewId', 'subject', 's9:c1:2']) {
    assert.equal(audited.includes(fragment), false, `审计不得携带行文片段 ${JSON.stringify(fragment)}`);
  }
  assert.doesNotMatch(torn[0].reason, /SYNTH|bearer|密钥/u, '旧实现把前 64 字符交给审计——新实现不得残留');
});

test('轮转成功后解除读取降级（design §8.3／B §3 轮转取磁盘行）', async (t) => {
  const dir = makeDir(t);
  writeFileSync(
    join(dir, 's1.jsonl'),
    `${JSON.stringify({ reviewId: 's1:c1:1', decision: 'rejected' })}\n{"reviewId":"s1:c1:2","decis`,
    'utf8',
  );
  const store = createTraceStore({ dir, maxRecords: 1, fileMaxLines: 205 });
  assert.equal(store.degraded('s1'), true);
  // 行数超过 fileMaxLines 触发轮转：撕裂残迹滚出保留行（200 行）后一并消掉，降级解除。
  for (let i = 1; i <= 205; i += 1) await store.record(makeEntry({ approvalId: `a${i}` }));
  await store.flush();
  assert.equal(store.degraded('s1'), false);
  assert.equal(createTraceStore({ dir }).degraded('s1'), false);
});

test('旧格式行兼容：按字段缺失判定、合成 approvalId、独立成行、不写回', async (t) => {
  const dir = makeDir(t);
  // 旧键位：三段 reviewId（第三段是审批事件序号或开始时刻），无 kind 与 approvalId。
  const legacy = { reviewId: 's1:c1:5', callId: 'c1', toolName: 'pwsh', startedAt: 1700000000500, endedAt: 1700000000700, decision: 'allowed-once' };
  writeFileSync(join(dir, 's1.jsonl'), `${JSON.stringify(legacy)}\n`, 'utf8');
  const store = createTraceStore({ dir });

  const rows = store.list('s1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].approvalId, 's1:c1:5', '合成 approvalId＝该行自身 reviewId 全文');
  assert.equal(rows[0].kind, undefined, '读取不补写 kind');

  const pair = store.approval('s1', 's1:c1:5');
  assert.equal(pair.legacy.decision, 'allowed-once');
  assert.equal(pair.review, undefined);
  assert.equal(pair.settle, undefined);

  // 新记录落盘不与旧格式行合并（不同 approvalId），也不改写旧行。
  await store.record(makeEntry({ approvalId: 'a9' }));
  await store.flush();
  assert.equal(store.list('s1').length, 2);
  const pairNew = store.approval('s1', 'a9');
  assert.equal(pairNew.review.kind, 'review');
  const disk = readLines(join(dir, 's1.jsonl')).map((line) => JSON.parse(line));
  assert.equal(disk[0].reviewId, 's1:c1:5');
  assert.equal(disk[0].approvalId, undefined, '旧格式行不写回合成键');
});

test('参数非法的 record 不落盘也不抛错', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  assert.equal(await store.record({}), false);
  assert.equal(await store.record({ sessionId: '   ' }), false);
  await store.flush();
  assert.deepEqual(readdirSync(dir), []);
});

test('内存侧会话键数与磁盘侧 diskKeepSessions 保持一致（design §8.3）：淘汰防「文件已删、内存残留」的重录漂移', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, diskKeepSessions: 2 });
  const base = Date.now() - 100000;
  for (const [index, key] of ['a', 'b', 'c'].entries()) {
    await store.record(makeEntry({ sessionId: key, approvalId: 'a1' }));
    await store.flush();
    // 显式拉开 mtime：并发机器忙时三连写可能同毫秒，按设计同值按名字序 a 最旧——
    // 重录后会把 a 排最旧删掉；本测试钉「内存淘汰后重录不粘连」语义，需稳定的新旧序。
    const file = join(dir, `${key}.jsonl`);
    const stamp = new Date(base + index * 1000);
    utimesSync(file, stamp, stamp);
  }
  // c 建档触发磁盘清扫删 a、内存同步淘汰 a。现在重录 a：若内存残留，行数记 2
  // → 不触发「首行清扫」→ 文件数超上限；内存已淘汰则 ensureLoaded 重读（无文件＝0 行）→ 首行 → 清扫照跑。
  await store.record(makeEntry({ sessionId: 'a', approvalId: 'a2' }));
  await store.flush();
  const files = readdirSync(dir).sort();
  assert.ok(files.length <= 2, `文件数必须 ≤ maxSessions：${files.join(',')}`);
  assert.deepEqual(files, ['a.jsonl', 'c.jsonl']);
  assert.equal(readLines(join(dir, 'a.jsonl')).length, 1, '重录只落新行，不与已删旧窗口粘连');
  assert.equal(store.list('a').length, 1);
});

test('零预算回退（design §8.2/§8.3）：maxBytes=0 与 maxRecords=0 都回默认值，不裁空也不清零窗口', async (t) => {
  const dir = makeDir(t);
  // maxBytes=0：full 档单字段按默认预算裁剪，不把详情裁成空串。
  const store = createTraceStore({ dir, capture: 'full', maxBytes: 0 });
  await store.record(makeEntry({ prompt: 'p'.repeat(4096), output: 'o'.repeat(20000) }));
  await store.flush();
  const fullRow = store.list('s1')[0];
  assert.ok(fullRow.prompt.length > 100, `零字节预算回退默认预算：prompt 未被裁空（${fullRow.prompt.length}）`);
  assert.ok(fullRow.output.length > 100 && fullRow.output.length < 20000, '超默认预算的字段按默认值裁剪');
  assert.equal(fullRow.truncated, true, '按默认预算裁剪同样置 truncated');

  // maxRecords=0：窗口与磁盘行数上限按默认值工作，不清零、不无限。
  const dir2 = makeDir(t);
  const store2 = createTraceStore({ dir: dir2, maxRecords: 0 });
  for (let index = 0; index < 205; index += 1) {
    await store2.record(makeEntry({ approvalId: `a${index}`, callId: `c${index}` }));
  }
  await store2.flush();
  const window = store2.list('s1');
  assert.ok(window.length > 150 && window.length <= 200, `零窗口回退默认窗口（实得 ${window.length}）`);
  const diskLines = readLines(join(dir2, 's1.jsonl'));
  assert.ok(diskLines.length > 150 && diskLines.length <= 200 * 4, '磁盘行数在默认窗口×4 内');
});

// ── 记录级采集计划（design §8.2 在飞请求配置快照） ──────────────────────────

test('record(entry, plan)：计划值覆盖构造值、缺省回退、tracePlan 控制字段不落盘', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, capture: 'summary', maxBytes: 64 });
  // plan.capture='full' 覆盖构造档 summary：详情落盘且按 plan.maxBytes 裁剪。
  await store.record(
    makeEntry({ sessionId: 's1', approvalId: 'a1', prompt: 'p'.repeat(40), output: 'o'.repeat(40) }),
    { capture: 'full', maxBytes: 16 },
  );
  // plan.capture='summary' 覆盖构造档 full：详情不落盘（构造档 full 不穿透记录级计划）。
  const fullStore = createTraceStore({ dir, capture: 'full', maxBytes: 64 });
  await fullStore.record(
    makeEntry({ sessionId: 's2', approvalId: 'a2', prompt: 'p'.repeat(40), output: 'o'.repeat(40) }),
    { capture: 'summary' },
  );
  // 计划字段非法（不在枚举内/非正数）：逐字段回退构造值。
  await fullStore.record(
    makeEntry({ sessionId: 's3', approvalId: 'a3', prompt: 'p'.repeat(40) }),
    { capture: 'weird', maxBytes: -5 },
  );
  // 控制字段混进 entry：白名单外不落盘。
  await fullStore.record(
    { ...makeEntry({ sessionId: 's4', approvalId: 'a4' }), tracePlan: { capture: 'full', maxBytes: 1 } },
  );
  await store.flush();
  await fullStore.flush();

  const row1 = createTraceStore({ dir }).approval('s1', 'a1').review;
  assert.ok(row1.prompt !== undefined, '计划 full 覆盖构造 summary：详情落盘');
  assert.ok(row1.prompt.length <= 16, `计划 maxBytes=16 覆盖构造 64（实得 ${row1.prompt.length}）`);
  assert.equal(row1.truncated, true, '按计划预算裁剪置 truncated');
  assert.equal(row1.tracePlan, undefined, '控制字段不落盘');

  const row2 = createTraceStore({ dir }).approval('s2', 'a2').review;
  assert.equal(row2.prompt, undefined, '计划 summary 覆盖构造 full：详情不落盘');
  assert.equal(row2.tracePlan, undefined);

  const row3 = createTraceStore({ dir }).approval('s3', 'a3').review;
  assert.ok(row3.prompt !== undefined && row3.prompt.length <= 64, '非法计划字段回退构造值（构造 full/64 生效）');

  const row4 = createTraceStore({ dir }).approval('s4', 'a4').review;
  assert.equal(row4.tracePlan, undefined, 'entry 上的 tracePlan 不落盘（构造档 full 下 prompt 允许在场）');
});

// ── reconfigure 原地重配（design §8.3 单实例长存） ────────────────────────────

test('reconfigure 全方向：采集档与字节预算原地更新，新写入按新值整形、已落盘行不变', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, capture: 'full', maxBytes: 4096 });
  await store.record(makeEntry({ sessionId: 's1', approvalId: 'a1', prompt: 'p'.repeat(100), output: 'o'.repeat(100) }));
  await store.flush();
  assert.equal(store.approval('s1', 'a1').review.prompt.length, 100, '构造 full 档不裁剪');

  // full → summary：新记录不落详情；已落盘的 full 行保持原样（采集改少不删除已有记录）。
  store.reconfigure({ capture: 'summary' });
  await store.record(makeEntry({ sessionId: 's2', approvalId: 'a2', prompt: 'p'.repeat(100) }));
  await store.flush();
  assert.equal(store.approval('s2', 'a2').review.prompt, undefined, '重配 summary 后新写入不落详情');
  assert.equal(store.approval('s1', 'a1').review.prompt.length, 100, '已落盘 full 行不受重配影响');

  // summary → full：新记录落详情。
  store.reconfigure({ capture: 'full' });
  await store.record(makeEntry({ sessionId: 's3', approvalId: 'a3', prompt: 'p'.repeat(100) }));
  await store.flush();
  assert.equal(store.approval('s3', 'a3').review.prompt.length, 100, '重配 full 后新写入落详情');

  // off 与 summary 同为不落详情。
  store.reconfigure({ capture: 'off' });
  await store.record(makeEntry({ sessionId: 's4', approvalId: 'a4', prompt: 'p'.repeat(100) }));
  await store.flush();
  assert.equal(store.approval('s4', 'a4').review.prompt, undefined, 'off 档不落详情');

  // maxBytes 收缩即时生效（新写入按新预算裁剪并置 truncated）。
  store.reconfigure({ capture: 'full', maxBytes: 16 });
  await store.record(makeEntry({ sessionId: 's5', approvalId: 'a5', output: 'x'.repeat(64) }));
  await store.flush();
  const shrunk = store.approval('s5', 'a5').review;
  assert.ok(Buffer.byteLength(shrunk.output, 'utf8') <= 16, 'maxBytes 收缩即时生效');
  assert.equal(shrunk.truncated, true, '按重配预算裁剪置 truncated');
  // maxBytes 放开后新写入放宽；非法值（0）回默认预算，不裁空。
  store.reconfigure({ capture: 'full', maxBytes: 8192 });
  await store.record(makeEntry({ sessionId: 's6', approvalId: 'a6', output: 'y'.repeat(64) }));
  await store.flush();
  assert.equal(store.approval('s6', 'a6').review.output.length, 64, 'maxBytes 放开后新写入不裁剪');
  store.reconfigure({ capture: 'full', maxBytes: 0 });
  await store.record(makeEntry({ sessionId: 's7', approvalId: 'a7', output: 'z'.repeat(20000) }));
  await store.flush();
  const defaulted = store.approval('s7', 'a7').review;
  assert.ok(defaulted.output.length > 100 && defaulted.output.length < 20000, '重配 maxBytes=0 回默认预算');
});

test('reconfigure 窗口与磁盘独立（design B §3）：窗口收缩即时裁剪、fileMaxLines 收缩由下次写入复查轮转、非法值维持上次有效策略', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, maxRecords: 5, fileMaxLines: 205 });
  for (let i = 1; i <= 205; i += 1) await store.record(makeEntry({ approvalId: `a${i}` }));
  await store.flush();
  assert.equal(readLines(join(dir, 's1.jsonl')).length, 205, '阈值内不轮转');

  // 收缩读窗：已加载窗口即时裁剪（读路径立刻看到新窗口）；仅改读窗不改磁盘、不触发删除。
  store.reconfigure({ maxRecords: 2 });
  assert.equal(store.list('s1').length, 2, 'limit 收缩即时裁剪已加载窗口');
  assert.deepEqual(
    store.list('s1').map((row) => row.reviewId),
    ['s1:c1:review:a204', 's1:c1:review:a205'],
    '裁剪保留最近窗口',
  );
  assert.equal(readLines(join(dir, 's1.jsonl')).length, 205, '仅改读窗不改变磁盘内容');

  // 阈值收紧后按同会话写入顺序复查轮转：下一写使行数 206 > 205，轮转保留常量 200 行。
  await store.record(makeEntry({ approvalId: 'a206' }));
  await store.flush();
  assert.equal(readLines(join(dir, 's1.jsonl')).length, 200, '阈值收紧后由下次写入触发轮转');
  const rotatedIds = readLines(join(dir, 's1.jsonl')).map((line) => JSON.parse(line).reviewId);
  assert.equal(rotatedIds[0], 's1:c1:review:a7', '保留最新 200 行（a7..a206）');

  // 非法显式阈值（≤ FILE_KEEP_LINES）维持上次有效策略：不回默认、不收紧。
  store.reconfigure({ fileMaxLines: 200 });
  await store.record(makeEntry({ approvalId: 'a207' }));
  await store.flush();
  assert.equal(readLines(join(dir, 's1.jsonl')).length, 201, '非法阈值维持上次有效策略（可见拒绝由宿主校验层承担）');

  // 放大读窗：从仍保留的文件按需重读（design B §3），窗口增长到新上限。
  store.reconfigure({ maxRecords: 3 });
  assert.deepEqual(
    store.list('s1').map((row) => row.approvalId),
    ['a205', 'a206', 'a207'],
    '扩大窗口可从仍保留的文件按需重读',
  );
});

test('reconfigure 不回退计划覆盖语义：record 携带的采集计划仍覆盖重配后的现行值', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, capture: 'summary', maxBytes: 4096 });
  // 在飞请求的计划 full/16：重配 summary/4096 后写入，仍按计划落详情并按 16 裁剪。
  store.reconfigure({ capture: 'summary', maxBytes: 4096 });
  await store.record(
    makeEntry({ sessionId: 's1', approvalId: 'a1', prompt: 'p'.repeat(40) }),
    { capture: 'full', maxBytes: 16 },
  );
  await store.flush();
  const row = store.approval('s1', 'a1').review;
  assert.ok(row.prompt !== undefined && row.prompt.length <= 16, '计划 full 覆盖重配 summary：详情按计划落盘');
  assert.equal(row.truncated, true, '按计划预算裁剪置 truncated');
  // 无计划写入（结算路径形态）按重配后的现行值整形。
  await store.record({ ...makeEntry({ sessionId: 's2', approvalId: 'a2', kind: 'settle', prompt: 'p'.repeat(40) }) });
  await store.flush();
  assert.equal(store.approval('s2', 'a2').settle.prompt, undefined, '无计划写入按重配 summary 不落详情');
});

// ── 清扫并发协调（design §8.3：串行链 + 收敛轮 + 待收敛保护） ───────────────────────────────

test('并发首写不超额删除（design §8.3）：显式 50 上限 51 个会话并发首写后恰剩 50 个文件', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, diskKeepSessions: 50 }); // 默认 0＝关闭清扫，容量测试须显式设置。
  await Promise.all(Array.from({ length: 51 }, (_, i) => store.record(makeEntry({ sessionId: `s${i}`, approvalId: `a${i}` }))));
  await store.flush();
  const files = readdirSync(dir);
  assert.equal(files.length, 50, `并发互删曾被超删到 49；修正后恰剩 50（实得 ${files.length}）`);
});

test('清扫链内补跑：超容量多倍的并发首写（2×/4×/10× 上限）flush 后恰回上限——无需静置或新请求（design §8.3 链内补跑）', async (t) => {
  // 旧实现 do-while 只认 sweepQueued：多倍突发的首轮删 1 个即返回（删足 excess 后早停的
  // 补跑欠账不触发），依赖下一次首写收敛；修正后 followUp 在链内补跑到回上限。
  for (const burst of [100, 200, 500]) {
    const dir = makeDir(t);
    const store = createTraceStore({ dir, diskKeepSessions: 50 });
    await Promise.all(Array.from({ length: burst }, (_, i) => store.record(makeEntry({ sessionId: `s${i}`, approvalId: `a${i}` }))));
    await store.flush();
    assert.equal(readdirSync(dir).length, 50, `${burst} 路并发首写：flush() 返回即恰回上限（旧实现停在上限加欠账、需静置或新请求）`);
    // 静置后无变化：链内收敛已完成，不再依赖时间或后续请求。
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(readdirSync(dir).length, 50, `${burst} 路：静置 1.5s 文件数无变化`);
  }
});

test('追加与清扫交错（design §8.3）：旧会话追加在飞期间首写触发清扫——追加行不随清扫丢失且最终回上限', async (t) => {
  // 预置 50 个旧会话文件（各一行旧格式行），mtime 按名字序递增（s0 最旧）。
  const dir = makeDir(t);
  const base = Date.now() - 100000;
  for (let i = 0; i < 50; i += 1) {
    const file = join(dir, `s${i}.jsonl`);
    writeFileSync(file, `{"reviewId":"s${i}:r"}\n`, 'utf8');
    const stamp = new Date(base + i * 1000);
    utimesSync(file, stamp, stamp);
  }
  const store = createTraceStore({ dir, diskKeepSessions: 50 });
  // 同批发起：s0 的追加（在飞）＋新会话 s50 的首写（触发清扫）。s0 无论按「在飞保护」
  // （清扫轮非收敛、pendingConverge 保留）还是按「追加后 mtime 最新」排序，都不在删除
  // 候选——断言两方向收敛同值：追加行幸存、文件数恰回上限。
  await Promise.all([
    store.record(makeEntry({ sessionId: 's0', approvalId: 'a0-new', kind: 'settle' })),
    store.record(makeEntry({ sessionId: 's50', approvalId: 'a50' })),
  ]);
  await store.flush();
  const files = readdirSync(dir).sort();
  assert.equal(files.length, 50, `追加交错后恰回上限（实得 ${files.length}）`);
  assert.ok(files.includes('s0.jsonl'), '在飞追加的旧文件幸存');
  assert.ok(files.includes('s50.jsonl'), '新会话触发键幸存');
  const rows = store.list('s0');
  assert.equal(rows.length, 2, '追加行不随清扫丢失（旧格式行＋新追加行）');
  assert.ok(rows.some((row) => row.approvalId === 'a0-new'), '新追加行在场');
});

test('删除前重新开始写入的会话受保护（requirements §7.3）：删除与追加两种顺序下新记录都不丢', async (t) => {
  // 预置 A（最旧）与 B 两个旧会话文件；并发发起「新会话 Y 首写（触发清扫，超限删最旧 A）」
  // 与「旧会话 A 的新追加」。删除经 A 的串行写队列执行并二次复查：追加先落定则按登记/mtime
  // 跳过删除（A 连同新记录幸存）；删除先落定则追加写入重建文件（新记录幸存）——两种顺序都
  // 不再出现「写入成功后整文件被旧清扫删掉、新记录随删除丢失」的原缺陷形态。
  const dir = makeDir(t);
  const base = Date.now() - 100000;
  for (const key of ['a', 'b']) {
    const file = join(dir, `${key}.jsonl`);
    writeFileSync(file, `{"reviewId":"${key}:r"}\n`, 'utf8');
    const stamp = new Date(base + (key === 'a' ? 0 : 1000));
    utimesSync(file, stamp, stamp);
  }
  const store = createTraceStore({ dir, diskKeepSessions: 2 });
  await Promise.all([
    store.record(makeEntry({ sessionId: 'y', approvalId: 'ay' })),
    store.record(makeEntry({ sessionId: 'a', approvalId: 'a-new', kind: 'settle' })),
  ]);
  await store.flush();
  const files = readdirSync(dir).sort();
  assert.ok(files.length <= 2, `清扫收敛回上限（实得 ${files.join(',')}）`);
  assert.ok(files.includes('a.jsonl'), '删除前重新写入的会话文件在场（两种顺序都幸存）');
  assert.ok(files.includes('y.jsonl'), '触发键幸存');
  const rows = store.list('a');
  assert.ok(rows.some((row) => row.approvalId === 'a-new'), `新追加记录不随清扫丢失（实得 ${JSON.stringify(rows.map((r) => r.approvalId))}）`);
});

test('容量上限 1 的并发双写不再互删清零（design §8.3）：恰剩 1 个文件', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, diskKeepSessions: 1 });
  await Promise.all([store.record(makeEntry({ sessionId: 'x1', approvalId: 'a1' })), store.record(makeEntry({ sessionId: 'x2', approvalId: 'a2' }))]);
  await store.flush();
  const files = readdirSync(dir).sort();
  assert.equal(files.length, 1, `恰剩 1（实得 ${files.join(',')}）——两个并发清扫曾互删到 0`);
});

test('同毫秒批次（design §8.3）：新写会话按活表在场受保护——mtime 排最旧也不被删', async (t) => {
  const dir = makeDir(t);
  // 预置 3 个旧会话文件的 mtime 设到未来——新写的会话 mtime 是当下、按排序恰为最旧：
  // 无保护时被删的正是刚建的会话文件（原缺陷形态），活表在场（挂载中）时删预置批次里
  // 名字序最旧的（design B §3：在表中即活跃，不从活跃会话中删除）。
  const future = new Date(Date.now() + 10000);
  for (const key of ['a', 'b', 'c']) {
    const file = join(dir, `${key}.jsonl`);
    writeFileSync(file, `{"reviewId":"${key}:r"}\n`, 'utf8');
    utimesSync(file, future, future);
  }
  const store = createTraceStore({ dir, diskKeepSessions: 3, activeSessionsOf: () => ['session-n1'] });
  await store.record(makeEntry({ sessionId: 'n1', approvalId: 'an1' }));
  await store.flush();
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ['b.jsonl', 'c.jsonl', 'n1.jsonl'], '删预置批次名字序最旧的 a；活表在场的 n1 幸存');
  assert.equal(store.list('n1').length, 1, '受保护会话记录仍在（未随删除丢失）');
});

test('清扫 unlink 失败的防御路径在场（design §8.3）：失败保留文件并审计——结构以源码断言钉住', async () => {
  // 运行时注入在 Windows 不可靠（libuv 的 unlink 自动清除只读属性；fs.open 默认共享删除，
  // 句柄占用不阻断），改按仓库既用的源码断言手法钉住结构：unlink 在 try 内、失败记入
  // failure、轮末按 failure 审计——去掉 try/catch 或 failure 分支的变异即红。
  const source = readFileSync(new URL('../lib/trace-store.js', import.meta.url), 'utf8');
  const unlinkIndex = source.indexOf('await unlink(join(root, item.name));');
  assert.ok(unlinkIndex > 0, '清扫删除调用应在场');
  const tryIndex = source.lastIndexOf('try {', unlinkIndex);
  const catchIndex = source.indexOf('} catch (error) {', unlinkIndex);
  const failureIndex = source.indexOf('failure = error;', catchIndex);
  assert.ok(tryIndex > 0 && catchIndex > unlinkIndex, 'unlink 包在 try/catch 内（失败不中断本轮其余删除）');
  assert.ok(failureIndex > catchIndex, 'catch 记入 failure（失败保留文件、已删不恢复）');
  assert.match(source, /if \(failure !== undefined\) degrade\('file-store-failed', auditKey/u, '轮末按 failure 审计一行');
  // 失败不计入删除数：removed 只在队列删除任务回传 true（unlink 成功）后递增。
  const removedIndex = source.indexOf('removed += 1;', unlinkIndex);
  const taskSettle = source.indexOf('if (!deleted) continue;', unlinkIndex);
  assert.ok(taskSettle > 0 && removedIndex > taskSettle, 'removed 递增在删除任务回传成功之后');
  // 删除经该键的串行写队列执行（requirements §7.3 交错保护）：队列入队在 unlink 之前——删掉队列路由
  // （退回直接 unlink）即红；任务体内按当时登记复查＋mtime 对照轮初快照两道防线在场。
  const queuesIndex = source.indexOf('queues.get(base) ?? Promise.resolve', unlinkIndex - 3000);
  assert.ok(queuesIndex > 0 && queuesIndex < unlinkIndex, '删除经该键串行写队列执行（与追加互斥）');
  assert.match(source, /if \(pendingConverge\.has\(base\)\) return false;/u, '任务体内按当时登记复查跳过');
  assert.match(source, /const currentLive = activeKeys\(\);/u, '删除前重读活表（design B §3 删除还须重新确认关闭）');
  assert.match(source, /if \(info\.mtimeMs !== item\.mtimeMs \|\| info\.size !== item\.size \|\| info\.birthtimeMs !== item\.birthtimeMs\) return false;/u, '任务体内对照轮初文件身份（mtime＋size＋birthtime 三元——同毫秒追加以 size 捕获、整只替换以 birthtime 捕获）——快照后又被写过的文件本轮保护');
  assert.match(source, /if \(destroyProbe !== undefined && destroyProbe\(\) !== true\) return false;/u, 'unlink 前所有权终查（design B §3 L87「所有权不能仅在调用入口校验」）在场');
  assert.match(source, /if \(stamped\.length - removed <= sessionCap\) return false;/u, 'unlink 前终查现行上限——轮初超限量因上限放宽而失效时保护少删（与 unlink 间零 await）');
  // 删除前后的按当时登记复查（design §8.3）：删除循环里执行时的复查在场——删掉任一
  // （改为按轮初快照判定）即红。运行时窗口无法确定性构造（存储的 fs 函数模块级导入无注入口）。
  // 临时保护跳过同步计入 transientSkipped（design B §3：临时保护与永久保护的补跑停止形态分口径）。
  assert.match(source, /if \(pendingConverge\.has\(base\)\) \{\n\s+transientSkipped = true;/u, '删除前按当时待收敛登记复查跳过并计入临时保护标记');
  assert.match(source, /if \(!pendingConverge\.has\(base\)\) \{/u, '删除成功后按当时登记复查再移除内存登记');
});

// ── UTF-8 裁剪右侧字节规则（design §8.2 落盘裁剪合同） ───────────────────────────────────

/**
 * 在指定预算下裁剪一条 full 档记录的 prompt 并取回结果。
 * @param {object} t - 测试上下文。
 * @param {string} prompt - 待裁剪原文。
 * @param {number} maxBytes - 单字段字节预算。
 * @returns {{text: string, truncated: boolean}} 裁剪结果。
 */
async function clampOf(t, prompt, maxBytes) {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, capture: 'full', maxBytes });
  await store.record(makeEntry({ prompt }));
  await store.flush();
  const row = store.list('s1')[0];
  return { text: row.prompt, truncated: row.truncated === true };
}

test('UTF-8 裁剪右侧字节规则（design §8.2）：2/3/4 字节完整边界保留、内部退整字符、不产替换字符', async (t) => {
  // 3 字节：预算恰在「中」完整结束处——右侧是下一字符首字节，保留「中」不误退（修正前左侧判定产 U+FFFD）。
  assert.deepEqual(await clampOf(t, '中文', 3), { text: '中', truncated: true });
  // 2 字节：放不下首个 3 字节字符，退到空串、仍置截断。
  assert.deepEqual(await clampOf(t, '中文', 2), { text: '', truncated: true });
  // 4 字节：预算恰在 emoji 完整结束处（右侧是 ASCII）。
  assert.deepEqual(await clampOf(t, '😀x', 4), { text: '😀', truncated: true });
  // 4 字节内部（第二/第三续字节）退空。
  assert.deepEqual(await clampOf(t, '😀', 2), { text: '', truncated: true });
  assert.deepEqual(await clampOf(t, '😀', 3), { text: '', truncated: true });
  // 2 字节字符与 ASCII 混排：切点右侧非后续字节＝完整边界，逐字节判定无特判。
  // 「ab中」占 5 字节：预算 3 时剩余 1 字节放不下「中」——右侧续字节退过首字节得 'ab'。
  assert.deepEqual(await clampOf(t, 'ab中c', 3), { text: 'ab', truncated: true });
  assert.deepEqual(await clampOf(t, 'aé', 1), { text: 'a', truncated: true });
  assert.deepEqual(await clampOf(t, 'éx', 2), { text: 'é', truncated: true });
  // 切点右侧是下一字符首字节＝完整边界：'a中' 恰 4 字节保留，不因前面有多字节字符误退。
  assert.deepEqual(await clampOf(t, 'a中文', 4), { text: 'a中', truncated: true });
});

test('UTF-8 裁剪预算与字节数（design §8.2）：结果不超预算；恰在文本末不置截断；原文原样', async (t) => {
  const near = await clampOf(t, 'é'.repeat(4097), 8192);
  assert.equal(Buffer.byteLength(near.text, 'utf8'), 8192, '修正前 8193（把首字节并入）；恰 8192');
  assert.equal(near.truncated, true);
  const exact = await clampOf(t, 'é'.repeat(4096), 8192);
  assert.deepEqual(exact, { text: 'é'.repeat(4096), truncated: false }, '预算恰等全文走未超分支：原文原样、不置截断');
  const under = await clampOf(t, '中文', 4096);
  assert.deepEqual(under, { text: '中文', truncated: false }, '预算未超：原文原样');
});

// ── 写失败未持久化状态（design §8.3：行级标记 + writeFailed 推导 + 两条消除路径） ───────────

test('写失败行暂存内存窗口并带未持久化标记（design §8.3）：不落盘、审计一行、writeFailed 可推导', async (t) => {
  const dir = makeDir(t);
  mkdirSync(join(dir, 's1.jsonl')); // JSONL 路径被目录占位：appendFile EISDIR。
  const sink = makeSink();
  const store = createTraceStore({ dir, onDegrade: sink.onDegrade });
  assert.equal(await store.record(makeEntry({ approvalId: 'a1' })), false, '写失败不报成功');
  assert.equal(store.writeFailed('s1'), true, '会话级 writeFailed 由窗口内行级标记推导');
  assert.equal(store.list('s1')[0].persisted, false, '写失败行带行级未持久化标记');
  assert.equal(sink.rows.filter((row) => row.degraded === 'file-store-failed').length, 1, '审计一行');
});

test('未持久化标记消除路径一：行滚出窗口（design §8.3）——窗口只留最近 limit 行，失败行滚出即消除', async (t) => {
  const dir = makeDir(t);
  mkdirSync(join(dir, 's1.jsonl'));
  const store = createTraceStore({ dir, maxRecords: 1 }); // 窗口上限 1。
  await store.record(makeEntry({ approvalId: 'a1' }));
  assert.equal(store.writeFailed('s1'), true, '失败行在场时 writeFailed 为真');
  rmSync(join(dir, 's1.jsonl'), { recursive: true, force: true }); // 恢复可写（占位的是目录）。
  await store.record(makeEntry({ approvalId: 'a2', callId: 'c2' }));
  await store.flush();
  assert.equal(store.writeFailed('s1'), false, '成功行顶掉失败行（滚出窗口）即消除——后续写成功本身不消除');
  assert.equal(store.list('s1')[0].approvalId, 'a2', '窗口只留最近一条');
});

test('未持久化标记不再因轮转消除（design B §3「失败行随轮转补写已解除」）：轮转不落盘暂存行、标记保留', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, maxRecords: 2, fileMaxLines: 8 });
  // 先写满 8 行成功（lines=8），再把第 9 行做成写失败（留在窗口尾），第 10 行成功触发轮转。
  for (let i = 1; i <= 8; i += 1) {
    await store.record(makeEntry({ approvalId: `a${i}`, callId: `c${i}` }));
  }
  await store.flush();
  rmSync(join(dir, 's1.jsonl'));
  mkdirSync(join(dir, 's1.jsonl')); // 阻断：第 9 行写失败。
  await store.record(makeEntry({ approvalId: 'a9', callId: 'c9' }));
  assert.equal(store.writeFailed('s1'), true, '失败行仍在窗口');
  rmSync(join(dir, 's1.jsonl'), { recursive: true, force: true }); // 恢复可写（占位的是目录）。
  await store.record(makeEntry({ approvalId: 'a10', callId: 'c10' })); // lines=9 > 8 触发轮转。
  await store.flush();
  // 轮转取磁盘行（design B §3）：暂存行从未落盘、不在磁盘尾部，不随轮转补写；未持久化标记保留，
  // 消除只剩「滚出窗口」一条路径。
  assert.equal(store.writeFailed('s1'), true, '轮转成功不消除未持久化标记（消除只剩滚出窗口）');
  const rows = readLines(join(dir, 's1.jsonl')).map((line) => JSON.parse(line));
  assert.equal(rows.length, 1, '轮转取磁盘行：文件占位期间旧行已失，磁盘事实只有新成功行');
  assert.ok(!rows.some((row) => String(row.reviewId ?? '').includes('a9')), '暂存行不随轮转落盘');
  assert.ok(rows.some((row) => String(row.reviewId ?? '').includes('a10')), '新成功行在场');
  for (const row of rows) {
    assert.ok(!('persisted' in row), 'persisted 是内存态字段，不落盘');
  }
  const windowRows = store.list('s1');
  assert.ok(
    windowRows.some((row) => String(row.reviewId ?? '').includes('a9') && row.persisted === false),
    '暂存行仍在内存窗口并带未持久化标记',
  );
});

test('未持久化状态不跨重启伪造（design §8.3）：新实例内存清零，writeFailed 不带历史提示', async (t) => {
  const dir = makeDir(t);
  mkdirSync(join(dir, 's1.jsonl'));
  const first = createTraceStore({ dir });
  await first.record(makeEntry({ approvalId: 'a1' }));
  assert.equal(first.writeFailed('s1'), true, '原实例在场');
  const second = createTraceStore({ dir });
  assert.equal(second.writeFailed('s1'), false, '重启后状态与记录一并消失，不伪造「曾有记录丢失」');
});

// ── 窗口与磁盘一致性（审查视图读取状态／审查记录存储一致性：独立盲审复现的两处 store 反例）──────────────────
// 共同形态：写失败或读失败之后磁盘又恢复可读。窗口与磁盘不再是同一事实，读路径必须把两边合起来回答。

test('【审查视图读取状态】反例：详情重读文件成功时并入窗口内未持久化的结算行——不报缺失、不报已持久化', async (t) => {
  const dir = makeDir(t);
  // 窗口上限 2，磁盘先有三笔审查行：mixed 的审查行在窗口内，old-a 只在文件里。
  const store = createTraceStore({ dir, maxRecords: 2 });
  for (const id of ['old-a', 'old-b', 'mixed']) {
    assert.equal(await store.record(makeEntry({ approvalId: id, callId: `c-${id}` })), true);
  }
  await store.flush();
  const file = join(dir, 's1.jsonl');
  // 文件被移走、原路径被目录占位：同审批的结算行写失败，只留在内存窗口。
  renameSync(file, `${file}.bak`);
  mkdirSync(file);
  assert.equal(await store.record(makeEntry({ approvalId: 'mixed', callId: 'c-mixed', kind: 'settle', decision: undefined, outcome: 'allowed-once' })), false);
  // 文件恢复可读但不含结算行；文件行数 3 超过读窗，详情走完整文件重读。
  rmSync(file, { recursive: true, force: true });
  renameSync(`${file}.bak`, file);
  await store.flush();
  assert.equal(store.writeFailed('s1'), true);
  assert.equal(store.approval('s1', 'mixed').settle.persisted, false, '对照：窗口内查询带着未持久化的结算行');

  const detail = store.detail('s1', 'mixed');
  assert.equal(detail.status, 'ok');
  assert.equal(detail.pair.review.approvalId, 'mixed');
  assert.equal(detail.pair.settle?.approvalId, 'mixed', '详情并入只在内存的结算行（不再报成缺失）');
  assert.equal(detail.pair.settle.persisted, false, '行级未持久化标记保留（与 approval() 同口径）');

  // 重启对照：新实例只重放磁盘，结算行随内存消失——如实只有审查行，不带未持久化标记；
  // 确认缺失口径不变。
  const restarted = createTraceStore({ dir, maxRecords: 2 });
  const afterRestart = restarted.detail('s1', 'mixed');
  assert.equal(afterRestart.status, 'ok');
  assert.equal(afterRestart.pair.review.approvalId, 'mixed');
  assert.equal(afterRestart.pair.settle, undefined);
  assert.equal(restarted.writeFailed('s1'), false);
  assert.deepEqual(store.detail('s1', 'nope'), { status: 'not-found', pair: null });
});

test('正常重启前后正例：全程落盘的审批在原实例与新实例的列表、详情与配对查询上同形', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, maxRecords: 2 });
  for (const id of ['old-a', 'old-b', 'mixed']) {
    assert.equal(await store.record(makeEntry({ approvalId: id, callId: `c-${id}` })), true);
    assert.equal(
      await store.record(makeEntry({ approvalId: id, callId: `c-${id}`, kind: 'settle', decision: undefined, outcome: 'allowed-once' })),
      true,
    );
  }
  await store.flush();
  const restarted = createTraceStore({ dir, maxRecords: 2 });
  assert.deepEqual(restarted.list('s1'), store.list('s1'));
  for (const id of ['old-a', 'old-b', 'mixed']) {
    const before = store.detail('s1', id);
    assert.equal(before.status, 'ok');
    assert.ok(!('persisted' in before.pair.review) && !('persisted' in before.pair.settle), '落盘行不带内存态标记');
    assert.deepEqual(restarted.detail('s1', id), before);
    assert.deepEqual(restarted.approval('s1', id), store.approval('s1', id));
  }
  assert.deepEqual([store.degraded('s1'), restarted.degraded('s1')], [false, false]);
  assert.deepEqual([store.writeFailed('s1'), restarted.writeFailed('s1')], [false, false]);
});

test('【审查视图读取状态】同类：审查行写失败只在内存、结算行随后落盘——详情同样并入内存中的审查行', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, maxRecords: 2 });
  for (const id of ['old-a', 'old-b']) {
    assert.equal(await store.record(makeEntry({ sessionId: 's2', approvalId: id, callId: `c-${id}` })), true);
  }
  await store.flush();
  const file = join(dir, 's2.jsonl');
  renameSync(file, `${file}.bak`);
  mkdirSync(file);
  assert.equal(await store.record(makeEntry({ sessionId: 's2', approvalId: 'rev', callId: 'c-rev' })), false, '审查行写失败');
  rmSync(file, { recursive: true, force: true });
  renameSync(`${file}.bak`, file);
  assert.equal(
    await store.record(makeEntry({ sessionId: 's2', approvalId: 'rev', callId: 'c-rev', kind: 'settle', decision: undefined, outcome: 'allowed-once' })),
    true,
    '结算行落盘',
  );
  await store.flush();
  const detail = store.detail('s2', 'rev');
  assert.equal(detail.status, 'ok');
  assert.equal(detail.pair.settle.approvalId, 'rev', '磁盘行在场');
  assert.equal(detail.pair.review?.approvalId, 'rev', '详情并入只在内存的审查行');
  assert.equal(detail.pair.review.persisted, false);
});

test('【审查记录存储一致性】反例：首次读失败不锁死——磁盘恢复后复核读取重建窗口并解除降级；仍失败维持降级且不重复审计', async (t) => {
  const dir = makeDir(t);
  const sink = makeSink();
  const store = createTraceStore({ dir, onDegrade: sink.onDegrade });
  const file = join(dir, 's2.jsonl');
  // JSONL 路径被目录占位：首次 list 读失败（EISDIR，非 ENOENT）。
  mkdirSync(file);
  assert.deepEqual(store.list('s2'), []);
  assert.equal(store.degraded('s2'), true);
  assert.equal(store.detail('s2', 'recovered').status, 'failed');
  assert.equal(sink.rows.filter((row) => row.degraded === 'read-failed').length, 1, '首次失败审计一行');
  // 仍不可读：每次查询复核一次，降级与原因维持，同一原因不重复审计。
  assert.deepEqual(store.list('s2'), []);
  assert.equal(store.detail('s2', 'recovered').status, 'failed');
  assert.equal(store.degraded('s2'), true);
  assert.equal(sink.rows.filter((row) => row.degraded === 'read-failed').length, 1, '原因未变不重复审计');
  // 磁盘恢复且已有可读行（另一实例写入）。
  rmSync(file, { recursive: true, force: true });
  const writer = createTraceStore({ dir });
  assert.equal(await writer.record(makeEntry({ sessionId: 's2', approvalId: 'recovered', callId: 'c-rec' })), true);
  await writer.flush();
  // 复核读取成功：详情、列表与降级标记都回到磁盘事实。
  assert.equal(store.detail('s2', 'recovered').status, 'ok');
  assert.equal(store.approval('s2', 'recovered').review.approvalId, 'recovered');
  assert.equal(store.degraded('s2'), false);
  assert.deepEqual(store.list('s2').map((row) => row.approvalId), ['recovered']);
  assert.equal(sink.rows.filter((row) => row.degraded === 'read-failed').length, 1, '恢复不产生审计行');
  // 重启对照：新实例读同一文件得到相同窗口；去重集合随重建恢复，同 reviewId 不重复追加。
  assert.deepEqual(createTraceStore({ dir }).list('s2'), store.list('s2'));
  assert.equal(await store.record(makeEntry({ sessionId: 's2', approvalId: 'recovered', callId: 'c-rec' })), false, '恢复后按磁盘现存行去重');
  assert.equal(readLines(file).length, 1);
});

test('【审查记录存储一致性】同类：读失败降级期间写失败的暂存行在复核重建窗口后仍在场；文件已不在则回到「没有历史」', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  const gone = join(dir, 's3.jsonl');
  mkdirSync(gone);
  assert.deepEqual(store.list('s3'), []);
  assert.equal(await store.record(makeEntry({ sessionId: 's3', approvalId: 'staged', callId: 'c-staged' })), false, '路径仍被占位，追加失败');
  await store.flush();
  assert.equal(store.writeFailed('s3'), true);
  rmSync(gone, { recursive: true, force: true });
  // 文件已不在：没有历史（合法），读失败降级解除，暂存行仍在内存窗口。
  assert.deepEqual(store.list('s3').map((row) => row.approvalId), ['staged']);
  assert.equal(store.degraded('s3'), false);
  assert.equal(store.list('s3')[0].persisted, false);
  assert.equal(store.detail('s3', 'staged').pair.review.persisted, false);

  // 路径恢复为可读文件且已有另一实例写入的行：复核重建窗口＝磁盘行＋暂存行。
  const file = join(dir, 's4.jsonl');
  mkdirSync(file);
  assert.equal(await store.record(makeEntry({ sessionId: 's4', approvalId: 'staged', callId: 'c-staged' })), false);
  await store.flush();
  rmSync(file, { recursive: true, force: true });
  const writer = createTraceStore({ dir });
  assert.equal(await writer.record(makeEntry({ sessionId: 's4', approvalId: 'kept', callId: 'c-kept' })), true);
  await writer.flush();
  assert.deepEqual(store.list('s4').map((row) => row.approvalId), ['kept', 'staged']);
  assert.equal(store.degraded('s4'), false);
  assert.equal(store.writeFailed('s4'), true, '暂存行的未持久化状态不因复核重建消失');
  assert.equal(readLines(file).length, 1, '暂存行不落盘');
  assert.equal(store.detail('s4', 'kept').status, 'ok');
  assert.equal(store.detail('s4', 'staged').pair.review.persisted, false);
});

test('【审查记录存储一致性】复核口径：失败原因变化才再审计；复核读到末行撕裂转入撕裂口径（仍只在整文件重写后解除）', async (t) => {
  const dir = makeDir(t);
  const sink = makeSink();
  const store = createTraceStore({ dir, onDegrade: sink.onDegrade, fileMaxLines: 205 });
  const file = join(dir, 's5.jsonl');
  mkdirSync(file);
  assert.deepEqual(store.list('s5'), []);
  // 路径换成末行撕裂的文件：复核读成功，降级转入撕裂口径——新原因审计一行。
  rmSync(file, { recursive: true, force: true });
  writeFileSync(
    file,
    `${JSON.stringify({ reviewId: 's5:c1:review:ok', kind: 'review', approvalId: 'ok', callId: 'c1' })}\n{"reviewId":"s5:c1:review:torn","decis`,
    'utf8',
  );
  assert.deepEqual(store.list('s5').map((row) => row.approvalId), ['ok']);
  assert.equal(store.degraded('s5'), true, '末行撕裂仍降级');
  assert.deepEqual(sink.rows.map((row) => row.degraded), ['read-failed', 'torn-line']);
  // 撕裂口径不走复核：补分隔追加后降级维持，直到整文件重写成功。
  assert.equal(await store.record(makeEntry({ sessionId: 's5', approvalId: 'a1' })), true);
  await store.flush();
  assert.equal(store.degraded('s5'), true, '追加时补分隔不清降级标记（既有口径不变）');
  for (let i = 2; i <= 205; i += 1) await store.record(makeEntry({ sessionId: 's5', approvalId: `a${i}` }));
  await store.flush();
  assert.equal(store.degraded('s5'), false, '整文件重写成功后解除');
});

test('会话键根内约束：穿越与越根形态在读取与写入两个方向均被拒（根内约束）', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  const evil = [
    '../evil',
    '..\\evil',
    'a/../b',
    'sub/x',
    '/abs',
    'C:\\x',
    'C:x',
    '\\\\srv\\share\\x',
    'x:y',
    '.',
    '..',
    'nul\u0000',
    'session-../escape',
    ' session-..\\escape ',
  ];
  for (const id of evil) {
    assert.equal(await store.record(makeEntry({ sessionId: id })), false, `record 拒绝 ${JSON.stringify(id)}`);
    assert.deepEqual(store.list(id), [], `list 按无数据 ${JSON.stringify(id)}`);
    assert.equal(store.approval(id, 'a1'), null, `approval 按无数据 ${JSON.stringify(id)}`);
    assert.equal(store.degraded(id), false, `degraded 不受影响 ${JSON.stringify(id)}`);
    assert.equal(store.writeFailed(id), false, `writeFailed 不受影响 ${JSON.stringify(id)}`);
  }
  await store.flush();
  assert.deepEqual(readdirSync(dir), [], '根内外都没有产生任何文件');
});

test('根内约束换配置根后仍成立；正常键（含 session- 前缀归一）不受影响', async (t) => {
  const dir1 = makeDir(t);
  const dir2 = makeDir(t);
  for (const dir of [dir1, dir2]) {
    const store = createTraceStore({ dir });
    assert.equal(await store.record(makeEntry({ sessionId: '../escape' })), false);
    assert.equal(await store.record(makeEntry({ sessionId: 'session-..\\escape' })), false);
    await store.flush();
    assert.deepEqual(readdirSync(dir), [], `根 ${dir} 无文件`);
  }
  const store = createTraceStore({ dir: dir1 });
  const uuid = '0e2f6a1e-1111-4222-8333-444455556666';
  assert.equal(await store.record(makeEntry({ sessionId: `session-${uuid}` })), true, '正常键可写');
  await store.flush();
  assert.equal(store.list(uuid).length, 1, '带前缀与不带前缀归一到同一文件');
  assert.ok(existsSync(join(dir1, `${uuid}.jsonl`)), '文件落在配置根内');
});

// ── 跨代唯一存储租约（design §5.1.1/§8.3）────────────────────────────────────

test('【审查记录存储一致性】锚内新增中间目录：待定登记→首写前建中间目录→record 照常落盘且新实例可回读', async (t) => {
  // 复刻验收实例交错：启动期取租约时 `$HOME\approve-for-me\reviews` 均不存在（待定占用，
  // 锚=parent），首写前 session-store 先建了中间目录 `approve-for-me`——旧判据要求重解析的
  // 最近祖先身份与登记锚完全相等，此刻变成 `approve-for-me` 而被误拒（AFM_ROOT_UNVERIFIED），
  // reviews 永不创建、记录全部走内存回退（persisted=false、重启即丢）。
  // 本例只测中间目录创建交错；已存在的父目录先取物理路径，不混入临时目录的短名或链接别名。
  const parent = realpathSync.native(makeDir(t));
  const root = join(parent, 'approve-for-me', 'reviews');
  const registry = processRegistry();
  const domain = createDomain({ registry, hostRoot: { traceLeaseHost: 91 }, serviceKey: {}, hasApprovalService: false });
  domain.mount({});
  const acquired = domain.acquireTraceStore({
    root,
    factory: () => createTraceStore({ dir: root, capture: 'summary' }),
  });
  assert.equal(acquired.ok, true, '前置：待定占用登记成功（reviews 尚不存在）');
  // 交错：首写前第三方（session-store 的 mkdirSync）创建了中间目录 approve-for-me。
  mkdirSync(join(parent, 'approve-for-me'), { recursive: true });
  assert.equal(existsSync(root), false, '前置：reviews 仍未创建（首写触发 ensureDir）');
  // 首写：锚完好＋精确位置 → 授权建根、真实落盘（不再 AFM_ROOT_UNVERIFIED 内存回退）。
  assert.equal(await acquired.store.record(makeEntry({ approvalId: 'a1' })), true, '交错后首写仍真实落盘');
  await acquired.store.flush();
  assert.equal(existsSync(join(root, 's1.jsonl')), true, 'reviews 目录已建且 jsonl 在盘');
  assert.equal(acquired.store.list('s1')[0]?.persisted !== false, true, '行级不落未持久化标记');
  // 重启语义＝新实例重放 JSONL：另起 createTraceStore 指向同一目录能读回该行。
  const restarted = createTraceStore({ dir: root, capture: 'summary' });
  assert.equal(restarted.list('s1').length, 1, '重启（新实例）读回首写记录');
  assert.equal(restarted.list('s1')[0]?.approvalId, 'a1');
  await domain.stop('disabled');
});

test('【审查记录存储一致性】反例：登记锚被整只替换仍拒（修复不放松原祖锚核验）', async (t) => {
  const parent = makeDir(t);
  const root = join(parent, 'mid', 'reviews');
  const registry = processRegistry();
  const domain = createDomain({ registry, hostRoot: { traceLeaseHost: 92 }, serviceKey: {}, hasApprovalService: false });
  domain.mount({});
  const acquired = domain.acquireTraceStore({
    root,
    factory: () => createTraceStore({ dir: root, capture: 'summary' }),
  });
  assert.equal(acquired.ok, true, '前置：锚=parent 的待定占用');
  // 锚整只替换：删掉 parent 重建同名目录（新 dev/ino）——同路径新树不属于本租约。
  rmSync(parent, { recursive: true, force: true });
  mkdirSync(parent, { recursive: true });
  assert.equal(await acquired.store.record(makeEntry({ approvalId: 'a1' })), false, '锚被替换后首写仍拒绝（不越根 mkdir）');
  assert.equal(existsSync(root), false, '被拒路径不产生任何目录');
  await domain.stop('disabled');
});

test('跨代存储租约：同域全代次同一实例（窗口／写队列不按代次复制）；跨域同根不开第二写者', async (t) => {
  const dir = makeDir(t);
  const registry = processRegistry();
  const domain = createDomain({ registry, hostRoot: { traceLeaseHost: 1 }, serviceKey: {}, hasApprovalService: false });
  const gen1 = domain.mount({});
  const acquired1 = domain.acquireTraceStore({
    root: dir,
    factory: () => createTraceStore({ dir, capture: 'summary' }),
  });
  assert.equal(acquired1.ok, true);
  assert.equal(await acquired1.store.record(makeEntry({ approvalId: 'a1' })), true);
  await acquired1.store.flush();
  // 重建后的第二代次：取得同一实例，不复制窗口／写队列，也不再新建写者。
  gen1.retire();
  domain.mount({});
  const acquired2 = domain.acquireTraceStore({
    root: dir,
    factory: () => {
      throw new Error('同域不得新建第二写者');
    },
  });
  assert.equal(acquired2.ok, true);
  assert.equal(acquired2.store, acquired1.store);
  assert.equal(acquired2.store.list('s1').length, 1, '第一代的写入对第二代可见（同一实例同一窗口）');
  // 另一审批域指向同一存储根：storage-owner-conflict——不打开写者、不混读旧域记录、不伪称已保存。
  const other = createDomain({ registry, hostRoot: { traceLeaseHost: 2 }, serviceKey: {}, hasApprovalService: false });
  const conflicted = other.acquireTraceStore({ root: dir, factory: () => createTraceStore({ dir }) });
  assert.equal(conflicted.ok, false);
  assert.equal(conflicted.reason, 'storage-owner-conflict');
  assert.equal(await conflicted.store.record(makeEntry({ approvalId: 'a2' })), false, '降级替身不落盘');
  assert.deepEqual(conflicted.store.list('s1'), [], '不混读旧域记录');
  assert.equal(readLines(join(dir, 's1.jsonl')).length, 1, '磁盘上仍只有第一域的写入');
  // 真实停止收尾：安全 flush 后注销存储根登记，重新可用。
  await domain.stop('disabled');
  assert.equal(registry.byStorageRoot.has(dir), false, '清理完成才删除存储登记');
  const reacquired = other.acquireTraceStore({ root: dir, factory: () => createTraceStore({ dir }) });
  assert.equal(reacquired.ok, true, '旧所有者退净后同一存储根可被新域接管');
  await other.stop('disabled');
});

/** 等一次宏任务，让协调域的异步收尾推进。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('真实存储屏障接入根切换：旧根写失败留下的未持久化行阻断切换（不注销、不恢复发放）；故障消除后换根申请重试完成切换', async (t) => {
  const parent = makeDir(t);
  const rootA = join(parent, 'reviews-a');
  const rootB = join(parent, 'reviews-b');
  mkdirSync(rootA, { recursive: true });
  // 旧根上 s1 的文件位置被目录占位：写失败，记录只在内存（窗口上限 1）。
  mkdirSync(join(rootA, 's1.jsonl'));
  const registry = processRegistry();
  const domain = createDomain({ registry, hostRoot: { traceLeaseHost: 7 }, serviceKey: {}, hasApprovalService: false });
  const gen1 = domain.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
  gen1.commit();
  const leaseA = domain.acquireTraceStore({
    root: rootA,
    factory: () => createTraceStore({ dir: rootA, maxRecords: 1 }),
  });
  assert.equal(leaseA.ok, true);
  gen1.attachTraceLease(leaseA.lease);
  const request = domain.registerRequest({ requestId: 'r-old', generation: gen1.token });
  assert.equal(await leaseA.store.record(makeEntry({ approvalId: 'a1' })), false, '旧根写失败（不抛、返回 false）');
  assert.deepEqual(await leaseA.store.flush(), { ok: false, reason: 'unpersisted-records', unpersisted: 1, sessions: 1 });
  const factoryB = () => createTraceStore({ dir: rootB });
  assert.equal(domain.acquireTraceStore({ root: rootB, factory: factoryB }).reason, 'storage-root-changed');
  gen1.retire();
  const gen2 = domain.mount({ readConcurrency: () => ({ max: 1 }), breaker: {} });
  gen2.commit();
  // 旧根排空 → 收尾 flush：真实屏障未过（旧实现只等落定即注销并恢复发放）。
  request.finish();
  await tick();
  await tick();
  assert.equal(registry.byStorageRoot.has(rootA), true, '屏障未过：旧根不注销');
  assert.equal(domain.status().storageRoot, rootA);
  assert.equal(domain.status().issuing, 'storage-root-changed', '不恢复发放');
  assert.equal(domain.status().rootSwitchFault, 'unpersisted-records');
  assert.deepEqual(await gen2.facade.run({ sessionId: 's2', callId: 'c2' }, async () => 'ran'), {
    ok: false,
    reason: 'storage-root-changed',
  });
  // 故障消除：障碍解除后对旧根实例的一次成功写入把失败行滚出窗口（旧根实例仍由域持有，可写）。
  rmdirSync(join(rootA, 's1.jsonl'));
  assert.equal(await leaseA.store.record(makeEntry({ approvalId: 'a2' })), true);
  assert.deepEqual(await leaseA.store.flush(), { ok: true, unpersisted: 0, sessions: 0 });
  // 新代的换根申请再次到达：旧根已无租约，申请直接重试收尾 → 屏障通过 → 注销 → 提交新根 → 恢复发放。
  assert.equal(domain.acquireTraceStore({ root: rootB, factory: factoryB }).reason, 'storage-root-changed');
  await tick();
  await tick();
  assert.equal(registry.byStorageRoot.has(rootA), false, '屏障通过：旧根注销');
  assert.equal(domain.status().storageRoot, rootB, '新根租约已提交');
  assert.equal(domain.status().issuing, 'open', '新根提交后恢复发放');
  assert.equal(domain.status().rootSwitchFault, undefined);
  await domain.stop('disabled');
});

test('写入屏障版本 barrierVersion：每发起一次写入递增、不回退；flush 与读取不改变它（协调器收尾据以识别 flush 等待期间新发起的写入）', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  assert.equal(store.barrierVersion(), 0, '新建实例尚无写入');
  assert.equal(await store.record(makeEntry({ approvalId: 'a1' })), true);
  assert.equal(store.barrierVersion(), 1, '发起写入即递增');
  await store.flush();
  assert.equal(store.barrierVersion(), 1, 'flush 只等待落定，不递增');
  store.list('s1');
  store.approval('s1', 'a1');
  assert.equal(store.barrierVersion(), 1, '读取不递增');
  // 重复记录与非法参数都算「发起」：重复的拒绝发生在串行任务体内，发起时已计入；多计只会
  // 让收尾多一次保守的重新 flush，少计才会让未被屏障覆盖的写入漏过。
  assert.equal(await store.record(makeEntry({ approvalId: 'a1' })), false, '重复记录不追加');
  assert.equal(store.barrierVersion(), 2, '重复记录的发起同样计入');
  assert.equal(await store.record({}), false, '缺 sessionId 不发起写入');
  assert.equal(store.barrierVersion(), 2, '参数非法在发起前拒绝，不计入');
  assert.equal(await store.record(makeEntry({ approvalId: 'a2' })), true);
  assert.equal(store.barrierVersion(), 3);
});

// ── 跨代脱敏读取器换发（design §8.3「记录出口按消费时点生效清单脱敏」）────────────

/**
 * 组装 provider 直测的配置替身：`capture=full` 让详情字段必经脱敏读取器。
 * @param {readonly string[]} redactPatterns - 生效脱敏清单（正则源串）。
 * @returns {object} current() 返回的生效配置形状。
 */
function traceConfigWith(redactPatterns) {
  return {
    ui: { trace: { capture: 'full', maxRecords: 50, maxBytes: 4096 } },
    context: { redactPatterns },
    reviewer: { toolTimeoutMs: 5000 },
  };
}

/**
 * 覆写 process.env.DSH_HOME 指向测试临时目录（provider 的存储根经 reviewsDir() 现读该值），
 * 用例结束恢复原值。
 * @param {object} t - `node:test` 上下文。
 * @param {string} dir - 临时目录。
 * @returns {void}
 */
function useTempDshHome(t, dir) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  });
}

test('跨代脱敏读取器：新代经复用重配按新代清单脱敏；旧代迟到的签名变更不覆盖；复用不新建、不双写、不丢记录', async (t) => {
  const plugin = await loadPlugin();
  if (plugin === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  if (typeof plugin.createTraceStoreProvider !== 'function') {
    // 记录 provider 是 W7 的接线面；新 index 重建期尚未恢复该导出。跳过而不是删除用例：
    // 恢复接线后本条自动执行，继续守住「记录出口按消费时点清单脱敏」的用户结果。
    t.skip('记录 provider 接线待 W7 集成（新 index 尚未导出 createTraceStoreProvider）');
    return;
  }
  const dir = makeDir(t);
  useTempDshHome(t, dir);
  const registry = processRegistry();
  const domain = createDomain({ registry, hostRoot: { traceLeaseHost: 3 }, serviceKey: {}, hasApprovalService: false });
  const sink = makeSink();
  const audit = (fields) => sink.onDegrade(fields);
  // 两代不同清单：第一代只遮 APPLE、第二代只遮 BANANA——记录导出按哪代清单可辨。
  const cfgApple = traceConfigWith(['APPLE']);
  const cfgBanana = traceConfigWith(['BANANA']);
  let cfg1 = cfgApple;

  // 第一代：创建共享实例并按第一代清单脱敏落盘。
  const gen1 = domain.mount({ readConfig: () => cfg1 });
  assert.equal(gen1.ok, true);
  assert.equal(gen1.commit().ok, true);
  const provider1 = plugin.createTraceStoreProvider(domain, gen1, () => cfg1, audit);
  const store1 = provider1();
  await store1.record(makeEntry({
    approvalId: 'a1',
    prompt: 'p1 APPLE BANANA',
    input: undefined,
    reasoning: undefined,
    output: undefined,
  }));
  await store1.flush();

  // 第二代（复用分支）：同一实例，重配换发第二代读取器；第一代记录仍在窗口。
  gen1.retire();
  const gen2 = domain.mount({ readConfig: () => cfgBanana });
  assert.equal(gen2.ok, true);
  assert.equal(gen2.commit().ok, true);
  const provider2 = plugin.createTraceStoreProvider(domain, gen2, () => cfgBanana, audit);
  const store2 = provider2();
  assert.equal(store2, store1, '跨代复用不新建 store（同一实例）');
  await store2.record(makeEntry({
    approvalId: 'a2',
    prompt: 'p2 APPLE BANANA',
    input: undefined,
    reasoning: undefined,
    output: undefined,
  }));
  await store2.flush();
  const rows = store2.list('s1');
  assert.equal(rows.length, 2, '复用不丢记录：两代写入都在窗口');
  assert.equal(rows[0].prompt, 'p1 [redacted] BANANA', '第一代记录按第一代清单');
  assert.equal(rows[1].prompt, 'p2 APPLE [redacted]', '新代记录按新代清单（复用重配换发生效）');

  // 旧代 provider 迟到的签名变更（maxRecords 变化）：isCurrent 守卫拦下重配，
  // 不以旧代读取器覆盖新代——后续写入仍按新代清单脱敏。
  cfg1 = { ...cfgApple, ui: { trace: { capture: 'full', maxRecords: 60, maxBytes: 4096 } } };
  const lateStore = provider1();
  assert.equal(lateStore, store1, '旧代 provider 取同一实例（不新建）');
  await lateStore.record(makeEntry({
    approvalId: 'a3',
    prompt: 'p3 APPLE BANANA',
    input: undefined,
    reasoning: undefined,
    output: undefined,
  }));
  await lateStore.flush();
  const rowsLate = lateStore.list('s1');
  assert.equal(rowsLate.length, 3, '三代记录连续累加');
  assert.equal(
    rowsLate[2].prompt,
    'p3 APPLE [redacted]',
    '旧代迟到不覆盖新代清单（守卫生效时仍按新代脱敏；若按旧代则为 p3 [redacted] BANANA）',
  );
  assert.equal(
    readLines(join(dir, 'approve-for-me', 'reviews', 's1.jsonl')).length,
    3,
    '磁盘三行＝三次追加，复用不双写',
  );
  await domain.stop('disabled');
});

test('旧代 provider 首调迟到（复用分支 isCurrent 守卫）：实例已属新代时不以旧代读取器覆盖', async (t) => {
  const plugin = await loadPlugin();
  if (plugin === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  if (typeof plugin.createTraceStoreProvider !== 'function') {
    // 记录 provider 是 W7 的接线面；新 index 重建期尚未恢复该导出。跳过而不是删除用例：
    // 恢复接线后本条自动执行，继续守住「记录出口按消费时点清单脱敏」的用户结果。
    t.skip('记录 provider 接线待 W7 集成（新 index 尚未导出 createTraceStoreProvider）');
    return;
  }
  const dir = makeDir(t);
  useTempDshHome(t, dir);
  const registry = processRegistry();
  const domain = createDomain({ registry, hostRoot: { traceLeaseHost: 4 }, serviceKey: {}, hasApprovalService: false });
  const sink = makeSink();
  const audit = (fields) => sink.onDegrade(fields);
  const cfgOld = traceConfigWith(['APPLE']);
  const cfgNew = traceConfigWith(['BANANA']);

  // 旧代挂载后从未取过实例即退役；新代先创建共享实例，旧代 provider 此后才首调——
  // 复用分支的重配同样被 isCurrent 守卫拦下。
  const genOld = domain.mount({ readConfig: () => cfgOld });
  assert.equal(genOld.ok, true);
  const providerOld = plugin.createTraceStoreProvider(domain, genOld, () => cfgOld, audit);
  genOld.retire();
  const genNew = domain.mount({ readConfig: () => cfgNew });
  assert.equal(genNew.ok, true);
  assert.equal(genNew.commit().ok, true);
  const providerNew = plugin.createTraceStoreProvider(domain, genNew, () => cfgNew, audit);
  const storeNew = providerNew();
  const storeOldLate = providerOld();
  assert.equal(storeOldLate, storeNew, '旧代首调取得复用实例（不新建）');
  await storeOldLate.record(makeEntry({
    approvalId: 'a1',
    prompt: 'w APPLE BANANA',
    input: undefined,
    reasoning: undefined,
    output: undefined,
  }));
  await storeOldLate.flush();
  const [row] = storeNew.list('s1');
  assert.equal(
    row.prompt,
    'w APPLE [redacted]',
    '旧代首调不覆盖新代清单（守卫生效时按新代脱敏；若按旧代则为 w [redacted] BANANA）',
  );
  await domain.stop('disabled');
});

test('跨代脱敏读取器经协调域消费：新代挂载未激活时，旧代迟到写入按新代清单脱敏', async (t) => {
  const plugin = await loadPlugin();
  if (plugin === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  if (typeof plugin.createTraceStoreProvider !== 'function') {
    // 记录 provider 是 W7 的接线面；新 index 重建期尚未恢复该导出。跳过而不是删除用例：
    // 恢复接线后本条自动执行，继续守住「记录出口按消费时点清单脱敏」的用户结果。
    t.skip('记录 provider 接线待 W7 集成（新 index 尚未导出 createTraceStoreProvider）');
    return;
  }
  const dir = makeDir(t);
  useTempDshHome(t, dir);
  const registry = processRegistry();
  const domain = createDomain({ registry, hostRoot: { traceLeaseHost: 5 }, serviceKey: {}, hasApprovalService: false });
  const sink = makeSink();
  const audit = (fields) => sink.onDegrade(fields);
  const cfgOld = traceConfigWith(['APPLE']);
  const cfgNew = traceConfigWith(['BANANA']);

  // 第一代创建共享实例（清单 APPLE）后退役；第二代挂载 commit（成为当前所有者、经域登记
  // 新清单读取器）但其 provider 从未调用——惰性首调未发生。旧代在飞请求的迟到落盘经域按
  // 当前所有者清单脱敏，不按实例创建时残留的旧代清单（核心形态）。
  const genOld = domain.mount({ readConfig: () => cfgOld });
  assert.equal(genOld.ok, true);
  assert.equal(genOld.commit().ok, true);
  const providerOld = plugin.createTraceStoreProvider(domain, genOld, () => cfgOld, audit);
  const store = providerOld();
  genOld.retire();
  const genNew = domain.mount({ readConfig: () => cfgNew });
  assert.equal(genNew.ok, true);
  assert.equal(genNew.commit().ok, true);
  plugin.createTraceStoreProvider(domain, genNew, () => cfgNew, audit); // 创建但不调用，保持未激活
  await store.record(makeEntry({
    approvalId: 'a1',
    prompt: 'late APPLE BANANA',
    input: undefined,
    reasoning: undefined,
    output: undefined,
  }));
  await store.flush();
  const [row] = store.list('s1');
  assert.equal(
    row.prompt,
    'late APPLE [redacted]',
    '新代未激活时旧代迟到写入按新代清单（修复前按实例创建时旧代清单则为 late [redacted] BANANA）',
  );
  await domain.stop('disabled');
});

test('跨代脱敏读取器经协调域消费：旧代读取器抛错不回退固定默认清单；当前所有者读取器抛错才按默认占位', async (t) => {
  const plugin = await loadPlugin();
  if (plugin === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  if (typeof plugin.createTraceStoreProvider !== 'function') {
    // 记录 provider 是 W7 的接线面；新 index 重建期尚未恢复该导出。跳过而不是删除用例：
    // 恢复接线后本条自动执行，继续守住「记录出口按消费时点清单脱敏」的用户结果。
    t.skip('记录 provider 接线待 W7 集成（新 index 尚未导出 createTraceStoreProvider）');
    return;
  }
  const dir = makeDir(t);
  useTempDshHome(t, dir);
  const registry = processRegistry();
  const domain = createDomain({ registry, hostRoot: { traceLeaseHost: 6 }, serviceKey: {}, hasApprovalService: false });
  const sink = makeSink();
  const audit = (fields) => sink.onDegrade(fields);
  const cfgNew = traceConfigWith(['BANANA']);

  // 场景一：第一代（当前所有者）的 readConfig 抛错——域读取器整体不可用，按固定默认清单
  // 占位（password 模式命中），这是唯一保留的默认回退形态。provider 的 current 参数只供
  // 签名读取（capture 档），与域清单读取分离。
  const cfgFull = traceConfigWith(['APPLE']);
  const genBroken = domain.mount({
    readConfig: () => { throw new Error('ctx torn down'); },
  });
  assert.equal(genBroken.ok, true);
  assert.equal(genBroken.commit().ok, true);
  const providerBroken = plugin.createTraceStoreProvider(domain, genBroken, () => cfgFull, audit);
  const store = providerBroken();
  await store.record(makeEntry({
    approvalId: 'a1',
    prompt: 'password=Keep APPLE',
    input: undefined,
    reasoning: undefined,
    output: undefined,
  }));
  await store.flush();
  const [rowOne] = store.list('s1');
  assert.equal(
    rowOne.prompt,
    '[redacted] APPLE',
    '当前所有者读取器抛错＝域读取器整体不可用，按默认清单占位（password 模式连键遮蔽）',
  );

  // 场景二：换所有者后清单恢复按新所有者读取（旧代读取器抛错与否不再影响消费面）。
  genBroken.retire();
  const genNew = domain.mount({ readConfig: () => cfgNew });
  assert.equal(genNew.ok, true);
  assert.equal(genNew.commit().ok, true);
  await store.record(makeEntry({
    approvalId: 'a2',
    prompt: 'password=Keep BANANA',
    input: undefined,
    reasoning: undefined,
    output: undefined,
  }));
  await store.flush();
  const rows = store.list('s1');
  assert.equal(
    rows[1].prompt,
    'password=Keep [redacted]',
    '新所有者在场后按其清单脱敏（默认清单的 password 模式不再介入）',
  );
  await domain.stop('disabled');
});

test('根切换收尾代为提交的新根：新代 provider 认领（adopted）时补发启动就绪复查；恢复发放时域已持有新根', async (t) => {
  const plugin = await loadPlugin();
  if (plugin === undefined) {
    t.skip('宿主包不可解析（离线环境）');
    return;
  }
  if (typeof plugin.createTraceStoreProvider !== 'function') {
    // 记录 provider 是 W7 的接线面；新 index 重建期尚未恢复该导出。跳过而不是删除用例：
    // 恢复接线后本条自动执行，继续守住「记录出口按消费时点清单脱敏」的用户结果。
    t.skip('记录 provider 接线待 W7 集成（新 index 尚未导出 createTraceStoreProvider）');
    return;
  }
  const homeA = makeDir(t);
  const homeB = makeDir(t);
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = homeA;
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  });
  // 新根预置两个已关闭会话的历史文件，保留上限 1：启动就绪复查应删掉最旧的 a。
  const reviewsB = join(homeB, 'approve-for-me', 'reviews');
  mkdirSync(reviewsB, { recursive: true });
  const base = Date.now() - 100000;
  for (const [key, offset] of [['a', 0], ['b', 1000]]) {
    const file = join(reviewsB, `${key}.jsonl`);
    writeFileSync(file, `{"reviewId":"${key}:old"}\n`, 'utf8');
    const stamp = new Date(base + offset);
    utimesSync(file, stamp, stamp);
  }
  const cfg = {
    ui: { trace: { capture: 'summary', maxRecords: 50, diskKeepSessions: 1 } },
    context: { redactPatterns: ['APPLE'] },
    reviewer: { toolTimeoutMs: 5000 },
  };
  const registry = processRegistry();
  const domain = createDomain({ registry, hostRoot: { traceLeaseHost: 8 }, serviceKey: {}, hasApprovalService: false });
  const sink = makeSink();
  const gen1 = domain.mount({ readConfig: () => cfg });
  assert.equal(gen1.commit().ok, true);
  const provider1 = plugin.createTraceStoreProvider(domain, gen1, () => cfg, sink.onDegrade, () => []);
  assert.equal(await provider1().record(makeEntry({ approvalId: 'a1' })), true);
  // DSH_HOME 切到新根并重建到第二代：新代 provider 命中根变更（旧根租约仍由 gen1 持有）。
  process.env.DSH_HOME = homeB;
  gen1.retire();
  const gen2 = domain.mount({ readConfig: () => cfg });
  assert.equal(gen2.commit().ok, true);
  const provider2 = plugin.createTraceStoreProvider(domain, gen2, () => cfg, sink.onDegrade, () => []);
  const dead = provider2();
  assert.equal(dead.conflict, true, '旧根未释放：新代只得替身');
  assert.equal(domain.status().issuing, 'storage-root-changed');
  assert.deepEqual(readdirSync(reviewsB).sort(), ['a.jsonl', 'b.jsonl'], '新根尚未打开写者');
  // 旧根租约随 gen1 退役释放 → 收尾：屏障通过 → 注销 → 代为提交新根 → 恢复发放。
  await tick();
  await tick();
  assert.equal(domain.status().issuing, 'open', '新根租约提交后恢复发放');
  assert.equal(domain.status().storageRoot, reviewsB, '恢复发放时域已持有新根');
  assert.deepEqual(readdirSync(reviewsB).sort(), ['a.jsonl', 'b.jsonl'], '代为提交不打开写者之外的动作');
  // 新代申请认领已提交的登记：同一实例，并补发启动就绪复查（新根按保留上限收敛）。
  const store2 = provider2();
  assert.equal(store2.conflict, undefined, '认领后得到真写者');
  await store2.flush();
  assert.deepEqual(readdirSync(reviewsB).sort(), ['b.jsonl'], '认领补发启动就绪复查：删最旧的 a');
  assert.equal(await store2.record(makeEntry({ approvalId: 'b1' })), true, '认领后新根可写');
  await store2.flush();
  assert.equal(domain.status().storageLeases, 1);
  await domain.stop('disabled');
});

// ── design B §3「独立读窗与磁盘保留」／§9「磁盘独立性及容量」 ────────────────────────────

test('两读窗同磁盘配置：同一追加序列分别触发两次轮转，逐次 JSONL 内容一致（design B §9）', async (t) => {
  const runSequence = async (windowSize, hotSwap) => {
    const dir = makeDir(t);
    // 确定时间源：recordedAt 不随真实时钟漂移，逐字节比较才有意义（design B §9 磁盘独立性）。
    const store = createTraceStore({ dir, maxRecords: windowSize, fileMaxLines: 205, now: () => 1700000000000 });
    const snapshots = [];
    // 第一次轮转：第 206 行触发（>205），保留 200 行。
    for (let i = 1; i <= 206; i += 1) await store.record(makeEntry({ approvalId: `a${i}` }));
    await store.flush();
    snapshots.push(readFileSync(join(dir, 's1.jsonl'), 'utf8'));
    // 写入间热改读窗（design B §9：不触发删除、不改变追加结果）。
    if (hotSwap) store.reconfigure({ maxRecords: 1000 });
    // 第二次轮转：继续追加到 206 行（200＋6），再次触发并保留 200 行。
    for (let i = 207; i <= 212; i += 1) await store.record(makeEntry({ approvalId: `a${i}` }));
    await store.flush();
    snapshots.push(readFileSync(join(dir, 's1.jsonl'), 'utf8'));
    return snapshots;
  };
  const narrow = await runSequence(5, false); // 窄窗（远小于 fileMaxLines）。
  const wide = await runSequence(1000, false); // 宽窗（≥ fileMaxLines）。
  const swapped = await runSequence(5, true); // 窄窗写入间热改宽窗。
  assert.equal(narrow[0].split('\n').filter(Boolean).length, 200, '窄窗第一次轮转保留 200 行');
  assert.equal(narrow[0], wide[0], '两次轮转之间：不同读窗的文件内容逐字节一致');
  assert.equal(narrow[1], wide[1], '两次轮转之后：不同读窗的文件内容逐字节一致');
  assert.equal(swapped[0], wide[0], '写入间热改读窗不改变追加与轮转结果（第一次）');
  assert.equal(swapped[1], wide[1], '写入间热改读窗不改变追加与轮转结果（第二次）');
});

test('diskKeepSessions=0：关闭该维度的自动清扫，不删到零（design §6.6／§9.2）', async (t) => {
  const dir = makeDir(t);
  const base = Date.now() - 100000;
  for (const [key, offset] of [['a', 0], ['b', 1000]]) {
    const file = join(dir, `${key}.jsonl`);
    writeFileSync(file, `{"reviewId":"${key}:old"}\n`, 'utf8');
    const stamp = new Date(base + offset);
    utimesSync(file, stamp, stamp);
  }
  // 活表替身不再影响 0 的语义：0 就是关闭清扫，与是否存在活跃会话无关。
  const live = ['session-c'];
  const store = createTraceStore({ dir, diskKeepSessions: 0, activeSessionsOf: () => live });
  await store.record(makeEntry({ sessionId: 'c', approvalId: 'c1' }));
  await store.flush();
  assert.deepEqual(readdirSync(dir).sort(), ['a.jsonl', 'b.jsonl', 'c.jsonl'], '0＝不删除任何已结束会话');
  assert.equal(store.list('c').length, 1, '新会话记录正常可读');
  // 活表状态演进也不触发删除：关闭维度后不靠「仅受保护会话」收敛。
  live.length = 0;
  live.push('session-d');
  await store.record(makeEntry({ sessionId: 'd', approvalId: 'd1' }));
  await store.flush();
  assert.deepEqual(readdirSync(dir).sort(), ['a.jsonl', 'b.jsonl', 'c.jsonl', 'd.jsonl'], '0 下不因活表变化删除文件');
});

test('活表不可得不删（design B §3）：探针缺席与抛错都按未知处理——不把未知当作已关闭', async (t) => {
  const dir = makeDir(t);
  const base = Date.now() - 100000;
  for (const [key, offset] of [['a', 0], ['b', 1000], ['c', 2000]]) {
    const file = join(dir, `${key}.jsonl`);
    writeFileSync(file, `{"reviewId":"${key}:old"}\n`, 'utf8');
    const stamp = new Date(base + offset);
    utimesSync(file, stamp, stamp);
  }
  const probeMissing = rawCreateTraceStore({ dir, diskKeepSessions: 1 });
  await probeMissing.record(makeEntry({ sessionId: 'y', approvalId: 'ay' }));
  await probeMissing.flush();
  assert.equal(readdirSync(dir).filter((name) => name.endsWith('.jsonl')).length, 4, '探针缺席＝活表不可得＝一律不删（含新增会话）');
  let calls = 0;
  const probeThrowing = rawCreateTraceStore({
    dir,
    diskKeepSessions: 1,
    activeSessionsOf: () => {
      calls += 1;
      throw new Error('sessions service down');
    },
  });
  await probeThrowing.record(makeEntry({ sessionId: 'z', approvalId: 'az' }));
  await probeThrowing.flush();
  assert.equal(readdirSync(dir).filter((name) => name.endsWith('.jsonl')).length, 5, '探针抛错＝活表不可得＝不删');
  assert.ok(calls > 0, '探针确实被调用过');
});

test('保留上限收紧即时触发清扫（design B §3 触发和复核）：不等新会话首写，flush 即收敛', async (t) => {
  const dir = makeDir(t);
  const base = Date.now() - 100000;
  for (const [key, offset] of [['a', 0], ['b', 1000]]) {
    const file = join(dir, `${key}.jsonl`);
    writeFileSync(file, `{"reviewId":"${key}:old"}\n`, 'utf8');
    const stamp = new Date(base + offset);
    utimesSync(file, stamp, stamp);
  }
  const store = createTraceStore({ dir, diskKeepSessions: 5 });
  store.reconfigure({ diskKeepSessions: 1 });
  await store.flush();
  assert.deepEqual(readdirSync(dir).sort(), ['b.jsonl'], '收紧后由当前所有者即时复查收敛（删最旧 a）');
});

test('总占用软上限只计量不删除（design B §3）：文件数未超但字节越限不删，usage 如实报告', async (t) => {
  const dir = makeDir(t);
  // 预置一个超过 64 MiB 软上限的会话文件（单行大记录）：文件数 1 远未超 diskKeepSessions。
  const big = join(dir, 'big.jsonl');
  writeFileSync(big, `${JSON.stringify({ reviewId: 'big:x', reason: 'x'.repeat(64 * 1024 * 1024) })}\n`, 'utf8');
  const store = createTraceStore({ dir, diskKeepSessions: 50 });
  await store.record(makeEntry({ sessionId: 's1', approvalId: 'a1' }));
  await store.flush();
  assert.deepEqual(readdirSync(dir).sort(), ['big.jsonl', 's1.jsonl'], '总量越限不触发删除（删除条件未启用）');
  const usage = await store.usage();
  assert.equal(usage.ok, true);
  assert.equal(usage.files, 2);
  assert.ok(usage.bytes > 64 * 1024 * 1024, '实际字节数如实计量');
  assert.equal(usage.overSoftCap, true, '越限状态如实报告');
  assert.equal(usage.softCapBytes, 64 * 1024 * 1024);
  assert.equal(usage.deletesOnOverCap, false, '本轮不因总量超限删除文件');
});

test('usage 计量只读：目录不可达时 ok=false 不抛错（design B §3）', async () => {
  const store = createTraceStore({ dir: join(tmpdir(), `afm-usage-missing-${Date.now()}`) });
  const usage = await store.usage();
  assert.equal(usage.ok, false, '目录不存在时按读取失败回报，不抛错');
  assert.equal(usage.files, 0);
});

