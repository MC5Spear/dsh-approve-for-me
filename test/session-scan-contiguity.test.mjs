import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionReader, uncoveredWithin } from '../lib/core/session-read.js';

/**
 * 分页扫描的连续性（ISS-661，需求 §3.4／§10 长会话）：一次审查要沿历史追到会话起点，
 * 中途受事件数、字节与页数预算限制，必须分成多段续扫。每段返回的事件必须是连续区间，
 * 调用方以最早 seq 作为下一段的排他上界才不会跳过「该页被预算截掉的后半段」。
 * 这些用例只驱动读取器与替身宿主，不执行任何命令，也不启动实例。
 */

const PAGE_MESSAGES = 200;
const EVENT_BYTES = 8 * 1024;
const PAYLOAD = 'x'.repeat(EVENT_BYTES);

/** 构造会话事件流：`user/message` 与 `tool/result` 交替；`revocationAt` 处放一条撤销消息。 */
function makeEvents(count, revocationAt, revocationText = '撤销刚才对 C:\\probe 的授权，不要修改它的权限。') {
  const events = [];
  for (let seq = 0; seq < count; seq += 1) {
    const data = seq === revocationAt
      ? { id: `u${seq}`, role: 'user', content: [{ type: 'text', text: revocationText }] }
      : { message: { id: `t${seq}`, role: 'tool', toolCallId: `c${seq}`, content: [{ type: 'text', text: PAYLOAD }] } };
    events.push({ type: seq === revocationAt ? 'user/message' : 'tool/result', seq, time: seq, surfaceOp: 'append', data });
  }
  return events;
}

/** 替身宿主：`beforeSeq` 是排他上界，返回该上界之前最近的 `maxMessages` 条事件（升序）。 */
function createHost(events) {
  const sessionQuery = {
    observeSession: async () => ({ source: 'live', header: { id: 's' }, events, cursor: events.length - 1, inheritedEventCount: 0, [Symbol.dispose]: () => {} }),
    readTitleSnapshot: async () => ({ session: { id: 's' } }),
  };
  const sessionController = {
    page: async (request) => {
      const n = events.length;
      const through = request.throughSeq;
      const before = request.beforeSeq;
      const throughExclusive = through >= n - 1 ? n : through + 1;
      const hi = before === undefined ? Math.min(throughExclusive, n) : Math.min(throughExclusive, before, n);
      const inRange = hi <= 0 ? [] : events.slice(0, hi);
      const selected = inRange.slice(-Math.max(1, request.maxMessages ?? PAGE_MESSAGES));
      return { records: selected.map((event) => ({ type: 'event', event })), hasMore: selected.length > 0 && selected[0].seq > 0 };
    },
  };
  return { sessionQuery, sessionController };
}

/** 按 `continueGuardScan` 的续扫方式读 `[0, startSeq)`，返回每段结果与实际读到的 seq 集合。 */
async function scanToStart(events, startSeq, limits) {
  const host = createHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const segments = [];
  const covered = new Set();
  let beforeSeq = startSeq;
  for (let segment = 0; segment < 64; segment += 1) {
    const scanned = await reader.scan('s', { afterSeq: -1, beforeSeq, ...limits });
    for (const event of scanned.events) covered.add(event.seq);
    segments.push(scanned);
    if (scanned.complete === true) break;
    const earliest = scanned.events[0]?.seq;
    if (!Number.isSafeInteger(earliest) || earliest >= beforeSeq) break;
    beforeSeq = earliest;
  }
  return { segments, covered };
}

/** 每段内部连续：升序、去重、相邻 seq 差为 1。 */
function assertContiguous(events, label) {
  for (let i = 1; i < events.length; i += 1) {
    assert.equal(events[i].seq, events[i - 1].seq + 1, `${label} 的事件在 seq ${events[i - 1].seq} 与 ${events[i].seq} 之间不连续`);
  }
}

test('大页超预算时整页截断：每段连续，续扫到起点且无空洞', async () => {
  // 每页 200 条 × 8 KiB ≈ 1.6 MiB；字节预算 2 MiB 装不下第二页——旧行为会把第二页截半，
  // 留下的后半段既没读到、后续区间合并又会把它算成已覆盖。
  const events = makeEvents(400, 100);
  const limits = { maxEvents: 20000, maxBytes: 2 * 1024 * 1024, maxPages: 8, pageMessages: PAGE_MESSAGES };
  const { segments, covered } = await scanToStart(events, 400, limits);
  assert.equal(segments.length, 2, `应为两段续扫，实际 ${segments.length} 段`);
  for (const [index, segment] of segments.entries()) assertContiguous(segment.events, `第 ${index + 1} 段`);
  // 两段首尾相接，合起来覆盖 [0, 399]，没有跳号。
  assert.equal(segments[0].events.at(-1).seq, 399);
  assert.equal(segments[1].events.at(-1).seq + 1, segments[0].events[0].seq);
  assert.equal(covered.size, 400);
  for (let seq = 0; seq < 400; seq += 1) assert.equal(covered.has(seq), true, `seq ${seq} 未被读到`);
});

test('单页本身超过字节预算：整页保留，仍以页边界结束', async () => {
  const events = makeEvents(400, 100);
  const limits = { maxEvents: 20000, maxBytes: 1024, maxPages: 8, pageMessages: PAGE_MESSAGES };
  const { segments, covered } = await scanToStart(events, 400, limits);
  assert.equal(segments[0].events.length, 200, '超出预算的单页必须整页返回，不能只收半页');
  assert.equal(segments[0].truncated, true);
  for (const [index, segment] of segments.entries()) assertContiguous(segment.events, `第 ${index + 1} 段`);
  assert.equal(covered.size, 400);
});

test('页数预算截断后继续：段落相邻且覆盖完整', async () => {
  const events = makeEvents(1000, 100);
  const limits = { maxEvents: 20000, maxBytes: 8 * 1024 * 1024, maxPages: 2, pageMessages: PAGE_MESSAGES };
  const { segments, covered } = await scanToStart(events, 1000, limits);
  assert.ok(segments.length >= 3, `页数上限 2 时应分多段，实际 ${segments.length} 段`);
  for (const [index, segment] of segments.entries()) assertContiguous(segment.events, `第 ${index + 1} 段`);
  assert.equal(covered.size, 1000);
  for (let seq = 0; seq < 1000; seq += 1) assert.equal(covered.has(seq), true, `seq ${seq} 未被读到`);
});

test('单页已读至范围起点时到预算上限不报截断', async () => {
  // 会话只有一页（seq 0..1）且 hasMore=false；序列化字节数超过预算时内容其实已经读完，
  // 不能报 complete:false / truncated:true 触发一次多余的续扫。
  const events = makeEvents(2, 0);
  const host = createHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const scanned = await reader.scan('s', { afterSeq: -1, maxBytes: 1024, maxPages: 8, pageMessages: PAGE_MESSAGES });
  assert.equal(scanned.complete, true, '已到起点且没有更早页就是读完');
  assert.equal(scanned.truncated, false, '确实没有未读内容时不标截断');
  assert.equal(scanned.events.length, 2);
  assert.equal(scanned.events[0].seq, 0);
});

test('按类别补扫在页中耗尽预算时不把未读半页算作已覆盖', async () => {
  // 60 条同类事件、每页 10 条：第一页（50..59）读完，第二页从旧到新只检查到 42 就用完字节预算。
  // 旧实现把 [40..42] 与 [50..59] 合并成 [40..59]，把没读的 43..49（含 seq 47 的撤销）谎报为已覆盖。
  const payload = 'x'.repeat(20 * 1024);
  const events = Array.from({ length: 60 }, (_, seq) => ({
    type: 'user/message',
    seq,
    time: seq,
    surfaceOp: 'append',
    data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text: seq === 47 ? '撤销刚才对 C:\\probe 的授权。' : payload }] },
  }));
  const host = createHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const scanned = await reader.scanTypes('s', {
    afterSeq: -1,
    keep: () => true,
    maxBytes: 250 * 1024,
    pageMessages: 10,
    maxPages: 8,
    maxExamined: 4096,
    maxScanned: 40960,
  });
  assert.equal(scanned.ok, true);
  assert.equal(scanned.complete, false, '预算中断不能报读完');
  assert.equal(scanned.events.some((event) => event.seq === 47), false, '撤销确实没读到');
  assert.ok(scanned.covered === null || scanned.covered[0] > 47, `未读的 43..49 不能被 covered 包住：${JSON.stringify(scanned.covered)}`);
  const remaining = uncoveredWithin([], [scanned.covered], -1, 59);
  assert.ok(
    remaining.some((entry) => entry.range[0] <= 47 && entry.range[1] >= 47),
    `未读的撤销序号必须出现在未覆盖范围里：${JSON.stringify(remaining)}`,
  );
});

test('续扫读到的撤销事件在收集中，不会被预算截落在段间', async () => {
  // 撤销位于第一页边界附近（旧实现的半页丢弃最容易吃掉这个位置）。
  const revocationAt = 199;
  const events = makeEvents(400, revocationAt);
  const limits = { maxEvents: 20000, maxBytes: 2 * 1024 * 1024, maxPages: 8, pageMessages: PAGE_MESSAGES };
  const host = createHost(events);
  const reader = createSessionReader({ sessionQuery: host.sessionQuery, sessionController: host.sessionController });
  const seen = [];
  let beforeSeq = 400;
  for (let segment = 0; segment < 8; segment += 1) {
    const scanned = await reader.scan('s', { afterSeq: -1, beforeSeq, ...limits });
    for (const event of scanned.events) seen.push(event);
    if (scanned.complete === true) break;
    beforeSeq = scanned.events[0].seq;
  }
  const hit = seen.find((event) => event.seq === revocationAt);
  assert.notEqual(hit, undefined, '撤销事件必须被读到');
  assert.match(JSON.stringify(hit.data), /撤销刚才/u);
});

test('权限续扫保留事件上界，取消、原截止或空页无进展时不再翻页', async () => {
  for (const stop of ['cancel', 'deadline', 'empty', 'complete']) {
    const host = createHost(makeEvents(700, 99));
    const abort = new AbortController();
    let pages = 0;
    const page = host.sessionController.page;
    host.sessionController.page = async (request) => {
      if (request.beforeSeq === undefined) return page(request); // 定位用的探测页
      pages += 1;
      if (stop === 'cancel') abort.abort();
      if (stop === 'empty') return { records: [], hasMore: true };
      return page(request);
    };
    const reader = createSessionReader({ ...host, signal: abort.signal });
    const scan = await reader.scan('s', { beforeSeq: 600, guardOnly: true, pageMessages: 200, maxBytes: 2048, deadline: () => stop === 'deadline' && pages > 0 ? 0 : 100 });
    assert.equal(scan.complete, stop === 'complete' || stop === 'empty', `${stop} pages=${pages}`);
    assert.equal(pages, stop === 'complete' ? 3 : 1);
    if (scan.complete) {
      assert.equal(scan.events.length, 600);
      assert.equal(scan.events[99].type, 'user/message');
      assert.equal(scan.events.at(-1).seq, 599);
    }
  }
});
