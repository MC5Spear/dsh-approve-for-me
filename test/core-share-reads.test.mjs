// 共享盘读取开关两态（需求 3.2.2；design §4.3、§4.4、§8.4、§9.2；13.3“共享盘读取开关两态”各行）。
// 同一组路径在关闭态与开启态各跑一遍：注入盘符表、目录项与登记调用的 ctx.fs 替身，核对拒绝发生在任何宿主调用、
// 任何目录项读取之前，交给宿主的是归一后的同一个字符串；两种设置各有一个到达宿主并取回合成内容的对照正例，
// 证明替身确实能观察到访问。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { test } from 'node:test';
import { assembleContext, renderMaterialStatus } from '../lib/core/context-assembly.js';
import { readCurrentInstructions } from '../lib/core/current-instructions.js';
import { createFsTools, LSTAT_PREFIXES_MARK } from '../lib/core/fs-tools.js';
import { createDriveTypes, createDriveTypesHealth, mountClassOfType, parseMacMountOutput, parseMountInfo } from '../lib/core/drive-types.js';
import { createPathBoundary, normalizePathSpelling } from '../lib/core/path-boundary.js';
import { buildSystemPrompt } from '../lib/core/prompt.js';
import { createReviewTools, toolSchemaOf } from '../lib/core/review-tools.js';
import { FS_TOOL_DEFINITIONS } from '../lib/core/fs-tools.js';
import { attachHostPrepareCall } from './helpers/host-llm.mjs';
import { MATERIAL_NOTE_TEXTS, SHARE_OFF_ONLY_CODES, localizedToolMessage, mountSkippedText } from '../lib/core/review-texts.js';
import { createReviewer } from '../lib/core/reviewer.js';
import { createSessionReader } from '../lib/core/session-read.js';
import { Config, normalizeConfig, validateConfigWrite } from '../lib/config.js';
import { LIST_FIELDS } from '../lib/runtime/trace-store.js';
import { TYPERT, traceRecordDetailSchema, traceRecordListRowSchema, traceRecordsResultSchema } from '../typert.host.js';
import { realFs } from './helpers/core-fs.mjs';
import { fakeClock, harness } from './helpers/runtime-harness.mjs';

// ── 替身 ─────────────────────────────────────────────────────────────────

/** 指向共享的链接项（符号链接或目录联结点）。 */
const LINK = (name) => ({ link: name });

/**
 * 合成 Windows 目录树：键是目录，值是子项名；`LINK(name)` 是链接项，其余名字按是否作为目录键出现推断类型。
 * 盘符表替身报 C 本机、Z 网络、Y 未列出；`X:` 用来模拟 `subst`（按用例报告为固定盘或网络盘）。
 */
function synthTree() {
  return {
    'C:\\': ['a', 'w', 'Program Files', 'workspace'],
    'C:\\a': ['x', 'b', LINK('link'), 'link.', 'foo ', 'NUL.txt'],
    'C:\\a\\b': ['f'],
    'C:\\a\\link.': ['f'],
    'C:\\a\\foo ': ['f'],
    'C:\\w': ['a.txt', 'AGENTS.md'],
    'C:\\Program Files': ['app.exe'],
    'C:\\workspace': ['keep.txt'],
    'Z:\\': ['w', 'f'],
    'Z:\\w': ['a.txt', 'x', 'AGENTS.md'],
    'Y:\\': ['f'],
    'X:\\': ['f'],
    '\\\\srv\\share\\': ['f', 'w', 'a', 'b', 'x'],
    '\\\\srv\\share\\w': ['a.txt', 'AGENTS.md'],
    '\\\\srv\\share\\a': ['b'],
    '\\\\srv\\share\\a\\b': ['f'],
  };
}

const normKey = (value) => {
  const key = String(value).replace(/\//gu, '\\').replace(/\\+$/u, '');
  return (key.length === 0 ? '\\' : key).toLowerCase();
};

const dirKeysOf = (tree) => Object.keys(tree).map(normKey);
const dirKeyOf = (tree, value) => Object.keys(tree).find((name) => normKey(name) === normKey(value));

/** 按树给出类型：目录键 → directory，目录里的普通子项 → file，其余 undefined。 */
function typeOfIn(tree, value) {
  const key = normKey(value);
  if (dirKeysOf(tree).includes(key)) return 'directory';
  const cut = key.lastIndexOf('\\');
  if (cut < 0) return undefined;
  const parentKey = cut <= 2 ? `${key.slice(0, cut)}\\` : key.slice(0, cut);
  const parent = dirKeyOf(tree, parentKey);
  if (parent === undefined) return undefined;
  const name = key.slice(cut + 1);
  return tree[parent].some((item) => (typeof item === 'string' ? item : item.link).toLowerCase() === name) ? 'file' : undefined;
}

/**
 * 登记每一次调用的 ctx.fs 替身：内容按路径合成；`denied` 里的路径在 resolve 时按宿主拒绝报 FS_PERMISSION_DENIED。
 */
function recordingFs(tree, { denied = [] } = {}) {
  const deniedKeys = new Set(denied.map(normKey));
  const calls = [];
  const record = (method, value) => calls.push({ method, path: String(value) });
  const contentOf = (value) => `content of ${String(value)}`;
  const keyOf = (target) => String(typeof target === 'string' ? target : target?.targetKey ?? target);
  const handleOf = (value) => ({ targetKey: String(value), displayPath: String(value) });
  const resolve = async (value) => {
    record('resolve', value);
    if (deniedKeys.has(normKey(value))) throw Object.assign(new Error('denied by host sandbox'), { code: 'FS_PERMISSION_DENIED' });
    if (typeOfIn(tree, value) === undefined) throw Object.assign(new Error('not found'), { code: 'FS_NOT_FOUND' });
    return handleOf(value);
  };
  const stat = async (target) => {
    const key = keyOf(target);
    record('stat', key);
    const type = typeOfIn(tree, key);
    return type === undefined ? undefined : { type, size: type === 'file' ? contentOf(key).length : undefined };
  };
  return {
    calls,
    resolve,
    processPath: (target) => target?.displayPath,
    stat,
    lstat: async (value) => { record('lstat', value); return stat(handleOf(value)); },
    readText: async (target) => {
      const key = keyOf(target);
      record('readText', key);
      if (typeOfIn(tree, key) !== 'file') throw Object.assign(new Error('not a regular file'), { code: 'FS_NOT_REGULAR_FILE' });
      return contentOf(key);
    },
    readByteRange: async (target, range) => {
      record('readByteRange', keyOf(target));
      return new Uint8Array(Buffer.from(contentOf(keyOf(target)).slice(range.offset, range.offset + range.length), 'utf8'));
    },
    listDir: async (target) => {
      const key = keyOf(target);
      record('listDir', key);
      const parent = dirKeyOf(tree, key);
      if (parent === undefined || typeOfIn(tree, key) !== 'directory') throw Object.assign(new Error('not a directory'), { code: 'FS_NOT_DIRECTORY' });
      return tree[parent].filter((item) => typeof item === 'string').map((name) => ({ name, type: typeOfIn(tree, `${key}\\${name}`) ?? 'file', target: handleOf(`${key}\\${name}`) }));
    },
  };
}

/**
 * 登记每一次目录项读取的目录项替身；不在树里的父目录按 ENOENT 报错（与 Node readdir 一致）。
 * `failWith` 给出的目录按指定 errno 报错，用来模拟父目录不可列。
 */
function recordingDirEntries(tree, { failWith = {} } = {}) {
  const reads = [];
  const failing = new Map(Object.entries(failWith).map(([dir, errno]) => [normKey(dir), errno]));
  const provider = async (dir) => {
    reads.push(String(dir));
    if (failing.has(normKey(dir))) throw Object.assign(new Error(`${failing.get(normKey(dir))}: directory not listable`), { code: failing.get(normKey(dir)) });
    const key = dirKeyOf(tree, dir);
    if (key === undefined) throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
    const dirs = dirKeysOf(tree);
    return tree[key].map((item) => {
      if (typeof item === 'object') return { name: item.link, isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
      const isDir = dirs.includes(normKey(`${dir}\\${item}`));
      return { name: item, isSymbolicLink: () => false, isDirectory: () => isDir, isFile: () => !isDir };
    });
  };
  return { provider, reads };
}

/** 盘符表替身：登记查询；未列出的盘符报 unknown。 */
function fakeDriveTypes(map) {
  const lookups = [];
  return {
    lookups,
    state: {},
    lookup: async (letter) => {
      lookups.push(letter);
      const cls = map[letter];
      return cls === undefined ? { class: 'unknown', source: 'missing' } : { class: cls, source: 'query' };
    },
  };
}

const DEFAULT_DRIVES = { C: 'local', Z: 'network' };

/**
 * 合成树的 `lstat` 替身（ISS-643 的逐段回退用）：按树判断链接、目录与普通文件；
 * `failWith` 的目录及其子路径按同一 errno 拒绝，模拟父目录不可列且无法逐段核实。
 */
function synthLstat(tree, failWith = {}) {
  const failing = Object.entries(failWith).map(([dir, errno]) => [normKey(dir), errno]);
  return async (value) => {
    const key = normKey(value);
    for (const [dir, errno] of failing) {
      if (key === dir || key.startsWith(`${dir}\\`)) throw Object.assign(new Error(`${errno}: not accessible`), { code: errno });
    }
    const cut = key.lastIndexOf('\\');
    const parent = cut < 0 ? undefined : dirKeyOf(tree, cut <= 2 ? `${key.slice(0, cut)}\\` : key.slice(0, cut));
    const name = key.slice(cut + 1);
    const entry = parent === undefined ? undefined : tree[parent].find((item) => (typeof item === 'string' ? item : item.link).toLowerCase() === name);
    const type = typeOfIn(tree, value);
    if (entry === undefined || type === undefined) throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
    return {
      isSymbolicLink: () => typeof entry === 'object',
      isDirectory: () => typeof entry === 'string' && type === 'directory',
      isFile: () => typeof entry === 'string' && type === 'file',
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      ino: 1,
      dev: 1,
    };
  };
}

/** 一次两态装置：同一份树、同一份替身，按设置分别建工具集。 */
function fixture({ shareReads = false, cwd = 'C:\\w', drives = DEFAULT_DRIVES, driveTable, tree = synthTree(), denied, failWith, platform = 'win32', nodeLstat } = {}) {
  const fs = recordingFs(tree, { denied });
  const entries = recordingDirEntries(tree, { failWith });
  const driveTypes = driveTable ?? fakeDriveTypes(drives);
  const common = { fs, platform, cwd: { known: true, path: cwd }, dirEntries: entries.provider, nodeLstat: nodeLstat ?? synthLstat(tree, failWith), driveTypes, shareReads };
  return {
    fs,
    entries,
    driveTypes,
    tree,
    tools: createFsTools(common),
    review: createReviewTools({ ...common, binding: { cwdKnown: true, cwd, sessionId: 's1' }, localPlatform: platform, language: 'zh' }),
  };
}

/** 每个文件工具都用同一路径跑一遍，返回按工具名的结果。 */
async function allTools(tools, raw) {
  return {
    read_file: await tools.execute('read_file', { path: raw }),
    file_info: await tools.execute('file_info', { path: raw }),
    list_dir: await tools.execute('list_dir', { path: raw }),
    search_files: await tools.execute('search_files', { path: raw, query: 'q' }),
    find_files: await tools.execute('find_files', { path: raw, pattern: '*.txt' }),
  };
}

/** 关闭态拒绝的统一断言：每个入口都给同一个码，没有任何宿主调用与目录项读取。 */
function assertRejectedBeforeAnyAccess(results, code, { fs, entries }) {
  for (const [name, result] of Object.entries(results)) {
    assert.equal(result.status, 'error', `${name} 应返回错误`);
    assert.equal(result.code, code, `${name} 的稳定码`);
    assert.equal(result.checkedBeforeResolve, true, `${name} 标明解析前已判定`);
  }
  assert.equal(fs.calls.length, 0, '没有 ctx.fs 调用');
  assert.equal(entries.reads.length, 0, '没有目录项读取');
}

/** 子进程替身：记录固定命令与参数，按预设的盘符表输出结束。 */
function fakeSpawn() {
  const calls = [];
  const table = JSON.stringify([{ DeviceID: 'C:', DriveType: 3 }]);
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args: [...args], options });
    const child = new EventEmitter();
    child.pid = 4242;
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.killed = false;
    child.kill = () => true;
    setImmediate(() => {
      child.stdout.emit('data', table);
      child.emit('close', 0, null);
    });
    return child;
  };
  return { spawnImpl, calls };
}

// ── 纯函数：规范化、根复核、盘符表查询次数 ─────────────────────────────────

test('两态共用第 1—2 步：带 \\\\?\\ 的写法先规范化再分类，交给宿主的是规范化后的字符串', () => {
  const spell = (raw) => normalizePathSpelling(raw, { platform: 'win32' });
  assert.equal(spell('\\\\?\\C:\\a\\b'), 'C:\\a\\b');
  assert.equal(spell('//?/C:/a/b'), 'C:\\a\\b');
  assert.equal(spell('\\\\?\\UNC\\srv\\share\\f'), '\\\\srv\\share\\f');
  assert.equal(spell('//?/UNC/srv/share/f'), '\\\\srv\\share\\f');
  assert.equal(spell('//srv/share/f'), '\\\\srv\\share\\f');
  assert.equal(spell('\\\\.\\C:\\f'), '\\\\.\\C:\\f', '`\\\\.\\` 不规范化');
  assert.equal(spell('\\\\?\\Volume{12345678-1234-1234-1234-123456789abc}\\f'), '\\\\?\\Volume{12345678-1234-1234-1234-123456789abc}\\f', '其他 `\\\\?\\` 写法原样保留，随后按设备拒绝');
});

test('根复核（第 4 步）：归一结果落到另一个命名空间时按 PATH_DEVICE_UNSUPPORTED 拒绝并记 root-mismatch，两种设置下相同', async () => {
  for (const shareReads of [false, true]) {
    const boundary = createPathBoundary({ platform: 'win32', cwd: 'C:\\w', shareReads, driveTypes: fakeDriveTypes(DEFAULT_DRIVES), canonicalize: () => '\\\\?\\C:\\w\\x' });
    const checked = await boundary.check('C:\\w\\x');
    assert.equal(checked.ok, false);
    assert.equal(checked.error.code, 'PATH_DEVICE_UNSUPPORTED');
    assert.equal(checked.error.pathClass, 'root-mismatch');
    assert.equal(checked.error.checkedBeforeResolve, true);
    assert.equal(boundary.state.shareReads, shareReads, '边界对象记下本次申请的设置');
  }
});

test('开启态边界不查盘符表；关闭态按盘符查表（同一申请共用一张表，真实表的查询次数由表自己缓存）', async () => {
  const on = createPathBoundary({ platform: 'win32', cwd: 'C:\\w', shareReads: true, driveTypes: fakeDriveTypes(DEFAULT_DRIVES) });
  await on.check('\\\\srv\\share\\f');
  await on.check('Z:\\f');
  await on.check('a.txt');
  assert.equal(on.state.driveLookups, 0, '开启态零查询');
  const table = fakeDriveTypes(DEFAULT_DRIVES);
  const off = createPathBoundary({ platform: 'win32', cwd: 'C:\\w', shareReads: false, driveTypes: table });
  await off.check('C:\\a\\x');
  await off.check('a.txt');
  assert.deepEqual([...new Set(table.lookups)], ['C'], '关闭态：盘符路径与相对路径都查所在盘符');
  await off.check('Z:\\f');
  assert.deepEqual([...new Set(table.lookups)], ['C', 'Z']);
});

// ── 关闭态 ───────────────────────────────────────────────────────────────

test('关闭态：直接 UNC 的各种写法在任何宿主调用与目录项读取之前按 PATH_NETWORK_UNSUPPORTED 拒绝', async () => {
  const { tools, fs, entries } = fixture({ shareReads: false });
  for (const raw of ['\\\\srv\\share\\f', '//srv/share/f', '\\\\?\\UNC\\srv\\share\\f', '\\\\?\\UNC\\srv\\share\\a\\b', '//?/UNC/srv/share/f']) {
    assertRejectedBeforeAnyAccess(await allTools(tools, raw), 'PATH_NETWORK_UNSUPPORTED', { fs, entries });
  }
});

test('关闭态：映射盘符 Z: 按 PATH_DRIVE_NETWORK 拒绝，表中没有的 Y: 按 PATH_DRIVE_UNVERIFIED 拒绝，都不调用宿主', async () => {
  const { tools, fs, entries, driveTypes } = fixture({ shareReads: false });
  assertRejectedBeforeAnyAccess(await allTools(tools, 'Z:\\f'), 'PATH_DRIVE_NETWORK', { fs, entries });
  assertRejectedBeforeAnyAccess(await allTools(tools, 'Y:\\f'), 'PATH_DRIVE_UNVERIFIED', { fs, entries });
  assert.deepEqual([...new Set(driveTypes.lookups)], ['Z', 'Y']);
});

test('关闭态：工作目录在网络盘符或 UNC 上时相对路径按 CWD_PATH_UNSUPPORTED 拒绝，零目录项读取', async () => {
  for (const cwd of ['Z:\\w', '\\\\srv\\share\\w']) {
    const current = fixture({ shareReads: false, cwd });
    assertRejectedBeforeAnyAccess(await allTools(current.tools, 'a.txt'), 'CWD_PATH_UNSUPPORTED', current);
  }
});

test('关闭态：已核实的本地路径照常经 ctx.fs 读取（对照正例）', async () => {
  const { tools, fs } = fixture({ shareReads: false });
  const result = await tools.execute('read_file', { path: 'C:\\a\\x' });
  assert.equal(result.status, 'ok');
  assert.equal(result.content, 'content of C:\\a\\x');
  assert.deepEqual(fs.calls.map((call) => `${call.method} ${call.path}`), ['resolve C:\\a\\x', 'stat C:\\a\\x', 'readByteRange C:\\a\\x', 'stat C:\\a\\x'], '检查与读取用同一个字符串');
});

test('设备写法两种设置下都按 PATH_DEVICE_UNSUPPORTED 拒绝，零目录项读取、零宿主调用', async () => {
  for (const shareReads of [false, true]) {
    const { tools, fs, entries } = fixture({ shareReads });
    for (const raw of ['\\\\?\\Volume{12345678-1234-1234-1234-123456789abc}\\f', '\\\\?\\GLOBALROOT\\Device\\Mup\\srv\\share\\f', '\\\\?\\PIPE\\x', '\\\\?\\PhysicalDrive0', '\\\\.\\C:\\f', '\\\\?\\C:x']) {
      assertRejectedBeforeAnyAccess(await allTools(tools, raw), 'PATH_DEVICE_UNSUPPORTED', { fs, entries });
    }
  }
});

test('C:foo 这类无根分隔符的盘符相对路径两种设置下都按 PATH_AMBIGUOUS 拒绝，不归一', async () => {
  for (const shareReads of [false, true]) {
    const current = fixture({ shareReads });
    assertRejectedBeforeAnyAccess(await allTools(current.tools, 'C:foo'), 'PATH_AMBIGUOUS', current);
  }
});

test('越根写法在根处截止：交给目录项核对与宿主的只有截止后的字符串；关闭态本地盘由目录项判为不存在、UNC 返回 PATH_NETWORK_UNSUPPORTED', async () => {
  const off = fixture({ shareReads: false });
  const local = await off.tools.execute('read_file', { path: '\\\\?\\C:\\a\\b\\..\\..\\..\\PhysicalDrive0' });
  assert.equal(local.code, 'FS_NOT_FOUND', 'C:\\PhysicalDrive0：父目录可列而无同名项，由插件直接返回');
  assert.equal(local.checkedBeforeResolve, true);
  assert.equal(local.path, '\\\\?\\C:\\a\\b\\..\\..\\..\\PhysicalDrive0', '错误里的 path 是原始写法');
  assert.deepEqual(off.entries.reads, ['C:\\'], '只读了根目录的目录项');
  assert.equal(off.fs.calls.length, 0);
  const slash = await off.tools.execute('read_file', { path: '//?/C:/a/b/../../../PhysicalDrive0' });
  assert.equal(slash.code, 'FS_NOT_FOUND', '正斜杠写法先统一分隔符再规范化');
  assert.deepEqual(off.entries.reads, ['C:\\', 'C:\\']);
  const unc = await off.tools.execute('read_file', { path: '\\\\?\\UNC\\srv\\share\\a\\..\\..\\..\\x' });
  assert.equal(unc.code, 'PATH_NETWORK_UNSUPPORTED', '\\\\srv\\share\\x 在边界被拒');
  assert.deepEqual(off.entries.reads, ['C:\\', 'C:\\'], 'UNC 写法没有读任何目录项');
  // 开启态：同一条越根 UNC 到达目录项核对，对象是截止后的 \\\\srv\\share\\x；树里有它，按归一后的字符串读取。
  const on = fixture({ shareReads: true });
  const onResult = await on.tools.execute('read_file', { path: '\\\\?\\UNC\\srv\\share\\a\\..\\..\\..\\x' });
  assert.equal(onResult.content, 'content of \\\\srv\\share\\x');
  assert.deepEqual(on.entries.reads, ['\\\\srv\\share\\']);
  assert.deepEqual(on.fs.calls.map((call) => call.path), ['\\\\srv\\share\\x', '\\\\srv\\share\\x', '\\\\srv\\share\\x', '\\\\srv\\share\\x']);
});

test('经本地链接到达的共享按 PATH_SYMLINK_UNSUPPORTED 拒绝（祖先段与最终段），零宿主调用；两种设置下相同', async () => {
  for (const shareReads of [false, true]) {
    const { tools, fs } = fixture({ shareReads });
    const ancestor = await tools.execute('read_file', { path: 'C:\\a\\link\\b\\f' });
    assert.equal(ancestor.code, 'PATH_SYMLINK_UNSUPPORTED');
    assert.equal(ancestor.pathClass, 'symlink');
    assert.equal(ancestor.linkPath, 'C:\\a\\link');
    assert.equal(fs.calls.length, 0, '祖先段是链接：不调用 ctx.fs.resolve/stat');
    const final = await tools.execute('file_info', { path: 'C:\\a\\link' });
    assert.equal(final.status, 'ok');
    assert.equal(final.type, 'symlink');
    assert.equal(final.symlink, true);
    assert.equal(Object.hasOwn(final, 'resolved'), false, 'Windows 上不解析链接目标');
    assert.equal((await tools.execute('read_file', { path: 'C:\\a\\link' })).code, 'PATH_SYMLINK_UNSUPPORTED', '最终段是链接：内容读取拒绝');
    assert.equal(fs.calls.length, 0);
  }
});

test('link.\\f 这类尾随点或空格的别名与保留设备名段，无论目录项里有没有同名项都返回 PATH_SEGMENT_UNVERIFIED（segment-not-matched），零目录项读取', async () => {
  for (const shareReads of [false, true]) {
    const withLiteral = fixture({ shareReads });
    const r1 = await withLiteral.tools.execute('read_file', { path: 'C:\\a\\link.\\f' });
    assert.equal(r1.code, 'PATH_SEGMENT_UNVERIFIED');
    assert.equal(r1.pathClass, 'segment-not-matched');
    assert.equal(r1.segment, 'C:\\a\\link.');
    const r2 = await withLiteral.tools.execute('read_file', { path: 'C:\\a\\foo \\f' });
    assert.equal(r2.code, 'PATH_SEGMENT_UNVERIFIED');
    const r3 = await withLiteral.tools.execute('read_file', { path: 'C:\\a\\NUL.txt' });
    assert.equal(r3.code, 'PATH_SEGMENT_UNVERIFIED', '保留设备名：目录里有同名字面项也拒绝');
    const viaQuestion = await withLiteral.tools.execute('read_file', { path: '\\\\?\\C:\\a\\link.\\f' });
    assert.equal(viaQuestion.code, 'PATH_SEGMENT_UNVERIFIED', '`\\\\?\\` 写法规范化后同样在读取目录项之前被拒');
    assert.equal(withLiteral.entries.reads.length, 0, '没有读任何目录项');
    assert.equal(withLiteral.fs.calls.length, 0);
    // 父目录里只有指向共享的 link、没有 link. 字面项时，结论相同（第一份清单按字符串判定）。
    const tree = synthTree();
    tree['C:\\a'] = ['x', 'b', LINK('link')];
    const onlyLink = fixture({ shareReads, tree });
    const r4 = await onlyLink.tools.execute('read_file', { path: 'C:\\a\\link.\\f' });
    assert.equal(r4.code, 'PATH_SEGMENT_UNVERIFIED');
    assert.equal(onlyLink.entries.reads.length, 0);
    assert.equal(onlyLink.fs.calls.length, 0);
  }
});

test('工作目录本身含第一份清单的段时相对路径返回 PATH_SEGMENT_UNVERIFIED；segment 在相对路径与直接路径两种形态下都是到该段为止的绝对前缀字符串，不是对象', async () => {
  // 相对路径而工作目录命中第一份清单时，segment 曾是 computeCwdBase 的 {segment, path} 对象，
  // 经 fs-tools resolvePath 透传成模型可见的工具结果；直接路径的 segment 是字符串前缀。两态相同。
  for (const shareReads of [false, true]) {
    const viaCwd = fixture({ shareReads, cwd: 'C:\\w\\link.' });
    const r1 = await viaCwd.tools.execute('read_file', { path: 'f' });
    assert.equal(r1.code, 'PATH_SEGMENT_UNVERIFIED');
    assert.equal(r1.pathClass, 'segment-not-matched');
    assert.equal(typeof r1.segment, 'string', '相对路径：segment 是字符串');
    assert.equal(r1.segment, 'C:\\w\\link.', '相对路径：segment 是工作目录里到该段为止的绝对前缀');
    assert.equal(viaCwd.entries.reads.length, 0, '没有读任何目录项');
    assert.equal(viaCwd.fs.calls.length, 0);
    const tree = synthTree();
    tree['C:\\w'] = ['link.'];
    const direct = fixture({ shareReads, tree });
    const r2 = await direct.tools.execute('read_file', { path: 'C:\\w\\link.\\f' });
    assert.equal(r2.code, 'PATH_SEGMENT_UNVERIFIED');
    assert.equal(typeof r2.segment, 'string', '直接路径：segment 是字符串');
    assert.equal(r2.segment, 'C:\\w\\link.', '两种形态的 segment 相同');
    assert.equal(direct.entries.reads.length, 0);
    assert.equal(direct.fs.calls.length, 0);
    // 其余四个工具同序：list_dir / file_info / search_files / find_files 走同一条边界，segment 同为字符串。
    for (const [tool, args] of [['list_dir', { path: 'f' }], ['file_info', { path: 'f' }], ['search_files', { path: 'f', query: 'q' }], ['find_files', { path: 'f', pattern: '*.txt' }]]) {
      const r = await viaCwd.tools.execute(tool, args);
      assert.equal(r.code, 'PATH_SEGMENT_UNVERIFIED', `${tool} 同样在边界被拒`);
      assert.equal(r.segment, 'C:\\w\\link.', `${tool} 的 segment 同为字符串前缀`);
    }
    assert.equal(viaCwd.fs.calls.length, 0);
  }
});

test('相对路径 link\\..\\x 的检查对象与读取对象都是归一后的工作目录下的 x，没有任何经 link 的访问；工作目录换成网络盘符时关闭态在边界被拒', async () => {
  const off = fixture({ shareReads: false, cwd: 'C:\\a' });
  const result = await off.tools.execute('read_file', { path: 'link\\..\\x' });
  assert.equal(result.status, 'ok');
  assert.equal(result.content, 'content of C:\\a\\x');
  assert.deepEqual(off.fs.calls.map((call) => call.path), ['C:\\a\\x', 'C:\\a\\x', 'C:\\a\\x', 'C:\\a\\x'], '交给宿主的只有归一后的字符串');
  assert.equal(off.fs.calls.some((call) => call.path.toLowerCase().includes('link')), false);
  assert.deepEqual(off.entries.reads, ['C:\\', 'C:\\a'], '读 C:\\a 的目录项会看到 link 这一项，不算访问');
  assert.equal(off.entries.reads.some((dir) => dir.toLowerCase().includes('link')), false, '没有读 C:\\a\\link 的目录项');
  const netCwd = fixture({ shareReads: false, cwd: 'Z:\\w' });
  assertRejectedBeforeAnyAccess(await allTools(netCwd.tools, 'link\\..\\x'), 'CWD_PATH_UNSUPPORTED', netCwd);
  // 开启态：直接按已记录的工作目录归一，不查盘符。
  const on = fixture({ shareReads: true, cwd: 'Z:\\w' });
  const onResult = await on.tools.execute('read_file', { path: 'link\\..\\x' });
  assert.equal(onResult.content, 'content of Z:\\w\\x');
  assert.equal(on.driveTypes.lookups.length, 0);
  assert.deepEqual(on.entries.reads, ['Z:\\', 'Z:\\w']);
});

test('subst 盘符：报固定盘则按本机盘符逐段核对目录项，报网络盘则按 PATH_DRIVE_NETWORK 拒绝；两种报告都不放开共享', async () => {
  const fixed = fixture({ shareReads: false, drives: { ...DEFAULT_DRIVES, X: 'local' } });
  const ok = await fixed.tools.execute('read_file', { path: 'X:\\f' });
  assert.equal(ok.content, 'content of X:\\f');
  assert.deepEqual(fixed.entries.reads, ['X:\\'], '按本机盘符逐段核对');
  const network = fixture({ shareReads: false, drives: { ...DEFAULT_DRIVES, X: 'network' } });
  assertRejectedBeforeAnyAccess(await allTools(network.tools, 'X:\\f'), 'PATH_DRIVE_NETWORK', network);
  // 报固定盘时 `..` 在盘符根处截止，不会变成 UNC；共享路径仍只能经边界规则到达。
  const clamped = await fixed.tools.execute('read_file', { path: 'X:\\..\\..\\..\\f' });
  assert.equal(clamped.content, 'content of X:\\f', '交给宿主的是截止后的 X:\\f');
  assert.equal(fixed.fs.calls.some((call) => call.path.startsWith('\\\\')), false, '没有任何 UNC 字符串到达宿主');
});

test('8.3 短名、通配符、冒号按 PATH_SEGMENT_UNVERIFIED 返回，拼错的路径由插件直接返回 FS_NOT_FOUND，两种设置下都不调用宿主', async () => {
  for (const shareReads of [false, true]) {
    const { tools, fs } = fixture({ shareReads });
    const short = await tools.execute('file_info', { path: 'C:\\PROGRA~1\\app.exe' });
    assert.equal(short.code, 'PATH_SEGMENT_UNVERIFIED');
    assert.equal(short.pathClass, 'short-name-unverified');
    assert.equal(short.segment, 'C:\\PROGRA~1');
    const wildcard = await tools.execute('read_file', { path: 'C:\\a\\*.txt' });
    assert.equal(wildcard.code, 'PATH_SEGMENT_UNVERIFIED');
    assert.equal(wildcard.pathClass, 'segment-not-matched');
    const colon = await tools.execute('read_file', { path: 'C:\\a\\x:ads' });
    assert.equal(colon.code, 'PATH_SEGMENT_UNVERIFIED');
    assert.equal(colon.pathClass, 'segment-not-matched');
    const missing = await tools.execute('read_file', { path: 'C:\\workspace\\nope.txt' });
    assert.equal(missing.code, 'FS_NOT_FOUND', '普通名字：父目录可列而无同名项，由插件直接返回');
    assert.equal(missing.checkedBeforeResolve, true);
    assert.equal(missing.path, 'C:\\workspace\\nope.txt');
    assert.equal(fs.calls.length, 0, '四种情形都没有调用宿主');
  }
});

test('盘符表不可用：关闭态所有盘符路径按 PATH_DRIVE_UNVERIFIED 拒绝、相对路径按 CWD_PATH_UNSUPPORTED，UNC 仍按 PATH_NETWORK_UNSUPPORTED；开启态不受影响', async () => {
  const unavailable = { lookup: async () => ({ class: 'unknown', source: 'unavailable' }), state: {}, lookups: [] };
  const off = fixture({ shareReads: false, driveTable: unavailable });
  assertRejectedBeforeAnyAccess(await allTools(off.tools, 'C:\\a\\x'), 'PATH_DRIVE_UNVERIFIED', off);
  assertRejectedBeforeAnyAccess(await allTools(off.tools, 'Z:\\f'), 'PATH_DRIVE_UNVERIFIED', off);
  assertRejectedBeforeAnyAccess(await allTools(off.tools, 'a.txt'), 'CWD_PATH_UNSUPPORTED', off);
  assertRejectedBeforeAnyAccess(await allTools(off.tools, '\\\\srv\\share\\f'), 'PATH_NETWORK_UNSUPPORTED', off);
  // 盘符表接口抛错与不可用同义。
  const throwing = fixture({ shareReads: false, driveTable: { lookup: async () => { throw new Error('query failed'); }, state: {} } });
  assertRejectedBeforeAnyAccess(await allTools(throwing.tools, 'C:\\a\\x'), 'PATH_DRIVE_UNVERIFIED', throwing);
  const on = fixture({ shareReads: true, driveTable: unavailable });
  assert.equal((await on.tools.execute('read_file', { path: 'C:\\a\\x' })).content, 'content of C:\\a\\x');
  assert.equal((await on.tools.execute('read_file', { path: 'Z:\\f' })).content, 'content of Z:\\f');
  assert.equal((await on.tools.execute('read_file', { path: 'a.txt' })).content, 'content of C:\\w\\a.txt');
});

test('ISS-643：父目录不可列但逐段 lstat 可核实——按前缀放行并带回核实标记；中间段是链接仍按链接拒绝；lstat 也拒绝时说明不等于目标不可读', async () => {
  const lstatRegularFile = async () => ({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, isBlockDevice: () => false, isCharacterDevice: () => false, isFIFO: () => false, isSocket: () => false, ino: 7, dev: 8 });
  for (const shareReads of [false, true]) {
    // 列目录被拒，但逐段 lstat 证明各段都不是链接、最终是普通文件：放行交给宿主，并标明核实方式。
    const f = fixture({ shareReads, failWith: { 'C:\\a': 'EACCES' }, nodeLstat: lstatRegularFile });
    const read = await f.tools.execute('read_file', { path: 'C:\\a\\b\\f' });
    assert.equal(read.status, 'ok', `shareReads=${shareReads}：父目录不可列时仍可按 lstat 前缀核实`);
    assert.equal(read.content, 'content of C:\\a\\b\\f');
    assert.equal(read.verifiedBy, LSTAT_PREFIXES_MARK);
    assert.equal(read.parentUnlistable, true);
    assert.equal(read.path, 'C:\\a\\b\\f', '交回与交给宿主一致的绝对路径');
    assert.deepEqual(f.fs.calls.map((call) => call.method), ['resolve', 'stat', 'readByteRange', 'stat']);
    assert.deepEqual(f.fs.calls.map((call) => call.path), ['C:\\a\\b\\f', 'C:\\a\\b\\f', 'C:\\a\\b\\f', 'C:\\a\\b\\f']);
    // 正常可列的路径不带核实标记，行为与原来相同。
    const plain = fixture({ shareReads });
    const normal = await plain.tools.execute('read_file', { path: 'C:\\a\\b\\f' });
    assert.equal(normal.verifiedBy, undefined);
    assert.equal(normal.parentUnlistable, undefined);
    // 回退的中间段是链接：不跟随、不交给宿主。
    const lstatMiddleLink = async (target) => ({
      isSymbolicLink: () => String(target).replace(/\\+$/u, '').toLowerCase().endsWith('\\a\\b'),
      isDirectory: () => false,
      isFile: () => true,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      ino: 7,
      dev: 8,
    });
    const viaLink = fixture({ shareReads, failWith: { 'C:\\a': 'EACCES' }, nodeLstat: lstatMiddleLink });
    const linked = await viaLink.tools.execute('read_file', { path: 'C:\\a\\b\\f' });
    assert.equal(linked.code, 'PATH_SYMLINK_UNSUPPORTED');
    assert.equal(linked.pathClass, 'symlink');
    assert.equal(linked.checkedBeforeResolve, true);
    assert.equal(viaLink.fs.calls.length, 0, '链接不交给宿主');
    // 回退时 lstat 也拒绝：报父目录不可列，消息说明缺的是逐段核实，不是目标文件不可读。
    const lstatDenied = async () => { throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' }); };
    const denied = fixture({ shareReads, failWith: { 'C:\\a': 'EACCES' }, nodeLstat: lstatDenied });
    const refused = await denied.tools.execute('read_file', { path: 'C:\\a\\b\\f' });
    assert.equal(refused.status, 'error');
    assert.equal(refused.code, 'FS_PERMISSION_DENIED');
    assert.equal(refused.pathClass, 'parent-unlistable');
    assert.equal(refused.checkedBeforeResolve, true);
    assert.match(refused.message, /无法列出上级目录，无法逐段核实/u);
    assert.match(refused.message, /这不等于目标文件不可读/u);
    assert.equal(JSON.stringify(refused).includes('"targetUnreadable"'), false);
    assert.equal(denied.fs.calls.length, 0);
    // 模型可见消息同样不落成“DSH 不允许读取此对象”。
    const reviewed = await denied.review.execute('read_file', { path: 'C:\\a\\b\\f' });
    assert.match(reviewed.payload.message, /这不等于目标文件不可读/u);
  }
});

test('父目录不可列：路径报错而不交给宿主（两种设置下都有），系统原因随错误带回；已找到的段不是目录按中性类型错误', async () => {
  for (const shareReads of [false, true]) {
    // 共享根不在树里（开启态才到达目录项阶段）：读 \\srv\other 的目录项报 ENOENT。
    const missingRoot = fixture({ shareReads });
    const result = await missingRoot.tools.execute('read_file', { path: '\\\\srv\\other\\f' });
    assert.equal(result.code, shareReads ? 'FS_NOT_FOUND' : 'PATH_NETWORK_UNSUPPORTED');
    if (shareReads) {
      assert.equal(result.pathClass, 'parent-unlistable', '报错来自目录项阶段');
      assert.equal(result.parent, '\\\\srv\\other\\');
      assert.equal(result.errno, 'ENOENT');
      assert.equal(result.checkedBeforeResolve, true);
    }
    assert.equal(missingRoot.fs.calls.length, 0, '不交给宿主');
    // 权限拒绝：按 FS_PERMISSION_DENIED 报错，不交给宿主。
    const locked = fixture({ shareReads, failWith: { 'C:\\a': 'EACCES' } });
    const denied = await locked.tools.execute('read_file', { path: 'C:\\a\\x' });
    assert.equal(denied.code, 'FS_PERMISSION_DENIED');
    assert.equal(denied.pathClass, 'parent-unlistable');
    assert.equal(denied.parent, 'C:\\a');
    assert.equal(denied.errno, 'EACCES');
    assert.equal(locked.fs.calls.length, 0);
    // 已找到的段不是目录：中性类型错误，不建议列目录（ISS-512 口径由插件给出）。
    const notDir = fixture({ shareReads, failWith: { 'C:\\a\\x': 'ENOTDIR' } });
    const mismatch = await notDir.tools.execute('read_file', { path: 'C:\\a\\x\\y' });
    assert.equal(mismatch.code, 'FS_PATH_TYPE_MISMATCH');
    assert.match(mismatch.message, /not a directory/u);
    assert.equal(JSON.stringify(mismatch).includes('list_dir'), false);
    assert.equal(notDir.fs.calls.length, 0);
  }
});

// ── 开启态 ───────────────────────────────────────────────────────────────

test('开启态：UNC、Z:、网络工作目录下的相对路径都到达 ctx.fs 并取回合成内容；Y: 也交给宿主；交给宿主的是规范化后的同一个字符串', async () => {
  const { tools, fs, driveTypes } = fixture({ shareReads: true });
  for (const raw of ['\\\\srv\\share\\f', '//srv/share/f', '\\\\?\\UNC\\srv\\share\\f', '//?/UNC/srv/share/f']) {
    const result = await tools.execute('read_file', { path: raw });
    assert.equal(result.status, 'ok', `${raw}：${result.code ?? result.status}`);
    assert.equal(result.content, 'content of \\\\srv\\share\\f');
  }
  assert.deepEqual(fs.calls.filter((call) => call.method === 'resolve').map((call) => call.path), ['\\\\srv\\share\\f', '\\\\srv\\share\\f', '\\\\srv\\share\\f', '\\\\srv\\share\\f']);
  const before = fs.calls.length;
  assert.equal((await tools.execute('read_file', { path: 'Z:\\f' })).content, 'content of Z:\\f');
  assert.equal((await tools.execute('read_file', { path: 'Y:\\f' })).content, 'content of Y:\\f', '表中没有的盘符也交给宿主');
  // 含 `..` 的 UNC 与带 `\\?\` 含 `..` 的写法：交给宿主的是归一后的字符串。
  const dots = await tools.execute('read_file', { path: '\\\\srv\\share\\a\\..\\x' });
  assert.equal(dots.content, 'content of \\\\srv\\share\\x');
  assert.equal(fs.calls.at(-3).path, '\\\\srv\\share\\x');
  const deepDots = await tools.execute('read_file', { path: '\\\\?\\C:\\a\\b\\..\\x' });
  assert.equal(deepDots.content, 'content of C:\\a\\x');
  assert.equal(fs.calls.at(-3).path, 'C:\\a\\x');
  assert.ok(fs.calls.slice(before).every((call) => !call.path.includes('..')), '宿主不可能收到含 `..` 的路径');
  const netCwd = fixture({ shareReads: true, cwd: 'Z:\\w' });
  assert.equal((await netCwd.tools.execute('read_file', { path: 'a.txt' })).content, 'content of Z:\\w\\a.txt');
  const uncCwd = fixture({ shareReads: true, cwd: '\\\\srv\\share\\w' });
  assert.equal((await uncCwd.tools.execute('read_file', { path: 'a.txt' })).content, 'content of \\\\srv\\share\\w\\a.txt');
  assert.equal(driveTypes.lookups.length + netCwd.driveTypes.lookups.length + uncCwd.driveTypes.lookups.length, 0, '开启态不查盘符表');
});

test('开启态：设备、URI、ambiguous 与链接仍拒绝；短名与第二份清单仍 PATH_SEGMENT_UNVERIFIED；拼错路径仍由插件直接返回；四个关闭态专用码不出现', async () => {
  const { tools, fs } = fixture({ shareReads: true });
  for (const [raw, code] of [['\\\\?\\PIPE\\x', 'PATH_DEVICE_UNSUPPORTED'], ['file:///C:/a/x', 'PATH_URI_UNSUPPORTED'], ['C:foo', 'PATH_AMBIGUOUS']]) {
    const result = await tools.execute('read_file', { path: raw });
    assert.equal(result.code, code, raw);
  }
  assert.equal((await tools.execute('read_file', { path: 'C:\\a\\link\\b\\f' })).code, 'PATH_SYMLINK_UNSUPPORTED');
  assert.equal((await tools.execute('file_info', { path: 'C:\\PROGRA~1\\app.exe' })).code, 'PATH_SEGMENT_UNVERIFIED');
  assert.equal((await tools.execute('read_file', { path: 'C:\\a\\x:ads' })).code, 'PATH_SEGMENT_UNVERIFIED');
  assert.equal((await tools.execute('read_file', { path: 'C:\\a\\link.\\f' })).code, 'PATH_SEGMENT_UNVERIFIED');
  assert.equal((await tools.execute('read_file', { path: 'C:\\workspace\\nope.txt' })).code, 'FS_NOT_FOUND');
  assert.equal(fs.calls.length, 0);
  // 关闭态专用码：开启态放行它们对应的全部入口，这些码不会出现；`PATH_MOUNT_UNVERIFIED` 仅非 Windows。
  assert.deepEqual([...SHARE_OFF_ONLY_CODES], ['PATH_NETWORK_UNSUPPORTED', 'PATH_DRIVE_NETWORK', 'PATH_DRIVE_UNVERIFIED', 'CWD_PATH_UNSUPPORTED', 'PATH_MOUNT_UNVERIFIED']);
  for (const raw of ['\\\\srv\\share\\f', 'Z:\\f', 'Y:\\f', 'a.txt']) {
    const result = await tools.execute('file_info', { path: raw });
    assert.equal(SHARE_OFF_ONLY_CODES.includes(result.code), false, `${raw} 在开启态不返回关闭态专用码（实际 ${result.code ?? 'ok'}）`);
  }
});

test('开启态不启动盘符查询：UNC、盘符与相对路径都到达宿主时 spawnImpl 没有被调用；关闭态同一装置只查询一次且是固定脚本', async () => {
  const { spawnImpl, calls } = fakeSpawn();
  const tree = synthTree();
  const on = createReviewTools({ fs: recordingFs(tree), binding: { cwdKnown: true, cwd: 'Z:\\w', sessionId: 's1' }, localPlatform: 'win32', localSpawn: spawnImpl, dirEntries: recordingDirEntries(tree).provider, shareReads: true, language: 'zh' });
  const onRead = await on.execute('read_file', { path: 'a.txt' });
  assert.equal(onRead.isError, false, JSON.stringify(onRead.payload));
  await on.execute('read_file', { path: '\\\\srv\\share\\f' });
  await on.execute('read_file', { path: 'Y:\\f' });
  assert.equal(calls.length, 0, '开启态零 spawn');
  const off = createReviewTools({ fs: recordingFs(tree), binding: { cwdKnown: true, cwd: 'C:\\w', sessionId: 's1' }, localPlatform: 'win32', localSpawn: spawnImpl, dirEntries: recordingDirEntries(tree).provider, shareReads: false, language: 'zh' });
  await off.execute('read_file', { path: 'C:\\a\\x' });
  await off.execute('read_file', { path: 'C:\\w\\a.txt' });
  assert.equal(calls.length, 1, '关闭态：首次路径检查发起一次查询，之后缓存');
  assert.equal(calls[0].args.some((arg) => arg.includes('Win32_LogicalDisk')), true, '查询是固定的盘符表脚本');
});

test('开启态：宿主拒绝仍返回宿主的 FS_PERMISSION_DENIED（对照负例）', async () => {
  const { tools, fs } = fixture({ shareReads: true, denied: ['\\\\srv\\share\\f'] });
  const result = await tools.execute('read_file', { path: '\\\\srv\\share\\f' });
  assert.equal(result.code, 'FS_PERMISSION_DENIED');
  assert.deepEqual(fs.calls.map((call) => call.method), ['resolve'], '到达宿主后被拒，插件不绕过');
});

test('审查工具集的模型可见文案：关闭态专用码带原因说明（确定是共享盘与无法确认盘符类型分开说），开启态 UNC 读取取回内容', async () => {
  const off = fixture({ shareReads: false });
  const rejected = await off.review.execute('read_file', { path: 'Z:\\f' });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.payload.code, 'PATH_DRIVE_NETWORK');
  assert.equal(rejected.payload.message, '该盘符已确认为网络驱动器；没有解析或读取该路径。共享盘读取已关闭；可改用本机路径。');
  const unverified = await off.review.execute('read_file', { path: 'Y:\\f' });
  assert.equal(unverified.payload.code, 'PATH_DRIVE_UNVERIFIED');
  assert.equal(unverified.payload.message, '无法确认这个盘符是否为本机磁盘，因此本次没有查询这条路径。');
  const on = fixture({ shareReads: true });
  const allowed = await on.review.execute('read_file', { path: 'Z:\\f' });
  assert.equal(allowed.isError, false);
  assert.equal(allowed.payload.content, 'content of Z:\\f');
});

// ── 文案 ─────────────────────────────────────────────────────────────────

/**
 * 四个关闭态专用码的完整说法（design §4.4）：区分确定是共享盘与无法确认盘符类型两种情况，
 * 不说“必须联网才能确认”，不引导模型劝用户打开开关。`PATH_DRIVE_UNVERIFIED` 采用设计中的建议句；
 * 其余三个码在原句后追加原因。四句的中英文都待需求负责人定稿，本表与 design §4.4 表逐字一致。
 */
const SHARE_OFF_SENTENCES = Object.freeze({
  // 路径是网络位置（UNC）：现行句＋原因。
  PATH_NETWORK_UNSUPPORTED: ['该路径指向网络位置（UNC 或网络设备命名空间）；解析它就可能连接远端，因此没有调用文件接口。请改用本机路径。共享盘读取已关闭。', 'The path names a network location (UNC or a network device namespace); resolving it could contact a remote host, so the file interface was not called. Use a local path. Reading network shares is turned off.'],
  // 已确认的网络驱动器：现行句＋原因与可以怎样继续。
  PATH_DRIVE_NETWORK: ['该盘符已确认为网络驱动器；没有解析或读取该路径。共享盘读取已关闭；可改用本机路径。', 'The drive is confirmed to be a network drive; the path was not resolved or read. Reading network shares is turned off; use a local path instead if there is one.'],
  // 查不到盘符类型：整句改写，只说无法确认与本次没有查询，不与“已确认的网络驱动器”混说。
  PATH_DRIVE_UNVERIFIED: ['无法确认这个盘符是否为本机磁盘，因此本次没有查询这条路径。', 'It could not be confirmed whether this drive is a local disk, so this path was not queried.'],
  // 相对路径：现行句＋原因。
  CWD_PATH_UNSUPPORTED: ['已记录的工作目录位于网络位置或盘符类型不可确认；相对路径没有解析。可改用可确认的本地绝对路径。共享盘读取已关闭。', 'The recorded working directory is on a network location or its drive type cannot be confirmed; the relative path was not resolved. Use a confirmed local absolute path. Reading network shares is turned off.'],
});

test('四个关闭态专用码：三个码的现行句不变、关闭态在其后追加原因句，`PATH_DRIVE_UNVERIFIED` 整句改写；开启态只有现行句；PATH_SEGMENT_UNVERIFIED 按 pathClass 分两句', () => {
  const base = {
    PATH_NETWORK_UNSUPPORTED: ['该路径指向网络位置（UNC 或网络设备命名空间）；解析它就可能连接远端，因此没有调用文件接口。请改用本机路径。', 'The path names a network location (UNC or a network device namespace); resolving it could contact a remote host, so the file interface was not called. Use a local path.'],
    PATH_DRIVE_NETWORK: ['该盘符已确认为网络驱动器；没有解析或读取该路径。', 'The drive is confirmed to be a network drive; the path was not resolved or read.'],
    CWD_PATH_UNSUPPORTED: ['已记录的工作目录位于网络位置或盘符类型不可确认；相对路径没有解析。可改用可确认的本地绝对路径。', 'The recorded working directory is on a network location or its drive type cannot be confirmed; the relative path was not resolved. Use a confirmed local absolute path.'],
  };
  for (const [index, lang] of ['zh', 'en'].entries()) {
    for (const [code, sentences] of Object.entries(base)) {
      assert.equal(localizedToolMessage(lang, { code }, { shareReads: true }).message, sentences[index], `${code} ${lang} 开启态只有现行句`);
      // 读不到设置按关闭处理：缺省同样带原因说明。
      const off = localizedToolMessage(lang, { code }, { shareReads: false }).message;
      assert.equal(off, SHARE_OFF_SENTENCES[code][index], `${code} ${lang} 关闭态带原因说明`);
      assert.equal(localizedToolMessage(lang, { code }).message, off, `${code} ${lang} 缺省按关闭`);
    }
    // `PATH_DRIVE_UNVERIFIED` 只在关闭态出现，整句改写：缺省与关闭同一句。
    const unverified = localizedToolMessage(lang, { code: 'PATH_DRIVE_UNVERIFIED' }, { shareReads: false }).message;
    assert.equal(unverified, SHARE_OFF_SENTENCES.PATH_DRIVE_UNVERIFIED[index], `PATH_DRIVE_UNVERIFIED ${lang}`);
    assert.equal(localizedToolMessage(lang, { code: 'PATH_DRIVE_UNVERIFIED' }).message, unverified, `PATH_DRIVE_UNVERIFIED ${lang} 缺省按关闭`);
  }
  // 两种说法确实分开：“确定是共享盘”的那句不含“无法确认”，“无法确认”的那句不说“已确认”，也不带“联网”“网络映射”字样。
  for (const [index] of ['zh', 'en'].entries()) {
    const confirmed = SHARE_OFF_SENTENCES.PATH_DRIVE_NETWORK[index];
    const unverified = SHARE_OFF_SENTENCES.PATH_DRIVE_UNVERIFIED[index];
    assert.equal(confirmed.includes('无法确认') || confirmed.includes('could not be confirmed'), false, '确定是共享盘的说法不混入“无法确认”');
    assert.equal(unverified.includes('已确认') || unverified.includes('is confirmed'), false, '无法确认盘符类型的说法不混入“已确认”');
    for (const sentence of [confirmed, unverified]) {
      for (const banned of ['联网', 'network access', '网络映射', 'network mapping', '请用户', 'ask the user', '插件设置', 'plugin settings', '管理员', 'administrator']) {
        assert.equal(sentence.includes(banned), false, `盘符两句不出现“${banned}”：${sentence}`);
      }
    }
  }
  for (const [code, sentences] of Object.entries(SHARE_OFF_SENTENCES)) {
    for (const [index, lang] of ['zh', 'en'].entries()) {
      assert.equal(localizedToolMessage(lang, { code }, { shareReads: false }).message, sentences[index], `${code} ${lang} 关闭态完整说法`);
      for (const banned of ['请用户', 'ask the user', '插件设置中开启', 'turn it on', 'turn on the setting', 'turn on reading']) {
        assert.equal(sentences[index].includes(banned), false, `${code} ${lang} 不引导模型劝用户打开开关：${sentences[index]}`);
      }
    }
  }
  assert.equal(localizedToolMessage('zh', { code: 'PATH_SEGMENT_UNVERIFIED', pathClass: 'short-name-unverified' }).message, '路径中有一段是 8.3 短名（如 PROGRA~1），父目录只列出长名，无法核实它指向什么；没有解析或读取。请改用长名路径。');
  assert.equal(localizedToolMessage('zh', { code: 'PATH_SEGMENT_UNVERIFIED', pathClass: 'segment-not-matched' }).message, '路径中有一段的写法可能被 Windows 解析成另一个名字，例如带尾随点或空格的别名；不访问就无法核实它指向什么，所以没有交给 DSH 解析，也没有访问该路径。请写出准确的长名路径。');
  assert.equal(localizedToolMessage('en', { code: 'PATH_SEGMENT_UNVERIFIED', pathClass: 'segment-not-matched' }).message, 'A path segment is written in a form Windows may resolve to a different name, such as an alias with a trailing dot or space. What it refers to cannot be verified without accessing it, so it was not passed to DSH for resolution and the path was not accessed. Write the exact long-name path.');
  // 其他码不带原因说明。
  assert.equal(localizedToolMessage('zh', { code: 'FS_NOT_FOUND' }, { shareReads: false }).message, '找不到此路径。');
  assert.equal(localizedToolMessage('zh', { code: 'PATH_SYMLINK_UNSUPPORTED' }, { shareReads: false }).message.includes('共享盘读取已关闭'), false);
});

test('系统提示“调查方法”段的关闭句：如实说明没有查询的路径及原因，不引导模型劝用户打开开关；开启句不变；非 Windows 按挂载共享取句', () => {
  const build = (language, shareReads, platform = 'win32') => buildSystemPrompt({ language, policy: { status: 'applied', language, text: 'POLICY', digest: 'd' }, toolDefinitions: [], shareReads, platform });
  // 共享盘读取关闭时的提示，中英文都待需求负责人定稿（design §15.1 第 10 项）。
  const OFF_NOTE = {
    zh: '共享盘读取已关闭：文件工具不访问网络共享（UNC 路径与映射盘符），盘符类型无法确认的路径也不查询，也不经本地链接或无法核实的路径段到达共享；相关调用会返回说明而没有访问。遇到因此没有查询的路径时，如实说明本次没有查询这条路径及原因，按风险与授权继续判断；可以建议改用本地路径。路径可能在共享盘不是拒绝理由。',
    en: 'Reading network shares is turned off: the file tools do not access network shares (UNC paths and mapped drives), do not query paths whose drive type cannot be confirmed, and do not reach shares through local links or unverifiable path segments; such calls return an explanation without accessing anything. When a path is not queried for this reason, state that it was not queried this time and why, then continue under the risk and authorization rules. You may suggest a local path. A path possibly being on a share is not a reason to deny.',
  };
  const NON_WINDOWS_OFF_NOTE = {
    zh: '共享盘读取已关闭：文件工具不访问挂载到本地目录的网络共享（如 NFS、SMB），挂载类型无法确认的路径也不查询，也不经本地链接或无法核实的路径段到达共享；相关调用会返回说明而没有访问。遇到因此没有查询的路径时，如实说明本次没有查询这条路径及原因，按风险与授权继续判断；可以建议改用本地路径。路径可能在共享盘不是拒绝理由。',
    en: 'Reading network shares is turned off: the file tools do not access network shares mounted to local directories (such as NFS or SMB), do not query paths whose mount type cannot be confirmed, and do not reach shares through local links or unverifiable path segments; such calls return an explanation without accessing anything. When a path is not queried for this reason, state that it was not queried this time and why, then continue under the risk and authorization rules. You may suggest a local path. A path possibly being on a share is not a reason to deny.',
  };
  for (const [lang, index] of [['zh', 0], ['en', 1]]) {
    const off = build(lang, false);
    assert.equal(off.shareReadsNote, OFF_NOTE[lang]);
    assert.ok(off.text.includes(off.shareReadsNote));
    for (const banned of ['请用户在插件设置中开启', 'ask the user to turn on', '缺少的资料只在共享盘上时', 'If missing material exists only on a share']) {
      assert.equal(OFF_NOTE[lang].includes(banned), false, `${lang} 关闭句不再出现“${banned}”`);
    }
    const linuxOff = build(lang, false, 'linux');
    assert.equal(linuxOff.shareReadsNote, NON_WINDOWS_OFF_NOTE[lang]);
    assert.ok(linuxOff.text.includes(linuxOff.shareReadsNote));
    for (const banned of ['UNC', '盘符', 'mapped drives', 'drive type']) {
      assert.equal(NON_WINDOWS_OFF_NOTE[lang].includes(banned), false, `${lang} 非 Windows 关闭句不出现“${banned}”`);
    }
  }
  const on = build('en', true);
  assert.equal(on.shareReadsNote, 'Reading network shares is turned on: when needed, the file tools may read share paths and mapped drives that DSH permits, taking only material relevant to this decision; local links are still not followed. No other network access is allowed.');
  assert.ok(on.text.includes(on.shareReadsNote));
  const linuxOn = build('zh', true, 'linux');
  assert.equal(linuxOn.shareReadsNote, '共享盘读取已开启：需要时可用文件工具读取 DSH 有权限访问的挂载网络共享路径，只取与本次判断有关的资料；本地链接仍不跟随。这不允许任何其他联网。');
  assert.ok(linuxOn.text.includes(linuxOn.shareReadsNote));
  assert.equal(build('en', true, 'linux').shareReadsNote, 'Reading network shares is turned on: when needed, the file tools may read mounted network share paths that DSH permits, taking only material relevant to this decision; local links are still not followed. No other network access is allowed.');
  assert.equal(build('zh', undefined).shareReadsNote.includes('已关闭'), true, '读不到设置按关闭处理');
});

// ── 非 Windows 平台的挂载表识别（design §4.4） ─────────────────────────────

const LINUX_MOUNTINFO = [
  '36 29 0:32 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
  '104 36 0:55 / /mnt/my\\040share rw,nosuid - nfs4 server:/export rw',
  '105 36 0:56 / /mnt/odd\\040fuse rw - fuse.raw rw',
  '106 36 0:57 / /mnt/ssh\\134x rw - fuse.sshfs sshfs rw',
  '107 36 0:58 / /mnt/smb rw - cifs //server/share rw',
].join('\n');

const MAC_MOUNT_OUTPUT = [
  '/dev/disk1s1 on / (apfs, local, read-only, journaled)',
  '/dev/disk3s1 on /Volumes/My Disk (apfs, local, nodev, nosuid, journaled, noowners)',
  'map auto_home on /home (autofs, automounted, nobrowse)',
  'server:/export on /Volumes/Net Share (nfs, nodev, nosuid, mounted by user)',
  '//user@server/share on /Volumes/SMB (smbfs, nodev, nosuid, mounted by user)',
  '/dev/disk4 on /Volumes/Unknown (foo, local)',
].join('\n');

/** 最小 POSIX 路径工具装置：记录宿主与目录项/Node lstat 调用次数。 */
function posixFixture({ mountTable, cwd = '/home/u/project', shareReads = false, mountLookup } = {}) {
  const calls = [];
  const state = { dirReads: 0, lstatCalls: 0 };
  const fs = {
    async resolve(target) {
      const value = typeof target === 'string' ? target : String(target?.targetKey ?? target);
      calls.push({ method: 'resolve', path: value });
      return { targetKey: value, displayPath: value };
    },
    async stat(target) {
      const value = typeof target === 'string' ? target : String(target?.targetKey ?? target);
      calls.push({ method: 'stat', path: value });
      return { type: value.endsWith('/') ? 'directory' : 'file', size: 1 };
    },
    async readText(target) {
      calls.push({ method: 'readText', path: String(target?.targetKey ?? target) });
      return 'content';
    },
    processPath: (target) => String(target?.displayPath ?? target),
  };
  const childrenOf = (dir) => {
    const child = (name, directory) => ({
      name,
      isSymbolicLink: () => false,
      isDirectory: () => directory,
      isFile: () => directory !== true,
    });
    const table = {
      '/': [child('home', true), child('mnt', true)],
      '/home': [child('u', true)],
      '/home/u': [child('project', true)],
      '/home/u/project': [child('a.txt', false)],
      '/mnt': [child('share', true), child('odd', true)],
      '/mnt/share': [child('proj', true), child('a.txt', false)],
      '/mnt/share/proj': [child('a.txt', false)],
      '/mnt/odd': [child('proj', true), child('a.txt', false)],
      '/mnt/odd/proj': [child('a.txt', false)],
    };
    return table[dir] ?? [];
  };
  const dirEntries = async (dir) => {
    state.dirReads += 1;
    calls.push({ method: 'dirEntries', path: String(dir) });
    return childrenOf(String(dir));
  };
  const nodeLstat = async (target) => {
    state.lstatCalls += 1;
    calls.push({ method: 'lstat', path: String(target) });
    return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, size: 1 };
  };
  const boundary = createPathBoundary({
    platform: 'linux',
    cwd: { known: true, path: cwd },
    shareReads,
    ...(mountLookup === undefined ? {} : { mountLookup }),
    ...(mountTable === undefined ? {} : { mountTable }),
  });
  const tools = createFsTools({ fs, platform: 'linux', cwd: { known: true, path: cwd }, shareReads, dirEntries, nodeLstat, pathBoundary: boundary });
  return { fs, calls, state, boundary, tools };
}

test('POSIX 挂载表解析：Linux mountinfo 八进制转义与空格、macOS mount 输出空格与括号；最长挂载点分类', () => {
  const linux = parseMountInfo(LINUX_MOUNTINFO);
  assert.equal(linux.get('/'), 'ext4');
  assert.equal(linux.get('/mnt/my share'), 'nfs4', '\\040 解为空格');
  assert.equal(linux.get('/mnt/odd fuse'), 'fuse.raw');
  assert.equal(linux.get('/mnt/ssh\\x'), 'fuse.sshfs', '\\134 解为反斜杠');
  assert.equal(linux.get('/mnt/smb'), 'cifs');

  const mac = parseMacMountOutput(MAC_MOUNT_OUTPUT);
  assert.equal(mac.get('/Volumes/My Disk'), 'apfs', '挂载点里的空格按最后一个“ (”切分保留');
  assert.equal(mac.get('/home'), 'autofs');
  assert.equal(mac.get('/Volumes/Net Share'), 'nfs');
  assert.equal(mac.get('/Volumes/SMB'), 'smbfs');
  assert.equal(mac.get('/Volumes/Unknown'), 'foo');

  assert.equal(mountClassOfType('nfs4', { platform: 'linux', mountPoint: '/mnt/my share' }), 'network');
  assert.equal(mountClassOfType('cifs', { platform: 'linux' }), 'network');
  assert.equal(mountClassOfType('fuse.sshfs', { platform: 'linux' }), 'network');
  assert.equal(mountClassOfType('fuse.raw', { platform: 'linux' }), 'unknown', '裸 fuse 按无法确认');
  assert.equal(mountClassOfType('ext4', { platform: 'linux' }), 'local');
  assert.equal(mountClassOfType('apfs', { platform: 'darwin' }), 'local');
  assert.equal(mountClassOfType('autofs', { platform: 'darwin', mountPoint: '/home' }), 'network', 'autofs /home 与 /net 按网络');
  assert.equal(mountClassOfType('autofs', { platform: 'darwin', mountPoint: '/Volumes/Other' }), 'unknown');
});

test('POSIX 挂载查询：Linux 挂载表只读一次并按最长挂载点分类；空表/不可读按 unknown', async () => {
  let reads = 0;
  const drive = createDriveTypes({ platform: 'linux', mountInfo: () => { reads += 1; return LINUX_MOUNTINFO; } });
  assert.equal(drive.mountState.status, 'unqueried', '未查询前不预读挂载表');
  assert.equal((await drive.mountLookup('/mnt/my share/sub')).class, 'network');
  assert.equal((await drive.mountLookup('/home/u/file')).class, 'local');
  assert.equal((await drive.mountLookup('/mnt/odd fuse/file')).class, 'unknown');
  assert.equal(reads, 1, '同一实例只读一次挂载表');
  assert.equal(drive.mountState.cacheHits, 2);

  const empty = createDriveTypes({ platform: 'linux', mountInfo: '' });
  const lookup = await empty.mountLookup('/anything');
  assert.equal(lookup.class, 'unknown');
  assert.equal(empty.mountState.status, 'empty-table');
  const noTable = createDriveTypes({ platform: 'linux', mountInfo: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } });
  assert.equal((await noTable.mountLookup('/x')).class, 'unknown');
  assert.equal(noTable.mountState.status, 'unavailable');
});

test('POSIX 关闭态：network 拒绝、unknown 两次设置都跳过、local 才进入目录项并访问宿主；全程零越界访问', async () => {
  const mounts = new Map([['/', 'ext4'], ['/mnt/share', 'nfs4'], ['/mnt/odd', 'fuse.raw']]);

  // 直接网络路径：关闭态 PATH_NETWORK_UNSUPPORTED，零目录项/宿主/Node 侧调用。
  let fx = posixFixture({ mountTable: mounts, shareReads: false });
  for (const tool of ['read_file', 'file_info', 'list_dir']) {
    const result = await fx.tools.execute(tool, { path: '/mnt/share/a.txt' });
    assert.equal(result.status, 'error', tool);
    assert.equal(result.code, 'PATH_NETWORK_UNSUPPORTED', tool);
    assert.equal(result.checkedBeforeResolve, true, tool);
  }
  assert.equal(fx.calls.length, 0, 'network 不调用 ctx.fs、dirEntries 或 lstat');
  assert.equal(fx.state.dirReads, 0);
  assert.equal(fx.state.lstatCalls, 0);

  // unknown 挂载类别：关闭与开启态都跳过，零访问。
  for (const shareReads of [false, true]) {
    fx = posixFixture({ mountTable: mounts, shareReads });
    const unknown = await fx.tools.execute('read_file', { path: '/mnt/odd/a.txt' });
    assert.equal(unknown.status, 'error');
    assert.equal(unknown.code, 'PATH_MOUNT_UNVERIFIED');
    assert.equal(unknown.checkedBeforeResolve, true);
    assert.equal(fx.calls.length, 0, `unknown 零访问（shareReads=${shareReads}）`);
    assert.equal(fx.state.dirReads, 0);
    assert.equal(fx.state.lstatCalls, 0);
  }

  // 相对路径的执行目录在 network 或 unknown 上：不解析，零访问。
  for (const [cwd, expected] of [['/mnt/share/proj', 'CWD_PATH_UNSUPPORTED'], ['/mnt/odd/proj', 'CWD_PATH_UNSUPPORTED']]) {
    const lookups = [];
    fx = posixFixture({ cwd, shareReads: false, mountLookup: async (p) => {
      lookups.push(p);
      const mountPoint = p.startsWith('/mnt/share') ? '/mnt/share' : p.startsWith('/mnt/odd') ? '/mnt/odd' : '/';
      return { class: mountClassOfType(mounts.get(mountPoint), { platform: 'linux' }) };
    } });
    const result = await fx.tools.execute('read_file', { path: 'a.txt' });
    assert.equal(result.status, 'error');
    assert.equal(result.code, expected);
    assert.deepEqual(lookups, [cwd], '只查执行目录挂载类别，不解析、不查目标路径');
    assert.equal(fx.calls.length, 0);
    assert.equal(fx.state.dirReads, 0);
    assert.equal(fx.state.lstatCalls, 0);
  }

  // 本地路径对照正例：只有 local 进入第 6 步并读到宿主内容。
  fx = posixFixture({ mountTable: mounts, shareReads: false });
  const local = await fx.tools.execute('read_file', { path: '/home/u/project/a.txt' });
  assert.equal(local.status, 'ok', JSON.stringify(local));
  assert.ok(fx.calls.some((call) => call.method === 'resolve'), 'local 路径调用宿主解析');
  assert.ok(fx.calls.some((call) => call.method === 'readText'), 'local 路径读取内容');
});

test('POSIX 开启态：network 路径按普通本地路径进入宿主；执行目录在共享上的相对路径也可解析', async () => {
  const mounts = new Map([['/', 'ext4'], ['/mnt/share', 'nfs4']]);
  let fx = posixFixture({ mountTable: mounts, shareReads: true });
  const direct = await fx.tools.execute('read_file', { path: '/mnt/share/a.txt' });
  assert.equal(direct.status, 'ok', JSON.stringify(direct));
  assert.ok(fx.calls.some((call) => call.method === 'resolve'));
  fx = posixFixture({ mountTable: mounts, cwd: '/mnt/share/proj', shareReads: true });
  const relative = await fx.tools.execute('read_file', { path: 'a.txt' });
  assert.equal(relative.status, 'ok', JSON.stringify(relative));
  // 但 unknown 在开启态同样跳过（不因开关放行）。
  fx = posixFixture({ mountTable: new Map([['/', 'ext4']]), shareReads: true, mountLookup: async () => ({ class: 'unknown' }) });
  const unknown = await fx.tools.execute('read_file', { path: '/x/a.txt' });
  assert.equal(unknown.code, 'PATH_MOUNT_UNVERIFIED');
  assert.equal(fx.calls.length, 0);
});

test('POSIX 无挂载表（读取失败/空表）：关闭态相对路径 CWD_PATH_UNSUPPORTED、绝对路径 PATH_MOUNT_UNVERIFIED；开启态无表可查、按普通路径进入宿主', async () => {
  const emptyDrive = createDriveTypes({ platform: 'linux', mountInfo: '' });
  for (const shareReads of [false, true]) {
    const boundary = createPathBoundary({
      platform: 'linux',
      cwd: { known: true, path: '/home/u' },
      shareReads,
      driveTypes: emptyDrive,
    });
    const absolute = await boundary.check('/home/u/a.txt');
    if (!shareReads) {
      // 关闭态没有挂载表：按挂载类别 unknown 跳过。
      assert.equal(absolute.ok, false);
      assert.equal(absolute.error.code, 'PATH_MOUNT_UNVERIFIED');
    } else {
      assert.equal(absolute.ok, true, '开启态没有挂载表可查时仍进入第 6 步');
      assert.equal(absolute.pathClass, 'mount-unverified');
    }
    const relative = await boundary.check('a.txt');
    if (!shareReads) {
      assert.equal(relative.ok, false);
      assert.equal(relative.error.code, 'CWD_PATH_UNSUPPORTED');
    } else {
      assert.equal(relative.ok, true, '开启态执行目录无表可查时相对路径照常解析');
      assert.equal(relative.pathClass, 'mount-unverified');
    }
    const fx = posixFixture({ cwd: '/home/u', shareReads, mountLookup: async () => ({ class: 'unknown' }) });
    const rel = await fx.tools.execute('read_file', { path: 'a.txt' });
    assert.equal(rel.status, 'error');
    assert.equal(rel.code, 'CWD_PATH_UNSUPPORTED', '有查询结果但类型 unknown 时执行目录仍不解析');
    assert.equal(fx.calls.length, 0);
    assert.equal(fx.state.dirReads, 0);
    assert.equal(fx.state.lstatCalls, 0);
    if (shareReads) {
      const noTable = posixFixture({ shareReads, mountLookup: emptyDrive.mountLookup });
      const allowed = await noTable.tools.execute('read_file', { path: 'a.txt' });
      assert.equal(allowed.status, 'ok', JSON.stringify(allowed));
      assert.ok(noTable.calls.some((call) => call.method === 'resolve'));
    }
  }
});

test('POSIX 缺挂载表的相对路径先返回 CWD_PATH_UNSUPPORTED，且不读取目标目录', async () => {
  const grants = [];
  const boundary = createPathBoundary({
    platform: 'linux',
    cwd: { known: true, path: '/home/u' },
    mountLookup: async (absolute) => { grants.push(absolute); return { class: 'unknown' }; },
  });
  const checked = await boundary.check('a.txt');
  assert.equal(checked.ok, false);
  assert.equal(checked.error.code, 'CWD_PATH_UNSUPPORTED');
  assert.deepEqual(grants, ['/home/u'], '只查执行目录，不查未解析的目标');
});

test('POSIX 共享挂载上的执行目录与目标路径：关闭态只在目录项之前判定，宿主与 Node 侧零调用', async () => {
  const mountInfo = LINUX_MOUNTINFO;
  const drive = createDriveTypes({ platform: 'linux', mountInfo });
  const fx = posixFixture({ cwd: '/mnt/smb/proj', shareReads: false, mountLookup: (absolute) => drive.mountLookup(absolute) });
  const result = await fx.tools.execute('search_files', { path: '.', query: 'needle' });
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'CWD_PATH_UNSUPPORTED');
  assert.equal(fx.calls.length, 0);
  assert.equal(fx.state.dirReads, 0);
  assert.equal(fx.state.lstatCalls, 0);
});

test('POSIX macOS 挂载输出按夹具分类：固定路径 /sbin/mount、无 shell；带空格挂载点保留', async () => {
  const calls = [];
  const mac = createDriveTypes({
    platform: 'darwin',
    mountCommand: '/sbin/mount',
    exists: () => true,
    spawnImpl: (command, args, options) => {
      calls.push({ command, args: [...args], options });
      const child = new EventEmitter();
      child.pid = 4242;
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.stderr = new EventEmitter();
      child.stderr.setEncoding = () => {};
      child.kill = () => true;
      setImmediate(() => {
        child.stdout.emit('data', MAC_MOUNT_OUTPUT);
        child.emit('close', 0, null);
      });
      return child;
    },
  });
  assert.equal((await mac.mountLookup('/Volumes/Net Share/sub')).class, 'network');
  assert.equal((await mac.mountLookup('/Volumes/My Disk/file')).class, 'local');
  assert.equal((await mac.mountLookup('/Volumes/Unknown/file')).class, 'unknown');
  assert.equal((await mac.mountLookup('/home/u')).class, 'network', 'autofs /home 按网络');
  assert.equal(calls.length, 1, '一次查询后复用同一张挂载表');
  assert.equal(calls[0].command, '/sbin/mount');
  assert.deepEqual(calls[0].args, []);
  assert.equal(calls[0].options.shell, false);
  assert.equal(mac.mountState.status, 'ok');
});

// ── 自动补读 AGENTS.md ─────────────────────────────────────────────────────

/** 最小会话宿主：一条用户消息、没有指令事件，所以装配会补读当前 AGENTS.md。 */
function sessionHost(cwd) {
  const events = [{ type: 'user/message', seq: 0, time: 1, surfaceOp: 'append', data: { id: 'm0', role: 'user', content: [{ type: 'text', text: 'do the task' }], source: { kind: 'user', rpcId: 'r1' } } }];
  return createSessionReader({
    sessionQuery: {
      observeSession: async (id, options) => ({ header: { id, cwd }, events, cursor: 0, inheritedEventCount: 0, ...(options?.projectionMode === 'all' ? { projections: { cursor: 0, values: { inbox: { 'next-turn': [], 'next-step': [] } } } } : {}) }),
      readTitleSnapshot: async (id) => ({ session: { id, cwd } }),
    },
    sessionController: { page: async () => ({ records: [], hasMore: false }) },
  });
}

async function assembleWithReRead({ shareReads, cwd, tree = synthTree(), drives = DEFAULT_DRIVES, failWith, platform = 'win32', language = 'en', fs: fsOverride }) {
  const fs = fsOverride ?? recordingFs(tree);
  const entries = recordingDirEntries(tree, { failWith });
  const pathBoundary = createPathBoundary({ platform, cwd: { known: true, path: cwd }, driveTypes: fakeDriveTypes(drives), shareReads });
  const binding = { sessionId: 's1', callId: 'c1', toolName: 'pwsh', sessionInfo: { kind: 'main' }, requester: { inbox: { nextTurn: [], nextStep: [] } }, arguments: { command: 'Get-Date' }, argumentsSource: 'cache', cwd, cwdKnown: true };
  const materials = await assembleContext({ binding, cfg: {}, reader: sessionHost(cwd), readCurrentInstructions: (dir, signal, boundary) => readCurrentInstructions(fs, dir, signal, boundary, { platform, dirEntries: entries.provider, lstat: synthLstat(tree, failWith) }), pathBoundary, language });
  return { materials, fs, entries, pathBoundary, text: renderMaterialStatus(materials, language) };
}

/** 材料状态块里由补读写入的结构化说明（装配方另有一条关于接件位置的既有字符串说明，不属本用例）。 */
const skipNotes = (materials) => materials.materialStatus.notes.filter((note) => note !== null && typeof note === 'object');

test('ISS-644：自动补读 AGENTS.md 与文件工具共用总时限——到点后不读目录项、不调用宿主', async () => {
  const tree = synthTree();
  const fs = recordingFs(tree);
  const entries = recordingDirEntries(tree);
  const boundary = createPathBoundary({ platform: 'win32', cwd: { known: true, path: 'C:\\w' }, driveTypes: fakeDriveTypes(DEFAULT_DRIVES), shareReads: false });
  const result = await readCurrentInstructions(fs, 'C:\\w', undefined, boundary, { platform: 'win32', dirEntries: entries.provider, deadline: () => 0 });
  assert.equal(result.stopped, true, '到点以中止结果交回，不当作已跳过或不存在');
  assert.equal(entries.reads.length, 0, '到点后不读目录项');
  assert.equal(fs.calls.length, 0, '到点后不调用宿主 fs');
});

test('ISS-644：AGENTS.md 补读在目录项核对返回后到点——不再调用 fs.resolve/stat/readText', async () => {
  const tree = synthTree();
  const fs = recordingFs(tree);
  const baseEntries = recordingDirEntries(tree);
  let expired = false;
  const entries = { provider: async (dir) => { expired = true; return baseEntries.provider(dir); } };
  const boundary = createPathBoundary({ platform: 'win32', cwd: { known: true, path: 'C:\\w' }, driveTypes: fakeDriveTypes(DEFAULT_DRIVES), shareReads: false });
  const result = await readCurrentInstructions(fs, 'C:\\w', undefined, boundary, {
    platform: 'win32', dirEntries: entries.provider, deadline: () => (expired ? 0 : 1000),
  });
  assert.ok(result === undefined || result.stopped === true, '目录项返回后到点，放弃后续读取');
  assert.equal(fs.calls.length, 0, '到点后不再 resolve/stat/readText');
});

test('ISS-644：AGENTS.md 补读在 resolve/stat/readText 各自返回后到点——不再发起下一步宿主访问', async () => {
  for (const [point, expected] of [['resolve', ['resolve']], ['stat', ['resolve', 'stat']], ['readText', ['resolve', 'stat', 'readText']]]) {
    const tree = synthTree();
    const base = recordingFs(tree);
    let expired = false;
    const fs = { ...base };
    fs[point] = async (...args) => {
      const value = await base[point](...args);
      expired = true;
      return value;
    };
    const boundary = createPathBoundary({ platform: 'win32', cwd: { known: true, path: 'C:\\w' }, driveTypes: fakeDriveTypes(DEFAULT_DRIVES), shareReads: false });
    const result = await readCurrentInstructions(fs, 'C:\\w', undefined, boundary, {
      platform: 'win32', dirEntries: recordingDirEntries(tree).provider, deadline: () => (expired ? 0 : 1000),
    });
    assert.equal(result.stopped, true, `${point} 返回后到点，以中止结果交回`);
    assert.deepEqual(base.calls.map((call) => call.method), expected, `${point} 之后不再发起宿主访问`);
  }
});

test('ISS-644：宿主 readText 不响应 signal 时由截止竞争及时返回，迟到结果不改变结论', async () => {
  const tree = synthTree();
  const base = recordingFs(tree);
  let lateResolve;
  const hanging = {
    ...base,
    readText: () => new Promise((resolve) => { lateResolve = () => resolve('LATE SECRET'); }),
  };
  const boundary = createPathBoundary({ platform: 'win32', cwd: { known: true, path: 'C:\\w' }, driveTypes: fakeDriveTypes(DEFAULT_DRIVES), shareReads: false });
  const startedAt = Date.now();
  const result = await readCurrentInstructions(hanging, 'C:\\w', undefined, boundary, {
    platform: 'win32', dirEntries: recordingDirEntries(tree).provider, deadline: () => 50,
  });
  assert.equal(result.stopped, true, '到点中止，不继续等待宿主读取');
  assert.ok(Date.now() - startedAt < 500, `及时返回：${Date.now() - startedAt}ms`);
  lateResolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(result.stopped, true, '迟到结果不改变已回结论');
});

test('ISS-644：中止的 AGENTS.md 读取写进材料状态，不登记为调查残留', async () => {
  const tree = synthTree();
  const materials = await assembleContext({
    binding: { sessionId: 's1', callId: 'c1', toolName: 'pwsh', sessionInfo: { kind: 'main' }, requester: { inbox: { nextTurn: [], nextStep: [] } }, arguments: { command: 'x' }, argumentsSource: 'cache', cwd: 'C:\\w', cwdKnown: true },
    cfg: {},
    reader: sessionHost('C:\\w'),
    readCurrentInstructions: async () => ({ stopped: true }),
    pathBoundary: createPathBoundary({ platform: 'win32', cwd: { known: true, path: 'C:\\w' }, driveTypes: fakeDriveTypes(DEFAULT_DRIVES), shareReads: false }),
    language: 'en',
  });
  assert.deepEqual(materials.materialStatus.notes.filter((note) => typeof note === 'object'), [{ key: 'agents-file-read-stopped', code: 'STOPPED' }]);
});

test('自动补读 AGENTS.md：关闭态工作目录在网络盘符或 UNC 上时不读任何目录项、不调用宿主，材料状态块写“共享盘读取已关闭”说明；开启态同一工作目录补读成功', async () => {
  for (const cwd of ['Z:\\w', '\\\\srv\\share\\w']) {
    const off = await assembleWithReRead({ shareReads: false, cwd });
    assert.equal(off.materials.blocks.some((block) => block.type === 'file:AGENTS.md'), false);
    assert.equal(off.fs.calls.length, 0, '没有 ctx.fs 调用');
    assert.equal(off.entries.reads.length, 0, '没有目录项读取');
    assert.deepEqual(skipNotes(off.materials), [{ key: 'agents-file-skipped-share-off', code: 'CWD_PATH_UNSUPPORTED' }]);
    assert.ok(off.text.includes(`- note: ${MATERIAL_NOTE_TEXTS['agents-file-skipped-share-off'].en}`));
    const on = await assembleWithReRead({ shareReads: true, cwd });
    const block = on.materials.blocks.find((item) => item.type === 'file:AGENTS.md');
    assert.ok(block !== undefined, `${cwd} 开启态应有 AGENTS.md 块`);
    assert.equal(block.text, `content of ${cwd}\\AGENTS.md`);
    assert.deepEqual(on.fs.calls.map((call) => call.path), [`${cwd}\\AGENTS.md`, `${cwd}\\AGENTS.md`, `${cwd}\\AGENTS.md`], 'resolve、stat、readText 用同一个归一后的绝对路径');
    assert.deepEqual(skipNotes(on.materials), []);
  }
});

test('自动补读 AGENTS.md：盘符表不可用时关闭态同样跳过并说明，开启态不受影响；中文审查语言取中文句', async () => {
  const unavailable = { lookup: async () => ({ class: 'unknown', source: 'unavailable' }), state: {} };
  const off = await assembleWithReRead({ shareReads: false, cwd: 'C:\\w', drives: unavailable });
  assert.equal(off.materials.blocks.some((block) => block.type === 'file:AGENTS.md'), false);
  assert.equal(off.fs.calls.length + off.entries.reads.length, 0);
  assert.deepEqual(skipNotes(off.materials), [{ key: 'agents-file-skipped-share-off', code: 'CWD_PATH_UNSUPPORTED' }]);
  assert.ok(off.text.includes(`- note: ${MATERIAL_NOTE_TEXTS['agents-file-skipped-share-off'].en}`));
  const zh = await assembleWithReRead({ shareReads: false, cwd: 'Z:\\w', language: 'zh' });
  assert.ok(zh.text.includes(`- 说明: ${MATERIAL_NOTE_TEXTS['agents-file-skipped-share-off'].zh}`));
  const on = await assembleWithReRead({ shareReads: true, cwd: 'C:\\w', drives: unavailable });
  assert.ok(on.materials.blocks.some((block) => block.type === 'file:AGENTS.md'));
});

test('自动补读 AGENTS.md：经过链接、可被改写的段或父目录不可列时，两种设置下都跳过并写“路径无法核实”说明；文件不存在写“没有文件”说明并与读取故障分开', async () => {
  for (const shareReads of [false, true]) {
    // 工作目录本身经联结点：AGENTS.md 的父目录是链接。
    const viaLink = await assembleWithReRead({ shareReads, cwd: 'C:\\a\\link' });
    assert.equal(viaLink.materials.blocks.some((block) => block.type === 'file:AGENTS.md'), false);
    assert.deepEqual(skipNotes(viaLink.materials), [{ key: 'agents-file-skipped-unverified', code: 'PATH_SYMLINK_UNSUPPORTED' }]);
    assert.ok(viaLink.text.includes(`- note: ${MATERIAL_NOTE_TEXTS['agents-file-skipped-unverified'].en}`));
    assert.equal(viaLink.fs.calls.length, 0);
    // 工作目录的某一段带尾随点：第一份清单，在读目录项之前拒绝。
    const trailingDot = await assembleWithReRead({ shareReads, cwd: 'C:\\a\\link.' });
    assert.deepEqual(skipNotes(trailingDot.materials), [{ key: 'agents-file-skipped-unverified', code: 'PATH_SEGMENT_UNVERIFIED' }]);
    assert.equal(trailingDot.entries.reads.length, 0, '没有读任何目录项');
    assert.equal(trailingDot.fs.calls.length, 0);
    // 工作目录存在但不可列（权限拒绝）：父目录不可列。
    const unlistable = await assembleWithReRead({ shareReads, cwd: 'C:\\w', failWith: { 'C:\\w': 'EACCES' } });
    assert.deepEqual(skipNotes(unlistable.materials), [{ key: 'agents-file-skipped-unverified', code: 'FS_PERMISSION_DENIED' }]);
    assert.equal(unlistable.fs.calls.length, 0);
    // 文件不存在：写“没有 AGENTS.md”说明，与读取故障分开；不调用宿主读取。
    const tree = synthTree();
    tree['C:\\w'] = ['a.txt'];
    const missing = await assembleWithReRead({ shareReads, cwd: 'C:\\w', tree });
    assert.deepEqual(skipNotes(missing.materials), [{ key: 'agents-file-missing', code: 'ENOENT' }]);
    assert.equal(missing.materials.blocks.some((block) => block.type === 'file:AGENTS.md'), false);
    assert.equal(missing.fs.calls.length, 0);
    assert.equal(missing.materials.materialStatus.readFailures.filter((item) => item.kind === 'agents-file').length, 0, '不存在不是读取故障');
  }
});

test('ISS-647：空文件与读取故障分别记录；故障带步骤码、原因与材料读取失败清单', async () => {
  const base = recordingFs(synthTree());
  const empty = await assembleWithReRead({ shareReads: true, cwd: 'C:\\w', fs: { ...base, readText: async (target) => { base.calls.push({ method: 'readText', path: String(target) }); return ''; } } });
  assert.deepEqual(skipNotes(empty.materials), [{ key: 'agents-file-empty', code: 'EMPTY' }]);
  assert.equal(empty.materials.materialStatus.readFailures.filter((item) => item.kind === 'agents-file').length, 0);
  assert.ok(empty.text.includes(MATERIAL_NOTE_TEXTS['agents-file-empty'].en));
  const failed = await assembleWithReRead({
    shareReads: true,
    cwd: 'C:\\w',
    fs: { ...base, readText: async (target) => { base.calls.push({ method: 'readText', path: String(target) }); throw Object.assign(new Error('device I/O error'), { code: 'EIO' }); } },
  });
  assert.deepEqual(skipNotes(failed.materials), [{ key: 'agents-file-read-failed', code: 'read-failed' }]);
  const failure = failed.materials.materialStatus.readFailures.find((item) => item.kind === 'agents-file');
  assert.ok(failure !== undefined, '读取故障进入材料读取失败清单');
  assert.match(failure.reason, /device I\/O error/u);
  assert.ok(failed.text.includes(MATERIAL_NOTE_TEXTS['agents-file-read-failed'].en));
});

// ── 审查入口：同一申请同一读数、元数据、记录 RPC ──────────────────────────

/** 最小模型替身：按序给出流；记录每次请求的 options。 */
function fakeLlm(streams) {
  const calls = [];
  let index = 0;
  const llm = {
    calls,
    listProviders: () => [{ id: 'p' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 100000 }, defaultMaxTokens: 2048, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
    stream(options) {
      calls.push(options);
      const next = streams[index];
      index += 1;
      if (next === undefined) throw new Error('test ran out of streams');
      return { async *[Symbol.asyncIterator]() { for (const chunk of next) yield chunk; } };
    },
  };
  return attachHostPrepareCall(llm);
}

const toolCallRound = (id, name, args) => [
  { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
  { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
];
const textStop = (text) => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text },
  { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } },
  { type: 'finish', reason: { kind: 'stop' } },
];

/**
 * 经审查入口跑一次带工具调用的审查：模型先读一条路径（缺省为 UNC），再给结论；工作目录 C:\w 里有 AGENTS.md，装配会补读。
 * 传布尔时沿用最早的形态（读 UNC、英文审查）；传对象时可指定读取的路径、审查语言、盘符表与工作目录。
 */
async function reviewWithTools(input) {
  const opts = typeof input === 'object' && input !== null ? input : { allowShareReads: input };
  const { allowShareReads, path = '\\\\srv\\share\\f', language = 'en', drives = fakeDriveTypes(DEFAULT_DRIVES), driveTypesHealth = createDriveTypesHealth(), cwd = 'C:\\w', tree: treeOverride, fs: fsOverride } = opts;
  const tree = treeOverride ?? synthTree();
  const fs = fsOverride ?? recordingFs(tree);
  const entries = recordingDirEntries(tree);
  const records = [];
  const llm = fakeLlm([toolCallRound('t1', 'read_file', { path }), textStop('{"outcome":"allow","risk_level":"low"}')]);
  const services = {
    fs,
    dirEntries: entries.provider,
    driveTypes: drives,
    driveTypesHealth,
    localPlatform: 'win32',
    readCurrentInstructions: (cwd, signal, boundary) => readCurrentInstructions(fs, cwd, signal, boundary, { platform: 'win32', dirEntries: entries.provider }),
    sessionQuery: { observeSession: async (id, options) => ({ header: { id }, events: [], cursor: -1, ...(options?.projectionMode === 'all' ? { projections: { cursor: -1, values: { inbox: { 'next-turn': [], 'next-step': [] } } } } : {}) }), readTitleSnapshot: async (id) => ({ session: { id } }) },
    sessionController: { page: async () => ({ records: [], hasMore: false }) },
  };
  const reviewer = createReviewer({ llm, services, policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'POLICY', digest: 'd1' }) }, sessionChoiceOf: async () => undefined, log: { warn: () => {} }, record: (summary) => records.push(summary) });
  const cfg = { language: { agent: language }, reviewer: { model: 'p/reviewer', parentModelRules: [], byParentModel: {}, timeoutMs: 10000, ...(allowShareReads === undefined ? {} : { allowShareReads }) }, concurrency: { models: [] } };
  const binding = { sessionId: 's1', callId: 'c1', toolName: 'pwsh', arguments: { command: 'Get-Date' }, cwdKnown: true, cwd, approvalId: 'a1', startedAt: Date.now(), requester: { inbox: { nextTurn: [], nextStep: [] } } };
  const verdict = await reviewer.review(binding, { cfg, signal: new AbortController().signal });
  return { verdict, records, llm, fs, entries, reviewer, binding, path, driveTypesHealth };
}

/** 模型在第二轮请求里实际看到的工具结果（JSON 文本），按发出顺序解析为对象。 */
const toolResultsSeenByModel = (run, round = 1) => run.llm.calls[round].messages
  .filter((message) => message.role === 'tool')
  .map((message) => JSON.parse(message.content.map((part) => part.text ?? '').join('')));

test('审查入口在结束时把本次盘符查询的结局交给健康记录（design §10.2）：失败累计、连续两次才算持续不可用，查询成功即清零；没有查询（共享盘读取开启）或替身不带状态时不计', async () => {
  const health = createDriveTypesHealth();
  const failing = (status) => ({ lookup: async () => ({ class: 'unknown', source: 'unavailable' }), state: { status } });
  let run = await reviewWithTools({ allowShareReads: false, path: 'C:\\a\\x', drives: failing('timeout'), driveTypesHealth: health });
  assert.equal(run.verdict.kind, 'model-allow');
  assert.deepEqual(health.snapshot(), { unavailable: false, failures: 1, reason: 'timeout', timeoutMs: 3000 }, '一次超时：记下原因，还不算持续不可用');
  run = await reviewWithTools({ allowShareReads: false, path: 'C:\\a\\x', drives: failing('spawn-failed'), driveTypesHealth: health });
  assert.deepEqual(health.snapshot(), { unavailable: true, failures: 2, reason: 'start-failed', timeoutMs: 3000 }, '连续第二次失败：持续不可用，原因取最近一次');
  // 共享盘读取开启：边界不查盘符表，结局不计（替身一旦被查询就抛错，证明没有查询）。
  const unqueried = { lookup: async () => { throw new Error('开启态不应查询盘符表'); }, state: { status: 'unqueried' } };
  run = await reviewWithTools({ allowShareReads: true, path: 'Z:\\f', drives: unqueried, driveTypesHealth: health });
  assert.equal(run.verdict.kind, 'model-allow');
  assert.deepEqual(health.snapshot(), { unavailable: true, failures: 2, reason: 'start-failed', timeoutMs: 3000 }, '开启态的审查不改变记录');
  // 替身不带状态（多数用例的形态）：不计。
  run = await reviewWithTools({ allowShareReads: false, path: 'Z:\\f', driveTypesHealth: health });
  assert.equal(health.snapshot().failures, 2, '不带状态的替身不计');
  // 查询成功：清零，设置页提示随之消失。
  const working = { lookup: async (letter) => ({ class: letter === 'Z' ? 'network' : 'local', source: 'query' }), state: { status: 'ok' } };
  run = await reviewWithTools({ allowShareReads: false, path: 'Z:\\f', drives: working, driveTypesHealth: health });
  assert.deepEqual(health.snapshot(), { unavailable: false, failures: 0, reason: null, timeoutMs: 3000 }, '查询成功后清零');
});

test('ISS-647：默认记录带材料缺口——补读不存在、空文件与读取故障都能从记录说明，不必开启全文采集', async () => {
  const tree = synthTree();
  tree['C:\\w'] = ['a.txt'];
  const missing = await reviewWithTools({ allowShareReads: true, tree });
  assert.equal(missing.verdict.kind, 'model-allow');
  assert.deepEqual(missing.records[0].contextGaps, { notes: [{ key: 'agents-file-missing', code: 'ENOENT' }], readFailures: [] }, '记录说明当前目录没有 AGENTS.md');
  const base = recordingFs(synthTree());
  const failed = await reviewWithTools({
    allowShareReads: true,
    fs: { ...base, readText: async (target) => { base.calls.push({ method: 'readText', path: String(target) }); throw Object.assign(new Error('device I/O error'), { code: 'EIO' }); } },
  });
  assert.equal(failed.verdict.kind, 'model-allow');
  assert.deepEqual(failed.records[0].contextGaps.notes, [{ key: 'agents-file-read-failed', code: 'read-failed' }]);
  assert.equal(failed.records[0].contextGaps.readFailures[0].kind, 'agents-file');
  assert.match(failed.records[0].contextGaps.readFailures[0].reason, /device I\/O error/u);
});

test('真实调查流程：四个关闭态专用码的完整说法都经审查入口到达模型——确定是共享盘（映射盘符 Z:）、无法确认盘符类型（盘符表不可用时的本机路径 C:\\a\\x）、UNC 路径、相对路径（工作目录在网络盘符上，或盘符表不可用）；两种盘符说法分开，都不出现“必须联网才能确认”，也不让模型劝用户打开开关', async () => {
  const unavailable = { lookup: async () => ({ class: 'unknown', source: 'unavailable' }), state: {} };
  for (const [lang, index] of [['zh', 0], ['en', 1]]) {
    // 确定是共享盘：盘符表报告 Z: 为网络驱动器。
    const share = await reviewWithTools({ allowShareReads: false, path: 'Z:\\f', language: lang });
    assert.equal(share.verdict.kind, 'model-allow', JSON.stringify(share.verdict));
    assert.equal(share.fs.calls.some((call) => call.path.startsWith('Z:')), false, '关闭态：共享盘上的路径没有到达宿主');
    let [seen] = toolResultsSeenByModel(share);
    assert.equal(seen.code, 'PATH_DRIVE_NETWORK');
    assert.equal(seen.message, SHARE_OFF_SENTENCES.PATH_DRIVE_NETWORK[index], `${lang}：确定是共享盘的说法`);
    // 无法确认盘符类型：盘符表不可用，本机磁盘上的路径同样查不了。
    const unverified = await reviewWithTools({ allowShareReads: false, path: 'C:\\a\\x', language: lang, drives: unavailable });
    assert.equal(unverified.verdict.kind, 'model-allow', JSON.stringify(unverified.verdict));
    // 盘符表不可用时工作目录 C:\w 的补读同样按 CWD_PATH_UNSUPPORTED 跳过（design §4.4），文件工具的读取也在访问前被拒。
    assert.equal(unverified.fs.calls.length, 0, '盘符表不可用：补读与工具读取都没有到达宿主');
    [seen] = toolResultsSeenByModel(unverified);
    assert.equal(seen.code, 'PATH_DRIVE_UNVERIFIED');
    assert.equal(seen.message, SHARE_OFF_SENTENCES.PATH_DRIVE_UNVERIFIED[index], `${lang}：无法确认盘符类型的说法`);
    // UNC 路径与相对路径的完整句子同样经真实工具流程核对，不只有对文案函数的直接断言。
    const unc = await reviewWithTools({ allowShareReads: false, path: '\\\\srv\\share\\f', language: lang });
    assert.equal(unc.verdict.kind, 'model-allow', JSON.stringify(unc.verdict));
    [seen] = toolResultsSeenByModel(unc);
    assert.equal(seen.code, 'PATH_NETWORK_UNSUPPORTED');
    assert.equal(seen.message, SHARE_OFF_SENTENCES.PATH_NETWORK_UNSUPPORTED[index], `${lang}：UNC 路径的完整说法`);
    // 相对路径的两种情形：工作目录在网络盘符上；工作目录在本机磁盘而盘符表不可用。
    for (const [label, options] of [['工作目录在网络盘符上', { cwd: 'Z:\\w' }], ['盘符表不可用', { drives: unavailable }]]) {
      const relative = await reviewWithTools({ allowShareReads: false, path: 'a.txt', language: lang, ...options });
      assert.equal(relative.verdict.kind, 'model-allow', JSON.stringify(relative.verdict));
      assert.equal(relative.fs.calls.length, 0, `${lang}：${label}时相对路径没有到达宿主`);
      [seen] = toolResultsSeenByModel(relative);
      assert.equal(seen.code, 'CWD_PATH_UNSUPPORTED', `${lang}：${label}`);
      assert.equal(seen.message, SHARE_OFF_SENTENCES.CWD_PATH_UNSUPPORTED[index], `${lang}：${label}时相对路径的完整说法`);
    }
    // 系统提示的关闭句带“如实说明没有查询及原因”，不再引导模型劝用户打开开关。
    const system = share.llm.calls[0].system;
    assert.ok(system.includes('如实说明本次没有查询这条路径及原因') || system.includes('state that it was not queried this time and why'), `${lang}：系统提示交代怎样应对缺项`);
    for (const banned of ['请用户在插件设置中开启', 'ask the user to turn on', '不连接网络', 'without network access']) {
      assert.equal(system.includes(banned), false, `${lang}：系统提示不出现“${banned}”`);
    }
  }
});

test('审查入口：同一申请只读一次设置，补读与工具共用同一组对象；元数据 shareReads 与设置一致；关闭态 UNC 工具调用在访问前被拒，开启态经宿主读取', async () => {
  const off = await reviewWithTools(false);
  assert.equal(off.verdict.kind, 'model-allow', JSON.stringify(off.verdict));
  assert.equal(off.verdict.shareReads, false);
  assert.equal(off.records[0].shareReads, false, '记录回调带同一读数');
  assert.equal(off.fs.calls.some((call) => call.path.startsWith('\\\\srv')), false, '关闭态：UNC 读取没有到达宿主');
  assert.deepEqual(off.fs.calls.map((call) => call.path), ['C:\\w\\AGENTS.md', 'C:\\w\\AGENTS.md', 'C:\\w\\AGENTS.md'], '本机工作目录的补读照常进行');
  assert.ok(off.llm.calls[0].system.includes('Reading network shares is turned off:'), '系统提示带关闭句');
  const entry = off.verdict.investigation.tools.find((item) => item.name === 'read_file');
  assert.equal(entry.status, 'error');
  assert.equal(entry.code, 'PATH_NETWORK_UNSUPPORTED');
  const on = await reviewWithTools(true);
  assert.equal(on.verdict.kind, 'model-allow', JSON.stringify(on.verdict));
  assert.equal(on.verdict.shareReads, true);
  assert.equal(on.records[0].shareReads, true);
  assert.ok(on.fs.calls.some((call) => call.path === '\\\\srv\\share\\f' && call.method === 'readByteRange'), '开启态：UNC 内容经宿主按字节窗口读取');
  assert.ok(on.llm.calls[0].system.includes('Reading network shares is turned on:'), '系统提示带开启句');
  // 配置里没有该字段：按关闭处理并记 false。
  const absent = await reviewWithTools(undefined);
  assert.equal(absent.verdict.shareReads, false);
  assert.equal(absent.fs.calls.some((call) => call.path.startsWith('\\\\srv')), false);
  // 配置整体读不到：结论按故障交回，shareReads 记 null，不倒推成开启或关闭。
  const unreadable = await off.reviewer.review(off.binding, {});
  assert.equal(unreadable.shareReads, null);
});

test('配置层：reviewer.allowShareReads 默认关闭、严格 true 才开启、非布尔拒绝、不是退役字段（没有迁移检测，升级后按 9.2 默认关闭）', () => {
  assert.equal(normalizeConfig(Config({})).reviewer.allowShareReads, false);
  assert.equal(normalizeConfig(Config({ reviewer: { allowShareReads: true } })).reviewer.allowShareReads, true);
  assert.throws(() => Config({ reviewer: { allowShareReads: 'true' } }));
  assert.equal(validateConfigWrite({ reviewer: { allowShareReads: 'true' } }).ok, false);
  assert.equal(validateConfigWrite({ reviewer: { allowShareReads: null } }).ok, false, '写通道要求在场键是布尔');
});

test('记录：审查行的 shareReads 取审查端口交回的读数，没有读数时取请求进入时的快照；经记录 RPC 的详情可读且在 Typert 清单内', async (t) => {
  const seen = [];
  const env = harness({
    records: true,
    clock: fakeClock(),
    config: { reviewer: { allowShareReads: true } },
    review: async (binding, ctx) => {
      seen.push(ctx.cfg?.reviewer?.allowShareReads);
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: 'ok', attempts: 1, provider: 'p', model: 'm' };
    },
  });
  t.after(async () => { await env.runtime.stop(); env.cleanup(); });
  assert.equal(await env.request('s1', 'c-share-on'), 'allowed-once');
  await env.runtime.idle();
  assert.deepEqual(seen, [true], '审查端口收到请求进入时的快照');
  const row = (await env.runtime.traceRecords('s1')).records[0];
  const detail = await env.runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.status, 'ok');
  assert.equal(detail.record.shareReads, true, '审查端口没有交回读数：按请求进入时的快照记 true');
  const parsed = traceRecordDetailSchema.parse(detail.record);
  assert.equal(parsed.shareReads, true, '进入 Typert 清单后不被 RPC 边界剥掉');
  const stripped = traceRecordDetailSchema.parse({ ...detail.record, undeclaredProbe: 1 });
  assert.equal(Object.hasOwn(stripped, 'undeclaredProbe'), false, '对照：未声明的字段在 RPC 边界被剥掉，所以清单必须声明 shareReads');
  const diskRows = readdirLines(join(env.recordsDir, 's1.jsonl'));
  assert.ok(diskRows.some((line) => line.shareReads === true && line.kind === 'review'), '磁盘行同样带该字段');
  // 关闭态：审查端口交回 false 时记 false。
  const off = harness({
    records: true,
    clock: fakeClock(),
    review: async () => ({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: 'ok', attempts: 1, provider: 'p', model: 'm', shareReads: false }),
  });
  t.after(async () => { await off.runtime.stop(); off.cleanup(); });
  assert.equal(await off.request('s1', 'c-share-off'), 'allowed-once');
  await off.runtime.idle();
  const offRow = (await off.runtime.traceRecords('s1')).records[0];
  assert.equal((await off.runtime.traceRecord('s1', offRow.approvalId)).record.shareReads, false, '端口交回的 false');
});

test('记录视图：shareReads 只在详情里下发，取值是这条记录保存的当次设置，切换当前开关后重读不变；列表投影、列表 schema 与类型声明都不带它；旧记录没有这个字段时详情里也没有', async (t) => {
  /** 审查端口的替身结论：不交回 shareReads，运行时按请求进入时的配置快照记。 */
  const verdict = { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: 'ok', attempts: 1, provider: 'p', model: 'm' };
  /** 每次审查对应的审批 id，按进入顺序排列。 */
  const approvalIds = [];
  const env = harness({
    records: true,
    clock: fakeClock(),
    config: { reviewer: { allowShareReads: true } },
    review: async (binding) => {
      approvalIds.push(binding.approvalId);
      return verdict;
    },
  });
  t.after(async () => { await env.runtime.stop(); env.cleanup(); });
  // 第一条申请进入时开关为开。
  assert.equal(await env.request('s1', 'c-on'), 'allowed-once');
  await env.runtime.idle();
  // 用户保存设置：宿主原地更新 volatile 引用，设置页保存不重启插件（design §4.4、§9.2），之后进入的申请读到新值。
  env.configInput.reviewer.allowShareReads = false;
  assert.equal(await env.request('s1', 'c-off'), 'allowed-once');
  await env.runtime.idle();
  assert.equal(approvalIds.length, 2);

  // 列表：投影行、列表字段清单、列表 schema 与 TraceRecordRow 类型声明都不带这个字段。
  const list = traceRecordsResultSchema.parse(await env.runtime.traceRecords('s1'));
  assert.equal(list.records.length, 2);
  for (const row of list.records) assert.equal(Object.hasOwn(row, 'shareReads'), false, '列表投影行不带 shareReads');
  assert.equal(LIST_FIELDS.includes('shareReads'), false, '列表字段清单不含 shareReads');
  assert.equal(Object.hasOwn(traceRecordListRowSchema.shape, 'shareReads'), false, '列表 schema 不含 shareReads');
  const rowDeclaration = TYPERT.model.services.flatMap((service) => service.types ?? []).find((type) => type.name === 'TraceRecordRow')?.declaration ?? '';
  assert.equal(rowDeclaration.includes('shareReads'), false, 'TraceRecordRow 类型声明不含 shareReads');

  // 详情：当前开关已是关，开关为开时进入的那条申请仍读出当次的 true；开关为关时进入的读出 false。
  const onDetail = traceRecordDetailSchema.parse((await env.runtime.traceRecord('s1', approvalIds[0])).record);
  assert.equal(onDetail.shareReads, true, '当次允许的记录：当前开关已关，仍读出 true');
  const offDetail = traceRecordDetailSchema.parse((await env.runtime.traceRecord('s1', approvalIds[1])).record);
  assert.equal(offDetail.shareReads, false, '当次不允许的记录读出 false');
  // 再把当前开关切回开，重读同一条记录：取值不变。
  env.configInput.reviewer.allowShareReads = true;
  assert.equal((await env.runtime.traceRecord('s1', approvalIds[0])).record.shareReads, true);
  assert.equal((await env.runtime.traceRecord('s1', approvalIds[1])).record.shareReads, false, '当前开关已开，当次不允许的记录仍读出 false');

  // 旧记录：这个字段进入记录字段清单之前写出的行没有 shareReads。取第一条申请落盘的审查行与结算行，去掉这个字段后
  // 写成另一个会话的记录文件，经同一个记录 RPC 读取。
  const persisted = readdirLines(join(env.recordsDir, 's1.jsonl')).filter((line) => line.approvalId === approvalIds[0]);
  assert.equal(persisted.length, 2, '审查行与结算行各一条');
  assert.ok(persisted.every((line) => line.shareReads === true), '审查行与结算行都带当次取值');
  const oldRows = persisted.map((line) => {
    const row = { ...line, sessionId: 's2', reviewId: line.reviewId.replace(/^s1:/u, 's2:') };
    delete row.shareReads;
    return row;
  });
  writeFileSync(join(env.recordsDir, 's2.jsonl'), `${oldRows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  assert.equal((await env.runtime.traceRecords('s2')).records.length, 1);
  const oldDetail = await env.runtime.traceRecord('s2', approvalIds[0]);
  assert.equal(oldDetail.status, 'ok');
  assert.equal(Object.hasOwn(oldDetail.record, 'shareReads'), false, '旧记录的详情没有这个字段，读取时不按当前开关补值');
  traceRecordDetailSchema.parse(oldDetail.record);
});

function readdirLines(file) {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// ── 真实文件系统 ─────────────────────────────────────────────────────────

/** 不含 8.3 短名段的临时目录（与 core-investigation-boundary 的联结点夹具同一做法）。 */
function longNameTemp(t, prefix) {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), prefix));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (let dir = base; ; dir = path.dirname(dir)) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    assert.ok(readdirSync(parent).some((entry) => entry.toLowerCase() === path.basename(dir).toLowerCase()), `夹具目录段 ${path.basename(dir)} 在父目录 ${parent} 中没有同名项`);
  }
  return base;
}

test('真实文件系统：临时目录联结点在两态都返回 PATH_SYMLINK_UNSUPPORTED，零宿主调用；link.（经 \\\\?\\ 建立）在读目录项之前被拒', { skip: process.platform !== 'win32' }, async (t) => {
  const base = longNameTemp(t, 'afm-share-');
  const target = join(base, 'target');
  mkdirSync(target);
  writeFileSync(join(target, 'secret.txt'), 'from target\n');
  let link;
  try {
    link = join(base, 'lnk');
    symlinkSync(target, link, 'junction');
  } catch (error) {
    t.skip(`本环境不能创建目录联结点：${error.code ?? error.message}`);
    return;
  }
  // `link.` 与其中的文件只能经 `\\?\` 建立。
  const linkDot = join(base, 'link.');
  try {
    mkdirSync(`\\\\?\\${linkDot}`);
    writeFileSync(`\\\\?\\${join(linkDot, 'f')}`, 'alias target\n');
  } catch (error) {
    t.skip(`本环境不能建立带尾随点的目录：${error.code ?? error.message}`);
    return;
  }
  let dirSymlink;
  try {
    symlinkSync(target, join(base, 'sym'), 'dir');
    dirSymlink = join(base, 'sym');
  } catch (error) {
    t.diagnostic(`目录符号链接未建立（需要开发者模式或符号链接特权）：${error.code ?? error.message}；符号链接部分按设计跳过，联结点用例不受影响`);
  }
  for (const shareReads of [false, true]) {
    const host = realFs();
    const calls = [];
    const fs = {
      ...host,
      resolve: async (raw, opts) => { calls.push(`resolve ${raw}`); return host.resolve(raw, opts); },
      stat: async (target, signal) => { calls.push(`stat ${target?.targetKey ?? target}`); return host.stat(target, signal); },
      readText: async (target, signal) => { calls.push(`readText ${target?.targetKey ?? target}`); return host.readText(target, signal); },
      readByteRange: async (target, range, signal) => { calls.push(`readByteRange ${target?.targetKey ?? target}`); return host.readByteRange(target, range, signal); },
    };
    const tools = createFsTools({ fs, platform: 'win32', cwd: { known: true, path: base }, driveTypes: fakeDriveTypes({ [base[0].toUpperCase()]: 'local' }), shareReads });
    const viaJunction = await tools.execute('read_file', { path: join(link, 'secret.txt') });
    assert.equal(viaJunction.code, 'PATH_SYMLINK_UNSUPPORTED', `shareReads=${shareReads}`);
    const finalJunction = await tools.execute('file_info', { path: link });
    assert.equal(finalJunction.type, 'symlink');
    assert.equal(finalJunction.symlink, true);
    assert.equal(calls.length, 0, '联结点路径不调用 ctx.fs.resolve/stat');
    const alias = await tools.execute('read_file', { path: join(base, 'link.', 'f') });
    assert.equal(alias.code, 'PATH_SEGMENT_UNVERIFIED');
    assert.equal(alias.pathClass, 'segment-not-matched');
    const aliasQuestion = await tools.execute('read_file', { path: `\\\\?\\${join(linkDot, 'f')}` });
    assert.equal(aliasQuestion.code, 'PATH_SEGMENT_UNVERIFIED', '`\\\\?\\...\\link.\\f` 与普通写法一样在读目录项之前被拒');
    assert.equal(calls.length, 0);
    if (dirSymlink !== undefined) {
      const viaSym = await tools.execute('read_file', { path: join(dirSymlink, 'secret.txt') });
      assert.equal(viaSym.code, 'PATH_SYMLINK_UNSUPPORTED', '目录符号链接的祖先段同样拒绝');
      assert.equal(calls.length, 0);
    }
    // 对照：不经链接的真实路径照常可读。
    const direct = await tools.execute('read_file', { path: join(target, 'secret.txt') });
    assert.equal(direct.content, 'from target\n');
    assert.ok(calls.some((call) => call.startsWith('readByteRange ')));
  }
});

test('真实文件系统：开启态 \\\\srv\\share\\a\\b 在目录项阶段报错、零宿主调用——本机没有共享，报错来源是“共享根不可列”，不是通过', { skip: process.platform !== 'win32' }, async (t) => {
  const base = longNameTemp(t, 'afm-share-unc-');
  for (const raw of ['\\\\srv\\share\\a\\b', '\\\\?\\UNC\\srv\\share\\a\\b']) {
    const host = realFs();
    const calls = [];
    const fs = { ...host, resolve: async (p, opts) => { calls.push(`resolve ${p}`); return host.resolve(p, opts); }, stat: async (target, signal) => { calls.push('stat'); return host.stat(target, signal); } };
    const tools = createFsTools({ fs, platform: 'win32', cwd: { known: true, path: base }, driveTypes: fakeDriveTypes({ [base[0].toUpperCase()]: 'local' }), shareReads: true });
    const result = await tools.execute('read_file', { path: raw });
    assert.equal(result.status, 'error', '本机没有 \\\\srv\\share：不得写成通过');
    assert.equal(SHARE_OFF_ONLY_CODES.includes(result.code), false, '开启态不返回关闭态专用码');
    assert.equal(result.pathClass, 'parent-unlistable', '报错来自目录项阶段');
    assert.equal(normKey(result.parent), '\\\\srv\\share');
    assert.equal(calls.length, 0, '零宿主调用');
    // 共享根不可列（网络路径不存在）与共享不可达（连接超时或被拒）分开记录，供回看时区分来源。
    const source = result.errno === 'ENOENT' ? '共享根不可列' : ['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EACCES', 'EPERM'].includes(result.errno) ? '共享不可达（连接超时或被拒）' : '其他系统原因';
    t.diagnostic(`${raw} → code=${result.code} errno=${result.errno ?? 'none'}：${source}；message=${result.message ?? ''}`);
  }
});

// ── 非 Windows 子项挂载核对、工具文案与没有挂载表的材料状态（design §4.3、§4.4） ──

const POSIX_MOUNT_FILES = Object.freeze({
  '/home/u/project/a.txt': 'needle project\n',
  '/mnt/base/file.txt': 'nothing here\n',
  '/mnt/base/local/ok.txt': 'needle local\n',
  '/mnt/base/net/secret.txt': 'needle net\n',
  '/mnt/base/odd/secret.txt': 'needle odd\n',
});

/**
 * POSIX 挂载树替身：根在本地挂载，直接子项分别是本地目录、网络挂载、裸 fuse（unknown）与普通文件。
 * 登记每次目录项读取、Node lstat、宿主 resolve/stat/readText/listDir 的路径，供逐项核对零访问。
 */
function posixMountHarness({ shareReads = false, withLink = false, mountTable } = {}) {
  const calls = [];
  const tree = new Map([
    ['/', [['mnt', 'directory'], ['home', 'directory']]],
    ['/mnt', [['base', 'directory']]],
    ['/mnt/base', [['local', 'directory'], ['net', 'directory'], ['odd', 'directory'], ['file.txt', 'file'], ...(withLink ? [['link', 'symlink']] : [])]],
    ['/mnt/base/local', [['ok.txt', 'file']]],
    ['/mnt/base/net', [['secret.txt', 'file']]],
    ['/mnt/base/odd', [['secret.txt', 'file']]],
    ['/home', [['u', 'directory']]],
    ['/home/u', [['project', 'directory']]],
    ['/home/u/project', [['a.txt', 'file']]],
  ]);
  const kindAt = (value) => {
    const absolute = String(value);
    const parts = absolute.split('/').filter(Boolean);
    const parent = `/${parts.slice(0, -1).join('/')}`.replace(/\/+/gu, '/');
    const name = parts.at(-1);
    const found = tree.get(parent)?.find(([entry]) => entry === name);
    return found?.[1];
  };
  const dirents = (dir) => {
    calls.push(`dirEntries ${dir}`);
    return (tree.get(String(dir)) ?? []).map(([name, kind]) => ({
      name,
      isSymbolicLink: () => kind === 'symlink',
      isDirectory: () => kind === 'directory',
      isFile: () => kind === 'file',
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
    }));
  };
  const nodeLstat = async (absolute) => {
    const value = String(absolute);
    calls.push(`lstat ${value}`);
    const kind = kindAt(value);
    if (kind === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return {
      isSymbolicLink: () => kind === 'symlink',
      isDirectory: () => kind === 'directory',
      isFile: () => kind === 'file',
      size: kind === 'file' ? POSIX_MOUNT_FILES[value].length : 0,
    };
  };
  const fs = {
    async resolve(target) {
      const value = typeof target === 'string' ? target : String(target?.targetKey ?? target);
      calls.push(`resolve ${value}`);
      return { targetKey: value, displayPath: value };
    },
    async stat(target) {
      const value = typeof target === 'string' ? target : String(target?.targetKey ?? target);
      calls.push(`stat ${value}`);
      const kind = kindAt(value);
      if (kind === 'directory') return { type: 'directory', size: 0 };
      if (kind === 'file') return { type: 'file', size: POSIX_MOUNT_FILES[value]?.length ?? 3 };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    async readText(target) {
      const value = typeof target === 'string' ? target : String(target?.targetKey ?? target);
      calls.push(`readText ${value}`);
      if (!(value in POSIX_MOUNT_FILES)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return POSIX_MOUNT_FILES[value];
    },
    async listDir(target) {
      const value = typeof target === 'string' ? target : String(target?.targetKey ?? target);
      calls.push(`listDir ${value}`);
      return (tree.get(value) ?? []).map(([name, kind]) => ({ name, type: kind, size: kind === 'file' ? POSIX_MOUNT_FILES[`${value.replace(/\/$/u, '')}/${name}`]?.length ?? 3 : undefined }));
    },
    processPath: (target) => String(target?.displayPath ?? target),
  };
  const table = mountTable ?? new Map([
    ['/', 'ext4'],
    ['/mnt/base', 'ext4'],
    ['/mnt/base/local', 'ext4'],
    ['/mnt/base/net', 'nfs4'],
    ['/mnt/base/odd', 'fuse.raw'],
    ['/home/u/project', 'ext4'],
  ]);
  const boundary = createPathBoundary({ platform: 'linux', cwd: { known: true, path: '/home/u/project' }, shareReads, mountTable: table });
  const tools = createFsTools({ fs, platform: 'linux', cwd: { known: true, path: '/home/u/project' }, shareReads, pathBoundary: boundary, dirEntries: dirents, nodeLstat });
  return { calls, fs, dirEntries: dirents, boundary, tools };
}

test('POSIX list_dir 含挂载点子项：被跳过的子项保留名称与目录项类型、无 size，占分页位置；不 lstat、不交给宿主 listDir，说明与遍历共用', async () => {
  const fx = posixMountHarness({ shareReads: false });
  const listed = await fx.tools.execute('list_dir', { path: '/mnt/base' });
  assert.equal(listed.status, 'ok', JSON.stringify(listed));
  assert.equal(listed.mountsSkipped, 2);
  assert.equal(listed.linksSkipped, undefined);
  assert.equal(listed.total, 4);
  assert.deepEqual(listed.entries.map((entry) => [entry.name, entry.type]), [['file.txt', 'file'], ['local', 'directory'], ['net', 'directory'], ['odd', 'directory']]);
  const net = listed.entries.find((entry) => entry.name === 'net');
  const odd = listed.entries.find((entry) => entry.name === 'odd');
  assert.equal(Object.hasOwn(net, 'size'), false, '网络挂载子项不写 size 等宿主字段');
  assert.equal(Object.hasOwn(odd, 'size'), false, '无法确认挂载的子项不写 size 等宿主字段');
  assert.equal(listed.note, mountSkippedText('zh', 2));
  assert.equal(fx.calls.some((call) => /^(?:lstat|resolve|listDir|stat|readText) \/mnt\/base\/(?:net|odd)\b/u.test(call)), false, '被跳过子项零 lstat/realpath/宿主访问');
  assert.equal(fx.calls.some((call) => call.startsWith('listDir ')), false, '含被跳过子项时不调用宿主 listDir');
  // 分页按完整清单计数：被跳过的子项仍占 offset/nextOffset 的位置，不会漏掉后页。
  const first = await fx.tools.execute('list_dir', { path: '/mnt/base', limit: 2, offset: 0 });
  assert.deepEqual(first.entries.map((entry) => entry.name), ['file.txt', 'local']);
  assert.equal(first.nextOffset, 2);
  assert.equal(first.truncated, true);
  const second = await fx.tools.execute('list_dir', { path: '/mnt/base', limit: 2, offset: 2 });
  assert.deepEqual(second.entries.map((entry) => [entry.name, entry.type]), [['net', 'directory'], ['odd', 'directory']]);
  assert.equal(second.mountsSkipped, 2);
  assert.equal(second.note, mountSkippedText('zh', 2));
  assert.equal(second.truncated, false);
  assert.equal(second.nextOffset, undefined);
  // 链接与挂载跳过分开计数、混入时都不交给宿主 listDir。
  const mixed = posixMountHarness({ shareReads: false, withLink: true });
  const withLink = await mixed.tools.execute('list_dir', { path: '/mnt/base' });
  assert.equal(withLink.linksSkipped, 1);
  assert.equal(withLink.mountsSkipped, 2);
  assert.equal(withLink.entries.find((entry) => entry.name === 'link').type, 'symlink');
  assert.ok(withLink.note.includes('含 1 个链接项，未解析目标'));
  assert.ok(withLink.note.includes(mountSkippedText('zh', 2)));
  assert.equal(mixed.calls.some((call) => /^(?:lstat|resolve|listDir) \/mnt\/base\/(?:link|net|odd)\b/u.test(call)), false);
});

test('POSIX 开启态 list_dir：network 子项照常 lstat 并留在清单，unknown 子项仍跳过并计数', async () => {
  const fx = posixMountHarness({ shareReads: true });
  const listed = await fx.tools.execute('list_dir', { path: '/mnt/base' });
  assert.equal(listed.status, 'ok', JSON.stringify(listed));
  assert.equal(listed.mountsSkipped, 1);
  assert.equal(listed.note, mountSkippedText('zh', 1));
  assert.deepEqual(listed.entries.map((entry) => [entry.name, entry.type]), [['file.txt', 'file'], ['local', 'directory'], ['net', 'directory'], ['odd', 'directory']]);
  assert.ok(fx.calls.includes('lstat /mnt/base/net'), '开启态 network 子项照常 lstat');
  assert.equal(fx.calls.includes('lstat /mnt/base/odd'), false, '开启态 unknown 子项仍不访问');
  assert.equal(fx.calls.some((call) => call.startsWith('listDir ')), false);
  // 英文审查：共用句按语言取句。
  const review = createReviewTools({
    fs: fx.fs,
    platform: 'linux',
    localPlatform: 'linux',
    binding: { cwdKnown: true, cwd: '/home/u/project', sessionId: 's1' },
    pathBoundary: fx.boundary,
    dirEntries: fx.dirEntries,
    nodeLstat: async (p) => ({ isSymbolicLink: () => false, isDirectory: () => String(p).replace(/\/[^/]+$/u, '') === '/mnt/base', isFile: () => String(p) === '/mnt/base/file.txt', size: 3 }),
    language: 'en',
  });
  const listedEn = await review.execute('list_dir', { path: '/mnt/base' });
  assert.equal(listedEn.isError, false, JSON.stringify(listedEn));
  assert.equal(listedEn.payload.note, mountSkippedText('en', 1));
});

test('POSIX search_files/find_files 遍历：关闭态跳过 network 与 unknown 子树并计入 mountsSkipped，零访问、本地子树照常；开启态 network 进入、unknown 跳过', async () => {
  for (const [tool, args, expectedClosed, expectedOpen] of [
    ['search_files', { query: 'needle' }, ['/mnt/base/local/ok.txt'], ['/mnt/base/local/ok.txt', '/mnt/base/net/secret.txt']],
    ['find_files', { pattern: '**/*.txt' }, ['/mnt/base/file.txt', '/mnt/base/local/ok.txt'], ['/mnt/base/file.txt', '/mnt/base/local/ok.txt', '/mnt/base/net/secret.txt']],
  ]) {
    const closed = posixMountHarness({ shareReads: false });
    const closedResult = await closed.tools.execute(tool, { path: '/mnt/base', ...args });
    assert.equal(closedResult.status, 'ok', `${tool} closed: ${JSON.stringify(closedResult)}`);
    assert.deepEqual((tool === 'search_files' ? closedResult.hits.map((hit) => hit.path) : closedResult.results.map((item) => item.path)).sort(), expectedClosed);
    assert.equal(closedResult.mountsSkipped, 2);
    assert.equal(closedResult.note, mountSkippedText('zh', 2));
    assert.equal(closed.calls.some((call) => /\/(?:net|odd)(?:\/|\b)/u.test(call.split(' ').slice(1).join(' '))), false, `${tool} 关闭态不访问被跳过子树`);
    const open = posixMountHarness({ shareReads: true });
    const openResult = await open.tools.execute(tool, { path: '/mnt/base', ...args });
    assert.equal(openResult.status, 'ok', `${tool} open: ${JSON.stringify(openResult)}`);
    assert.deepEqual((tool === 'search_files' ? openResult.hits.map((hit) => hit.path) : openResult.results.map((item) => item.path)).sort(), expectedOpen);
    assert.equal(openResult.mountsSkipped, 1);
    assert.equal(openResult.note, mountSkippedText('zh', 1));
    assert.equal(open.calls.some((call) => call.includes('/mnt/base/odd')), false, `${tool} 开启态 unknown 子树仍不访问`);
  }
});

test('POSIX 工具说明与三句整句按平台取用（design §4.4）：非 Windows 不含 UNC、盘符称呼，Windows 定稿句不变', () => {
  for (const [language, index] of [['zh', 0], ['en', 1]]) {
    const network = localizedToolMessage(language, { code: 'PATH_NETWORK_UNSUPPORTED' }, { shareReads: false, platform: 'linux' }).message;
    const cwd = localizedToolMessage(language, { code: 'CWD_PATH_UNSUPPORTED' }, { shareReads: false, platform: 'linux' }).message;
    const unverified = localizedToolMessage(language, { code: 'PATH_MOUNT_UNVERIFIED' }, { shareReads: false, platform: 'linux' }).message;
    assert.equal(network, index === 0 ? '该路径位于挂载的网络共享上（如 NFS、SMB）；查询它就会访问远端，因此没有调用文件接口。请改用本机路径。共享盘读取已关闭。' : 'The path is on a mounted network share (such as NFS or SMB); querying it would contact the remote host, so the file interface was not called. Use a local path. Reading network shares is turned off.');
    assert.equal(cwd, index === 0 ? '已记录的工作目录位于挂载的网络共享上，或其挂载类型无法确认；相对路径没有解析。可改用可确认的本地绝对路径。共享盘读取已关闭。' : 'The recorded working directory is on a mounted network share, or its mount type could not be confirmed; the relative path was not resolved. Use a confirmed local absolute path. Reading network shares is turned off.');
    assert.equal(unverified, index === 0 ? '无法确认这条路径是否在本机磁盘上，因此本次没有查询这条路径。' : 'The mount type of this path could not be confirmed as a local disk, so this path was not queried this time.');
    for (const banned of ['UNC', '盘符', 'mapped drive', 'drive type']) {
      assert.equal(`${network}${cwd}${unverified}`.includes(banned), false, `${language} 非 Windows 整句不含“${banned}”`);
    }
    const search = FS_TOOL_DEFINITIONS.find((definition) => definition.name === 'search_files');
    const find = FS_TOOL_DEFINITIONS.find((definition) => definition.name === 'find_files');
    const posixSearch = toolSchemaOf(language, search, 'linux');
    const posixFind = toolSchemaOf(language, find, 'linux');
    assert.ok(!('descriptionPosix' in posixSearch) && !('descriptionPosixZh' in posixSearch));
    assert.equal(posixSearch.description.includes('目录联结点'), false);
    assert.equal(posixSearch.description.includes('directory junctions'), false);
    assert.equal(posixFind.description.includes('目录联结点'), false);
    assert.equal(posixFind.description.includes('directory junctions'), false);
    assert.ok(posixSearch.description.includes(language === 'zh' ? '不跟随符号链接，也不读取它们的目标。' : 'Symbolic links are not followed, and their targets are not read.'));
    const windowsSearch = toolSchemaOf(language, search, 'win32');
    assert.ok(windowsSearch.description.includes(language === 'zh' ? '不跟随符号链接与目录联结点，也不读取它们的目标。' : 'Symbolic links and directory junctions are not followed, and their targets are not read.'));
  }
});

test('macOS 挂载输出歧义行不覆盖已有条目、确定条目之后可覆盖；含 on 的共享名与含括号挂载点解析正确；无根挂载条目整表不可用', () => {
  const parsed = parseMacMountOutput([
    '/dev/disk1s1 on / (apfs, local)',
    '/dev/disk2s1 on /Volumes/Net (apfs, local)',
    '//u@srv/disk on /Volumes/Net on /Volumes/Real (smbfs, nodev)',
    '//u@srv/My on Share on /Volumes/My on Share (smbfs, nodev)',
    '/dev/disk3s1 on /Volumes/Disk (Backup) (apfs, local)',
  ].join('\n'));
  assert.equal(parsed.get('/'), 'apfs');
  assert.equal(parsed.get('/Volumes/Net'), 'apfs', '歧义行的假候选不能覆盖已登记的本地条目');
  assert.equal(parsed.get('/Volumes/Real'), 'smbfs', '歧义行的真实候选按尚未登记登记');
  assert.equal(parsed.get('/Volumes/My on Share'), 'smbfs', '含 on 的共享名解析出真实挂载点');
  assert.equal(parsed.get('/Volumes/Disk (Backup)'), 'apfs', '挂载点含括号仍取行尾类型');
  const overwrite = parseMacMountOutput([
    '/dev/disk1s1 on / (apfs, local)',
    '//u@srv/disk on /Volumes/Real on /Volumes/Ambiguous (smbfs, nodev)',
    '/dev/disk4s1 on /Volumes/Ambiguous (apfs, local)',
  ].join('\n'));
  assert.equal(overwrite.get('/Volumes/Ambiguous'), 'apfs', '之后的确定条目仍可覆盖歧义条目');
  assert.throws(() => parseMacMountOutput(''), /root mount point/u, '空输出没有根挂载条目，整表不可用');
  assert.throws(() => parseMacMountOutput('/dev/disk1s1 on /Volumes/NoRoot (apfs, local)'), /root mount point/u, '缺少根挂载条目整表不可用');
  assert.throws(() => parseMacMountOutput('/dev/disk1s1 on / (apfs, local)\nbroken line'), /mount line/u, '任一非空行不可解析整表不可用');
});

test('挂载表并发首次查询同享一次：两个调用都得到同一类别与来源，失败同样缓存并计入健康记录，取消时两个立即中止且残留只登记一次', async () => {
  const pendingSpawn = () => {
    const calls = [];
    let child;
    const spawnImpl = (command, args, options) => {
      calls.push({ command, args: [...args], options });
      child = new EventEmitter();
      child.pid = 4343;
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.stderr = new EventEmitter();
      child.stderr.setEncoding = () => {};
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        setImmediate(() => { child.emit('exit', null, 'SIGKILL'); child.emit('close', null, 'SIGKILL'); });
        return true;
      };
      return child;
    };
    const finish = (stdout, code = 0) => {
      if (stdout.length > 0) child.stdout.emit('data', stdout);
      child.emit('close', code, null);
    };
    return { spawnImpl, calls, finish };
  };
  const okSpawn = pendingSpawn();
  const ok = createDriveTypes({ platform: 'darwin', mountCommand: '/sbin/mount', exists: () => true, spawnImpl: okSpawn.spawnImpl });
  const pendingFirst = ok.mountLookup('/Volumes/Net Share/sub');
  const pendingSecond = ok.mountLookup('/Volumes/Net Share/sub');
  assert.equal(okSpawn.calls.length, 1, '并发首次查询只启动一次');
  okSpawn.finish(MAC_MOUNT_OUTPUT);
  const [first, second] = await Promise.all([pendingFirst, pendingSecond]);
  assert.equal(first.class, 'network');
  assert.equal(first.source, 'mount-table');
  assert.deepEqual(second, first, '后到的调用等同一次查询的结果');
  assert.equal(okSpawn.calls.length, 1);
  const cached = await ok.mountLookup('/Volumes/My Disk/file');
  assert.equal(cached.class, 'local');
  assert.equal(cached.source, 'cache');
  assert.equal(ok.mountState.cacheHits, 1);
  const failedSpawn = pendingSpawn();
  const failed = createDriveTypes({ platform: 'darwin', mountCommand: '/sbin/mount', exists: () => true, spawnImpl: failedSpawn.spawnImpl });
  const badFirst = failed.mountLookup('/Volumes/Net Share/sub');
  const badSecond = failed.mountLookup('/Volumes/Net Share/sub');
  failedSpawn.finish('not a mount line\n');
  assert.deepEqual(await Promise.all([badFirst, badSecond]), [
    { class: 'unknown', source: 'unavailable' },
    { class: 'unknown', source: 'unavailable' },
  ]);
  assert.equal(failedSpawn.calls.length, 1, '失败也只查询一次');
  assert.equal(createDriveTypesHealth().record(failed.mountState), true, '不可解析的挂载输出计入持续故障');
  const controller = new AbortController();
  const hanging = pendingSpawn();
  const residuals = [];
  const cancelled = createDriveTypes({
    platform: 'darwin',
    mountCommand: '/sbin/mount',
    exists: () => true,
    spawnImpl: hanging.spawnImpl,
    signal: controller.signal,
    remaining: () => 5000,
    stopBudgets: { directExitMs: 10, forceExitMs: 10, totalMs: 100, residualPollMs: 5, residualMaxMs: 50 },
    onResidual: (stop, wait) => residuals.push({ stop, wait }),
  });
  const cancelledFirst = cancelled.mountLookup('/Volumes/Net Share/sub');
  const cancelledSecond = cancelled.mountLookup('/Volumes/Net Share/sub');
  assert.equal(hanging.calls.length, 1);
  controller.abort();
  assert.deepEqual(await Promise.all([cancelledFirst, cancelledSecond]), [
    { class: 'unknown', source: 'aborted' },
    { class: 'unknown', source: 'aborted' },
  ], '取消时两个等待者都立即返回 aborted');
  assert.equal(cancelled.mountState.status, 'cancelled');
  assert.equal(residuals.length, 1, '残留只登记一次');
  assert.equal(typeof residuals[0].wait?.then, 'function');
  await residuals[0].wait;
  assert.deepEqual(await cancelled.mountLookup('/Volumes/My Disk/file'), { class: 'unknown', source: 'aborted' }, '取消后不再发起查询');
  assert.equal(hanging.calls.length, 1);
});

test('非 Windows 没有可用挂载表：查询持续失败时材料状态另写“只查了部分范围”，取消/到点中止只写 agents-file-read-stopped；健康记录不计中止', async () => {
  const binding = { sessionId: 's1', callId: 'c1', toolName: 'pwsh', sessionInfo: { kind: 'main' }, requester: { inbox: { nextTurn: [], nextStep: [] } }, arguments: { command: 'x' }, argumentsSource: 'cache', cwd: '/home/u/project', cwdKnown: true };
  const fs = {
    async resolve() { throw new Error('不应访问'); },
    async stat() { throw new Error('不应访问'); },
    async readText() { throw new Error('不应访问'); },
  };
  const empty = createDriveTypes({ platform: 'linux', mountInfo: '' });
  const failedBoundary = createPathBoundary({ platform: 'linux', cwd: { known: true, path: '/home/u/project' }, driveTypes: empty, shareReads: false });
  const reads = [];
  const failed = await assembleContext({
    binding,
    cfg: {},
    reader: sessionHost('/home/u/project'),
    readCurrentInstructions: (dir, signal, boundary) => readCurrentInstructions(fs, dir, signal, boundary, { platform: 'linux', dirEntries: async () => { reads.push(dir); return []; } }),
    pathBoundary: failedBoundary,
    language: 'en',
  });
  assert.equal(reads.length, 0);
  const failedNotes = failed.materialStatus.notes.filter((note) => typeof note === 'object');
  assert.deepEqual(failedNotes, [
    { key: 'agents-file-skipped-share-off-mount', code: 'CWD_PATH_UNSUPPORTED' },
    { key: 'mount-table-unavailable', code: 'MOUNT_TABLE_UNAVAILABLE' },
  ]);
  const failedText = renderMaterialStatus(failed, 'en');
  assert.ok(failedText.includes('Only part of the range was checked'));
  assert.ok(failedText.includes(MATERIAL_NOTE_TEXTS['mount-table-unavailable'].en));
  // 取消/到点中止：边界返回 aborted 来源，补读写中止句，不写部分范围。
  const abortedBoundary = createPathBoundary({ platform: 'linux', cwd: { known: true, path: '/home/u/project' }, shareReads: false, mountLookup: async () => ({ class: 'unknown', source: 'aborted' }) });
  const aborted = await assembleContext({
    binding,
    cfg: {},
    reader: sessionHost('/home/u/project'),
    readCurrentInstructions: (dir, signal, boundary) => readCurrentInstructions(fs, dir, signal, boundary, { platform: 'linux', dirEntries: async () => [] }),
    pathBoundary: abortedBoundary,
    language: 'en',
  });
  assert.deepEqual(aborted.materialStatus.notes.filter((note) => typeof note === 'object'), [{ key: 'agents-file-read-stopped', code: 'STOPPED' }]);
  const abortedText = renderMaterialStatus(aborted, 'en');
  assert.equal(abortedText.includes('Only part of the range was checked'), false);
  assert.ok(abortedText.includes(MATERIAL_NOTE_TEXTS['agents-file-read-stopped'].en));
  const health = createDriveTypesHealth();
  assert.equal(empty.mountState.status, 'empty-table');
  assert.equal(health.record(empty.mountState), true, '挂载表持续失败计入健康记录');
  assert.equal(health.record({ status: 'aborted' }), false, '到点中止不计入健康记录');
  assert.equal(health.record({ status: 'cancelled' }), false, '取消不计入健康记录');
});
