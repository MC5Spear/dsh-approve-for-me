import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRestrictedReader, RestrictedReadError, RESTRICTED_READ_ERROR_CODES } from '../lib/restricted-read.js';
import { createDirectoryBinding } from '../lib/restricted-read-binding.js';
import { createLocalEvidenceSession } from '../lib/local-evidence.js';
import {
  ROOT_PATH,
  ROOT_NT_NAME,
  ROOT_DEVICE_PATH,
  IO_REPARSE_TAG_SYMLINK,
  FILE_OPEN_REPARSE_POINT,
  FakeKoffi,
  dirNode,
  fileNode,
  reparseDir,
  reparseFile,
  makeFake,
  makeReader,
  codeOf,
} from './helpers/fake-koffi.mjs';

/**
 * 受限读取适配器测试（design §3.4「读取对象的保证」）。
 *
 * 假 koffi 与虚拟文件系统样本在 test/helpers/fake-koffi.mjs（与本地取证绑定测试共用）；
 * 真机行为（真实 koffi＋真实文件系统）明确不在本文件范围，属 design §3.4／§11.3 的
 * 真机核验清单。
 */

// ---- 用例 ----

test('T1 逐段相对打开参数形状：RootDirectory＋单段名，绝无完整路径拼接', async () => {
  const fake = makeFake();
  const reader = await makeReader(fake);
  try {
    const opened = await reader.openFile(['docs', 'deep', 'x.txt']);
    assert.equal(opened.sizeBytes, 7);
    const opens = fake.opens();
    assert.equal(opens.length, 4, '根＋docs＋deep＋x.txt 共四次 NtCreateFile');
    const [rootOpen, docsOpen, deepOpen, fileOpen] = opens;
    // 根：唯一一次完整 NT 名打开。
    assert.equal(rootOpen.parentHandle, null);
    assert.equal(rootOpen.name, ROOT_NT_NAME);
    assert.notEqual(rootOpen.createOptions & 0x1, 0, '根按目录打开');
    assert.notEqual(rootOpen.createOptions & FILE_OPEN_REPARSE_POINT, 0, '根也不跟随 reparse');
    // 后续每段：父句柄相对＋单段名（无分隔符、无完整路径）。
    assert.equal(fake.handleToName.get(docsOpen.parentHandle), 'root');
    assert.equal(docsOpen.name, 'docs');
    assert.equal(fake.handleToName.get(deepOpen.parentHandle), 'docs');
    assert.equal(deepOpen.name, 'deep');
    assert.equal(fake.handleToName.get(fileOpen.parentHandle), 'deep');
    assert.equal(fileOpen.name, 'x.txt');
    for (const open of opens.slice(1)) {
      assert.notEqual(open.parentHandle, null, '相对打开必须携带 RootDirectory');
      assert.ok(!open.name.includes('\\') && !open.name.includes('/'), '段名不含分隔符');
    }
    // 共享模式全开＋只打开（不创建）。
    assert.equal(rootOpen.share, 7);
    assert.equal(rootOpen.disposition, 1);
    // 期望访问逐位：读数据/列目录（0x1）＋读属性（0x80）＋SYNCHRONIZE（0x100000）；
    // 打开选项带同步等待位（0x20）。任何多出的访问位都按越权红。
    for (const open of opens) {
      assert.equal(open.desired, 0x100081, '只读期望访问位集');
      assert.notEqual(open.createOptions & 0x20, 0, 'FILE_SYNCHRONOUS_IO_NONALERT');
    }
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();
});

test('T2 段拒绝：`..`／分隔符／NT 前缀／流冒号／空段，不触碰 FFI', async () => {
  const fake = makeFake();
  const reader = await makeReader(fake);
  try {
    const bad = [
      ['..'], ['.'], [''], ['a/b'], ['a\\b'], ['??\\c'], ['\\??\\C:\\x'],
      ['\\Device\\FakeVolume'], ['a:b'], ['a\\'], [null], [7],
    ];
    for (const segments of bad) {
      assert.equal(await codeOf(reader.openFile(segments)), 'invalid-segment', JSON.stringify(segments));
    }
    assert.equal(fake.opens().length, 1, '只有根打开，恶意段不产生任何 NtCreateFile');
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();
});

test('T2b 绑定层路径逃逸：绝对／盘符／UNC／`..`／点段按 path-escape 拒绝', async () => {
  const fake = makeFake();
  const binding = createDirectoryBinding({ koffi: fake });
  try {
    const root = await binding.registerRoot({ rootPath: ROOT_PATH });
    const bad = [
      'a/../b', '../x', 'a/../../b', 'C:\\work\\root\\a.txt', 'C:/work/root/a.txt',
      '\\\\server\\share\\a.txt', '/abs/a.txt', './a.txt', 'a/./b',
    ];
    for (const relativePath of bad) {
      assert.equal(await codeOf(binding.openFile({ root: root.bindingId, relativePath })), 'path-escape', relativePath);
    }
    assert.equal(fake.opens().length, 1, '逃逸路径不产生 NtCreateFile');
  } finally {
    await binding.dispose();
  }
  fake.assertNoLeaks();
});

test('T3 reparse 打开被拒：中间链遇到挂载点即拒，句柄当场回收', async () => {
  const fake = makeFake();
  const reader = await makeReader(fake);
  try {
    assert.equal(await codeOf(reader.openFile(['link', 'x.txt'])), 'reparse-refused');
    const names = fake.opens().map((open) => open.name);
    assert.ok(names.includes('link'), '挂载点按 FILE_OPEN_REPARSE_POINT 打开自身');
    assert.ok(!names.includes('x.txt'), '拒绝后不再打开后续段');
    assert.equal(fake.liveHandleFor('link'), null, '挂载点句柄当场回收，不在打开表');
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();
});

test('T4 符号链接 tag 核验拒绝：终段与根自身都不可作为绑定对象', async () => {
  const fake = makeFake();
  const reader = await makeReader(fake);
  try {
    assert.equal(await codeOf(reader.openFile(['sym'])), 'reparse-refused', '文件符号链接终段拒绝');
    assert.equal(await codeOf(reader.openDir(['link'])), 'reparse-refused', '目录挂载点终段拒绝');
  } finally {
    await reader.dispose();
  }
  // 根自身是 reparse（例如授权给了一个联结点路径）：创建即拒，不留句柄。
  const fakeRoot = new FakeKoffi();
  const junctionRoot = reparseDir('junction-root', IO_REPARSE_TAG_SYMLINK);
  junctionRoot.devicePath = '\\Device\\FakeVolume\\junction';
  fakeRoot.rootsByNtName.set('\\??\\c:\\work\\junction', junctionRoot);
  assert.equal(
    await codeOf(createRestrictedReader({ koffi: fakeRoot, rootPath: 'C:\\work\\junction' })),
    'reparse-refused',
  );
  fake.assertNoLeaks();
  fakeRoot.assertNoLeaks();
});

test('T5 同句柄读取与目录枚举：读取/枚举句柄即打开句柄，路径不再出现', async () => {
  const fake = makeFake();
  const reader = await makeReader(fake);
  try {
    const file = await reader.openFile(['a.txt']);
    assert.equal(file.sizeBytes, 100000);
    const fileHandle = fake.liveHandleFor('a.txt');
    assert.ok(fileHandle !== null, 'a.txt 句柄在表');
    const first = await reader.read(file.id, 0, 65536);
    assert.equal(first.bytes.length, 65536);
    assert.equal(first.bytes[0], 0x41);
    assert.equal(first.nextOffset, 65536);
    assert.equal(first.eof, false);
    const second = await reader.read(file.id, 65536, 65536);
    assert.equal(second.bytes.length, 34464);
    assert.equal(second.bytes[0], 0x42);
    assert.equal(second.eof, true);
    const reads = fake.callsOf('NtReadFile');
    assert.equal(reads.length, 2);
    for (const call of reads) {
      assert.equal(call.handle, fileHandle, '读取发生在打开句柄上');
    }
    // 请求超限按 64 KiB 封顶；越过 EOF 返回空字节。
    const big = await reader.read(file.id, 0, 200000);
    assert.equal(big.bytes.length, 65536);
    const tail = await reader.read(file.id, 100000, 4096);
    assert.equal(tail.bytes.length, 0);
    assert.equal(tail.eof, true);

    // 目录枚举：同句柄、分页不丢条目、`.`/`..` 过滤、reparse 标记可见。
    const dir = await reader.openDir(['bigdir']);
    const dirHandle = fake.liveHandleFor('bigdir');
    const page1 = await reader.list(dir.id, 3);
    assert.deepEqual(page1.entries.map((entry) => entry.name), ['f1.txt', 'f2.txt', 'f3.txt']);
    assert.equal(page1.done, false, '还有余量');
    const page2 = await reader.list(dir.id, 200);
    assert.deepEqual(page2.entries.map((entry) => entry.name), ['f4.txt', 'f5.txt']);
    assert.equal(page2.done, true);
    const scans = fake.callsOf('NtQueryDirectoryFile');
    assert.ok(scans.length >= 2);
    assert.equal(scans[0].restartScan, 1, '首扫 RestartScan');
    for (const scan of scans.slice(1)) assert.equal(scan.restartScan, 0, '续扫不重启');
    for (const scan of scans) assert.equal(scan.handle, dirHandle, '枚举发生在打开句柄上');
    const rootDir = await reader.openDir([]);
    const rootList = await reader.list(rootDir.id, 200);
    const rootNames = rootList.entries.map((entry) => entry.name).sort();
    assert.deepEqual(rootNames, ['a.txt', 'bigdir', 'docs', 'link', 'note.md', 'sym']);
    const linkEntry = rootList.entries.find((entry) => entry.name === 'link');
    assert.equal(linkEntry.isDirectory, true);
    assert.equal(linkEntry.isReparsePoint, true, '枚举条目可见 reparse 标记（列名不算读正文）');
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();
});

test('T6 取消行为：迟到结果丢弃、不再发起新调用、句柄全部回收', async () => {
  const fake = makeFake();
  const controller = new AbortController();
  fake.attachSignal(controller.signal);
  const reader = await makeReader(fake, { signal: controller.signal });
  const file = await reader.openFile(['a.txt']);
  fake.setDelay('NtReadFile', 80);
  const pending = reader.read(file.id, 0, 16);
  const abortTimer = setTimeout(() => controller.abort(), 10);
  try {
    assert.equal(await codeOf(pending), 'cancelled', '迟到结果按取消结算');
    // 取消后：一切操作立即取消，不触达 FFI（假件把非 NtClose 新调用记为违规）。
    assert.equal(await codeOf(reader.read(file.id, 0, 16)), 'cancelled');
    assert.equal(await codeOf(reader.openFile(['note.md'])), 'cancelled');
    assert.equal(await codeOf(reader.list(file.id, 10)), 'cancelled');
  } finally {
    clearTimeout(abortTimer);
  }
  await reader.dispose();
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('T7 错误码闭集：全部失败面都落在闭集内，message 不携带范围外信息', async () => {
  const codes = new Set();
  const collect = async (promise) => codes.add(await codeOf(promise));

  const fake = makeFake();
  const reader = await makeReader(fake);
  try {
    await collect(reader.openFile(['missing.txt']));
    await collect(reader.openFile(['nodir', 'x.txt']));
    await collect(reader.openFile(['docs']));
    await collect(reader.openDir(['a.txt']));
    await collect(reader.openFile(['..']));
    await collect(reader.openFile(['sym']));
    const file = await reader.openFile(['a.txt']);
    await collect(reader.read('h999999', 0, 16));
    await collect(reader.list(file.id, 10));
    const dir = await reader.openDir(['docs']);
    await collect(reader.read(dir.id, 0, 16));
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();

  const capped = makeFake();
  const cappedReader = await makeReader(capped, { maxOpenObjects: 2 });
  try {
    await cappedReader.openFile(['a.txt']);
    await cappedReader.openFile(['note.md']);
    await collect(cappedReader.openFile(['docs', 'a.txt']));
  } finally {
    await cappedReader.dispose();
  }
  capped.assertNoLeaks();

  const forced = makeFake();
  const forcedReader = await makeReader(forced);
  let channelMessage = '';
  try {
    forced.setStatusOnce('NtCreateFile', 0xC0000001);
    await collect(forcedReader.openFile(['a.txt']));
    const file = await forcedReader.openFile(['note.md']);
    forced.setStatusOnce('NtReadFile', 0xC0000043);
    await collect(forcedReader.read(file.id, 0, 8));
  } catch (error) {
    channelMessage = error instanceof RestrictedReadError ? error.message : String(error);
  } finally {
    await forcedReader.dispose();
  }
  forced.assertNoLeaks();

  await collect(makeReader(makeFake(), { signal: AbortSignal.abort() }));
  await collect(createRestrictedReader({ koffi: makeFake(), rootPath: 'relative\\path' }));
  await collect(createRestrictedReader({ rootPath: ROOT_PATH }));

  // —— 会话层新增码（lib/local-evidence.js 的装配失败面）：平台显式 win32、koffi 显式
  //    注入／显式置空，保证三码在任意宿主平台上都按各自语义被收集，不与平台可用性判定重叠。 ——
  // workspace-unavailable：没有会话 cwd——进程级 fallback 不冒充已确认工作区。
  const cwdless = createLocalEvidenceSession({
    session: { header: {} },
    koffi: makeFake(),
    platform: 'win32',
  });
  await collect(cwdless.openFile(`${ROOT_PATH}\\a.txt`));
  // path-binding-unavailable：koffi 不可解析（宿主注入与插件自带都缺）。
  const nokoffi = createLocalEvidenceSession({
    session: { header: { cwd: ROOT_PATH } },
    resolveKoffi: async () => null,
    platform: 'win32',
  });
  await collect(nokoffi.openFile(`${ROOT_PATH}\\a.txt`));
  // root-changed：工作区根目录无法核验（注册打开失败，非根形态问题）。
  const goneRootFake = new FakeKoffi(); // rootsByNtName 未登记 ROOT_NT_NAME。
  const goneRoot = createLocalEvidenceSession({
    session: { header: { cwd: ROOT_PATH } },
    koffi: goneRootFake,
    platform: 'win32',
  });
  await collect(goneRoot.openFile(`${ROOT_PATH}\\a.txt`));

  assert.deepEqual([...codes].sort(), [...RESTRICTED_READ_ERROR_CODES].sort(), '失败面恰好覆盖闭集');

  // message 形态：错误码＋调用方回显，不含 NTSTATUS 数值、原生文本或设备路径。
  const probe = new RestrictedReadError('file-not-found', 'docs/a.txt');
  assert.equal(probe.message, 'restricted-read: file-not-found: docs/a.txt');
  const messageFake = makeFake();
  const messageReader = await makeReader(messageFake);
  try {
    let message = '';
    await messageReader.openFile(['missing.txt']).then(
      () => assert.fail('预期失败'),
      (error) => {
        message = error.message;
      },
    );
    assert.equal(message, 'restricted-read: file-not-found: missing.txt');
    assert.doesNotMatch(message, /C000|Device|FakeVolume|NTSYS/u, '不泄漏 NTSTATUS／设备路径');
    assert.ok(channelMessage === '' || !/C000|Device|FakeVolume/u.test(channelMessage));
  } finally {
    await messageReader.dispose();
  }
});

test('T8 句柄表清理：混杂成功／失败／拒绝路径后无泄漏、无重复关闭', async () => {
  const fake = makeFake();
  const reader = await makeReader(fake);
  const controller = new AbortController();
  fake.attachSignal(controller.signal);
  const reader2 = await makeReader(fake, { signal: controller.signal });
  try {
    const file = await reader.openFile(['docs', 'deep', 'x.txt']);
    const first = await reader.read(file.id, 0, 4);
    assert.equal(first.bytes.toString('utf8'), 'deep');
    await reader.close(file.id);
    await reader.openFile(['link', 'x.txt']).catch(() => {});
    await reader.openFile(['missing']).catch(() => {});
    const dir = await reader.openDir(['docs']);
    await reader.list(dir.id, 1);
    const f2 = await reader2.openFile(['a.txt']);
    assert.ok(f2.id !== file.id);
    controller.abort();
    await reader2.dispose();
  } finally {
    await reader.dispose();
    await reader2.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('T9 未注入 koffi：模块加载安全、创建按 channel-failed 拒绝、源码零 koffi 直载', async () => {
  assert.equal(await codeOf(createRestrictedReader({ rootPath: ROOT_PATH })), 'channel-failed');
  assert.equal(await codeOf(createRestrictedReader({})), 'channel-failed');
  const source = await readFile(new URL('../lib/restricted-read.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /require\(['"]koffi/u, '不得直接 require koffi');
  assert.doesNotMatch(source, /from\s+['"]koffi/u, '不得直接 import koffi');
  assert.doesNotMatch(source, /import\(['"]koffi/u, '不得动态 import koffi');
  assert.doesNotMatch(source, /node:fs/u, 'FFI 层不使用 node:fs：对象操作全走句柄');
  const bindingSource = await readFile(new URL('../lib/restricted-read-binding.js', import.meta.url), 'utf8');
  assert.doesNotMatch(bindingSource, /require\(['"]koffi/u);
  assert.doesNotMatch(bindingSource, /from\s+['"]koffi/u);
});

test('T10 绑定语义：根注册一次、拒止先行、身份按设备路径＋段链、遍历同句柄', async () => {
  const fake = makeFake();
  const binding = createDirectoryBinding({ koffi: fake });
  try {
    const first = await binding.registerRoot({ rootPath: ROOT_PATH });
    const again = await binding.registerRoot({ rootPath: 'C:\\WORK\\ROOT\\' });
    assert.equal(again.bindingId, first.bindingId, '同一路径重复注册返回同一绑定');
    assert.equal(fake.opens().length, 1, '根句柄只打开一次');
    assert.deepEqual(first.rootIdentity, {
      devicePath: ROOT_DEVICE_PATH, segments: [], finalDevicePath: ROOT_DEVICE_PATH,
      identityKey: `${ROOT_DEVICE_PATH}//`,
    });

    // 拒止先行：命中即不取得句柄（名称型清单，与 readonly-tools 同源）。
    for (const deniedPath of ['id_rsa', '.ssh\\k.txt', 'sub\\.env', 'token.pem', 'docs\\settings.yaml']) {
      const verdict = await binding.openFile({ root: first.bindingId, relativePath: deniedPath });
      assert.deepEqual(verdict, { status: 'denied' }, deniedPath);
    }
    assert.equal(fake.opens().length, 1, '拒止路径零 NtCreateFile');

    // 候选文件：逐段相对打开→同句柄读取。
    const bound = await binding.openFile({ root: first.bindingId, relativePath: 'docs\\a.txt' });
    assert.equal(bound.status, 'bound');
    assert.equal(bound.sizeBytes, 11);
    const page = await binding.read({ id: bound.id, offsetBytes: 0, lengthBytes: 4 });
    assert.equal(page.bytes.toString('utf8'), 'docs');
    const rest = await binding.read({ id: bound.id, offsetBytes: 4 });
    assert.equal(rest.bytes.toString('utf8'), '-alpha\n');
    assert.equal(rest.eof, true);

    // 对象身份＝设备路径＋段链；字符串大小写变体与冗余分隔符收敛到同一身份键。
    const described = binding.describe(bound.id);
    assert.deepEqual(described.identity.segments, ['docs', 'a.txt']);
    const variant = await binding.openFile({ root: first.bindingId, relativePath: 'DOCS//A.TXT' });
    assert.equal(variant.identity.identityKey, described.identity.identityKey);
    // 与字符串路径解耦：身份键里没有盘符字面。
    assert.ok(!described.identity.identityKey.includes('C:'));
    assert.ok(!described.identity.identityKey.includes(ROOT_NT_NAME));

    // 目录遍历同句柄：openDir＋listMore 续读。
    const dir = await binding.openDir({ root: first.bindingId, relativePath: 'bigdir' });
    const p1 = await binding.listMore({ id: dir.id, limit: 2 });
    assert.deepEqual(p1.entries.map((entry) => entry.name), ['f1.txt', 'f2.txt']);
    assert.equal(p1.done, false);
    const p2 = await binding.listMore({ id: dir.id, limit: 200 });
    assert.deepEqual(p2.entries.map((entry) => entry.name), ['f3.txt', 'f4.txt', 'f5.txt']);
    assert.equal(p2.done, true);
    const rootDir = await binding.openDir({ root: first.bindingId, relativePath: '' });
    assert.equal(rootDir.identity.segments.length, 0);

    // 未知根绑定与未知对象 id 落在闭集内。
    assert.equal(await codeOf(binding.openFile({ root: 'bind-999', relativePath: 'a.txt' })), 'file-not-found');
    assert.equal(await codeOf(binding.read({ id: 'h999999', offsetBytes: 0 })), 'file-not-found');

    // 逃逸路径在绑定层拒绝（T2b 详测，此处只确认同一入口）。
    assert.equal(await codeOf(binding.openFile({ root: first.bindingId, relativePath: '../out.txt' })), 'path-escape');

    await binding.close(bound.id);
    await binding.close(variant.id);
    await binding.close(dir.id);
  } finally {
    await binding.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();
});

test('T11 绑定层取消：信号透传后读取按 cancelled 结算', async () => {
  const fake = makeFake();
  const controller = new AbortController();
  fake.attachSignal(controller.signal);
  const binding = createDirectoryBinding({ koffi: fake, signal: controller.signal });
  const root = await binding.registerRoot({ rootPath: ROOT_PATH });
  const bound = await binding.openFile({ root: root.bindingId, relativePath: 'a.txt' });
  controller.abort();
  assert.equal(await codeOf(binding.read({ id: bound.id, offsetBytes: 0 })), 'cancelled');
  await binding.dispose();
  fake.assertNoLeaks();
});

test('T12 段名不变量复核：假件在 NT 边界断言「从未收到含反斜杠的段名」', async () => {
  const fake = makeFake();
  const reader = await makeReader(fake);
  try {
    await reader.openFile(['docs', 'deep', 'x.txt']);
    await reader.openDir(['bigdir']).then(async (dir) => reader.list(dir.id, 200));
    // 假件的不变量断言在每次 NtCreateFile 内执行（含点段／空段／分隔符段）；
    // 这里再从调用记录复核一遍可观察形态。
    for (const open of fake.opens().slice(1)) {
      assert.ok(open.parentHandle !== null);
      assert.equal(typeof open.name, 'string');
      assert.ok(open.name.length > 0 && open.name !== '.' && open.name !== '..');
      assert.ok(!open.name.includes('\\') && !open.name.includes('/'));
    }
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();
});

test('T13 打开竞态收尾：取消或 FFI 异常结算时已写槽句柄仍被关闭', async () => {
  // 取消竞态：根打开在途中 abort，内核随后把句柄写入槽——结算为 cancelled，
  // 但句柄必须经收尾通道关闭，句柄零泄漏。
  const fakeAbort = makeFake();
  const controller = new AbortController();
  fakeAbort.attachSignal(controller.signal);
  fakeAbort.setDelay('NtCreateFile', 60);
  const abortTimer = setTimeout(() => controller.abort(), 10);
  try {
    assert.equal(
      await codeOf(createRestrictedReader({ koffi: fakeAbort, rootPath: ROOT_PATH, signal: controller.signal })),
      'cancelled',
    );
  } finally {
    clearTimeout(abortTimer);
  }
  fakeAbort.assertNoLeaks();
  fakeAbort.assertClosedCount();

  // FFI 异常竞态（根打开）：句柄已写槽、回调报编组错误——channel-failed 且句柄关闭。
  const fakeRoot = makeFake();
  fakeRoot.faultNextCreateAfterGrant();
  assert.equal(
    await codeOf(createRestrictedReader({ koffi: fakeRoot, rootPath: ROOT_PATH })),
    'channel-failed',
  );
  fakeRoot.assertNoLeaks();
  fakeRoot.assertClosedCount();

  // FFI 异常竞态（子对象打开）：同族回收。
  const fakeChild = makeFake();
  const childReader = await makeReader(fakeChild);
  try {
    fakeChild.faultNextCreateAfterGrant();
    assert.equal(await codeOf(childReader.openFile(['a.txt'])), 'channel-failed');
  } finally {
    await childReader.dispose();
  }
  fakeChild.assertNoLeaks();
  fakeChild.assertClosedCount();

  // 句柄解码一并损坏的形态：回收路径的解码失败不吞原始异常——仍按原 channel-failed
  // 拒绝，不把解码错误抛给调用方（该句柄值已不可读，无法关闭，是通道损坏下的残余）。
  const fakeBroken = makeFake();
  const brokenReader = await makeReader(fakeBroken);
  let brokenError = null;
  try {
    fakeBroken.faultNextCreateAfterGrant(true);
    brokenError = await brokenReader.openFile(['a.txt']).then(
      () => assert.fail('预期 channel-failed'),
      (error) => error,
    );
  } finally {
    await brokenReader.dispose();
  }
  assert.ok(brokenError instanceof RestrictedReadError, '原始错误须原样到达调用方');
  assert.equal(brokenError.code, 'channel-failed');
  assert.doesNotMatch(brokenError.message, /解码|编组|fake-koffi/u, '不携带通道内部文本');
});

test('T14 声明层健壮性：共享实例重复声明不冲突，库加载与导出缺失按 channel-failed', async () => {
  // 两个模块副本（双实例化形态）共享同一 koffi 实例：具名注册会撞「Duplicate type
  // name」（假件按真件同构注册表模拟），匿名注册下两副本都能创建并使用读取器。
  const fake = makeFake();
  const moduleCopy = await import(new URL('../lib/restricted-read.js?second-copy', import.meta.url).href);
  const readerA = await makeReader(fake);
  const readerB = await moduleCopy.createRestrictedReader({ koffi: fake, rootPath: ROOT_PATH });
  try {
    const a = await readerA.openFile(['note.md']);
    const pageA = await readerA.read(a.id, 0, 5);
    assert.equal(pageA.bytes.toString('utf8'), 'hello');
    const b = await readerB.openFile(['docs', 'a.txt']);
    const pageB = await readerB.read(b.id, 0, 4);
    assert.equal(pageB.bytes.toString('utf8'), 'docs');
  } finally {
    await readerA.dispose();
    await readerB.dispose();
  }
  fake.assertNoLeaks();
  fake.assertClosedCount();

  // koffi.load 失败：不裸抛原生异常，按闭集 channel-failed。
  const brokenLoad = makeFake();
  brokenLoad.loadError = new Error('fake: LoadLibrary 失败');
  assert.equal(await codeOf(createRestrictedReader({ koffi: brokenLoad, rootPath: ROOT_PATH })), 'channel-failed');

  // 导出缺失（func 绑定失败）同族处理。
  const missingExport = makeFake();
  missingExport.missingFuncs.add('NtCreateFile');
  assert.equal(await codeOf(createRestrictedReader({ koffi: missingExport, rootPath: ROOT_PATH })), 'channel-failed');
});

test('T15 FFI 同步异常统一映射：发起即抛一律 channel-failed，不携带原生文本', async () => {
  // 读取路径：NtReadFile 的 async 发起同步抛错（参数编组失败形态）。
  const fake = makeFake();
  const reader = await makeReader(fake);
  try {
    const file = await reader.openFile(['a.txt']);
    fake.throwSyncOnce.add('NtReadFile');
    const error = await reader.read(file.id, 0, 16).then(
      () => assert.fail('预期 channel-failed'),
      (thrown) => thrown,
    );
    assert.ok(error instanceof RestrictedReadError, '同步异常须映射为闭集错误');
    assert.equal(error.code, 'channel-failed');
    assert.doesNotMatch(error.message, /编组|fake-koffi/u, '不携带原生文本');
    // 一次性故障过后读取恢复正常，内存仍成对释放。
    const again = await reader.read(file.id, 0, 4);
    assert.equal(again.bytes.toString('utf8'), 'AAAA');
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();

  // 打开路径：NtCreateFile 发起同步抛错同族。
  const fakeOpen = makeFake();
  const openReader = await makeReader(fakeOpen);
  try {
    fakeOpen.throwSyncOnce.add('NtCreateFile');
    assert.equal(await codeOf(openReader.openFile(['a.txt'])), 'channel-failed');
  } finally {
    await openReader.dispose();
  }
  fakeOpen.assertNoLeaks();
  fakeOpen.assertClosedCount();
});

test('T16 并发首查串行化：同 id 两并发 list 不重复不丢，RestartScan 只一次', async () => {
  const fake = makeFake();
  fake.setDelay('NtQueryDirectoryFile', 20);
  const reader = await makeReader(fake);
  try {
    const dir = await reader.openDir(['bigdir']);
    const [pageA, pageB] = await Promise.all([
      reader.list(dir.id, 3),
      reader.list(dir.id, 3),
    ]);
    const names = [...pageA.entries, ...pageB.entries].map((entry) => entry.name);
    assert.deepEqual(
      names,
      ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt'],
      '两页合计恰好全部条目，无重复无丢失',
    );
    const tail = await reader.list(dir.id, 200);
    assert.deepEqual(tail.entries, []);
    assert.equal(tail.done, true);
    const scans = fake.callsOf('NtQueryDirectoryFile');
    assert.equal(scans.filter((scan) => scan.restartScan === 1).length, 1, 'RestartScan 只发生一次');
    assert.equal(scans.length, 2, '两次装填即覆盖全部条目');
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();
});

test('T17 STATUS_NO_SUCH_FILE 映射 file-not-found（SMB 空目录首查形态）', async () => {
  const fake = makeFake();
  const reader = await makeReader(fake);
  try {
    const dir = await reader.openDir(['bigdir']);
    fake.setStatusOnce('NtQueryDirectoryFile', 0xC000000F);
    assert.equal(await codeOf(reader.list(dir.id, 10)), 'file-not-found');
    // 未映射状态仍按 channel-failed 处理（对照）。
    fake.setStatusOnce('NtQueryDirectoryFile', 0xC0000001);
    assert.equal(await codeOf(reader.list(dir.id, 10)), 'channel-failed');
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();
});

test('T18 枚举紧贴装填：末条贴缓冲尾解码不越界，内核可见长度不含余量', async () => {
  // 60 个 7 字符名文件：首批按贪心装填到 4064/4096，末条起点 3984——按 1088 字节定宽
  // 结构解码必然越过「传内核的 Length」；分配块带解码余量后读址仍在块内。
  // fake 的 decode 已按分配块断言读址范围，越界即抛——到达末尾断言即未越界。
  const files = [];
  for (let index = 1; index <= 60; index += 1) {
    files.push(fileNode(`f${String(index).padStart(2, '0')}.txt`, Buffer.from(`${index}\n`)));
  }
  const fake = makeFake(dirNode('root', [dirNode('tight', files)]));
  const reader = await makeReader(fake);
  try {
    const dir = await reader.openDir(['tight']);
    const page = await reader.list(dir.id, 200);
    assert.equal(page.entries.length, 60, '全部条目不重不漏');
    assert.equal(new Set(page.entries.map((entry) => entry.name)).size, 60);
    assert.equal(page.done, true);
    const scans = fake.callsOf('NtQueryDirectoryFile');
    assert.ok(scans.length >= 2, '紧贴装填必然分批');
    for (const scan of scans) {
      assert.equal(scan.length, 4096, '传内核的 Length 不含解码余量');
    }
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();
});

test('T19 根路径段形态与零限收尾：点段/空段拒绝、盘根合法、limit<=0 按余量收尾', async () => {
  for (const badRoot of ['C:\\work\\..\\x', 'C:\\.\\x', 'C:\\a\\..', 'C:\\a\\\\b']) {
    assert.equal(
      await codeOf(createRestrictedReader({ koffi: makeFake(), rootPath: badRoot })),
      'path-escape',
      badRoot,
    );
  }
  // 盘根（rest 为空）保持合法形态。
  const driveFake = new FakeKoffi();
  const driveRoot = dirNode('drv');
  driveRoot.devicePath = '\\Device\\FakeVolume\\drv';
  driveFake.rootsByNtName.set('\\??\\c:\\', driveRoot);
  const driveReader = await createRestrictedReader({ koffi: driveFake, rootPath: 'C:\\' });
  await driveReader.dispose();
  driveFake.assertNoLeaks();
  driveFake.assertClosedCount();

  const fake = makeFake();
  const reader = await makeReader(fake);
  try {
    const dir = await reader.openDir(['bigdir']);
    const before = await reader.list(dir.id, 0);
    assert.deepEqual(before, { entries: [], done: false }, '未枚举前零限不谎报完成');
    await reader.list(dir.id, 200);
    const after = await reader.list(dir.id, 0);
    assert.deepEqual(after, { entries: [], done: true }, '耗尽后零限按余量收尾');
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();
});

test('T20 终句柄终路径观测（design §3.4「路径」段）：终段每开一次观测一次、中间目录零观测、观测失败为 null', async () => {
  const fake = makeFake();
  const reader = await makeReader(fake);
  try {
    const docsObservation = `${ROOT_DEVICE_PATH}\\docs`;
    // 假件按节点 devicePath 供观测值：给 docs 节点登记，作为终段打开时可见。
    const tree = fake.rootsByNtName.get(ROOT_NT_NAME.toLowerCase());
    const docs = tree.children.get('docs');
    docs.devicePath = docsObservation;

    const finalCalls = () => fake.callsOf('GetFinalPathNameByHandleW').length;
    const beforeOpen = finalCalls();
    const dir = await reader.openDir(['docs']);
    assert.equal(dir.identity.finalDevicePath, docsObservation, '终段目录的观测值进入 identity');
    assert.equal(finalCalls(), beforeOpen + 1, '终段打开恰观测一次');

    // 同句柄续读（枚举续页）不重复观测；重开句柄重新观测。
    await reader.list(dir.id, 200);
    assert.equal(finalCalls(), beforeOpen + 1, '同句柄续页不重复观测');
    const reopened = await reader.openDir(['docs']);
    assert.equal(finalCalls(), beforeOpen + 2, '重开句柄重新观测一次');
    await reader.close(dir.id);
    await reader.close(reopened.id);

    // 中间目录句柄不观测：openFile(['docs','deep','x.txt']) 只有终句柄一次观测。
    const beforeDeep = finalCalls();
    const file = await reader.openFile(['docs', 'deep', 'x.txt']);
    assert.equal(finalCalls(), beforeDeep + 1, '中间段（docs/deep）零观测，终段恰一次');
    assert.equal(
      file.identity.finalDevicePath,
      `${ROOT_DEVICE_PATH}\\docs\\deep\\x.txt`,
      '未显式登记观测值的节点按「根注册观测值＋段链」合成观测（与真机同构）',
    );
    await reader.close(file.id);

    // 节点级观测失败注入（finalPathUnavailable）：该终句柄观测失败 → identity.finalDevicePath
    // 为 null（上层按 path-observation-unavailable 保守处置，见 readonly-tools.test.mjs）。
    const note = tree.children.get('note.md');
    note.finalPathUnavailable = true;
    const failing = await reader.openFile(['note.md']);
    assert.equal(failing.identity.finalDevicePath, null, '节点级观测失败注入按 null 透出');
    await reader.close(failing.id);
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();
});

test('T21 根枚举重观测（design §3.4「路径」段）：根自身作为枚举目标不复用注册观测值', async () => {
  const fake = makeFake();
  const tree = fake.rootsByNtName.get(ROOT_NT_NAME.toLowerCase());
  const reader = await makeReader(fake); // 注册时观测 ROOT_DEVICE_PATH。
  try {
    assert.equal(reader.rootIdentity.devicePath, ROOT_DEVICE_PATH);
    assert.equal(reader.rootIdentity.finalDevicePath, ROOT_DEVICE_PATH, '注册条目的终观测＝注册时观测值');
    // 模拟「会话持有根句柄期间根被移动」：同一句柄此刻的终路径观测值改变。
    tree.devicePath = `${ROOT_DEVICE_PATH}\\moved-into-sensitive`;
    const rootEnum = await reader.openDir([]);
    assert.equal(rootEnum.identity.devicePath, ROOT_DEVICE_PATH, 'identityKey 语义不变（根观测值）');
    assert.equal(
      rootEnum.identity.finalDevicePath,
      `${ROOT_DEVICE_PATH}\\moved-into-sensitive`,
      '该次枚举重新观测，不复用注册观测值',
    );
    assert.equal(rootEnum.identity.identityKey, `${ROOT_DEVICE_PATH}//`, '身份键不受终观测影响');
    await reader.close(rootEnum.id);
  } finally {
    await reader.dispose();
  }
  fake.assertNoLeaks();
});

test('T22 观测失败旋钮与盘符名映射通道（fake 件装置面）', async () => {
  // finalPathFail：GetFinalPathNameByHandleW 一律失败 → 终句柄观测 null（注册观测也 null）。
  const failFake = makeFake();
  failFake.finalPathFail = true;
  const failReader = await makeReader(failFake);
  try {
    assert.equal(failReader.rootIdentity.devicePath, null, '注册观测失败仍 null（根级 Win32 围栏承接）');
    const dir = await failReader.openDir(['docs']);
    assert.equal(dir.identity.finalDevicePath, null, '终句柄观测失败为 null，上层保守处置');
    await failReader.close(dir.id);
  } finally {
    await failReader.dispose();
  }
  failFake.assertNoLeaks();

  // 盘符名映射（QueryDosDeviceW）：登记表查询、未登记盘符失败为 null。
  const { createDosDeviceQuerier } = await import('../lib/restricted-read.js');
  const mapFake = makeFake();
  mapFake.dosDevices.set('q:', ['\\Device\\FakeVolume\\qmount']);
  const querier = createDosDeviceQuerier(mapFake);
  assert.deepEqual(await querier('q'), ['\\Device\\FakeVolume\\qmount']);
  assert.equal(await querier('z'), null, '未登记盘符按查询失败 null');
  assert.equal(await querier('not-a-drive'), null, '非法盘符形态 null');
  const noKoffiQuerier = createDosDeviceQuerier(null);
  assert.equal(await noKoffiQuerier('q'), null, 'koffi 缺席时名映射不可用（回退根推导）');
});
