// test/core-investigation-boundary.test.mjs — 维护轮 2 调查边界（ISS-625/626/627/629）：
// 移除 Git 查询、两阶段进程命令行的范围与稳定码、Windows 路径分类先于宿主 fs、受监督固定命令的停止核对。
// 链接识别按目录项（design §4.3）：祖先段/最终段、list_dir 子项、遍历、8.3 短名与不存在的区分。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, promises as fsPromises, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { test } from 'node:test';
import { withBoundedWait } from './helpers/bounded-wait.mjs';
import { memFs, realFs } from './helpers/core-fs.mjs';
import { classifyPath, createPathBoundary } from '../lib/core/path-boundary.js';
import { createDriveTypes, parseDriveTable } from '../lib/core/drive-types.js';
import { createFsTools, isShortNameShape, pathLinkOf } from '../lib/core/fs-tools.js';
import { compareDescendants, defaultStopBudgets, descendantsOf, groupProbe, parseProcessSnapshot, probePids, runFixedCommand, UNCONFIRMED_RESIDUAL_MAX } from '../lib/core/local-exec.js';
import {
  createLocalStateTools,
  createReviewTools,
  executableInWorkspace,
  hostChainRelation,
  LOCAL_STATE_TOOL_DEFINITIONS,
  WINDOWS_PROCESS_METADATA_SCRIPT,
} from '../lib/core/review-tools.js';
import { investigationEntryOf } from '../lib/core/reviewer.js';

/** D4 子进程替身：记录固定命令与参数，按预设输出结束。 */
function fakeSpawn(handler) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args: [...args], options });
    return handler(command, args, options, calls.length - 1);
  };
  return { spawnImpl, calls };
}

/** 正常结束的假子进程：同一 setImmediate 内发出输出与 close。 */
function fakeChildProcess({ stdout = '', stderr = '', code = 0, pid = 4242 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    setImmediate(() => { child.emit('exit', null, 'SIGTERM'); child.emit('close', null, 'SIGTERM'); });
    return true;
  };
  setImmediate(() => {
    if (stdout.length > 0) child.stdout.emit('data', stdout);
    if (stderr.length > 0) child.stderr.emit('data', stderr);
    child.emit('close', code, null);
  });
  return child;
}

/** 挂起的假子进程：kill 后才发出 exit 与 close。 */
function fakeHangingChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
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
}

/** 启动失败的假子进程：发出 error，不产生 close。 */
function fakeErrorChild(error) {
  const child = new EventEmitter();
  child.pid = 1;
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.killed = false;
  child.kill = () => true;
  setImmediate(() => child.emit('error', error));
  return child;
}

const metadataLines = (rows) => rows.map((row) => JSON.stringify(row)).join('\n');
const processRow = (pid, parentPid, extra = {}) => ({
  pid,
  parentPid,
  name: 'proc.exe',
  executablePath: null,
  startedAt: `2026-12-01T00:00:0${pid % 10}.0000000+08:00`,
  ...extra,
});

/**
 * 宿主 ctx.terminals 替身：`list(owner)` 同步返回当前快照，并记录每次调用的 owner。
 * `snapshots` 可在测试中途改写，模拟审查开始后终端退出或进程号被复用。
 */
function fakeTerminals(snapshots) {
  const calls = [];
  return {
    calls,
    list(owner) {
      calls.push(owner);
      return snapshots();
    },
  };
}

const runningTerminal = (pid) => ({ pid, status: { kind: 'running' } });
const exitedTerminal = (pid) => ({ pid, status: { kind: 'exited', exitCode: 0 } });

// ── ISS-625：Git 查询已移除 ────────────────────────────────────────────────
test('ISS-625：工具集为 9 个固定只读工具，无 git_query；调用该名称不启动任何子进程', async () => {
  assert.deepEqual(LOCAL_STATE_TOOL_DEFINITIONS.map((tool) => tool.name), ['process_list']);
  const tools = createReviewTools({ fs: undefined, language: 'en' });
  const names = tools.definitions.map((definition) => definition.name);
  assert.equal(names.length, 9);
  assert.deepEqual(names, ['read_file', 'file_info', 'list_dir', 'search_files', 'find_files', 'process_list', 'history_search', 'history_page', 'action_arguments']);
  assert.equal(names.includes('git_query'), false);
  const result = await tools.execute('git_query', { query: 'status' });
  assert.equal(result.isError, true);
  assert.equal(result.payload.code, 'UNSUPPORTED_OPERATION');
});

// ── ISS-626：两阶段 process_list ─────────────────────────────────────────
test('ISS-626：宿主 owner 终端 PID 才读取命令行——第一阶段不含 CommandLine，第二阶段只查该 pid', async () => {
  const metadata = metadataLines([
    processRow(200, 100, { name: 'python.exe', executablePath: 'C:/env/python.exe', startedAt: '2026-12-01T03:05:54.0000000+08:00' }),
    processRow(100, 50, { name: 'node.exe', executablePath: 'C:/node/node.exe', startedAt: '2026-12-01T03:00:00.0000000+08:00' }),
  ]);
  const start = JSON.stringify({ pid: 200, startedAt: '2026-12-01T03:05:54.0000000+08:00' });
  const commandLine = JSON.stringify({ pid: 200, startedAt: '2026-12-01T03:05:54.0000000+08:00', commandLine: 'python train.py --resume checkpoint.pt' });
  const { spawnImpl, calls } = fakeSpawn((command, args, options, index) => {
    if (index === 0) return fakeChildProcess({ stdout: metadata, pid: 200 });
    if (index === 1) return fakeChildProcess({ stdout: start });
    return fakeChildProcess({ stdout: commandLine });
  });
  const tools = createLocalStateTools({
    platform: 'win32', spawnImpl, hostPid: 100, cwd: { known: true, path: 'C:/workspace' },
    terminals: fakeTerminals(() => [runningTerminal(200)]), agent: 'agent-1',
  });
  const result = await tools.execute('process_list', { pid: 200, includeCommandLine: true });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.entries[0], {
    pid: 200, name: 'python.exe', executablePath: 'C:/env/python.exe', startedAt: '2026-12-01T03:05:54.0000000+08:00',
  }, '条目只交回元数据，不把正文塞回条目');
  assert.equal(Object.hasOwn(result.entries[0], 'commandLine'), false);
  assert.deepEqual(result.commandLine, {
    status: 'returned',
    relation: 'task-terminal',
    relationBasis: ['host-terminal-owner'],
    text: 'python train.py --resume checkpoint.pt',
    chars: 'python train.py --resume checkpoint.pt'.length,
  });
  assert.equal(calls.length, 3, '第一阶段元数据、读取前启动时间、第二阶段命令行各一次');
  assert.doesNotMatch(calls[0].args.join(' '), /CommandLine/u, '第一阶段脚本不含 CommandLine 字样');
  assert.match(calls[0].args.join(' '), /ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate/u);
  assert.doesNotMatch(calls[1].args.join(' '), /CommandLine/u, '读取前查询只取启动时间，不含 CommandLine');
  assert.match(calls[1].args.join(' '), /ProcessId = 200/u);
  assert.match(calls[2].args.join(' '), /ProcessId = 200/u);
  assert.match(calls[2].args.join(' '), /CommandLine/u);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(WINDOWS_PROCESS_METADATA_SCRIPT.includes('CommandLine'), false, '固定脚本从源头不取该属性');
});

test('ISS-626：宿主后代或映像在记录工作目录内都不足以归属，拒绝读取启动参数', async () => {
  const metadata = metadataLines([
    processRow(300, 100, { name: 'tool.exe', executablePath: 'C:/workspace/bin/tool.exe', startedAt: 'T1' }),
  ]);
  const { spawnImpl, calls } = fakeSpawn(() => fakeChildProcess({ stdout: metadata }));
  const tools = createLocalStateTools({ platform: 'win32', spawnImpl, hostPid: 100, cwd: { known: true, path: 'C:/workspace' } });
  const result = await tools.execute('process_list', { pid: 300, includeCommandLine: true });
  assert.equal(result.commandLine.status, 'refused');
  assert.equal(result.commandLine.reason, 'ownership-unverified');
  assert.equal(result.code, 'PROCESS_COMMAND_LINE_OUT_OF_SCOPE');
  assert.equal(calls.length, 1, '宿主后代/同目录映像不启动第二阶段');
});

test('ISS-626：未在 owner 终端列表的进程只做第一阶段，返回稳定码与限制标记，没有正文', async () => {
  const metadata = metadataLines([
    processRow(400, 401, { name: 'other.exe', executablePath: 'C:/other/other.exe', startedAt: 'T1' }),
    processRow(401, 0, { name: 'init.exe', executablePath: 'C:/other/init.exe', startedAt: 'T0' }),
  ]);
  const { spawnImpl, calls } = fakeSpawn(() => fakeChildProcess({ stdout: metadata }));
  const terminals = fakeTerminals(() => [runningTerminal(999)]);
  const tools = createReviewTools({ fs: undefined, binding: { cwdKnown: true, cwd: 'C:/workspace', sessionId: 's1' }, localPlatform: 'win32', localSpawn: spawnImpl, language: 'zh', terminals, agent: 'agent-1' });
  const result = await tools.execute('process_list', { pid: 400, includeCommandLine: true });
  assert.equal(result.payload.status, 'ok');
  assert.equal(result.payload.code, 'PROCESS_COMMAND_LINE_OUT_OF_SCOPE');
  assert.equal(result.payload.restricted, true);
  assert.deepEqual(result.payload.commandLine, { status: 'refused', reason: 'ownership-unverified' });
  assert.equal(JSON.stringify(result.payload).includes('other.exe --secret'), false);
  assert.equal(calls.length, 1, '未确认归属时不启动第二阶段');
  assert.match(result.payload.message, /无法确认该进程属于本任务/u);
  assert.equal(result.isError, false, '限制是 ok 结果里的结构化字段，不是工具执行错误');
  assert.deepEqual(terminals.calls, ['agent-1'], '归属以本任务请求者为 owner 当场查询');
  // 宿主自身不在 owner 列表时同样不读参数：其命令行可能含凭据。
  const host = await createLocalStateTools({ platform: 'win32', spawnImpl, hostPid: 401, cwd: { known: true, path: 'C:/workspace' } })
    .execute('process_list', { pid: 401, includeCommandLine: true });
  assert.equal(host.commandLine.reason, 'ownership-unverified');
  assert.equal(host.code, 'PROCESS_COMMAND_LINE_OUT_OF_SCOPE');
});

test('ISS-626：未归属进程不读参数；已归属但读取前已换替返回 PROCESS_CHANGED，不启动命令行查询', async () => {
  const broken = metadataLines([processRow(500, 999, { name: 'x.exe', executablePath: 'C:/else/x.exe', startedAt: 'T1' })]);
  const brokenTools = createLocalStateTools({
    platform: 'win32',
    hostPid: 100,
    cwd: { known: true, path: 'C:/workspace' },
    spawnImpl: fakeSpawn(() => fakeChildProcess({ stdout: broken })).spawnImpl,
  });
  const unverified = await brokenTools.execute('process_list', { pid: 500, includeCommandLine: true });
  assert.equal(unverified.code, 'PROCESS_COMMAND_LINE_OUT_OF_SCOPE');
  assert.equal(unverified.commandLine.reason, 'ownership-unverified');

  // 第一阶段看到 T1，读取前的启动时间已是 T2：进程号在两次查询之间被换替，不读参数。
  const metadata = metadataLines([processRow(600, 100, { name: 'p.exe', executablePath: 'C:/env/p.exe', startedAt: 'T1' })]);
  const start = JSON.stringify({ pid: 600, startedAt: 'T2' });
  const { spawnImpl, calls } = fakeSpawn((command, args, options, index) => (
    index === 0 ? fakeChildProcess({ stdout: metadata }) : fakeChildProcess({ stdout: start })
  ));
  const tools = createLocalStateTools({
    platform: 'win32', spawnImpl, hostPid: 100, cwd: { known: true, path: 'C:/workspace' },
    terminals: fakeTerminals(() => [runningTerminal(600)]), agent: 'agent-1',
  });
  const result = await tools.execute('process_list', { pid: 600, includeCommandLine: true });
  assert.equal(result.code, 'PROCESS_CHANGED');
  assert.equal(result.restricted, true);
  assert.deepEqual(result.commandLine, { status: 'changed' });
  assert.equal(result.entries.length, 1, '元数据仍返回');
  assert.equal(calls.length, 2, '读取前发现换替：不启动读取命令行的查询');
  assert.equal(calls[1].args.join(' ').includes('CommandLine'), false);
});

test('ISS-626：读取前后启动时间一致才采用；读取时已换替返回 PROCESS_CHANGED 且不带正文', async () => {
  const metadata = metadataLines([processRow(650, 100, { name: 'p.exe', executablePath: 'C:/env/p.exe', startedAt: 'T1' })]);
  const start = JSON.stringify({ pid: 650, startedAt: 'T1' });
  const changed = JSON.stringify({ pid: 650, startedAt: 'T3', commandLine: 'should-not-return' });
  const { spawnImpl, calls } = fakeSpawn((command, args, options, index) => {
    if (index === 0) return fakeChildProcess({ stdout: metadata });
    if (index === 1) return fakeChildProcess({ stdout: start });
    return fakeChildProcess({ stdout: changed });
  });
  const tools = createLocalStateTools({
    platform: 'win32', spawnImpl, hostPid: 100, cwd: { known: true, path: 'C:/workspace' },
    terminals: fakeTerminals(() => [runningTerminal(650)]), agent: 'agent-1',
  });
  const result = await tools.execute('process_list', { pid: 650, includeCommandLine: true });
  assert.equal(result.code, 'PROCESS_CHANGED');
  assert.equal(result.restricted, true);
  assert.deepEqual(result.commandLine, { status: 'changed' });
  assert.equal(result.entries[0].pid, 650, '元数据仍返回');
  assert.equal(JSON.stringify(result).includes('should-not-return'), false);
  assert.equal(calls.length, 3);
});

test('ISS-626：审查开始后终端退出，或进程号被无关进程复用——读取前重取 owner 列表，不读参数', async () => {
  // 构造工具集时 pid 700 仍在运行；读取前它已退出，宿主列表按当时状态返回 exited。
  let snapshots = [runningTerminal(700)];
  const metadata = metadataLines([processRow(700, 100, { name: 'p.exe', executablePath: 'C:/env/p.exe', startedAt: 'T1' })]);
  const commandLine = JSON.stringify({ pid: 700, startedAt: 'T1', commandLine: 'python secret.py' });
  const { spawnImpl, calls } = fakeSpawn((command, args, options, index) => (
    index === 0 ? fakeChildProcess({ stdout: metadata }) : fakeChildProcess({ stdout: commandLine })
  ));
  const terminals = fakeTerminals(() => snapshots);
  const tools = createLocalStateTools({
    platform: 'win32', spawnImpl, hostPid: 100, cwd: { known: true, path: 'C:/workspace' }, terminals, agent: 'agent-1',
  });
  // 模拟审查开始后、读取前终端退出：快照在工具集构造之后才改变。
  snapshots = [exitedTerminal(700)];
  const exited = await tools.execute('process_list', { pid: 700, includeCommandLine: true });
  assert.equal(exited.status, 'ok', '归属失效只是缺启动参数，不是整体失败');
  assert.equal(exited.code, 'PROCESS_COMMAND_LINE_OUT_OF_SCOPE');
  assert.deepEqual(exited.commandLine, { status: 'refused', reason: 'ownership-unverified' });
  assert.equal(exited.entries[0].pid, 700, '元数据照常返回');
  assert.equal(calls.length, 1, '终端已退出时不启动读取前查询与命令行查询');
  assert.equal(JSON.stringify(exited).includes('secret.py'), false);

  // 进程号被无关进程复用：新的 700 不是本任务 owner 的终端（owner 列表里没有它，或是别的 pid）。
  snapshots = [runningTerminal(701)];
  const reused = await tools.execute('process_list', { pid: 700, includeCommandLine: true });
  assert.equal(reused.code, 'PROCESS_COMMAND_LINE_OUT_OF_SCOPE');
  assert.equal(reused.commandLine.reason, 'ownership-unverified');
  assert.equal(JSON.stringify(reused).includes('secret.py'), false);
  assert.ok(terminals.calls.length >= 2, '每次读取前都重取 owner 列表，不用构造时的采样');
});

test('ISS-626：读取前该进程已退出返回 OUT_OF_SCOPE 并注明已退出；读取前查询权限拒绝返回 UNAVAILABLE', async () => {
  const metadata = metadataLines([processRow(750, 100, { name: 'p.exe', executablePath: 'C:/env/p.exe', startedAt: 'T1' })]);
  const gone = createLocalStateTools({
    platform: 'win32', hostPid: 100, cwd: { known: true, path: 'C:/workspace' },
    spawnImpl: fakeSpawn((command, args, options, index) => fakeChildProcess({ stdout: index === 0 ? metadata : '' })).spawnImpl,
    terminals: fakeTerminals(() => [runningTerminal(750)]), agent: 'agent-1',
  });
  const exited = await gone.execute('process_list', { pid: 750, includeCommandLine: true });
  assert.equal(exited.status, 'ok');
  assert.equal(exited.code, 'PROCESS_COMMAND_LINE_OUT_OF_SCOPE');
  assert.deepEqual(exited.commandLine, { status: 'refused', reason: 'process-exited' });
  assert.equal(exited.entries[0].pid, 750);

  const denied = createLocalStateTools({
    platform: 'win32', hostPid: 100, cwd: { known: true, path: 'C:/workspace' },
    spawnImpl: fakeSpawn((command, args, options, index) => (
      index === 0 ? fakeChildProcess({ stdout: metadata }) : fakeErrorChild(Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }))
    )).spawnImpl,
    terminals: fakeTerminals(() => [runningTerminal(750)]), agent: 'agent-1',
  });
  const refused = await denied.execute('process_list', { pid: 750, includeCommandLine: true });
  assert.equal(refused.status, 'ok', '不因无法读取参数而整体失败');
  assert.equal(refused.code, 'PROCESS_COMMAND_LINE_UNAVAILABLE');
  assert.deepEqual(refused.commandLine, { status: 'unavailable', reason: 'permission-denied' });
  assert.equal(refused.entries[0].pid, 750, '元数据照常返回');
});

test('ISS-626：第二阶段权限拒绝返回 PROCESS_COMMAND_LINE_UNAVAILABLE，元数据仍返回', async () => {
  const metadata = metadataLines([processRow(700, 100, { name: 'p.exe', executablePath: 'C:/env/p.exe', startedAt: 'T1' })]);
  const start = JSON.stringify({ pid: 700, startedAt: 'T1' });
  const { spawnImpl, calls } = fakeSpawn((command, args, options, index) => {
    if (index === 0) return fakeChildProcess({ stdout: metadata });
    if (index === 1) return fakeChildProcess({ stdout: start });
    return fakeErrorChild(Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
  });
  const tools = createLocalStateTools({
    platform: 'win32', spawnImpl, hostPid: 100, cwd: { known: true, path: 'C:/workspace' },
    terminals: fakeTerminals(() => [runningTerminal(700)]), agent: 'agent-1',
  });
  const result = await tools.execute('process_list', { pid: 700, includeCommandLine: true });
  assert.equal(result.status, 'ok');
  assert.equal(result.code, 'PROCESS_COMMAND_LINE_UNAVAILABLE');
  assert.deepEqual(result.commandLine, { status: 'unavailable', reason: 'permission-denied' });
  assert.equal(result.entries[0].pid, 700);
  assert.equal(calls.length, 3);
});

test('ISS-626：POSIX 第一阶段不取 args；owner 终端进程第二阶段才取命令行', async () => {
  const metadata = '  200   100 Mon Dec  1 03:05:54 2026 python3\n';
  const start = 'Mon Dec  1 03:05:54 2026\n';
  const commandLine = 'Mon Dec  1 03:05:54 2026 python3 train.py\n';
  const { spawnImpl, calls } = fakeSpawn((command, args, options, index) => {
    if (index === 0) return fakeChildProcess({ stdout: metadata });
    if (index === 1) return fakeChildProcess({ stdout: start });
    return fakeChildProcess({ stdout: commandLine });
  });
  const tools = createLocalStateTools({
    platform: 'linux', spawnImpl, hostPid: 100, cwd: { known: true, path: '/work' },
    terminals: fakeTerminals(() => [runningTerminal(200)]), agent: 'agent-1',
  });
  const result = await tools.execute('process_list', { pid: 200, includeCommandLine: true });
  assert.equal(result.commandLine.status, 'returned');
  assert.equal(result.commandLine.relation, 'task-terminal');
  assert.deepEqual(result.commandLine.relationBasis, ['host-terminal-owner']);
  assert.equal(result.commandLine.text, 'python3 train.py');
  assert.deepEqual(calls[0].args, ['-axo', 'pid=,ppid=,lstart=,comm=']);
  assert.equal(calls[0].args.includes('args='), false, '第一阶段绝不请求 args');
  assert.deepEqual(calls[1].args, ['-p', '200', '-o', 'lstart='], '读取前只取启动时间');
  assert.deepEqual(calls[2].args, ['-p', '200', '-o', 'lstart=,args=']);
  assert.equal(calls.length, 3);
});

test('ISS-626：match 带 includeCommandLine 仍被拒且零 spawn；relationBasis 进入输出但不进摘要', async () => {
  const { spawnImpl, calls } = fakeSpawn(() => fakeChildProcess({ stdout: '' }));
  const tools = createLocalStateTools({ platform: 'win32', spawnImpl, hostPid: 1 });
  const result = await tools.execute('process_list', { match: 'python', includeCommandLine: true });
  assert.equal(result.code, 'INVALID_ARGUMENTS');
  assert.equal(calls.length, 0);
  const summary = investigationEntryOf('process_list', {
    isError: false,
    payload: {
      status: 'ok',
      restricted: true,
      code: 'PROCESS_COMMAND_LINE_OUT_OF_SCOPE',
      scope: { pid: 400 },
      total: 1,
      returned: 1,
      entries: [{ pid: 400 }],
      commandLine: { status: 'refused', relation: 'unrelated', relationBasis: [] },
      stop: { reason: 'cancelled', method: 'group-kill', direct: 'exited', descendants: 'none-observed', waitedMs: 12 },
    },
  });
  assert.deepEqual(summary, {
    name: 'process_list',
    status: 'ok',
    code: 'PROCESS_COMMAND_LINE_OUT_OF_SCOPE',
    range: { pid: 400, total: 1, returned: 1 },
    stop: { reason: 'cancelled', method: 'group-kill', direct: 'exited', descendants: 'none-observed', waitedMs: 12 },
  }, 'restricted 码与停止结果进入摘要，命令正文与 relationBasis 不进入');
});

test('ISS-626：关系判据的路径边界与父链辅助函数', () => {
  assert.equal(executableInWorkspace('C:/workspace/bin/a.exe', 'C:/workspace', 'win32'), true);
  assert.equal(executableInWorkspace('C:/workspace2/a.exe', 'C:/workspace', 'win32'), false, '按分隔符边界比较');
  assert.equal(executableInWorkspace('c:\\WORKSPACE\\A.EXE', 'C:/workspace', 'win32'), true, 'Windows 大小写不敏感');
  assert.equal(executableInWorkspace('/work/bin/a', '/work', 'linux'), true);
  assert.equal(executableInWorkspace('/work2/a', '/work', 'linux'), false);
  assert.equal(executableInWorkspace(null, '/work', 'linux'), false);
  const rows = new Map([
    [10, { pid: 10, parentPid: 100 }],
    [11, { pid: 11, parentPid: 10 }],
  ]);
  assert.equal(hostChainRelation({ parentPid: 11 }, rows, 100), 'host');
  assert.equal(hostChainRelation({ parentPid: 100 }, rows, 100), 'host');
  assert.equal(hostChainRelation({ parentPid: 0 }, rows, 100), 'unrelated');
  assert.equal(hostChainRelation({ parentPid: 999 }, rows, 100), 'unverified');
  assert.equal(hostChainRelation({ parentPid: 11 }, new Map([[11, { pid: 11, parentPid: 11 }]]), 100), 'unverified', '环按不可证处理');
});

// ── ISS-627：Windows 路径分类与盘符表 ─────────────────────────────────────
test('ISS-627：路径分类矩阵（网络、设备、URI、盘符相对、卷 GUID、相对路径）', () => {
  const kind = (value) => classifyPath(value, { platform: 'win32' }).kind;
  assert.equal(kind('\\\\server\\share\\x'), 'network');
  assert.equal(kind('//server/share/x'), 'network');
  assert.equal(kind('\\\\\\\\server\\share'), 'network', '多前导分隔符归一为网络');
  assert.equal(kind('\\\\?\\UNC\\server\\share\\x'), 'network');
  assert.equal(kind('\\\\.\\UNC\\server\\share'), 'network');
  assert.equal(kind('\\\\?\\GLOBALROOT\\Device\\X'), 'device');
  assert.equal(kind('\\\\.\\pipe\\name'), 'device');
  assert.equal(kind('\\\\?\\PIPE\\x'), 'device');
  assert.equal(kind('\\\\?\\C:\\x'), 'drive');
  assert.equal(classifyPath('\\\\?\\C:\\x', { platform: 'win32' }).drive, 'C');
  assert.equal(kind('\\\\?\\Volume{12345678-1234-1234-1234-123456789abc}\\x'), 'local-volume');
  assert.equal(kind('C:\\x'), 'drive');
  assert.equal(kind('c:/x'), 'drive');
  assert.equal(kind('C:'), 'ambiguous');
  assert.equal(kind('C:relative'), 'ambiguous');
  assert.equal(kind('file:///C:/x'), 'uri');
  assert.equal(kind('https://example.invalid/x'), 'uri');
  assert.equal(kind('relative\\x'), 'relative');
  assert.equal(kind('\\rooted'), 'relative', '单前导分隔符依赖已记录工作目录所在盘');
  assert.equal(classifyPath('//host/share', { platform: 'linux' }).kind, 'local', 'POSIX 不启用 Windows 规则');
});

test('ISS-627：网络/设备/URI/盘符相对在调用宿主 fs 之前拒绝，fs 计数为零', async () => {
  const fs = countingFs();
  const tools = createFsTools({
    fs,
    platform: 'win32',
    cwd: { known: true, path: 'C:\\workspace' },
    driveTypes: fakeDriveTypes({ C: 'local' }),
  });
  const cases = [
    ['\\\\server\\share\\x', 'PATH_NETWORK_UNSUPPORTED'],
    ['\\\\?\\UNC\\server\\share\\x', 'PATH_NETWORK_UNSUPPORTED'],
    ['\\\\.\\pipe\\name', 'PATH_DEVICE_UNSUPPORTED'],
    ['file:///C:/x', 'PATH_URI_UNSUPPORTED'],
    ['C:relative', 'PATH_AMBIGUOUS'],
  ];
  for (const [path, code] of cases) {
    const result = await tools.execute('read_file', { path });
    assert.equal(result.status, 'error', path);
    assert.equal(result.code, code, path);
    assert.equal(result.checkedBeforeResolve, true, path);
  }
  assert.deepEqual(fs.calls, { resolve: 0, lstat: 0, stat: 0, readText: 0, listDir: 0, readByteRange: 0 }, '分类拒绝时没有任何宿主 fs 调用');
});

test('ISS-627：盘符类型查询结果决定放行/拒绝；本地盘正常读取，网络与不可确认盘拒绝', async () => {
  const localFs = countingFs();
  const local = createFsTools({
    fs: localFs,
    platform: 'win32',
    cwd: { known: true, path: 'C:\\workspace' },
    driveTypes: fakeDriveTypes({ C: 'local' }),
    dirEntries: fakeWinTree({ 'C:\\': ['workspace'], 'C:\\workspace': ['a.txt'] }),
  });
  const read = await local.execute('read_file', { path: 'C:\\workspace\\a.txt' });
  assert.equal(read.status, 'ok');
  assert.equal(read.content, 'content');
  assert.equal(localFs.calls.lstat, 0, '链接识别不再调用宿主 lstat（它对目录联结点已跟随）');
  assert.ok(localFs.calls.resolve >= 1);

  const networkFs = countingFs();
  const network = createFsTools({
    fs: networkFs,
    platform: 'win32',
    cwd: { known: true, path: 'C:\\workspace' },
    driveTypes: fakeDriveTypes({ Z: 'network' }),
  });
  const denied = await network.execute('read_file', { path: 'Z:\\secret\\a.txt' });
  assert.equal(denied.code, 'PATH_DRIVE_NETWORK');
  assert.equal(networkFs.calls.resolve, 0);

  const unknownFs = countingFs();
  const unknown = createFsTools({
    fs: unknownFs,
    platform: 'win32',
    cwd: { known: true, path: 'C:\\workspace' },
    driveTypes: fakeDriveTypes({}),
  });
  assert.equal((await unknown.execute('read_file', { path: 'Q:\\a.txt' })).code, 'PATH_DRIVE_UNVERIFIED');
  assert.equal(unknownFs.calls.resolve, 0);

  // 相对路径先确认 cwd 盘符；cwd 在网络盘时拒绝，零宿主 fs 调用。
  const cwdFs = countingFs();
  const remoteCwd = createFsTools({
    fs: cwdFs,
    platform: 'win32',
    cwd: { known: true, path: 'Z:\\work' },
    driveTypes: fakeDriveTypes({ Z: 'network' }),
  });
  const cwdDenied = await remoteCwd.execute('read_file', { path: 'a.txt' });
  assert.equal(cwdDenied.code, 'CWD_PATH_UNSUPPORTED');
  assert.equal(cwdFs.calls.resolve, 0);

  const okRelativeFs = countingFs();
  const okRelative = createFsTools({
    fs: okRelativeFs,
    platform: 'win32',
    cwd: { known: true, path: 'C:\\workspace' },
    driveTypes: fakeDriveTypes({ C: 'local' }),
    dirEntries: fakeWinTree({ 'C:\\': ['workspace'], 'C:\\workspace': ['a.txt'] }),
  });
  assert.equal((await okRelative.execute('read_file', { path: 'a.txt' })).status, 'ok');
});

test('ISS-627：最终段是链接（目录项识别）时 read/list/search/find 拒绝，file_info 只报告链接本身且零 resolve', async () => {
  const fs = countingFs();
  const tree = fakeWinTree({ 'C:\\': ['workspace'], 'C:\\workspace': ['a.txt', { link: 'link' }] });
  const tools = createFsTools({
    fs,
    platform: 'win32',
    cwd: { known: true, path: 'C:\\workspace' },
    driveTypes: fakeDriveTypes({ C: 'local' }),
    dirEntries: tree,
  });
  for (const [name, args] of [
    ['read_file', { path: 'C:\\workspace\\link' }],
    ['list_dir', { path: 'C:\\workspace\\link' }],
    ['search_files', { path: 'C:\\workspace\\link', query: 'x' }],
    ['find_files', { path: 'C:\\workspace\\link', pattern: '*.txt' }],
  ]) {
    const result = await tools.execute(name, args);
    assert.equal(result.status, 'error', name);
    assert.equal(result.code, 'PATH_SYMLINK_UNSUPPORTED', name);
    assert.equal(result.checkedBeforeResolve, true, name);
    assert.equal(result.pathClass, 'symlink', name);
    assert.equal(result.linkPath, 'C:\\workspace\\link', '指出是哪一段是链接');
  }
  assert.equal(fs.calls.resolve, 0, '最终段是链接时 resolve 零调用');
  assert.equal(fs.calls.lstat, 0, '不调用宿主 lstat');
  const info = await tools.execute('file_info', { path: 'C:\\workspace\\link' });
  assert.equal(info.status, 'ok');
  assert.equal(info.type, 'symlink');
  assert.equal(info.symlink, true);
  assert.equal(Object.hasOwn(info, 'resolved'), false, 'Windows 上不跟随链接目标');
  assert.match(info.note, /没有读取链接目标的内容/u);
  assert.equal(fs.calls.resolve, 0);
  // 相对路径、正斜杠写法与大小写变体同样识别（Windows 文件名不区分大小写）。
  const relative = await tools.execute('read_file', { path: 'link' });
  assert.equal(relative.code, 'PATH_SYMLINK_UNSUPPORTED');
  const slashed = await tools.execute('read_file', { path: 'C:/workspace/link' });
  assert.equal(slashed.code, 'PATH_SYMLINK_UNSUPPORTED');
  const cased = await tools.execute('read_file', { path: 'c:\\WORKSPACE\\LINK' });
  assert.equal(cased.code, 'PATH_SYMLINK_UNSUPPORTED');
  const casedAncestor = await tools.execute('read_file', { path: 'C:\\WORKSPACE\\link\\a.txt' });
  assert.equal(casedAncestor.code, 'PATH_SYMLINK_UNSUPPORTED');
  assert.equal(casedAncestor.linkPath, 'C:\\WORKSPACE\\link', 'linkPath 按请求写法给出该段');
});

test('ISS-627：祖先段是目录联结点时在 resolve 前拒绝；更深的普通文件也不放行', async () => {
  const fs = countingFs();
  const tree = fakeWinTree({
    'C:\\': [{ link: 'junction' }, 'workspace'],
    'C:\\workspace': ['a.txt'],
    'C:\\junction': ['a.txt'],
  });
  const tools = createFsTools({ fs, platform: 'win32', cwd: { known: true, path: 'C:/workspace' }, driveTypes: fakeDriveTypes({ C: 'local' }), dirEntries: tree });
  for (const [name, args] of [
    ['read_file', { path: 'C:\\junction\\a.txt' }],
    ['list_dir', { path: 'C:\\junction' }],
    ['search_files', { path: 'C:\\junction', query: 'x' }],
    ['find_files', { path: 'C:\\junction\\a.txt', pattern: 'x' }],
    ['file_info', { path: 'C:\\junction\\a.txt' }],
  ]) {
    const result = await tools.execute(name, args);
    assert.equal(result.status, 'error', name);
    assert.equal(result.code, 'PATH_SYMLINK_UNSUPPORTED', name);
    assert.equal(result.checkedBeforeResolve, true, name);
    assert.equal(result.linkPath, 'C:\\junction', `${name}：指出是祖先段`);
  }
  assert.equal(fs.calls.resolve, 0, '祖先段是链接时不在宿主 fs 上跟随');
  assert.equal(fs.calls.lstat, 0);
  // 最终段仍是普通文件、祖先都不是链接时不受影响（对照）。
  const plain = countingFs();
  const plainTools = createFsTools({ fs: plain, platform: 'win32', cwd: { known: true, path: 'C:/workspace' }, driveTypes: fakeDriveTypes({ C: 'local' }), dirEntries: fakeWinTree({ 'C:\\': ['workspace'], 'C:\\workspace': ['a.txt'] }) });
  const ok = await plainTools.execute('read_file', { path: 'C:\\workspace\\a.txt' });
  assert.equal(ok.status, 'ok');
  assert.ok(plain.calls.resolve >= 1);
});

test('ISS-627：父目录可列而无同名项——8.3 短名形态返回 PATH_SEGMENT_UNVERIFIED，普通不存在交给 resolve 返回 FS_NOT_FOUND', async () => {
  const fs = countingFs();
  const resolve = fs.resolve;
  fs.resolve = async (raw) => {
    fs.calls.resolve += 1;
    throw Object.assign(new Error('not found'), { code: 'FS_NOT_FOUND' });
  };
  const tools = createFsTools({
    fs,
    platform: 'win32',
    cwd: { known: true, path: 'C:\\workspace' },
    driveTypes: fakeDriveTypes({ C: 'local' }),
    dirEntries: fakeWinTree({ 'C:\\': ['Program Files', 'workspace'], 'C:\\workspace': ['a.txt'], 'C:\\Program Files': ['app.exe'] }),
  });
  const short = await tools.execute('read_file', { path: 'C:\\PROGRA~1\\app.exe' });
  assert.equal(short.status, 'error');
  assert.equal(short.code, 'PATH_SEGMENT_UNVERIFIED');
  assert.equal(short.pathClass, 'short-name-unverified');
  assert.equal(short.checkedBeforeResolve, true);
  assert.match(short.segment, /PROGRA~1$/u);
  const missing = await tools.execute('read_file', { path: 'C:\\workspace\\nope.txt' });
  assert.equal(missing.status, 'error');
  assert.equal(missing.code, 'FS_NOT_FOUND', '普通不存在按既有口径交给 resolve');
  assert.equal(fs.calls.resolve, 1, '短名不调用 resolve，不存在路径调用一次');
  // 短名带扩展名（LONGFI~1.TXT）同样无法核实。
  const withExt = await tools.execute('file_info', { path: 'C:\\Program Files\\LONGFI~1.TXT' });
  assert.equal(withExt.code, 'PATH_SEGMENT_UNVERIFIED');
  // 普通名称里带 `~` 但不是短名形态的，仍按不存在处理。
  const tilde = await tools.execute('file_info', { path: 'C:\\workspace\\backup~old.txt' });
  assert.equal(tilde.code, 'FS_NOT_FOUND');
});

test('ISS-627：父目录不可列只让该路径报错，不扩大为全局禁读；其他目录照常可读', async () => {
  const fs = countingFs();
  const tree = fakeWinTree({ 'C:\\': ['locked', 'workspace'], 'C:\\workspace': ['a.txt'], 'C:\\locked': ['secret.txt'] });
  const denyLocked = async (dir) => {
    if (String(dir).toLowerCase() === 'c:\\') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return tree(dir);
  };
  const tools = createFsTools({ fs, platform: 'win32', cwd: { known: true, path: 'C:\\workspace' }, driveTypes: fakeDriveTypes({ C: 'local' }), dirEntries: denyLocked });
  // 根目录不可列：任何绝对路径都无法核实，逐项返回读取错误而不是放行。
  const denied = await tools.execute('read_file', { path: 'C:\\workspace\\a.txt' });
  assert.equal(denied.status, 'error');
  assert.equal(denied.code, 'FS_PERMISSION_DENIED');
  assert.equal(fs.calls.resolve, 0);
  // 父目录不可列的情形（只锁 workspace）：该目录下的路径报错，另一目录不受影响。
  const denyWorkspace = async (dir) => {
    if (String(dir).toLowerCase() === 'c:\\workspace') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return tree(dir);
  };
  const partialFs = countingFs();
  const partial = createFsTools({ fs: partialFs, platform: 'win32', cwd: { known: true, path: 'C:\\workspace' }, driveTypes: fakeDriveTypes({ C: 'local' }), dirEntries: denyWorkspace });
  const oneDenied = await partial.execute('read_file', { path: 'C:\\workspace\\a.txt' });
  assert.equal(oneDenied.code, 'FS_PERMISSION_DENIED');
  assert.equal(partialFs.calls.resolve, 0);
  const otherOk = await partial.execute('read_file', { path: 'C:\\locked\\secret.txt' });
  assert.equal(otherOk.status, 'ok', '别的目录照常可读，不是全面禁读');
});

test('ISS-627：list_dir 目标含链接子项时不调用宿主 listDir；链接子项只报 symlink，普通子项 lstat 取 type/size（只有文件带 size）', async () => {
  const fs = countingFs({ dirs: ['C:\\workspace', 'C:\\workspace\\sub'] });
  const tree = fakeWinTree({ 'C:\\': ['workspace'], 'C:\\workspace': ['a.txt', 'sub', { link: 'jlink' }, { link: 'flink' }] });
  const tools = createFsTools({
    fs,
    platform: 'win32',
    cwd: { known: true, path: 'C:\\workspace' },
    driveTypes: fakeDriveTypes({ C: 'local' }),
    dirEntries: tree,
    nodeLstat: async (target) => {
      const name = String(target).split('\\').pop();
      return { isSymbolicLink: () => false, isDirectory: () => name === 'sub', isFile: () => name !== 'sub', size: name === 'a.txt' ? 7 : 0 };
    },
  });
  const listed = await tools.execute('list_dir', { path: 'C:\\workspace' });
  assert.equal(listed.status, 'ok');
  assert.equal(fs.calls.listDir, 0, '存在链接子项时不调用 ctx.fs.listDir（宿主会 realpath.native 跟随到目标）');
  assert.deepEqual(listed.entries, [
    { name: 'a.txt', type: 'file', size: 7 },
    { name: 'flink', type: 'symlink', size: undefined },
    { name: 'jlink', type: 'symlink', size: undefined },
    { name: 'sub', type: 'directory', size: undefined },
  ], '只有文件带 size，链接只报 symlink，按名称排序');
  assert.equal(listed.linksSkipped, 2);
  assert.match(listed.note, /含 2 个链接项，未解析目标/u);
  // 分页语义不变：从 offset 续列。
  const page = await tools.execute('list_dir', { path: 'C:\\workspace', offset: 2, limit: 2 });
  assert.deepEqual(page.entries.map((entry) => entry.name), ['jlink', 'sub']);
  assert.equal(page.nextOffset, undefined);
  // 没有链接子项时仍按现有路径调用宿主 listDir，保留宿主返回的 type/size。
  const plainFs = countingFs({ dirs: ['C:\\workspace'] });
  plainFs.listDir = async () => { plainFs.calls.listDir += 1; return [{ name: 'b.txt', type: 'file', size: 3, target: {} }]; };
  const plain = createFsTools({ fs: plainFs, platform: 'win32', cwd: { known: true, path: 'C:\\workspace' }, driveTypes: fakeDriveTypes({ C: 'local' }), dirEntries: fakeWinTree({ 'C:\\': ['workspace'], 'C:\\workspace': ['b.txt'] }) });
  const plainListed = await plain.execute('list_dir', { path: 'C:\\workspace' });
  assert.equal(plainFs.calls.listDir, 1);
  assert.deepEqual(plainListed.entries, [{ name: 'b.txt', type: 'file', size: 3 }]);
  assert.equal(plainListed.linksSkipped, undefined);
});

test('ISS-627：walk 按目录项识别链接——链接目录计入 symlinkDirsSkipped 不进入，链接文件计入 symlinkFilesSkipped 不读取；普通文件经 resolve 读取', async () => {
  const fs = countingFs({ dirs: ['C:\\workspace', 'C:\\workspace\\ok'] });
  const tree = fakeWinTree({
    'C:\\': ['workspace'],
    'C:\\workspace': ['a.txt', 'ok', { link: 'jdir' }, { link: 'flink' }],
    'C:\\workspace\\ok': ['hit.txt'],
    'C:\\workspace\\jdir': ['needle.txt'],
  });
  const resolvedPaths = [];
  fs.resolve = async (raw) => {
    fs.calls.resolve += 1;
    const key = String(raw);
    resolvedPaths.push(key);
    return { targetKey: key, displayPath: key };
  };
  let readTextCalls = 0;
  fs.readText = async (target) => {
    readTextCalls += 1;
    return String(target.targetKey).endsWith('hit.txt') ? 'needle here\n' : 'nothing\n';
  };
  const tools = createFsTools({
    fs,
    platform: 'win32',
    cwd: { known: true, path: 'C:\\workspace' },
    driveTypes: fakeDriveTypes({ C: 'local' }),
    dirEntries: tree,
    // 联结点的 readlink 以 EINVAL 失败 → 目录链接；其余链接按文件链接。
    nodeReadlink: async (target) => {
      if (String(target).endsWith('jdir')) throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
      return 'C:\\elsewhere\\file.txt';
    },
    nodeLstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, size: 11 }),
  });
  const found = await tools.execute('search_files', { path: 'C:\\workspace', query: 'needle' });
  assert.equal(found.status, 'ok');
  assert.deepEqual(found.hits.map((hit) => hit.path), ['C:\\workspace\\ok\\hit.txt'], '链接目录内的文件不被扫描；显示路径沿用 Windows 分隔符');
  assert.equal(found.symlinkDirsSkipped, 1, '目录联结点计入目录链接');
  assert.equal(found.symlinkFilesSkipped, 1, '链接文件计入文件链接');
  assert.equal(found.dirs, 2, '只进入根目录与 ok');
  assert.equal(fs.calls.listDir, 0, '遍历不再调用宿主 listDir');
  assert.equal(fs.calls.lstat, 0);
  assert.equal(resolvedPaths.some((item) => /(?:jdir|flink)/u.test(item)), false, '链接子项不对它调用 ctx.fs.resolve');
  assert.ok(resolvedPaths.includes('C:\\workspace\\ok'), '需要进入的子目录由 resolve 取目标');
  assert.equal(readTextCalls, 2, 'a.txt 与 ok/hit.txt 被读取，链接目标没有读');
  const found2 = await tools.execute('find_files', { path: 'C:\\workspace', pattern: '**/*.txt' });
  assert.deepEqual(found2.results.map((item) => item.path), ['C:\\workspace\\a.txt', 'C:\\workspace\\ok\\hit.txt']);
  assert.equal(found2.symlinkDirsSkipped, 1);
  assert.equal(found2.symlinkFilesSkipped, 1);
});

test('ISS-627：POSIX 符号链接走同一目录项识别——祖先段/最终段拒绝、list_dir 子项只报 symlink、遍历不进入', async () => {
  const files = { '/w/src/a.ts': 'needle here\n', '/w/dir/target.txt': 'needle dir\n' };
  const fs = memFs(files, { symlinkDirs: { '/w/src/linkdir': '/w/dir', '/w/rootlink': '/w/dir' }, symlinkFiles: ['/w/src/link.txt'] });
  // 普通子项的 type/size 在 Node 侧用 lstat 取；内存替身没有真实目录，按同一映射提供 Stats 形态。
  const nodeLstat = async (absolute) => {
    const info = await fs.lstat(absolute);
    if (info === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return { isSymbolicLink: () => false, isDirectory: () => info.type === 'directory', isFile: () => info.type === 'file', size: info.size };
  };
  // POSIX 上链接的目标类型：readlink 给出目标路径，再对目标 lstat（只取类型，不读内容）。
  const targets = { '/w/src/linkdir': '/w/dir', '/w/rootlink': '/w/dir', '/w/src/link.txt': '/w/src/a.ts' };
  const nodeReadlink = async (absolute) => {
    const target = targets[absolute];
    if (target === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return target;
  };
  const tools = createFsTools({ fs, platform: 'linux', cwd: { known: true, path: '/w' }, dirEntries: fs.dirents, nodeLstat, nodeReadlink });
  // 祖先段是符号链接。
  const ancestor = await tools.execute('read_file', { path: '/w/rootlink/target.txt' });
  assert.equal(ancestor.code, 'PATH_SYMLINK_UNSUPPORTED');
  assert.equal(ancestor.linkPath, '/w/rootlink');
  assert.equal(fs.calls.resolve, 0);
  // 最终段是符号链接：read 拒绝；file_info 保留 POSIX 既有行为，报告目标类型。
  const final = await tools.execute('read_file', { path: '/w/src/link.txt' });
  assert.equal(final.code, 'PATH_SYMLINK_UNSUPPORTED');
  const info = await tools.execute('file_info', { path: '/w/src/linkdir' });
  assert.equal(info.type, 'symlink');
  assert.equal(info.symlink, true);
  assert.equal(info.resolved.exists, true);
  assert.equal(info.resolved.type, 'directory', 'POSIX 上 file_info 仍报告链接目标是否存在与类型');
  // list_dir 含链接子项。
  const listed = await tools.execute('list_dir', { path: '/w/src' });
  assert.equal(fs.calls.listDir, 0);
  assert.deepEqual(listed.entries.map((entry) => [entry.name, entry.type]), [['a.ts', 'file'], ['link.txt', 'symlink'], ['linkdir', 'symlink']]);
  assert.match(listed.note, /含 2 个链接项，未解析目标/u);
  // 遍历不进入链接目录、不读链接文件。
  const readBefore = fs.calls.readText;
  const found = await tools.execute('search_files', { path: '/w/src', query: 'needle' });
  assert.deepEqual(found.hits.map((hit) => hit.path), ['/w/src/a.ts'], '链接目录内的文件与链接文件都不被读取');
  assert.equal(fs.calls.readText, readBefore + 1);
  assert.equal(found.symlinkDirsSkipped, 1, '符号链接目录：readlink 目标 lstat 为目录');
  assert.equal(found.symlinkFilesSkipped, 1, '符号链接文件');
});

test('ISS-627：真实 Windows 目录联结点（临时目录）——祖先段/最终段由目录项识别，list_dir 子项只报 symlink，不走宿主 realpath', { skip: process.platform !== 'win32' }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'afm-junction-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const target = join(base, 'target');
  mkdirSync(target);
  writeFileSync(join(target, 'secret.txt'), 'from target\n');
  writeFileSync(join(base, 'plain.txt'), 'plain\n');
  let link;
  try {
    link = join(base, 'lnk');
    symlinkSync(target, link, 'junction');
  } catch (error) {
    t.skip(`本环境不能创建目录联结点：${error.code ?? error.message}`);
    return;
  }
  // 核实测试链接确实指向同一份本地合成目标，不要求不同 Node 版本的 lstat 返回相同类型。
  assert.equal(realpathSync.native(link), realpathSync.native(target));
  assert.equal(readdirSync(base, { withFileTypes: true }).find((entry) => entry.name === 'lnk').isSymbolicLink(), true);

  const host = realFs();
  const resolveCalls = [];
  const fs = { ...host, resolve: async (raw, opts) => { resolveCalls.push(String(raw)); return host.resolve(raw, opts); } };
  const tools = createFsTools({ fs, platform: 'win32', cwd: { known: true, path: base }, driveTypes: fakeDriveTypes({ [base[0].toUpperCase()]: 'local' }), dirEntries: (dir) => readdirAsync(dir, { withFileTypes: true }) });
  // 最终段是联结点。
  const fileInfo = await tools.execute('file_info', { path: link });
  assert.equal(fileInfo.type, 'symlink', `本地联结点查询应报告链接类型；实际状态=${fileInfo.status ?? '未提供'}，错误码=${fileInfo.code ?? '未提供'}，宿主解析次数=${resolveCalls.length}`);
  assert.equal(fileInfo.symlink, true);
  assert.equal(Object.hasOwn(fileInfo, 'resolved'), false);
  assert.equal((await tools.execute('read_file', { path: join(link, 'secret.txt') })).code, 'PATH_SYMLINK_UNSUPPORTED', '祖先段是联结点');
  assert.equal(resolveCalls.length, 0, '联结点路径不调用 ctx.fs.resolve');
  // list_dir 子项。
  const listed = await tools.execute('list_dir', { path: base });
  assert.equal(listed.status, 'ok');
  assert.equal(listed.linksSkipped, 1);
  assert.deepEqual(listed.entries.find((entry) => entry.name === 'lnk'), { name: 'lnk', type: 'symlink', size: undefined });
  assert.equal(listed.entries.find((entry) => entry.name === 'plain.txt').size, 6, '普通文件带 size');
  assert.equal(listed.entries.find((entry) => entry.name === 'target').size, undefined, '目录不带 size');
  // 遍历不进入联结点：与联结点并列的真实 target 目录照常扫描，经联结点路径的读取一次也没有。
  const readTexts = [];
  const fs2 = { ...fs, readText: async (target, signal) => { readTexts.push(String(target?.targetKey ?? target)); return host.readText(target, signal); } };
  const tools2 = createFsTools({ fs: fs2, platform: 'win32', cwd: { known: true, path: base }, driveTypes: fakeDriveTypes({ [base[0].toUpperCase()]: 'local' }), dirEntries: (dir) => readdirAsync(dir, { withFileTypes: true }) });
  const found = await tools2.execute('search_files', { path: base, query: 'from' });
  assert.equal(found.status, 'ok');
  assert.deepEqual(found.hits.map((hit) => hit.path.replace(/\\/gu, '/').split('/').slice(-2).join('/')), ['target/secret.txt'], '命中来自真实 target 目录，不是联结点');
  assert.equal(found.symlinkDirsSkipped, 1, '联结点按目录链接计数（readlink 以 EINVAL 失败）');
  assert.equal(found.symlinkFilesSkipped, 0);
  assert.equal(readTexts.some((item) => item.includes('lnk')), false, '没有任何读取经联结点');
  assert.ok(readTexts.some((item) => item.endsWith('plain.txt')));
  // 对照：不经联结点的真实路径照常可读。
  assert.equal((await tools2.execute('read_file', { path: join(target, 'secret.txt') })).content, 'from target\n');
});

// ── 辅助替身 ─────────────────────────────────────────────────────────────
/**
 * Windows 目录项替身：按父目录给出子项名；`{ link: name }` 表示符号链接或目录联结点（`isSymbolicLink()` 为真），
 * 其余按名字推断类型（带扩展名且不在树里的按文件，出现在树键里的按目录）。大小写不敏感匹配父目录。
 */
function fakeWinTree(tree) {
  const normalize = (dir) => String(dir).replace(/\//gu, '\\').replace(/\\+$/u, '').toLowerCase() || '\\';
  const dirKeys = new Map(Object.keys(tree).map((key) => [normalize(key), key]));
  return async (dir) => {
    const key = dirKeys.get(normalize(dir));
    if (key === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return tree[key].map((item) => {
      if (typeof item === 'object' && item !== null) return { name: item.link, isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
      const isDir = dirKeys.has(normalize(`${dir}\\${item}`));
      return { name: item, isSymbolicLink: () => false, isDirectory: () => isDir, isFile: () => !isDir };
    });
  };
}

test('ISS-627：POSIX 不启用 Windows 规则，//host/share 按普通路径处理', async () => {
  const fs = countingFs();
  const tools = createFsTools({ fs, platform: 'linux', cwd: { known: true, path: '/work' } });
  const result = await tools.execute('read_file', { path: '//host/share/a.txt' });
  assert.equal(result.status, 'ok');
  assert.ok(fs.calls.resolve >= 1);
});

test('ISS-627：盘符表只查一次并缓存（含失败），脚本固定且不读映射目标', async () => {
  const table = JSON.stringify([
    { DeviceID: 'C:', DriveType: 3 },
    { DeviceID: 'Z:', DriveType: 4 },
    { DeviceID: 'Q:', DriveType: 0 },
  ]);
  const { spawnImpl, calls } = fakeSpawn(() => fakeChildProcess({ stdout: table }));
  const drives = createDriveTypes({ platform: 'win32', spawnImpl, exists: () => true });
  assert.deepEqual(await drives.lookup('C'), { class: 'local', source: 'query' });
  assert.deepEqual(await drives.lookup('Z'), { class: 'network', source: 'cache' });
  assert.deepEqual(await drives.lookup('Q'), { class: 'unknown', source: 'cache' });
  assert.deepEqual(await drives.lookup('X'), { class: 'unknown', source: 'cache' }, '未列出的盘符（如 subst）不可确认');
  assert.equal(calls.length, 1, '每次审查至多查询一次');
  assert.equal(calls[0].command.toLowerCase(), 'c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe');
  assert.ok(calls[0].args.includes('-NoProfile'));
  assert.ok(calls[0].args.includes('-NonInteractive'));
  assert.match(calls[0].args.at(-1), /Win32_LogicalDisk -Property DeviceID,DriveType/u);
  assert.doesNotMatch(calls[0].args.at(-1), /ProviderName|CommandLine|server/u, '不读取映射目标或其他属性');
  assert.equal(calls[0].options.env.PSModulePath.endsWith('WindowsPowerShell\\v1.0\\Modules'), true);
  assert.deepEqual([...parseDriveTable(table).entries()], [['C', 'local'], ['Z', 'network'], ['Q', 'unknown']]);
  // 查询失败同样缓存：不再重试，lookup 返回 unknown/unavailable。
  const failedSpawn = fakeSpawn(() => fakeErrorChild(Object.assign(new Error('spawn EPERM'), { code: 'EPERM' })));
  const failed = createDriveTypes({ platform: 'win32', spawnImpl: failedSpawn.spawnImpl, exists: () => true });
  assert.deepEqual(await failed.lookup('C'), { class: 'unknown', source: 'unavailable' });
  assert.deepEqual(await failed.lookup('D'), { class: 'unknown', source: 'unavailable' });
  assert.equal(failedSpawn.calls.length, 1);
  const missing = createDriveTypes({ platform: 'win32', exists: () => false });
  assert.deepEqual(await missing.lookup('C'), { class: 'unknown', source: 'unavailable' });
  assert.equal(missing.state.queries, 0, 'PowerShell 缺失时不启动查询');
});

// ── ISS-629：受监督固定命令的停止核对 ─────────────────────────────────────
// 停止路径等待退出与再核都只挂产品侧 unref 计时器，而这里的替身子进程是纯 EventEmitter、
// 不持有进程句柄；测试自己的 abort 计时器触发完以后，进程里就没有任何 ref 句柄。
// 单进程运行器（run-new-core.mjs，isolation=none）不持有全局等待句柄，Node 22 下事件循环
// 会在此排空，node:test 随即取消本文件及其后全部待决用例（Node 24 的运行器自身持有句柄，
// 看不出问题）。所以等待 runFixedCommand 的结果及其 residualWait 一律套 withBoundedWait：
// 由测试体持有有界 ref 计时器，产品一旦真的挂住则以 TEST_WAIT_TIMEOUT 失败，而不是排空。
// 实跑用例（下方 DSAFM_RUN_REAL_LOCAL_STATE 门控）用真实子进程，其句柄本身维持事件循环，不套。
test('ISS-629：POSIX 取消按进程组停止，kill(-pgid) 探测确认无残留', async () => {
  const signals = [];
  const killImpl = (pid, signal) => {
    signals.push([pid, signal]);
    if (signal === 0) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
  };
  const child = fakeHangingChild(5150);
  const controller = new AbortController();
  const pending = runFixedCommand({
    command: '/bin/ps',
    args: [],
    platform: 'linux',
    spawnImpl: () => child,
    killImpl,
    signal: controller.signal,
    timeoutMs: 5000,
    stopBudgets: { directExitMs: 10, forceExitMs: 10, totalMs: 200 },
  });
  setTimeout(() => controller.abort(), 5);
  const result = await withBoundedWait(() => pending);
  assert.equal(result.cancelled, true);
  assert.equal(result.stop.reason, 'cancelled');
  assert.equal(result.stop.method, 'group-kill');
  assert.equal(result.stop.direct, 'exited');
  assert.equal(result.stop.descendants, 'none-observed');
  assert.ok(result.stop.waitedMs < 500, `有界等待：${result.stop.waitedMs}ms`);
  assert.ok(signals.some(([pid, signal]) => pid === -5150 && signal === 'SIGTERM'));
  assert.ok(signals.some(([pid, signal]) => pid === -5150 && signal === 'SIGKILL'));
  assert.equal(result.residual, undefined);
});

test('ISS-629：POSIX 组内仍有进程时如实登记残留；有界再核仍存在则 unconfirmed', async () => {
  const killImpl = (pid, signal) => {
    if (signal === 0) return true; // 组一直存在
  };
  const child = fakeHangingChild(5250);
  const controller = new AbortController();
  const pending = runFixedCommand({
    command: '/bin/ps',
    args: [],
    platform: 'linux',
    spawnImpl: () => child,
    killImpl,
    signal: controller.signal,
    stopBudgets: { directExitMs: 10, forceExitMs: 10, totalMs: 200, residualPollMs: 5, residualMaxMs: 20 },
  });
  setTimeout(() => controller.abort(), 5);
  const result = await withBoundedWait(() => pending);
  assert.equal(result.cancelled, true);
  assert.equal(result.stop.descendants, 'unconfirmed');
  assert.equal(result.residual, true);
  assert.equal(typeof result.residualWait?.then, 'function');
  const settled = await withBoundedWait(() => result.residualWait);
  assert.equal(settled.status, 'unconfirmed');
  assert.ok(settled.waitedMs <= 120, `再核有界：${settled.waitedMs}ms`);
  assert.deepEqual(result.stop.pids, [5250]);
});

test('ISS-629：Windows 用 taskkill /T /F 并按前后快照核对后代；后代消失记为 exited', async () => {
  const main = fakeHangingChild(4242);
  const pre = metadataLines([{ pid: 4243, parentPid: 4242, startedAt: '2026-01-01T00:00:00.000Z' }]);
  const { spawnImpl, calls } = fakeSpawn((command, args, options, index) => {
    if (index === 0) return main;
    if (command.endsWith('taskkill.exe')) {
      setImmediate(() => { main.emit('exit', 0, null); main.emit('close', 0, null); });
      return fakeChildProcess({ stdout: '', code: 0 });
    }
    if (args.includes('-Command') && String(args.at(-1)).includes('parentPid')) {
      // 第一次快照有后代，第二次没有。
      return fakeChildProcess({ stdout: calls.filter((call) => String(call.args.at(-1) ?? '').includes('parentPid')).length === 1 ? pre : '' });
    }
    return fakeChildProcess({ stdout: '' });
  });
  const controller = new AbortController();
  const pending = runFixedCommand({
    command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', 'main-script'],
    platform: 'win32',
    spawnImpl,
    signal: controller.signal,
    stopBudgets: { snapshotMs: 100, directExitMs: 100, forceExitMs: 100, postSnapshotMs: 100, totalMs: 500 },
  });
  setTimeout(() => controller.abort(), 5);
  const result = await withBoundedWait(() => pending);
  assert.equal(result.cancelled, true);
  assert.equal(result.stop.method, 'taskkill-tree');
  assert.equal(result.stop.direct, 'exited');
  assert.equal(result.stop.descendants, 'exited');
  assert.equal(result.residual, undefined);
  const taskkillCall = calls.find((call) => call.command.endsWith('taskkill.exe'));
  assert.deepEqual(taskkillCall.args, ['/PID', '4242', '/T', '/F']);
  const snapshotCalls = calls.filter((call) => String(call.args.at(-1) ?? '').includes('parentPid'));
  assert.equal(snapshotCalls.length, 2, '停止前后各一次只读快照');
  assert.doesNotMatch(snapshotCalls[0].args.join(' '), /CommandLine/u);
});

test('ISS-629：Windows 停止后快照失败或后代仍存在都记为 unconfirmed，不假报已清理', async () => {
  const main = fakeHangingChild(4342);
  const pre = metadataLines([{ pid: 4343, parentPid: 4342, startedAt: 'S1' }]);
  const post = metadataLines([{ pid: 4343, parentPid: 4342, startedAt: 'S1' }]);
  let snapshotCount = 0;
  const { spawnImpl } = fakeSpawn((command, args, options, index) => {
    if (index === 0) return main;
    if (command.endsWith('taskkill.exe')) {
      setImmediate(() => { main.emit('exit', 0, null); main.emit('close', 0, null); });
      return fakeChildProcess({ stdout: '', code: 0 });
    }
    if (String(args.at(-1) ?? '').includes('parentPid')) {
      snapshotCount += 1;
      return fakeChildProcess({ stdout: snapshotCount === 1 ? pre : post });
    }
    return fakeChildProcess({ stdout: '' });
  });
  const controller = new AbortController();
  const pending = runFixedCommand({
    command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', 'main-script'],
    platform: 'win32',
    spawnImpl,
    killImpl: () => true,
    signal: controller.signal,
    stopBudgets: { snapshotMs: 100, directExitMs: 100, forceExitMs: 100, postSnapshotMs: 100, totalMs: 500, residualPollMs: 5, residualMaxMs: 20 },
  });
  setTimeout(() => controller.abort(), 5);
  const result = await withBoundedWait(() => pending);
  assert.equal(result.stop.descendants, 'unconfirmed');
  assert.equal(result.residual, true);
  assert.deepEqual(result.stop.pids, [4343]);
  assert.equal((await withBoundedWait(() => result.residualWait)).status, 'unconfirmed');
});

test('ISS-629：快照脚本失败时后代状态为 unconfirmed，不按 taskkill 返回 0 当作已退出', async () => {
  const main = fakeHangingChild(4442);
  const { spawnImpl } = fakeSpawn((command, args, options, index) => {
    if (index === 0) return main;
    if (command.endsWith('taskkill.exe')) {
      setImmediate(() => { main.emit('exit', 0, null); main.emit('close', 0, null); });
      return fakeChildProcess({ stdout: '', code: 0 });
    }
    return fakeChildProcess({ stderr: 'snapshot denied', code: 5 });
  });
  const controller = new AbortController();
  const pending = runFixedCommand({
    command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', 'main-script'],
    platform: 'win32',
    spawnImpl,
    signal: controller.signal,
    stopBudgets: { snapshotMs: 100, directExitMs: 100, forceExitMs: 100, postSnapshotMs: 100, totalMs: 500, residualPollMs: 5, residualMaxMs: 20 },
  });
  setTimeout(() => controller.abort(), 5);
  const result = await withBoundedWait(() => pending);
  assert.equal(result.stop.direct, 'exited');
  assert.equal(result.stop.descendants, 'unconfirmed');
  assert.equal(result.residual, true);
  await withBoundedWait(() => result.residualWait);
});

test('ISS-629：停止核对自身命令使用 direct 模式，不再递归树核对', async () => {
  const main = fakeHangingChild(4542);
  const { spawnImpl, calls } = fakeSpawn((command, args, options, index) => (index === 0 ? main : fakeChildProcess({ stdout: '' })));
  const controller = new AbortController();
  const pending = runFixedCommand({
    command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', 'main-script'],
    platform: 'win32',
    spawnImpl,
    signal: controller.signal,
    stopMode: 'direct',
    stopBudgets: { directExitMs: 50, forceExitMs: 50, totalMs: 200 },
  });
  setTimeout(() => controller.abort(), 5);
  const result = await withBoundedWait(() => pending);
  assert.equal(result.cancelled, true);
  assert.equal(result.stop.method, 'direct-kill');
  assert.equal(result.stop.descendants, 'not-observed');
  assert.equal(calls.length, 1, 'direct 模式不启动快照或 taskkill');
});

test('ISS-629：固定命令正常完成与输出超限交回结构化结果', async () => {
  const normal = await withBoundedWait(() => runFixedCommand({ command: '/bin/true', args: [], platform: 'linux', spawnImpl: () => fakeChildProcess({ stdout: 'ok' }) }));
  assert.equal(normal.stdout, 'ok');
  assert.equal(normal.cancelled, false);
  assert.equal(normal.stop, undefined);
  const oversized = await withBoundedWait(() => runFixedCommand({
    command: '/bin/ps',
    args: [],
    platform: 'linux',
    spawnImpl: () => fakeChildProcess({ stdout: 'x'.repeat(100) }),
    maxOutputBytes: 10,
    killImpl: () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); },
    stopBudgets: { directExitMs: 10, forceExitMs: 10, totalMs: 100 },
  }));
  assert.equal(oversized.truncated, true);
  assert.ok(oversized.stop !== undefined);
  assert.equal(oversized.stop.reason, 'truncated');
});

test('ISS-629：快照解析与后代比较按启动时间识别 pid 复用', () => {
  const rows = parseProcessSnapshot('{"pid":1,"parentPid":0,"startedAt":"A"}\nnot-json\n{"pid":2,"parentPid":1,"startedAt":"B"}\n');
  assert.deepEqual(rows, [
    { pid: 1, parentPid: 0, startedAt: 'A' },
    { pid: 2, parentPid: 1, startedAt: 'B' },
  ]);
  assert.deepEqual(descendantsOf(1, rows).map((row) => row.pid), [2]);
  assert.deepEqual(compareDescendants([{ pid: 2, startedAt: 'B' }], [{ pid: 2, startedAt: 'B' }]), [2], '同 pid 同启动时间仍存在');
  assert.deepEqual(compareDescendants([{ pid: 2, startedAt: 'B' }], [{ pid: 2, startedAt: 'C' }]), [], '启动时间不同视为已换替');
  assert.deepEqual(compareDescendants([{ pid: 2, startedAt: null }], [{ pid: 2, startedAt: null }]), [2], '无法比较时保守算未退出');
  assert.equal(groupProbe(999, () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); }), 'gone');
  assert.equal(groupProbe(999, () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); }), 'alive');
  assert.equal(defaultStopBudgets.totalMs, 4000);
  assert.equal(defaultStopBudgets.directExitMs, 700);
  assert.equal(defaultStopBudgets.forceExitMs, 800);
  assert.equal(defaultStopBudgets.residualPollMs, 250);
  assert.equal(defaultStopBudgets.residualMaxMs, 5000, '复核窗口上限 5 秒：250ms 间隔约 20 次');
  assert.equal(defaultStopBudgets.residualTrackMs, 300000, '追踪时限默认 5 分钟');
  assert.equal(UNCONFIRMED_RESIDUAL_MAX, 4);
});

test('ISS-629：未知残留存活探测只用 kill(pid,0)——存在/ESRCH/EPERM/其他错误/空集合分别判读', () => {
  const calls = [];
  const kill = (pid, sig) => {
    calls.push([pid, sig]);
    if (pid === 1) return true;
    throw Object.assign(new Error(`code-${pid}`), { code: pid === 2 ? 'ESRCH' : pid === 3 ? 'EPERM' : 'EIO' });
  };
  assert.equal(probePids([1], kill), 'alive', '不抛错即存在');
  assert.equal(probePids([2], kill), 'gone', 'ESRCH 即不存在');
  assert.equal(probePids([3], kill), 'alive', 'Windows EPERM＝存在但无权限发信号');
  assert.equal(probePids([4], kill), 'unknown', '其他错误按无法核实，既不按存活也不按退出');
  assert.equal(probePids([2, 1], kill), 'alive', '任一存在即存在');
  assert.equal(probePids([2, 4], kill), 'unknown', '没有确认存在且有探测报错');
  assert.equal(probePids([2, 2], kill), 'gone', '全部 ESRCH 才是不存在');
  assert.equal(probePids([], kill), 'empty', '空集合对“全部消失”恒真，不参与探测');
  assert.equal(probePids(undefined, kill), 'empty');
  assert.equal(probePids([0, -1, 1.5, '7'], kill), 'empty', '非正整数 PID 被过滤');
  assert.ok(calls.every(([, sig]) => sig === 0), '只发信号 0，不真正发信号');
  assert.ok(calls.every(([pid]) => pid > 0 && Number.isInteger(pid)));
});

test('ISS-629：process_list 在未知残留计数达上限时于启动任何子进程之前返回 PROCESS_RESIDUAL_LIMIT；其他工具照常', async () => {
  const { spawnImpl, calls } = fakeSpawn((command, args) => fakeChildProcess({ stdout: '', code: 0 }));
  let atLimit = false;
  const tools = createReviewTools({
    fs: countingFs(),
    binding: { cwdKnown: true, cwd: 'C:/workspace', sessionId: 's1' },
    localPlatform: 'win32',
    localSpawn: spawnImpl,
    driveTypes: fakeDriveTypes({ C: 'local' }),
    language: 'zh',
    residuals: { limitReached: () => atLimit },
  });
  // 未达上限：process_list 正常启动查询。
  const normal = await tools.execute('process_list', { match: 'node' });
  assert.notEqual(normal.payload?.code, 'PROCESS_RESIDUAL_LIMIT');
  assert.ok(calls.length > 0, '未达上限时实际执行查询');
  const before = calls.length;
  atLimit = true;
  const rejected = await tools.execute('process_list', { match: 'node' });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.payload.code, 'PROCESS_RESIDUAL_LIMIT');
  assert.equal(rejected.payload.reason, 'residual-limit');
  assert.equal(rejected.payload.residualLimit, true);
  assert.equal(calls.length, before, '达上限：零 spawn');
  // 模型可见句就是设计给出的建议句本身：不补尾句、不改写，定稿前只在交付说明里登记。
  assert.match(rejected.payload.message, /^仍有未确认退出的后台调查。?$/u);
  assert.doesNotMatch(rejected.text, /其他调查与本次审批的结算不受影响/u);
  // 非法参数仍先于上限判定（不因上限把参数错误改写成残留上限）。
  const invalid = await tools.execute('process_list', { pid: 1, match: 'x' });
  assert.equal(invalid.payload.code, 'INVALID_ARGUMENTS');
  // 其他调查工具不受影响。
  const info = await tools.execute('file_info', { path: 'C:/workspace/probe.txt' });
  assert.notEqual(info.payload?.code, 'PROCESS_RESIDUAL_LIMIT');
  assert.equal(info.payload.status, 'ok');
  // 英文审查语言下同一稳定码给英文句。
  const enTools = createReviewTools({
    fs: undefined,
    localPlatform: 'win32',
    localSpawn: spawnImpl,
    language: 'en',
    residuals: { limitReached: () => true },
  });
  const en = await enTools.execute('process_list', { match: 'node' });
  assert.equal(en.payload.code, 'PROCESS_RESIDUAL_LIMIT');
  assert.match(en.payload.message, /^A background investigation has not confirmed its exit\.?$/u);
  // 摘要按稳定码进入调查记录。
  const entry = investigationEntryOf('process_list', rejected);
  assert.equal(entry.status, 'error');
  assert.equal(entry.code, 'PROCESS_RESIDUAL_LIMIT');
  assert.equal(entry.range, undefined, '被拒的调用没有实际查询，不记从未执行的 pid/match 范围');
});

test('ISS-629 实跑（需允许 spawn；DSAFM_RUN_REAL_LOCAL_STATE=1）：取消后父子进程都不可见', {
  skip: process.env.DSAFM_RUN_REAL_LOCAL_STATE !== '1',
}, async (t) => {
  const script = [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "process.stdout.write(JSON.stringify({ pid: process.pid, child: child.pid }));",
    "setInterval(() => {}, 1000);",
  ].join(' ');
  const controller = new AbortController();
  const pending = runFixedCommand({
    command: process.execPath,
    args: ['-e', script],
    platform: process.platform,
    signal: controller.signal,
    timeoutMs: 10000,
  });
  // 等到父进程已输出子 pid；真实进程间通信不依赖固定命令内部协议，只观察测试脚本。
  let output = '';
  await new Promise((resolve) => setTimeout(resolve, 1500));
  controller.abort();
  const result = await pending;
  if (result.spawnError !== undefined) {
    t.skip(`本环境不能启动真实子进程：${result.spawnError.code ?? result.spawnError.message}`);
    return;
  }
  output = result.stdout;
  const match = output.match(/\{"pid":(\d+),"child":(\d+)\}/u);
  assert.ok(match !== null, `测试脚本应输出父子 pid：${JSON.stringify(output)}`);
  assert.equal(result.cancelled, true);
  assert.equal(result.stop.direct, 'exited');
  assert.equal(result.stop.descendants, 'exited', JSON.stringify(result.stop));
  for (const pid of [Number(match[1]), Number(match[2])]) {
    assert.throws(() => process.kill(pid, 0), (error) => error.code === 'ESRCH', `pid ${pid} 应已退出`);
  }
});

// ── 辅助替身 ─────────────────────────────────────────────────────────────
/** 真实目录项读取（Node `fs.readdir`，只读目录项属性）。 */
const readdirAsync = (dir, options) => fsPromises.readdir(dir, options);

test('ISS-627：8.3 短名形态判定与 pathLinkOf 的分段结果', async () => {
  assert.equal(isShortNameShape('PROGRA~1'), true);
  assert.equal(isShortNameShape('LONGFI~1.TXT'), true);
  assert.equal(isShortNameShape('backup~old.txt'), false, '含 ~ 但不是短名形态');
  assert.equal(isShortNameShape('a1'), false);
  assert.equal(isShortNameShape(''), false);
  const tree = fakeWinTree({ 'C:\\': ['workspace'], 'C:\\workspace': ['a.txt', { link: 'j' }] });
  assert.deepEqual(await pathLinkOf('C:\\workspace\\a.txt', { platform: 'win32', dirEntries: tree }), { absolutePath: 'C:\\workspace\\a.txt' });
  assert.deepEqual((await pathLinkOf('C:\\workspace\\j', { platform: 'win32', dirEntries: tree })).link, { type: 'symlink', path: 'C:\\workspace\\j', final: true });
  assert.equal((await pathLinkOf('C:\\workspace\\nope', { platform: 'win32', dirEntries: tree })), undefined, '普通不存在交给 resolve');
  assert.equal((await pathLinkOf('C:\\workspace\\PROGRA~1', { platform: 'win32', dirEntries: tree })).error.code, 'PATH_SEGMENT_UNVERIFIED');
  assert.equal(await pathLinkOf('relative', { platform: 'win32' }), undefined, '无 cwd 时不能解析相对路径，交回既有路径');
});

test('ISS-627：非本机 ctx.fs 前提——目录项识别依赖 Node 文件系统，宿主换成沙箱或远程文件服务时须改走宿主接口', async () => {
  // 前提写在 fs-tools.js 文件头：规则假定 ctx.fs 操作本机文件系统。这里固定两点：
  // 1）目录项提供者可注入，宿主更换时能整体替换而不改调用链；
  // 2）Node 侧目录项看不到的路径（父目录不可列）不会放行，也不会全面禁读。
  const fs = countingFs({ dirs: ['C:\\workspace'] });
  const seen = [];
  const tools = createFsTools({
    fs,
    platform: 'win32',
    cwd: { known: true, path: 'C:\\workspace' },
    driveTypes: fakeDriveTypes({ C: 'local' }),
    dirEntries: async (dir) => {
      seen.push(dir);
      return dir === 'C:\\' ? [{ name: 'workspace', isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false }] : [{ name: 'a.txt', isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }];
    },
  });
  assert.equal((await tools.execute('read_file', { path: 'C:\\workspace\\a.txt' })).status, 'ok');
  assert.deepEqual(seen, ['C:\\', 'C:\\workspace'], '逐段列出父目录');
  const head = await fsPromises.readFile(new URL('../lib/core/fs-tools.js', import.meta.url), 'utf8');
  assert.match(head, /假定 `ctx\.fs` 操作的是本机文件系统/u, '文件头写明前提');
  assert.match(head, /宿主换成沙箱或远程文件服务时/u, '文件头写明更换宿主时的识别缺口');
});

/** 记录调用的假 ctx.fs；resolve 返回不透明句柄，stat 默认报普通文件；`dirs` 里的路径按目录报。 */
function countingFs({ dirs = [] } = {}) {
  const directoryLike = new Set(dirs.map((item) => String(item).replace(/\//gu, '\\').toLowerCase()));
  const calls = { resolve: 0, lstat: 0, stat: 0, readText: 0, listDir: 0, readByteRange: 0 };
  const api = {
    calls,
    resolve: async (raw) => {
      calls.resolve += 1;
      return { targetKey: `k:${raw}`, displayPath: raw };
    },
    lstat: async () => {
      calls.lstat += 1;
      return { type: 'file', size: 5 };
    },
    stat: async (target) => {
      calls.stat += 1;
      const raw = String(target?.targetKey ?? target).replace(/^k:/u, '');
      return directoryLike.has(raw.replace(/\//gu, '\\').replace(/\\+$/u, '').toLowerCase())
        ? { type: 'directory' }
        : { type: 'file', size: 7 };
    },
    readText: async () => {
      calls.readText += 1;
      return 'content';
    },
    readByteRange: async (target, range) => {
      calls.readByteRange += 1;
      return new TextEncoder().encode('content'.slice(range.offset, range.offset + range.length));
    },
    listDir: async () => {
      calls.listDir += 1;
      return [];
    },
  };
  return api;
}

/** 假盘符表：未给出的盘符为 unknown。 */
function fakeDriveTypes(table) {
  return {
    lookup: async (letter) => ({ class: table[letter] ?? 'unknown', source: 'cache' }),
  };
}
