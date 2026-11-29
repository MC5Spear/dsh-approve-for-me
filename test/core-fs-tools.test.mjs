// test/core-fs-tools.test.mjs — 受控只读调查（design §4）：只用 ctx.fs 读取方法；失败/截断/二进制分别返回状态；取消与总时限能停止遍历。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFsTools, FS_TOOL_DEFINITIONS, compileGlob, isAbsolutePath } from '../lib/core/fs-tools.js';
import { memFs, BINARY } from './helpers/core-fs.mjs';

const bigText = (lines) => Array.from({ length: lines }, (_, index) => `line ${index + 1}: ${'x'.repeat(60)}`).join('\n');

test('工具集闭集：只有五个读取工具，没有写入/删除/进程/网络入口', () => {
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
  assert.equal(listed.entries.length, 200);
  assert.equal(listed.truncated, true);
  assert.equal(listed.entries[0].name, 'f000');
  assert.equal(listed.entries.at(-1).name, 'f199');
  const narrow = await tools.execute('list_dir', { path: 'dir', limit: 5 });
  assert.equal(narrow.entries.length, 5);
  assert.equal((await tools.execute('list_dir', { path: 'file.txt' })).code, 'FS_NOT_DIRECTORY');
  assert.equal((await tools.execute('list_dir', { path: 'nope' })).code, 'FS_NOT_FOUND');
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
  assert.ok(limited.next);
  const cycle = await tools.execute('search_files', { path: 'loop', query: 'NEEDLE' });
  assert.equal(cycle.status, 'empty', '不跟随符号链接目录：环内文件不被扫描');
  assert.equal(cycle.symlinkDirsSkipped, 1);
  assert.equal((await tools.execute('search_files', { path: 'src', query: '' })).code, 'INVALID_QUERY');
  assert.equal((await tools.execute('search_files', { path: 'nope', query: 'x' })).code, 'FS_NOT_FOUND');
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
  assert.equal((await tools.execute('find_files', { path: 'src', pattern: '*.nope' })).status, 'empty');
  assert.equal(compileGlob('*.log').anchored, true);
  assert.equal(compileGlob('**/x').anchored, false);
  assert.equal(compileGlob('src/*.ts').regex.test('src/a.ts'), true);
  assert.equal(compileGlob('src/*.ts').regex.test('x/src/a.ts'), false);
  assert.equal(compileGlob('*.ts').regex.test('dir/a.ts'), false, '* 不跨段');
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
