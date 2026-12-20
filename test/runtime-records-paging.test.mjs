// runtime-records-paging.test.mjs — 记录按需分页与长详情分段（design §8.4、§10.5）。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as baseFs from 'node:fs/promises';
import { test } from 'node:test';
import { createTraceStore, RECORD_LIST_CHUNK_BYTES, RECORD_LIST_REVERSE_MAX_BYTES, RECORD_LIST_REVERSE_MIN_BYTES } from '../lib/runtime/trace-store.js';

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'afm-page-'));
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

/** 等一次宏任务，让写入链与清扫结算。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('分页列表：从最近开始、按页读取、快照冻结新写、逐页无重复无缺口', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  for (let index = 1; index <= 45; index += 1) {
    await store.record(entry({ approvalId: `a${index}`, callId: `c${index}`, rationale: `理由${index}` }));
  }
  const first = await store.listPage('s1', { pageSize: 5, readerKey: 'reader-1' });
  assert.equal(first.status, 'ok');
  assert.equal(first.records.length, 5, '首屏只取一页，不返回全部历史');
  assert.deepEqual(first.records.map((row) => row.approvalId), ['a45', 'a44', 'a43', 'a42', 'a41'], '从最近审批开始');
  assert.equal(first.hasMore, true);
  assert.equal(typeof first.cursor, 'string');
  assert.ok(first.records.every((row) => !('prompt' in row) && !('input' in row)), '列表行只投影列表字段，不夹带详情正文');
  // 首屏之后新增一条：旧游标仍读同一快照，不把新写混进旧页，也不移动原页边界。
  await store.record(entry({ approvalId: 'a46', callId: 'c46', rationale: '后来写入' }));
  const collected = [...first.records];
  let cursor = first.cursor;
  let pages = 1;
  while (cursor !== null) {
    const next = await store.listPage('s1', { pageSize: 5, readerKey: 'reader-1', cursor });
    assert.equal(next.status, 'ok');
    assert.ok(next.records.length <= 5);
    collected.push(...next.records);
    cursor = next.hasMore ? next.cursor : null;
    pages += 1;
    assert.ok(pages < 20, '分页必须收敛');
  }
  assert.equal(collected.length, 45, '旧快照读完恰为原 45 条');
  assert.equal(new Set(collected.map((row) => row.approvalId)).size, 45, '逐页无重复');
  assert.deepEqual(collected.map((row) => row.approvalId), Array.from({ length: 45 }, (_, index) => `a${45 - index}`), '逐页连续，无缺口也不含新写');
  assert.deepEqual(
    readFileSync(join(dir, 's1.jsonl'), 'utf8').split('\n').filter(Boolean).length,
    46,
    '分页读取不改写文件',
  );
});

test('分页首屏从末尾反向读取：大文件不先建立整段行索引，翻页仍连续无重复', async (t) => {
  const dir = makeDir(t);
  const path = join(dir, 's1.jsonl');
  const count = 4_000;
  const longPrompt = '题'.repeat(90_000);
  const rows = Array.from({ length: count }, (_, index) => JSON.stringify(entry({
    approvalId: `a${index + 1}`,
    callId: `c${index + 1}`,
    rationale: `理由${index + 1}`,
    ...(index === count - 1 ? { prompt: longPrompt, capture: 'full' } : {}),
  })));
  writeFileSync(path, `${rows.join('\n')}\n`, 'utf8');
  const fileSize = Buffer.byteLength(readFileSync(path));
  assert.ok(fileSize > RECORD_LIST_REVERSE_MIN_BYTES, '测试文件必须进入反向读取路径');
  let bytesRead = 0;
  const trackedFs = {
    ...baseFs,
    async open(...args) {
      const handle = await baseFs.open(...args);
      return {
        async read(buffer, offset, length, position) {
          const result = await handle.read(buffer, offset, length, position);
          bytesRead += result.bytesRead ?? 0;
          return result;
        },
        close: () => handle.close(),
      };
    },
  };
  const store = createTraceStore({ dir, fs: trackedFs });
  const first = await store.listPage('s1', { pageSize: 20, readerKey: 'reader-1' });
  assert.equal(first.status, 'ok', first.reason);
  assert.equal(first.records.length, 20);
  assert.deepEqual(first.records.map((row) => row.approvalId), Array.from({ length: 20 }, (_, index) => `a${count - index}`));
  assert.equal(first.hasMore, true);
  assert.ok(bytesRead <= Math.min(fileSize / 2, RECORD_LIST_REVERSE_MAX_BYTES + (2 * RECORD_LIST_CHUNK_BYTES)),
    `首屏读取量受窗口限制（实际 ${bytesRead} 字节，文件 ${fileSize} 字节）`);
  const beforeDetail = bytesRead;
  const detail = await store.detailPage('s1', `a${count}`, {});
  assert.equal(detail.status, 'ok', detail.reason);
  assert.equal(detail.record.approvalId, `a${count}`);
  assert.equal(detail.record.prompt.length, 512, '大文件长字段仍先给预览');
  const promptField = detail.fields.find((item) => item.field === 'prompt');
  assert.equal(promptField.totalChars, Array.from(longPrompt).length);
  assert.ok(bytesRead - beforeDetail <= (12 * RECORD_LIST_CHUNK_BYTES) + Buffer.byteLength(longPrompt),
    `详情按行范围读取（实际 ${bytesRead - beforeDetail} 字节，首屏 ${beforeDetail} 字节，文件 ${fileSize} 字节）`);
  const segment = await store.detailPage('s1', `a${count}`, { field: 'prompt', offset: promptField.previewChars, version: promptField.version });
  assert.equal(segment.status, 'ok', segment.reason);
  assert.equal(segment.segment.text, Array.from(longPrompt).slice(promptField.previewChars, promptField.previewChars + segment.segment.text.length).join(''));
  const collected = [...first.records];
  let cursor = first.cursor;
  let pages = 1;
  while (cursor !== null) {
    const next = await store.listPage('s1', { pageSize: 20, readerKey: 'reader-1', cursor });
    assert.equal(next.status, 'ok');
    assert.ok(next.records.length <= 20);
    collected.push(...next.records);
    cursor = next.hasMore ? next.cursor : null;
    pages += 1;
    assert.ok(pages < 220, '反向分页必须收敛');
  }
  assert.equal(collected.length, count, '整段旧快照无缺口');
  assert.equal(new Set(collected.map((row) => row.approvalId)).size, count, '逐页无重复');
  assert.deepEqual(collected.slice(0, 60).map((row) => row.approvalId),
    Array.from({ length: 60 }, (_, index) => `a${count - index}`), '按页连续从最近开始');
  assert.equal(readFileSync(path, 'utf8').split('\n').filter(Boolean).length, count, '分页读取不改写文件');
  assert.ok(bytesRead <= pages * 2 * RECORD_LIST_CHUNK_BYTES,
    `每页只读固定窗口（${pages} 页共读 ${bytesRead} 字节）`);
});

test('大文件里迟到结算行：反向窗口不可靠时退回完整位置，旧记录不提前也不重复', async (t) => {
  const dir = makeDir(t);
  const path = join(dir, 's1.jsonl');
  const count = 1_500;
  const reviews = Array.from({ length: count }, (_, index) => JSON.stringify(entry({
    approvalId: `a${index + 1}`,
    callId: `c${index + 1}`,
    rationale: `理由${index + 1}`,
  })));
  const settled = JSON.stringify(entry({
    kind: 'settle',
    approvalId: 'a1',
    callId: 'c1',
    rationale: '结算理由',
  }));
  writeFileSync(path, `${[...reviews, settled].join('\n')}\n`, 'utf8');
  assert.ok(Buffer.byteLength(readFileSync(path)) > RECORD_LIST_REVERSE_MIN_BYTES);
  const store = createTraceStore({ dir });
  const first = await store.listPage('s1', { pageSize: 20, readerKey: 'reader-1' });
  assert.equal(first.status, 'ok', first.reason);
  assert.deepEqual(first.records.map((row) => row.approvalId),
    Array.from({ length: 20 }, (_, index) => `a${count - index}`), '迟到结算不改动旧记录的位置');
  const collected = [...first.records];
  let cursor = first.cursor;
  let pages = 1;
  while (cursor !== null) {
    const next = await store.listPage('s1', { pageSize: 20, readerKey: 'reader-1', cursor });
    assert.equal(next.status, 'ok', next.reason);
    collected.push(...next.records);
    cursor = next.hasMore ? next.cursor : null;
    pages += 1;
    assert.ok(pages < 100, '分页必须收敛');
  }
  assert.equal(collected.length, count, '每条审批只出现一次');
  assert.equal(new Set(collected.map((row) => row.approvalId)).size, count);
  assert.equal(collected.at(-1)?.approvalId, 'a1', '最早记录最后出现，迟到的结算不把它排到首屏');
});

test('分页游标绑定读者与文件：换读者、换会话或非法游标都拒绝，不静默拼接', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir });
  for (let index = 1; index <= 7; index += 1) {
    await store.record(entry({ approvalId: `a${index}`, callId: `c${index}` }));
  }
  const first = await store.listPage('s1', { pageSize: 3, readerKey: 'reader-1' });
  assert.equal((await store.listPage('s1', { pageSize: 3, readerKey: 'reader-2', cursor: first.cursor })).reason, 'cursor-reader-mismatch');
  assert.equal((await store.listPage('s1', { pageSize: 3, cursor: 'not-a-cursor' })).reason, 'invalid-cursor');
  assert.equal((await store.listPage('s2', { pageSize: 3, readerKey: 'reader-1', cursor: first.cursor })).reason, 'cursor-session-mismatch');
});

test('长详情：列表不进入详情正文，详情只给预览，续读逐段连续且版本绑定', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, capture: 'full' });
  const prompt = '题'.repeat(9_000) + '尾部';
  const reasoning = '推理'.repeat(2_000);
  await store.record(entry({ approvalId: 'long', callId: 'c-long', prompt, reasoning }));
  const page = await store.listPage('s1', { pageSize: 20 });
  assert.equal(page.status, 'ok');
  assert.equal(page.records.length, 1);
  assert.ok(!JSON.stringify(page.records[0]).includes('题'.repeat(100)), '列表不装长详情正文');
  const preview = await store.detailPage('s1', 'long', {});
  assert.equal(preview.status, 'ok');
  assert.equal(preview.record.prompt.length, 512, '长字段先给固定长度预览');
  assert.equal(preview.record.reasoning.length, 512);
  const promptField = preview.fields.find((item) => item.field === 'prompt');
  const reasoningField = preview.fields.find((item) => item.field === 'reasoning');
  assert.equal(promptField.totalChars, Array.from(prompt).length);
  assert.equal(reasoningField.totalChars, Array.from(reasoning).length);
  assert.equal(typeof promptField.version, 'string');
  let offset = promptField.previewChars;
  let seen = '';
  let complete = false;
  let guard = 0;
  while (!complete) {
    const segment = await store.detailPage('s1', 'long', { field: 'prompt', offset, version: promptField.version });
    assert.equal(segment.status, 'ok');
    assert.equal(segment.segment.field, 'prompt');
    assert.equal(segment.segment.offset, offset, '每段从上次结束位置继续');
    seen += segment.segment.text;
    offset = segment.segment.nextOffset;
    complete = segment.segment.complete === true;
    guard += 1;
    assert.ok(guard < 20, '续读必须收敛');
  }
  assert.equal(preview.record.prompt + seen, prompt, '预览加续读拼回完整保存文本，无跳过、无重复');
  assert.equal(offset, Array.from(prompt).length);
  const mismatch = await store.detailPage('s1', 'long', { field: 'prompt', offset: 512, version: 'stale-version' });
  assert.equal(mismatch.status, 'failed');
  assert.equal(mismatch.reason, 'field-version-changed');
});

test('长详情权限与已清理：无权读取明确拒绝，已清理不当作未记录', async (t) => {
  const dir = makeDir(t);
  const store = createTraceStore({ dir, capture: 'full' });
  await store.record(entry({ approvalId: 'denied', callId: 'c-denied', prompt: 'x'.repeat(2_000) }));
  const denied = await store.detailPage('s1', 'denied', { canReadSession: () => false });
  assert.equal(denied.status, 'failed');
  assert.equal(denied.permissionDenied, true);
  assert.equal(denied.fieldState, 'no-permission');
  assert.equal(denied.record, null, '无权时不返回正文');
  const removed = await store.detailPage('s1', 'missing', { field: 'prompt', offset: 0, version: 'any' });
  assert.equal(removed.status, 'not-found');
  assert.equal(removed.fieldState, 'removed');
});
