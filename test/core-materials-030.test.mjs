// test/core-materials-030.test.mjs — WP-030：真实来源接线、附件/另存结果/命令与作业材料 part。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { createFsTools } from '../lib/core/fs-tools.js';
import { createHistoryTools } from '../lib/core/history-tools.js';
import { createMaterialCatalog, fileAttachmentsOf, parseSpillNotice, sessionDirName } from '../lib/core/material-sources.js';
import { createMaterialObserver } from '../lib/core/material-observer.js';
import { createReviewTools } from '../lib/core/review-tools.js';
import { createReviewer } from '../lib/core/reviewer.js';
import { eventIdentityOf } from '../lib/core/session-read.js';
import { memFs } from './helpers/core-fs.mjs';
import { attachHostPrepareCall } from './helpers/host-llm.mjs';

const linuxDriveTypes = () => ({
  lookup: async () => ({ class: 'local', source: 'injected' }),
  mountLookup: async () => ({ class: 'local', source: 'injected' }),
  state: { status: 'ok', failures: 0 },
  mountState: { status: 'ok' },
});
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
// 与材料目录、观察器、历史工具使用同一身份口径：没有宿主版本令牌时按归一事件稳定摘要，键序不影响绑定。
const eventVersionOf = (event) => eventIdentityOf(event);
const attachmentIdOf = (bytes) => `sha256:${sha256(bytes)}`;
const bytesOf = (value) => (Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8'));

function refFor(text, name = 'note.txt') {
  const bytes = bytesOf(text);
  return { attachmentId: attachmentIdOf(bytes), name, bytes: bytes.length };
}

function messageEvent({ seq = 0, id = 'm1', text = '', files = [], type = 'user/message', version } = {}) {
  const content = [];
  if (text.length > 0) content.push({ type: 'text', text });
  for (const file of files) content.push({ type: 'file', attachment: file });
  return {
    type, seq, time: seq + 1, surfaceOp: 'append', ...(version === undefined ? {} : { version }),
    data: { message: { id, role: type === 'assistant/message' ? 'assistant' : 'user', content, source: { kind: 'user', rpcId: `r${seq}` } } },
  };
}

function toolCallEvent(seq, { callId = 'c1', name = 'pwsh', turn = 1, step = 1, args = {} } = {}) {
  return { type: 'tool/call', seq, time: seq + 1, data: { turn, step, callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
}

function toolResultEvent(seq, { callId = 'c1', turn = 1, step = 1, text = '', content, isError = false, sourceEventSeqs = [0] } = {}) {
  const blocks = content ?? [{ type: 'text', text }];
  return {
    type: 'tool/result', seq, time: seq + 1, surfaceOp: 'append', sourceEventSeqs,
    data: { turn, step, message: { id: `t${seq}`, role: 'tool', toolCallId: callId, isError, content: blocks, source: { kind: 'tool', callId } } },
  };
}

function spillText(preview, locator, omitted = 'Use the full output') {
  return `${preview}\n\n(${omitted} Full formatted result stored at: ${locator}. Continue with history_page.)`;
}

function attachmentService(readImpl) {
  const calls = [];
  return {
    root: '/dsh/attachments/v1',
    calls,
    readFileStream(ref, signal) {
      calls.push({ ref: { ...ref }, signal });
      return (async function* generate() {
        const value = readImpl(ref, calls.length);
        if (value?.error !== undefined) throw value.error;
        const chunks = value?.chunks ?? [value.bytes];
        for (const chunk of chunks) {
          if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          if (chunk?.error !== undefined) throw chunk.error;
          yield Buffer.from(chunk?.bytes ?? chunk);
        }
      })();
    },
  };
}

/** 合成宿主要文件服务：只实现材料读取核验用到的接口，记录每次调用。 */
function hostFs() {
  const files = new Map();
  const calls = { resolve: [], stat: [], lstat: [], read: [], process: [] };
  let counter = 1;
  const api = {
    calls,
    processPathFromHostPath(hostPath) {
      calls.process.push(String(hostPath));
      return String(hostPath);
    },
    async resolve(path) {
      calls.resolve.push(String(path));
      return String(path);
    },
    async stat(target) {
      calls.stat.push(String(target));
      const file = files.get(String(target));
      if (file === undefined) return undefined;
      return { version: file.version, type: file.mode, size: file.bytes.length };
    },
    async lstat(path) {
      calls.lstat.push(String(path));
      const file = files.get(String(path));
      if (file === undefined) return undefined;
      return { version: file.version, type: file.mode, size: file.bytes.length };
    },
    async readByteRange(target, range) {
      calls.read.push({ target: String(target), offset: range.offset, length: range.length });
      const file = files.get(String(target));
      if (file === undefined) throw Object.assign(new Error('missing'), { code: 'FS_NOT_FOUND' });
      if (file.bytes === undefined) throw Object.assign(new Error('not text'), { code: 'FS_NOT_TEXT' });
      file.onRead?.(file, range);
      return Buffer.from(file.bytes.subarray(range.offset, range.offset + range.length));
    },
  };
  function set(hostPath, value, options = {}) {
    const file = {
      bytes: value === undefined ? undefined : bytesOf(value),
      version: options.version ?? counter++,
      mode: options.mode ?? 'file',
      nlink: options.nlink ?? 1,
      onRead: options.onRead,
    };
    files.set(hostPath, file);
    return file;
  }
  function hostLstat(hostPath) {
    const key = String(hostPath);
    const file = files.get(key);
    if (file === undefined) return undefined;
    return { isSymbolicLink: () => file.mode === 'symlink', isFile: () => file.mode === 'file', nlink: file.nlink };
  }
  return { api, calls, set, hostLstat, get: (hostPath) => files.get(String(hostPath)), remove: (hostPath) => files.delete(String(hostPath)) };
}

function makeCatalog({
  fsBundle, attachments, spillStore, jobs, observer, commandOutputDirs = ['/dsh/cmd'], ...rest
} = {}) {
  return createMaterialCatalog({
    approvalId: 'a1', sessionId: 's1', platform: 'linux', language: 'en',
    fs: fsBundle?.api, hostLstat: fsBundle?.hostLstat,
    ...(attachments === undefined ? {} : { attachments }),
    ...(Object.hasOwn(rest, 'spillStore') || spillStore !== undefined ? { spillStore } : { spillStore: { root: '/dsh/spill' } }),
    ...(jobs === undefined ? {} : { jobs }),
    ...(observer === undefined ? {} : { observer }),
    dshHome: '/dsh', pluginPrivateRoot: '/dsh/approve-for-me',
    sessionPersistence: { config: { root: '/dsh/sessions' } },
    commandOutputDirs, now: () => 1000, ...rest,
  });
}

function eventReader(events) {
  return { observe: async (id) => ({ ok: true, header: { id }, events, cursor: events.at(-1)?.seq ?? -1, inheritedEventCount: 0 }) };
}

function historyToolsFor(catalog, events, options = {}) {
  return createHistoryTools({
    chain: { current: 's1' },
    cutSeq: events.at(-1)?.seq ?? 0,
    approvalId: 'a1',
    reader: eventReader(events),
    parts: catalog,
    describeMaterials: (sessionId, event, opts) => catalog.describeMaterials(sessionId, event, opts),
    now: () => 1000,
    ...options,
  });
}

function reviewToolsFor(catalog, events, options = {}) {
  return createReviewTools({
    fs: hostFs().api,
    reader: eventReader(events),
    materials: { chain: { current: 's1' }, cutSeq: events.at(-1)?.seq ?? 0 },
    binding: { sessionId: 's1', callId: 'c1', approvalId: 'a1', cwdKnown: false },
    approvalId: 'a1',
    parts: catalog,
    describeMaterials: (sessionId, event, opts) => catalog.describeMaterials(sessionId, event, opts),
    localPlatform: 'linux',
    driveTypes: linuxDriveTypes(),
    language: 'en',
    now: () => 1000,
    ...options,
  });
}

function observationOf(event, { callId = 'c1', rootCallId = callId, toolName = 'pwsh', spill, command, callSeq = 0, turn = 1, step = 1, sessionId = 's1' } = {}) {
  return {
    sessionId, eventSeq: event.seq, eventVersion: eventVersionOf(event), eventType: event.type,
    callId, rootCallId, toolName, isError: false,
    ...(spill === undefined ? {} : { spill }),
    ...(command === undefined ? {} : { command }),
    call: { seq: callSeq, turn, step, name: toolName },
    observedAt: 1,
  };
}

function fakeObserver(observation, { commandDirs = ['/dsh/cmd'], jobFacts } = {}) {
  return {
    observationAt: (sessionId, eventSeq) => (sessionId === 's1' && eventSeq === observation?.eventSeq ? observation : undefined),
    commandOutputDirs: () => commandDirs,
    ...(jobFacts === undefined ? {} : { jobFacts }),
  };
}

const callAndResultObserver = (observer, seq = { call: 0, result: 1 }) => {
  observer.handlers.onSessionEvent({ id: 's1' }, toolCallEvent(seq.call));
  return seq;
};

// ── 附件材料 ────────────────────────────────────────────────────────────────

test('附件材料：按消息身份、块位置和完整引用分别绑定；严格解码并按码点窗口读取，不泄露存储位置', async () => {
  const body = '\uFEFFA😀B\nC';
  const ref = refFor(body, 'note.txt');
  const attachments = attachmentService(() => ({ bytes: Buffer.from(body, 'utf8') }));
  const catalog = makeCatalog({ attachments });
  const event = messageEvent({
    seq: 0, id: 'm1', text: 'check this', files: [ref, ref],
  });
  const occurrences = fileAttachmentsOf(event);
  assert.equal(occurrences.length, 2, '同一文件两个块位置分别出现');
  assert.deepEqual(occurrences.map((item) => item.blockIndex), [1, 2]);
  const registered = catalog.registerEvent('s1', event, { scope: 'current', bound: 0 });
  assert.equal(registered.descriptors.length, 2);
  const [first, second] = registered.descriptors;
  for (const descriptor of registered.descriptors) {
    assert.equal(descriptor.kind, 'attachment');
    assert.equal(descriptor.origin, 'attachment');
    assert.equal(descriptor.state, 'unverified');
    assert.equal(descriptor.eventSeq, 0);
    assert.equal(descriptor.scope, 'current');
    assert.ok(typeof descriptor.part === 'string' && descriptor.part.length > 0);
    assert.equal(JSON.stringify(descriptor).includes(ref.attachmentId), false, '不把内容标识当路径或额外线索散发');
    assert.equal(JSON.stringify(descriptor).includes('/dsh'), false, '不泄露附件库位置');
  }
  assert.notEqual(first.part, second.part, '每次出现单独签发 part');

  const tools = historyToolsFor(catalog, [event], { cutSeq: 0 });
  // 第一份出现：只交付请求窗口（按 Unicode 码点），不因 BOM 或 emoji 字节数偏移。
  const head = await tools.execute('history_page', { scope: 'current', eventSeq: 0, part: first.part, maxChars: 2 });
  assert.equal(head.status, 'ok', JSON.stringify(head));
  assert.equal(head.text, '\uFEFFA');
  assert.equal(head.total, 6);
  assert.equal(head.nextOffset, 2);
  assert.equal(head.hasMore, true);
  assert.equal(head.material.kind, 'attachment');
  assert.equal(head.material.eventVersion, eventVersionOf(event));
  const middle = await tools.execute('history_page', { scope: 'current', eventSeq: 0, part: first.part, offset: 2, maxChars: 2 });
  assert.equal(middle.text, '😀B');
  assert.equal(middle.nextOffset, 4);
  const tail = await tools.execute('history_page', { scope: 'current', eventSeq: 0, part: first.part, offset: 4, maxChars: 10 });
  assert.equal(tail.text, '\nC');
  assert.equal(tail.hasMore, false);
  assert.equal(Object.hasOwn(tail, 'nextOffset'), false);
  // 第二份出现单独核实、各自读取。
  const other = await tools.execute('history_page', { scope: 'current', eventSeq: 0, part: second.part, maxChars: 3 });
  assert.equal(other.status, 'ok');
  assert.equal(other.text, '\uFEFFA😀');
  assert.equal(attachments.calls.length, 4);
  for (const call of attachments.calls) {
    assert.deepEqual(call.ref, ref, '读取时带上完整引用，只交给附件服务');
  }
  const verified = catalog.describeMaterials('s1', event, { scope: 'current', bound: 0 });
  assert.equal(verified.length, 2);
  assert.equal(verified.every((item) => item.state === 'verified' && item.part !== undefined), true);
  assert.equal(verified[0].range.totalChars, 6);

  // 同内容标识出现在另一条消息：只能由该消息自身的块位置和事件版本绑定，不能跨消息借用。
  const event2 = messageEvent({ seq: 1, id: 'm2', text: 'another', files: [ref] });
  const registered2 = catalog.registerEvent('s1', event2, { scope: 'current', bound: 1 });
  assert.equal(registered2.descriptors.length, 1);
  assert.notEqual(registered2.descriptors[0].part, first.part);
  const cross = await historyToolsFor(catalog, [event, event2], { cutSeq: 1 }).execute('history_page', { scope: 'current', eventSeq: 0, part: registered2.descriptors[0].part });
  assert.equal(cross.code, 'PART_MISMATCH');
  // tool/result 等非消息事件中的 file 块不产生附件材料。
  const fakeTool = toolResultEvent(2, { text: 'looks like file', content: [{ type: 'file', attachment: ref }] });
  assert.deepEqual(fileAttachmentsOf(fakeTool), []);
});

test('附件材料：字节或摘要不符、非 UTF-8、缺失、不可读与事件版本变化分别以专用码失败，并更新材料状态', async () => {
  const body = 'verified text';
  const ref = refFor(body);
  const event = messageEvent({ seq: 0, files: [ref] });
  const registerPart = (catalog) => catalog.registerEvent('s1', event, { scope: 'current', bound: 0 }).descriptors[0];
  const read = (catalog, part, eventArg = event) => historyToolsFor(catalog, [eventArg], { cutSeq: 0 }).execute('history_page', { scope: 'current', eventSeq: 0, part });

  // 字节数相同但摘要不同：PART_CHANGED，且 part 不再可用。
  const corruptText = 'tampered text'; // 与 body 同为 13 字节
  assert.equal(Buffer.byteLength(corruptText), Buffer.byteLength(body));
  const corrupt = makeCatalog({ attachments: attachmentService(() => ({ bytes: Buffer.from(corruptText, 'utf8') })) });
  const corruptPart = registerPart(corrupt);
  assert.equal((await read(corrupt, corruptPart.part)).code, 'PART_CHANGED');
  const corruptAfter = corrupt.describeMaterials('s1', event, { scope: 'current', bound: 0 })[0];
  assert.equal(corruptAfter.state, 'changed');
  assert.equal(corruptAfter.part, undefined);
  assert.equal(corruptAfter.omissions.includes('source-changed'), true);
  assert.equal((await read(corrupt, corruptPart.part)).code, 'PART_CHANGED', '已标记改变的 part 不再重试读取');

  // 声明字节少于实际输出：流式核对在发布文本前失败。
  const over = makeCatalog({ attachments: attachmentService(() => ({ bytes: Buffer.from(body + ' extra', 'utf8') })) });
  const overPart = registerPart(over);
  assert.equal((await read(over, overPart.part)).code, 'PART_CHANGED');
  assert.equal(over.describeMaterials('s1', event, { scope: 'current', bound: 0 })[0].state, 'changed');

  // 非 UTF-8：FS_NOT_TEXT，且不再提供 part 入口。
  const binary = Buffer.from([0xff, 0xfe, 0xfd]);
  const binaryRef = { attachmentId: attachmentIdOf(binary), name: 'blob.bin', bytes: binary.length };
  const binaryEvent = messageEvent({ seq: 0, files: [binaryRef] });
  const nonText = makeCatalog({ attachments: attachmentService(() => ({ bytes: binary })) });
  const nonTextPart = nonText.registerEvent('s1', binaryEvent, { scope: 'current', bound: 0 }).descriptors[0];
  const nonTextRead = await historyToolsFor(nonText, [binaryEvent], { cutSeq: 0 }).execute('history_page', { scope: 'current', eventSeq: 0, part: nonTextPart.part });
  assert.equal(nonTextRead.code, 'FS_NOT_TEXT');
  const nonTextDesc = nonText.describeMaterials('s1', binaryEvent, { scope: 'current', bound: 0 })[0];
  assert.equal(nonTextDesc.state, 'unverified');
  assert.equal(nonTextDesc.part, undefined);
  assert.equal(nonTextDesc.omissions.includes('not-utf8-text'), true);

  // 附件缺失（已清理）：PART_EXPIRED。
  const missing = makeCatalog({ attachments: attachmentService(() => ({ error: Object.assign(new Error('gone'), { code: 'ATTACHMENT_NOT_FOUND' }) })) });
  const missingPart = registerPart(missing);
  assert.equal((await read(missing, missingPart.part)).code, 'PART_EXPIRED');
  assert.equal(missing.describeMaterials('s1', event, { scope: 'current', bound: 0 })[0].state, 'expired');

  // 服务不可用：PART_UNAVAILABLE，不换成空文本。
  const unavailable = makeCatalog({ attachments: attachmentService(() => ({ error: new Error('storage down') })) });
  const unavailablePart = registerPart(unavailable);
  assert.equal((await read(unavailable, unavailablePart.part)).code, 'PART_UNAVAILABLE');

  // 原事件版本变化：旧 part 按 PART_CHANGED 失败；新版本另签发新 part。
  const good = makeCatalog({ attachments: attachmentService(() => ({ bytes: Buffer.from(body, 'utf8') })) });
  const oldPart = registerPart(good).part;
  const changedEvent = messageEvent({ seq: 0, text: 'edited message', files: [ref] });
  assert.equal((await read(good, oldPart, changedEvent)).code, 'PART_CHANGED');
  const newPart = good.registerEvent('s1', changedEvent, { scope: 'current', bound: 0 }).descriptors[0];
  assert.notEqual(newPart.part, oldPart);
  assert.equal((await read(good, newPart.part, changedEvent)).status, 'ok');
});

// ── 受限来源接线 ────────────────────────────────────────────────────────────

test('受限来源：真实根覆盖各类来源与进程虚拟文件系统；未知来源保持未核实；拒绝发生在 resolve 等宿主调用之前', async () => {
  const fsBundle = hostFs();
  const catalog = makeCatalog({
    fsBundle,
    attachments: attachmentService(() => ({ bytes: Buffer.from('not read') })),
    sessionQuery: { config: { path: '/dsh/query/index.db' } },
    restrictedEntries: [{ kind: 'custom-secret', roots: ['/mystery'], state: 'unknown' }],
  });
  const kinds = catalog.restrictedEntries.map((entry) => entry.kind);
  for (const kind of ['attachment-store', 'spill-store', 'command-output', 'plugin-private', 'session-storage', 'custom-secret']) {
    assert.ok(kinds.includes(kind), `受限来源应覆盖 ${kind}: ${JSON.stringify(kinds)}`);
  }
  assert.equal(catalog.restrictedSources.configured, true, '生产根齐全时来源表处于 configured 状态');
  assert.equal(catalog.restrictedSources.gaps.length, 0, `完整接线不留不可解释的来源缺项: ${JSON.stringify(catalog.restrictedSources.gaps)}`);
  for (const entry of catalog.restrictedEntries) {
    for (const root of entry.roots) assert.equal(path.isAbsolute(root), true, `受限来源根必须是绝对路径: ${root}`);
  }
  assert.deepEqual(catalog.restrictedEntries.find((entry) => entry.kind === 'session-storage').roots, [
    '/dsh/sessions', '/dsh/query/index.db', '/dsh/query/index.db-wal', '/dsh/query/index.db-shm', '/dsh/query/index.db-journal',
  ]);
  assert.equal(createMaterialCatalog({
    approvalId: 'a1', platform: 'linux', language: 'en', dshHome: '/dsh',
    sessionQuery: { config: { path: ':memory:' } },
  }).restrictedEntries.some((entry) => entry.kind === 'session-storage'), false, '内存查询索引没有本机文件位置');
  // 相对根不能静默消失：没有可比较的实际位置时，configured 为 false 且缺项可观察。
  const relative = createMaterialCatalog({
    approvalId: 'a1', platform: 'linux', language: 'en',
    attachmentsRoot: 'relative/attachments', spillStore: { root: 'relative/spill' },
    pluginPrivateRoot: 'relative/private', sessionPersistence: { config: { root: 'relative/sessions' } },
    commandOutputDirs: ['relative/cmd'], restrictedEntries: [{ kind: 'custom-secret', roots: ['relative/secret'] }],
  });
  assert.equal(relative.restrictedConfigured, false, '全部根为相对路径时不能当作已配置的来源表');
  for (const gap of ['attachment-store-root-relative', 'spill-store-root-relative', 'plugin-private-root-relative', 'session-storage-root-relative', 'command-output-root-relative', 'custom-secret-root-relative']) {
    assert.ok(relative.restrictedGaps.includes(gap), `相对根缺项应可观察 ${gap}: ${JSON.stringify(relative.restrictedGaps)}`);
  }
  assert.equal(relative.restrictedEntries.length, 0, '相对根不能被比较成任何实际目录');
  assert.equal(catalog.restrictedSources.check('/proc/self/environ').kind, 'process-vfs', '进程虚拟文件系统由受限来源表默认覆盖');
  const custom = catalog.restrictedEntries.find((entry) => entry.kind === 'custom-secret');
  assert.equal(custom.state, 'unknown', '未知类别保持未知，不当作已确认受限或本机可读');
  const tools = createReviewTools({
    fs: fsBundle.api,
    reader: eventReader([]),
    materials: { chain: { current: 's1' }, cutSeq: 0 },
    binding: { sessionId: 's1', cwdKnown: true, cwd: '/w' },
    restrictedEntries: catalog.restrictedEntries,
    restrictedSources: catalog.restrictedSources,
    localPlatform: 'linux', driveTypes: linuxDriveTypes(), language: 'en',
  });
  assert.equal(tools.state().fs.boundary.restrictedConfigured, true, '审查工具轮可观察来源表已按真实根配置');
  const unconfiguredTools = createReviewTools({
    fs: fsBundle.api,
    reader: eventReader([]),
    materials: { chain: { current: 's1' }, cutSeq: 0 },
    binding: { sessionId: 's1', cwdKnown: true, cwd: '/w' },
    localPlatform: 'linux', driveTypes: linuxDriveTypes(), language: 'en',
  });
  assert.equal(unconfiguredTools.state().fs.boundary.restrictedConfigured, false, '未注入部署根时不能伪称来源表已配置');
  const strictTools = createReviewTools({
    fs: fsBundle.api,
    reader: eventReader([]),
    materials: { chain: { current: 's1' }, cutSeq: 0 },
    binding: { sessionId: 's1', cwdKnown: true, cwd: '/w' },
    localPlatform: 'linux', driveTypes: linuxDriveTypes(), language: 'en',
    strictSources: true,
  });
  assert.equal(strictTools.state().fs.boundary.restrictedStrict, true, '生产严格接线在状态中可见');
  const strictRead = await strictTools.execute('read_file', { path: '/w/vis/a.txt' });
  assert.equal(strictRead.payload.code, 'SOURCE_UNVERIFIED', JSON.stringify(strictRead));
  const mixedRelativeTools = createReviewTools({
    fs: fsBundle.api,
    reader: eventReader([]),
    materials: { chain: { current: 's1' }, cutSeq: 0 },
    binding: { sessionId: 's1', cwdKnown: true, cwd: '/w' },
    restrictedEntries: [...catalog.restrictedEntries, { kind: 'custom-secret', roots: ['relative/secret'] }],
    localPlatform: 'linux', driveTypes: linuxDriveTypes(), language: 'en',
    strictSources: true,
  });
  const mixedRead = await mixedRelativeTools.execute('read_file', { path: '/dsh/attachments/v1/file.txt' });
  assert.equal(mixedRead.payload.code, 'SOURCE_UNVERIFIED', '严格接线遇到不可比较的相对根时不能把其他路径当作不受限');
  assert.equal(mixedRelativeTools.state().fs.boundary.restrictedGaps.includes('custom-secret-root-relative'), true, '相对根缺项在审查工具状态中可见');
  const cases = [
    ['/dsh/attachments/v1/file.txt', 'SOURCE_RESTRICTED'],
    ['/dsh/spill/session-abc/x.txt', 'SOURCE_RESTRICTED'],
    ['/dsh/cmd/out.txt', 'SOURCE_RESTRICTED'],
    ['/dsh/approve-for-me/state.json', 'SOURCE_RESTRICTED'],
    ['/dsh/sessions/s1.jsonl', 'SOURCE_RESTRICTED'],
    ['/dsh/query/index.db', 'SOURCE_RESTRICTED'],
    ['/dsh/approve-for-me/other', 'SOURCE_RESTRICTED'],
    ['/proc/self/environ', 'SOURCE_RESTRICTED'],
    ['/mystery/hidden.txt', 'SOURCE_UNVERIFIED'],
  ];
  for (const [target, code] of cases) {
    const result = await tools.execute('read_file', { path: target });
    assert.equal(result.isError, true, target);
    assert.equal(result.payload.code, code, `${target}: ${JSON.stringify(result.payload)}`);
    for (const tool of ['file_info', 'list_dir', 'search_files']) {
      const searchPath = target === '/dsh/query/index.db' ? target : target.replace(/\/[^/]*$/u, '');
      const args = tool === 'search_files' ? { path: searchPath, query: 'x' } : { path: target };
      const queried = await tools.execute(tool, args);
      assert.equal(queried.payload.code, code, `${tool} ${target}`);
    }
  }
  assert.deepEqual(fsBundle.calls.resolve, [], '受限来源在宿主 resolve 之前就被拒绝');
  assert.deepEqual(fsBundle.calls.stat, [], '受限来源不进入 stat');
  assert.deepEqual(fsBundle.calls.lstat, [], '受限来源不进入 lstat');
  assert.deepEqual(fsBundle.calls.read, []);

  // 没有真实根的类别记入缺口，不伪造路径。
  const bare = makeCatalog({ spillStore: null, sessionPersistence: null, commandOutputDirs: [], observer: { observationAt: () => undefined, commandOutputDirs: () => [] } });
  assert.ok(bare.restrictedGaps.includes('spill-store-root-missing'));
  assert.ok(bare.restrictedGaps.includes('session-storage-root-missing'));
  assert.ok(bare.restrictedGaps.includes('command-output-root-none-observed'));
});

test('已绑定单对象：目录列出的受限根仍拦住同类其他对象；版本变化返回 FS_OBJECT_CHANGED', async () => {
  const catalog = makeCatalog({ boundObjects: [{ path: '/dsh/attachments/v1/bound.txt', version: 'v:/dsh/attachments/v1/bound.txt', kind: 'attachment' }] });
  const fs = memFs({ '/dsh/attachments/v1/bound.txt': 'bound content', '/dsh/attachments/v1/sibling.txt': 'sibling' });
  const tools = createReviewTools({
    fs, reader: eventReader([]), materials: { chain: { current: 's1' }, cutSeq: 0 },
    binding: { sessionId: 's1', cwdKnown: false }, approvalId: 'a1',
    restrictedEntries: catalog.restrictedEntries, restrictedSources: catalog.restrictedSources,
    boundObjects: catalog.boundObjects,
    localPlatform: 'linux', driveTypes: linuxDriveTypes(), language: 'en',
  });
  assert.equal((await tools.execute('read_file', { path: '/dsh/attachments/v1/bound.txt' })).payload.status, 'ok');
  assert.equal((await tools.execute('read_file', { path: '/dsh/attachments/v1/sibling.txt' })).payload.code, 'SOURCE_RESTRICTED');
  assert.equal((await tools.execute('read_file', { path: '/dsh/attachments/v1/bound.txt', maxBytes: 3 })).payload.status, 'ok', '绑定对象本身允许按字节窗口读取');
  assert.equal((await tools.execute('list_dir', { path: '/dsh/attachments/v1' })).payload.code, 'SOURCE_RESTRICTED');
  const staleCatalog = makeCatalog({ boundObjects: [{ path: '/dsh/attachments/v1/bound.txt', version: 'v-stale', kind: 'attachment' }] });
  const directTools = createFsTools({
    fs, cwd: { known: false }, restrictedEntries: staleCatalog.restrictedEntries,
    boundObjects: staleCatalog.boundObjects, platform: 'linux', driveTypes: linuxDriveTypes(),
  });
  assert.equal((await directTools.execute('read_file', { path: '/dsh/attachments/v1/bound.txt' })).code, 'FS_OBJECT_CHANGED');
});

// ── 另存工具结果与真实观察 ──────────────────────────────────────────────────

test('另存工具结果：只有真实执行关联与来源核实通过的另存位置签发 part；提示文字本身不授权，读取只走字节窗口', async () => {
  const fsBundle = hostFs();
  const locator = '/dsh/spill/session-000000000000/result.txt'; // 会话目录随后替换为真实目录名
  const realDir = sessionDirName('s1');
  const path = `/dsh/spill/${realDir}/result.txt`;
  const body = 'RAW-SAVED-BODY-' + 'x'.repeat(70000);
  fsBundle.set(path, body);
  const preview = 'visible preview';
  const finalText = spillText(preview, path);
  assert.equal(parseSpillNotice(finalText).locator, path);
  assert.equal(parseSpillNotice(spillText(preview, locator)).locator, locator);

  const observer = createMaterialObserver();
  observer.handlers.onSessionEvent({ id: 's1' }, toolCallEvent(0));
  const exec = { callId: 'c1', rootCallId: 'c1', name: 'pwsh', agent: { session: { id: 's1' } } };
  const rawResult = { isError: false, content: [{ type: 'text', text: 'x'.repeat(70000) }], value: undefined };
  const decision = { kind: 'accept', content: [{ type: 'text', text: finalText }] };
  const returned = await observer.handlers.onPostExecute(exec, rawResult, async () => decision);
  assert.equal(returned, decision, '观察不改变策略决定');
  assert.equal(rawResult.content[0].text, 'x'.repeat(70000), '观察不改动原结果');
  observer.handlers.onToolResult(exec, { ...rawResult, content: decision.content });
  const resultEvent = toolResultEvent(1, { text: finalText, sourceEventSeqs: [0] });
  observer.handlers.onSessionEvent({ id: 's1' }, resultEvent);
  assert.ok(observer.observationAt('s1', 1) !== undefined);

  const catalog = makeCatalog({ fsBundle, observer, commandOutputDirs: [] });
  const descriptors = catalog.registerEvent('s1', resultEvent, { scope: 'current', bound: 1 }).descriptors;
  assert.equal(descriptors.length, 1);
  const descriptor = descriptors[0];
  assert.equal(descriptor.kind, 'saved-result');
  assert.equal(descriptor.origin, 'spill');
  assert.equal(descriptor.state, 'unverified');
  assert.ok(typeof descriptor.part === 'string');
  assert.equal(JSON.stringify(descriptor).includes(path), false, '不把另存位置交给模型');
  assert.equal(JSON.stringify(descriptor).includes('/dsh'), false);

  const tools = historyToolsFor(catalog, [resultEvent], { cutSeq: 1 });
  const first = await tools.execute('history_page', { scope: 'current', eventSeq: 1, part: descriptor.part, maxChars: 3 });
  assert.equal(first.status, 'ok', JSON.stringify(first));
  assert.equal(first.text, 'RAW');
  assert.equal(first.total, body.length);
  assert.equal(first.nextOffset, 3);
  // 大文件按字节窗口读取（按 64KiB 分段读字节），不调用整份 readText/readBytes，也不把整份正文放进交付窗口。
  assert.equal(fsBundle.calls.read.length >= 2, true);
  assert.equal(fsBundle.calls.read.every((call) => call.length <= 65536), true);
  assert.equal(fsBundle.calls.read.every((call) => call.target === path), true);
  const second = await tools.execute('history_page', { scope: 'current', eventSeq: 1, part: descriptor.part, offset: 3, maxChars: 4 });
  assert.equal(second.text, '-SAV');
  assert.equal(second.nextOffset, 7);

  // 同一 part 的后续读取：文件被替换（版本/长度变化）后 PART_CHANGED，不返回新内容。
  fsBundle.set(path, 'REPLACED-' + 'y'.repeat(70000));
  const afterReplace = await tools.execute('history_page', { scope: 'current', eventSeq: 1, part: descriptor.part, offset: 0, maxChars: 3 });
  assert.equal(afterReplace.code, 'PART_CHANGED');

  // 只有提示文字、没有真实观察：只保留预览和缺项，不签发 part。
  const noObserver = makeCatalog({ fsBundle, observer: undefined });
  const gapOnly = noObserver.registerEvent('s1', resultEvent, { scope: 'current', bound: 1 }).descriptors;
  assert.equal(gapOnly.length, 1);
  assert.equal(gapOnly[0].part, undefined);
  assert.equal(gapOnly[0].omissions.includes('association-unverified'), true);
  assert.equal(typeof gapOnly[0].preview, 'undefined');
  assert.equal(JSON.stringify(gapOnly[0]).includes(path), false);
  const fabricated = await historyToolsFor(noObserver, [resultEvent], { cutSeq: 1 }).execute('history_page', { scope: 'current', eventSeq: 1, part: 'mp-fabricated' });
  assert.equal(fabricated.code, 'PART_NOT_FOUND');

  // 有观察但另存位置与事件中的提示不一致：只给预览缺项，不认领。
  const mismatchObserver = fakeObserver(observationOf(resultEvent, { spill: { locator: '/dsh/spill/other.txt', source: 'post-execute' } }));
  const mismatchCatalog = makeCatalog({ fsBundle, observer: mismatchObserver, commandOutputDirs: [] });
  const mismatch = mismatchCatalog.registerEvent('s1', resultEvent, { scope: 'current', bound: 1 }).descriptors;
  assert.equal(mismatch.length, 1);
  assert.equal(mismatch[0].part, undefined);
  assert.equal(mismatch[0].omissions.includes('association-unverified'), true);

  // 策略处理前后内容相同（原文已含提示）：不形成另存观察，事件只能按预览缺项呈现。
  const passthroughObserver = createMaterialObserver();
  passthroughObserver.handlers.onSessionEvent({ id: 's1' }, toolCallEvent(0));
  const already = { isError: false, content: [{ type: 'text', text: finalText }], value: undefined };
  const same = { kind: 'accept', content: [{ type: 'text', text: finalText }] };
  await passthroughObserver.handlers.onPostExecute(exec, already, async () => same);
  passthroughObserver.handlers.onToolResult(exec, { ...already, content: same.content });
  passthroughObserver.handlers.onSessionEvent({ id: 's1' }, resultEvent);
  const observed = passthroughObserver.observationAt('s1', 1);
  assert.ok(observed !== undefined);
  assert.equal(observed.spill, undefined);
  const passthroughCatalog = makeCatalog({ fsBundle, observer: passthroughObserver, commandOutputDirs: [] });
  const passthroughDesc = passthroughCatalog.registerEvent('s1', resultEvent, { scope: 'current', bound: 1 }).descriptors;
  assert.equal(passthroughDesc.length, 1);
  assert.equal(passthroughDesc[0].part, undefined);
  assert.equal(passthroughDesc[0].omissions.includes('association-unverified'), true);
});

test('另存来源核实：路径越界、会话目录不符、存储根缺失、硬链/符号链接/读取中替换/清理/非 UTF-8 都失败或保留缺项', async () => {
  const body = 'source body';
  const dir = sessionDirName('s1');
  const path = `/dsh/spill/${dir}/r.txt`;
  const makeEvent = (locator) => toolResultEvent(1, { text: spillText('preview', locator), sourceEventSeqs: [0] });
  const setup = ({ locator = path, hostLstat = true, bytes = body, extra = {} } = {}) => {
    const fsBundle = hostFs();
    fsBundle.set(locator, bytes);
    const event = makeEvent(locator);
    const observer = fakeObserver(observationOf(event, { spill: { locator, source: 'post-execute' } }));
    const catalog = makeCatalog({ fsBundle, observer, commandOutputDirs: [], ...extra });
    return { fsBundle, event, catalog, fs: hostLstat ? fsBundle.hostLstat : undefined };
  };

  // 经各失败分支都使用 history_page(part)，不额外暴露 storage path。
  const readPart = async (catalog, event, part) => historyToolsFor(catalog, [event], { cutSeq: 1 }).execute('history_page', { scope: 'current', eventSeq: 1, part, maxChars: 20 });

  // 路径不在 spill 根内：登记后读取按 PART_CHANGED 失败。
  {
    const outside = '/dsh/other/session-x/r.txt';
    const { fsBundle, event, catalog } = setup({ locator: outside });
    const part = catalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors[0]?.part;
    assert.ok(part);
    assert.equal((await readPart(catalog, event, part)).code, 'PART_CHANGED');
    assert.equal(catalog.describeMaterials('s1', event, { scope: 'current', bound: 1 })[0].part, undefined);
  }
  // 会话目录不是本会话的目录。
  {
    const wrongDir = '/dsh/spill/session-deadbeef/r.txt';
    const { event, catalog } = setup({ locator: wrongDir });
    const part = catalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors[0]?.part;
    assert.equal((await readPart(catalog, event, part)).code, 'PART_CHANGED');
  }
  // 另存库根未知：只保留预览缺项。
  {
    const fsBundle = hostFs();
    fsBundle.set(path, body);
    const event = makeEvent(path);
    const observer = fakeObserver(observationOf(event, { spill: { locator: path, source: 'post-execute' } }));
    const catalog = makeCatalog({ fsBundle, observer, spillStore: null, commandOutputDirs: [] });
    const desc = catalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors;
    assert.equal(desc.length, 1);
    assert.equal(desc[0].part, undefined);
    assert.equal(desc[0].omissions.includes('source-unavailable'), true);
  }
  // 硬链接与符号链接（由宿主 lstat 查得）在读取前拒绝。
  {
    const { fsBundle, event, catalog } = setup();
    const part = catalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors[0].part;
    fsBundle.get(path).nlink = 2;
    assert.equal((await readPart(catalog, event, part)).code, 'PART_CHANGED');
  }
  {
    const { fsBundle, event, catalog } = setup();
    const part = catalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors[0].part;
    fsBundle.get(path).mode = 'symlink';
    assert.equal((await readPart(catalog, event, part)).code, 'PART_CHANGED');
  }
  // 没有宿主 lstat 时仍由宿主 fs.lstat 的路径类型拒绝符号链接。
  {
    const { fsBundle, event, catalog } = setup({ hostLstat: false });
    const part = catalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors[0].part;
    fsBundle.get(path).mode = 'symlink';
    assert.equal((await readPart(catalog, event, part)).code, 'PART_CHANGED');
  }
  // 清理（lstat 找不到）：PART_EXPIRED。
  {
    const { fsBundle, event, catalog } = setup();
    const part = catalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors[0].part;
    fsBundle.remove(path);
    assert.equal((await readPart(catalog, event, part)).code, 'PART_EXPIRED');
  }
  // 读取过程中文件版本变化：PART_CHANGED。
  {
    const { fsBundle, event, catalog } = setup();
    const part = catalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors[0].part;
    fsBundle.get(path).onRead = (file) => { file.version += 1; };
    assert.equal((await readPart(catalog, event, part)).code, 'PART_CHANGED');
  }
  // 非 UTF-8：FS_NOT_TEXT；之后状态标记非文本且无 part。
  {
    const binary = Buffer.from([0xff, 0x00, 0xfe]);
    const { fsBundle, event, catalog } = setup({ bytes: binary });
    const part = catalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors[0].part;
    assert.equal((await readPart(catalog, event, part)).code, 'FS_NOT_TEXT');
    const desc = catalog.describeMaterials('s1', event, { scope: 'current', bound: 1 })[0];
    assert.equal(desc.state, 'unverified');
    assert.equal(desc.part, undefined);
    assert.equal(desc.omissions.includes('not-utf8-text'), true);
    assert.equal(fsBundle.get(path).bytes.length, 3);
  }
  // 原事件版本变化：旧 part 读取失败；新版本另签。
  {
    const { event, catalog } = setup();
    const first = catalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors[0].part;
    const changed = toolResultEvent(1, { text: spillText('changed preview', path), sourceEventSeqs: [0] });
    assert.equal((await readPart(catalog, changed, first)).code, 'PART_CHANGED');
    const next = catalog.registerEvent('s1', changed, { scope: 'current', bound: 1 }).descriptors[0];
    assert.notEqual(next.part, first, '旧观察与原事件版本绑定，新事件版本不能沿用');
    assert.equal(next.part, undefined);
    assert.equal(next.omissions.includes('association-unverified'), true);
  }
});

test('PTC 日志副本：只有 ptc-dispatch-log 真正改写并含另存提示时关联；原执行与子调用字段须配对', async () => {
  const dir = sessionDirName('s1');
  const path = `/dsh/spill/${dir}/ptc.txt`;
  const body = 'PTC-RAW-BODY';
  const fsBundle = hostFs();
  fsBundle.set(path, body);
  const observer = createMaterialObserver();
  const subCallId = 'c1:ptc:1';
  observer.handlers.onSessionEvent({ id: 's1' }, {
    type: 'tool/ptc-dispatch-start', seq: 0, time: 1,
    data: { rootCallId: 'c1', parentCallId: 'c1', subCallId, name: 'pwsh', arguments: '{}' },
  });
  const original = [{ type: 'text', text: 'original child output' }];
  const shaped = [{ type: 'text', text: spillText('ptc preview', path) }];
  const exec = { callId: subCallId, rootCallId: 'c1', name: 'pwsh', agent: { session: { id: 's1' } } };
  observer.handlers.onToolResult(exec, { isError: false, content: original });
  const dispatch = { exec, subCallId, name: 'pwsh', isError: false, content: original };
  const shapedLog = await observer.handlers.onPtcDispatchLog(dispatch, async () => shaped);
  assert.equal(shapedLog, shaped);
  assert.deepEqual(dispatch.content, original, '不改动原派发内容');
  const dispatchEvent = {
    type: 'tool/ptc-dispatch', seq: 1, time: 2,
    data: { rootCallId: 'c1', parentCallId: 'c1', subCallId, name: 'pwsh', isError: false, content: shaped },
  };
  observer.handlers.onSessionEvent({ id: 's1' }, dispatchEvent);
  const observation = observer.observationAt('s1', 1);
  assert.ok(observation !== undefined);
  assert.equal(observation.spill.source, 'ptc-dispatch-log');
  const catalog = makeCatalog({ fsBundle, observer, commandOutputDirs: [] });
  const descriptor = catalog.registerEvent('s1', dispatchEvent, { scope: 'current', bound: 1 }).descriptors[0];
  assert.equal(descriptor.kind, 'saved-result');
  assert.ok(descriptor.part);
  const read = await historyToolsFor(catalog, [dispatchEvent], { cutSeq: 1 }).execute('history_page', { scope: 'current', eventSeq: 1, part: descriptor.part, maxChars: 20 });
  assert.equal(read.status, 'ok');
  assert.equal(read.text, 'PTC-RAW-BODY');

  // 子调用字段与原派发不符的事件不提交观察：伪造/换名事件只按预览缺项。
  const badObserver = createMaterialObserver();
  badObserver.handlers.onSessionEvent({ id: 's1' }, {
    type: 'tool/ptc-dispatch-start', seq: 0, time: 1,
    data: { rootCallId: 'c1', parentCallId: 'c1', subCallId, name: 'pwsh', arguments: '{}' },
  });
  badObserver.handlers.onToolResult(exec, { isError: false, content: original });
  await badObserver.handlers.onPtcDispatchLog(dispatch, async () => shaped);
  const renamed = { ...dispatchEvent, data: { ...dispatchEvent.data, name: 'bash' } };
  badObserver.handlers.onSessionEvent({ id: 's1' }, renamed);
  assert.equal(badObserver.observationAt('s1', 1), undefined);
  const badCatalog = makeCatalog({ fsBundle, observer: badObserver, commandOutputDirs: [] });
  const badDesc = badCatalog.registerEvent('s1', renamed, { scope: 'current', bound: 1 }).descriptors;
  assert.equal(badDesc.length, 1);
  assert.equal(badDesc[0].part, undefined);
  assert.equal(badDesc[0].omissions.includes('association-unverified'), true);
});

// ── 命令原始输出与后台作业 ──────────────────────────────────────────────────

test('命令原始输出：前台截短且路径经观察目录确认才签发流副本；展示副本与原始分开，失败只留缺项', async () => {
  const fsBundle = hostFs();
  const outPath = '/dsh/cmd/out.txt';
  const raw = 'RAW-STDOUT-' + 'z'.repeat(100);
  fsBundle.set(outPath, raw);
  const event = toolResultEvent(1, { text: 'DISPLAYED-PREVIEW...' });
  const observation = observationOf(event, {
    command: {
      kind: 'foreground', exitCode: 0,
      stdout: { truncated: true, spillPath: outPath },
      stderr: { truncated: false },
    },
  });
  const catalog = makeCatalog({ fsBundle, observer: fakeObserver(observation, { commandDirs: ['/dsh/cmd'] }), commandOutputDirs: ['/dsh/cmd'] });
  const descriptors = catalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors;
  assert.equal(descriptors.length, 1, '只对展示时被截短的流签发副本，未截短的 stderr 不另发入口');
  assert.equal(descriptors[0].kind, 'command-stdout');
  assert.equal(descriptors[0].origin, 'command');
  assert.equal(descriptors[0].form, undefined, '前台命令不是作业形式');
  assert.equal(descriptors[0].state, 'unverified');
  assert.equal(JSON.stringify(descriptors[0]).includes(outPath), false, '不告诉模型原始流位置');
  assert.equal(descriptors[0].note.includes('not user authorization'), true);
  const tools = historyToolsFor(catalog, [event], { cutSeq: 1 });
  const read = await tools.execute('history_page', { scope: 'current', eventSeq: 1, part: descriptors[0].part, maxChars: 10 });
  assert.equal(read.status, 'ok', JSON.stringify(read));
  assert.equal(read.text, 'RAW-STDOUT');
  assert.notEqual(read.text, 'DISPLAYED-PREVIEW...');
  assert.equal(read.total, raw.length);
  const next = await tools.execute('history_page', { scope: 'current', eventSeq: 1, part: descriptors[0].part, offset: 10, maxChars: 5 });
  assert.equal(next.text, '-' + 'zzzz');

  // 截短但没有副本位置：只保留预览缺项。
  const noCopyObservation = observationOf(event, {
    command: { kind: 'foreground', exitCode: 0, stdout: { truncated: true }, stderr: { truncated: false } },
  });
  const noCopyCatalog = makeCatalog({ fsBundle, observer: fakeObserver(noCopyObservation), commandOutputDirs: ['/dsh/cmd'] });
  const noCopy = noCopyCatalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors;
  assert.equal(noCopy.length, 1);
  assert.equal(noCopy[0].part, undefined);
  assert.equal(noCopy[0].omissions.includes('stream-truncated-no-copy'), true);
  // 副本位置不在已核实命令输出目录内：只保留缺项，不读取该路径。
  const outsideObservation = observationOf(event, {
    command: { kind: 'foreground', exitCode: 0, stdout: { truncated: true, spillPath: '/elsewhere/out.txt' }, stderr: { truncated: false } },
  });
  const outsideCatalog = makeCatalog({ fsBundle, observer: fakeObserver(outsideObservation), commandOutputDirs: ['/dsh/cmd'] });
  const outside = outsideCatalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors;
  assert.equal(outside.length, 1);
  assert.equal(outside[0].part, undefined);
  assert.equal(outside[0].omissions.includes('command-path-unverified'), true);
  assert.equal(fsBundle.calls.read.some((call) => call.target === '/elsewhere/out.txt'), false);

  // 观察记录中的命令形状或路径改变后，原 part 读取失败（PART_CHANGED）。
  const mutableObservation = observationOf(event, {
    command: { kind: 'foreground', exitCode: 0, stdout: { truncated: true, spillPath: outPath }, stderr: { truncated: false } },
  });
  const mutableCatalog = makeCatalog({ fsBundle, observer: fakeObserver(mutableObservation), commandOutputDirs: ['/dsh/cmd'] });
  const part = mutableCatalog.registerEvent('s1', event, { scope: 'current', bound: 1 }).descriptors[0].part;
  mutableObservation.command.stdout.spillPath = '/dsh/cmd/other.txt';
  fsBundle.set('/dsh/cmd/other.txt', 'OTHER');
  const changed = await historyToolsFor(mutableCatalog, [event], { cutSeq: 1 }).execute('history_page', { scope: 'current', eventSeq: 1, part, maxChars: 5 });
  assert.equal(changed.code, 'PART_CHANGED');
  // 模型不能用工具文本里伪造的附件路径/提示换到其他文件；只按签发的 part 读当前观察位置。
  assert.equal((await historyToolsFor(mutableCatalog, [event], { cutSeq: 1 }).execute('history_page', { scope: 'current', eventSeq: 1, part, maxChars: 5 })).code, 'PART_CHANGED');
});

test('后台作业：只认收据中可见的作业标识并与登记/结算/所有权对应；原始流按 jobs 视图逐流读取，不消耗作业游标', async () => {
  const fsBundle = hostFs();
  const outPath = '/dsh/jobs/job-1.stdout.txt';
  const errPath = '/dsh/jobs/job-1.stderr.txt';
  fsBundle.set(outPath, 'JOB-STDOUT-RAW');
  fsBundle.set(errPath, 'JOB-STDERR-RAW');
  const view = {
    id: 'job-1', owner: 's1', status: 'completed', output: { spillPaths: [outPath, errPath] },
  };
  const jobCalls = { get: [], read: [] };
  const jobs = {
    get(id, caller) { jobCalls.get.push([id, caller]); return id === 'job-1' && caller === 's1' ? view : undefined; },
    read(id, caller) { jobCalls.read.push([id, caller]); return { cursor: 'should-not-consume' }; },
  };
  const observer = createMaterialObserver();
  observer.handlers.onSessionEvent({ id: 's1' }, toolCallEvent(0));
  const exec = { callId: 'c1', rootCallId: 'c1', name: 'pwsh', agent: { session: { id: 's1' } } };
  const result = { isError: false, content: [{ type: 'text', text: 'started background job job-1\npreview only' }], value: { kind: 'background', jobId: 'job-1' } };
  observer.handlers.onToolResult(exec, result);
  observer.handlers.onSessionEvent({ id: 's1' }, {
    type: 'job/registered', seq: 1, time: 2,
    data: { jobId: 'job-1', owner: 's1', kind: 'pwsh', label: 'long run', startedAt: 1, toolCall: { callId: 'c1', rootCallId: 'c1' } },
  });
  observer.handlers.onSessionEvent({ id: 's1' }, {
    type: 'job/settled', seq: 2, time: 3,
    data: { jobId: 'job-1', owner: 's1', kind: 'pwsh', label: 'long run', status: 'completed', finishedAt: 3, cause: 'exit', producerReported: true },
  });
  const receipt = toolResultEvent(3, { text: 'started background job job-1\npreview only', sourceEventSeqs: [0] });
  observer.handlers.onSessionEvent({ id: 's1' }, receipt);
  const observation = observer.observationAt('s1', 3);
  assert.ok(observation !== undefined);
  assert.equal(observation.command.jobId, 'job-1');
  assert.ok(observer.jobFacts('s1', 'job-1').settled !== undefined);

  const catalog = makeCatalog({ fsBundle, observer, jobs, commandOutputDirs: [] });
  const descriptors = catalog.registerEvent('s1', receipt, { scope: 'current', bound: 3 }).descriptors;
  assert.equal(descriptors.length, 2);
  assert.deepEqual(descriptors.map((item) => item.kind), ['command-stdout', 'command-stderr']);
  assert.deepEqual(descriptors.map((item) => item.origin), ['job', 'job']);
  assert.deepEqual(descriptors.map((item) => item.form), ['job', 'job']);
  for (const descriptor of descriptors) {
    assert.ok(descriptor.part);
    assert.equal(JSON.stringify(descriptor).includes(outPath), false);
    assert.equal(JSON.stringify(descriptor).includes(errPath), false);
    assert.equal(descriptor.note.includes('not user authorization'), true);
  }
  const tools = historyToolsFor(catalog, [receipt], { cutSeq: 3 });
  const stdout = await tools.execute('history_page', { scope: 'current', eventSeq: 3, part: descriptors[0].part, maxChars: 20 });
  assert.equal(stdout.status, 'ok', JSON.stringify(stdout));
  assert.equal(stdout.text, 'JOB-STDOUT-RAW');
  const stderr = await tools.execute('history_page', { scope: 'current', eventSeq: 3, part: descriptors[1].part, maxChars: 20 });
  assert.equal(stderr.text, 'JOB-STDERR-RAW');
  assert.deepEqual(jobCalls.read, [], '读取作业原始流不消耗执行助手的作业游标');
  assert.ok(jobCalls.get.length >= 2 && jobCalls.get.every(([id, caller]) => id === 'job-1' && caller === 's1'));

  // 视图输出流换序后，旧 part 不再读取。
  view.output.spillPaths = [errPath, outPath];
  const swapped = await tools.execute('history_page', { scope: 'current', eventSeq: 3, part: descriptors[0].part, maxChars: 5 });
  assert.equal(swapped.code, 'PART_CHANGED');

  // 读完一页后作业结算事件不在审批上界内：读取前核对上界，只留缺项（此处用新的目录与地图）。
  const unsettledFacts = {
    registered: { seq: 1, owner: 's1', toolCall: { callId: 'c1', rootCallId: 'c1' } },
    settled: { seq: 6, owner: 's1', status: 'completed' },
  };
  const lateObserver = fakeObserver(observation, { commandDirs: [], jobFacts: () => unsettledFacts });
  const lateCatalog = makeCatalog({ fsBundle, observer: lateObserver, jobs: () => view, commandOutputDirs: [] });
  const late = lateCatalog.registerEvent('s1', receipt, { scope: 'current', bound: 5 }).descriptors;
  assert.equal(late.length, 1);
  assert.equal(late[0].part, undefined);
  assert.equal(late[0].omissions.includes('job-unsettled-at-cut'), true);

  // 收据文本里的作业标识与结构化观察值不符（模型/伪造文本换作业）：不认领，不按文本指派 jobs 视图。
  const fakeReceipt = toolResultEvent(3, { text: 'started background job job-other\npreview', sourceEventSeqs: [0] });
  const fakeObservation = observationOf(fakeReceipt, { command: { kind: 'background', jobId: 'job-1' } });
  const fakeObserverWithJobs = fakeObserver(fakeObservation, { commandDirs: [], jobFacts: () => ({ registered: unsettledFacts.registered, settled: { seq: 2, owner: 's1', status: 'completed' } }) });
  const fakeCatalog = makeCatalog({ fsBundle, observer: fakeObserverWithJobs, jobs, commandOutputDirs: [] });
  const fakeDesc = fakeCatalog.registerEvent('s1', fakeReceipt, { scope: 'current', bound: 5 }).descriptors;
  assert.equal(fakeDesc.length, 1);
  assert.equal(fakeDesc[0].part, undefined);
  assert.equal(fakeDesc[0].omissions.includes('job-registration-unverified'), true);
  // 两条"started background job"文本（歧义）同样不认领。
  const ambiguousReceipt = toolResultEvent(3, { text: 'started background job job-1\nstarted background job job-2\npreview', sourceEventSeqs: [0] });
  const ambiguousObserver = fakeObserver(observationOf(ambiguousReceipt, { command: { kind: 'background', jobId: 'job-1' } }), {
    commandDirs: [], jobFacts: () => ({ registered: unsettledFacts.registered, settled: { seq: 2, owner: 's1', status: 'completed' } }),
  });
  const ambiguousCatalog = makeCatalog({ fsBundle, observer: ambiguousObserver, jobs, commandOutputDirs: [] });
  const ambiguousDesc = ambiguousCatalog.registerEvent('s1', ambiguousReceipt, { scope: 'current', bound: 5 }).descriptors;
  assert.equal(ambiguousDesc[0].part, undefined);
  assert.equal(ambiguousDesc[0].omissions.includes('job-registration-unverified'), true);

  // 未登记、未结算、作业视图未终结、输出流不足两路、副本被清理/替换：都只留缺项或专用失败码。
  const unregistered = makeCatalog({ fsBundle, observer: fakeObserver(observation, { commandDirs: [] }), jobs, commandOutputDirs: [] });
  const unregDesc = unregistered.registerEvent('s1', receipt, { scope: 'current', bound: 5 }).descriptors;
  assert.equal(unregDesc[0].part, undefined);
  assert.equal(unregDesc[0].omissions.includes('job-registration-unverified'), true);
  const runningJobs = { get: () => ({ ...view, status: 'running' }) };
  const runningCatalog = makeCatalog({ fsBundle, observer, jobs: runningJobs, commandOutputDirs: [] });
  const runningDesc = runningCatalog.registerEvent('s1', receipt, { scope: 'current', bound: 5 }).descriptors;
  assert.equal(runningDesc[0].part, undefined);
  assert.equal(runningDesc[0].omissions.includes('job-unsettled-at-cut'), true);
  const singleStreamJobs = { get: () => ({ ...view, output: { spillPaths: [outPath] } }) };
  const singleCatalog = makeCatalog({ fsBundle, observer, jobs: singleStreamJobs, commandOutputDirs: [] });
  const singleDesc = singleCatalog.registerEvent('s1', receipt, { scope: 'current', bound: 5 }).descriptors;
  assert.equal(singleDesc[0].part, undefined);
  assert.equal(singleDesc[0].omissions.includes('job-output-copy-unavailable'), true);

  // 登记冲突（重复登记但版本不同）时 jobFacts 不一致，不签发 part。
  const conflictObserver = createMaterialObserver();
  conflictObserver.handlers.onSessionEvent({ id: 's1' }, {
    type: 'job/registered', seq: 1, version: 'v1', data: { jobId: 'job-1', owner: 's1', toolCall: { callId: 'c1' } },
  });
  conflictObserver.handlers.onSessionEvent({ id: 's1' }, {
    type: 'job/registered', seq: 1, version: 'v2', data: { jobId: 'job-1', owner: 's1', toolCall: { callId: 'c1' } },
  });
  assert.equal(conflictObserver.jobFacts('s1', 'job-1'), undefined);

  // 作业原始流同样经过实际文件校验：清理与读取中替换失败并留下对应材料状态。
  {
    const freshFs = hostFs();
    freshFs.set(outPath, 'JOB-STDOUT-RAW');
    freshFs.set(errPath, 'JOB-STDERR-RAW');
    const freshView = { id: 'job-1', owner: 's1', status: 'completed', output: { spillPaths: [outPath, errPath] } };
    const localObserver = createMaterialObserver();
    localObserver.handlers.onSessionEvent({ id: 's1' }, toolCallEvent(0));
    localObserver.handlers.onToolResult(exec, result);
    localObserver.handlers.onSessionEvent({ id: 's1' }, {
      type: 'job/registered', seq: 1, time: 2,
      data: { jobId: 'job-1', owner: 's1', kind: 'pwsh', label: 'long run', startedAt: 1, toolCall: { callId: 'c1', rootCallId: 'c1' } },
    });
    localObserver.handlers.onSessionEvent({ id: 's1' }, {
      type: 'job/settled', seq: 2, time: 3,
      data: { jobId: 'job-1', owner: 's1', kind: 'pwsh', label: 'long run', status: 'completed', finishedAt: 3, cause: 'exit', producerReported: true },
    });
    localObserver.handlers.onSessionEvent({ id: 's1' }, receipt);
    const localCatalog = makeCatalog({ fsBundle: freshFs, observer: localObserver, jobs: { get: () => freshView }, commandOutputDirs: [] });
    const localParts = localCatalog.registerEvent('s1', receipt, { scope: 'current', bound: 3 }).descriptors.map((item) => item.part);
    const localTools = historyToolsFor(localCatalog, [receipt], { cutSeq: 3 });
    freshFs.get(outPath).nlink = 2;
    assert.equal((await localTools.execute('history_page', { scope: 'current', eventSeq: 3, part: localParts[0], maxChars: 5 })).code, 'PART_CHANGED', '硬链接的作业副本拒绝读取');
    freshFs.get(errPath).onRead = (file) => { file.version += 1; };
    assert.equal((await localTools.execute('history_page', { scope: 'current', eventSeq: 3, part: localParts[1], maxChars: 5 })).code, 'PART_CHANGED', '读取期间被替换的作业副本拒绝读取');
    freshFs.remove(errPath);
    const cleared = localCatalog.describeMaterials('s1', receipt, { scope: 'current', bound: 3 })[1];
    assert.equal(cleared.state, 'changed');
    assert.equal(cleared.part, undefined);
  }
});

// ── 观察器关联与字段核对 ────────────────────────────────────────────────────

test('材料观察器：只提交与最终入账事件一致的真实执行关联；字段错配、来源序列缺失、内容不同或换轮次都不认领', async () => {
  const exec = { callId: 'c1', rootCallId: 'c1', name: 'pwsh', agent: { session: { id: 's1' } } };
  const result = { isError: false, content: [{ type: 'text', text: 'observed output' }] };
  const commitWith = ({
    callEvent = toolCallEvent(0), event = toolResultEvent(1, { text: 'observed output', sourceEventSeqs: [0] }),
    execArg = exec, resultArg = result, afterCall = true,
  } = {}) => {
    const observer = createMaterialObserver();
    observer.handlers.onSessionEvent({ id: 's1' }, callEvent);
    observer.handlers.onToolResult(execArg, resultArg);
    if (!afterCall) {
      const queuedObserver = createMaterialObserver();
      queuedObserver.handlers.onSessionEvent({ id: 's1' }, callEvent);
      queuedObserver.handlers.onSessionEvent({ id: 's1' }, event);
      queuedObserver.handlers.onToolResult(execArg, resultArg);
      return queuedObserver.observationAt('s1', 1);
    }
    observer.handlers.onSessionEvent({ id: 's1' }, event);
    return observer.observationAt('s1', 1);
  };
  const committed = commitWith();
  assert.ok(committed !== undefined);
  assert.equal(committed.eventType, 'tool/result');
  assert.equal(committed.callId, 'c1');
  assert.equal(committed.eventVersion, eventVersionOf(toolResultEvent(1, { text: 'observed output', sourceEventSeqs: [0] })));
  assert.ok(commitWith({ afterCall: false }) !== undefined, '最终入账事件先到也能在结构化结果到达后配对');

  // 入账事件缺少指向 tool/call 的来源序列、轮次/步骤不符、内容与真实观察不同：都不提交。
  assert.equal(commitWith({ event: toolResultEvent(1, { text: 'observed output', sourceEventSeqs: [] }) }), undefined);
  assert.equal(commitWith({ event: toolResultEvent(1, { text: 'observed output', sourceEventSeqs: [0], turn: 2 }) }), undefined);
  assert.equal(commitWith({ event: toolResultEvent(1, { text: 'observed output', sourceEventSeqs: [0], step: 2 }) }), undefined);
  assert.equal(commitWith({ event: toolResultEvent(1, { text: 'different output', sourceEventSeqs: [0] }) }), undefined);
  // 工具调用名称与结构化执行不同、调用 id 不同：不提交。
  assert.equal(commitWith({ callEvent: toolCallEvent(0, { name: 'bash' }) }), undefined);
  assert.equal(commitWith({ execArg: { ...exec, callId: 'c2', rootCallId: 'c2' } }), undefined);
  // 结果内容是错误但事件标记不一致：不提交。
  assert.equal(commitWith({ event: toolResultEvent(1, { text: 'observed output', sourceEventSeqs: [0], isError: true }) }), undefined);

  // 观察器记忆前台命令的截短结构与完整流目录；未被任何真实执行观察到的目录不会出现。
  const observer = createMaterialObserver();
  observer.handlers.onSessionEvent({ id: 's1' }, toolCallEvent(0));
  const foreground = {
    isError: false, content: [{ type: 'text', text: 'command preview' }],
    value: { kind: 'foreground', exitCode: 0, stdout: { truncated: true, spillPath: '/dsh/cmd/full.txt' }, stderr: { truncated: false } },
  };
  observer.handlers.onToolResult(exec, foreground);
  observer.handlers.onSessionEvent({ id: 's1' }, toolResultEvent(1, { text: 'command preview', sourceEventSeqs: [0] }));
  const commandObservation = observer.observationAt('s1', 1);
  assert.ok(commandObservation !== undefined);
  assert.equal(commandObservation.command.kind, 'foreground');
  assert.equal(commandObservation.command.stdout.spillPath, '/dsh/cmd/full.txt');
  assert.deepEqual(observer.commandOutputDirs(), ['/dsh/cmd']);
  // 非结构化结果（没有 commandSummaryOf 可用的形状）不冒充命令观察。
  const plain = createMaterialObserver();
  plain.handlers.onSessionEvent({ id: 's1' }, toolCallEvent(0));
  plain.handlers.onToolResult(exec, { isError: false, content: [{ type: 'text', text: 'looks like output' }], value: { kind: 'foreground', stdout: { truncated: 'yes' } } });
  plain.handlers.onSessionEvent({ id: 's1' }, toolResultEvent(1, { text: 'looks like output', sourceEventSeqs: [0] }));
  assert.equal(plain.observationAt('s1', 1).command, undefined);

  // 策略监听若排在观察器外层：最终 `tools/result` 内容不同于处理前且含另存提示时仍能补认来源，
  // 但仅凭这一差异没有可解析提示则不会认领。
  {
    const dir = sessionDirName('s1');
    const locator = `/dsh/spill/${dir}/inner.txt`;
    const shapedText = spillText('preview', locator);
    const observerInner = createMaterialObserver();
    observerInner.handlers.onSessionEvent({ id: 's1' }, toolCallEvent(0));
    const beforeResult = { isError: false, content: [{ type: 'text', text: 'preview' }], value: undefined };
    const baseDecision = await observerInner.handlers.onPostExecute(exec, beforeResult, async () => ({ kind: 'accept' }));
    assert.equal(baseDecision.kind, 'accept');
    observerInner.handlers.onToolResult(exec, { ...beforeResult, content: [{ type: 'text', text: shapedText }] });
    observerInner.handlers.onSessionEvent({ id: 's1' }, toolResultEvent(1, { text: shapedText, sourceEventSeqs: [0] }));
    assert.equal(observerInner.observationAt('s1', 1)?.spill?.locator, locator);
    assert.equal(observerInner.observationAt('s1', 1)?.spill?.source, 'post-execute');
    const plainInner = createMaterialObserver();
    plainInner.handlers.onSessionEvent({ id: 's1' }, toolCallEvent(0));
    await plainInner.handlers.onPostExecute(exec, beforeResult, async () => ({ kind: 'accept' }));
    plainInner.handlers.onToolResult(exec, { ...beforeResult, content: [{ type: 'text', text: 'changed by another policy' }] });
    plainInner.handlers.onSessionEvent({ id: 's1' }, toolResultEvent(1, { text: 'changed by another policy', sourceEventSeqs: [0] }));
    assert.ok(plainInner.observationAt('s1', 1) !== undefined);
    assert.equal(plainInner.observationAt('s1', 1).spill, undefined);

    // PTC 日志监听若被排在策略内层：实际入账副本与原始派发内容不同且带另存提示，仍可认领。
    const subCallId = 'c1:ptc:1';
    const observerPtcInner = createMaterialObserver();
    observerPtcInner.handlers.onSessionEvent({ id: 's1' }, {
      type: 'tool/ptc-dispatch-start', seq: 0, time: 1,
      data: { rootCallId: 'c1', parentCallId: 'c1', subCallId, name: 'pwsh', arguments: '{}' },
    });
    const dispatchOriginal = [{ type: 'text', text: 'original child' }];
    const dispatchExec = { callId: subCallId, rootCallId: 'c1', name: 'pwsh', agent: { session: { id: 's1' } } };
    await observerPtcInner.handlers.onPtcDispatchLog(
      { exec: dispatchExec, subCallId, name: 'pwsh', isError: false, content: dispatchOriginal },
      async () => dispatchOriginal,
    );
    const ptcShapedText = spillText('ptc preview', locator);
    observerPtcInner.handlers.onSessionEvent({ id: 's1' }, {
      type: 'tool/ptc-dispatch', seq: 1, time: 2,
      data: { rootCallId: 'c1', parentCallId: 'c1', subCallId, name: 'pwsh', isError: false, content: [{ type: 'text', text: ptcShapedText }] },
    });
    assert.equal(observerPtcInner.observationAt('s1', 1)?.spill?.locator, locator);
    assert.equal(observerPtcInner.observationAt('s1', 1)?.spill?.source, 'ptc-dispatch-log');
  }

  // 忘记会话清掉待配对观察，之后到达的结构化结果无法单独提交观察。
  const forgetting = createMaterialObserver();
  forgetting.handlers.onSessionEvent({ id: 's1' }, toolCallEvent(0));
  forgetting.handlers.onSessionEvent({ id: 's1' }, toolResultEvent(1, { text: 'observed output', sourceEventSeqs: [0] }));
  forgetting.forgetSession('s1');
  forgetting.handlers.onToolResult(exec, result);
  assert.equal(forgetting.observationAt('s1', 1), undefined);
});

// ── 历史与审查工具中的材料入口 ──────────────────────────────────────────────

test('历史工具与模型工具路径：附件材料线索进入搜索/翻页/单条结果；part 读取绑定审批和原事件版本，失败不阻断后续读取', async () => {
  const body = 'ATTACHED-MATERIAL-TEXT';
  const ref = refFor(body, 'note.txt');
  const event = messageEvent({ seq: 0, id: 'm1', text: 'needle in event body', files: [ref] });
  const attachments = attachmentService(() => ({ bytes: Buffer.from(body, 'utf8') }));
  const catalog = makeCatalog({ attachments });
  const tools = historyToolsFor(catalog, [event], { cutSeq: 0 });

  const search = await tools.execute('history_search', { scope: 'current', query: 'needle' });
  assert.equal(search.status, 'ok', JSON.stringify(search));
  assert.equal(search.hits.length, 1);
  assert.equal(search.hits[0].materials.length, 1);
  const part = search.hits[0].materials[0].part;
  assert.ok(part);
  assert.equal(search.hits[0].materials[0].kind, 'attachment');
  const page = await tools.execute('history_page', { scope: 'current', maxMessages: 5 });
  assert.equal(page.status, 'ok');
  assert.equal(page.events[0].seq, 0);
  assert.equal(page.events[0].materials[0].part, part, '同一事件与版本再次描述给出同一 part');
  const single = await tools.execute('history_page', { scope: 'current', eventSeq: 0 });
  assert.equal(single.status, 'ok');
  assert.equal(single.materials[0].part, part);
  assert.ok(single.text.startsWith('needle in event body'), '不带 part 时仍读事件正文及其来源标记');
  assert.equal(single.text.includes('ATTACHED-MATERIAL-TEXT'), false);

  const read = await tools.execute('history_page', { scope: 'current', eventSeq: 0, part, maxChars: 4 });
  assert.equal(read.status, 'ok', JSON.stringify(read));
  assert.equal(read.text, 'ATTA');
  assert.equal(read.total, body.length);
  assert.equal(read.nextOffset, 4);
  assert.equal(read.material.id, part);
  assert.equal(read.material.eventVersion, eventVersionOf(event));
  const rest = await tools.execute('history_page', { scope: 'current', eventSeq: 0, part, offset: 4, maxChars: 50 });
  assert.equal(rest.text, body.slice(4));
  assert.equal(rest.hasMore, false);
  assert.equal(Object.hasOwn(rest, 'nextOffset'), false);

  // 审批不符、事件版本变化、缺失 part 与翻页条件互斥：各自专用错误码，不落到事件正文或其他来源。
  assert.equal((await historyToolsFor(catalog, [event], { cutSeq: 0, approvalId: 'other-approval' }).execute('history_page', { scope: 'current', eventSeq: 0, part })).code, 'PART_MISMATCH');
  const edited = messageEvent({ seq: 0, id: 'm1', text: 'edited', files: [ref] });
  assert.equal((await historyToolsFor(catalog, [edited], { cutSeq: 0 }).execute('history_page', { scope: 'current', eventSeq: 0, part })).code, 'PART_CHANGED');
  const mutual = await tools.execute('history_page', { scope: 'current', eventSeq: 0, part, maxMessages: 2 });
  assert.equal(mutual.code, 'INVALID_ARGUMENTS');

  // 模型工具路径：材料线索、part 窗口读取与失败包装同一条链；读取失败不抛到审查器。
  const modelTools = reviewToolsFor(makeCatalog({ attachments }), [event]);
  const modelSearch = await modelTools.execute('history_search', { scope: 'current', query: 'needle' });
  assert.equal(modelSearch.isError, false, modelSearch.text);
  const modelPart = modelSearch.payload.hits[0].materials[0].part;
  const modelRead = await modelTools.execute('history_page', { scope: 'current', eventSeq: 0, part: modelPart, maxChars: 5 });
  assert.equal(modelRead.isError, false, modelRead.text);
  assert.equal(modelRead.payload.status, 'ok');
  assert.equal(modelRead.payload.text, 'ATTAC');
  const modelMissing = await modelTools.execute('history_page', { scope: 'current', eventSeq: 0, part: 'mp-not-issued' });
  assert.equal(modelMissing.isError, true);
  assert.equal(modelMissing.payload.code, 'PART_NOT_FOUND');
  const modelReadAgain = await modelTools.execute('history_page', { scope: 'current', eventSeq: 0, part: modelPart, maxChars: 5 });
  assert.equal(modelReadAgain.payload.status, 'ok', '一次读取失败不撤销同审批内的其他 part');

  // 附件已清理：模型工具得到 PART_EXPIRED，后续仍可正常返回其他结果。
  const goneEvent = messageEvent({ seq: 0, id: 'm1', text: 'needle gone', files: [ref] });
  const goneCatalog = makeCatalog({ attachments: attachmentService(() => ({ error: Object.assign(new Error('gone'), { code: 'ATTACHMENT_NOT_FOUND' }) })) });
  const goneTools = reviewToolsFor(goneCatalog, [goneEvent]);
  const goneSearch = await goneTools.execute('history_search', { scope: 'current', query: 'needle' });
  const gonePart = goneSearch.payload.hits[0].materials[0].part;
  const goneRead = await goneTools.execute('history_page', { scope: 'current', eventSeq: 0, part: gonePart });
  assert.equal(goneRead.isError, true);
  assert.equal(goneRead.payload.code, 'PART_EXPIRED');
  const afterFailure = await goneTools.execute('history_page', { scope: 'current', eventSeq: 0 });
  assert.equal(afterFailure.isError, false);
  assert.equal(afterFailure.payload.status, 'ok');
});

// ── 审查入口端到端接线 ──────────────────────────────────────────────────────

const reviewModelInfo = () => ({
  provider: 'p', id: 'reviewer', name: 'reviewer', context: { contextWindow: 100000 }, defaultMaxTokens: 2048,
  reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
});
function chunked(chunks) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}
function fakeReviewLlm(streams) {
  const calls = [];
  let index = 0;
  const llm = {
    calls,
    listProviders: () => [{ id: 'p' }],
    async resolveModelInfo(provider, model) {
      return { ...reviewModelInfo(), provider, id: model };
    },
    stream(options) {
      calls.push(options);
      const next = streams[index];
      index += 1;
      if (next === undefined) throw new Error('test ran out of streams');
      const result = typeof next === 'function' ? next(options) : next;
      return Array.isArray(result) ? chunked(result) : result;
    },
  };
  return attachHostPrepareCall(llm);
}
function toolDeltaStream(id, name, args) {
  return [
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ];
}
function textStopStream(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
}
function reviewHost(events) {
  const sessionQuery = {
    readTitleSnapshot: async () => ({ session: { id: 's1' } }),
    observeSession: async (id, options) => ({
      header: { id }, events, cursor: events.at(-1)?.seq ?? -1, inheritedEventCount: 0,
      ...(options?.projectionMode === 'all'
        ? { projections: { cursor: events.at(-1)?.seq ?? -1, values: { inbox: { 'next-turn': [], 'next-step': [] } } } }
        : {}),
      [Symbol.dispose]: () => {},
    }),
  };
  const sessionController = {
    page: async (request) => {
      const through = Math.min(request.throughSeq ?? Number.MAX_SAFE_INTEGER, events.at(-1)?.seq ?? -1);
      const selected = events.filter((item) => item.seq <= through && (request.beforeSeq === undefined || item.seq < request.beforeSeq));
      return { records: selected.map((item) => ({ type: 'event', event: item })), hasMore: false };
    },
  };
  return { sessionQuery, sessionController };
}
function reviewBinding() {
  return {
    sessionId: 's1', callId: 'c1', toolName: 'pwsh', arguments: { command: 'Get-Date' },
    cwdKnown: true, cwd: '/w', approvalId: 'a1', startedAt: Date.now(),
    requester: { inbox: { nextTurn: [], nextStep: [] } },
  };
}
const reviewCfg = () => ({
  language: { agent: 'en' },
  reviewer: { model: 'p/reviewer', parentModelRules: [], byParentModel: {}, timeoutMs: 10000 },
  concurrency: { models: [] },
});
function makeMaterialReviewer({ llm, services }) {
  const records = [];
  const reviewer = createReviewer({
    llm,
    services,
    policyStore: { load: () => ({ status: 'applied', language: 'en', text: 'BUNDLED POLICY TEXT', digest: 'digest1' }) },
    sessionChoiceOf: async () => undefined,
    log: { warn: () => {} },
    record: (summary) => records.push(summary),
  });
  return { reviewer, records };
}

test('审查入口：目录与受限来源表接入模型工具轮；附件 part 原文送达到下一轮，受限读取与材料读取失败不改变审批结论', async () => {
  const body = 'ATTACHMENT-WINDOW-TEXT';
  const ref = refFor(body, 'note.txt');
  const event = messageEvent({ seq: 0, id: 'm1', text: 'Please inspect the attached note.', files: [ref] });
  const host = reviewHost([event]);
  const attachments = attachmentService(() => ({ bytes: Buffer.from(body, 'utf8') }));
  const fsBundle = hostFs();
  let readPart;
  const llm = fakeReviewLlm([
    (options) => {
      const material = options.messages[0].content[0].text;
      const match = /part=(mp-[0-9a-f]+)/u.exec(material);
      assert.ok(match, `材料消息应包含 part 入口：${material}`);
      readPart = match[1];
      return toolDeltaStream('t1', 'history_page', { scope: 'current', eventSeq: 0, part: readPart, maxChars: 5 });
    },
    (options) => {
      const sent = JSON.stringify(options.messages);
      assert.ok(sent.includes('ATTAC'), `附件原文窗口应进入下一轮工具结果：${sent}`);
      return toolDeltaStream('t2', 'read_file', { path: '/dsh/attachments/v1/private.txt' });
    },
    (options) => {
      const sent = JSON.stringify(options.messages);
      assert.ok(sent.includes('SOURCE_RESTRICTED'), `受限来源读取应由工具拒绝：${sent}`);
      return textStopStream('{"outcome":"allow","risk_level":"low","rationale":"attachment read only"}');
    },
  ]);
  const services = {
    ...host, attachments, fs: fsBundle.api, hostLstat: fsBundle.hostLstat,
    localPlatform: 'linux', driveTypes: linuxDriveTypes(), dshHome: '/dsh', pluginPrivateRoot: '/dsh/approve-for-me',
  };
  const { reviewer } = makeMaterialReviewer({ llm, services });
  const verdict = await reviewer.review(reviewBinding(), { cfg: reviewCfg(), signal: new AbortController().signal });
  assert.equal(verdict.kind, 'model-allow', JSON.stringify(verdict));
  assert.ok(readPart);
  assert.equal(attachments.calls.length, 1, '模型工具轮只按 part 读取一次附件');
  assert.equal(fsBundle.calls.resolve.length, 0, '受限附件库路径在宿主 resolve 前被拒绝');
  assert.equal(verdict.investigation.tools.length, 2);
  assert.equal(verdict.investigation.tools[0].name, 'history_page');
  assert.equal(verdict.investigation.tools[0].status, 'ok');
  assert.equal(verdict.investigation.tools[1].name, 'read_file');
  assert.equal(verdict.investigation.tools[1].code, 'SOURCE_RESTRICTED');
  assert.equal(llm.calls.length, 3);

  // 材料读取失败（原附件已被清理）只回传专用错误码，审查仍按模型给出的结论完成。
  const missingAttachments = attachmentService(() => ({ error: Object.assign(new Error('gone'), { code: 'ATTACHMENT_NOT_FOUND' }) }));
  const missingLlm = fakeReviewLlm([
    (options) => {
      const material = options.messages[0].content[0].text;
      const match = /part=(mp-[0-9a-f]+)/u.exec(material);
      assert.ok(match);
      return toolDeltaStream('t1', 'history_page', { scope: 'current', eventSeq: 0, part: match[1] });
    },
    (options) => {
      assert.ok(JSON.stringify(options.messages).includes('PART_EXPIRED'), '工具结果应保留 PART_EXPIRED 专用码');
      return textStopStream('{"outcome":"deny","risk_level":"high","denial_kind":"other","rationale":"model chose deny"}');
    },
  ]);
  const missingReviewer = makeMaterialReviewer({
    llm: missingLlm,
    services: { ...host, attachments: missingAttachments, fs: fsBundle.api, hostLstat: fsBundle.hostLstat, localPlatform: 'linux', driveTypes: linuxDriveTypes(), dshHome: '/dsh', pluginPrivateRoot: '/dsh/approve-for-me' },
  });
  const denied = await missingReviewer.reviewer.review(reviewBinding(), { cfg: reviewCfg(), signal: new AbortController().signal });
  assert.equal(denied.kind, 'model-deny', JSON.stringify(denied));
  assert.equal(denied.investigation.tools[0].name, 'history_page');
  assert.equal(denied.investigation.tools[0].code, 'PART_EXPIRED');
  assert.equal(missingReviewer.records[0].kind, 'model-deny');
});

