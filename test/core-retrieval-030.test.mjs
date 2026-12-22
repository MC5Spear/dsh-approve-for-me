// test/core-retrieval-030.test.mjs — WP-030：来源资格与截止、严格字节窗口、游标续读、材料 part 与受限来源边界。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFsTools } from '../lib/core/fs-tools.js';
import { createHistoryTools } from '../lib/core/history-tools.js';
import { createIntakeLedger } from '../lib/core/intake.js';
import { createRestrictedSources, isWithinRoot, restrictedSourceCode } from '../lib/core/restricted-sources.js';
import { createReviewTools } from '../lib/core/review-tools.js';
import { classifyEvent, sourceContext } from '../lib/core/sources.js';
import { eventIdentityOf } from '../lib/core/session-read.js';
import { BINARY, memFs } from './helpers/core-fs.mjs';

const linuxDriveTypes = () => ({
  lookup: async () => ({ class: 'local', source: 'injected' }),
  mountLookup: async () => ({ class: 'local', source: 'injected' }),
  state: { status: 'ok', failures: 0 },
  mountState: { status: 'ok' },
});
const createFsToolsOnLinux = (input) => createFsTools({ platform: 'linux', driveTypes: linuxDriveTypes(), ...input });
const createReviewToolsOnLinux = (input) => createReviewTools({ localPlatform: 'linux', driveTypes: linuxDriveTypes(), ...input });

// ── 来源与截止：宿主正式问答记录 ────────────────────────────────────────────

const questions = [{ id: 'q1', question: 'May I delete the build directory?', options: [{ label: 'Yes' }, { label: 'No' }] }];
const answers = [{ id: 'q1', selected: ['Yes'] }];
const askCallEvent = () => ({
  type: 'tool/call', seq: 0, time: 1,
  data: { turn: 1, step: 1, callId: 'c1', name: 'ask_user_question', arguments: JSON.stringify({ questions }) },
});
const askResultEvent = () => ({
  type: 'tool/result', seq: 1, time: 2, surfaceOp: 'append',
  data: { turn: 1, step: 1, message: {
    id: 't1', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, isError: false,
    content: [{ type: 'text', text: JSON.stringify({ answers }) }],
  } },
});
const replyEvent = (patch = {}) => ({
  type: 'user/message', seq: 1, time: 2, surfaceOp: 'append',
  data: { message: {
    id: 'm1', role: 'user', source: { kind: 'user-question-reply', callId: 'c1', outcome: 'answered' },
    content: [{ type: 'text', text: JSON.stringify({ callId: 'c1', questions, answers, ...patch }) }],
  } },
});
const foregroundContext = () => ({
  sessionId: 's1',
  calls: new Map([['c1', { name: 'ask_user_question', seq: 0, sessionId: 's1', arguments: JSON.stringify({ questions }) }]]),
});

test('问答来源：正式前台答复按配对原题直接采信；待答、空答复、错误与未配对仍是执行证据', () => {
  const qualified = classifyEvent(askResultEvent(), foregroundContext());
  assert.equal(qualified.category, 'user-authority');
  assert.equal(qualified.questionAnswer.qualified, true);
  assert.equal(qualified.questionAnswer.qualification.channel, 'foreground-tool-result');
  assert.equal(qualified.questionAnswer.gap, undefined);

  const pending = askResultEvent();
  pending.data.message.content = [{ type: 'text', text: JSON.stringify({ pending: true }) }];
  assert.equal(classifyEvent(pending, foregroundContext()).category, 'tool-evidence', '待答不是授权');
  const empty = askResultEvent();
  empty.data.message.content = [{ type: 'text', text: JSON.stringify({ answers: [] }) }];
  assert.equal(classifyEvent(empty, foregroundContext()).category, 'tool-evidence', '空答复不是授权');
  const errored = askResultEvent();
  errored.data.message.isError = true;
  assert.equal(classifyEvent(errored, foregroundContext()).category, 'tool-evidence', '错误结果不是授权');
  assert.equal(classifyEvent(askResultEvent(), { sessionId: 's1', calls: new Map() }).category, 'tool-evidence', '未配对原题不是授权');
  const other = askResultEvent();
  other.data.message.toolCallId = 'other';
  assert.equal(classifyEvent(other, foregroundContext()).category, 'tool-evidence', '其他工具结果不是授权');
});

test('问答来源：PTC 调度载荷按 start 配对原题直接采信；错误、待答、空答复与未配对仍是执行证据', () => {
  const dispatch = (patch = {}, content) => ({
    type: 'tool/ptc-dispatch', seq: 1, time: 2,
    data: {
      subCallId: 'c1', name: 'ask_user_question', arguments: JSON.stringify({ questions }),
      content: content ?? [{ type: 'text', text: JSON.stringify({ answers }) }], ...patch,
    },
  });
  const context = {
    sessionId: 's1',
    starts: new Map([['c1', { name: 'ask_user_question', seq: 0, sessionId: 's1', arguments: JSON.stringify({ questions }) }]]),
  };
  const qualified = classifyEvent(dispatch(), context);
  assert.equal(qualified.category, 'user-authority');
  assert.equal(qualified.questionAnswer.qualification.channel, 'ptc-dispatch');
  assert.equal(classifyEvent(dispatch({ isError: true }), context).category, 'tool-evidence');
  assert.equal(classifyEvent(dispatch({}, [{ type: 'text', text: JSON.stringify({ pending: true }) }]), context).category, 'tool-evidence');
  assert.equal(classifyEvent(dispatch({}, [{ type: 'text', text: JSON.stringify({ answers: [] }) }]), context).category, 'tool-evidence');
  assert.equal(classifyEvent(dispatch(), { sessionId: 's1', starts: new Map() }).category, 'tool-evidence');
});

test('迟到答复：配对原题且已入轮才建立授权；未入轮返回 unconsumed，伪造载荷仍是执行证据', () => {
  const context = {
    sessionId: 's1',
    starts: new Map([['c1', { name: 'ask_user_question', seq: 0, sessionId: 's1', arguments: JSON.stringify({ questions }) }]]),
  };
  const qualified = classifyEvent(replyEvent(), context);
  assert.equal(qualified.category, 'user-authority');
  assert.equal(qualified.questionAnswer.qualified, true);
  assert.equal(qualified.questionAnswer.qualification.channel, 'user-question-reply');

  const unconsumed = classifyEvent({ ...replyEvent(), surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 } }, context);
  assert.equal(unconsumed.category, 'task-context', '未进入任务上下文的迟到答复只作线索');
  assert.equal(unconsumed.gap, 'question-reply-unconsumed');

  assert.equal(classifyEvent(replyEvent({ callId: 'other' }), context).category, 'tool-evidence', '载荷 callId 不符不建立授权');
  assert.equal(classifyEvent(replyEvent(), { sessionId: 's1', starts: new Map() }).category, 'task-context', '未配对原题不建立授权');
  assert.equal(classifyEvent(replyEvent({ pending: true }), context).category, 'tool-evidence', '待答不是授权');
  assert.equal(classifyEvent(replyEvent({ answers: [] }), context).category, 'tool-evidence', '空答复不是授权');
});

test('接件快照：按 asked 上界封存，不再携带问答资格记录', () => {
  assert.equal('questionQualifications' in sourceContext({ sessionId: 's1', throughSeq: 5 }, 's1', 5), false);
  const session = { id: 's1', seq: 10, header: { id: 's1' } };
  const ledger = createIntakeLedger({ sessions: () => new Map([['s1', session]]), now: () => 1000 });
  assert.equal(ledger.recordQualification, undefined);
  ledger.onSessionEvent(session, { type: 'approval/asked', seq: 4, time: 4, data: { id: 'a1', toolName: 'pwsh', callId: 'c9' } });
  const first = ledger.resolve({ agent: { session }, toolName: 'pwsh', callId: 'c9' });
  assert.equal(first.approvalId, 'a1');
  assert.equal(first.throughSeq, 3);
  assert.equal('questionQualifications' in first, false);
  ledger.dispose();
  assert.equal(ledger.size(), 0);
});

// ── 严格 UTF-8 字节窗口与对象版本 ───────────────────────────────────────────

test('read_file：按字节窗口读取严格 UTF-8，跨字符留到下一窗口，字符内偏移与过小窗口明确报错', async () => {
  const fs = memFs({ '/w/u.txt': 'Aé中😀', '/w/crlf.txt': '\uFEFFa\r\nb', '/w/bin.dat': BINARY });
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' } });
  const first = await tools.execute('read_file', { path: '/w/u.txt', offset: 0, maxBytes: 3 });
  assert.equal(first.status, 'ok');
  assert.equal(first.content, 'Aé');
  assert.equal(first.bytes, 3);
  assert.equal(first.chars, 2);
  assert.equal(first.nextOffset, 3);
  assert.equal(first.truncated, true);
  const second = await tools.execute('read_file', { path: '/w/u.txt', offset: 3, maxBytes: 3 });
  assert.equal(second.content, '中');
  assert.equal(second.nextOffset, 6);
  const third = await tools.execute('read_file', { path: '/w/u.txt', offset: 6, maxBytes: 4 });
  assert.equal(third.content, '😀');
  assert.equal(third.chars, 1);
  assert.equal(third.truncated, false);
  assert.equal(Object.hasOwn(third, 'nextOffset'), false);

  const inside = await tools.execute('read_file', { path: '/w/u.txt', offset: 2, maxBytes: 2 });
  assert.equal(inside.status, 'error');
  assert.equal(inside.code, 'FS_OFFSET_IN_CHARACTER');
  const tooSmall = await tools.execute('read_file', { path: '/w/u.txt', offset: 3, maxBytes: 2 });
  assert.equal(tooSmall.status, 'error');
  assert.equal(tooSmall.code, 'FS_WINDOW_TOO_SMALL');
  assert.equal(tooSmall.requiredBytes, 3);
  const pastEnd = await tools.execute('read_file', { path: '/w/u.txt', offset: 100 });
  assert.equal(pastEnd.status, 'ok');
  assert.equal(pastEnd.content, '');
  assert.match(pastEnd.note, /文件末尾/u);

  const bomHead = await tools.execute('read_file', { path: '/w/crlf.txt', offset: 0, maxBytes: 4 });
  assert.equal(bomHead.content, '\uFEFFa');
  assert.equal(bomHead.nextOffset, 4);
  const crlf = await tools.execute('read_file', { path: '/w/crlf.txt', offset: 4, maxBytes: 2 });
  assert.equal(crlf.content, '\r\n');
  assert.equal(crlf.chars, 2);
  assert.equal(crlf.nextOffset, 6);
  const binary = await tools.execute('read_file', { path: '/w/bin.dat' });
  assert.equal(binary.code, 'FS_NOT_TEXT');
});

test('read_file：非法 UTF-8、EOF 残缺字符、未知参数与越界数字都明确拒绝', async () => {
  const base = memFs({ '/w/a.txt': 'abcdefgh' });
  const withBytes = (bytes) => ({
    ...base,
    readByteRange: async (target, range) => (target.targetKey.endsWith('/a.txt') ? new Uint8Array(bytes) : base.readByteRange(target, range)),
  });
  const run = async (bytes, args = {}, { eof = false } = {}) => {
    let fs = withBytes(bytes);
    if (eof) {
      const bytesFs = fs;
      fs = { ...bytesFs, stat: async (target) => { const info = await base.stat(target); return info === undefined ? info : { ...info, size: bytes.length }; } };
    }
    return createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' } }).execute('read_file', { path: '/w/a.txt', ...args });
  };
  const invalidLead = await run([0x41, 0xff]);
  assert.equal(invalidLead.status, 'error');
  assert.equal(invalidLead.code, 'FS_NOT_TEXT');
  assert.equal(invalidLead.content, undefined);
  assert.match(invalidLead.note, /不是有效 UTF-8/u);
  const overlong = await run([0xc0, 0xaf]);
  assert.equal(overlong.code, 'FS_NOT_TEXT');
  const surrogate = await run([0xed, 0xa0, 0x80]);
  assert.equal(surrogate.code, 'FS_NOT_TEXT');
  const invalidContinuation = await run([0x41, 0x80]);
  assert.equal(invalidContinuation.code, 'FS_NOT_TEXT');
  const loneContinuation = await run([0x80]);
  assert.equal(loneContinuation.code, 'FS_OFFSET_IN_CHARACTER', '窗口从续字节开始按字符内偏移报告');
  const incompleteAtEof = await run([0x41, 0xe4, 0xb8], {}, { eof: true });
  assert.equal(incompleteAtEof.code, 'FS_NOT_TEXT');
  assert.match(incompleteAtEof.note, /末尾是不完整的 UTF-8/u);
  // 起始字符完整而窗口内后续字符残缺时保留已读前缀，残缺字节留到下一窗口。
  const mixed = await run([0x41, 0xe4, 0xb8], { maxBytes: 3 });
  assert.equal(mixed.status, 'ok');
  assert.equal(mixed.content, 'A');
  assert.equal(mixed.bytes, 1);
  assert.equal(mixed.nextOffset, 1);
  assert.equal(mixed.truncated, true);

  const tools = createFsToolsOnLinux({ fs: memFs({ '/w/a.txt': 'abc' }), cwd: { known: true, path: '/w' } });
  const negative = await tools.execute('read_file', { path: '/w/a.txt', offset: -1 });
  assert.equal(negative.status, 'error');
  assert.equal(negative.code, 'INVALID_ARGUMENTS');
  const unknown = await tools.execute('read_file', { path: '/w/a.txt', extra: true });
  assert.equal(unknown.code, 'INVALID_ARGUMENTS');
});

test('read_file：读取前后对象版本或大小变化时不返回该段内容；已绑定对象先核对版本', async () => {
  const base = memFs({ '/w/a.txt': 'hello', '/w/b.txt': 'bound body' });
  let stats = 0;
  const changing = {
    ...base,
    stat: async (target) => {
      const info = await base.stat(target);
      stats += 1;
      return info === undefined ? info : { ...info, version: `v${stats}` };
    },
  };
  const changingTools = createFsToolsOnLinux({ fs: changing, cwd: { known: true, path: '/w' } });
  const changed = await changingTools.execute('read_file', { path: '/w/a.txt' });
  assert.equal(changed.status, 'error');
  assert.equal(changed.code, 'FS_OBJECT_CHANGED');
  assert.equal(changed.content, undefined);

  const stable = memFs({ '/w/b.txt': 'bound body' });
  const bindRestrictions = [{ kind: 'attachment-store', roots: ['/w'] }];
  const boundTools = createFsToolsOnLinux({
    fs: stable, cwd: { known: true, path: '/w' }, restrictedEntries: bindRestrictions,
    boundObjects: [{ path: '/w/b.txt', version: 'expected-version', kind: 'attachment' }],
  });
  const mismatch = await boundTools.execute('read_file', { path: '/w/b.txt' });
  assert.equal(mismatch.status, 'error');
  assert.equal(mismatch.code, 'FS_OBJECT_CHANGED');
  assert.equal(stable.calls.readByteRange, 0, '版本不符时不打开内容');
  const unversioned = memFs({ '/w/b.txt': 'bound body' });
  const unversionedStat = { ...unversioned, stat: async (target) => { const info = await unversioned.stat(target); return info === undefined ? info : { ...info, version: undefined }; } };
  const noVersionTools = createFsToolsOnLinux({
    fs: unversionedStat, cwd: { known: true, path: '/w' }, restrictedEntries: bindRestrictions,
    boundObjects: [{ path: '/w/b.txt', version: 'expected-version' }],
  });
  const noVersion = await noVersionTools.execute('read_file', { path: '/w/b.txt' });
  assert.equal(noVersion.code, 'FS_OBJECT_CHANGED');
  assert.match(noVersion.message, /无法核对/u);
});

// ── 游标分页、幂等与旧续读位置兼容 ─────────────────────────────────────────

test('list_dir 游标：绑定目录与对象版本，重复使用返回同一页，参数与位置变化明确失败', async () => {
  const fs = memFs({
    '/t': { dir: true }, '/t/a.txt': 'a', '/t/b.txt': 'b', '/t/c.txt': 'c',
    '/t2': { dir: true }, '/t2/a.txt': 'a', '/t2/b.txt': 'b',
  });
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/t' } });
  const page1 = await tools.execute('list_dir', { path: '/t', limit: 2 });
  assert.equal(page1.status, 'ok');
  assert.deepEqual(page1.entries.map((entry) => entry.name), ['a.txt', 'b.txt']);
  assert.equal(page1.nextOffset, 2);
  assert.equal(typeof page1.nextCursor, 'string');
  const page2 = await tools.execute('list_dir', { path: '/t', cursor: page1.nextCursor });
  assert.equal(page2.status, 'ok');
  assert.deepEqual(page2.entries.map((entry) => entry.name), ['c.txt']);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.cursor, page1.nextCursor);
  assert.equal(Object.hasOwn(page2, 'nextCursor'), false);
  const replay = await tools.execute('list_dir', { path: '/t', cursor: page1.nextCursor });
  assert.deepEqual(replay.entries, page2.entries, '同一 cursor 重放得到同一续页');
  assert.equal(replay.nextOffset, page2.nextOffset);
  const page1again = await tools.execute('list_dir', { path: '/t', limit: 2 });
  assert.deepEqual(page1again.entries, page1.entries, '从头列举仍得到第一页');

  assert.equal((await tools.execute('list_dir', { path: '/t', cursor: page1.nextCursor, offset: 1 })).code, 'INVALID_ARGUMENTS');
  assert.equal((await tools.execute('list_dir', { path: '/t2', cursor: page1.nextCursor })).code, 'CURSOR_MISMATCH');
  assert.equal((await tools.execute('list_dir', { path: '/t', cursor: 'not-a-cursor' })).code, 'CURSOR_INVALID');
  assert.equal((await tools.execute('list_dir', { path: '/t', cursor: `${page1.nextCursor}x` })).code, 'CURSOR_INVALID');
  const searchPage = await tools.execute('search_files', { path: '/t', query: 'a' });
  if (searchPage.nextCursor !== undefined) {
    assert.equal((await tools.execute('list_dir', { path: '/t', cursor: searchPage.nextCursor })).code, 'CURSOR_INVALID', '其他工具的游标不能混用');
  }

  // 目录对象版本变化后旧 cursor 失效。
  let epoch = 1;
  const base = memFs({ '/v': { dir: true }, '/v/a.txt': 'a', '/v/b.txt': 'b', '/v/c.txt': 'c' });
  const mutable = {
    ...base,
    stat: async (target) => {
      const info = await base.stat(target);
      return info === undefined ? info : { ...info, version: `epoch-${epoch}` };
    },
  };
  const vTools = createFsToolsOnLinux({ fs: mutable, cwd: { known: true, path: '/v' } });
  const vPage = await vTools.execute('list_dir', { path: '/v', limit: 2 });
  epoch = 2;
  const expired = await vTools.execute('list_dir', { path: '/v', cursor: vPage.nextCursor });
  assert.equal(expired.status, 'error');
  assert.equal(expired.code, 'CURSOR_EXPIRED');
});

test('search_files 与 find_files 游标：从上次位置续读且不重复、不跳项，查询/模式/路径变化失败', async () => {
  const fs = memFs({
    '/s': { dir: true }, '/s/a.txt': 'needle alpha', '/s/b.txt': 'needle beta', '/s/c.txt': 'other',
    '/f': { dir: true }, '/f/x.txt': 'x', '/f/y.txt': 'y',
    '/s2': { dir: true }, '/s2/a.txt': 'needle alpha', '/s2/b.txt': 'needle beta',
  });
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/s' } });
  const s1 = await tools.execute('search_files', { path: '/s', query: 'needle', maxResults: 1 });
  assert.equal(s1.status, 'ok');
  assert.equal(s1.truncated, true);
  assert.equal(s1.hits.length, 1);
  assert.equal(s1.tags, undefined);
  assert.equal(typeof s1.nextCursor, 'string');
  assert.equal(typeof s1.nextAfterPath, 'string', '旧续读位置继续同时返回');
  const s2 = await tools.execute('search_files', { path: '/s', query: 'needle', maxResults: 1, cursor: s1.nextCursor });
  assert.equal(s2.hits.length, 1);
  assert.notEqual(s2.hits[0].path, s1.hits[0].path, '续读得到下一项而不是重复第一项');
  assert.equal(s2.cursor, s1.nextCursor);
  const s2again = await tools.execute('search_files', { path: '/s', query: 'needle', maxResults: 1, cursor: s1.nextCursor });
  assert.deepEqual(s2again.hits, s2.hits, '同一 cursor 重放返回同一续页');
  assert.equal(s2again.cursor, s1.nextCursor);
  assert.equal((await tools.execute('search_files', { path: '/s', query: 'other', cursor: s1.nextCursor })).code, 'CURSOR_MISMATCH');
  assert.equal((await tools.execute('search_files', { path: '/s2', query: 'needle', cursor: s1.nextCursor })).code, 'CURSOR_MISMATCH');
  assert.equal((await tools.execute('search_files', { path: '/s', query: 'needle', cursor: `${s1.nextCursor}x` })).code, 'CURSOR_INVALID');
  assert.equal((await tools.execute('search_files', { path: '/s', query: 'needle', cursor: s1.nextCursor, afterPath: s1.nextAfterPath })).code, 'INVALID_ARGUMENTS');
  const legacy = await tools.execute('search_files', { path: '/s', query: 'needle', maxResults: 1, afterPath: s1.nextAfterPath, ...(Number.isInteger(s1.nextAfterLine) ? { afterLine: s1.nextAfterLine } : {}) });
  assert.equal(legacy.status, 'ok', '旧 afterPath/afterLine 写法仍可续查');
  assert.equal(legacy.hits[0].path, s2.hits[0].path);

  const f1 = await tools.execute('find_files', { path: '/f', pattern: '*.txt', maxResults: 1 });
  assert.equal(f1.status, 'ok');
  assert.equal(f1.results.length, 1);
  assert.equal(typeof f1.nextCursor, 'string');
  assert.equal(typeof f1.nextAfterPath, 'string');
  const f2 = await tools.execute('find_files', { path: '/f', pattern: '*.txt', maxResults: 1, cursor: f1.nextCursor });
  assert.equal(f2.results.length, 1);
  assert.notEqual(f2.results[0].path, f1.results[0].path);
  const f2again = await tools.execute('find_files', { path: '/f', pattern: '*.txt', maxResults: 1, cursor: f1.nextCursor });
  assert.deepEqual(f2again.results, f2.results, '同一 cursor 重放返回同一续页');
  assert.equal((await tools.execute('find_files', { path: '/f', pattern: '*.log', cursor: f1.nextCursor })).code, 'CURSOR_MISMATCH');
  assert.equal((await tools.execute('find_files', { path: '/s', pattern: '*.txt', cursor: f1.nextCursor })).code, 'CURSOR_MISMATCH');
  assert.equal((await tools.execute('find_files', { path: '/f', pattern: '*.txt', cursor: 'bad' })).code, 'CURSOR_INVALID');
  assert.equal((await tools.execute('find_files', { path: '/f', pattern: '*.txt', cursor: f1.nextCursor, afterPath: f1.nextAfterPath })).code, 'INVALID_ARGUMENTS');
  assert.equal((await tools.execute('find_files', { path: '/f', pattern: '*.txt', cursor: s1.nextCursor })).code, 'CURSOR_INVALID', '搜索游标不能用于查找');
});

// ── 历史 part：材料版本与撤销/过期/不可用 ──────────────────────────────────

const partEvent = (seq, text, extra = {}) => ({
  type: 'user/message', seq, time: seq + 1, surfaceOp: 'append', version: `ev-${seq}`,
  data: { message: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: `r${seq}` } } },
  ...extra,
});
const partReader = (events) => ({
  observe: async (id) => ({ ok: true, header: { id }, events, cursor: events.at(-1)?.seq ?? -1, inheritedEventCount: 0 }),
});
const partTools = (parts, options = {}) => createHistoryTools({
  chain: { current: 's1' }, cutSeq: 0, approvalId: 'a1', now: () => 1000,
  reader: partReader([partEvent(0, '原始事件正文 EVENT-BODY')]),
  parts, ...options,
});

test('history_page part：按申请、来源、事件与版本读取材料，按 Unicode 码点分段并带 nextOffset', async () => {
  const record = {
    part: 'p1', sessionId: 's1', eventSeq: 0, eventVersion: 'ev-0', approvalId: 'a1',
    kind: 'attachment', text: '材料正文 ABC',
  };
  const tools = partTools(new Map([['p1', record]]));
  const head = await tools.execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1', maxChars: 4 });
  assert.equal(head.status, 'ok');
  assert.equal(head.text, '材料正文');
  assert.equal(head.chars, 4);
  assert.equal(head.total, 8);
  assert.equal(head.hasMore, true);
  assert.equal(head.nextOffset, 4);
  assert.equal(head.part, 'p1');
  assert.deepEqual(head.material, { id: 'p1', kind: 'attachment', eventSeq: 0, eventVersion: 'ev-0' });
  const tail = await tools.execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1', offset: head.nextOffset, maxChars: 10 });
  assert.equal(tail.text, ' ABC');
  assert.equal(tail.hasMore, false);
  assert.equal(Object.hasOwn(tail, 'nextOffset'), false);
  assert.equal(tail.chars, 4);
  // 不传 part 时仍读事件自身正文。
  const eventText = await tools.execute('history_page', { scope: 'current', eventSeq: 0 });
  assert.equal(eventText.text, '原始事件正文 EVENT-BODY');
  assert.equal(eventText.part, undefined);
  // 全文读取也按码点窗口，不把代理对拆开，也不把长正文展开成第二份数组。
  const astralRecord = { ...record, text: '😀😀😀😀' };
  const astral = await partTools(new Map([['p1', astralRecord]]))
    .execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1', offset: 1, maxChars: 2 });
  assert.equal(astral.status, 'ok');
  assert.equal(astral.text, '😀😀');
  assert.equal(astral.total, 4);
  assert.equal(astral.nextOffset, 3);
  assert.equal(astral.hasMore, true);
});

test('history_page part：登记缺失、归属/版本/审批不符、过期、撤销、无权、已变与不可读分别说明', async () => {
  const base = {
    part: 'p1', sessionId: 's1', eventSeq: 0, eventVersion: 'ev-0', approvalId: 'a1', kind: 'attachment', text: '材料正文',
  };
  const run = async (patch, id = 'p1', tools) => (tools ?? partTools(new Map([[id, patch === null ? undefined : { ...base, ...patch }]])))
    .execute('history_page', { scope: 'current', eventSeq: 0, part: id });
  assert.equal((await partTools(new Map()).execute('history_page', { scope: 'current', eventSeq: 0, part: 'missing' })).code, 'PART_NOT_FOUND');
  for (const [patch, code] of [
    [{ sessionId: 'root' }, 'PART_MISMATCH'],
    [{ eventSeq: 1 }, 'PART_MISMATCH'],
    [{ approvalId: 'other-approval' }, 'PART_MISMATCH'],
    [{ part: 'different-id' }, 'PART_MISMATCH'],
    [{ state: 'expired' }, 'PART_EXPIRED'],
    [{ state: 'cleaned' }, 'PART_EXPIRED'],
    [{ state: 'revoked' }, 'PART_EXPIRED'],
    [{ revoked: true }, 'PART_EXPIRED'],
    [{ expired: true }, 'PART_EXPIRED'],
    [{ expiresAt: 999 }, 'PART_EXPIRED'],
    [{ permitted: false }, 'PART_FORBIDDEN'],
    [{ current: false }, 'PART_CHANGED'],
    [{ state: 'changed' }, 'PART_CHANGED'],
    [{ eventVersion: 'ev-old' }, 'PART_CHANGED'],
  ]) {
    const result = await run(patch);
    assert.equal(result.status, 'error', `${JSON.stringify(Object.keys(patch))} ${JSON.stringify(patch)}`);
    assert.equal(result.code, code, JSON.stringify(patch));
    assert.equal(result.text, undefined);
  }
  const missingVersion = { ...base };
  delete missingVersion.eventVersion;
  assert.equal((await partTools(new Map([['p1', missingVersion]])).execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1' })).code, 'PART_VERSION_UNVERIFIED');
  const missingSource = { ...base };
  delete missingSource.sessionId;
  assert.equal((await partTools(new Map([['p1', missingSource]])).execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1' })).code, 'PART_MISMATCH');
  const nonCurrent = { ...base, eventVersion: 'ev-1', sessionId: 's1' };
  // 原事件版本与当前事件不符：PART_CHANGED，不读回退到其他版本。
  const versionTools = partTools(new Map([['p1', nonCurrent]]), { reader: partReader([partEvent(0, 'x')]) });
  assert.equal((await versionTools.execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1' })).code, 'PART_CHANGED');

  // 动态读取器：成功的 offset/maxChars 与失败码。
  const readerRecord = { ...base, text: undefined, read: async (request) => {
    assert.equal(request.offset, 1);
    assert.equal(request.maxChars, 3);
    assert.equal(request.part.part, 'p1');
    return { ok: true, text: '0123456789' };
  } };
  const dynamic = await partTools(new Map([['p1', readerRecord]])).execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1', offset: 1, maxChars: 3 });
  assert.equal(dynamic.status, 'ok');
  assert.equal(dynamic.text, '123');
  assert.equal(dynamic.chars, 3);
  assert.equal(dynamic.nextOffset, 4);
  // 窗口契约：record.read 已按 offset/maxChars 切好并交回 total 时，不再二次切片。
  const windowedRecord = { ...base, text: undefined, read: async (request) => {
    assert.equal(request.offset, 5);
    assert.equal(request.maxChars, 3);
    return { ok: true, text: 'abc', total: 20, windowed: true };
  } };
  const windowed = await partTools(new Map([['p1', windowedRecord]]))
    .execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1', offset: 5, maxChars: 3 });
  assert.equal(windowed.status, 'ok');
  assert.equal(windowed.text, 'abc');
  assert.equal(windowed.total, 20);
  assert.equal(windowed.chars, 3);
  assert.equal(windowed.nextOffset, 8);
  const failingRead = { ...base, text: undefined, read: async () => ({ ok: false, code: 'PART_UNAVAILABLE', message: '附件存储不可读' }) };
  assert.equal((await partTools(new Map([['p1', failingRead]])).execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1' })).code, 'PART_UNAVAILABLE');
  const throwingRead = { ...base, text: undefined, read: async () => { throw new Error('boom'); } };
  assert.equal((await partTools(new Map([['p1', throwingRead]])).execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1' })).code, 'PART_UNAVAILABLE');
  const noText = { ...base, text: undefined };
  assert.equal((await partTools(new Map([['p1', noText]])).execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1' })).code, 'PART_UNAVAILABLE');
  const byRecordEvent = { ...base, text: undefined, read: undefined, event: partEvent(0, '记录内事件正文') };
  const fromRecord = await partTools(new Map([['p1', byRecordEvent]])).execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1' });
  assert.equal(fromRecord.text, '记录内事件正文');
});

test('history_page part：与翻页条件互斥，且不传 eventSeq 或传入未知参数时拒绝', async () => {
  const base = { part: 'p1', sessionId: 's1', eventSeq: 0, eventVersion: 'ev-0', text: '材料正文' };
  const tools = partTools(new Map([['p1', base]]));
  for (const args of [
    { scope: 'current', eventSeq: 0, part: 'p1', beforeSeq: 0 },
    { scope: 'current', eventSeq: 0, part: 'p1', maxMessages: 3 },
    { scope: 'current', part: 'p1' },
    { scope: 'current', part: 'p1', maxMessages: 3 },
    { scope: 'current', eventSeq: 0, part: 'p1', bogus: 1 },
  ]) {
    const result = await tools.execute('history_page', args);
    assert.equal(result.status, 'error', JSON.stringify(args));
    assert.equal(result.code, 'INVALID_ARGUMENTS', JSON.stringify(args));
  }
});

// ── 受限来源：路径表与枚举前分流 ───────────────────────────────────────────

test('受限来源表：按路径段匹配、Windows 忽略大小写与分隔符、未知来源不当作不受限', () => {
  assert.equal(isWithinRoot('/proc/1/environ', '/proc', 'linux'), true);
  assert.equal(isWithinRoot('/process/1', '/proc', 'linux'), false);
  assert.equal(isWithinRoot('/proc', '/proc', 'linux'), true);
  assert.equal(isWithinRoot('C:\\Secrets\\a.txt', 'c:\\secrets', 'win32'), true);
  assert.equal(isWithinRoot('C:/Secrets/a.txt', 'c:\\secrets\\', 'win32'), true);
  assert.equal(isWithinRoot('C:\\Secrets2\\a.txt', 'C:\\Secrets', 'win32'), false);
  assert.equal(isWithinRoot('relative', '/proc', 'linux'), false);

  const table = createRestrictedSources({
    platform: 'linux',
    entries: [
      { kind: 'attachment-store', roots: ['/r/att'] },
      { kind: 'command-output', roots: ['/r/cmd'] },
      { kind: 'not-a-kind', roots: ['/r/unknown'] },
      { kind: 'spill-store', roots: ['/r/att/sub'], state: 'restricted' },
      { kind: 'plugin-private', roots: ['/r/att/sub'], state: 'unknown' },
    ],
  });
  assert.deepEqual(table.check('/proc/1/mem'), { status: 'restricted', kind: 'process-vfs', root: '/proc' });
  assert.equal(table.check('/r/att/a.bin').kind, 'attachment-store');
  assert.equal(table.check('/r/cmd/out.log').kind, 'command-output');
  assert.equal(table.check('/r/unknown/x').status, 'unknown');
  assert.equal(table.check('/r/att/sub/x').status, 'unknown', '同样长的根出现未知来源时不按不受限处理');
  assert.equal(table.check('/r/att/sub/x').kind, 'plugin-private');
  assert.equal(table.check('/r/att2/file').status, 'unrestricted');
  assert.equal(table.check('/r/cmd2/file').status, 'unrestricted');
  assert.equal(table.check('relative/path').status, 'unrestricted');
  assert.equal(table.configured, true, '有部署根时来源表处于 configured 状态');
  assert.deepEqual(table.gaps, [], '完整来源表不留缺项');
  assert.equal(restrictedSourceCode('restricted'), 'SOURCE_RESTRICTED');
  assert.equal(restrictedSourceCode('unknown'), 'SOURCE_UNVERIFIED');
  assert.equal(restrictedSourceCode('unrestricted'), undefined);
  const noDefaults = createRestrictedSources({ platform: 'linux', defaults: false, entries: [] });
  assert.equal(noDefaults.check('/proc/1/mem').status, 'unrestricted');
  assert.equal(noDefaults.configured, false, '未配置部署根不能伪称来源表已配置');
  const relative = createRestrictedSources({ platform: 'linux', defaults: false, entries: [{ kind: 'attachment-store', roots: ['relative/att'] }] });
  assert.equal(relative.configured, false, '相对根没有可比较的实际位置，不能当作已配置');
  assert.deepEqual(relative.gaps, ['attachment-store-root-relative']);
  assert.equal(relative.entries.length, 0, '相对根不进入可比较的来源表');
  const missing = createRestrictedSources({ platform: 'linux', defaults: false, entries: [{ kind: 'spill-store', roots: [] }] });
  assert.equal(missing.configured, false);
  assert.deepEqual(missing.gaps, ['spill-store-root-missing']);
  assert.equal(createRestrictedSources({ platform: 'win32', defaults: false, entries: [{ kind: 'plugin-private', root: 'C:\\P\\.dsh' }] }).check('c:\\p\\.dsh\\state').status, 'restricted');
});

test('受限来源：root 在 resolve/枚举前被拒绝，未知来源明确标未核实，不调用宿主访问', async () => {
  const fs = memFs({
    '/w/att/a.txt': 'secret', '/w/cmd/out.log': 'log', '/w/unknown/hidden.txt': 'hidden',
    '/w/vis/ok.txt': 'visible', '/w/a.txt': 'plain',
  });
  const restrictions = [
    { kind: 'attachment-store', roots: ['/w/att'] },
    { kind: 'command-output', roots: ['/w/cmd'] },
    { kind: 'not-a-kind', roots: ['/w/unknown'] },
  ];
  const tools = createFsToolsOnLinux({ fs, cwd: { known: true, path: '/w' }, restrictedEntries: restrictions });
  const before = { ...fs.calls };
  const restricted = await tools.execute('read_file', { path: '/w/att/a.txt' });
  assert.equal(restricted.status, 'error');
  assert.equal(restricted.code, 'SOURCE_RESTRICTED');
  assert.equal(restricted.checkedBeforeResolve, true);
  assert.equal(restricted.pathClass, 'restricted-source');
  assert.equal(restricted.sourceKind, 'attachment-store');
  assert.equal(restricted.sourceRoot, '/w/att');
  const unverified = await tools.execute('read_file', { path: '/w/unknown/hidden.txt' });
  assert.equal(unverified.status, 'error');
  assert.equal(unverified.code, 'SOURCE_UNVERIFIED');
  assert.equal(unverified.checkedBeforeResolve, true);
  assert.equal(unverified.pathClass, 'source-unverified');
  assert.equal(unverified.sourceKind, 'not-a-kind');
  for (const [tool, args] of [
    ['file_info', { path: '/w/att/a.txt' }],
    ['list_dir', { path: '/w/cmd' }],
    ['search_files', { path: '/w/att', query: 'secret' }],
    ['find_files', { path: '/w/unknown', pattern: '*.txt' }],
  ]) {
    const result = await tools.execute(tool, args);
    const expected = args.path.startsWith('/w/unknown') ? 'SOURCE_UNVERIFIED' : 'SOURCE_RESTRICTED';
    assert.equal(result.code, expected, `${tool}: ${JSON.stringify(result)}`);
  }
  assert.deepEqual(fs.calls, before, '受限来源拒绝发生在任何宿主 resolve/stat/read/ls 之前');
});

test('受限来源：目录列举逐项标注排除，搜索与查找不进入受限于未知子树并分别计数说明', async () => {
  const fs = memFs({
    '/w': { dir: true }, '/w/vis': { dir: true }, '/w/vis/ok.txt': 'needle visible',
    '/w/att': { dir: true }, '/w/att/secret.txt': 'needle secret',
    '/w/unknown': { dir: true }, '/w/unknown/hidden.txt': 'needle hidden',
  });
  const restrictions = [
    { kind: 'attachment-store', roots: ['/w/att'] },
    { kind: 'not-a-kind', roots: ['/w/unknown'] },
  ];
  const lstatCalls = [];
  const tools = createFsToolsOnLinux({
    fs, cwd: { known: true, path: '/w' }, restrictedEntries: restrictions,
    nodeLstat: async (target) => { lstatCalls.push(String(target)); return fs.nodeLstat(target); },
  });
  const listed = await tools.execute('list_dir', { path: '/w' });
  assert.equal(listed.status, 'ok');
  const att = listed.entries.find((entry) => entry.name === 'att');
  const unknown = listed.entries.find((entry) => entry.name === 'unknown');
  const vis = listed.entries.find((entry) => entry.name === 'vis');
  assert.equal(att.excluded, 'restricted-source');
  assert.equal(att.sourceKind, 'attachment-store');
  assert.equal(att.type, 'directory');
  assert.equal(Object.hasOwn(att, 'size'), false);
  assert.equal(unknown.excluded, 'source-unverified');
  assert.equal(unknown.sourceKind, 'not-a-kind');
  assert.equal(vis.excluded, undefined);
  assert.equal(listed.sourcesRestricted, 1);
  assert.equal(listed.sourcesUnverified, 1);
  assert.deepEqual(listed.sourceKinds, { 'attachment-store': 1, 'not-a-kind': 1 });
  assert.match(listed.note, /已排除受限来源 1 项/u);
  assert.match(listed.note, /来源范围无法确认 1 项/u);
  assert.equal(lstatCalls.some((target) => target.includes('/w/att') || target.includes('/w/unknown')), false, '受限子项不 lstat');

  const searched = await tools.execute('search_files', { path: '/w', query: 'needle' });
  assert.equal(searched.status, 'ok', JSON.stringify(searched));
  assert.deepEqual(searched.hits.map((hit) => hit.path), ['/w/vis/ok.txt']);
  assert.equal(searched.sourcesSkipped, 1);
  assert.equal(searched.sourcesUnverified, 1);
  assert.deepEqual(searched.sourceKinds, { 'attachment-store': 1, 'not-a-kind': 1 });
  assert.match(searched.note, /已排除受限来源 1 项/u);
  assert.match(searched.note, /未作为本机内容检索/u);

  const found = await tools.execute('find_files', { path: '/w', pattern: '**/*.txt' });
  assert.equal(found.status, 'ok');
  assert.deepEqual(found.results.map((entry) => entry.path), ['/w/vis/ok.txt']);
  assert.equal(found.sourcesSkipped, 1);
  assert.equal(found.sourcesUnverified, 1);
  assert.match(found.note, /已排除受限来源 1 项/u);

  // 经审查工具入口也注入同一来源表；来源未核实不作为普通本地文件读取。
  const reviewTools = createReviewToolsOnLinux({
    fs, binding: { sessionId: 's1', cwdKnown: true, cwd: '/w' }, materials: { chain: { current: 's1' } }, language: 'zh',
    restrictedEntries: restrictions,
  });
  const viaReview = await reviewTools.execute('read_file', { path: '/w/att/secret.txt' });
  assert.equal(viaReview.isError, true);
  assert.equal(viaReview.payload.code, 'SOURCE_RESTRICTED', JSON.stringify(viaReview));
  assert.match(viaReview.text, /受限来源/u);
});

test('已绑定单对象：只允许 read_file 按精确路径读取该对象，不开放存储目录或同类其他对象', async () => {
  const fs = memFs({ '/w/att/bound.txt': 'bound material', '/w/att/sibling.txt': 'sibling secret' });
  const tools = createFsToolsOnLinux({
    fs, cwd: { known: true, path: '/w' },
    restrictedEntries: [{ kind: 'attachment-store', roots: ['/w/att'] }],
    boundObjects: [{ path: '/w/att/bound.txt', version: 'v:/w/att/bound.txt', kind: 'attachment' }],
  });
  const ok = await tools.execute('read_file', { path: '/w/att/bound.txt' });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.content, 'bound material');
  assert.equal((await tools.execute('read_file', { path: '/w/att/sibling.txt' })).code, 'SOURCE_RESTRICTED');
  assert.equal((await tools.execute('file_info', { path: '/w/att/bound.txt' })).code, 'SOURCE_RESTRICTED');
  assert.equal((await tools.execute('list_dir', { path: '/w/att' })).code, 'SOURCE_RESTRICTED');
  assert.equal((await tools.execute('search_files', { path: '/w/att', query: 'bound' })).code, 'SOURCE_RESTRICTED');
  // 没有宿主版本的白名单条目不放行；受限根中的对象仍按来源拒绝，不能只凭路径白名单读取。
  const unversioned = createFsToolsOnLinux({
    fs, cwd: { known: true, path: '/w' },
    restrictedEntries: [{ kind: 'attachment-store', roots: ['/w/att'] }],
    boundObjects: [{ path: '/w/att/bound.txt', kind: 'attachment' }],
  });
  assert.equal((await unversioned.execute('read_file', { path: '/w/att/bound.txt' })).code, 'SOURCE_RESTRICTED');
});

// ── 不进入测试语料的辅助校验 ───────────────────────────────────────────────

test('part 事件版本：未显式给出 version 时按归一事件稳定摘要核对，摘要变化即 PART_CHANGED', async () => {
  const event = { type: 'user/message', seq: 0, time: 1, surfaceOp: 'append', data: { message: { id: 'm0', role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'user', rpcId: 'r' } } } };
  const version = eventIdentityOf(event);
  const parts = new Map([['p1', { part: 'p1', sessionId: 's1', eventSeq: 0, eventVersion: version, text: '摘要绑定的材料' }]]);
  const tools = createHistoryTools({ chain: { current: 's1' }, cutSeq: 0, reader: partReader([event]), parts });
  const read = await tools.execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1' });
  assert.equal(read.status, 'ok');
  assert.equal(read.text, '摘要绑定的材料');
  assert.equal(read.material.eventVersion, version);
});

test('part 事件版本：同一事件键序不同仍按同一身份通过，正文或类型变化才判 PART_CHANGED', async () => {
  const event = { type: 'user/message', seq: 0, time: 1, surfaceOp: 'append', data: { message: { id: 'm0', role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'user', rpcId: 'r' } } } };
  // 同一事件经不同序列化/重建路径后键序不同：身份必须按内容而非键序比较。
  const reordered = { surfaceOp: 'append', time: 1, seq: 0, data: { message: { source: { rpcId: 'r', kind: 'user' }, content: [{ text: 'x', type: 'text' }], role: 'user', id: 'm0' } }, type: 'user/message' };
  assert.equal(eventIdentityOf(reordered), eventIdentityOf(event), '相同内容的键序差异不改变事件身份');
  const parts = new Map([['p1', { part: 'p1', sessionId: 's1', eventSeq: 0, eventVersion: eventIdentityOf(event), text: '摘要绑定的材料' }]]);
  const tools = createHistoryTools({ chain: { current: 's1' }, cutSeq: 0, reader: partReader([reordered]), parts });
  const read = await tools.execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1' });
  assert.equal(read.status, 'ok', '键序不同的同一事件不被当成替换');
  const changed = { ...reordered, data: { message: { ...reordered.data.message, content: [{ type: 'text', text: 'y' }] } } };
  const changedTools = createHistoryTools({ chain: { current: 's1' }, cutSeq: 0, reader: partReader([changed]), parts });
  const mismatch = await changedTools.execute('history_page', { scope: 'current', eventSeq: 0, part: 'p1' });
  assert.equal(mismatch.code, 'PART_CHANGED', '内容真的变化仍判替换');
});
