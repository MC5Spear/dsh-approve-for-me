import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { READ_TTL_MS, createSessionStore } from '../lib/session-store.js';
import { rmTree } from './helpers/rm-tree.mjs';

/**
 * 建一个测试用临时目录；用例结束自动清理。
 * @param {object} t - `node:test` 的上下文。
 * @returns {string} 目录路径。
 */
function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsafm-store-'));
  t.after(() => rmTree(dir));
  return dir;
}

/**
 * 假时钟；`updatedAt` 与缓存 TTL 都由它推进，便于断言。
 * @param {number} [start] - 起始毫秒。
 * @returns {{now: () => number, advance: (ms: number) => void}} 时钟。
 */
function makeClock(start = 1000) {
  let value = start;
  return {
    now: () => value,
    advance: (ms) => {
      value += ms;
    },
  };
}

/** 写一个条目表到磁盘（绕过存储实例，模拟外部状态）。 */
function writeTable(file, entries) {
  writeFileSync(file, JSON.stringify({ version: 1, entries }), 'utf8');
}

/** 读某个会话的已设置条目；未设置或不可读时返回 `undefined`，便于聚焦条目内容。 */
function readEntry(store, id) {
  const result = store.read(id);
  return result.state === 'set' ? result.entry : undefined;
}

test('文件不存在时读为 none，首次写入懒创建（含父目录），读回 set 条目', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'nested', 'session-models.json');
  const store = createSessionStore({ file });

  assert.deepEqual(store.read('session-a'), { state: 'none' });
  assert.deepEqual(store.all(), {});
  assert.equal(store.corrupt(), false, '文件不存在不算损坏（全新安装不得误现损坏警示）');

  assert.equal(store.write('session-a', 'zai/glm-5.3', 'high'), true);
  assert.deepEqual(store.read('session-a'), { state: 'set', entry: { model: 'zai/glm-5.3', effort: 'high' } });

  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(disk.version, 1);
  assert.deepEqual(Object.keys(disk.entries), ['a']);
  assert.deepEqual(disk.entries.a.model, 'zai/glm-5.3');
  assert.equal(typeof disk.entries.a.updatedAt, 'number');
  assert.equal(store.lastWriteIssue(), undefined);
  assert.equal(store.lastBackupFile(), undefined);
  assert.equal(store.lastBackupKind(), undefined);
});

test('含多斜杠的目标引用原样往返：模型 id 内的斜杠不被切分（design §6.3 格式不变）', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const store = createSessionStore({ file });
  // 目标引用按首斜杠解析 provider（openrouter），模型 id `anthropic/claude-3` 内的斜杠保留。
  const reference = 'openrouter/anthropic/claude-3';
  assert.equal(store.write('session-multi', reference, 'low'), true);
  assert.deepEqual(readEntry(store, 'session-multi'), { model: reference, effort: 'low' });
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(disk.entries.multi.model, reference);
});

test('带与不带 session- 前缀的 id 指向同一条目', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const store = createSessionStore({ file });

  assert.equal(store.write('session-abc', 'zai/glm-5.3'), true);
  assert.deepEqual(readEntry(store, 'abc'), { model: 'zai/glm-5.3', effort: '' });
  assert.deepEqual(readEntry(store, 'session-abc'), { model: 'zai/glm-5.3', effort: '' });

  const other = createSessionStore({ file });
  assert.deepEqual(readEntry(other, 'session-abc'), { model: 'zai/glm-5.3', effort: '' });
});

test('整文件损坏为 corrupt，个别坏条目只让该会话为 damaged，合法条目保留；旧 {model:null} 按未设置不损坏', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');

  writeFileSync(file, '{ not json', 'utf8');
  const broken = createSessionStore({ file });
  assert.deepEqual(broken.read('a'), { state: 'corrupt' });
  assert.deepEqual(broken.all(), {});

  writeFileSync(file, JSON.stringify({ version: 2, entries: { a: { model: 'zai/glm-5.3' } } }), 'utf8');
  assert.deepEqual(createSessionStore({ file }).read('a'), { state: 'corrupt' });

  writeTable(file, {
    a: 'nope',
    b: { model: 5 },
    c: { model: 'zai/glm-5.3', effort: 'low', updatedAt: 7 },
    d: { model: null },
    e: { model: 'p/ok', effort: '', updatedAt: 3 },
  });
  const store = createSessionStore({ file });
  assert.deepEqual(store.all(), {
    c: { model: 'zai/glm-5.3', effort: 'low', updatedAt: 7 },
    e: { model: 'p/ok', effort: '', updatedAt: 3 },
  });
  assert.deepEqual(store.read('a'), { state: 'damaged', damagedKeys: ['a', 'b'] });
  assert.deepEqual(store.read('b'), { state: 'damaged', damagedKeys: ['a', 'b'] });
  assert.deepEqual(store.read('c'), { state: 'set', entry: { model: 'zai/glm-5.3', effort: 'low' } });
  assert.deepEqual(store.read('d'), { state: 'none' }, '旧版 {model:null} 按未选择处理，不算损坏');
  assert.deepEqual(store.read('e'), { state: 'set', entry: { model: 'p/ok', effort: '' } });
  assert.deepEqual(store.read('missing'), { state: 'none' });
  assert.equal(store.corrupt(), false, '个别坏条目不算整文件损坏');
});

test('清除删除条目而非写空值；条目不存在的健康文件不重写，清除不占容量', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const store = createSessionStore({ file });

  assert.equal(store.write('s', 'p/m1'), true);
  assert.equal(store.clear('s'), true);
  assert.deepEqual(store.read('s'), { state: 'none' });
  assert.deepEqual(store.all(), {});
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.s, undefined, '不写 {model:null} 空值条目');
  assert.equal(store.clear('s'), true);
  assert.equal(store.clear(''), false);
  assert.equal(store.write('s', null), false, '写入 null 被拒，清除只走 clear');
  assert.deepEqual(store.read('s'), { state: 'none' });
});

test('容量不足明确拒存新条目，不按更新时间淘汰既有选择；清除释放容量', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const clock = makeClock();
  const store = createSessionStore({ file, max: 3, now: clock.now });

  assert.equal(store.write('s1', 'p/m1'), true);
  clock.advance(10);
  assert.equal(store.write('s2', 'p/m2'), true);
  clock.advance(10);
  assert.equal(store.write('s3', 'p/m3'), true);
  clock.advance(10);

  // 表已满：新会话条目明确拒存，既有条目（含更旧的）原样保留——不按 updatedAt 淘汰。
  assert.equal(store.write('s4', 'p/m4'), false);
  assert.deepEqual(store.lastWriteIssue(), { issue: 'capacity-full' });
  assert.deepEqual(Object.keys(store.all()).sort(), ['s1', 's2', 's3']);
  assert.deepEqual(readEntry(store, 's1'), { model: 'p/m1', effort: '' });

  // 更新已有条目不增加条目数，满表仍允许。
  assert.equal(store.write('s1', 'p/m1b', 'low'), true);
  assert.deepEqual(readEntry(store, 's1'), { model: 'p/m1b', effort: 'low' });
  assert.deepEqual(Object.keys(store.all()).sort(), ['s1', 's2', 's3']);

  // 清除删除条目并释放容量；新会话条目恢复可存；拒存原因在下一次写尝试时重置。
  assert.equal(store.clear('s2'), true);
  assert.deepEqual(store.read('s2'), { state: 'none' });
  assert.equal(store.lastWriteIssue(), undefined);
  assert.equal(store.write('s4', 'p/m4'), true);
  assert.equal(store.lastWriteIssue(), undefined);
  assert.deepEqual(readEntry(store, 's4'), { model: 'p/m4', effort: '' });
  assert.deepEqual(Object.keys(store.all()).sort(), ['s1', 's3', 's4']);
});

test('容量拒存后重启仍读回全部既有显式选择（会话选择存储容量：长期会话不退路由）', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const clock = makeClock();
  const store = createSessionStore({ file, max: 3, now: clock.now });

  for (const id of ['a', 'b', 'c']) {
    assert.equal(store.write(id, `p/${id}`), true);
    clock.advance(10);
  }
  assert.equal(store.write('newcomer', 'p/new'), false);
  assert.deepEqual(store.lastWriteIssue(), { issue: 'capacity-full' });

  // 「重启」＝新实例直接读同一文件：三条显式选择都在，未被新增会话挤掉。
  const reopened = createSessionStore({ file, max: 3 });
  for (const id of ['a', 'b', 'c']) {
    assert.deepEqual(readEntry(reopened, id), { model: `p/${id}`, effort: '' });
  }
  assert.deepEqual(reopened.read('newcomer'), { state: 'none' });
  assert.equal(reopened.write('another', 'p/x'), false);
  assert.deepEqual(reopened.lastWriteIssue(), { issue: 'capacity-full' });
});

test('原子写失败不破坏旧文件，写返回 false', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const store = createSessionStore({ file });

  assert.equal(store.write('s', 'p/m1'), true);
  const before = readFileSync(file, 'utf8');

  mkdirSync(`${file}.tmp`);
  assert.equal(store.write('s', 'p/m2'), false);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.deepEqual(readEntry(store, 's'), { model: 'p/m1', effort: '' });
  assert.deepEqual(readEntry(createSessionStore({ file }), 's'), { model: 'p/m1', effort: '' });
});

test('文件路径不可用时读为 unreadable/none、写返回 false，且不抛异常', (t) => {
  const dir = makeDir(t);
  const broken = createSessionStore({ file: dir });

  assert.deepEqual(broken.read('s'), { state: 'unreadable' });
  assert.deepEqual(broken.all(), {});
  assert.equal(broken.write('s', 'p/m1'), false);
  // 读失败未恢复时 clear 保守拒绝（file 是目录抛 EISDIR，归读失败，不洗白缓存）。
  assert.equal(broken.clear('s'), false);

  const missing = createSessionStore({});
  assert.deepEqual(missing.read('s'), { state: 'none' });
  assert.deepEqual(missing.all(), {});
  assert.equal(missing.write('s', 'p/m1'), false);
  assert.equal(missing.clear('s'), false);
});

test('读缓存 1 s 内不重读文件；写入成功后立即生效', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const clock = makeClock();
  const store = createSessionStore({ file, now: clock.now });

  assert.equal(store.write('s', 'p/m1'), true);
  writeTable(file, { s: { model: 'p/m2', effort: '', updatedAt: 1 } });

  assert.deepEqual(readEntry(store, 's'), { model: 'p/m1', effort: '' });
  clock.advance(READ_TTL_MS);
  assert.deepEqual(readEntry(store, 's'), { model: 'p/m2', effort: '' });

  assert.equal(store.write('s', 'p/m3'), true);
  assert.deepEqual(readEntry(store, 's'), { model: 'p/m3', effort: '' });
});

test('写入参数不合法时返回 false，不落盘', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const store = createSessionStore({ file });

  assert.equal(store.write('', 'p/m1'), false);
  assert.equal(store.write('s', 5), false);
  assert.equal(store.write('s', '   '), false);
  assert.equal(store.write('s', null), false);
  assert.deepEqual(store.all(), {});
});

test('读失败不当作空表底本：恢复后 1 秒缓存内写入保留原有条目', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const backup = `${file}.bak`;
  const clock = makeClock();
  const store = createSessionStore({ file, now: clock.now });

  writeTable(file, {
    A: { model: 'p/a', effort: '', updatedAt: 1 },
    B: { model: 'p/b', effort: '', updatedAt: 2 },
  });
  renameSync(file, backup);
  mkdirSync(file); // 目录占位：读抛 EISDIR（非 ENOENT），即父级反例形态。
  assert.deepEqual(store.read('A'), { state: 'unreadable' }); // 读失败按不阻断审批呈现，但打上不可读标记。
  rmTree(file);
  renameSync(backup, file);
  clock.advance(500); // 仍在 1 秒读缓存窗口内。
  assert.equal(store.write('C', 'p/c'), true);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries).sort(), ['A', 'B', 'C']);
});

test('读失败未恢复时写入保守拒绝：返回 false 且原文件字节不动', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const backup = `${file}.bak`;
  const store = createSessionStore({ file });

  writeTable(file, { A: { model: 'p/a', effort: '', updatedAt: 1 } });
  renameSync(file, backup);
  mkdirSync(file);
  const before = readFileSync(backup, 'utf8');
  assert.equal(store.write('C', 'p/c'), false);
  assert.equal(store.write('D', 'p/d'), false); // 持续失败：每次写各重读一次，均拒绝且不刷节流。
  rmTree(file);
  renameSync(backup, file);
  assert.equal(readFileSync(file, 'utf8'), before); // 原文件逐字节未动。
});

test('读失败窗口内 clear 拒绝且不洗白缓存', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const backup = `${file}.bak`;
  const clock = makeClock();
  const store = createSessionStore({ file, now: clock.now });

  writeTable(file, {
    A: { model: 'p/a', effort: '', updatedAt: 1 },
    B: { model: 'p/b', effort: '', updatedAt: 2 },
  });
  renameSync(file, backup);
  mkdirSync(file);
  assert.deepEqual(store.read('A'), { state: 'unreadable' });
  assert.equal(store.clear('A'), false); // 保守拒绝：不把失败缓存洗白成干净空表。
  rmTree(file);
  renameSync(backup, file);
  clock.advance(READ_TTL_MS);
  assert.deepEqual(readEntry(store, 'A'), { model: 'p/a', effort: '' }); // 恢复后仍读得到原表。
  assert.equal(store.write('C', 'p/c'), true);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries).sort(), ['A', 'B', 'C']);
});

test('普通新增对照：既有表上写入新键不丢旧键', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const store = createSessionStore({ file });

  writeTable(file, {
    A: { model: 'p/a', effort: '', updatedAt: 1 },
    B: { model: 'p/b', effort: '', updatedAt: 2 },
  });
  assert.equal(store.write('C', 'p/c'), true);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries).sort(), ['A', 'B', 'C']);
});

test('整文件损坏写入：先逐字节备份再按空表重建，lastBackupKind=corrupt，成功后台 clean', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const store = createSessionStore({ file });

  writeFileSync(file, '{ not json', 'utf8');
  assert.deepEqual(store.read('C'), { state: 'corrupt' });
  assert.equal(store.write('C', 'p/c'), true); // 解析失败＝整文件损坏，写入前先备份再重建。
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(disk.entries), ['C']);
  const backups = readdirSync(join(dir, 'session-models-backups'));
  assert.equal(backups.length, 1, '损坏的原文件留下一份备份');
  assert.equal(store.lastBackupFile(), backups[0]);
  assert.equal(store.lastBackupKind(), 'corrupt');
  assert.deepEqual(store.read('C'), { state: 'set', entry: { model: 'p/c', effort: '' } });
  assert.equal(store.corrupt(), false);
  assert.equal(store.lastWriteIssue(), undefined);
});

test('部分条目损坏：写入先备份原文件，保留合法条目并去掉坏条目，lastBackupKind=damaged', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const original = JSON.stringify({ version: 1, entries: { good: { model: 'p/g', effort: 'low', updatedAt: 1 }, bad: { nope: 1 } } });
  writeFileSync(file, original, 'utf8');
  const store = createSessionStore({ file });
  assert.deepEqual(store.read('good'), { state: 'set', entry: { model: 'p/g', effort: 'low' } });
  assert.deepEqual(store.read('bad'), { state: 'damaged', damagedKeys: ['bad'] });

  assert.equal(store.write('new', 'p/n'), true);
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(disk.entries).sort(), ['good', 'new']);
  assert.deepEqual(readEntry(store, 'good'), { model: 'p/g', effort: 'low' });
  assert.equal(store.lastBackupKind(), 'damaged');
  assert.equal(readFileSync(join(dir, 'session-models-backups', store.lastBackupFile()), 'utf8'), original);
  // ISS-672：重建后受影响会话继续读到 damaged 与重选提示，直到该会话被显式写入。
  assert.deepEqual(disk.lost, ['bad'], '重建后的文件顶层保留丢失键');
  assert.deepEqual(store.read('bad'), { state: 'damaged', damagedKeys: ['bad'] }, '保存其他会话不丢坏条目的重选提示');
  assert.deepEqual(store.lostSessions(), ['bad']);
  // 重启后（新实例）仍从文件顶层 lost 读到 damaged 与同一提示。
  const reopened = createSessionStore({ file });
  assert.deepEqual(reopened.read('bad'), { state: 'damaged', damagedKeys: ['bad'] });
  assert.deepEqual(reopened.lostSessions(), ['bad']);
  assert.equal(reopened.write('bad', 'p/b'), true, '显式重选受影响会话');
  assert.deepEqual(reopened.read('bad'), { state: 'set', entry: { model: 'p/b', effort: '' } });
  assert.deepEqual(reopened.lostSessions(), [], '重选后清除丢失键');
  assert.equal('lost' in JSON.parse(readFileSync(file, 'utf8')), false);
  assert.equal(reopened.corrupt(), false);
});

test('损坏判定与标记：语法错/根非对象/version≠1/entries 非对象/空文件/BOM 标损坏，个别坏条目只跳过', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const store = createSessionStore({ file });
  const cases = [
    '{ not json',
    '[]',
    '{"version":2,"entries":{}}',
    '{"entries":[]}',
    '{"version":1}',
    '',
    '\uFEFF{"version":1,"entries":{}}',
  ];
  for (const [index, text] of cases.entries()) {
    writeFileSync(file, text, 'utf8');
    assert.deepEqual(store.read('a'), { state: 'corrupt' }, `形态 ${index} 读为整文件损坏`);
    assert.equal(store.corrupt(), true, `形态 ${index}（${JSON.stringify(text.slice(0, 20))}）必须标记损坏`);
  }
  // 个别坏条目不牵连整体：表仍算健康，合法条目照常读（新实例避开上一形态的读缓存）。
  writeTable(file, { good: { model: 'p/g', effort: '', updatedAt: 1 }, bad: { nope: 1 } });
  const fresh = createSessionStore({ file });
  assert.equal(fresh.corrupt(), false);
  assert.deepEqual(fresh.read('good'), { state: 'set', entry: { model: 'p/g', effort: '' } });
});

test('状态检查绕过读缓存：缓存窗口内外都会读到最新磁盘损坏', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const clock = makeClock(5_000_000);
  const store = createSessionStore({ file, now: clock.now });
  writeTable(file, { a: { model: 'p/a', effort: '', updatedAt: 1 } });
  assert.deepEqual(readEntry(store, 'a'), { model: 'p/a', effort: '' });
  writeFileSync(file, '{ corrupted json!!!', 'utf8');
  clock.advance(READ_TTL_MS - 1);
  assert.equal(store.corrupt(), true, 'TTL 缓存未过期也必须发现外部损坏');
  assert.deepEqual(store.read('a'), { state: 'corrupt' }, '损坏检查后不再返回旧条目');
});

test('损坏保存＝先逐字节备份原文件再空表重建：备份字节一致、标记立即清除', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const clock = makeClock(5_000_000);
  const store = createSessionStore({ file, now: clock.now });
  const bytes = Buffer.from('\uFEFF{"version":1,"entries":{"a":{"mo', 'utf8');

  writeFileSync(file, bytes);
  assert.equal(store.corrupt(), true, '读取时标记损坏');
  assert.equal(store.write('session-b', 'p/b', 'low'), true);
  // 重建后的新表只有本次写入的条目；不声称恢复旧值。
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(disk.entries), ['b']);
  assert.equal(store.corrupt(), false, '成功写入后损坏标记立即清除');
  const backup = join(dir, 'session-models-backups', store.lastBackupFile());
  assert.ok(/^session-models\.corrupt-\d{8}T\d{9}(-\d{2})?\.json$/u.test(store.lastBackupFile()), '备份命名含本地毫秒时间戳');
  assert.ok(readFileSync(backup).equals(bytes), '备份逐字节等于原文件');
  assert.equal(store.lastWriteIssue(), undefined, '成功路径无拒写原因');
});

test('保存时字节复检：外部已修复则按修复后的表续写不备份；复检时文件已不存在则直接空表', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const clock = makeClock(5_000_000);
  const store = createSessionStore({ file, now: clock.now });

  writeFileSync(file, 'totally broken', 'utf8');
  assert.equal(store.corrupt(), true);
  // 标记与保存之间外部把文件修复为合法表：不备份，旧条目保留并续写新键。
  writeTable(file, { A: { model: 'p/a', effort: '', updatedAt: 1 } });
  assert.equal(store.write('B', 'p/b'), true);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries).sort(), ['A', 'B']);
  assert.equal(store.lastBackupFile(), undefined, '外部已修复时不产生备份');
  assert.equal(existsSync(join(dir, 'session-models-backups')), false);

  // 复检时文件已被外部删除：不存在不算损坏，直接以空表落盘。
  writeFileSync(file, 'broken again', 'utf8');
  clock.advance(READ_TTL_MS);
  assert.equal(store.corrupt(), true);
  rmSync(file);
  assert.equal(store.write('C', 'p/c'), true);
  assert.equal(store.lastBackupFile(), undefined, '文件不存在时无可备份字节');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries), ['C']);
});

test('同毫秒备份冲突追加两位零填充序号（跨实例同毫秒）', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const first = createSessionStore({ file, now: () => 5_000_000 });
  const second = createSessionStore({ file, now: () => 5_000_000 });

  writeFileSync(file, 'broken 1', 'utf8');
  assert.equal(first.write('a', 'p/a'), true);
  writeFileSync(file, 'broken 2', 'utf8');
  assert.equal(second.write('b', 'p/b'), true);
  const backups = readdirSync(join(dir, 'session-models-backups')).sort();
  assert.equal(backups.length, 2);
  assert.match(backups[0], /-\d{2}\.json$/u, '备份名恒带两位零填充序号');
  assert.match(backups[1], /-\d{2}\.json$/u, '第二份同毫秒备份序号递增');
  assert.ok(backups[0] < backups[1], '同一毫秒内字典序＝创建序（保留清点删最旧不删错）');
});

test('备份保留清点：按文件名删最旧保留 3 份，崩溃残留 .tmp 回收，删除失败经 onIssue 留痕不阻断', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const backupDir = join(dir, 'session-models-backups');
  const issues = [];
  const clock = makeClock(Date.UTC(2025, 0, 5));
  const store = createSessionStore({ file, now: clock.now, onIssue: (issue) => issues.push(issue) });

  // 预置 4 份备份：最旧的一份做成目录（删除必然失败）＋一个崩溃残留的临时文件。
  mkdirSync(backupDir, { recursive: true });
  const names = ['20240101T000000000', '20240102T000000000', '20240103T000000000', '20240104T000000000']
    .map((stamp) => `session-models.corrupt-${stamp}.json`);
  mkdirSync(join(backupDir, names[0]));
  for (const name of names.slice(1)) writeFileSync(join(backupDir, name), 'old');
  writeFileSync(join(backupDir, `${names[3]}.tmp`), 'crash leftover');

  writeFileSync(file, 'broken', 'utf8');
  assert.equal(store.write('a', 'p/a'), true);
  const kept = readdirSync(backupDir).sort();
  // 5 份候选（4 份预置＋本次新增）：保留最新 3 份；20240102 删除成功、20240101（目录）删除失败留原地。
  assert.deepEqual(kept, [names[0], names[2], names[3], store.lastBackupFile()].sort(), '保留最近 3 份＋删除失败的目录仍在');
  assert.equal(kept.includes(`${names[3]}.tmp`), false, '崩溃残留的备份临时文件一并回收');
  assert.equal(kept.includes(names[1]), false, '最旧的普通备份被删');
  assert.equal(kept.length, 4, '3 份保留＋1 份删除失败的目录');
  assert.equal(issues.length, 1, '删除失败只留痕一次');
  assert.equal(issues[0].event, 'backup-retention-delete-failed');
  assert.equal(issues[0].file, names[0]);
  assert.match(store.lastBackupFile(), /^session-models\.corrupt-2025/u, '清点失败不阻断本次保存');
});

test('备份失败拒写：备份目录被文件占位时保留原文件原字节，lastWriteIssue 记 backup-failed', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const bytes = Buffer.from('{"version":1, broken', 'utf8');
  const store = createSessionStore({ file });
  writeFileSync(file, bytes);
  writeFileSync(join(dir, 'session-models-backups'), 'occupied', 'utf8');

  assert.equal(store.write('a', 'p/a'), false, '备份失败必须拒绝写入');
  const issue = store.lastWriteIssue();
  assert.equal(issue.issue, 'backup-failed');
  assert.match(issue.error, /备份目录不可创建/u);
  assert.ok(readFileSync(file).equals(bytes), '原文件字节原样保留');
  assert.equal(store.corrupt(), true, '损坏标记保持，不因拒写洗白');
  assert.equal(store.lastBackupFile(), undefined);
  assert.equal(store.lastBackupKind(), undefined);

  // 部分损坏且备份失败同样拒写，原文件与合法条目不动，损坏状态保持。
  const partialFile = join(dir, 'partial', 'session-models.json');
  mkdirSync(join(dir, 'partial'), { recursive: true });
  const partialBytes = JSON.stringify({ version: 1, entries: { good: { model: 'p/g', effort: '', updatedAt: 1 }, bad: { nope: 1 } } });
  writeFileSync(partialFile, partialBytes, 'utf8');
  writeFileSync(join(dir, 'partial', 'session-models-backups'), 'occupied', 'utf8');
  const partial = createSessionStore({ file: partialFile });
  assert.equal(partial.write('new', 'p/n'), false);
  assert.equal(partial.lastWriteIssue().issue, 'backup-failed');
  assert.equal(readFileSync(partialFile, 'utf8'), partialBytes);
  assert.deepEqual(partial.read('bad'), { state: 'damaged', damagedKeys: ['bad'] });
});

test('clear 在损坏文件上先备份再落盘空表恢复文件健康，lastBackupKind=corrupt', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const store = createSessionStore({ file });

  writeFileSync(file, 'broken beyond repair', 'utf8');
  assert.equal(store.corrupt(), true);
  assert.equal(store.clear('whoever'), true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).entries, {}, '空表落盘，文件恢复健康');
  assert.equal(store.corrupt(), false);
  assert.match(store.lastBackupFile(), /^session-models\.corrupt-/u, '清除前同样先备份');
  assert.equal(store.lastBackupKind(), 'corrupt');
});

test('clear 在部分损坏文件上保留合法条目、删目标键并备份原文件，lastBackupKind=damaged', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const original = JSON.stringify({
    version: 1,
    entries: { a: { model: 'p/a', effort: '', updatedAt: 1 }, b: { model: 'p/b', effort: '', updatedAt: 2 }, bad: { nope: 1 } },
  });
  writeFileSync(file, original, 'utf8');
  const store = createSessionStore({ file });
  assert.equal(store.clear('a'), true);
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(disk.entries), ['b']);
  assert.deepEqual(store.read('a'), { state: 'none' });
  assert.deepEqual(readEntry(store, 'b'), { model: 'p/b', effort: '' });
  // ISS-672：保存/清除其他会话后坏条目仍读为 damaged，直到该会话被显式写入或清除。
  assert.deepEqual(disk.lost, ['bad']);
  assert.deepEqual(store.read('bad'), { state: 'damaged', damagedKeys: ['bad'] });
  assert.equal(store.lastBackupKind(), 'damaged');
  assert.equal(readFileSync(join(dir, 'session-models-backups', store.lastBackupFile()), 'utf8'), original);
  assert.equal(store.clear('bad'), true);
  assert.deepEqual(store.read('bad'), { state: 'none' });
  assert.equal('lost' in JSON.parse(readFileSync(file, 'utf8')), false);
});

test('保存前核实回归：读缓存窗口内的外部损坏不被健康缓存掩盖——先备份损坏字节再空表重建', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const clock = makeClock(5_000_000);
  const store = createSessionStore({ file, now: clock.now });

  writeTable(file, { prior: { model: 'p/prior', effort: '', updatedAt: 1 } });
  assert.deepEqual(readEntry(store, 'prior'), { model: 'p/prior', effort: '' }, '健康读入缓存');
  const corruptBytes = Buffer.from('BROKEN_AFTER_CACHED_READ', 'utf8');
  writeFileSync(file, corruptBytes, 'utf8'); // 窗口内外部损坏（验收探针场景）。
  clock.advance(1); // 仍在 READ_TTL_MS 内。
  assert.equal(store.write('next', 'p/next'), true, '写入前按当前字节复检，不因缓存健康跳过');
  const backup = join(dir, 'session-models-backups', store.lastBackupFile());
  assert.ok(readFileSync(backup).equals(corruptBytes), '损坏原字节逐字节备份，不以健康缓存静默覆盖');
  assert.deepEqual(
    Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries),
    ['next'],
    '重建后新表只含本次写入，缓存里的旧条目不当底本续写',
  );
  assert.equal(store.corrupt(), false, '重建后损坏标记清除');
  assert.equal(store.lastBackupKind(), 'corrupt');
});

test('保存前核实回归：clear 同样不吃读缓存——窗口内损坏先备份损坏字节再空表恢复', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const clock = makeClock(5_000_000);
  const store = createSessionStore({ file, now: clock.now });

  writeTable(file, { a: { model: 'p/a', effort: '', updatedAt: 1 } });
  store.all(); // 健康读入缓存。
  const corruptBytes = Buffer.from('{"version":1,"entries":{ broken', 'utf8');
  writeFileSync(file, corruptBytes, 'utf8');
  clock.advance(1);
  assert.equal(store.clear('a'), true);
  assert.ok(
    readFileSync(join(dir, 'session-models-backups', store.lastBackupFile())).equals(corruptBytes),
    '备份的是复检到的损坏字节',
  );
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).entries, {});
});

test('保存前核实回归：窗口内外部换写另一张合法表——底本取当前磁盘表，不吃缓存', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const clock = makeClock(5_000_000);
  const store = createSessionStore({ file, now: clock.now });

  writeTable(file, { stale: { model: 'p/stale', effort: '', updatedAt: 1 } });
  store.all(); // 健康读入缓存。
  writeTable(file, { fresh: { model: 'p/fresh', effort: '', updatedAt: 2 } }); // 外部换写合法表。
  clock.advance(1);
  assert.equal(store.write('next', 'p/next'), true);
  assert.deepEqual(
    Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries).sort(),
    ['fresh', 'next'],
    '续写以复检到的当前表为底本',
  );
  assert.equal(store.lastBackupFile(), undefined, '合法表不备份');
  assert.equal(existsSync(join(dir, 'session-models-backups')), false);
});

test('备份序号单调回归：同一毫秒多轮损坏重建不复用被清点删掉的名字', (t) => {
  const dir = makeDir(t);
  const file = join(dir, 'session-models.json');
  const clock = makeClock(6_000_000); // 冻结时钟：五轮损坏重建全部落在同一毫秒。
  const store = createSessionStore({ file, now: clock.now });

  for (let round = 0; round < 5; round += 1) {
    writeFileSync(file, Buffer.from(`BROKEN_ROUND_${round}`, 'utf8')); // 外部损坏。
    assert.equal(store.write(`k${round}`, 'p/m'), true, `第 ${round + 1} 轮保存成功`);
  }
  const backupDir = join(dir, 'session-models-backups');
  const kept = readdirSync(backupDir).sort();
  assert.deepEqual(
    kept.map((name) => /-(\d{2})\.json$/u.exec(name)[1]),
    ['02', '03', '04'],
    '保留集＝该毫秒最新三份：序号单调不复用，清点删的才是真最旧（首轮 -00 起步，第 4/5 轮各删一份最旧）',
  );
  for (const name of kept) {
    assert.ok(existsSync(join(backupDir, name)), `保留备份 ${name} 在盘`);
  }
  assert.ok(existsSync(join(backupDir, store.lastBackupFile())), 'lastBackupFile 指向在盘文件');
});
