import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const { readFileSync, readdirSync, utimesSync, writeFileSync } = fsSync;

// 「删除先落定、追加后重建」的确定性交错（requirements §7.3）：清扫的删除任务在 unlink
// 真正删除前挂起，期间发起同一会话的新追加（经同一串行写队列排在删除之后），再释放删除。
// 挂起用补丁 fs/promises.unlink＋syncBuiltinESMExports 后动态 import 存储实现——模块级
// fs 导入无注入口，与验收探针同法；补丁只拦目标文件一次，其余调用原样放行，结束即还原。
test('删除后追加重建：新记录幸存，本批落定后继续收敛回上限（requirements §7.3）', async (t) => {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'afm-rebuild-'));
  t.after(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });
  // 预置 A（最旧）与 B 两个旧会话文件，上限 2。
  const base = Date.now() - 100000;
  for (const [key, offset] of [['a', 0], ['b', 1000]]) {
    const file = join(dir, `${key}.jsonl`);
    writeFileSync(file, `{"reviewId":"${key}:old"}\n`, 'utf8');
    const stamp = new Date(base + offset);
    utimesSync(file, stamp, stamp);
  }
  const originalUnlink = fsp.unlink;
  let unlinkEntered;
  const entered = new Promise((release) => {
    unlinkEntered = release;
  });
  let resumeUnlink;
  const resume = new Promise((release) => {
    resumeUnlink = release;
  });
  let intercepted = false;
  fsp.unlink = async function patchedUnlink(path, ...args) {
    if (!intercepted && resolve(String(path)) === resolve(join(dir, 'a.jsonl'))) {
      intercepted = true;
      unlinkEntered();
      await resume;
    }
    return originalUnlink.call(this, path, ...args);
  };
  syncBuiltinESMExports();
  try {
    const { createTraceStore } = await import('../lib/trace-store.js');
    const store = createTraceStore({ dir, maxSessions: 2 });
    // A 是已加载的活跃会话：内存里保有旧行数；清扫删除 A 落定后因待收敛登记保留其内存态，
    // 追加重建必须自行识别（不能沿用旧行数当作非首写）。
    store.list('a');
    const trigger = store.record({ sessionId: 'y', approvalId: 'y1', kind: 'review', callId: 'c-y', decision: 'allow' });
    await Promise.race([
      entered,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('清扫未在限时内到达目标删除')), 5000);
        timer.unref();
      }),
    ]);
    // 删除已挂起在 unlink 内：此刻发起同一会话的新追加——必然排队在删除之后落定。
    const append = store.record({ sessionId: 'a', approvalId: 'a-new', kind: 'settle', callId: 'c-a', outcome: 'rejected' });
    resumeUnlink();
    await Promise.all([trigger, append]);
    await store.flush();
    const files = readdirSync(dir).sort();
    assert.equal(files.length, 2, `本批写入落定后继续收敛回上限，不依赖下一次首写（实得 ${files.join(',')}）`);
    assert.ok(files.includes('a.jsonl'), '重建文件在场');
    assert.ok(files.includes('y.jsonl'), '触发键幸存');
    assert.ok(!files.includes('b.jsonl'), '重建触发的补扫按新快照删最旧的非保护候选');
    const fresh = readFileSync(join(dir, 'a.jsonl'), 'utf8');
    assert.ok(fresh.includes('a-new'), '新追加记录幸存（随重建文件落盘）');
    const rows = store.list('a');
    assert.equal(rows.length, 1, '内存窗口与重建后的磁盘一致——旧行已随正常淘汰删除');
    assert.equal(rows[0].approvalId, 'a-new');
  } finally {
    fsp.unlink = originalUnlink;
    syncBuiltinESMExports();
  }
});

// 「暂存行不重置」分支（design §8.3：整窗重写的救援语义优先）：窗口里有写失败留下的未持久化行
// （persisted=false）时，文件被删除后重建不得按首写重置内存登记——重置会丢弃暂存行、失去
// 超限整窗重写把暂存行重新落盘的机会。构造：写失败暂存一行 → 文件被删 → 新追加到达行数上限
// → 触发整窗重写，暂存行随重写重新落盘且未持久化标记解除。
test('窗口含未持久化暂存行时删除不重置：整窗重写救援把暂存行重新落盘（design §8.3）', async (t) => {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'afm-staged-'));
  t.after(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });
  // 预置 800 行（＝轮转阈值 4×200）：下一次成功追加即 lines=801 超阈值触发整窗重写。
  const file = join(dir, 'a.jsonl');
  const pre = Array.from({ length: 800 }, (_, i) => `{"reviewId":"a:old-${i}"}`).join('\n');
  writeFileSync(file, `${pre}\n`, 'utf8');
  const { createTraceStore } = await import('../lib/trace-store.js');
  const store = createTraceStore({ dir, maxSessions: 5 });
  store.list('a'); // 载入：lineCounts=800，窗口含最近 200 行。
  // 写失败一次：记录留在内存窗口并带未持久化标记。
  const originalAppend = fsp.appendFile;
  fsp.appendFile = async function throwingAppend(path, ...args) {
    if (resolve(String(path)) === resolve(file)) throw new Error('disk full');
    return originalAppend.call(this, path, ...args);
  };
  syncBuiltinESMExports();
  let staged;
  try {
    staged = await store.record({ sessionId: 'a', approvalId: 'staged-1', kind: 'review', callId: 'c1', decision: 'allow' });
  } finally {
    fsp.appendFile = originalAppend;
    syncBuiltinESMExports();
  }
  assert.equal(store.writeFailed('a'), true, '写失败按未持久化暂存处理（行留在内存窗口）');
  // 文件被删除（清扫或外部删除落定），暂存行仍在内存窗口。
  await fsp.unlink(file);
  // 新追加：重建识别必须让位于暂存行保护——沿用行数 201>200 触发整窗重写，而非按首写重置。
  await store.record({ sessionId: 'a', approvalId: 'fresh-1', kind: 'settle', callId: 'c1', outcome: 'allowed-once' });
  assert.equal(store.writeFailed('a'), false, '整窗重写成功消除未持久化标记（若按首写重置则暂存行已被丢弃）');
  const text = readFileSync(file, 'utf8');
  assert.ok(text.includes('staged-1'), '暂存行随整窗重写重新落盘');
  assert.ok(text.includes('fresh-1'), '新追加行在场');
  const rows = store.list('a');
  assert.equal(rows.length, 200, '内存窗口＝重写后的 200 行（上限内的最近行）');
  assert.ok(rows.some((row) => row.approvalId === 'staged-1' || String(row.reviewId ?? '').includes('staged-1')), '暂存行仍在窗口内');
});
