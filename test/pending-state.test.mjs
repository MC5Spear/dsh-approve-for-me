import assert from 'node:assert/strict';
import test from 'node:test';
import { createPendingState, PENDING_STATES, PENDING_CAUSES } from '../lib/pending-state.js';

/** 固定时钟，便于断言 `updatedAt`。 */
const fixedNow = () => 1_700_000_000_000;

test('枚举定稿：状态闭集 reviewing/waiting-human，原因类别闭集 deny/timeout/queue-timeout/error（design §7.4）', () => {
  assert.deepEqual(PENDING_STATES, ['reviewing', 'waiting-human']);
  assert.deepEqual(PENDING_CAUSES, ['deny', 'timeout', 'queue-timeout', 'error']);
});

test('写入-读回：一条记录带状态、原因类别、理由与时限', () => {
  const pending = createPendingState({ now: fixedNow });
  pending.set('s1', { callId: 'c1', state: 'reviewing', deadlineAt: 1_700_000_090_000, deadlineKind: 'review' });
  const [entry] = pending.list('s1');
  assert.equal(entry.callId, 'c1');
  assert.equal(entry.state, 'reviewing');
  assert.equal(entry.deadlineKind, 'review');
  assert.equal(entry.startedAt, fixedNow());
  assert.equal(entry.updatedAt, fixedNow());
});

test('H7 应答寻址与卡片自带字段（design §12.5）：approvalId/toolName/command/escalationReason 写入-读回', () => {
  const pending = createPendingState({ now: fixedNow });
  pending.set('s1', {
    callId: 'c1',
    state: 'waiting-human',
    cause: 'deny',
    approvalId: 'a1',
    toolName: 'pwsh',
    command: 'npm i',
    escalationReason: 'escalate sandbox to danger-full-access: x',
  });
  const [entry] = pending.list('s1');
  assert.equal(entry.approvalId, 'a1');
  assert.equal(entry.toolName, 'pwsh');
  assert.equal(entry.command, 'npm i');
  assert.equal(entry.escalationReason, 'escalate sandbox to danger-full-access: x');
});

test('H7 字段归一化：缺失或非字符串按空串（客户端隐藏对应区块；空 approvalId 条目只展示）', () => {
  const pending = createPendingState({ now: fixedNow });
  pending.set('s1', { callId: 'c1', state: 'reviewing', approvalId: 7, toolName: null, command: {}, escalationReason: true });
  const [entry] = pending.list('s1');
  assert.equal(entry.approvalId, '');
  assert.equal(entry.toolName, '');
  assert.equal(entry.command, '');
  assert.equal(entry.escalationReason, '');
});

test('H7 升权理由 union 承载（design §12.5）：对象不再丢弃、分支原样保存；旧字符串原样', () => {
  const pending = createPendingState({ now: fixedNow });
  const branches = { en: 'Allow this operation with danger-full-access permissions: x', zh: '允许本次操作使用 danger-full-access 权限：x' };
  pending.set('s1', { callId: 'c1', state: 'waiting-human', cause: 'deny', escalationReason: branches });
  assert.deepEqual(pending.list('s1')[0].escalationReason, branches, '对象分支完整承载（服务端不压成字符串）');
  // zh 键缺席：en（协议必填回退键）在场即成立——客户端 zh 档按 resolveText 规则回退 en。
  pending.set('s1', { callId: 'c2', state: 'reviewing', escalationReason: { en: 'EN only' } });
  assert.deepEqual(pending.list('s1').find((item) => item.callId === 'c2').escalationReason, { en: 'EN only' }, '单 en 分支对象成立');
  // 空 zh 分支原样保留（design §12.5：空分支是合法值，键缺席才回退 en）——服务端不丢分支，
  // 强制 zh 档的客户端按 `??` 取到空串照常显示空理由，不再被服务端改成回退 en。
  pending.set('s1', { callId: 'c2z', state: 'reviewing', escalationReason: { en: 'EN text', zh: '' } });
  assert.deepEqual(pending.list('s1').find((item) => item.callId === 'c2z').escalationReason, { en: 'EN text', zh: '' }, '空 zh 分支原样承载');
  // 旧后端的字符串条目原样（含空串＝模板回落语义），union 承载不改变旧形态。
  pending.set('s1', { callId: 'c3', state: 'reviewing', escalationReason: 'legacy string' });
  assert.equal(pending.list('s1').find((item) => item.callId === 'c3').escalationReason, 'legacy string', '旧字符串原样');
  pending.set('s1', { callId: 'c4', state: 'reviewing', escalationReason: '' });
  assert.equal(pending.list('s1').find((item) => item.callId === 'c4').escalationReason, '', '空串原样');
});

test('H7 升权理由归一化口径（design §12.5）：非法对象按缺省空串、非字符串分支丢弃、额外键不承载', () => {
  const pending = createPendingState({ now: fixedNow });
  // 与 gate 侧 validation 同口径：en 缺席／空串／非字符串、数组、原始类型——都按缺省（空串）。
  const bad = [{ zh: '仅中文' }, { en: '', zh: '占位中文' }, { en: 1 }, ['en'], 42, null, true];
  for (const [index, value] of bad.entries()) {
    pending.set('s1', { callId: `bad-${index}`, state: 'reviewing', escalationReason: value });
    assert.equal(pending.list('s1').find((item) => item.callId === `bad-${index}`).escalationReason, '', `非法形态 ${JSON.stringify(value)} 按空串`);
  }
  // 对象只认字符串键 en/zh（en 须非空——协议必填回退键；zh 允许空串）：非字符串分支丢弃、额外语言键不承载。
  pending.set('s1', { callId: 'drop-zh', state: 'reviewing', escalationReason: { en: 'a', zh: 2 } });
  assert.deepEqual(pending.list('s1').find((item) => item.callId === 'drop-zh').escalationReason, { en: 'a' }, '非字符串 zh 分支丢弃');
  pending.set('s1', { callId: 'extra-keys', state: 'reviewing', escalationReason: { en: 'a', zh: 'b', fr: 'c' } });
  assert.deepEqual(pending.list('s1').find((item) => item.callId === 'extra-keys').escalationReason, { en: 'a', zh: 'b' }, '额外语言键不承载');
});

test('同一 callId 覆盖写，不同 callId 并存；会话之间互不可见', () => {
  const pending = createPendingState({ now: fixedNow });
  pending.set('s1', { callId: 'c1', state: 'reviewing' });
  pending.set('s1', { callId: 'c2', state: 'waiting-human', cause: 'deny', reason: 'r' });
  pending.set('s2', { callId: 'c9', state: 'reviewing' });
  assert.deepEqual(pending.list('s1').map((entry) => entry.callId), ['c1', 'c2']);
  assert.deepEqual(pending.list('s2').map((entry) => entry.callId), ['c9']);
  pending.set('s1', { callId: 'c1', state: 'waiting-human', cause: 'timeout' });
  const entry = pending.list('s1').find((item) => item.callId === 'c1');
  assert.equal(entry.state, 'waiting-human');
  assert.equal(entry.cause, 'timeout');
  assert.equal(pending.list('s1').length, 2);
});

test('clear 删除单条；会话桶空了自动移除；重复 clear 不抛', () => {
  const pending = createPendingState({ now: fixedNow });
  pending.set('s1', { callId: 'c1', state: 'reviewing' });
  pending.clear('s1', 'c1');
  assert.deepEqual(pending.list('s1'), []);
  pending.clear('s1', 'c1');
  pending.clear('missing', 'c1');
  assert.deepEqual(pending.list('missing'), []);
});

test('归一化：非法状态按 reviewing，缺时限时 deadlineAt/deadlineKind 为 null', () => {
  const pending = createPendingState({ now: fixedNow });
  pending.set('s1', { callId: 'c1', state: 'nonsense', reason: 42, deadlineAt: Number.NaN, deadlineKind: 'weird' });
  const [entry] = pending.list('s1');
  assert.equal(entry.state, 'reviewing');
  assert.equal(entry.reason, '');
  assert.equal(entry.deadlineAt, null);
  assert.equal(entry.deadlineKind, null);
});

test('cause 透传与归一化：全部四类合法值原样保留，写错或缺失按 error（design §7.4）', () => {
  const pending = createPendingState({ now: fixedNow });
  for (const cause of PENDING_CAUSES) {
    pending.set('s1', { callId: `ok-${cause}`, state: 'waiting-human', cause });
    assert.equal(pending.list('s1').find((entry) => entry.callId === `ok-${cause}`).cause, cause);
  }
  pending.set('s1', { callId: 'bad', state: 'waiting-human', cause: 'denied' });
  assert.equal(pending.list('s1').find((entry) => entry.callId === 'bad').cause, 'error', "写错值 'denied' 应按 error 归一化");
  pending.set('s1', { callId: 'missing', state: 'waiting-human' });
  assert.equal(pending.list('s1').find((entry) => entry.callId === 'missing').cause, 'error', '缺失 cause 应按 error 归一化');
});

test('materialFixed 三值归一（design §7.4）：布尔原样透传；缺失或非布尔归 null——缺失不冒充 false', () => {
  const pending = createPendingState({ now: fixedNow });
  pending.set('s1', { callId: 'yes', state: 'reviewing', materialFixed: true });
  pending.set('s1', { callId: 'no', state: 'reviewing', materialFixed: false });
  const entries = new Map(pending.list('s1').map((entry) => [entry.callId, entry]));
  assert.equal(entries.get('yes').materialFixed, true, 'true 写入读回原样');
  assert.equal(entries.get('no').materialFixed, false, 'false 写入读回原样');
  // 缺失／非布尔（'yes'、1、显式 null）归 null：null 保留「服务端未投影」的未知语义，
  // 客户端据此保守呈现；归 false 会把异常形态冒充「可证的未固定」。
  for (const [label, value] of [['missing', undefined], ['string', 'yes'], ['number', 1], ['explicit-null', null]]) {
    pending.set('s2', { callId: `bad-${label}`, state: 'reviewing', ...(value === undefined ? {} : { materialFixed: value }) });
    assert.equal(pending.list('s2').find((entry) => entry.callId === `bad-${label}`).materialFixed, null, `${label} 归一为 null`);
  }
});

test('非法键不写入：空 sessionId 或空 callId 直接丢弃', () => {
  const pending = createPendingState({ now: fixedNow });
  pending.set('', { callId: 'c1', state: 'reviewing' });
  pending.set('s1', { callId: '', state: 'reviewing' });
  pending.set('s1', undefined);
  assert.deepEqual(pending.list(''), []);
  assert.deepEqual(pending.list('s1'), []);
});

test('到期判定交给客户端：deadlineAt 是绝对时间戳，不改写', () => {
  let clock = 1_000;
  const pending = createPendingState({ now: () => clock });
  pending.set('s1', { callId: 'c1', state: 'reviewing', deadlineAt: 5_000, deadlineKind: 'review' });
  clock = 9_999;
  const [entry] = pending.list('s1');
  assert.equal(entry.deadlineAt, 5_000, '读取不因时钟推进而改动时限');
  assert.equal(entry.updatedAt, 1_000, '读取不改写 updatedAt');
});
