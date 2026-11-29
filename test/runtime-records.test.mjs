// runtime-records.test.mjs — 审查记录存储（design §8.4—§8.6；需求 §7）。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTraceStore } from '../lib/runtime/trace-store.js';

/** 建立临时记录根。 */
function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'afm-rec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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

test('回读窗口 maxRecords=0 不读历史条目，也不删除磁盘；maxBytes=0 详情不裁剪', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, maxRecords: 0 });
  await store.record(entry({ kind: 'settle', finalOutcome: 'allowed-once', decisionSource: 'model' }));
  await store.flush();
  const listed = await store.list('s1');
  assert.equal(listed.records.length, 0, '窗口 0 不读条目');
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.jsonl')), ['s1.jsonl'], '磁盘记录保留');
  const store2 = createTraceStore({ dir, maxBytes: 0 });
  const detail = await store2.detail('s1', 'a1');
  assert.equal(detail.record.finalOutcome, 'allowed-once');
});
