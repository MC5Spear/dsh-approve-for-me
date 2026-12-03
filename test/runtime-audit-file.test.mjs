// runtime-audit-file.test.mjs — 私有审计文件：异步有界写入、大小轮转、超长行截断与失败降级。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAuditFile } from '../lib/runtime/audit-file.js';
import { withBoundedWait } from './helpers/bounded-wait.mjs';

test('审计文件：写入单行、按字节上限轮转、保留文件数有界', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  try {
    const file = join(dir, 'audit.log');
    const sink = createAuditFile({ file, maxBytes: 90, keep: 2 });
    const lines = Array.from({ length: 8 }, (_, index) => `[approve-for-me] phase=screen index=${index} reason="${'x'.repeat(60)}"`);
    for (const line of lines) sink.write(line);
    await sink.flush();
    assert.equal(sink.stats().written, lines.length);
    assert.ok(sink.stats().rotated >= 1, '超过文件上限应轮转');
    const names = ['audit.log', 'audit.log.1', 'audit.log.2'];
    for (const name of names) {
      const path = join(dir, name);
      assert.ok(statSync(path).size <= 90, `${name} 不超过单文件上限`);
      const rows = readFileSync(path, 'utf8').trimEnd().split('\n');
      assert.ok(rows.every((row) => row.startsWith('[approve-for-me]')), `${name} 保持单行审计形态`);
      assert.ok(rows.every((row) => !row.includes('\n')), `${name} 不应有嵌入换行`);
    }
    assert.equal(existsSync(join(dir, 'audit.log.3')), false, '超出 keep 的轮转文件不存在');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计文件：单行超过上限时截断，队列溢出与写失败都不抛出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  try {
    const file = join(dir, 'audit.log');
    const sink = createAuditFile({ file, maxBytes: 40, keep: 1, queueMax: 2 });
    sink.write(`[approve-for-me] ${'y'.repeat(200)}`);
    await sink.flush();
    assert.ok(statSync(file).size <= 40, '超长单行按字节上限截断');
    const body = readFileSync(file, 'utf8');
    assert.equal((body.match(/\n/gu) ?? []).length, 1, '截断后只有行尾一个换行');
    assert.ok(body.endsWith('\n'));

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a directory', 'utf8');
    const broken = createAuditFile({ file: join(blocker, 'audit.log') });
    broken.write('[approve-for-me] phase=error reason="write should fail"');
    await broken.flush();
    assert.ok(broken.stats().failed >= 1, '写失败只计数');

    const overflow = createAuditFile({ file: join(dir, 'overflow.log'), maxBytes: 200, queueMax: 1 });
    for (let index = 0; index < 4; index += 1) overflow.write(`[approve-for-me] line=${index}`);
    await overflow.flush();
    assert.ok(overflow.stats().dropped >= 1, '队列满时丢弃新行并计数');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计文件：目录按需创建，写入后 flush 可回读', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  try {
    const file = join(dir, 'nested', 'audit.log');
    const sink = createAuditFile({ file });
    sink.write('[approve-for-me] phase=decide');
    await sink.flush();
    assert.equal(readFileSync(file, 'utf8'), '[approve-for-me] phase=decide\n');
    assert.deepEqual(await sink.flush(), { ok: true, queued: 0, writing: 0 }, '队列为空时 flush 立即返回已落盘');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISS-621 审计文件：磁盘写入停顿时 flush() 到期返回未写出行数、不无限等待；迟到完成后行仍落盘', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  let releaseAppend = () => {};
  try {
    const file = join(dir, 'audit.log');
    const appendGate = new Promise((resolve) => { releaseAppend = resolve; });
    const stalledFs = {
      ...fsp,
      appendFile: async (path, data, options) => {
        await appendGate;
        return fsp.appendFile(path, data, options);
      },
    };
    const sink = createAuditFile({ file, fs: stalledFs, flushWaitMs: 20 });
    sink.write('[approve-for-me] phase=decide id=a');
    sink.write('[approve-for-me] phase=notice id=a');
    const startedAt = Date.now();
    const result = await withBoundedWait(() => sink.flush());
    const elapsed = Date.now() - startedAt;
    assert.equal(result.ok, false, '磁盘停顿：到期不报告已落盘');
    // 正在写出的那一行已离开队列，`queued` 只计尚未开始写出的行；`writing` 单独报告在途行（ISS-631）。
    assert.deepEqual(result, { ok: false, queued: 1, writing: 1 });
    assert.equal(result.writing, 1, '文件审计在途行进入停用报告');
    assert.ok(elapsed < 1000, `flush 在期限附近返回（实际 ${elapsed}ms）`);
    assert.equal(sink.stats().written, 0);
    assert.equal(existsSync(file), false, '停顿期间没有写入任何内容');
    assert.deepEqual(await withBoundedWait(() => sink.flush()), { ok: false, queued: 1, writing: 1 }, '再次 flush 同样有界，不累积等待');
    // 迟到完成：放行后两行都写出，之前到期的等待不影响它们；再次 flush 如实报告已落盘。
    releaseAppend();
    assert.deepEqual(await sink.flush(), { ok: true, queued: 0, writing: 0 });
    assert.equal(sink.stats().written, 2);
    assert.equal(readFileSync(file, 'utf8'), '[approve-for-me] phase=decide id=a\n[approve-for-me] phase=notice id=a\n');
  } finally {
    releaseAppend();
    rmSync(dir, { recursive: true, force: true });
  }
});
