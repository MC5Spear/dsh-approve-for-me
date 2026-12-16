// runtime-audit-file.test.mjs — 私有审计文件：异步有界写入、大小轮转、超长行截断与失败降级；
// 轮转持续失败时用量有界、历史保留、仅一批未完成、故障恢复后继续（design §8.2）。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  test(`并发残留审计只轮转一次；改名或回退失败时保留历史、不向已达上限的文件追加残留行：${mode}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
    try {
      const file = join(dir, 'audit.log');
      writeFileSync(file, 'current'.padEnd(40, ' ') + '\n');
      writeFileSync(`${file}.1`, 'previous\n');
      writeFileSync(`${file}.2`, 'earliest\n');
      let renameWorks = mode === 'success';
      const fs = { ...fsp, async rename(from, to) {
        if (!renameWorks && ((mode === 'current' && from === file) || (['history', 'rollback'].includes(mode) && from === `${file}.1`)
          || (mode === 'rollback' && to === file))) throw new Error('EPERM');
        return fsp.rename(from, to);
      } };
      // 每条残留行来自各自的运行时实例（新旧实例并存），只经同一文件写队列串行。
      const emit = (line) => createAuditFile({ file, maxBytes: 40, fs, rotateRetryLines: 1 })
        .writeResidual(line, () => fsp.appendFile(file, `${line}\n`).then(() => ({ delivered: true })));
      const results = await Promise.all([emit('first'), emit('second')]);
      if (mode === 'success') {
        assert.deepEqual(results, [{ delivered: true }, { delivered: true }]);
        assert.deepEqual(rowsOf(file), ['first', 'second']);
      } else {
        // 轮转未完成：残留行不追加到已达上限的文件；确认追加 0 次，attempts 如实为 0，stopped 标出停止原因（design §8.2、§8.5）。
        assert.ok(results.every((result) => result.delivered === false && result.state === 'failed' && result.attempts === 0 && result.stopped === true), JSON.stringify(results));
        assert.match(results[0].error, /rotation not completed/);
        assert.match(results[1].error, mode === 'rollback' ? /unfinished rotation kept for manual check/ : /rotation not completed/,
          mode === 'rollback' ? '当前文件缺失而暂存名仍在：新实例同样识别为状态不清，不新建当前文件' : '第二次追加仍因轮转未完成而停止');
        const kept = mode === 'rollback' ? `${file}.rotating` : file;
        assert.equal(rowsOf(kept)[0].trim(), 'current', '当前文件内容保留（回退失败时留在暂存名）');
        if (mode === 'rollback') assert.equal(existsSync(file), false, '不新建当前文件，审计不会被拆成两份');
        assert.deepEqual(readdirSync(dir).sort(), mode === 'rollback' ? ['audit.log.1', 'audit.log.2', 'audit.log.rotating'] : ['audit.log', 'audit.log.1', 'audit.log.2'], '历史原样保留，没有堆积暂存文件');
        assert.deepEqual(rowsOf(`${file}.1`), ['previous']);
        assert.deepEqual(rowsOf(`${file}.2`), ['earliest']);
      }
      // 故障恢复：改名可用后，下一次残留追加前轮转成功，新行写入新文件，历史依次后移。
      renameWorks = true;
      if (mode === 'rollback') await fsp.rename(`${file}.rotating`, file); // 人工核实后清走暂存文件
      assert.deepEqual(await emit('third'), { delivered: true });
      assert.equal(rowsOf(`${file}.1`)[0].trim(), 'current');
      assert.deepEqual(rowsOf(`${file}.2`), ['previous']);
      assert.equal(existsSync(`${file}.rotating`), false);
      assert.equal(existsSync(join(dir, 'audit.log.3')), false);
      assert.deepEqual(rowsOf(file), mode === 'success' ? ['first', 'second', 'third'] : ['third']);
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

test('轮转持续失败时用量有界：轮转未完成就停止向已达上限的文件追加，每行按 append 失败报告；退避后再试，恢复后轮转成功并继续写入', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  try {
    const file = join(dir, 'audit.log');
    let renameWorks = false;
    let renameCalls = 0;
    const flakyFs = {
      ...fsp,
      rename: async (from, to) => {
        renameCalls += 1;
        if (!renameWorks) {
          const error = new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`);
          error.code = 'EPERM';
          throw error;
        }
        return fsp.rename(from, to);
      },
    };
    const issues = [];
    const sink = createAuditFile({ file, maxBytes: 40, keep: 1, fs: flakyFs, rotateMaxAttempts: 3, rotateRetryLines: 4, onIssue: (issue) => issues.push(issue.event) });
    const lines = Array.from({ length: 10 }, (_, index) => `[approve-for-me] line=${index}`);
    for (const line of lines) sink.write(line);
    assert.deepEqual(await sink.flush(), { ok: false, queued: 0, writing: 0 }, '本实例出现过普通追加失败：即使队列已排空也 ok=false');
    // 每行 25 字节：第 0 行写入 25 字节；此后每行都会超过 40 字节上限，轮转未完成就不再追加（design §8.2）。
    assert.deepEqual(rowsOf(file), [lines[0]], '已达上限的文件在轮转失败期间不再增长');
    assert.ok(statSync(file).size <= 40, '当前文件不超过单文件上限');
    assert.equal(sink.stats().written, 1);
    assert.equal(sink.stats().stopped, 9, '其余 9 行因轮转未完成而停止追加');
    assert.equal(sink.stats().failed, 9);
    assert.equal(sink.stats().dropped, 0);
    // 一轮至多三次：第 1/2/3 行各试一次（三次失败后退避 4 行），第 4–7 行只停止不试，第 8/9 行再各试一次。
    assert.equal(renameCalls, 5, '退避期间不触发注定失败的改名');
    assert.equal(sink.stats().rotationFailed, 5);
    assert.deepEqual(readdirSync(dir), ['audit.log'], '重命名失败即确认未执行：没有产生轮转文件，也没有堆积暂存文件');
    const snapshot = sink.deliverySnapshot();
    assert.deepEqual(snapshot.failures.map((entry) => [entry.operation, entry.state]), [['rotate', 'failed'], ['append', 'failed']],
      '轮转失败与停止追加分别按 rotate/append 进入失败摘要，都是确认未写');
    assert.deepEqual(snapshot.failures.map((entry) => [entry.eventId, entry.residualId, entry.outlet]), [['', '', 'audit-file'], ['', '', 'audit-file']],
      '普通审计失败没有 eventId/residualId，outlet 记 audit-file');
    assert.equal(snapshot.failures[0].attempts, 5);
    assert.equal(snapshot.failures[1].attempts, 0, '停止的普通行没有调用追加：attempts 只记真实尝试，不写成重试耗尽');
    assert.equal(snapshot.failures[1].state, 'failed');
    assert.equal(snapshot.failures[0].lastError, `EPERM: operation not permitted, rename '${file}' -> '${file}.rotating'`);
    assert.equal(snapshot.failures[0].path, file);
    assert.equal(snapshot.failures[1].lastError, `audit append stopped: rotation not completed (${snapshot.failures[0].lastError})`);
    assert.equal(snapshot.failureOverflowed, 8, '同一 append 条目只保留一条，其余停止计入溢出');
    assert.ok(issues.includes('rotate-failed') && issues.includes('append-stopped'), '告警区分轮转失败与追加停止');
    // 退避结束且重命名恢复：下一次超限追加前轮转成功，rotate 失败摘要撤销、append 失败保留，新行写入新文件。
    renameWorks = true;
    sink.write('[approve-for-me] line=10');
    assert.deepEqual(await sink.flush(), { ok: false, queued: 0, writing: 0 }, '成功的后续行不抹掉先前的追加失败');
    assert.equal(sink.stats().rotated, 1);
    assert.equal(sink.stats().written, 2);
    assert.deepEqual(rowsOf(join(dir, 'audit.log.1')), [lines[0]], '轮转成功：此前的行完整进入 .1');
    assert.deepEqual(rowsOf(file), ['[approve-for-me] line=10']);
    assert.deepEqual(sink.deliverySnapshot().failures.map((entry) => entry.operation), ['append'], '操作成功后撤销 rotate 失败，append 失败保留');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('轮转停止时残留与普通审计的 attempts 只记真实尝试：停止原因可区分，恢复后可写入新行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  try {
    const file = join(dir, 'audit.log');
    writeFileSync(file, 'current'.padEnd(40, ' ') + '\n');
    let renameWorks = false;
    let renameCalls = 0;
    const flakyFs = {
      ...fsp,
      rename: async (from, to) => {
        renameCalls += 1;
        if (!renameWorks) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        return fsp.rename(from, to);
      },
    };
    const sink = createAuditFile({ file, maxBytes: 40, keep: 1, fs: flakyFs, rotateMaxAttempts: 3, rotateRetryLines: 1 });
    for (const line of ['a', 'b', 'c']) sink.write(line);
    assert.deepEqual(await sink.flush(), { ok: false, queued: 0, writing: 0 });
    assert.equal(renameCalls, 3);
    const stoppedOrdinary = sink.deliverySnapshot().failures.find((entry) => entry.operation === 'append');
    assert.equal(stoppedOrdinary.state, 'failed');
    assert.equal(stoppedOrdinary.attempts, 0, '停止的普通行未调用追加，attempts 记 0');
    assert.match(stoppedOrdinary.lastError, /audit append stopped: rotation not completed/);

    let appendCalls = 0;
    const confirmedAppend = async () => {
      appendCalls += 1;
      await fsp.appendFile(file, 'late\n');
      return { delivered: true };
    };
    const beforeRename = renameCalls;
    const stoppedResidual = await sink.writeResidual('residual-stopped', confirmedAppend);
    assert.equal(appendCalls, 0, '轮转退避期间没有调用确认追加');
    assert.equal(renameCalls, beforeRename, '退避期间没有再尝试轮转');
    assert.equal(stoppedResidual.delivered, false);
    assert.equal(stoppedResidual.state, 'failed');
    assert.equal(stoppedResidual.attempts, 0, '残留停止结果不把未执行的追加写成重试耗尽');
    assert.equal(stoppedResidual.stopped, true, 'stopped 与可重新派发的失败区分');
    assert.match(stoppedResidual.error, /audit append stopped: rotation not completed, backing off/);
    assert.equal(existsSync(file), true);
    assert.equal(rowsOf(file)[0].trim(), 'current', '轮转未完成不向已达上限的文件追加');

    renameWorks = true;
    let afterCalls = 0;
    const after = await sink.writeResidual('after-recovery', async () => {
      afterCalls += 1;
      await fsp.appendFile(file, 'after-recovery\n');
      return { delivered: true };
    });
    assert.equal(afterCalls, 1);
    assert.deepEqual(after, { delivered: true });
    assert.deepEqual(rowsOf(file), ['after-recovery']);
    assert.equal(rowsOf(`${file}.1`)[0].trim(), 'current');
    assert.equal(sink.stats().rotated, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('回退不完整留下暂存文件时状态不清：停止追加、提示人工核实、不新建当前文件也不再盲目轮转；清理后退避核实恢复并轮转写入', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  try {
    const file = join(dir, 'audit.log');
    writeFileSync(file, 'current'.padEnd(40, ' ') + '\n');
    writeFileSync(`${file}.1`, 'previous\n');
    writeFileSync(`${file}.2`, 'earliest\n');
    let renameWorks = false;
    const flakyFs = {
      ...fsp,
      rename: async (from, to) => {
        // 第一次轮转：移到 .2 的改名失败；回退把暂存名改回当前文件也失败，留下 .rotating。
        if (!renameWorks && (from === `${file}.1` || to === file)) throw new Error('EPERM');
        return fsp.rename(from, to);
      },
    };
    const issues = [];
    const sink = createAuditFile({ file, maxBytes: 40, keep: 2, fs: flakyFs, rotateRetryLines: 1, onIssue: (issue) => issues.push(issue.event) });
    for (const index of [0, 1, 2, 3, 4]) sink.write(`[approve-for-me] line=${index}`);
    assert.deepEqual(await sink.flush(), { ok: false, queued: 0, writing: 0 });
    assert.equal(existsSync(file), false, '不新建当前文件，审计不会被拆成两份');
    assert.equal(rowsOf(`${file}.rotating`)[0].trim(), 'current', '当前文件内容留在暂存名，不覆盖');
    assert.deepEqual(rowsOf(`${file}.1`), ['previous']);
    assert.deepEqual(rowsOf(`${file}.2`), ['earliest']);
    assert.deepEqual(readdirSync(dir).sort(), ['audit.log.1', 'audit.log.2', 'audit.log.rotating'], '同一目录只有这一批未完成，没有其他暂存文件');
    assert.equal(sink.stats().written, 0);
    assert.equal(sink.stats().stopped, 5);
    assert.equal(sink.stats().rotationUnfinished, true);
    assert.equal(sink.stats().rotationFailed, 1, '只有第一次真正尝试轮转；之后状态不清，按退避间隔只核实不再盲目轮转或删除');
    const snapshot = sink.deliverySnapshot();
    assert.match(snapshot.failures.find((entry) => entry.operation === 'rotate').lastError, /cannot restore/, 'rotate 失败带无法恢复的说明');
    assert.match(snapshot.failures.find((entry) => entry.operation === 'append').lastError, /unfinished rotation kept for manual check/, '停止的追加说明需人工核实');
    assert.ok(issues.includes('rotation-unfinished'), '状态不清时告警一次');
    // 人工核实后清走暂存文件：退避间隔内不核实仍停止；间隔到了核实已清理才恢复，此时改名也已恢复，轮转成功后写入。
    renameWorks = true;
    await fsp.rename(`${file}.rotating`, file);
    sink.write('[approve-for-me] line=5');
    await sink.flush();
    assert.equal(sink.stats().written, 0, '退避间隔内不核实，仍停止追加');
    sink.write('[approve-for-me] line=6');
    await sink.flush();
    assert.equal(sink.stats().written, 1, '核实暂存文件已清理后恢复，轮转成功写入新行');
    assert.equal(sink.stats().rotationUnfinished, false);
    assert.deepEqual(rowsOf(`${file}.1`).map((row) => row.trim()), ['current']);
    assert.deepEqual(rowsOf(`${file}.2`), ['previous']);
    assert.equal(existsSync(`${file}.2.retiring`), false, '退役的最早历史在改名全部成功后删除');
    assert.deepEqual(rowsOf(file), ['[approve-for-me] line=6']);
    assert.deepEqual(sink.deliverySnapshot().failures.map((entry) => entry.operation), ['append'], '轮转成功撤销 rotate 失败；停止过的 append 失败保留');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('最旧文件删除失败只记录 delete 失败，不阻断当次轮转与追加；退役历史仍删不掉时下一批轮转不开始、追加停止，删除恢复后继续', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-audit-file-'));
  try {
    const file = join(dir, 'audit.log');
    let unlinkWorks = false;
    const flakyFs = {
      ...fsp,
      unlink: async (target) => {
        if (!unlinkWorks && target === `${file}.1.retiring`) {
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
    // 退役历史 `.1.retiring` 仍删不掉：不能再堆一份暂存文件，下一批轮转不开始，追加停止（至多再保留这一份）。
    for (const line of ['[approve-for-me] line=3', '[approve-for-me] line=4']) sink.write(line);
    assert.deepEqual(await sink.flush(), { ok: false, queued: 0, writing: 0 });
    assert.deepEqual(rowsOf(file), ['[approve-for-me] line=2'], '已达上限的当前文件不再增长');
    assert.deepEqual(readdirSync(dir).sort(), ['audit.log', 'audit.log.1', 'audit.log.1.retiring'], '退役历史至多再保留这一份，没有新的暂存文件');
    assert.equal(sink.stats().stopped, 2);
    assert.deepEqual(sink.deliverySnapshot().failures.map((entry) => entry.operation), ['delete', 'rotate', 'append']);
    assert.match(sink.deliverySnapshot().failures[1].lastError, /retired history not deleted/);
    // 删除恢复：下一次超限追加前先删掉退役历史，再完成轮转，delete/rotate 失败撤销。
    unlinkWorks = true;
    sink.write('[approve-for-me] line=5');
    assert.deepEqual(await sink.flush(), { ok: false, queued: 0, writing: 0 });
    assert.equal(existsSync(`${file}.1.retiring`), false);
    assert.deepEqual(rowsOf(`${file}.1`), ['[approve-for-me] line=2']);
    assert.deepEqual(rowsOf(file), ['[approve-for-me] line=5']);
    assert.deepEqual(sink.deliverySnapshot().failures.map((entry) => entry.operation), ['append'], '删除与轮转成功后撤销对应失败，先前的 append 失败保留');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v13 审计文件：keep=0 时轮转直接删除当前文件（队列操作 rotate），不产生轮转文件；删除失败时追加同样停止', async () => {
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
    // keep=0 时轮转就是删除当前文件；删除确认失败时轮转未完成，追加同样停止，删除恢复后继续。
    const keep0 = join(dir, 'keep0.log');
    let unlinkWorks = false;
    const flaky = createAuditFile({
      file: keep0, maxBytes: 40, keep: 0,
      fs: { ...fsp, unlink: async (target) => { if (!unlinkWorks) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' }); return fsp.unlink(target); } },
    });
    for (const index of [0, 1, 2]) flaky.write(`[approve-for-me] line=${index}`);
    assert.deepEqual(await flaky.flush(), { ok: false, queued: 0, writing: 0 });
    assert.deepEqual(rowsOf(keep0), ['[approve-for-me] line=0'], '删除失败时不向已达上限的文件追加');
    assert.equal(flaky.stats().stopped, 2);
    assert.deepEqual(flaky.deliverySnapshot().failures.map((entry) => [entry.operation, entry.state]), [['rotate', 'failed'], ['append', 'failed']]);
    unlinkWorks = true;
    flaky.write('[approve-for-me] line=3');
    assert.deepEqual(await flaky.flush(), { ok: false, queued: 0, writing: 0 });
    assert.deepEqual(rowsOf(keep0), ['[approve-for-me] line=3'], '删除恢复后轮转成功，新行写入新文件');
    assert.deepEqual(flaky.deliverySnapshot().failures.map((entry) => entry.operation), ['append']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
