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
import { HISTORY_TEXT_MAX_CHARS } from '../lib/core/history-tools.js';
import { actionBlockOf } from '../lib/core/context-assembly.js';
import { memFs, BINARY, realFs } from './helpers/core-fs.mjs';

const bigText = (lines) => Array.from({ length: lines }, (_, index) => `line ${index + 1}: ${'x'.repeat(60)}`).join('\n');

test('文件工具闭集：只有五个读取工具；进程／Git 视图另在调查工具集中按白名单注册', () => {
  assert.deepEqual(FS_TOOL_DEFINITIONS.map((tool) => tool.name), ['read_file', 'file_info', 'list_dir', 'search_files', 'find_files']);
  for (const tool of FS_TOOL_DEFINITIONS) {
    assert.equal(tool.parameters.additionalProperties, false, tool.name);
    for (const key of Object.keys(tool.parameters.properties)) assert.ok(!/write|delete|exec|shell|command|network|url/iu.test(key), `${tool.name}.${key}`);
  }
  const tools = createFsTools({ fs: memFs({}), cwd: { known: false } });
  assert.equal(Object.keys(tools).sort().join(','), 'cwdKnown,execute,state,tools');
  assert.equal(Object.keys(tools.tools).length, 5);
});

test('read_file：小文件整读；大文件按字节窗口截断并给 nextOffset；二进制、目录、不存在、越权分别返回状态', async () => {
  const large = bigText(3000);
  const fs = memFs({ '/w/small.txt': 'hello\nworld', '/w/large.txt': large, '/w/bin.dat': BINARY, '/w/dir': { dir: true }, '/secret.txt': 'top secret' }, { denied: ['/secret.txt'] });
  const tools = createFsTools({ fs, cwd: { known: true, path: '/w' } });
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
  const zhTools = createFsTools({ fs: utf8, cwd: { known: true, path: '/w' } });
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
  const tools = createFsTools({ fs: memFs({ '/abs/a.txt': 'a' }), cwd: { known: false } });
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
  const tools = createFsTools({ fs, cwd: { known: true, path: '/w' } });
  const file = await tools.execute('file_info', { path: 'f.txt' });
  assert.equal(file.status, 'ok');
  assert.equal(file.type, 'file');
  assert.equal(file.size, 3);
  assert.equal(file.modifiedAt, null, '宿主 fs 接口不提供修改时间');
  assert.match(file.note, /不提供修改时间/u);
  const link = await tools.execute('file_info', { path: 'link' });
  assert.equal(link.symlink, true);
  assert.equal(link.resolved.type, 'directory');
  const missing = await tools.execute('file_info', { path: 'missing' });
  assert.equal(missing.status, 'error');
  assert.equal(missing.code, 'FS_NOT_FOUND');
});

test('list_dir：稳定名称顺序、默认 200 项上限并标 truncated；不是目录返回状态', async () => {
  const files = { '/w/dir': { dir: true } };
  for (let index = 0; index < 205; index += 1) files[`/w/dir/f${String(index).padStart(3, '0')}`] = 'x';
  files['/w/file.txt'] = 'x';
  const tools = createFsTools({ fs: memFs(files), cwd: { known: true, path: '/w' } });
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
  const tools = createFsTools({ fs, cwd: { known: true, path: '/w' } });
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
  const reviewTools = createReviewTools({ fs, binding: { sessionId: 's1', cwdKnown: true, cwd: '/w' }, materials: { chain: { current: 's1' } }, language: 'zh' });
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
  const tools = createFsTools({ fs, cwd: { known: true, path: '/w' } });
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
  const cycle = await tools.execute('search_files', { path: 'loop', query: 'NEEDLE' });
  assert.equal(cycle.status, 'empty', '不跟随符号链接目录：环内文件不被扫描');
  assert.equal(cycle.symlinkDirsSkipped, 1);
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
  const tools = createFsTools({ fs, cwd: { known: true, path: dir } });
  // 501 个文件全部不含 needle：扫描 500 个后达到 maxFiles，无命中但扫描不完整。
  const found = await tools.execute('search_files', { path: '.', query: 'needle' });
  assert.equal(found.status, 'empty');
  assert.equal(found.truncated, true, '无命中但扫描被上限截断时必须为 true');
  assert.equal(found.files, 500);
  assert.equal(found.bytes, 500);
  // 摘要直接取工具载荷：empty 也要带截断与范围，不能只写 name/status。
  const reviewTools = createReviewTools({
    fs,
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
  const tools = createFsTools({ fs, cwd: { known: true, path: '/w' } });
  const empty = await tools.execute('find_files', { path: 'bulk', pattern: '*.nope' });
  assert.equal(empty.status, 'empty');
  assert.equal(empty.truncated, true, '无匹配但遍历达到 maxEntries 时 empty 也标截断');
  const reviewTools = createReviewTools({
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
  const tools = createFsTools({ fs, cwd: { known: true, path: '/w' }, signal: controller.signal });
  controller.abort();
  const cancelled = await tools.execute('search_files', { path: 'dir', query: 'needle' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.code, 'CANCELLED');
  const readsAfterCancel = fs.calls.readText;
  assert.equal((await tools.execute('find_files', { path: 'dir', pattern: '*.txt' })).status, 'cancelled');
  assert.equal(fs.calls.readText, readsAfterCancel);
  let clock = 0;
  const deadlineTools = createFsTools({ fs: memFs(files), cwd: { known: true, path: '/w' }, deadline: () => (clock >= 1 ? -1 : 1000) });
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
  const tools = createFsTools({ fs, cwd: { known: true, path: dir } });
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

test('ISS-610：同词搜索首批末尾——命中上限停下给出文件与行，续查命中同一文件后面的匹配；长行中段的关键文字留在摘录内', async () => {
  const tail = 'needle deep inside a long line';
  const files = {
    '/w/dir': { dir: true },
    '/w/dir/a.txt': 'needle one\nneedle two\nnothing\nneedle three\n',
    '/w/dir/b.txt': `${'x'.repeat(4000)}${tail}${'y'.repeat(1000)}\n`,
  };
  const tools = createFsTools({ fs: memFs(files), cwd: { known: true, path: '/w' } });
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
  const tools = createFsTools({ fs: memFs(files), cwd: { known: true, path: '/w' } });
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
    const reviewTools = createReviewTools({ fs, binding: { sessionId: 's1', cwdKnown: true, cwd: '/w' }, materials: { chain: { current: 's1' } }, language });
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
  const fs = { ...base, listDir: async (target) => { if (target.displayPath === '/w/src/denied') { const error = new Error('EACCES'); error.code = 'FS_EACCES'; throw error; } return base.listDir(target); } };
  const tools = createFsTools({ fs, cwd: { known: true, path: '/w' } });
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
  const tools = createFsTools({ fs: memFs(files), cwd: { known: true, path: '/w' } });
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
  const tools = createFsTools({ fs, cwd: { known: true, path: '/w' } });
  const result = await tools.execute('read_file', { path: '/w/file.txt/x' });
  assert.equal(result.code, 'FS_PATH_TYPE_MISMATCH', '中间段不是目录不能落成一般“不存在”');
  assert.match(result.message, /not a directory/u);
  assert.doesNotMatch(JSON.stringify(result), /list_dir|列目录/u, '未确证终段是目录时不得建议列目录');
  const review = createReviewTools({ fs, binding: { cwdKnown: true, cwd: '/w', sessionId: 's1' }, language: 'zh' });
  const localized = await review.execute('read_file', { path: '/w/file.txt/x' });
  assert.equal(localized.payload.code, 'FS_PATH_TYPE_MISMATCH');
  assert.match(localized.payload.message, /路径类型不符/u);
  assert.doesNotMatch(localized.payload.message, /list_dir|列目录/u);
});

test('不支持的工具、缺失的 ctx.fs 与异常都返回结构化错误，不抛出', async () => {
  const tools = createFsTools({ fs: memFs({}), cwd: { known: true, path: '/w' } });
  const unsupported = await tools.execute('run_shell', { command: 'dir' });
  assert.equal(unsupported.status, 'error');
  assert.equal(unsupported.code, 'UNSUPPORTED_OPERATION');
  assert.match(unsupported.message, /调查工具不支持该操作/u);
  const none = createFsTools({ fs: undefined, cwd: { known: true, path: '/w' } });
  assert.equal((await none.execute('read_file', { path: '/x' })).code, 'FS_UNAVAILABLE');
  assert.equal(none.cwdKnown, true);
  const throwing = createFsTools({ fs: { resolve: async () => ({ targetKey: 'k', displayPath: '/x' }), stat: async () => { throw new Error('boom'); }, lstat: async () => { throw new Error('boom'); }, listDir: async () => { throw new Error('boom'); }, readText: async () => { throw new Error('boom'); } }, cwd: { known: true, path: '/w' } });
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
  const reviewTools = createReviewTools({ fs: memFs({}), binding: bound, materials: { chain: { current: 's1' } }, language: 'zh' });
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
  const unbound = createReviewTools({ fs: memFs({}), materials: { chain: { current: 's1' } }, language: 'zh' });
  const none = await unbound.execute('action_arguments', { offset: 0 });
  assert.equal(none.isError, true);
  assert.equal(none.payload.code, 'ARGUMENTS_UNAVAILABLE');
  assert.equal(none.payload.content, undefined);
  assert.match(none.payload.message, /没有可读的动作参数全文/u);
  assert.equal(investigationEntryOf('action_arguments', none).code, 'ARGUMENTS_UNAVAILABLE');
  assert.match((await createReviewTools({ fs: memFs({}), materials: { chain: { current: 's1' } }, language: 'en' }).execute('action_arguments', { offset: 0 })).payload.message, /no readable full argument text/u, '两语说明按 language.agent');
  const circular = { sessionId: 's1', toolName: 'pwsh', callId: 'c1', arguments: { self: null } };
  circular.arguments.self = circular.arguments;
  const bad = createReviewTools({ fs: memFs({}), binding: circular, materials: { chain: { current: 's1' } }, language: 'en' });
  assert.equal((await bad.execute('action_arguments', { offset: 0 })).payload.code, 'ARGUMENTS_UNAVAILABLE');
  // 空参数对象的动作：序列化为 "null"，仍可读（与动作块一致），不误报不可用。
  const empty = createReviewTools({ fs: memFs({}), binding: { sessionId: 's1', toolName: 'pwsh', arguments: null }, materials: { chain: { current: 's1' } } });
  const nullRead = await empty.execute('action_arguments', { offset: 0 });
  assert.equal(nullRead.payload.content, 'null');
  assert.equal(nullRead.payload.total, 4);
  const controller = new AbortController();
  const cancelled = createReviewTools({ fs: memFs({}), binding: { sessionId: 's1', toolName: 'pwsh', arguments: { a: 1 } }, materials: { chain: { current: 's1' } }, signal: controller.signal });
  controller.abort();
  assert.equal((await cancelled.execute('action_arguments', { offset: 0 })).payload.status, 'cancelled');
  const timedOut = createReviewTools({ fs: memFs({}), binding: { sessionId: 's1', toolName: 'pwsh', arguments: { a: 1 } }, materials: { chain: { current: 's1' } }, deadline: () => 0 });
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
  const zh = createReviewTools({ fs: memFs({}), reader, materials, language: 'zh' });
  const pageDef = zh.definitions.find((tool) => tool.name === 'history_page');
  assert.deepEqual(Object.keys(pageDef.parameters.properties), ['scope', 'beforeSeq', 'maxMessages', 'eventSeq', 'offset', 'maxChars'], '新参数与既有参数同一 schema');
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
  const en = createReviewTools({ fs: memFs({}), reader, materials, language: 'en' });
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

test('D4 工具闭集：process_list／git_query 在既有调查工具集中，参数白名单且未知参数被拒', async () => {
  assert.deepEqual(LOCAL_STATE_TOOL_DEFINITIONS.map((tool) => tool.name), ['process_list', 'git_query']);
  for (const tool of LOCAL_STATE_TOOL_DEFINITIONS) {
    assert.equal(tool.parameters.additionalProperties, false, tool.name);
    assert.equal(typeof tool.description, 'string');
    assert.equal(typeof tool.descriptionZh, 'string');
  }
  assert.deepEqual(Object.keys(LOCAL_STATE_TOOL_DEFINITIONS[0].parameters.properties).sort(), ['includeCommandLine', 'match', 'pid']);
  assert.deepEqual(Object.keys(LOCAL_STATE_TOOL_DEFINITIONS[1].parameters.properties).sort(), ['pathspec', 'query']);
  // 两语说明钉住安全边界：默认不出正文、显式请求的用途；status 限目录、log 全仓。
  const processDefinition = LOCAL_STATE_TOOL_DEFINITIONS[0];
  assert.ok(processDefinition.description.includes('the command-line text itself is not returned by default'), '英文说明写明默认不返回正文');
  assert.match(processDefinition.description, /includeCommandLine/u);
  assert.match(processDefinition.description, /recovery point is still used by the training process/u, '英文说明写明显式请求的用途');
  assert.ok(processDefinition.descriptionZh.includes('默认不返回命令行正文'), '中文说明写明默认不返回正文');
  assert.match(processDefinition.descriptionZh, /恢复点是否仍被训练进程使用/u, '中文说明写明显式请求的用途');
  assert.match(processDefinition.parameters.properties.includeCommandLine.description, /Only with pid/u);
  assert.match(processDefinition.parameters.properties.includeCommandLine.descriptionZh, /仅与 pid 一起使用/u);
  const gitDefinition = LOCAL_STATE_TOOL_DEFINITIONS[1];
  assert.ok(gitDefinition.description.includes('status (git status --porcelain=v1 -z -- ., changes under the recorded working directory only)'), '英文说明写明 status 限已记录工作目录');
  assert.ok(gitDefinition.description.includes('log (the latest commit of the whole repository)'), '英文说明写明 log 是全仓最近提交');
  assert.ok(gitDefinition.descriptionZh.includes('status（git status --porcelain=v1 -z -- .，只含已记录工作目录内的变更）'), '中文说明写明 status 限已记录工作目录');
  assert.ok(gitDefinition.descriptionZh.includes('log（整个仓库的最近一次提交）'), '中文说明写明 log 是全仓最近提交');
  const reviewTools = createReviewTools({ fs: memFs({}), language: 'zh' });
  assert.deepEqual(reviewTools.definitions.map((tool) => tool.name), [
    'read_file', 'file_info', 'list_dir', 'search_files', 'find_files',
    'process_list', 'git_query', 'history_search', 'history_page', 'action_arguments',
  ], '既有调查工具集新增两个入口，动作参数读取仍在末位');
  const unknownProcess = await reviewTools.execute('process_list', { command: 'taskkill /PID 1' });
  assert.equal(unknownProcess.isError, true);
  assert.equal(unknownProcess.payload.code, 'INVALID_ARGUMENTS');
  assert.match(unknownProcess.payload.message, /未知参数/u);
  const unknownGit = await reviewTools.execute('git_query', { query: 'status', command: 'git commit' });
  assert.equal(unknownGit.payload.code, 'INVALID_ARGUMENTS');
  assert.match(unknownGit.payload.message, /未知参数/u);
  // 稳定码的两语说明：工具说明之外的错误回喂也按 language.agent 取文，结构化字段不变。
  const unsupported = await reviewTools.execute('git_query', { query: 'commit' });
  assert.equal(unsupported.isError, true);
  assert.equal(unsupported.payload.code, 'UNSUPPORTED_QUERY');
  assert.match(unsupported.payload.message, /只支持 status、rev-parse、ls-files、log/u);
  const enTools = createReviewTools({ fs: memFs({}), language: 'en' });
  assert.match((await enTools.execute('git_query', { query: 'commit' })).payload.message, /Only the four read-only Git queries/u);
  assert.match((await enTools.execute('process_list', { command: 'x' })).payload.message, /unknown argument/u);
  const noCwd = await enTools.execute('git_query', { query: 'status' });
  assert.equal(noCwd.payload.code, 'GIT_CWD_UNKNOWN');
  assert.match(noCwd.payload.message, /no verified working directory/u);
  for (const code of LOCAL_STATE_TOOL_CODES) assert.ok(typeof code === 'string' && code.length > 0);
});

test('D4 process_list：pid 与名称／路径匹配、默认不返回命令行正文、显式请求才返回并截断；无匹配不证明不存在', async () => {
  const commandLine = 'python train.py --resume checkpoint.pt';
  const output = [
    { pid: 4242, name: 'python.exe', executablePath: 'C:/env/python.exe', startedAt: '2026-12-01T03:05:54.0000000+08:00', commandLineReadable: true, commandLine },
    { pid: 7, name: 'node.exe', executablePath: 'C:/node/node.exe', startedAt: '2026-12-01T03:01:00.0000000+08:00', commandLineReadable: false, commandLine: null },
  ].map((entry) => JSON.stringify(entry)).join('\n');
  const { spawnImpl, calls } = fakeSpawn(() => fakeChildProcess({ stdout: output }));
  const tools = createLocalStateTools({ platform: 'win32', spawnImpl });
  const byPid = await tools.execute('process_list', { pid: 4242 });
  assert.equal(byPid.status, 'ok');
  assert.equal(byPid.scanned, 2);
  assert.equal(byPid.entries.length, 1);
  assert.deepEqual(byPid.entries[0], {
    pid: 4242,
    name: 'python.exe',
    executablePath: 'C:/env/python.exe',
    startedAt: '2026-12-01T03:05:54.0000000+08:00',
    commandLineReadable: true,
  }, '默认只返回 pid、名称、映像路径、启动时间与命令行是否可读');
  assert.doesNotMatch(JSON.stringify(byPid), /checkpoint\.pt/u, '默认结果的序列化文本里也没有命令行正文');
  assert.equal(Object.hasOwn(byPid.entries[0], 'commandLineTruncated'), false, '默认结果也不带截断标记');
  const requested = await tools.execute('process_list', { pid: 4242, includeCommandLine: true });
  assert.equal(requested.entries[0].commandLine, commandLine, '显式请求时返回该进程的命令行正文');
  assert.equal(requested.entries[0].commandLineTruncated, undefined);
  const unreadable = await tools.execute('process_list', { pid: 7 });
  assert.equal(unreadable.entries[0].commandLineReadable, false);
  assert.equal(Object.hasOwn(unreadable.entries[0], 'commandLine'), false, '不可读时默认也不返回正文');
  const unreadableRequested = await tools.execute('process_list', { pid: 7, includeCommandLine: true });
  assert.equal(unreadableRequested.entries[0].commandLineReadable, false);
  assert.equal(unreadableRequested.entries[0].commandLine, null, '不可读时显式请求得到 null，不伪造正文');
  assert.equal(calls[0].command, 'powershell.exe');
  assert.equal(calls[0].options.shell, false, '不经 shell');
  assert.equal(calls[0].options.windowsHide, true);
  assert.ok(calls[0].args.includes('-NoProfile'));
  assert.ok(calls[0].args.includes('-NonInteractive'));
  assert.match(calls[0].args.at(-1), /Get-CimInstance Win32_Process/u, '只使用固定的进程查询脚本');
  assert.doesNotMatch(calls[0].args.join(' '), /Stop-Process|taskkill|Suspend|Debug-Process/u, '没有结束、挂起或注入入口');
  const byName = await tools.execute('process_list', { match: 'python' });
  assert.deepEqual(byName.entries.map((entry) => entry.pid), [4242]);
  assert.equal(Object.hasOwn(byName.entries[0], 'commandLine'), false, '按名称匹配默认同样不带正文');
  const byPath = await tools.execute('process_list', { match: 'c:/env' });
  assert.deepEqual(byPath.entries.map((entry) => entry.pid), [4242]);
  const absent = await tools.execute('process_list', { match: 'definitely-absent' });
  assert.equal(absent.status, 'empty');
  assert.match(absent.note, /不证明/u);
  // 注入形参只作为匹配文本，不进入命令参数，也不被执行。
  const injected = await tools.execute('process_list', { match: '; rm -rf /' });
  assert.equal(injected.status, 'empty');
  assert.equal(calls.length, 8);
  assert.doesNotMatch(calls.at(-1).args.join('\n'), /rm -rf/u, '匹配文本不拼接进命令');
  assert.equal(calls.at(-1).options.shell, false);
  // 用 match 一次取出多个进程的正文会超出核对单个恢复点的需要：显式请求只接受 pid。
  const massRequest = await tools.execute('process_list', { match: 'python', includeCommandLine: true });
  assert.equal(massRequest.status, 'error');
  assert.equal(massRequest.code, 'INVALID_ARGUMENTS');
  assert.match(massRequest.message, /只能与 pid 一起使用/u);
  const badFlag = await tools.execute('process_list', { pid: 4242, includeCommandLine: 'yes' });
  assert.equal(badFlag.code, 'INVALID_ARGUMENTS');
  assert.equal(calls.length, 8, '越界的显式请求在启动子进程之前拒绝');
  // 超过上限的命令行只在显式请求时截断并标 commandLineTruncated。
  const longLine = `node train.js ${'x'.repeat(PROCESS_MAX_COMMAND_LINE_CHARS + 500)}`;
  const longOutput = JSON.stringify({ pid: 99, name: 'node.exe', executablePath: 'C:/node/node.exe', startedAt: null, commandLineReadable: true, commandLine: longLine });
  const longTools = createLocalStateTools({ platform: 'win32', spawnImpl: fakeSpawn(() => fakeChildProcess({ stdout: longOutput })).spawnImpl });
  const longDefault = await longTools.execute('process_list', { pid: 99 });
  assert.equal(Object.hasOwn(longDefault.entries[0], 'commandLine'), false, '默认不返回正文，也不返回截断标记');
  const longRequested = await longTools.execute('process_list', { pid: 99, includeCommandLine: true });
  assert.equal(longRequested.entries[0].commandLine.length, PROCESS_MAX_COMMAND_LINE_CHARS);
  assert.equal(longRequested.entries[0].commandLineTruncated, true);
  assert.ok(longRequested.entries[0].commandLine.startsWith('node train.js '));
});

test('D4 process_list：POSIX 使用 ps；权限不足、命令不存在与其他失败分别返回稳定码', async () => {
  const psOutput = '  123 Mon Dec  1 03:05:54 2026 /usr/bin/python3 train.py\n  456 Mon Dec  1 03:05:55 2026 [kworker/0:1]\n';
  const posix = fakeSpawn(() => fakeChildProcess({ stdout: psOutput }));
  const posixTools = createLocalStateTools({ platform: 'linux', spawnImpl: posix.spawnImpl });
  const listed = await posixTools.execute('process_list', { match: 'python' });
  assert.equal(listed.status, 'ok');
  assert.equal(listed.entries[0].pid, 123);
  assert.equal(listed.entries[0].name, 'python3');
  assert.equal(listed.entries[0].executablePath, '/usr/bin/python3');
  assert.equal(Object.hasOwn(listed.entries[0], 'commandLine'), false, 'POSIX 默认同样不返回命令行正文');
  assert.equal(posix.calls[0].command, 'ps');
  assert.deepEqual(posix.calls[0].args, ['-axo', 'pid=,lstart=,args=']);
  const denied = createLocalStateTools({ platform: 'win32', spawnImpl: fakeSpawn(() => fakeChildProcess({ stderr: 'Get-CimInstance : 拒绝访问 ', code: 1 })).spawnImpl });
  const deniedResult = await denied.execute('process_list', { pid: 1 });
  assert.equal(deniedResult.status, 'error');
  assert.equal(deniedResult.code, 'PROCESS_PERMISSION_DENIED');
  const missing = createLocalStateTools({ platform: 'win32', spawnImpl: fakeSpawn(() => fakeErrorChild(Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' }))).spawnImpl });
  const missingResult = await missing.execute('process_list', { pid: 1 });
  assert.equal(missingResult.code, 'PROCESS_QUERY_UNAVAILABLE');
  assert.equal(missingResult.reason, 'command-not-found');
  const blocked = createLocalStateTools({ platform: 'win32', spawnImpl: fakeSpawn(() => fakeErrorChild(Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }))).spawnImpl });
  const blockedResult = await blocked.execute('process_list', { pid: 1 });
  assert.equal(blockedResult.code, 'PROCESS_PERMISSION_DENIED', '宿主拒绝启动时按权限不足报告，不冒充无匹配');
  assert.equal(blockedResult.reason, 'spawn-denied');
  const failed = createLocalStateTools({ platform: 'win32', spawnImpl: fakeSpawn(() => fakeChildProcess({ stderr: 'query failed', code: 5 })).spawnImpl });
  const failedResult = await failed.execute('process_list', { pid: 1 });
  assert.equal(failedResult.code, 'PROCESS_QUERY_FAILED');
  assert.equal(failedResult.exitCode, 5);
  for (const args of [{}, { pid: 1, match: 'x' }, { pid: -1 }, { pid: 1.5 }, { pid: '1' }, { match: '' }, { match: 'x'.repeat(257) }]) {
    const result = await createLocalStateTools({ platform: 'win32' }).execute('process_list', args);
    assert.equal(result.code, 'INVALID_ARGUMENTS', JSON.stringify(args));
  }
});

test('D4 git_query：四种固定只读查询、仓库内相对路径、固定参数与环境；不访问远端也不写仓库', async (t) => {
  const cwd = tempWorkingDirectory(t, 'afm-d4-git-');
  const previousGitDir = process.env.GIT_DIR;
  const previousGitWorkTree = process.env.GIT_WORK_TREE;
  process.env.GIT_DIR = join(cwd, 'elsewhere', '.git');
  process.env.GIT_WORK_TREE = join(cwd, 'elsewhere');
  t.after(() => {
    if (previousGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previousGitDir;
    if (previousGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = previousGitWorkTree;
  });
  const responses = {
    status: ' M src/a.js\0R  new.js\0old.js\0?? b.txt\0',
    'ls-files': '100644 abc123 0\tsrc/a.js\n100755 def456 0\tbin/x\n',
    log: ['abc123', '1700000000', 'subject text'].join('\0'),
  };
  const { spawnImpl, calls } = fakeSpawn((command, args) => {
    if (args.includes('status')) return fakeChildProcess({ stdout: responses.status });
    if (args.includes('ls-files')) return fakeChildProcess({ stdout: responses['ls-files'] });
    if (args.includes('log')) return fakeChildProcess({ stdout: responses.log });
    if (args.includes('--show-toplevel')) return fakeChildProcess({ stdout: `${cwd}\n` });
    if (args.includes('--verify')) return fakeChildProcess({ stdout: 'abc123\n' });
    return fakeChildProcess({ stderr: 'unexpected', code: 1 });
  });
  const tools = createLocalStateTools({ platform: 'linux', cwd: { known: true, path: cwd }, spawnImpl });
  const status = await tools.execute('git_query', { query: 'status' });
  assert.equal(status.status, 'ok');
  assert.equal(status.total, 3);
  assert.deepEqual(status.entries[0], { status: ' M', path: 'src/a.js' });
  assert.deepEqual(status.entries[1], { status: 'R ', path: 'new.js', originalPath: 'old.js' });
  assert.deepEqual(status.entries[2], { status: '??', path: 'b.txt' });
  assert.deepEqual(calls.find((call) => call.args.includes('status')).args.slice(-2), ['--', '.'], 'status 以固定 pathspec . 限定在已记录工作目录');
  const index = await tools.execute('git_query', { query: 'ls-files', pathspec: 'src/a.js' });
  assert.equal(index.status, 'ok');
  assert.deepEqual(index.entries[0], { mode: '100644', objectId: 'abc123', stage: 0, path: 'src/a.js' });
  const rev = await tools.execute('git_query', { query: 'rev-parse' });
  assert.equal(rev.status, 'ok');
  assert.equal(rev.root, cwd);
  assert.equal(rev.head, 'abc123');
  assert.equal(rev.headReadable, true);
  const log = await tools.execute('git_query', { query: 'log' });
  assert.equal(log.status, 'ok');
  assert.equal(log.entries[0].commit, 'abc123');
  assert.equal(log.entries[0].subject, 'subject text');
  assert.equal(log.entries[0].committedAt, '2023-11-14T22:13:20.000Z');
  assert.deepEqual(calls.find((call) => call.args.includes('log')).args.slice(3), ['log', '-1', '--format=%H%x00%ct%x00%s'], 'log 不加 pathspec：最近提交是全仓元数据，说明里写明');
  for (const call of calls) {
    assert.equal(call.command, 'git');
    assert.deepEqual(call.args.slice(0, 3), ['-c', 'core.fsmonitor=false', '--no-optional-locks'], '固定只读参数');
    assert.equal(call.options.shell, false, '不经 shell');
    assert.equal(call.options.cwd, cwd, '只在已记录工作目录内运行');
    assert.equal(call.options.env.GIT_TERMINAL_PROMPT, '0', '不提示凭据');
    assert.equal(call.options.env.GIT_OPTIONAL_LOCKS, '0', '不做可选锁写入');
    assert.equal(call.options.env.GIT_DIR, undefined, '不继承可把仓库指向别处的 GIT_DIR');
    assert.equal(call.options.env.GIT_WORK_TREE, undefined, '不继承可把工作树指向别处的 GIT_WORK_TREE');
    assert.doesNotMatch(call.args.join(' '), /remote|fetch|push|clone|pull/iu, '没有远端或网络子命令');
  }
  assert.deepEqual(calls.find((call) => call.args.includes('ls-files')).args.slice(-2), ['--', 'src/a.js'], 'pathspec 在 -- 之后');
});

test('D4 git_query：非仓库、未知查询、写子命令、未知参数与越界路径都稳定拒绝且不启动命令', async (t) => {
  const cwd = tempWorkingDirectory(t, 'afm-d4-git-reject-');
  const { spawnImpl, calls } = fakeSpawn((command, args) => {
    if (args.includes('status')) return fakeChildProcess({ stderr: 'fatal: not a git repository (or any of the parent directories): .git', code: 128 });
    if (args.includes('--show-toplevel')) return fakeChildProcess({ stderr: 'fatal: not a git repository (or any of the parent directories): .git', code: 128 });
    return fakeChildProcess({ stdout: '' });
  });
  const tools = createLocalStateTools({ platform: 'linux', cwd: { known: true, path: cwd }, spawnImpl });
  for (const query of ['commit', 'push', 'fetch', 'remote', 'reset']) {
    const result = await tools.execute('git_query', { query });
    assert.equal(result.status, 'error', query);
    assert.equal(result.code, 'UNSUPPORTED_QUERY', query);
  }
  assert.equal(calls.length, 0, '未知子命令没有启动 git');
  const unknown = await tools.execute('git_query', { query: 'status', command: 'git commit' });
  assert.equal(unknown.code, 'INVALID_ARGUMENTS');
  assert.equal((await tools.execute('git_query', { query: 'status', pathspec: 'x' })).code, 'INVALID_ARGUMENTS');
  assert.equal(calls.length, 0);
  for (const pathspec of ['/etc/passwd', 'C:\\Windows\\win.ini', '../outside', 'a/../../b', '-n', ':(top)', 'a\nb']) {
    const result = await tools.execute('git_query', { query: 'ls-files', pathspec });
    assert.equal(result.status, 'error', pathspec);
    assert.equal(result.code, 'INVALID_REPOSITORY_PATH', pathspec);
  }
  assert.equal(calls.length, 0, '无效路径没有启动 git');
  const injectedPath = '$(touch pwned)';
  const injected = await tools.execute('git_query', { query: 'ls-files', pathspec: injectedPath });
  assert.equal(injected.status, 'empty');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(-2), ['--', injectedPath], '注入形参只作为一个路径参数，不经过 shell');
  assert.equal(calls[0].options.shell, false);
  const notRepo = await tools.execute('git_query', { query: 'status' });
  assert.equal(notRepo.code, 'GIT_NOT_REPOSITORY');
  assert.equal(calls.length, 2);
  const unavailable = createLocalStateTools({ platform: 'linux', cwd: { known: true, path: cwd }, spawnImpl: fakeSpawn(() => fakeErrorChild(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }))).spawnImpl });
  const unavailableResult = await unavailable.execute('git_query', { query: 'status' });
  assert.equal(unavailableResult.code, 'GIT_UNAVAILABLE');
  assert.equal(unavailableResult.reason, 'command-not-found');
  const denied = createLocalStateTools({ platform: 'linux', cwd: { known: true, path: cwd }, spawnImpl: fakeSpawn(() => fakeChildProcess({ stderr: 'fatal: detected dubious ownership; permission denied', code: 128 })).spawnImpl });
  assert.equal((await denied.execute('git_query', { query: 'status' })).code, 'GIT_PERMISSION_DENIED');
  const unknownCwd = createLocalStateTools({ platform: 'linux', cwd: { known: false } });
  assert.equal((await unknownCwd.execute('git_query', { query: 'status' })).code, 'GIT_CWD_UNKNOWN');
  const goneCwd = createLocalStateTools({ platform: 'linux', cwd: { known: true, path: join(cwd, 'gone') } });
  assert.equal((await goneCwd.execute('git_query', { query: 'status' })).code, 'GIT_CWD_UNAVAILABLE');
});

test('D4 取消、超时与输出上限：继承审查信号、结束时子进程已关闭、状态如实', async () => {
  const controller = new AbortController();
  const hanging = fakeSpawn(() => fakeHangingChild());
  const cancelledTools = createLocalStateTools({ platform: 'win32', spawnImpl: hanging.spawnImpl, signal: controller.signal });
  const pending = cancelledTools.execute('process_list', { pid: 1 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.code, 'CANCELLED');
  assert.equal(hanging.calls.length, 1);
  assert.equal(cancelledTools.state.active, 0, '取消后没有残留子进程');
  assert.equal(cancelledTools.state.cancelled, 1);
  const already = new AbortController();
  already.abort();
  const preCancelled = createLocalStateTools({ platform: 'win32', spawnImpl: hanging.spawnImpl, signal: already.signal });
  assert.equal((await preCancelled.execute('process_list', { pid: 1 })).status, 'cancelled');
  assert.equal(hanging.calls.length, 1, '已取消时不启动子进程');
  const timed = fakeSpawn(() => fakeHangingChild());
  const timedTools = createLocalStateTools({ platform: 'win32', spawnImpl: timed.spawnImpl, timeoutMs: 20 });
  const timeout = await timedTools.execute('process_list', { pid: 1 });
  assert.equal(timeout.status, 'timeout');
  assert.equal(timeout.code, 'TIMEOUT');
  assert.equal(timedTools.state.active, 0, '超时后没有残留子进程');
  assert.equal(timedTools.state.timeouts, 1);
  const deadline = createLocalStateTools({ platform: 'win32', spawnImpl: hanging.spawnImpl, deadline: () => 0 });
  assert.equal((await deadline.execute('process_list', { pid: 1 })).status, 'timeout', '总时限已到时不再启动子进程');
  const huge = fakeSpawn(() => fakeChildProcess({ stdout: 'x'.repeat(PROCESS_MAX_OUTPUT_BYTES + 64) }));
  const hugeTools = createLocalStateTools({ platform: 'win32', spawnImpl: huge.spawnImpl });
  const limited = await hugeTools.execute('process_list', { match: 'x' });
  assert.equal(limited.status, 'empty');
  assert.equal(limited.truncated, true);
  assert.equal(limited.outputTruncated, true);
  assert.match(limited.note, /截断/u);
  assert.equal(hugeTools.state.active, 0);
});

test('D4 调查摘要：本地状态视图记录调用范围与结果，截断带总数与已返回数', () => {
  assert.deepEqual(investigationEntryOf('process_list', { isError: false, payload: { status: 'ok', scope: { pid: 42 }, total: 1, returned: 1, scanned: 9, bytes: 120 } }), {
    name: 'process_list', status: 'ok', range: { pid: 42, total: 1, returned: 1, scanned: 9, bytes: 120 },
  }, '完整结果也记录 pid 与扫描范围');
  assert.deepEqual(investigationEntryOf('process_list', { isError: false, payload: { status: 'empty', scope: { match: 'python' }, total: 0, returned: 0, scanned: 9, truncated: true, bytes: 120 } }), {
    name: 'process_list', status: 'empty', truncated: true, range: { match: 'python', total: 0, returned: 0, scanned: 9, bytes: 120 },
  });
  assert.deepEqual(investigationEntryOf('git_query', { isError: false, payload: { status: 'ok', scope: { query: 'ls-files', pathspec: 'src/a.js' }, total: 3, returned: 2, bytes: 300, truncated: true } }), {
    name: 'git_query', status: 'ok', truncated: true, range: { query: 'ls-files', pathspec: 'src/a.js', total: 3, returned: 2, bytes: 300 },
  });
  assert.deepEqual(investigationEntryOf('git_query', { isError: true, payload: { status: 'error', code: 'GIT_NOT_REPOSITORY', scope: { query: 'status' } } }), {
    name: 'git_query', status: 'error', code: 'GIT_NOT_REPOSITORY', range: { query: 'status' },
  }, '失败也记录本次查询范围');
});

test('D4 实跑（需无沙箱环境）：本机进程与临时 Git 仓库只读查询', {
  skip: process.env.DSAFM_RUN_REAL_LOCAL_STATE !== '1'
    ? '需要无沙箱环境：本沙箱拒绝 child_process.spawn 与 Get-CimInstance，真实进程/Git 读取未执行'
    : false,
}, async (t) => {
  const dir = tempWorkingDirectory(t, 'afm-d4-real-');
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  execFileSync('git', ['init', dir], { stdio: 'ignore' });
  git('config', 'user.email', 'd4@example.invalid');
  git('config', 'user.name', 'D4');
  writeFileSync(join(dir, 'tracked.txt'), 'tracked content\n', 'utf8');
  git('add', 'tracked.txt');
  git('commit', '-m', 'initial commit');
  const headBefore = git('rev-parse', 'HEAD').trim();
  const fileBefore = readFileSync(join(dir, 'tracked.txt'));
  const tools = createLocalStateTools({ cwd: { known: true, path: dir }, platform: process.platform });
  const processResult = await tools.execute('process_list', { pid: process.pid });
  assert.equal(processResult.status, 'ok', JSON.stringify(processResult));
  assert.equal(processResult.entries[0].pid, process.pid);
  const status = await tools.execute('git_query', { query: 'status' });
  assert.equal(status.status, 'empty', JSON.stringify(status));
  const index = await tools.execute('git_query', { query: 'ls-files' });
  assert.equal(index.status, 'ok', JSON.stringify(index));
  assert.ok(index.entries.some((entry) => entry.path === 'tracked.txt'));
  const rev = await tools.execute('git_query', { query: 'rev-parse' });
  assert.equal(rev.status, 'ok', JSON.stringify(rev));
  assert.equal(rev.head, headBefore);
  assert.equal(rev.root.replace(/\\/gu, '/').toLowerCase(), dir.replace(/\\/gu, '/').toLowerCase());
  const log = await tools.execute('git_query', { query: 'log' });
  assert.equal(log.status, 'ok', JSON.stringify(log));
  assert.equal(log.entries[0].commit, headBefore);
  assert.equal(git('rev-parse', 'HEAD').trim(), headBefore, '查询后 HEAD 未变');
  assert.deepEqual(readFileSync(join(dir, 'tracked.txt')), fileBefore, '查询后工作树内容未变');
  assert.equal(git('status', '--porcelain').trim(), '', '查询后工作树仍干净');
  assert.equal(existsSync(join(dir, '.git', 'index.lock')), false, '没有留下锁文件');
  assert.doesNotThrow(() => process.kill(process.pid, 0), '查询后进程仍可被信号探测');
  assert.equal(tools.state.active, 0);
  assert.equal(Object.hasOwn(processResult.entries[0], 'commandLine'), false, '真实查询默认也不带命令行正文');
  // 子目录查询：status 只含该子树内的变更，log 仍返回全仓最近提交。
  mkdirSync(join(dir, 'pkg'));
  writeFileSync(join(dir, 'pkg', 'upload.txt'), 'x', 'utf8');
  writeFileSync(join(dir, 'tracked.txt'), 'changed\n', 'utf8');
  const subdirTools = createLocalStateTools({ cwd: { known: true, path: join(dir, 'pkg') }, platform: process.platform });
  const subdirStatus = await subdirTools.execute('git_query', { query: 'status' });
  assert.equal(subdirStatus.status, 'ok', JSON.stringify(subdirStatus));
  assert.ok(subdirStatus.entries.some((entry) => entry.path.endsWith('upload.txt')), '返回本目录内的未跟踪文件');
  assert.ok(subdirStatus.entries.every((entry) => !entry.path.includes('tracked.txt') && !(entry.originalPath ?? '').includes('tracked.txt')), '不返回兄弟目录（仓库根）的改动');
  const subdirLog = await subdirTools.execute('git_query', { query: 'log' });
  assert.equal(subdirLog.status, 'ok', JSON.stringify(subdirLog));
  assert.equal(subdirLog.entries[0].commit, headBefore, 'log 返回整个仓库的最近提交');
  assert.equal(subdirTools.state.active, 0);
});

test('continuationMessage：没有续查位置、或状态不是 ok／empty 时不补造说明', () => {
  assert.equal(continuationMessage('zh', { tool: 'search_files', status: 'empty', truncated: true }), undefined, '截断但没有位置时不编造');
  assert.equal(continuationMessage('zh', { tool: 'search_files', status: 'cancelled', nextAfterPath: '/a' }), undefined);
  assert.equal(continuationMessage('zh', { tool: 'read_file', status: 'error', nextOffset: 3 }), undefined);
  assert.equal(continuationMessage('zh', null), undefined);
  assert.equal(continuationMessage('zh', { tool: 'read_file', status: 'ok', truncated: true, nextOffset: 16 }), '只显示了部分内容。可从 nextOffset=16 继续。');
  assert.equal(continuationMessage('en', { tool: 'find_files', status: 'ok', truncated: true, nextAfterPath: '/a/b' }), 'Matches are shown for the part searched. Some material was not checked. Reading can continue from afterPath=/a/b.');
  assert.equal(hitExcerpt('abc needle def', 'abc needle def', 'needle').column, 5);
});
