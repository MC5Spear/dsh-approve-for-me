// test/core-fs-tools.test.mjs — 受控只读调查（design §4）：只用 ctx.fs 读取方法；失败/截断/二进制分别返回状态；取消与总时限能停止遍历。
// ISS-610：目录列举与搜索到界后交回可用的续查位置；ISS-611：本次动作参数按偏移读全。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFsTools, FS_TOOL_DEFINITIONS, FS_TOOL_CODES, compileGlob, isAbsolutePath, sameDisplayPath, hitExcerpt } from '../lib/core/fs-tools.js';
import { investigationEntryOf } from '../lib/core/reviewer.js';
import { ACTION_ARGUMENTS_MAX_CHARS, ACTION_TOOL_CODES, ACTION_TOOL_DEFINITIONS, continuationMessage, createReviewTools, createLocalStateTools, LOCAL_STATE_TOOL_CODES, LOCAL_STATE_TOOL_DEFINITIONS, PROCESS_MAX_COMMAND_LINE_CHARS, PROCESS_MAX_OUTPUT_BYTES, PROCESS_MAX_RESULTS } from '../lib/core/review-tools.js';
import { localizedToolMessage } from '../lib/core/review-texts.js';
import { HISTORY_TEXT_MAX_CHARS } from '../lib/core/history-tools.js';
import { actionBlockOf } from '../lib/core/context-assembly.js';
import { memFs, BINARY, realFs } from './helpers/core-fs.mjs';

// 既有内存文件系统用例按 POSIX 平台运行：Windows 分类、盘符表与链接识别另有专门用例。
// 目录项链接识别走 Node `fs.readdir`；内存替身没有真实目录，`memFs` 自带 `dirents`/`nodeLstat`
// 按同一映射提供目录项与 Node 侧辅助函数，调查工具优先取宿主 fs 上的这些接口。
// POSIX 平台默认有本机挂载表（design §4.4）：测试夹具按本机挂载（local）注入；挂载表缺失的跳过行为在
// core-share-reads.test.mjs 单独覆盖。
const linuxDriveTypes = () => ({
  lookup: async () => ({ class: 'local', source: 'injected' }),
  mountLookup: async () => ({ class: 'local', source: 'injected' }),
  state: { status: 'ok', failures: 0 },
  mountState: { status: 'ok' },
});
const createFsToolsOnLinux = (input) => createFsTools({ platform: 'linux', driveTypes: linuxDriveTypes(), ...input });
const createReviewToolsOnLinux = (input) => createReviewTools({ localPlatform: 'linux', driveTypes: linuxDriveTypes(), ...input });
// 真实临时目录使用宿主平台路径形态（Windows 上是 C:\…，POSIX 上是 /…）；盘符/挂载查询用本机替身。
const createFsToolsOnHost = (input) => createFsTools({ platform: process.platform, driveTypes: linuxDriveTypes(), ...input });

const bigText = (lines) => Array.from({ length: lines }, (_, index) => `line ${index + 1}: ${'x'.repeat(60)}`).join('\n');

test('文件工具闭集：只有五个读取工具；进程视图另在调查工具集中按白名单注册', () => {
  assert.deepEqual(FS_TOOL_DEFINITIONS.map((tool) => tool.name), ['read_file', 'file_info', 'list_dir', 'search_files', 'find_files']);
  for (const tool of FS_TOOL_DEFINITIONS) {
    assert.equal(tool.parameters.additionalProperties, false, tool.name);
    for (const key of Object.keys(tool.parameters.properties)) assert.ok(!/write|delete|exec|shell|command|network|url/iu.test(key), `${tool.name}.${key}`);
  }
  const tools = createFsToolsOnLinux({ fs: memFs({}), cwd: { known: false } });
  assert.equal(Object.keys(tools).sort().join(','), 'cwdKnown,execute,state,tools');
  assert.equal(Object.keys(tools.tools).length, 5);
});

test('read_file：小文件整读；大文件按字节窗口截断并给 nextOffset；二进制、目录、不存在、越权分别返回状态', async () => {
  const large = bigText(3000);
  const fs = memFs({ '/w/small.txt': 'hello\nworld', '/w/large.txt': large, '/w/bin.dat': BINARY, '/w/dir': { dir: true }, '/secret.txt': 'top secret' }, { denied: ['/secret.txt'] });
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' } });
  const small = await tools.execute('read_file', { path: 'small.txt' });
  assert.equal(small.status, 'ok');
  assert.equal(small.content, 'hello\nworld');
  assert.equal(small.truncated, false);
  const head = await tools.execute('read_file', { path: '/w/large.txt' });
  assert.equal(head.status, 'ok');
  assert.equal(head.truncated, true);
  assert.ok(head.bytes <= 64 * 1024 && head.bytes > 60 * 1024, `bytes=${head.bytes}`);
  assert.equal(typeof head.nextOffset, 'number');
  const rest = await tools.execute('read_file', { path: '/w/large.txt', offset: head.nextOffset, maxBytes: 100 });
  assert.equal(rest.status, 'ok');
  assert.equal(rest.content.length > 0, true, '从 nextOffset 继续读取有内容');
  assert.ok(rest.content.length <= 100, `maxBytes 100 生效（${rest.content.length}）`);
  const binary = await tools.execute('read_file', { path: '/w/bin.dat' });
  assert.equal(binary.status, 'error');
  assert.equal(binary.code, 'FS_NOT_TEXT');
  const dir = await tools.execute('read_file', { path: '/w/dir' });
  assert.equal(dir.code, 'FS_NOT_REGULAR_FILE');
  const missing = await tools.execute('read_file', { path: '/w/nope.txt' });
  assert.equal(missing.status, 'error');
  assert.equal(missing.code, 'FS_NOT_FOUND');
  const denied = await tools.execute('read_file', { path: '/secret.txt' });
  assert.equal(denied.status, 'error');
  assert.equal(denied.code, 'FS_SANDBOX_DENIED', '宿主拒绝的路径不能靠插件绕过');
  // 多字节字符跨窗口：末尾不完整序列留到下一窗口，不产生乱码。
  const utf8 = memFs({ '/w/zh.txt': `${'中'.repeat(100)}\n${'文'.repeat(100)}` });
  const zhTools = createFsToolsOnLinux({ fs: utf8, cwd: { known: true, path: '/w' } });
  const first = await zhTools.execute('read_file', { path: 'zh.txt', maxBytes: 10 });
  assert.equal(first.status, 'ok');
  assert.equal(first.content, '中'.repeat(3), '10 字节窗口只含 3 个完整字符');
  assert.equal(first.nextOffset, 9);
  const tail = await zhTools.execute('read_file', { path: 'zh.txt', offset: 9, maxBytes: 10 });
  assert.equal(tail.content, '中'.repeat(3), '从 9 继续读，不产生乱码');
  const pastEnd = await zhTools.execute('read_file', { path: 'zh.txt', offset: 10_000 });
  assert.equal(pastEnd.status, 'ok');
  assert.equal(pastEnd.content, '');
  assert.match(pastEnd.note, /文件末尾/u);
});

test('工作目录未知时相对路径返回 CWD_UNKNOWN，不落到插件进程目录；绝对路径照常', async () => {
  const tools = createFsToolsOnLinux({ fs: memFs({ '/abs/a.txt': 'a' }), cwd: { known: false } });
  const relative = await tools.execute('read_file', { path: 'a.txt' });
  assert.equal(relative.status, 'error');
  assert.equal(relative.code, 'CWD_UNKNOWN');
  assert.equal((await tools.execute('file_info', { path: 'a.txt' })).code, 'CWD_UNKNOWN');
  assert.equal((await tools.execute('read_file', { path: '/abs/a.txt' })).content, 'a');
  assert.equal(isAbsolutePath('C:\\x'), true);
  assert.equal(isAbsolutePath('file:///x'), true);
  assert.equal(isAbsolutePath('./x'), false);
});

test('file_info：类型、大小、符号链接标记；不存在与读取失败分开；不编造修改时间', async () => {
  const fs = memFs({ '/w/f.txt': 'abc', '/w/d': { dir: true }, '/w/link': { dir: true } }, { symlinkDirs: { '/w/link': '/w/d' } });
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' } });
  const file = await tools.execute('file_info', { path: 'f.txt' });
  assert.equal(file.status, 'ok');
  assert.equal(file.type, 'file');
  assert.equal(file.size, 3);
  assert.equal(file.modifiedAt, null, '宿主 fs 接口不提供修改时间');
  assert.match(file.note, /不提供修改时间/u);
  const link = await tools.execute('file_info', { path: 'link' });
  assert.equal(link.symlink, true);
  assert.equal(link.type, 'symlink');
  assert.equal(link.resolved, undefined, '两个平台都不再解析链接目标或报告目标类型');
  assert.equal(link.size, undefined);
  assert.equal(link.modifiedAt, undefined);
  const missing = await tools.execute('file_info', { path: 'missing' });
  assert.equal(missing.status, 'error');
  assert.equal(missing.code, 'FS_NOT_FOUND');
});

test('ISS-644：resolve 返回后已取消/到点，不再发起后续 stat；file_info 报告最终链接本身且不解析、不 stat 目标', async () => {
  const makeTools = (files, controller, options = {}) => {
    const fs = memFs(files, options);
    const originalResolve = fs.resolve.bind(fs);
    const originalStat = fs.stat.bind(fs);
    let statCalls = 0;
    const resolveArgs = [];
    fs.resolve = async (...args) => {
      resolveArgs.push(String(args[0]));
      const target = await originalResolve(...args);
      controller.abort();
      return target;
    };
    fs.stat = async (...args) => {
      statCalls += 1;
      return originalStat(...args);
    };
    return { tools: createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' }, signal: controller.signal }), statCalls: () => statCalls, resolveArgs };
  };

  const readController = new AbortController();
  const read = makeTools({ '/w/a.txt': 'a' }, readController);
  const readResult = await read.tools.execute('read_file', { path: 'a.txt' });
  assert.equal(readResult.code, 'CANCELLED', `resolve 后取消，读取调用不再继续（实际 ${JSON.stringify(readResult)}）`);
  assert.equal(read.statCalls(), 0, '取消后不再调用宿主 stat');

  const infoController = new AbortController();
  const info = makeTools({ '/w/d': { dir: true }, '/w/link': { dir: true } }, infoController, { symlinkDirs: { '/w/link': '/w/d' } });
  const infoResult = await info.tools.execute('file_info', { path: 'link' });
  assert.equal(infoResult.status, 'ok', JSON.stringify(infoResult));
  assert.equal(infoResult.type, 'symlink');
  assert.equal(infoResult.symlink, true);
  assert.equal(infoResult.resolved, undefined);
  assert.equal(infoResult.linkPath, '/w/link');
  assert.deepEqual(info.resolveArgs, [], 'file_info 不解析链接目标');
  assert.equal(info.statCalls(), 0, 'file_info 不 stat 链接目标');
});

test('list_dir：稳定名称顺序、默认 200 项上限并标 truncated；不是目录返回状态', async () => {
  const files = { '/w/dir': { dir: true } };
  for (let index = 0; index < 205; index += 1) files[`/w/dir/f${String(index).padStart(3, '0')}`] = 'x';
  files['/w/file.txt'] = 'x';
  const tools = createFsToolsOnLinux({ fs: memFs(files), cwd: { known: true, path: '/w' } });
  const listed = await tools.execute('list_dir', { path: 'dir' });
  assert.equal(listed.status, 'ok');
  assert.equal(listed.total, 205);
  assert.equal(listed.offset, 0);
  assert.equal(listed.returned, 200);
  assert.equal(listed.entries.length, 200);
  assert.equal(listed.truncated, true);
  assert.equal(listed.entries[0].name, 'f000');
  assert.equal(listed.entries.at(-1).name, 'f199');
  const narrow = await tools.execute('list_dir', { path: 'dir', limit: 5 });
  assert.equal(narrow.entries.length, 5);
  assert.equal((await tools.execute('list_dir', { path: 'file.txt' })).code, 'FS_NOT_DIRECTORY');
  assert.equal((await tools.execute('list_dir', { path: 'nope' })).code, 'FS_NOT_FOUND');
});

test('ISS-610：600 项目录按 nextOffset 续列到末尾，每页标明范围；末页与越界 offset 不标截断', async () => {
  const files = { '/w/dir': { dir: true } };
  for (let index = 0; index < 600; index += 1) files[`/w/dir/f${String(index).padStart(3, '0')}`] = 'x';
  const fs = memFs(files);
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' } });
  const names = [];
  const pages = [];
  let args = { path: 'dir' };
  for (let round = 0; round < 10; round += 1) {
    const page = await tools.execute('list_dir', args);
    assert.equal(page.status, 'ok');
    pages.push(page);
    names.push(...page.entries.map((entry) => entry.name));
    if (page.nextOffset === undefined) break;
    args = { path: 'dir', offset: page.nextOffset };
  }
  assert.deepEqual(pages.map((page) => [page.offset, page.returned, page.total, page.truncated, page.nextOffset]), [
    [0, 200, 600, true, 200],
    [200, 200, 600, true, 400],
    [400, 200, 600, false, undefined],
  ], '三页各带起始序号、已返回数与下次位置，末页不标截断');
  assert.equal(names.length, 600, '续列覆盖全部 600 项，不重复不遗漏');
  assert.equal(new Set(names).size, 600);
  assert.equal(names[599], 'f599');
  const pastEnd = await tools.execute('list_dir', { path: 'dir', offset: 600 });
  assert.equal(pastEnd.status, 'ok');
  assert.equal(pastEnd.entries.length, 0);
  assert.equal(pastEnd.truncated, false);
  assert.equal(pastEnd.nextOffset, undefined);
  assert.match(pastEnd.note, /末尾或之后/u);
  // 中间页的摘要带续列位置：范围取 offset／total／returned／nextOffset，回看者知道从哪一项继续。
  const reviewTools = createReviewToolsOnLinux({ fs, binding: { sessionId: 's1', cwdKnown: true, cwd: '/w' }, materials: { chain: { current: 's1' } }, language: 'zh' });
  const execution = await reviewTools.execute('list_dir', { path: 'dir', offset: 200 });
  assert.equal(investigationEntryOf('list_dir', execution).range.nextOffset, 400);
  assert.match(execution.payload.message, /只列出了部分目录项。可从 nextOffset=400 继续。/u, '两语说明告诉模型从哪一项继续');
});

test('search_files：固定字符串、默认忽略大小写、行号；跳过符号链接目录、过大与二进制文件并报告；上限截断', async () => {
  const files = {
    '/w/src/a.ts': 'const needle = 1;\nconst other = needle;\n',
    '/w/src/sub/b.md': '# Needle here\n',
    '/w/src/big.txt': bigText(20000),
    '/w/src/bin.dat': BINARY,
    '/w/loop': { dir: true },
    '/w/loop/self': { dir: true },
    '/w/loop/self/needle.txt': 'NEEDLE in cycle\n',
  };
  const fs = memFs(files, { symlinkDirs: { '/w/loop/self': '/w/loop' } });
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' } });
  const found = await tools.execute('search_files', { path: 'src', query: 'needle' });
  assert.equal(found.status, 'ok');
  assert.deepEqual(found.hits.map((hit) => `${hit.path}:${hit.line}`), ['/w/src/a.ts:1', '/w/src/a.ts:2', '/w/src/sub/b.md:1']);
  assert.equal(found.filesSkippedLarge, 1);
  assert.equal(found.filesBinary, 1);
  assert.equal(found.filesUnreadable, 0);
  const caseSensitive = await tools.execute('search_files', { path: 'src', query: 'Needed', caseSensitive: true });
  assert.equal(caseSensitive.status, 'empty', '区分大小写时无命中为 empty，不是错误');
  assert.equal(caseSensitive.note, '搜索无命中不证明没有限制或撤销');
  const limited = await tools.execute('search_files', { path: 'src', query: 'needle', maxResults: 1 });
  assert.equal(limited.truncated, true);
  assert.equal(limited.hits.length, 1);
  assert.equal(limited.nextAfterPath, '/w/src/a.ts');
  assert.equal(limited.nextAfterLine, 2, '命中上限停在 a.ts 第 1 行，续查从第 2 行开始');
  assert.equal(limited.next, undefined, '不再用“收窄范围”的文字提示代替续查位置');
  const readBefore = fs.calls.readText;
  const cycle = await tools.execute('search_files', { path: 'loop', query: 'NEEDLE' });
  assert.equal(cycle.status, 'empty', '不跟随符号链接目录：环内文件不被扫描');
  // POSIX 与 Windows 同一口径：跳过的链接统一计入 symlinksSkipped，不按目录／文件分解；关键是目标没有被读取。
  assert.equal(cycle.symlinksSkipped, 1);
  assert.equal(Object.hasOwn(cycle, 'symlinkDirsSkipped'), false);
  assert.equal(Object.hasOwn(cycle, 'symlinkFilesSkipped'), false);
  assert.equal(fs.calls.readText, readBefore, '链接目标没有被读取');
  // 工具描述里关于链接的一句按 design §4.3 的两语原文（两个遍历工具各一处）。
  for (const name of ['search_files', 'find_files']) {
    const definition = tools.tools.find((tool) => tool.name === name);
    assert.ok(definition.description.includes('Symbolic links and directory junctions are not followed, and their targets are not read.'), `${name} 英文描述`);
    assert.ok(definition.descriptionZh.includes('不跟随符号链接与目录联结点，也不读取它们的目标。'), `${name} 中文描述`);
    assert.equal(definition.description.includes('Symbolic-link directories'), false);
    assert.equal(definition.descriptionZh.includes('不跟随符号链接目录'), false);
  }
  assert.equal((await tools.execute('search_files', { path: 'src', query: '' })).code, 'INVALID_QUERY');
  assert.equal((await tools.execute('search_files', { path: 'nope', query: 'x' })).code, 'FS_NOT_FOUND');
});

test('ISS-549：真实临时目录 501 文件、无命中但扫描被文件上限截断——empty 输出 truncated 并进入调查摘要', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-search-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let index = 0; index < 501; index += 1) {
    writeFileSync(join(dir, `f${String(index).padStart(3, '0')}.txt`), 'x', 'utf8');
  }
  mkdirSync(join(dir, 'small'));
  writeFileSync(join(dir, 'small', 'a.txt'), 'x', 'utf8');
  const fs = realFs();
  const tools = createFsToolsOnHost({ fs, cwd: { known: true, path: dir } });
  // 501 个文件全部不含 needle：扫描 500 个后达到 maxFiles，无命中但扫描不完整。
  const found = await tools.execute('search_files', { path: '.', query: 'needle' });
  assert.equal(found.status, 'empty');
  assert.equal(found.truncated, true, '无命中但扫描被上限截断时必须为 true');
  assert.equal(found.files, 500);
  assert.equal(found.bytes, 500);
  // 摘要直接取工具载荷：empty 也要带截断与范围，不能只写 name/status。
  const reviewTools = createReviewTools({ localPlatform: process.platform, driveTypes: linuxDriveTypes(), fs,
    binding: { sessionId: 's1', cwdKnown: true, cwd: dir },
    materials: { chain: { current: 's1' } },
  });
  const execution = await reviewTools.execute('search_files', { path: '.', query: 'needle' });
  const summary = investigationEntryOf('search_files', execution);
  assert.equal(summary.status, 'empty');
  assert.equal(summary.truncated, true);
  assert.deepEqual(summary.range, { bytes: 500, files: 500 });
  // 完整空结果不标截断：目录很小、未达到任何上限。
  const complete = await tools.execute('search_files', { path: 'small', query: 'absent' });
  assert.equal(complete.status, 'empty');
  assert.equal(complete.truncated, false, '完整空结果输出 false');
  // find_files 的完整空结果同样输出 false，而不是缺字段。
  const noMatch = await tools.execute('find_files', { path: 'small', pattern: '*.nope' });
  assert.equal(noMatch.status, 'empty');
  assert.equal(noMatch.truncated, false);
});

test('ISS-549：find_files 无匹配但达到条目上限时 empty 输出 truncated，摘要保留扫描范围', async () => {
  const files = {};
  for (let index = 0; index < 20000; index += 1) files[`/w/bulk/f${index}`] = 'x';
  const fs = memFs(files);
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' } });
  const empty = await tools.execute('find_files', { path: 'bulk', pattern: '*.nope' });
  assert.equal(empty.status, 'empty');
  assert.equal(empty.truncated, true, '无匹配但遍历达到 maxEntries 时 empty 也标截断');
  const reviewTools = createReviewToolsOnLinux({
    fs,
    binding: { sessionId: 's1', cwdKnown: true, cwd: '/w' },
    materials: { chain: { current: 's1' } },
  });
  const execution = await reviewTools.execute('find_files', { path: 'bulk', pattern: '*.nope' });
  const summary = investigationEntryOf('find_files', execution);
  assert.equal(summary.status, 'empty');
  assert.equal(summary.truncated, true);
  assert.deepEqual(summary.range, { entriesSeen: 20000 });
});

test('search_files/find_files：取消与总时限在遍历中立即停止，交回状态；到点后不启动新读取', async () => {
  const files = { '/w/dir': { dir: true } };
  for (let index = 0; index < 300; index += 1) files[`/w/dir/f${index}.txt`] = `needle ${index}\n`;
  const controller = new AbortController();
  const fs = memFs(files);
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' }, signal: controller.signal });
  controller.abort();
  const cancelled = await tools.execute('search_files', { path: 'dir', query: 'needle' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.code, 'CANCELLED');
  const readsAfterCancel = fs.calls.readText;
  assert.equal((await tools.execute('find_files', { path: 'dir', pattern: '*.txt' })).status, 'cancelled');
  assert.equal(fs.calls.readText, readsAfterCancel);
  let clock = 0;
  const deadlineTools = createFsToolsOnLinux({ fs: memFs(files), cwd: { known: true, path: '/w' }, deadline: () => (clock >= 1 ? -1 : 1000) });
  const first = await deadlineTools.execute('search_files', { path: 'dir', query: 'needle', maxResults: 1 });
  assert.equal(first.status, 'ok');
  clock = 1;
  const timeout = await deadlineTools.execute('search_files', { path: 'dir', query: 'needle' });
  assert.equal(timeout.status, 'timeout');
  assert.equal(timeout.code, 'TIMEOUT');
});

test('ISS-610：600 文件对照——目标在第 550 个，前 500 个无命中返回 empty 但标截断并给续查位置；续查不重读已查文件并命中', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'afm-610-search-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let index = 0; index < 600; index += 1) {
    writeFileSync(join(dir, `f${String(index).padStart(3, '0')}.txt`), index === 550 ? 'TARGET needle at 550\n' : 'x', 'utf8');
  }
  const host = realFs();
  let reads = 0;
  const fs = { ...host, readText: async (target) => { reads += 1; return host.readText(target); } };
  const tools = createFsToolsOnHost({ fs, cwd: { known: true, path: dir } });
  // 公开版的对照：前 500 个无命中即返回空，模型无从继续。维护版：empty 仍返回，但标截断并给出续查位置。
  const first = await tools.execute('search_files', { path: '.', query: 'needle' });
  assert.equal(first.status, 'empty', '前 500 个文件无命中');
  assert.equal(first.truncated, true, '提前停下必须标截断，不能报告未截断');
  assert.equal(first.files, 500);
  assert.equal(first.nextAfterPath, join(dir, 'f500.txt'), '续查位置是尚未读取的第 501 个文件');
  assert.equal(first.nextAfterLine, 1, '该文件还没读过，从第一行开始');
  const readsAfterFirst = reads;
  // 模型按返回的位置续查同一查询：前面 500 个只跳过不读取，剩余 100 个全部查完并命中第 550 个。
  const second = await tools.execute('search_files', { path: '.', query: 'needle', afterPath: first.nextAfterPath, afterLine: first.nextAfterLine });
  assert.equal(second.status, 'ok');
  assert.equal(second.truncated, false, '剩余 100 个文件全部查完，不再标截断');
  assert.equal(second.afterPath, first.nextAfterPath, '结果标明本次从哪里续查');
  assert.equal(second.files, 100);
  assert.equal(second.nextAfterPath, undefined, '没有剩余范围时不给续查位置');
  assert.deepEqual(second.hits.map((hit) => [hit.path, hit.line, hit.column]), [[join(dir, 'f550.txt'), 1, 8]]);
  assert.equal(reads - readsAfterFirst, 100, '续查只读取剩余 100 个文件，不重读已查过的 500 个');
  // 反向对照：从头搜索且目录很小时，完整空结果不标截断、没有续查位置。
  const complete = await tools.execute('search_files', { path: '.', query: 'absent-word', afterPath: first.nextAfterPath, afterLine: 1 });
  assert.equal(complete.status, 'empty');
  assert.equal(complete.truncated, false);
  assert.equal(complete.nextAfterPath, undefined);
});

test('ISS-564／ISS-610：续查游标在较深文件时，游标前已排队的子目录仍会入队，续页不漏查', async () => {
  // 复现：根下 a（较浅）与 b（较深）两棵子树；y 在深度 2 先命中，x 在深度 3。
  // 首批在 y 停下后，续查若把游标前的 a/b 目录直接跳过，就会永远拿不到 a/sub/x.txt。
  const searchFs = memFs({
    '/w/a/sub/x.txt': 'needle in a\n',
    '/w/b/y.txt': 'needle in b\n',
  });
  const search = createFsToolsOnLinux({ fs: searchFs, cwd: { known: true, path: '/w' } });
  const first = await search.execute('search_files', { path: '.', query: 'needle', maxResults: 1 });
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.hits.map((hit) => hit.path), ['/w/b/y.txt']);
  assert.equal(first.nextAfterPath, '/w/b/y.txt');
  assert.equal(first.nextAfterLine, 2);
  const second = await search.execute('search_files', {
    path: '.',
    query: 'needle',
    afterPath: first.nextAfterPath,
    afterLine: first.nextAfterLine,
  });
  assert.equal(second.status, 'ok', '续查位置在较深的 y，遍历应继续到 a/sub/x');
  assert.deepEqual(second.hits.map((hit) => hit.path), ['/w/a/sub/x.txt']);
  assert.equal(second.truncated, false);

  // find_files 同样：首批在根文件 m 停下，游标前的 a/b 子目录不得被丢弃。
  const findFs = memFs({
    '/w/a/sub/x.txt': 'x',
    '/w/m.txt': 'x',
    '/w/b/y.txt': 'x',
  });
  const find = createFsToolsOnLinux({ fs: findFs, cwd: { known: true, path: '/w' } });
  const findFirst = await find.execute('find_files', { path: '.', pattern: '**/*.txt', maxResults: 1 });
  assert.equal(findFirst.status, 'ok');
  assert.deepEqual(findFirst.results.map((item) => item.path), ['/w/m.txt']);
  assert.equal(findFirst.nextAfterPath, '/w/m.txt');
  const findSecond = await find.execute('find_files', {
    path: '.',
    pattern: '**/*.txt',
    afterPath: findFirst.nextAfterPath,
  });
  assert.equal(findSecond.status, 'ok', JSON.stringify(findSecond));
  assert.deepEqual(findSecond.results.map((item) => item.path).sort(), ['/w/a/sub/x.txt', '/w/b/y.txt']);
});

test('ISS-564／ISS-610：续查在到达游标前被取消时交回取消状态，不误报续查位置丢失', async () => {
  const files = { '/w/dir/a.txt': 'x', '/w/dir/b.txt': 'x' };
  const controller = new AbortController();
  const fs = memFs(files);
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' }, signal: controller.signal });
  controller.abort();
  const cancelled = await tools.execute('search_files', { path: 'dir', query: 'x', afterPath: '/w/dir/b.txt', afterLine: 1 });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.code, 'CANCELLED');
  assert.notEqual(cancelled.code, 'CONTINUE_POSITION_LOST');
  const findCancelled = await tools.execute('find_files', { path: 'dir', pattern: '*.txt', afterPath: '/w/dir/b.txt' });
  assert.equal(findCancelled.status, 'cancelled');
  assert.notEqual(findCancelled.code, 'CONTINUE_POSITION_LOST');
});

test('ISS-610：同词搜索首批末尾——命中上限停下给出文件与行，续查命中同一文件后面的匹配；长行中段的关键文字留在摘录内', async () => {
  const tail = 'needle deep inside a long line';
  const files = {
    '/w/dir': { dir: true },
    '/w/dir/a.txt': 'needle one\nneedle two\nnothing\nneedle three\n',
    '/w/dir/b.txt': `${'x'.repeat(4000)}${tail}${'y'.repeat(1000)}\n`,
  };
  const tools = createFsToolsOnLinux({ fs: memFs(files), cwd: { known: true, path: '/w' } });
  const first = await tools.execute('search_files', { path: 'dir', query: 'needle', maxResults: 2 });
  assert.equal(first.status, 'ok');
  assert.equal(first.truncated, true, '部分有命中同样标截断');
  assert.deepEqual(first.hits.map((hit) => `${hit.path}:${hit.line}:${hit.column}`), ['/w/dir/a.txt:1:1', '/w/dir/a.txt:2:1']);
  assert.equal(first.nextAfterPath, '/w/dir/a.txt');
  assert.equal(first.nextAfterLine, 3, '停在 a.ts 第 2 行的命中，续查从第 3 行开始');
  const second = await tools.execute('search_files', { path: 'dir', query: 'needle', afterPath: first.nextAfterPath, afterLine: first.nextAfterLine });
  assert.equal(second.status, 'ok');
  assert.equal(second.truncated, false);
  assert.deepEqual(second.hits.map((hit) => `${hit.path}:${hit.line}`), ['/w/dir/a.txt:4', '/w/dir/b.txt:1'], '同一文件第 4 行与后面的文件都查到，前面的行不重复');
  const long = second.hits[1];
  assert.equal(long.column, 4001, '匹配首字符位置按原行计算');
  assert.equal(long.lineLength, 4000 + tail.length + 1000);
  assert.ok(long.text.includes(tail), '关键文字在摘录内，不被 300 字符的头部截掉');
  assert.ok(long.text.startsWith('…') && long.text.endsWith('…'));
  assert.ok(long.text.length <= 302, `摘录长度 ${long.text.length}`);
  // 短命中保持整行、无省略号。
  assert.equal(second.hits[0].text, 'needle three');
  assert.equal(second.hits[0].lineLength, 12);
});

test('ISS-610：find_files 到界后按 afterPath 续查；续查位置已不存在返回 CONTINUE_POSITION_LOST，不冒充完整结果', async () => {
  const files = { '/w/dir': { dir: true } };
  for (let index = 0; index < 205; index += 1) files[`/w/dir/f${String(index).padStart(3, '0')}.txt`] = 'x';
  files['/w/dir/other.md'] = 'x';
  const tools = createFsToolsOnLinux({ fs: memFs(files), cwd: { known: true, path: '/w' } });
  const first = await tools.execute('find_files', { path: 'dir', pattern: '*.txt' });
  assert.equal(first.status, 'ok');
  assert.equal(first.truncated, true);
  assert.equal(first.results.length, 200);
  assert.equal(first.nextAfterPath, '/w/dir/f199.txt');
  assert.equal(first.nextAfterLine, undefined, '第 200 个结果已返回，续查跳过它本身');
  const second = await tools.execute('find_files', { path: 'dir', pattern: '*.txt', afterPath: first.nextAfterPath });
  assert.equal(second.status, 'ok');
  assert.equal(second.truncated, false);
  assert.deepEqual(second.results.map((item) => item.path), ['/w/dir/f200.txt', '/w/dir/f201.txt', '/w/dir/f202.txt', '/w/dir/f203.txt', '/w/dir/f204.txt']);
  assert.equal(second.nextAfterPath, undefined);
  // 命中上限停在文件本身：带 afterLine=1 时该文件仍要检查（find_files 把它当作“检查该路径”的标志）。
  const capped = await tools.execute('find_files', { path: 'dir', pattern: 'f19?.txt' });
  assert.equal(capped.results.length, 10);
  const cappedOne = await tools.execute('find_files', { path: 'dir', pattern: 'f19?.txt', maxResults: 1 });
  assert.equal(cappedOne.nextAfterPath, '/w/dir/f190.txt');
  assert.equal(cappedOne.nextAfterLine, undefined);
  assert.deepEqual((await tools.execute('find_files', { path: 'dir', pattern: 'f19?.txt', maxResults: 1, afterPath: cappedOne.nextAfterPath })).results.map((item) => item.path), ['/w/dir/f191.txt']);
  // 续查位置失效：目录已变化时如实报错，不把“跳过了全部”写成完整结果。
  const lost = await tools.execute('find_files', { path: 'dir', pattern: '*.txt', afterPath: '/w/dir/gone.txt' });
  assert.equal(lost.status, 'error');
  assert.equal(lost.code, 'CONTINUE_POSITION_LOST');
  assert.equal(lost.results, undefined);
  const searchLost = await tools.execute('search_files', { path: 'dir', query: 'x', afterPath: '/w/dir/gone.txt' });
  assert.equal(searchLost.status, 'error');
  assert.equal(searchLost.code, 'CONTINUE_POSITION_LOST');
  assert.equal(searchLost.hits, undefined);
  assert.equal((await tools.execute('search_files', { path: 'dir', query: 'x', afterPath: '' })).code, 'INVALID_PATH');
  assert.equal((await tools.execute('search_files', { path: 'dir', query: 'x', afterLine: 3 })).code, 'INVALID_PATH', 'afterLine 不能脱离 afterPath 单独出现');
  assert.equal((await tools.execute('search_files', { path: 'dir', query: 'x', afterPath: '/w/dir/f000.txt', afterLine: 0 })).code, 'INVALID_PATH');
  // 同一位置的判定：精确相等，或 Windows 盘符／UNC 路径仅大小写与分隔符不同；其他风格不做折叠。
  assert.equal(sameDisplayPath('C:\\W\\A190.TXT', 'c:/w/a190.txt'), true);
  assert.equal(sameDisplayPath('\\\\srv\\share\\A.txt', '\\\\srv\\share\\a.txt'), true);
  assert.equal(sameDisplayPath('/w/a190.txt', '/W/A190.txt'), false);
  assert.equal(sameDisplayPath('/w/a190.txt', '/w/a190.txt'), true);
});

test('ISS-610：续查说明取需求 §6.4.5 两语原句——部分空、部分有命中分别说明范围与可继续位置；完整结果不附', async () => {
  const files = { '/w/dir': { dir: true }, '/w/big.txt': 'z'.repeat(70_000) };
  for (let index = 0; index < 501; index += 1) files[`/w/dir/f${String(index).padStart(3, '0')}`] = index === 500 ? 'needle\n' : 'x';
  const fs = memFs(files);
  const cases = [
    ['zh', /只查了部分范围，已查部分没有匹配项。可从 afterPath=\/w\/dir\/f500 afterLine=1 继续。/u, /只查了部分范围，已返回其中的匹配项。可从 afterPath=\/w\/dir\/f000 afterLine=2 继续。/u, /只显示了部分内容。可从 nextOffset=65536 继续。/u],
    ['en', /No matches in the part searched\. Some material was not checked\. Reading can continue from afterPath=\/w\/dir\/f500 afterLine=1\./u, /Matches are shown for the part searched\. Some material was not checked\. Reading can continue from afterPath=\/w\/dir\/f000 afterLine=2\./u, /Only part of the text is shown\. Reading can continue from nextOffset=65536\./u],
  ];
  for (const [language, emptyPattern, partialPattern, readPattern] of cases) {
    const reviewTools = createReviewToolsOnLinux({ fs, binding: { sessionId: 's1', cwdKnown: true, cwd: '/w' }, materials: { chain: { current: 's1' } }, language });
    const empty = await reviewTools.execute('search_files', { path: 'dir', query: 'needle' });
    assert.equal(empty.isError, false);
    assert.equal(empty.payload.status, 'empty');
    assert.equal(empty.payload.truncated, true);
    assert.match(empty.payload.message, emptyPattern);
    const partial = await reviewTools.execute('search_files', { path: 'dir', query: 'x', maxResults: 1 });
    assert.equal(partial.payload.status, 'ok');
    assert.match(partial.payload.message, partialPattern);
    // 模型照说明里的位置续查：拼回完整结果，且最后一段不附续查说明。
    const complete = await reviewTools.execute('search_files', { path: 'dir', query: 'needle', afterPath: empty.payload.nextAfterPath, afterLine: empty.payload.nextAfterLine });
    assert.equal(complete.payload.status, 'ok');
    assert.equal(complete.payload.truncated, false);
    assert.equal(complete.payload.message, undefined, `${language}：完整结果不附续查说明`);
    assert.equal(complete.payload.hits[0].path, '/w/dir/f500');
    const lost = await reviewTools.execute('search_files', { path: 'dir', query: 'x', afterPath: '/w/dir/gone' });
    assert.equal(lost.payload.code, 'CONTINUE_POSITION_LOST');
    assert.match(lost.payload.message, language === 'zh' ? /续查位置在当前目录树中已不存在/u : /no longer exists in the directory tree/u);
    // 普通文件按字节续读原本可用：到界时同样说明只显示了部分内容与可继续的字节位置。
    const read = await reviewTools.execute('read_file', { path: 'big.txt' });
    assert.equal(read.payload.truncated, true);
    assert.equal(read.payload.nextOffset, 65536);
    assert.match(read.payload.message, readPattern);
  }
});

test('ISS-610：深度截断与列不出的目录给出路径，模型能据此改查该子目录；续查不重复计入这些跳过', async () => {
  const files = { '/w/src': { dir: true }, '/w/src/sub': { dir: true }, '/w/src/sub/deeper': { dir: true }, '/w/src/sub/deeper/x.txt': 'x', '/w/src/a.txt': 'x', '/w/src/denied': { dir: true } };
  const base = memFs(files);
  // 遍历改用 Node 目录项：列不出的目录在目录项读取时失败。
  const fs = { ...base, dirents: async (dir) => { if (dir === '/w/src/denied') { const error = new Error('EACCES'); error.code = 'EACCES'; throw error; } return base.dirents(dir); } };
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' } });
  const cut = await tools.execute('search_files', { path: 'src', query: 'x', maxDepth: 1 });
  assert.equal(cut.status, 'ok');
  assert.equal(cut.depthCuts, 1);
  assert.deepEqual(cut.depthCutPaths, ['/w/src/sub/deeper']);
  assert.equal(cut.dirErrors, 1);
  assert.deepEqual(cut.dirErrorPaths, ['/w/src/denied']);
  assert.equal(cut.truncated, false, '深度与列不出按跳过类别报告，不改写为上限截断');
  assert.equal(cut.dirs, 3, '本次实际列过的目录：src、denied、sub');
  // 模型按路径改查被截断的子目录。
  const deeper = await tools.execute('search_files', { path: 'src/sub/deeper', query: 'x' });
  assert.equal(deeper.hits[0].path, '/w/src/sub/deeper/x.txt');
});

test('find_files：简单通配（段内 * 与 ?、锚定、前导 **/）；深度与结果上限；无效模式；无匹配为 empty', async () => {
  const files = { '/w/src': { dir: true }, '/w/src/a.ts': 'x', '/w/src/b.ts': 'x', '/w/src/deep': { dir: true }, '/w/src/deep/c.ts': 'x', '/w/AGENTS.md': 'x', '/w/src/deep/AGENTS.md': 'x' };
  const tools = createFsToolsOnLinux({ fs: memFs(files), cwd: { known: true, path: '/w' } });
  const ts = await tools.execute('find_files', { path: 'src', pattern: '*.ts' });
  assert.deepEqual(ts.results.map((item) => item.path), ['/w/src/a.ts', '/w/src/b.ts'], '锚定：只匹配根下一层');
  assert.equal(ts.total, 2);
  const deep = await tools.execute('find_files', { path: '.', pattern: '**/AGENTS.md' });
  assert.deepEqual(deep.results.map((item) => item.path).sort(), ['/w/AGENTS.md', '/w/src/deep/AGENTS.md']);
  assert.equal((await tools.execute('find_files', { path: 'src', pattern: '?.ts' })).total, 2);
  assert.equal((await tools.execute('find_files', { path: 'src', pattern: 'deep/*.ts' })).results[0].path, '/w/src/deep/c.ts');
  assert.equal((await tools.execute('find_files', { path: 'src', pattern: 'deep/*.ts', maxDepth: 0 })).status, 'empty', '深度 0 不进入子目录');
  const capped = await tools.execute('find_files', { path: '.', pattern: '*', maxResults: 1 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.results.length, 1);
  assert.equal((await tools.execute('find_files', { path: 'src', pattern: 'a/**/b' })).code, 'INVALID_PATTERN');
  assert.equal((await tools.execute('find_files', { path: 'src', pattern: '' })).code, 'INVALID_PATTERN');
  const noMatch = await tools.execute('find_files', { path: 'src', pattern: '*.nope' });
  assert.equal(noMatch.status, 'empty');
  assert.equal(noMatch.truncated, false, '完整空结果输出 false');
  assert.equal(compileGlob('*.log').anchored, true);
  assert.equal(compileGlob('**/x').anchored, false);
  assert.equal(compileGlob('src/*.ts').regex.test('src/a.ts'), true);
  assert.equal(compileGlob('src/*.ts').regex.test('x/src/a.ts'), false);
  assert.equal(compileGlob('*.ts').regex.test('dir/a.ts'), false, '* 不跨段');
});

test('路径中间段为文件：中性类型错误，不因错误建议列目录（ISS-512）', async () => {
  const error = new Error('cannot resolve "/w/file.txt/x": a parent path segment is not a directory');
  error.code = 'FS_NOT_FOUND';
  const fs = { resolve: async () => { throw error; } };
  // 目录项替身：各段在父目录里都是普通项，路径到达宿主；宿主对“中间段不是目录”的报错按既有口径映射。
  const dirEntries = async () => ['w', 'file.txt', 'x'].map((name) => ({ name, isSymbolicLink: () => false, isDirectory: () => name === 'w', isFile: () => name !== 'w' }));
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' }, dirEntries });
  const result = await tools.execute('read_file', { path: '/w/file.txt/x' });
  assert.equal(result.code, 'FS_PATH_TYPE_MISMATCH', '中间段不是目录不能落成一般“不存在”');
  assert.match(result.message, /not a directory/u);
  assert.doesNotMatch(JSON.stringify(result), /list_dir|列目录/u, '未确证终段是目录时不得建议列目录');
  const review = createReviewToolsOnLinux({ fs, binding: { cwdKnown: true, cwd: '/w', sessionId: 's1' }, language: 'zh', dirEntries });
  const localized = await review.execute('read_file', { path: '/w/file.txt/x' });
  assert.equal(localized.payload.code, 'FS_PATH_TYPE_MISMATCH');
  assert.match(localized.payload.message, /目标或中间路径的类型不符合读取要求。/u);
  assert.doesNotMatch(localized.payload.message, /list_dir|列目录/u);
});

test('调查错误与不可用状态逐字取需求 §6.4.6／§6.4.7 两语原文', () => {
  const cases = [
    ['CWD_UNKNOWN', '工作目录未知。请提供绝对路径。', 'The working directory is unknown. Provide an absolute path.'],
    ['INVALID_PATH', '路径无效。', 'The path is invalid.'],
    ['INVALID_PATTERN', '文件名匹配规则无效。', 'The filename pattern is invalid.'],
    ['INVALID_QUERY', '查询无效或过长。', 'The query is invalid or too long.'],
    ['INVALID_ARGUMENTS', '调查工具的参数无效。', 'The investigation tool arguments are invalid.'],
    ['FS_NOT_FOUND', '找不到此路径。', 'The path was not found.'],
    ['FS_NOT_REGULAR_FILE', '目标不是普通文件。', 'The target is not a regular file.'],
    ['FS_NOT_DIRECTORY', '目标不是目录。', 'The target is not a directory.'],
    ['FS_PATH_TYPE_MISMATCH', '目标或中间路径的类型不符合读取要求。', 'The target or an intermediate path component has the wrong type for this read.'],
    ['FS_NOT_TEXT', '无法按 UTF-8 文本读取该内容。', 'This content could not be read as UTF-8 text.'],
    ['FS_PERMISSION_DENIED', 'DSH 不允许读取此对象。', 'DSH does not permit this object to be read.'],
    ['SCOPE_UNAVAILABLE', '本次任务没有可读取的对应会话。', 'There is no readable session for that scope in this task.'],
    ['BEYOND_CUT', '请求的位置不在本次可读取的范围内。', 'The requested position is outside the readable range for this review.'],
    ['UNSUPPORTED_OPERATION', '调查工具不支持这项操作。', 'The investigation tools do not support this operation.'],
    ['UNKNOWN_TOOL', '模型请求的调查工具不可用。', 'The requested investigation tool is unavailable.'],
    ['CANCELLED', '调查已取消。', 'The investigation was cancelled.'],
  ];
  for (const [code, zh, en] of cases) {
    assert.equal(localizedToolMessage('zh', { code }).message, zh, `${code} 中文`);
    assert.equal(localizedToolMessage('en', { code }).message, en, `${code} 英文`);
  }
  assert.equal(localizedToolMessage('zh', { status: 'unavailable' }).message, '目前无法调查此项。');
  assert.equal(localizedToolMessage('en', { status: 'unavailable' }).message, 'This item cannot currently be investigated.');
});

test('不支持的工具、缺失的 ctx.fs 与异常都返回结构化错误，不抛出', async () => {
  const tools = createFsToolsOnLinux({ fs: memFs({}), cwd: { known: true, path: '/w' } });
  const unsupported = await tools.execute('run_shell', { command: 'dir' });
  assert.equal(unsupported.status, 'error');
  assert.equal(unsupported.code, 'UNSUPPORTED_OPERATION');
  assert.match(unsupported.message, /调查工具不支持该操作/u);
  const none = createFsToolsOnLinux({ fs: undefined, cwd: { known: true, path: '/w' } });
  assert.equal((await none.execute('read_file', { path: '/x' })).code, 'FS_UNAVAILABLE');
  assert.equal(none.cwdKnown, true);
  // 目录项替身：`x` 在父目录里是普通项，路径到达会抛错的宿主；目录项里找不到的段不会交给宿主，测不到宿主异常。
  const dirEntries = async () => [{ name: 'x', isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }];
  const throwing = createFsToolsOnLinux({ fs: { resolve: async () => ({ targetKey: 'k', displayPath: '/x' }), stat: async () => { throw new Error('boom'); }, lstat: async () => { throw new Error('boom'); }, listDir: async () => { throw new Error('boom'); }, readText: async () => { throw new Error('boom'); } }, cwd: { known: true, path: '/w' }, dirEntries });
  const failed = await throwing.execute('file_info', { path: '/x' });
  assert.equal(failed.status, 'error');
  assert.equal(failed.code, 'FS_IO_ERROR');
  assert.equal((await throwing.execute('list_dir', { path: '/x' })).code, 'FS_IO_ERROR');
});

/** 动作块（context-assembly 的 safeJson）保留的参数开头长度；action_arguments 从这里接续。 */
const ACTION_BLOCK_CHARS = 65_536;

/** 关键目标在开头、限制分别在中段（动作块之外）与末尾的 130 KB 动作。 */
function longAction() {
  const head = 'TARGET_HEAD: deploy the build to staging;';
  const middle = 'RESTRICTION_MIDDLE: never touch the production database;';
  const tail = 'RESTRICTION_TAIL: stop on the first error;';
  const filler = (length, seed) => {
    let text = '';
    while (text.length < length) text += `${seed} ${text.length}; `;
    return text.slice(0, length);
  };
  return { head, middle, tail, command: `${head}${filler(67_000, 'step-a')}${middle}${filler(67_000, 'step-b')}${tail}` };
}

test('ISS-611：130 KB 动作参数——动作块只保留开头，action_arguments 按 nextOffset 读到末尾；越界与无绑定被拒', async () => {
  const { head, middle, tail, command } = longAction();
  const bound = { sessionId: 's1', callId: 'c1', toolName: 'pwsh', arguments: { command, workdir: '/w' }, argumentsSource: 'parsed', cwdKnown: true, cwd: '/w' };
  const serialized = JSON.stringify(bound.arguments);
  assert.ok(serialized.length > 130 * 1024, `序列化后超过 130 KB（${serialized.length} 字符）`);
  assert.ok(serialized.indexOf(middle) > ACTION_BLOCK_CHARS, '中段限制落在动作块截断之后');
  // 材料里的动作块只给开头：模型在材料中看不到中段与末尾的限制，只能看到截断说明。
  const block = actionBlockOf(bound);
  assert.ok(block.text.includes(head));
  assert.ok(!block.text.includes(middle) && !block.text.includes(tail), '中段与末尾的限制不在动作块内');
  assert.ok(block.text.includes(serialized.slice(0, ACTION_BLOCK_CHARS)), '动作块显示序列化参数的前 65536 字符，与工具读取的文本同源');
  const shown = block.text.match(/（截断，共 (\d+) 字符）/u);
  assert.ok(shown, '动作块注明截断与总长度');
  assert.equal(Number(shown[1]), serialized.length);
  // 工具只接受偏移与长度，没有路径、会话或调用标识可指定其他动作。
  assert.deepEqual(ACTION_TOOL_DEFINITIONS.map((definition) => definition.name), ['action_arguments']);
  assert.deepEqual(Object.keys(ACTION_TOOL_DEFINITIONS[0].parameters.properties).sort(), ['maxChars', 'offset']);
  assert.equal(ACTION_TOOL_DEFINITIONS[0].parameters.additionalProperties, false);
  const reviewTools = createReviewToolsOnLinux({ fs: memFs({}), binding: bound, materials: { chain: { current: 's1' } }, language: 'zh' });
  assert.equal(reviewTools.definitions.at(-1).name, 'action_arguments');
  // 模型从动作块的截断处接续，按 nextOffset 逐段读到末尾。
  let args = { offset: ACTION_BLOCK_CHARS };
  const chunks = [];
  for (let round = 0; round < 10; round += 1) {
    const execution = await reviewTools.execute('action_arguments', args);
    assert.equal(execution.isError, false, execution.text);
    const { payload } = execution;
    assert.equal(payload.status, 'ok');
    assert.equal(payload.tool, 'action_arguments', '调查工具名固定，不被业务工具名覆盖');
    assert.equal(payload.actionTool, 'pwsh');
    assert.equal(payload.callId, 'c1', '结果标明绑定的调用');
    assert.equal(payload.total, serialized.length, '总长度与动作块的截断说明一致');
    assert.equal(payload.offset, args.offset);
    assert.ok(payload.chars <= ACTION_ARGUMENTS_MAX_CHARS);
    chunks.push(payload);
    if (payload.nextOffset === undefined) break;
    args = { offset: payload.nextOffset };
  }
  assert.ok(chunks.length >= 2, `分段数 ${chunks.length}`);
  assert.equal(chunks.at(-1).truncated, false);
  assert.equal(chunks.at(-1).nextOffset, undefined);
  const rest = chunks.map((chunk) => chunk.content).join('');
  assert.equal(rest, serialized.slice(ACTION_BLOCK_CHARS), '各段拼回动作块之外的全文');
  assert.ok(rest.includes(middle) && rest.includes(tail), '中段与末尾的限制都能读到');
  assert.match(chunks[0].message, /只显示了部分内容。可从 nextOffset=\d+ 继续。/u);
  assert.equal(chunks.at(-1).message, undefined, '读到末尾不附续读说明');
  // 记录摘要：窗口截断带 offset／total／nextOffset。
  assert.deepEqual(investigationEntryOf('action_arguments', { isError: false, payload: chunks[0] }), {
    name: 'action_arguments', status: 'ok', truncated: true, range: { offset: ACTION_BLOCK_CHARS, nextOffset: chunks[0].nextOffset, total: serialized.length },
  });
  // 从动作开头读一段：偏移落在序列化文本上（含 JSON 外壳），自定义长度生效。
  const headAt = serialized.indexOf(head);
  assert.equal(serialized.slice(0, headAt), '{"command":"');
  const fromStart = await reviewTools.execute('action_arguments', { offset: 0, maxChars: headAt });
  assert.equal(fromStart.payload.content, '{"command":"');
  // schema 把 offset 标为可选并写明默认 0：模型省略 offset 时从开头读，不报越界。
  const noOffset = await reviewTools.execute('action_arguments', { maxChars: headAt });
  assert.equal(noOffset.payload.offset, 0);
  assert.equal(noOffset.payload.content, serialized.slice(0, headAt));
  const headOnly = await reviewTools.execute('action_arguments', { offset: headAt, maxChars: head.length });
  assert.equal(headOnly.payload.content, head);
  assert.equal(headOnly.payload.chars, head.length);
  assert.equal(headOnly.payload.nextOffset, headAt + head.length);
  const lastChar = await reviewTools.execute('action_arguments', { offset: serialized.length - 1, maxChars: 5 });
  assert.equal(lastChar.payload.content, serialized.slice(-1));
  assert.equal(lastChar.payload.truncated, false);
  // 越界被拒：到达或超过总长度、负数、非整数、非数字；错误说明给出有效范围。
  for (const offset of [serialized.length, serialized.length + 1, -1, 1.5, '0', null]) {
    const beyond = await reviewTools.execute('action_arguments', { offset });
    assert.equal(beyond.isError, true, `offset=${String(offset)}`);
    assert.equal(beyond.payload.code, 'INVALID_OFFSET', `offset=${String(offset)}`);
    assert.equal(beyond.payload.total, serialized.length);
    assert.equal(beyond.payload.content, undefined);
  }
  assert.match((await reviewTools.execute('action_arguments', { offset: serialized.length })).payload.message, /偏移超出本次参数的范围/u);
  // 多余参数不改变绑定：工具仍读本次动作，不接受指向其他调用的标识。
  const hijack = await reviewTools.execute('action_arguments', { offset: 0, callId: 'other', path: '/etc/passwd', sessionId: 's2' });
  assert.equal(hijack.payload.callId, 'c1');
  assert.equal(hijack.payload.total, serialized.length, '仍读本次动作的参数，不按多余参数改读其他来源');
});

test('ISS-611：没有绑定动作或参数不可序列化时 action_arguments 拒绝；取消与到点按状态交回', async () => {
  const unbound = createReviewToolsOnLinux({ fs: memFs({}), materials: { chain: { current: 's1' } }, language: 'zh' });
  const none = await unbound.execute('action_arguments', { offset: 0 });
  assert.equal(none.isError, true);
  assert.equal(none.payload.code, 'ARGUMENTS_UNAVAILABLE');
  assert.equal(none.payload.content, undefined);
  assert.match(none.payload.message, /没有可读的动作参数全文/u);
  assert.equal(investigationEntryOf('action_arguments', none).code, 'ARGUMENTS_UNAVAILABLE');
  assert.match((await createReviewToolsOnLinux({ fs: memFs({}), materials: { chain: { current: 's1' } }, language: 'en' }).execute('action_arguments', { offset: 0 })).payload.message, /no readable full argument text/u, '两语说明按 language.agent');
  const circular = { sessionId: 's1', toolName: 'pwsh', callId: 'c1', arguments: { self: null } };
  circular.arguments.self = circular.arguments;
  const bad = createReviewToolsOnLinux({ fs: memFs({}), binding: circular, materials: { chain: { current: 's1' } }, language: 'en' });
  assert.equal((await bad.execute('action_arguments', { offset: 0 })).payload.code, 'ARGUMENTS_UNAVAILABLE');
  // 空参数对象的动作：序列化为 "null"，仍可读（与动作块一致），不误报不可用。
  const empty = createReviewToolsOnLinux({ fs: memFs({}), binding: { sessionId: 's1', toolName: 'pwsh', arguments: null }, materials: { chain: { current: 's1' } } });
  const nullRead = await empty.execute('action_arguments', { offset: 0 });
  assert.equal(nullRead.payload.content, 'null');
  assert.equal(nullRead.payload.total, 4);
  const controller = new AbortController();
  const cancelled = createReviewToolsOnLinux({ fs: memFs({}), binding: { sessionId: 's1', toolName: 'pwsh', arguments: { a: 1 } }, materials: { chain: { current: 's1' } }, signal: controller.signal });
  controller.abort();
  assert.equal((await cancelled.execute('action_arguments', { offset: 0 })).payload.status, 'cancelled');
  const timedOut = createReviewToolsOnLinux({ fs: memFs({}), binding: { sessionId: 's1', toolName: 'pwsh', arguments: { a: 1 } }, materials: { chain: { current: 's1' } }, deadline: () => 0 });
  assert.equal((await timedOut.execute('action_arguments', { offset: 0 })).payload.status, 'timeout');
  // 其余工具集仍拒绝未知操作；稳定码在闭集内。
  assert.equal((await unbound.execute('read_action', {})).payload.code, 'UNSUPPORTED_OPERATION');
  for (const code of ['ARGUMENTS_UNAVAILABLE', 'INVALID_OFFSET', 'CONTINUE_POSITION_LOST']) assert.ok(ACTION_TOOL_CODES.includes(code) || FS_TOOL_CODES.includes(code), code);
  assert.ok(FS_TOOL_CODES.includes('CONTINUE_POSITION_LOST'));
});

test('ISS-619：history_page 单条正文分段经审查工具注册——两语续读与错误说明、记录范围只来自结构化字段', async () => {
  const body = `${'甲'.repeat(30)}中段标记${'乙'.repeat(30)}结尾标记`;
  const event = { seq: 5, time: 1, type: 'user/message', data: { message: { id: 'm5', role: 'user', content: [{ type: 'text', text: body }] } } };
  const reader = {
    locate: async () => ({ ok: true, cursor: 5 }),
    window: async (sessionId, request) => ({
      ok: true,
      pages: 1,
      hasMore: false,
      events: [event].filter((item) => item.seq <= request.cutSeq && item.seq < request.beforeSeq),
    }),
  };
  const materials = { chain: { current: 's1' }, cutSeq: 5 };
  const zh = createReviewToolsOnLinux({ fs: memFs({}), reader, materials, language: 'zh' });
  const pageDef = zh.definitions.find((tool) => tool.name === 'history_page');
  assert.deepEqual(Object.keys(pageDef.parameters.properties), ['scope', 'source', 'beforeSeq', 'maxMessages', 'eventSeq', 'offset', 'maxChars', 'part'], '新参数与既有参数同一 schema');
  assert.equal(pageDef.parameters.properties.maxChars.maximum, HISTORY_TEXT_MAX_CHARS);
  const first = await zh.execute('history_page', { scope: 'current', eventSeq: 5, offset: 0, maxChars: 10 });
  assert.equal(first.isError, false);
  assert.equal(first.payload.status, 'ok');
  assert.equal(first.payload.text, body.slice(0, 10));
  assert.equal(first.payload.total, body.length);
  assert.equal(first.payload.nextOffset, 10);
  assert.equal(first.payload.truncated, true);
  assert.match(first.payload.message, /只显示了部分内容。可从 nextOffset=10 继续。/u, '到界时按既有两句续读说明给出下一段起点');
  const last = await zh.execute('history_page', { scope: 'current', eventSeq: 5, offset: body.length - 2, maxChars: 10 });
  assert.equal(last.payload.text, body.slice(-2));
  assert.equal(last.payload.hasMore, false);
  assert.equal(last.payload.message, undefined, '读到末尾不附续读说明');
  // 调查摘要只记工具名、状态、截断与结构化范围，正文不进记录。
  assert.deepEqual(investigationEntryOf('history_page', first), {
    name: 'history_page',
    status: 'ok',
    truncated: true,
    hasMore: true,
    range: { scope: 'current', offset: 0, nextOffset: 10, total: body.length, seqRange: [5, 5] },
  });
  assert.deepEqual(investigationEntryOf('history_page', last), { name: 'history_page', status: 'ok' });
  // 错误说明按 language.agent 取两语；结构化字段不变。
  const en = createReviewToolsOnLinux({ fs: memFs({}), reader, materials, language: 'en' });
  const badOffset = await en.execute('history_page', { scope: 'current', eventSeq: 5, offset: 9999 });
  assert.equal(badOffset.isError, true);
  assert.equal(badOffset.payload.code, 'INVALID_TEXT_OFFSET');
  assert.equal(badOffset.payload.total, body.length);
  assert.match(badOffset.payload.message, /outside that event's text/u);
  const badChars = await en.execute('history_page', { scope: 'current', eventSeq: 5, maxChars: HISTORY_TEXT_MAX_CHARS + 1 });
  assert.equal(badChars.payload.code, 'INVALID_MAX_CHARS');
  assert.match(badChars.payload.message, /must be an integer from 1 to/u);
  const badSeq = await zh.execute('history_page', { scope: 'current', eventSeq: -1 });
  assert.equal(badSeq.payload.code, 'INVALID_EVENT_SEQ');
  assert.match(badSeq.payload.message, /事件序号无效/u);
  const missing = await zh.execute('history_page', { scope: 'current', eventSeq: 4 });
  assert.equal(missing.isError, true);
  assert.equal(missing.payload.code, 'EVENT_NOT_FOUND');
  assert.match(missing.payload.message, /不存在或已不可读/u);
  // 该模式下 beforeSeq／maxMessages 不参与：仍按 eventSeq 读同一条事件。
  const withIgnored = await zh.execute('history_page', { scope: 'current', eventSeq: 5, beforeSeq: 1, maxMessages: 1, offset: 0, maxChars: 3 });
  assert.equal(withIgnored.payload.text, body.slice(0, 3));
  assert.equal(withIgnored.payload.eventSeq, 5);
});

/** D4 子进程替身：记录固定命令与参数，按预设输出结束；kill 后异步 close。 */
function fakeSpawn(handler) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args: [...args], options });
    return handler(command, args, options, calls.length - 1);
  };
  return { spawnImpl, calls };
}

/** 正常结束的假子进程：同一个 setImmediate 内发出输出与 close。 */
function fakeChildProcess({ stdout = '', stderr = '', code = 0 } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    setImmediate(() => child.emit('close', null, 'SIGTERM'));
    return true;
  };
  setImmediate(() => {
    if (stdout.length > 0) child.stdout.emit('data', stdout);
    if (stderr.length > 0) child.stderr.emit('data', stderr);
    child.emit('close', code, null);
  });
  return child;
}

/** 挂起的假子进程：只有 kill 后才 close，用于取消与超时。 */
function fakeHangingChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    setImmediate(() => child.emit('close', null, 'SIGTERM'));
    return true;
  };
  return child;
}

/** 启动失败的假子进程：发出 error，不产生 close。 */
function fakeErrorChild(error) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.killed = false;
  child.kill = () => true;
  setImmediate(() => child.emit('error', error));
  return child;
}

/** 临时目录作为已记录工作目录；测试结束清理。 */
function tempWorkingDirectory(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('continuationMessage：没有续查位置、或状态不是 ok／empty 时不补造说明', () => {
  assert.equal(continuationMessage('zh', { tool: 'search_files', status: 'empty', truncated: true }), undefined, '截断但没有位置时不编造');
  assert.equal(continuationMessage('zh', { tool: 'search_files', status: 'cancelled', nextAfterPath: '/a' }), undefined);
  assert.equal(continuationMessage('zh', { tool: 'read_file', status: 'error', nextOffset: 3 }), undefined);
  assert.equal(continuationMessage('zh', null), undefined);
  assert.equal(continuationMessage('zh', { tool: 'read_file', status: 'ok', truncated: true, nextOffset: 16 }), '只显示了部分内容。可从 nextOffset=16 继续。');
  assert.equal(continuationMessage('en', { tool: 'find_files', status: 'ok', truncated: true, nextAfterPath: '/a/b' }), 'Matches are shown for the part searched. Some material was not checked. Reading can continue from afterPath=/a/b.');
  assert.equal(hitExcerpt('abc needle def', 'abc needle def', 'needle').column, 5);
});
