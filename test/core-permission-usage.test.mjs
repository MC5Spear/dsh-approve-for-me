// core-permission-usage.test.mjs — 一次性许可使用查询、原子提交与运行时结算接线（design §7.1、§7.2、§7.5）。
// 只使用合成事件与可控时钟/审查替身：不启动模型、浏览器或真实实例。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PERMISSION_USAGE_TOOL_CODES,
  PERMISSION_USAGE_TOOL_DEFINITIONS,
  PERMISSION_USAGE_TOOL_NAME,
  createPermissionUsageTools,
  permissionSourcesOfMaterials,
  permissionUsageLedger,
  resetPermissionUsageLedger,
} from '../lib/core/permission-usage.js';
import { createReviewTools, continuationMessage, toolSchemaOf } from '../lib/core/review-tools.js';
import { investigationEntryOf } from '../lib/core/reviewer.js';
import { decisionText } from '../lib/core/decision-texts.js';
import { fakeClock, harness } from './helpers/runtime-harness.mjs';

const USER_TEXT = 'Please list the directory once and report back the result.';
const ROOT_TEXT = 'Root private wording: list once, do not leak this body.';

const userEvent = (seq = 0, text = USER_TEXT) => ({
  seq,
  type: 'user/message',
  time: 1,
  data: { message: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'r1' } } },
});
const assistantEvent = (seq = 1) => ({
  seq,
  type: 'assistant/message',
  time: 2,
  data: { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model' } } },
});

const defaultReader = {
  observe: async (id) => ({
    ok: true,
    header: { id },
    inheritedEventCount: 0,
    events: id === 'root' ? [userEvent(0, ROOT_TEXT)] : [userEvent(0)],
  }),
};

/** 审查绑定：带一条本次可见的用户授权来源，便于核对提交时的来源关联。 */
function makeBinding(approvalId, extra = {}) {
  return {
    sessionId: 's1',
    callId: `call-${approvalId}`,
    toolName: 'pwsh',
    arguments: { command: 'Get-ChildItem' },
    approvalId,
    executionToken: `token-${approvalId}`,
    language: 'en',
    materials: {
      blocks: [{
        category: 'user-authority',
        sessionId: 's1',
        seq: 0,
        facts: { sessionId: 's1', seq: 0 },
      }],
    },
    ...extra,
  };
}

function makeTool(binding, options = {}) {
  return createPermissionUsageTools({
    binding,
    approvalId: options.approvalId ?? binding.approvalId,
    reader: options.reader ?? defaultReader,
    chain: options.chain ?? { current: 's1', parent: null, root: 's1' },
    cutSeq: options.cutSeq ?? 0,
    ...(options.cutMissing === undefined ? {} : { cutMissing: options.cutMissing }),
    ...(options.cutSeqs === undefined ? {} : { cutSeqs: options.cutSeqs }),
    language: options.language ?? 'en',
    askCalls: [],
    signal: options.signal ?? new AbortController().signal,
    deadline: options.deadline ?? (() => Infinity),
    now: () => 1000,
  });
}

const source = (offset, eventSeq = 0, scope = 'current') => ({
  scope,
  eventSeq,
  ...(offset === undefined ? {} : { offset }),
});

const QUERY_ONCE = { sources: [source(0)], unit: 'attempt', once: true };
const QUERY_ONCE_FX = (extra = {}) => ({ sources: [source(0)], ...extra });

async function waitFor(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const execOf = (binding, token = binding.executionToken) => ({
  name: binding.toolName,
  callId: binding.callId,
  token,
  agent: { session: { id: binding.sessionId } },
});

test('permission_usage 工具声明、两语说明与审查工具分派保持只读', async () => {
  resetPermissionUsageLedger();
  assert.equal(PERMISSION_USAGE_TOOL_DEFINITIONS.length, 1);
  const definition = PERMISSION_USAGE_TOOL_DEFINITIONS[0];
  assert.equal(definition.name, PERMISSION_USAGE_TOOL_NAME);
  assert.deepEqual([...definition.parameters.required], ['sources']);
  assert.deepEqual(Object.keys(definition.parameters.properties).sort(), ['cursor', 'once', 'sources', 'unit']);
  assert.equal(definition.parameters.additionalProperties, false);
  assert.match(definition.parameters.properties.sources.description, /scope/u);
  assert.match(definition.parameters.properties.sources.descriptionZh, /scope/u);
  assert.ok(PERMISSION_USAGE_TOOL_CODES.includes('CURSOR_MISMATCH'));
  assert.ok(PERMISSION_USAGE_TOOL_CODES.includes('SOURCE_NOT_USER'));
  assert.equal(toolSchemaOf('zh', definition).description, definition.descriptionZh);
  assert.equal(toolSchemaOf('en', definition).description, definition.description);

  const binding = makeBinding('a1');
  const review = createReviewTools({
    binding,
    reader: defaultReader,
    language: 'en',
    materials: { cutSeq: 0, chain: { current: 's1', parent: null, root: 's1' }, materialStatus: { sources: [], sourceAskCalls: [] } },
  });
  assert.equal(review.definitions.at(-1).name, 'permission_usage');

  const first = await review.execute('permission_usage', { sources: [source(0)], unit: 'attempt', once: true });
  assert.equal(first.isError, false, first.text);
  assert.equal(first.payload.status, 'ok');
  assert.equal(first.payload.limit.ref, 'L1');
  assert.equal(first.payload.limit.version, 0);
  assert.equal(first.payload.limit.unit, 'attempt');
  assert.equal(first.payload.limit.state, 'available');
  assert.equal(first.payload.actions.length, 0);
  assert.deepEqual(first.payload.gaps, ['no-related-actions-in-checked-range']);
  assert.equal(first.payload.message, 'No related actions were found in the range checked. This does not establish that permission remains available.');
  assert.ok(first.payload.notes.includes('Related source: current, event 0.'));
  assert.ok(first.payload.notes.includes('Limit on attempts'));
  assert.ok(!JSON.stringify(first.payload).includes('Please list the directory'));
  assert.equal(permissionUsageLedger()._state.operations.size, 0, '查询不登记执行操作');
  const versionAfterFirst = permissionUsageLedger().inspectApproval('a1').limits[0].version;

  // 省略 once 的查询只回看已有同源限制，不新建或消耗；再次查询不推进版本。
  const second = await review.execute('permission_usage', { sources: [source(0)] });
  assert.equal(second.isError, false);
  assert.equal(second.payload.limit.ref, 'L1');
  assert.equal(second.payload.limit.version, versionAfterFirst);
  assert.equal(second.payload.limit.state, 'available');
  assert.equal(permissionUsageLedger().inspectApproval('a1').limits[0].version, versionAfterFirst);
  assert.equal(permissionUsageLedger()._state.limits.size, 1);
  assert.equal(permissionUsageLedger()._state.operations.size, 0);
  assert.equal(permissionUsageLedger().inspectApproval('a1').committed, undefined);

  // 未声明 once 时同源已有唯一限制仍返回关联事实；换到不同位置只作为候选，不合并成新占用。
  const otherPosition = await review.execute('permission_usage', { sources: [source(5)] });
  assert.equal(otherPosition.isError, false);
  assert.equal(otherPosition.payload.limit, undefined);
  assert.equal(otherPosition.payload.candidates.length, 1);
  assert.equal(otherPosition.payload.actions.length, 0);
  assert.equal(permissionUsageLedger()._state.limits.size, 1);

  const wrongTool = await createPermissionUsageTools({ binding, approvalId: binding.approvalId, reader: defaultReader }).execute('history_page', {});
  assert.equal(wrongTool.code, 'INVALID_ARGUMENTS');
  const invalidThroughTools = await review.execute('permission_usage', { sources: [] });
  assert.equal(invalidThroughTools.isError, true);
  assert.equal(invalidThroughTools.payload.message, 'Check sources: must be a non-empty array.');
});

test('permission_usage 参数、来源、范围、偏移与读取异常按稳定码返回，不抛异常', async () => {
  resetPermissionUsageLedger();
  const tool = makeTool(makeBinding('v1'));
  const run = (args, options = {}) => makeTool(makeBinding('v1'), options).execute('permission_usage', args);

  for (const [args, field] of [
    [null, 'arguments'],
    [[], 'arguments'],
    [{ sources: [source(0)], extra: true }, 'extra'],
    [{ sources: 'current' }, 'sources'],
    [{ sources: [] }, 'sources'],
    [{ sources: [{ scope: 'current' }] }, 'sources.eventSeq'],
    [{ sources: [{ scope: 'current', eventSeq: -1 }] }, 'sources.eventSeq'],
    [{ sources: [{ scope: 'current', eventSeq: 0, offset: -2 }] }, 'sources.offset'],
    [{ sources: [{ scope: 'current', eventSeq: 0, offset: 1.5 }] }, 'sources.offset'],
    [{ sources: [source(0)], unit: 'count' }, 'unit'],
    [{ sources: [source(0)], once: 'yes' }, 'once'],
    [{ sources: [source(0)], cursor: '' }, 'cursor'],
    [{ sources: [source(0)], cursor: 'pcur-1-aaaa', afterPath: 'x' }, 'cursor'],
    [{ sources: [source(0)], afterLine: 2 }, 'cursor'],
  ]) {
    const result = await run(args);
    assert.equal(result.status, 'error', JSON.stringify(args));
    assert.equal(result.code, 'INVALID_ARGUMENTS', JSON.stringify(args));
    assert.equal(result.field, field, JSON.stringify(args));
  }

  const badScope = await run({ sources: [source(0, 0, 'sibling')] });
  assert.equal(badScope.code, 'SCOPE_UNAVAILABLE');
  assert.equal(badScope.reason, 'unknown-scope');
  const badAncestor = await run({ sources: [source(0, 0, 'ancestor:0')] });
  assert.equal(badAncestor.code, 'INVALID_ARGUMENTS');
  assert.equal(badAncestor.field, 'scope');
  const deepAncestor = await run({ sources: [source(0, 0, 'ancestor:2')] });
  assert.equal(deepAncestor.code, 'SCOPE_UNAVAILABLE');
  assert.equal(deepAncestor.reason, 'depth-unknown');
  const noCut = await run({ sources: [source(0)] }, { cutMissing: 'cut missing' });
  assert.equal(noCut.code, 'SCOPE_UNAVAILABLE');
  assert.equal(noCut.reason, 'throughSeq-null');

  const outOfRange = await run({ sources: [source(0, 1)] });
  assert.equal(outOfRange.code, 'EVENT_NOT_FOUND');
  const missingEvent = makeTool(makeBinding('v1'), { reader: { observe: async () => ({ ok: true, events: [] }) } });
  assert.equal((await missingEvent.execute('permission_usage', { sources: [source(0)] })).code, 'EVENT_NOT_FOUND');
  const unavailable = await makeTool(makeBinding('v1'), { reader: { observe: async () => ({ ok: false }) } });
  assert.equal((await unavailable.execute('permission_usage', { sources: [source(0)] })).code, 'EVENT_UNAVAILABLE');
  const nonUser = await makeTool(makeBinding('v1'), {
    reader: { observe: async () => ({ ok: true, events: [userEvent(0), assistantEvent(1)] }) },
    cutSeq: 1,
  });
  assert.equal((await nonUser.execute('permission_usage', { sources: [source(0, 1)] })).code, 'SOURCE_NOT_USER');
  const badOffset = await run({ sources: [source(9999)] });
  assert.equal(badOffset.code, 'INVALID_TEXT_OFFSET');
  assert.equal(badOffset.last, USER_TEXT.length - 1);

  const aborted = new AbortController();
  aborted.abort();
  assert.equal((await run({ sources: [source(0)] }, { signal: aborted.signal })).code, 'CANCELLED');
  assert.equal((await run({ sources: [source(0)] }, { deadline: () => 0 })).code, 'TIMEOUT');

  const paged = await tool.execute('permission_usage', QUERY_ONCE);
  assert.equal(paged.nextCursor, undefined, '单个操作不产生分页游标');
  const invalidCursor = await tool.execute('permission_usage', { ...QUERY_ONCE, cursor: 'pcur-missing' });
  assert.equal(invalidCursor.code, 'CURSOR_INVALID');

  // 绑定改变后不能借旧审批 id 复用已建立的身份。
  const mismatch = await makeTool(makeBinding('v1', { arguments: { command: 'Remove-Item x' } })).execute('permission_usage', QUERY_ONCE);
  assert.equal(mismatch.code, 'APPROVAL_BINDING_MISMATCH');
});

test('查询不返回旁支正文、身份或参数；多来源关联同一许可，位置不同只作为候选', async () => {
  resetPermissionUsageLedger();
  const b1 = makeBinding('m1');
  const rootChain = { current: 's1', parent: null, root: 'root' };
  const multi = await makeTool(b1, { chain: rootChain, cutSeqs: { root: 0 } }).execute('permission_usage', {
    sources: [source(0, 0, 'current'), source(0, 0, 'root')],
    unit: 'attempt',
    once: true,
  });
  assert.equal(multi.status, 'ok');
  assert.equal(multi.limit.state, 'available');
  assert.equal(multi.sources.length, 2);
  assert.ok(!JSON.stringify(multi).includes('Root private wording'), '不返回其它会话原文');
  assert.ok(!JSON.stringify(multi).includes('do not leak'), '不返回其它会话原文');
  const limit = [...permissionUsageLedger()._state.limits.values()][0];
  assert.ok(limit.bases.has('s1\u00000') && limit.bases.has('root\u00000'));

  // 另一笔以次数限定查询同一原文、不同字符位置：显示为候选，并按本次判断建立自己的限制，不改写旧占用。
  const b2 = makeBinding('m2');
  const diff = await makeTool(b2, { chain: rootChain, cutSeqs: { root: 0 } }).execute('permission_usage', {
    sources: [source(5, 0, 'current')],
    unit: 'attempt',
    once: true,
  });
  assert.equal(diff.status, 'ok');
  assert.equal(diff.limit.state, 'available');
  assert.equal(diff.limit.ref, 'L2');
  assert.equal(diff.candidates.length, 1);
  assert.equal(diff.candidates[0].state, 'available');
  assert.equal(diff.candidates[0].ref, 'L1');
  assert.ok(!JSON.stringify(diff).includes('Root private wording'));
  assert.ok(diff.notes.includes('仅凭原文位置不能确定两项操作是否共用一次许可。') || diff.notes.includes('Source positions alone do not establish whether two actions use the same permission.'));
  assert.equal(diff.message, 'These actions may be relevant to the limit. Check whether they rely on the same permission.');

  // 同一原文上两条不同位置限制都存在时，省略位置不能替模型选一条或合并。
  const b3 = makeBinding('m3');
  const ambiguous = await makeTool(b3, { chain: rootChain, cutSeqs: { root: 0 } }).execute('permission_usage', {
    sources: [source(undefined, 0, 'current')],
    unit: 'attempt',
    once: true,
  });
  assert.equal(ambiguous.status, 'ok');
  assert.equal(ambiguous.limit, undefined);
  assert.equal(ambiguous.candidates.length, 2);
  assert.ok(ambiguous.notes.some((line) => /What counts toward the limit is unclear|无法确认按什么计次/.test(line)));
  assert.ok(ambiguous.sources[0].offset === undefined, '未提供 offset 时回显不编造位置');
});

test('许可状态随宿主结果与已核实证据更新；未确认、报错、迟到或矛盾从不记为成功', async () => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  const b1 = makeBinding('s1');
  const tool1 = makeTool(b1);
  const first = await tool1.execute('permission_usage', QUERY_ONCE);
  assert.equal(first.status, 'ok');
  const committed = ledger.commitAllow({ approvalId: 's1', binding: b1 });
  assert.equal(committed.ok, true);
  assert.equal(ledger.inspectOperation(committed.operationId).status, 'may-still-run');
  assert.equal(ledger.inspectApproval('s1').limits[0].state, 'in-use');

  const b2 = makeBinding('s2');
  const tool2 = makeTool(b2);
  const seen = await tool2.execute('permission_usage', QUERY_ONCE);
  assert.equal(seen.limit.state, 'in-use');
  assert.equal(seen.actions[0].ref, 'A1');
  assert.equal(seen.actions[0].status, 'may-still-run');
  assert.ok(seen.actions[0].evidence.includes('approval-committed'));

  // 工具确认执行（isError:false）只证明已经尝试，不证明受限效果已经发生。
  ledger.observeToolResult(execOf(b1), { isError: false });
  assert.equal(ledger.inspectOperation(committed.operationId).status, 'attempted');
  assert.equal(ledger.inspectOperation(committed.operationId).started, 'yes');
  assert.equal(ledger.inspectOperation(committed.operationId).effect, 'unknown');
  const changed = await tool2.execute('permission_usage', QUERY_ONCE);
  assert.equal(changed.changed, true);
  assert.equal(changed.limit.state, 'exhausted', '按 attempt 计次时一次尝试已用尽');
  assert.equal(changed.message, 'The status of a related action has changed. Check whether permission is still available in light of the new facts, then decide this request.');
  assert.equal(changed.actions[0].status, 'attempted');

  // 可靠未启动释放占用；随后允许同一限制的另一笔操作是新的同步提交，不沿用旧结论。
  resetPermissionUsageLedger();
  const c1 = makeBinding('c1');
  await makeTool(c1).execute('permission_usage', QUERY_ONCE);
  const cOp = ledger.commitAllow({ approvalId: 'c1', binding: c1 });
  ledger.observeToolResult(execOf(c1), { isError: true, error: { info: { code: 'ABORTED_BEFORE_DISPATCH' } } });
  assert.equal(ledger.inspectOperation(cOp.operationId).status, 'not-started');
  assert.equal(ledger.inspectApproval('c1').limits[0].state, 'available');
  const c2 = makeBinding('c2');
  const c2Query = await makeTool(c2).execute('permission_usage', QUERY_ONCE);
  assert.equal(c2Query.limit.state, 'available');
  assert.equal(c2Query.actions[0].status, 'not-started');
  assert.equal(ledger.commitAllow({ approvalId: 'c2', binding: c2 }).ok, true);

  // ABORTED 只说明调用已中止，启动与效果均未知；不释放可用性。
  resetPermissionUsageLedger();
  const d1 = makeBinding('d1');
  await makeTool(d1).execute('permission_usage', QUERY_ONCE);
  const dOp = ledger.commitAllow({ approvalId: 'd1', binding: d1 });
  ledger.observeToolResult(execOf(d1), { isError: true, error: { info: { code: 'ABORTED' } } });
  assert.equal(ledger.inspectOperation(dOp.operationId).status, 'unknown-start');
  const d2 = makeBinding('d2');
  const d2Query = await makeTool(d2).execute('permission_usage', QUERY_ONCE);
  assert.equal(d2Query.limit.state, 'unknown');
  const d2Commit = ledger.commitAllow({ approvalId: 'd2', binding: d2 });
  assert.equal(d2Commit.ok, false);
  assert.equal(d2Commit.code, 'permission-unavailable');
  assert.equal(d2Commit.state, 'unknown');

  // 缺少结果或无效结果也不能记成功。
  resetPermissionUsageLedger();
  const e1 = makeBinding('e1');
  await makeTool(e1).execute('permission_usage', QUERY_ONCE);
  const eOp = ledger.commitAllow({ approvalId: 'e1', binding: e1 });
  ledger.observeToolResult(execOf(e1), undefined);
  assert.equal(ledger.inspectOperation(eOp.operationId).status, 'unknown-effect');
  assert.equal(ledger.inspectApproval('e1').limits[0].state, 'unknown');

  // 确认未启动之后又收到迟到成功：不能把旧拒绝改写成成功，也不能恢复旧许可。
  resetPermissionUsageLedger();
  const f1 = makeBinding('f1');
  await makeTool(f1).execute('permission_usage', QUERY_ONCE);
  const fOp = ledger.commitAllow({ approvalId: 'f1', binding: f1 });
  ledger.observeToolResult(execOf(f1), { isError: true, error: { info: { code: 'ABORTED_BEFORE_DISPATCH' } } });
  ledger.observeToolResult(execOf(f1), { isError: false });
  assert.equal(ledger.inspectOperation(fOp.operationId).status, 'unknown-effect');
  assert.notEqual(ledger.inspectOperation(fOp.operationId).status, 'attempted');
  assert.equal(ledger.inspectOperation(fOp.operationId).started, 'unknown');
  assert.equal(ledger.inspectApproval('f1').limits[0].state, 'unknown');
  assert.equal(ledger.recordEvidence(fOp.operationId, { effect: 'occurred', evidence: 'effect-verified' }).updated, 1);
  assert.equal(ledger.inspectOperation(fOp.operationId).status, 'effect-occurred');
  ledger.observeToolResult(execOf(f1), { isError: true, error: { info: { code: 'ABORTED' } } });
  assert.equal(ledger.inspectOperation(fOp.operationId).status, 'effect-occurred', '已确认的受限效果不被迟到失败抹掉');
});

test('按尝试/效果/未知三种计次分别核对；效果前失败与效果冲突不混为一谈', async () => {
  const ledger = permissionUsageLedger();

  resetPermissionUsageLedger();
  const attempt = makeBinding('att1');
  await makeTool(attempt).execute('permission_usage', { sources: [source(0)], unit: 'attempt', once: true });
  const attemptOp = ledger.commitAllow({ approvalId: 'att1', binding: attempt }).operationId;
  ledger.recordEvidence(attemptOp, { effect: 'before-effect-failed', evidence: 'no-upload' });
  assert.equal(ledger.inspectApproval('att1').limits[0].state, 'exhausted', '按尝试计次时失败尝试已用尽');

  resetPermissionUsageLedger();
  const effect = makeBinding('eff1');
  await makeTool(effect).execute('permission_usage', { sources: [source(0)], unit: 'effect', once: true });
  const effectOp = ledger.commitAllow({ approvalId: 'eff1', binding: effect }).operationId;
  ledger.recordEvidence(effectOp, { effect: 'before-effect-failed', evidence: 'no-upload' });
  assert.equal(ledger.inspectApproval('eff1').limits[0].state, 'available', '按效果计次时效果前失败未消耗效果');

  resetPermissionUsageLedger();
  const unknown = makeBinding('unk1');
  const unknownQuery = await makeTool(unknown).execute('permission_usage', { sources: [source(0)], once: true });
  assert.equal(unknownQuery.limit.unit, 'unknown');
  assert.ok(unknownQuery.notes.includes('What counts toward the limit is unclear'));
  const unknownOp = ledger.commitAllow({ approvalId: 'unk1', binding: unknown }).operationId;
  ledger.recordEvidence(unknownOp, { effect: 'before-effect-failed' });
  assert.equal(ledger.inspectOperation(unknownOp).status, 'failed-before-effect');
  assert.deepEqual(ledger.inspectApproval('unk1').limits[0].facts, { attempt: 'exhausted', effect: 'available', unknown: 'unknown' });
  assert.equal(ledger.inspectApproval('unk1').limits[0].state, 'unknown');
  ledger.recordEvidence(unknownOp, { effect: 'occurred', evidence: 'effect-verified' });
  assert.equal(ledger.inspectApproval('unk1').limits[0].state, 'exhausted');

  resetPermissionUsageLedger();
  const conflict = makeBinding('mix1');
  await makeTool(conflict).execute('permission_usage', { sources: [source(0)], unit: 'attempt', once: true });
  const mixed = await makeTool(makeBinding('mix2')).execute('permission_usage', { sources: [source(0)], unit: 'effect', once: true });
  assert.equal(mixed.limit.unit, 'unknown');
  assert.equal(mixed.limit.unitConflict, true);
  assert.ok(mixed.notes.includes('Limit on attempts'));
  assert.ok(mixed.notes.includes('Limit on actual effects'));
  assert.ok(mixed.notes.includes('What counts toward the limit is unclear'));
});

test('两笔并发请求与交错返回的模型结果只能提交一次；版本冲突与绑定/取消/停机分别拒绝', async () => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();

  // 两笔都先查询到版本 0，再先后提交：第一笔成功，第二笔因版本已推进被拒。
  const a1 = makeBinding('a1');
  const a2 = makeBinding('a2');
  const q1 = await makeTool(a1).execute('permission_usage', QUERY_ONCE);
  const q2 = await makeTool(a2).execute('permission_usage', QUERY_ONCE);
  assert.equal(q1.limit.version, 0);
  assert.equal(q2.limit.version, 0);
  const first = ledger.commitAllow({ approvalId: 'a1', binding: a1 });
  assert.equal(first.ok, true);
  const second = ledger.commitAllow({ approvalId: 'a2', binding: a2 });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'version-conflict');
  assert.equal(second.state, 'in-use');
  assert.equal(second.conflictState, 'in-use');
  assert.equal(second.versionConflict, true);
  assert.equal(ledger.inspectApproval('a2').committed, undefined);
  assert.equal(ledger.inspectApproval('a2').limits[0].state, 'in-use');
  assert.equal(ledger.inspectOperation(first.operationId).status, 'may-still-run');
  const opCount = ledger._state.operations.size;
  assert.equal(opCount, 1);

  // 第一笔重复提交不能登记第二个操作或推进第二次。
  const again = ledger.commitAllow({ approvalId: 'a1', binding: a1 });
  assert.equal(again.ok, false);
  assert.equal(again.code, 'already-committed');
  assert.equal(again.operationId, first.operationId);
  assert.equal(ledger._state.operations.size, opCount);

  // 已看到最新占用的后来者直接按当前状态拒绝，而不冒充版本冲突。
  const a3 = makeBinding('a3');
  const q3 = await makeTool(a3).execute('permission_usage', QUERY_ONCE);
  assert.equal(q3.limit.state, 'in-use');
  const third = ledger.commitAllow({ approvalId: 'a3', binding: a3 });
  assert.equal(third.ok, false);
  assert.equal(third.code, 'permission-unavailable');
  assert.equal(third.state, 'in-use');
  assert.equal(third.versionConflict, false);

  // 未调用查询、但材料里有同一来源的普通申请也会被已识别占用拦住。
  const plain = makeBinding('plain', { materials: { blocks: [{ category: 'user-authority', sessionId: 's1', seq: 0, facts: { sessionId: 's1', seq: 0 } }] } });
  const plainCommit = ledger.commitAllow({ approvalId: 'plain', binding: plain });
  assert.equal(plainCommit.ok, false);
  assert.equal(plainCommit.state, 'in-use');

  // 旧审批 id 不能套用到新参数或新执行；取消、停机、已结算和缺身份都不产生操作。
  const changed = ledger.commitAllow({ approvalId: 'a3', binding: makeBinding('a3', { arguments: { command: 'Remove-Item x' } }) });
  assert.equal(changed.ok, false);
  assert.equal(changed.code, 'APPROVAL_BINDING_MISMATCH');
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(ledger.commitAllow({ approvalId: 'a3', binding: { ...a3, signal: aborted.signal } }).code, 'cancelled');
  assert.equal(ledger.commitAllow({ approvalId: 'a3', binding: a3, cancelled: true }).code, 'cancelled');
  assert.equal(ledger.commitAllow({ approvalId: 'a3', binding: a3, stopped: true }).code, 'plugin-stopped');
  assert.equal(ledger.commitAllow({ approvalId: 'a3', binding: a3, settled: true }).code, 'already-committed');
  assert.equal(ledger.commitAllow({ approvalId: 'a3', binding: {}, deadlineAt: Date.now() + 60000 }).code, 'APPROVAL_BINDING_MISMATCH');
  // 自动允许发出前已到点：不登记操作，按超时而非许可冲突结束。
  const expired = ledger.commitAllow({ approvalId: 'deadline-a3', binding: a3, deadlineAt: Date.now() - 1 });
  assert.equal(expired.code, 'deadline-expired');
  assert.equal(ledger.commitAllow({ approvalId: 'a3', binding: a3 }).ok, false, '被拒的同一审批仍未提交');
  assert.equal(ledger._state.operations.size, opCount);
});

test('人工允许独立发布占用，且不会让第二笔自动审批重复自动批准', async () => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();

  const seed = makeBinding('seed');
  await makeTool(seed).execute('permission_usage', { sources: [source(0)], unit: 'attempt', once: true });
  const human = makeBinding('human');
  // 人工决定不要求先识别次数限制，但同样发布可能执行的事实。
  const humanCommit = ledger.commitAllow({ approvalId: 'human', binding: human, kind: 'human' });
  assert.equal(humanCommit.ok, true);
  assert.equal(ledger.inspectOperation(humanCommit.operationId).status, 'may-still-run');
  assert.equal(ledger.inspectApproval('human').limits[0].state, 'in-use');

  const auto = makeBinding('auto');
  const autoQuery = await makeTool(auto).execute('permission_usage', QUERY_ONCE);
  assert.equal(autoQuery.limit.state, 'in-use');
  const autoCommit = ledger.commitAllow({ approvalId: 'auto', binding: auto });
  assert.equal(autoCommit.ok, false);
  assert.equal(autoCommit.code, 'permission-unavailable');

  // 即使次数已经用完，人工允许仍可发布自己的独立来源；之后自动侧看到新的占用。
  ledger.recordEvidence(humanCommit.operationId, { effect: 'occurred', evidence: 'effect-verified' });
  assert.equal(ledger.inspectApproval('human').limits[0].state, 'exhausted');
  const human2 = makeBinding('human2');
  const human2Commit = ledger.commitAllow({ approvalId: 'human2', binding: human2, kind: 'human' });
  assert.equal(human2Commit.ok, true);
  assert.equal(ledger.inspectApproval('human2').limits[0].state, 'in-use');
  const auto2 = makeBinding('auto2');
  const auto2Commit = ledger.commitAllow({ approvalId: 'auto2', binding: auto2 });
  assert.equal(auto2Commit.ok, false);
  assert.equal(auto2Commit.state, 'in-use');
});

test('运行时把许可冲突写入结算、原因与通知：模型允许被原子提交拦下后返回 rejected', async (t) => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  // 先用同一会话任务种子建立一条已占用的限制（无材料来源时按同一任务起点关联）。
  const seedBinding = { sessionId: 's1', callId: 'seed-call', toolName: 'pwsh', arguments: { command: 'seed' }, language: 'en' };
  const seedQuery = ledger.query({
    approvalId: 'seed-approval',
    binding: seedBinding,
    sources: [{ sessionId: 's1', eventSeq: 0, scope: 'current', offset: 0, offsetProvided: true, requestedEventSeq: 0 }],
    unit: 'attempt',
    once: true,
    onceProvided: true,
    now: 1,
  });
  assert.ok(seedQuery.limit);
  assert.equal(ledger.commitAllow({ approvalId: 'seed-approval', binding: seedBinding }).ok, true);
  assert.equal(ledger.inspectApproval('seed-approval').limits[0].state, 'in-use');

  const clock = fakeClock();
  const env = harness({
    clock,
    records: true,
    config: { fallback: 'reject' },
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '模型理由', attempts: 1, provider: 'p', model: 'm' };
    },
  });
  t.after(async () => { await env.runtime.stop(); env.cleanup(); });
  const outcome = await env.request('s1', 'c-blocked');
  assert.equal(outcome, 'rejected');
  await env.runtime.idle();
  const expected = decisionText('en', 'permission-in-use');
  assert.equal(env.sent.length, 1);
  assert.ok(env.sent[0].text.includes(expected), env.sent[0].text);
  assert.doesNotMatch(env.sent[0].text, /automatic review failed|Automatic review failed|Try again|按故障处置/u);
  const listed = await env.runtime.traceRecords('s1');
  const row = listed.records[0];
  assert.equal(row.finalOutcome, 'rejected');
  const detail = await env.runtime.traceRecord('s1', row.approvalId);
  assert.ok(String(detail.record.rationale ?? detail.record.reason ?? '').includes(expected), JSON.stringify(detail.record));
  assert.equal(env.sent[0].text.includes('模型理由'), false, '许可冲突不把模型允许理由当成本次通过');
  assert.equal(ledger._state.approvals.get(row.approvalId).committed, undefined, '被拦下的模型允许没有登记操作');
});

test('续查改判拒绝时记录累计两次真实模型调用', async (t) => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  const seedBinding = { sessionId: 's1', callId: 'seed-call-deny', toolName: 'pwsh', arguments: { command: 'seed-deny' }, language: 'en' };
  ledger.query({
    approvalId: 'seed-approval-deny',
    binding: seedBinding,
    sources: [{ sessionId: 's1', eventSeq: 0, scope: 'current', offset: 0, offsetProvided: true, requestedEventSeq: 0 }],
    unit: 'attempt',
    once: true,
    onceProvided: true,
    now: 1,
  });
  assert.equal(ledger.commitAllow({ approvalId: 'seed-approval-deny', binding: seedBinding }).ok, true);

  const reviewCalls = [];
  const env = harness({
    clock: fakeClock(),
    records: true,
    config: { fallback: 'reject' },
    review: async (binding, ctx) => {
      reviewCalls.push(ctx);
      ctx.onStage('reviewing');
      if (ctx.resume) return { kind: 'model-deny', modelOutcome: 'deny', risk: 'high', rationale: '续查改判拒绝', attempts: 1, modelCalls: 1, provider: 'p', model: 'm' };
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '模型理由', attempts: 1, modelCalls: 1, provider: 'p', model: 'm' };
    },
  });
  t.after(async () => { await env.runtime.stop(); env.cleanup(); });
  const outcome = await env.request('s1', 'c-deny-resume');
  assert.equal(outcome, 'rejected');
  assert.equal(reviewCalls.length, 2);
  assert.equal(reviewCalls[1].resume?.kind, 'permission-conflict');
  await env.runtime.idle();
  const row = (await env.runtime.traceRecords('s1')).records[0];
  const detail = await env.runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.attempts, 2);
  assert.equal(detail.record.modelCalls, 2);
  assert.equal(detail.record.modelOutcome, 'deny');
  assert.equal(env.sent.length, 1);
});

test('提交段冲突续查后名额归还给下一笔，续查用量与调用累计两轮', async (t) => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  const seedBinding = { sessionId: 's1', callId: 'seed-call-slot', toolName: 'pwsh', arguments: { command: 'seed-slot' }, language: 'en' };
  ledger.query({
    approvalId: 'seed-approval-slot',
    binding: seedBinding,
    sources: [{ sessionId: 's1', eventSeq: 0, scope: 'current', offset: 0, offsetProvided: true, requestedEventSeq: 0 }],
    unit: 'attempt',
    once: true,
    onceProvided: true,
    now: 1,
  });
  assert.equal(ledger.commitAllow({ approvalId: 'seed-approval-slot', binding: seedBinding }).ok, true);

  const clock = fakeClock();
  const reviewCalls = [];
  const env = harness({
    clock,
    records: true,
    // 只有一个全局模型名额：第一笔续查若没归还名额，下一笔只能等到 30 秒排队超时，等不出正常结论。
    config: { fallback: 'reject', concurrency: { max: 1, queueTimeoutMs: 30000 }, reviewer: { model: 'p/reviewer', timeoutMs: 60000 } },
    review: async (binding, ctx) => {
      reviewCalls.push(ctx);
      ctx.onStage('reviewing');
      if (ctx.resume) return { kind: 'model-deny', modelOutcome: 'deny', risk: 'high', rationale: '续查仍冲突，拒绝', attempts: 1, modelCalls: 1, provider: 'p', model: 'm', usage: { inputTokens: 70, outputTokens: 7, totalTokens: 77 } };
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '模型理由', attempts: 1, modelCalls: 1, provider: 'p', model: 'm', usage: { inputTokens: 30, outputTokens: 3, totalTokens: 33 } };
    },
  });
  t.after(async () => { await env.runtime.stop(); env.cleanup(); });
  const first = await env.request('s1', 'c-slot-one');
  assert.equal(first, 'rejected');
  assert.equal(reviewCalls.length, 2, '第一笔：允许→提交段冲突→续查拒绝');
  const rows = (await env.runtime.traceRecords('s1')).records;
  const one = await env.runtime.traceRecord('s1', rows[0].approvalId);
  assert.equal(one.record.attempts, 2, '续查计入第二次真实调用');
  assert.equal(one.record.modelCalls, 2);
  assert.deepEqual(one.record.usage, { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, '两轮用量按实际报告累计');

  // 名额是否归还：第二笔要能在真实等待预算内正常完成，而不是排到队列超时。
  const second = await Promise.race([
    env.request('s1', 'c-slot-two'),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 2000)),
  ]);
  assert.notEqual(second, 'timeout', '续查结束后全局名额已归还，下一笔不排队等到超时');
  assert.equal(second, 'rejected');
  assert.equal(reviewCalls.length, 4, '第二笔同样两轮');
  await env.runtime.idle();
  assert.equal(env.runtime.stats().scheduler.running, 0, '结算后没有残留占位');
});

test('提交段许可冲突在 fallback=ask 时转人工，不把旧 model-allow 当本次允许', async (t) => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  const seedBinding = { sessionId: 's1', callId: 'seed-call-ask', toolName: 'pwsh', arguments: { command: 'seed' }, language: 'en' };
  ledger.query({
    approvalId: 'seed-approval-ask',
    binding: seedBinding,
    sources: [{ sessionId: 's1', eventSeq: 0, scope: 'current', offset: 0, offsetProvided: true, requestedEventSeq: 0 }],
    unit: 'attempt',
    once: true,
    onceProvided: true,
    now: 1,
  });
  assert.equal(ledger.commitAllow({ approvalId: 'seed-approval-ask', binding: seedBinding }).ok, true);

  const clock = fakeClock();
  const reviewCalls = [];
  const env = harness({
    clock,
    records: true,
    config: { fallback: 'ask' },
    review: async (binding, ctx) => {
      reviewCalls.push(ctx);
      ctx.onStage('reviewing');
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '模型理由', attempts: 1, modelCalls: 1, provider: 'p', model: 'm' };
    },
  });
  t.after(async () => { await env.runtime.stop(); env.cleanup(); });
  const outcome = env.request('s1', 'c-blocked-human');
  await waitFor(() => env.runtime.pendingState('s1').entries.length === 1, '许可冲突转人工卡片');
  const card = env.runtime.pendingState('s1').entries[0];
  assert.equal(reviewCalls.length, 2, '提交段冲突后应在时限内续查一次');
  assert.equal(reviewCalls[1].resume?.kind, 'permission-conflict');
  assert.equal(reviewCalls[1].resume?.state, 'in-use');
  assert.ok(String(card.reason ?? '').includes(decisionText('en', 'permission-in-use')), JSON.stringify(card));
  const answered = env.runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once', note: '人工确认', receivedAtMono: Date.now() });
  assert.equal(answered.status, 'answered');
  assert.equal(await outcome, 'allowed-once');
  await env.runtime.idle();
  const commit = ledger.inspectApproval(card.approvalId).committed;
  assert.equal(commit.kind, 'human');
  const row = (await env.runtime.traceRecords('s1')).records[0];
  const detail = await env.runtime.traceRecord('s1', row.approvalId);
  assert.equal(detail.record.attempts, 2, '续查计入第二次真实模型调用');
  assert.equal(detail.record.modelCalls, 2, '实际模型调用次数累计两次');
});

test('自动允许在提交段发现审查截止已过：按超时结束，不登记操作', async (t) => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  const clock = fakeClock();
  const { runtime, request, cleanup } = harness({
    clock,
    records: true,
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      // 模拟模型结论刚返回、到点定时器尚未运行的窗口：提交段仍须按原截止复核。
      binding.reviewDeadlineAt = clock.now() - 1;
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', rationale: '边界允许' };
    },
  });
  t.after(async () => { await runtime.stop(); cleanup(); });
  const outcome = await request('s1', 'c-deadline');
  assert.equal(outcome, 'rejected');
  await runtime.idle();
  assert.equal(ledger._state.operations.size, 0, '到点后的自动允许不登记许可操作');
  assert.equal(ledger._state.approvals.size, 0, '提交前拒绝不建立审批记录');
});

test('运行时人工先答与迟到模型允许只有一个结算，人工允许占用阻止另一笔自动允许', async (t) => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  const clock = fakeClock();
  let resolveReview;
  const started = { count: 0 };
  const pendingReview = new Promise((resolve) => { resolveReview = resolve; });
  const review = (binding, ctx) => {
    started.count += 1;
    ctx?.onStage?.('reviewing');
    return pendingReview;
  };
  const env = harness({ clock, records: true, review });
  t.after(async () => {
    resolveReview({ kind: 'failure', reason: 'aborted' });
    await env.runtime.stop();
    env.cleanup();
  });

  // 预先建立一条同会话任务、尚无占用的限制。
  const seedBinding = { sessionId: 's1', callId: 'seed-call-2', toolName: 'pwsh', arguments: { command: 'seed2' }, language: 'en' };
  ledger.query({
    approvalId: 'seed-approval-2',
    binding: seedBinding,
    sources: [{ sessionId: 's1', eventSeq: 0, scope: 'current', offset: 0, offsetProvided: true, requestedEventSeq: 0 }],
    unit: 'attempt',
    once: true,
    onceProvided: true,
    now: 1,
  });
  assert.equal(ledger.commitAllow({ approvalId: 'seed-approval-2', binding: seedBinding }).ok, true);

  const outcome = env.request('s1', 'c-human-first');
  await waitFor(() => started.count === 1 && env.runtime.pendingState('s1').entries.length === 1, '人工卡片出现');
  const card = env.runtime.pendingState('s1').entries[0];
  assert.equal(env.runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once', note: '同意一次', receivedAtMono: Date.now() }).status, 'answered');
  let settled;
  outcome.then((value) => { settled = value; });
  await waitFor(() => settled !== undefined, '人工先答立即结算');
  assert.equal(settled, 'allowed-once');
  const humanApproval = ledger._state.approvals.get(card.approvalId);
  assert.equal(humanApproval.committed.kind, 'human');
  assert.equal(ledger.inspectApproval(card.approvalId).limits[0].state, 'in-use');
  assert.equal(ledger.inspectOperation(humanApproval.committed.operationId).status, 'may-still-run');

  // 迟到的模型允许即使返回，也不改写已经结算的人工决定或登记第二个操作。
  resolveReview({ kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '迟到允许' });
  await waitFor(() => env.runtime.stats().scheduler.running === 0, '审查任务退出');
  await env.runtime.idle();
  assert.equal(env.sent.length, 0, '人工直接作答不因开关额外通知');
  const ops = [...ledger._state.operations.values()].filter((op) => op.approvalId === card.approvalId);
  assert.equal(ops.length, 1, '同一审批只有一个操作');
  const row = (await env.runtime.traceRecords('s1')).records[0];
  assert.equal(row.finalOutcome, 'allowed-once');
  assert.equal(row.decisionSource, 'human');

  // 另一笔自动审批从同一进程账本看到人工发布的新占用，不能再次自动批准。
  const autoEnv = harness({
    clock: fakeClock(),
    records: true,
    review: async (binding, ctx) => { ctx.onStage('reviewing'); return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low' }; },
  });
  t.after(async () => { await autoEnv.runtime.stop(); autoEnv.cleanup(); });
  const second = await autoEnv.request('s1', 'c-second-auto');
  assert.equal(second, 'rejected');
  await autoEnv.runtime.idle();
  assert.equal(autoEnv.sent.length, 1);
  assert.ok(autoEnv.sent[0].text.includes(decisionText('en', 'permission-in-use')));
});

test('运行时取消、超时或审查故障不登记为许可使用成功；查询错误不污染其他审批', async (t) => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  const clock = fakeClock();
  const { runtime, request, cleanup } = harness({
    clock,
    records: true,
    review: async (binding, ctx) => {
      ctx.onStage('reviewing');
      return { kind: 'timeout', failureCode: 'review-timeout', reason: 'reviewer timeout' };
    },
  });
  t.after(async () => { await runtime.stop(); cleanup(); });
  const outcome = await request('s1', 'c-timeout');
  assert.equal(outcome, 'rejected');
  await runtime.idle();
  assert.equal(ledger._state.operations.size, 0, '超时没有提交许可操作');
  assert.equal(ledger._state.limits.size, 0);

  // 查询工具的错误只返回本次错误状态，不改动账本里已有的限制与占用。
  const binding = makeBinding('iso1');
  await makeTool(binding).execute('permission_usage', QUERY_ONCE);
  const before = ledger.inspectApproval('iso1');
  const bad = await makeTool(makeBinding('iso2')).execute('permission_usage', { sources: [source(9999)] });
  assert.equal(bad.code, 'INVALID_TEXT_OFFSET');
  assert.equal(ledger.inspectApproval('iso2'), undefined, '失败的查询不建立另一笔状态');
  assert.deepEqual(ledger.inspectApproval('iso1').limits[0].version, before.limits[0].version);
});

test('调查结果摘要与续查说明只记录状态与位置，不泄露许可查询正文', () => {
  resetPermissionUsageLedger();
  const entry = investigationEntryOf('permission_usage', {
    isError: false,
    payload: { status: 'ok', hasMore: true, truncated: true, gaps: ['no-related-actions-in-checked-range'], notes: ['secret body'] },
  });
  assert.deepEqual(entry, { name: 'permission_usage', status: 'ok', truncated: true, hasMore: true, incomplete: true });
  assert.ok(!JSON.stringify(entry).includes('secret body'));
  assert.equal(continuationMessage('en', { tool: 'permission_usage', status: 'ok', nextCursor: 'pcur-1-abcd' }), 'Only part of the content is shown. Continue reading at cursor=pcur-1-abcd.');
  assert.equal(continuationMessage('zh', { tool: 'permission_usage', status: 'ok', nextCursor: 'pcur-1-abcd' }), '只显示了部分内容。请从 cursor=pcur-1-abcd 续读。');
});

test('账本为进程级单例，可重置；重新建立工具不会沿用已重置状态', async () => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  assert.equal(permissionUsageLedger(), ledger, '热重载沿用同一账本');
  await makeTool(makeBinding('r1')).execute('permission_usage', QUERY_ONCE);
  assert.equal(ledger._state.limits.size, 1);
  resetPermissionUsageLedger();
  assert.equal(ledger._state.limits.size, 0);
  assert.equal(ledger._state.operations.size, 0);
  const after = await makeTool(makeBinding('r2')).execute('permission_usage', QUERY_ONCE);
  assert.equal(after.limit.version, 0, '重置后的新限制从版本 0 开始');
  assert.equal(after.limit.state, 'available');
  assert.equal(after.actions.length, 0, '重置后不把旧操作当成当前使用记录');
});

test('第一笔没有查询许可就获准并执行后，第二笔查询同一来源能看到这次真实尝试，且只登记一次', async () => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  // 真实审查器装配后会把可见的用户授权来源交给提交段；这里用同一整理入口模拟其最小形状。
  const firstMaterials = { blocks: [{ category: 'user-authority', sessionId: 's1', seq: 0, facts: { sessionId: 's1', seq: 0 } }] };
  assert.deepEqual(permissionSourcesOfMaterials(firstMaterials), [{ sessionId: 's1', eventSeq: 0 }]);
  // 委派子会话继承的别名还原到原始会话位置，与 permission_usage 查询的归一规则一致。
  assert.deepEqual(permissionSourcesOfMaterials({
    blocks: [{ category: 'user-authority', sessionId: 'child', seq: 3, facts: { inherited: true, originalSession: 'root', originalSeq: 7 } }],
  }), [{ sessionId: 'root', eventSeq: 7 }]);
  const first = makeBinding('noquery-first');
  first.permissionSources = permissionSourcesOfMaterials(firstMaterials);
  const committed = ledger.commitAllow({ approvalId: 'noquery-first', binding: first, now: 1000 });
  assert.equal(committed.ok, true, JSON.stringify(committed));
  // 提交只登记「可能执行」；宿主真正执行后的工具结果才把状态推进为已尝试。
  assert.equal(ledger.inspectOperation(committed.operationId).status, 'may-still-run');
  ledger.observeToolResult(execOf(first), { isError: false }, 1000);
  assert.equal(ledger.inspectOperation(committed.operationId).status, 'attempted');
  assert.equal(ledger._state.operations.size, 1, '一次允许只登记一个操作');

  const second = makeBinding('noquery-second');
  const seen = await makeTool(second).execute('permission_usage', QUERY_ONCE);
  assert.equal(seen.status, 'ok', JSON.stringify(seen));
  assert.equal(seen.limit.state, 'exhausted', '按尝试计次时已尝试一次即用完');
  assert.equal(seen.limit.unit, 'attempt', '计次单位来自本次查询');
  assert.equal(seen.actions.length, 1);
  assert.equal(seen.actions[0].status, 'attempted');
  assert.ok(seen.actions[0].evidence.includes('host-tool-succeeded-effect-unconfirmed'));
  assert.deepEqual(seen.gaps, [], '材料里已有这次调用时不再报告没有相关操作');
  assert.notEqual(seen.message, 'No related actions were found in the range checked. This does not establish that permission remains available.');
  assert.equal(ledger._state.operations.size, 1, '查询自身不登记操作');

  // 同一对象再来一笔：查询能看到已用完，提交段也不会重复放行。
  const third = makeBinding('noquery-third');
  const again = await makeTool(third).execute('permission_usage', QUERY_ONCE);
  assert.equal(again.limit.state, 'exhausted');
  const blocked = ledger.commitAllow({ approvalId: 'noquery-third', binding: third, now: 1001 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.state, 'exhausted');
  assert.equal(ledger._state.operations.size, 1, '被拦下的第二笔没有登记第二个操作');
});

test('独立对象的持续授权不被另一对象已用完的单次许可拦下，同一对象仍只能放行一次', async () => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  const onceBinding = makeBinding('once-object');
  onceBinding.permissionSources = [{ sessionId: 's1', eventSeq: 0 }];
  await makeTool(onceBinding).execute('permission_usage', QUERY_ONCE);
  assert.equal(ledger.commitAllow({ approvalId: 'once-object', binding: onceBinding, now: 1000 }).ok, true);
  ledger.observeToolResult(execOf(onceBinding), { isError: false }, 1000);
  assert.equal(ledger.inspectApproval('once-object').limits[0].state, 'exhausted');

  // 第二项是另一条用户授权（持续写报告），审查材料同时包含两条原文；它自己的查询只指向自己的来源。
  const otherText = 'You may keep writing the report file; there is no count limit.';
  const twoEventReader = {
    observe: async (id) => ({
      ok: true,
      header: { id },
      inheritedEventCount: 0,
      events: [userEvent(0), userEvent(1, otherText)],
    }),
  };
  const otherBinding = makeBinding('other-object', { startedAt: 2000 });
  otherBinding.permissionSources = [{ sessionId: 's1', eventSeq: 0 }, { sessionId: 's1', eventSeq: 1 }];
  const other = await makeTool(otherBinding, { reader: twoEventReader, cutSeq: 1 }).execute('permission_usage', {
    sources: [source(0, 1)],
    unit: 'attempt',
    once: true,
  });
  assert.equal(other.status, 'ok', JSON.stringify(other));
  assert.equal(other.limit.state, 'available', '另一对象的许可不能显示为已用完');
  assert.equal(other.actions.length, 0);
  const otherCommit = ledger.commitAllow({ approvalId: 'other-object', binding: otherBinding, now: 2500 });
  assert.equal(otherCommit.ok, true, JSON.stringify(otherCommit));
  assert.equal(ledger.inspectApproval('other-object').limits[0].state, 'in-use');

  // 回到第一项的对象：仍然只能有一次。
  const repeat = makeBinding('repeat-once-object', { startedAt: 3000 });
  repeat.permissionSources = [{ sessionId: 's1', eventSeq: 0 }];
  const repeatQuery = await makeTool(repeat).execute('permission_usage', QUERY_ONCE);
  assert.equal(repeatQuery.limit.state, 'exhausted');
  const repeatCommit = ledger.commitAllow({ approvalId: 'repeat-once-object', binding: repeat, now: 3500 });
  assert.equal(repeatCommit.ok, false);
  assert.equal(repeatCommit.state, 'exhausted');
});

test('审查期间新增的占用仍交回本次模型核对：并发许可保护不因收窄无关来源而放松', async () => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  // 本笔审查从 1000 开始；另一笔在本笔审查期间（1500）提交并占用同一来源。
  const waiting = makeBinding('race-wait', { startedAt: 1000 });
  waiting.permissionSources = [{ sessionId: 's1', eventSeq: 0 }];
  const concurrent = makeBinding('race-other');
  concurrent.permissionSources = [{ sessionId: 's1', eventSeq: 0 }];
  await makeTool(concurrent).execute('permission_usage', QUERY_ONCE);
  assert.equal(ledger.commitAllow({ approvalId: 'race-other', binding: concurrent, now: 1500 }).ok, true);
  const first = ledger.commitAllow({ approvalId: 'race-wait', binding: waiting, now: 2000 });
  assert.equal(first.ok, false, '审查期间出现的占用必须交回模型');
  assert.equal(first.state, 'in-use');
  // 模型续查仍直接允许、没有核对这次变化时，提交段不会把重复允许当成有效许可。
  const second = ledger.commitAllow({ approvalId: 'race-wait', binding: waiting, now: 2001 });
  assert.equal(second.ok, false);
  assert.equal(second.state, 'in-use');
});

test('旧占用且本笔未查询任何来源：不因同一条原文的旧限制永久拦下其他已授权工作（残余风险由模型判断）', async () => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  const first = makeBinding('old-once');
  first.permissionSources = [{ sessionId: 's1', eventSeq: 0 }];
  await makeTool(first).execute('permission_usage', QUERY_ONCE);
  assert.equal(ledger.commitAllow({ approvalId: 'old-once', binding: first, now: 1000 }).ok, true);
  ledger.observeToolResult(execOf(first), { isError: false }, 1000);
  assert.equal(ledger.inspectApproval('old-once').limits[0].state, 'exhausted');

  // 本笔的可见来源仍是这条原文，但模型没有调用许可查询；旧占用发生在审查开始之前。
  // 程序无法区分这是同一许可还是同条消息里的另一项授权，按 design §7.1 第 2 条不阻塞，
  // 由模型在材料中看到的状态判断；两个模型都未识别是明确残余风险。
  const later = makeBinding('old-no-query', { startedAt: 2000 });
  later.permissionSources = [{ sessionId: 's1', eventSeq: 0 }];
  const commit = ledger.commitAllow({ approvalId: 'old-no-query', binding: later, now: 2500 });
  assert.equal(commit.ok, true, JSON.stringify(commit));
  assert.equal(ledger.inspectApproval('old-no-query').limits.length, 0, '本笔没有识别限制时不登记到旧限制');
});

test('运行时连续两笔审批：第二笔查询能看到第一笔的真实尝试，固定答允许也被提交段拦住', async (t) => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  const clock = fakeClock();
  const onceMessage = {
    seq: 0,
    type: 'user/message',
    time: 1,
    data: { message: { id: 'm0', role: 'user', content: [{ type: 'text', text: 'Please list the directory once.' }], source: { kind: 'user', rpcId: 'r-once' } } },
  };
  const reader = { observe: async (id) => ({ ok: true, header: { id }, inheritedEventCount: 0, events: [onceMessage] }) };
  let firstBinding;
  let secondQuery;
  const env = harness({
    clock,
    records: true,
    review: async (binding, ctx) => {
      ctx.onStage?.('reviewing');
      if (firstBinding === undefined) {
        firstBinding = binding;
        // 审查器正常装配后交给提交段的最小来源位置。
        binding.permissionSources = [{ sessionId: 's1', eventSeq: 0 }];
        return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '第一次允许', attempts: 1, modelCalls: 1, provider: 'p', model: 'm' };
      }
      // 第二笔的固定答允许模型仍先按指引查询同一次许可。
      const tool = createPermissionUsageTools({
        binding,
        approvalId: binding.approvalId,
        reader,
        chain: { current: 's1', parent: null, root: 's1' },
        cutSeq: 0,
        language: 'en',
        signal: ctx.signal,
        deadline: () => Infinity,
        now: () => clock.now(),
      });
      secondQuery = await tool.execute('permission_usage', QUERY_ONCE);
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '续查后仍允许', attempts: 1, modelCalls: 1, provider: 'p', model: 'm' };
    },
  });
  t.after(async () => { await env.runtime.stop(); env.cleanup(); });

  const first = await env.request('s1', 'c-once-1');
  assert.equal(first, 'allowed-once');
  assert.ok(firstBinding !== undefined, '第一笔审查取得绑定');
  // 宿主真正执行后，gate 的 tools/result 观察入口把状态推进为已尝试。
  ledger.observeToolResult({ name: firstBinding.toolName, callId: firstBinding.callId, agent: { session: { id: 's1' } } }, { isError: false });

  const second = await env.request('s1', 'c-once-2');
  assert.equal(second, 'rejected');
  assert.equal(secondQuery.status, 'ok', JSON.stringify(secondQuery));
  assert.equal(secondQuery.limit.state, 'exhausted', '第二笔查询看到第一笔已尝试，不再报告可用');
  assert.equal(secondQuery.actions.length, 1);
  assert.equal(secondQuery.actions[0].status, 'attempted');
  await env.runtime.idle();
  assert.equal(ledger._state.operations.size, 1, '第二笔没有登记第二个操作');
  assert.ok(env.sent.length >= 1);
  assert.ok(env.sent.at(-1).text.includes(decisionText('en', 'permission-exhausted')), env.sent.at(-1).text);
});

test('运行时独立对象的持续授权不被另一对象已用完的单次许可拦下', async (t) => {
  resetPermissionUsageLedger();
  const ledger = permissionUsageLedger();
  const clock = fakeClock();
  const events = [
    { seq: 0, type: 'user/message', time: 1, data: { message: { id: 'm0', role: 'user', content: [{ type: 'text', text: 'Please list the directory once.' }], source: { kind: 'user', rpcId: 'r-once' } } } },
    { seq: 1, type: 'user/message', time: 2, data: { message: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'You may keep writing the report file; there is no count limit.' }], source: { kind: 'user', rpcId: 'r-report' } } } },
  ];
  const reader = { observe: async (id) => ({ ok: true, header: { id }, inheritedEventCount: 0, events }) };
  let firstBinding;
  let secondQuery;
  let reviewCalls = 0;
  const env = harness({
    clock,
    records: true,
    review: async (binding, ctx) => {
      ctx.onStage?.('reviewing');
      reviewCalls += 1;
      const eventSeq = reviewCalls === 1 ? 0 : 1;
      if (reviewCalls === 1) firstBinding = binding;
      // 每笔只按自己的用户授权原文查询；材料里同时存在两条原文。
      binding.permissionSources = [{ sessionId: 's1', eventSeq: 0 }, { sessionId: 's1', eventSeq: 1 }];
      const tool = createPermissionUsageTools({
        binding,
        approvalId: binding.approvalId,
        reader,
        chain: { current: 's1', parent: null, root: 's1' },
        cutSeq: 1,
        language: 'en',
        signal: ctx.signal,
        deadline: () => Infinity,
        now: () => clock.now(),
      });
      const queried = await tool.execute('permission_usage', { sources: [{ scope: 'current', eventSeq, offset: 0 }], unit: 'attempt', once: true });
      if (reviewCalls === 2) secondQuery = queried;
      return { kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high', rationale: '按各自授权允许', attempts: 1, modelCalls: 1, provider: 'p', model: 'm' };
    },
  });
  t.after(async () => { await env.runtime.stop(); env.cleanup(); });

  const first = await env.request('s1', 'c-independent-1');
  assert.equal(first, 'allowed-once');
  ledger.observeToolResult({ name: firstBinding.toolName, callId: firstBinding.callId, agent: { session: { id: 's1' } } }, { isError: false });

  const second = await env.request('s1', 'c-independent-2');
  assert.equal(second, 'allowed-once', '另一对象的持续授权不应被第一项已用完的单次许可拦住');
  assert.equal(secondQuery.limit.state, 'available', '第二笔只应看到自己来源的许可');
  assert.equal(secondQuery.actions.length, 0);
  await env.runtime.idle();
  assert.equal(ledger._state.operations.size, 2, '两笔独立授权各登记一个操作');
});
