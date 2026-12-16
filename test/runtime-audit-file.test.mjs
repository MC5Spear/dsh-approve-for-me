// runtime-audit-file.test.mjs — 私有审计文件：异步有界写入、大小轮转、超长行截断与失败降级。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAuditFile } from '../lib/runtime/audit-file.js';
import { fileWritersSnapshot, runWithFileWriteQueue } from '../lib/runtime/trace-store.js';
import { withBoundedWait } from './helpers/bounded-wait.mjs';

const rowsOf = (path) => (existsSync(path) ? readFileSync(path, 'utf8').trimEnd().split('\n').filter((row) => row.length > 0) : []);

/** 有界等待条件成立（队列操作在微任务里开始，轮询几轮即可）。 */
async function until(predicate, label, limitMs = 3000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > limitMs) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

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

test('v13 审计文件：登记表经同一队列写入的残留审计行同样计入单文件上限，下一次追加触发轮转', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  try {
    const file = join(dir, 'audit.log');
    const sink = createAuditFile({ file, maxBytes: 100, keep: 2 });
    // 登记表交付的残留审计行不经本模块的计数，但走同一文件写队列（design §8.2）：81 字节 + 本行 31 字节超过 100 字节上限。
    await runWithFileWriteQueue(file, () => fsp.appendFile(file, `${'[approve-for-me] phase=review action=stream-exit-unconfirmed '.padEnd(80, ' ')}\n`, 'utf8'), 'append');
    sink.write('[approve-for-me] phase=decide');
    await sink.flush();
    assert.equal(sink.stats().rotated, 1, '按文件实况大小轮转：残留行计入单文件上限');
    assert.deepEqual(rowsOf(join(dir, 'audit.log.1')).map((row) => row.trim()), ['[approve-for-me] phase=review action=stream-exit-unconfirmed'], '轮转前的追加（含残留行）留在 .1');
    assert.deepEqual(rowsOf(file), ['[approve-for-me] phase=decide'], '轮转后的追加写入新文件');
    assert.deepEqual(sink.deliverySnapshot(), { failures: [], failureOverflowed: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const mode of ['success', 'current', 'history', 'rollback']) {
  test(`并发残留审计只轮转一次，改名或回退失败保留历史文件：${mode}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
    try {
      const file = join(dir, 'audit.log');
      writeFileSync(file, 'current'.padEnd(40, ' ') + '\n');
      writeFileSync(`${file}.1`, 'previous\n');
      writeFileSync(`${file}.2`, 'earliest\n');
      const fs = { ...fsp, async rename(from, to) {
        if ((mode === 'current' && from === file) || (['history', 'rollback'].includes(mode) && from === `${file}.1`)
          || (mode === 'rollback' && to === file)) throw new Error('EPERM');
        return fsp.rename(from, to);
      } };
      const emit = (line) => createAuditFile({ file, maxBytes: 40, fs }).writeResidual(line, () => fsp.appendFile(file, `${line}\n`));
      await Promise.all([emit('first'), emit('second')]);
      assert.deepEqual(rowsOf(file).slice(-2), ['first', 'second']);
      if (mode === 'success') {
        assert.equal(rowsOf(`${file}.1`)[0].trim(), 'current');
        assert.deepEqual(rowsOf(`${file}.2`), ['previous']);
      } else {
        assert.equal(rowsOf(mode === 'rollback' ? `${file}.rotating` : file)[0].trim(), 'current');
        assert.deepEqual(rowsOf(`${file}.1`), ['previous']);
        assert.deepEqual(rowsOf(`${file}.2`), ['earliest']);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('v13 审计文件：轮转与删除是同一文件写队列的操作，队首操作类型可见，排队中的其他追加等轮转结束再写新文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  let releaseRename = () => {};
  try {
    const file = join(dir, 'audit.log');
    const gate = new Promise((resolve) => { releaseRename = resolve; });
    let renameCalls = 0;
    const gatedFs = {
      ...fsp,
      rename: async (from, to) => {
        renameCalls += 1;
        await gate;
        return fsp.rename(from, to);
      },
    };
    const operations = [];
    const sink = createAuditFile({
      file,
      maxBytes: 60,
      keep: 1,
      fs: gatedFs,
      queueRunner: (path, task, operation) => {
        operations.push(operation);
        return runWithFileWriteQueue(path, task, operation);
      },
    });
    sink.write('[approve-for-me] phase=decide id=a');
    sink.write('[approve-for-me] phase=notice id=a');
    await until(() => renameCalls === 1, '轮转开始并被 rename 闸门挂起');
    const writer = fileWritersSnapshot().find((item) => item.path === file);
    assert.equal(writer.headOperation, 'rotate', '队首操作类型为 rotate');
    assert.deepEqual(operations, ['append', 'append'], '一次追加持有一个队首，不在轮转中重复排队');
    // 轮转被挂起时另一个写者（登记表残留行）排在其后：等轮转结束再写，不会交错写进正在轮转的文件。
    const order = [];
    const external = runWithFileWriteQueue(file, async () => {
      order.push('external');
      await fsp.appendFile(file, '[approve-for-me] phase=review action=route-suspended\n', 'utf8');
    }, 'append');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(order, [], '轮转未结束时排队中的追加不开始');
    assert.deepEqual(fileWritersSnapshot().find((item) => item.path === file), { path: file, headOperation: 'rotate', queued: 1 });
    releaseRename();
    await sink.flush();
    await external;
    assert.deepEqual(order, ['external']);
    assert.deepEqual(rowsOf(join(dir, 'audit.log.1')), ['[approve-for-me] phase=decide id=a'], '轮转前的追加先写完并留在 .1');
    assert.deepEqual(rowsOf(file), ['[approve-for-me] phase=notice id=a', '[approve-for-me] phase=review action=route-suspended'], '先写触发轮转的那一行，再写后排队的追加');
    assert.equal(sink.stats().rotated, 1);
  } finally {
    releaseRename();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v13 审计文件：轮转确认失败后继续写当前文件并重试，不丢行；失败摘要进入 deliverySnapshot，恢复后撤销', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  try {
    const file = join(dir, 'audit.log');
    let renameWorks = false;
    const flakyFs = {
      ...fsp,
      rename: async (from, to) => {
        if (!renameWorks) {
          const error = new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`);
          error.code = 'EPERM';
          throw error;
        }
        return fsp.rename(from, to);
      },
    };
    const sink = createAuditFile({ file, maxBytes: 40, keep: 1, fs: flakyFs, rotateMaxAttempts: 3, rotateRetryLines: 4 });
    const lines = Array.from({ length: 10 }, (_, index) => `[approve-for-me] line=${index}`);
    for (const line of lines) sink.write(line);
    assert.deepEqual(await sink.flush(), { ok: true, queued: 0, writing: 0 });
    assert.deepEqual(rowsOf(file), lines, '上限是软限制：轮转失败期间所有行照常追加到当前文件，不丢弃');
    assert.equal(sink.stats().written, 10);
    assert.equal(sink.stats().dropped, 0);
    // 每行 25 字节：第 2/3/4 行各试一次（三次失败后冷却 4 行），第 5–8 行只追加，第 9/10 行再各试一次。
    assert.equal(sink.stats().rotationFailed, 5);
    assert.equal(existsSync(join(dir, 'audit.log.1')), false, '重命名失败即确认未执行：没有产生轮转文件');
    const snapshot = sink.deliverySnapshot();
    assert.deepEqual(snapshot.failures, [{
      eventId: '', residualId: '', outlet: 'audit-file', path: file, operation: 'rotate', state: 'failed', attempts: 5,
      lastError: `EPERM: operation not permitted, rename '${file}' -> '${file}.rotating'`,
    }], '轮转失败没有 eventId/residualId，outlet 记 audit-file 并带 path/operation');
    assert.equal(snapshot.failureOverflowed, 0);
    // 冷却结束且重命名恢复：下一次超限追加前轮转成功，失败摘要撤销。
    renameWorks = true;
    sink.write('[approve-for-me] line=10');
    assert.deepEqual(await sink.flush(), { ok: true, queued: 0, writing: 0 });
    assert.equal(sink.stats().rotated, 1);
    assert.deepEqual(rowsOf(join(dir, 'audit.log.1')), lines, '轮转成功：之前的全部行进入 .1');
    assert.deepEqual(rowsOf(file), ['[approve-for-me] line=10']);
    assert.deepEqual(sink.deliverySnapshot(), { failures: [], failureOverflowed: 0 }, '操作成功后失败摘要撤销');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v13 审计文件：最旧文件删除失败只记录 delete 失败，不阻断轮转与追加', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  try {
    const file = join(dir, 'audit.log');
    const flakyFs = {
      ...fsp,
      unlink: async (target) => {
        if (target === `${file}.1.retiring`) {
          const error = new Error(`EPERM: operation not permitted, unlink '${target}'`);
          error.code = 'EPERM';
          throw error;
        }
        return fsp.unlink(target);
      },
    };
    const sink = createAuditFile({ file, maxBytes: 40, keep: 1, fs: flakyFs });
    for (const line of ['[approve-for-me] line=0', '[approve-for-me] line=1', '[approve-for-me] line=2']) sink.write(line);
    await sink.flush();
    assert.equal(sink.stats().written, 3, '删除失败不影响三行写出');
    assert.deepEqual(sink.deliverySnapshot().failures.map((entry) => entry.operation), ['delete'], '删除失败按 delete 操作进入失败摘要');
    assert.equal(sink.deliverySnapshot().failures[0].path, file);
    assert.ok(sink.deliverySnapshot().failures[0].lastError.includes(`${file}.1`));
    assert.ok(sink.stats().rotated >= 1, '删除失败后轮转照常进行（重命名替换最旧文件）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v13 审计文件：keep=0 时轮转直接删除当前文件（队列操作 rotate），不产生轮转文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  try {
    const file = join(dir, 'audit.log');
    const operations = [];
    const sink = createAuditFile({
      file,
      maxBytes: 40,
      keep: 0,
      queueRunner: (path, task, operation) => {
        operations.push(operation);
        return runWithFileWriteQueue(path, task, operation);
      },
    });
    sink.write('[approve-for-me] line=0');
    sink.write('[approve-for-me] line=1');
    await sink.flush();
    assert.deepEqual(operations, ['append', 'append'], '轮转不把队首让给其他追加');
    assert.deepEqual(rowsOf(file), ['[approve-for-me] line=1']);
    assert.equal(existsSync(join(dir, 'audit.log.1')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
