import assert from 'node:assert/strict';
import test from 'node:test';
import { createPendingState, PENDING_STATES, PENDING_CAUSES, PENDING_FIELD_STATUSES, PENDING_REASON_STATUSES, PENDING_FIELD_SOURCES, PENDING_REPORTED_OUTCOMES } from '../lib/pending-state.js';

/** 固定时钟，便于断言 `updatedAt`。 */
const fixedNow = () => 1_700_000_000_000;

test('枚举定稿：状态闭集 reviewing/waiting-human＋确认等待相（发送确认暂停恢复），原因类别闭集 deny/timeout/queue-timeout/error（design §7.4）', () => {
  // 发送确认暂停恢复：发送确认暂停引入 waiting-evidence（等待真人确认）与 resuming-evidence
  //（确认已收束、续体重入调度）两相——两相均不可经人工面作答（answerPending 互斥）。
  assert.deepEqual(PENDING_STATES, ['reviewing', 'waiting-human', 'waiting-evidence', 'resuming-evidence']);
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

test('(sessionId, approvalId) 唯一键（design §12.5）：同 callId 两次投递并存，阶段更新只覆盖本投递，清理一条不影响另一条', () => {
  const pending = createPendingState({ now: fixedNow });
  // 同一会话同一 callId 的两次投递：approvalId 各自唯一。
  pending.set('s1', { callId: 'c1', state: 'reviewing', approvalId: 'a1' });
  pending.set('s1', { callId: 'c1', state: 'reviewing', approvalId: 'a2' });
  assert.deepEqual(pending.list('s1').map((entry) => entry.approvalId), ['a1', 'a2'], '同 callId 双投递并存（不按 callId 去重/覆盖）');
  // 阶段更新只覆盖本投递（按 approvalId 键）：a1 转 waiting-human 不动 a2。
  pending.set('s1', { callId: 'c1', state: 'waiting-human', cause: 'deny', approvalId: 'a1' });
  const entries = new Map(pending.list('s1').map((entry) => [entry.approvalId, entry]));
  assert.equal(entries.get('a1').state, 'waiting-human');
  assert.equal(entries.get('a2').state, 'reviewing');
  assert.equal(pending.list('s1').length, 2, '阶段更新不吞并同 callId 的其他投递');
  // 清理一条（按 approvalId，与人工应答/结算/撤回同口径）：另一条仍可答。
  pending.clear('s1', 'a1');
  assert.deepEqual(pending.list('s1').map((entry) => entry.approvalId), ['a2'], '按 approvalId 清理一条，另一条保留');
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

test('非法键不写入：空 sessionId 或 approvalId 与 callId 双空直接丢弃（单 approvalId 可写）', () => {
  const pending = createPendingState({ now: fixedNow });
  pending.set('', { callId: 'c1', state: 'reviewing' });
  pending.set('s1', { callId: '', state: 'reviewing' });
  pending.set('s1', undefined);
  assert.deepEqual(pending.list(''), []);
  assert.deepEqual(pending.list('s1'), [], '双空（无 approvalId 也无 callId）不写入');
  // 仅 approvalId（无 callId）也可写：键＝approvalId，callId 空串仅供展示关联缺席。
  pending.set('s2', { callId: '', state: 'reviewing', approvalId: 'a9' });
  assert.equal(pending.list('s2').length, 1, '单 approvalId 条目可写入');
  assert.equal(pending.list('s2')[0].approvalId, 'a9');
});

test('materialStage 六态归一（design §12.5）：闭集原样透传；缺失或非法归 unknown——不以同一个 false 猜测成因', () => {
  const pending = createPendingState({ now: fixedNow });
  for (const stage of ['queued', 'sealing', 'sealed', 'seal-failed', 'unreviewed', 'unknown']) {
    pending.set('s1', { callId: `st-${stage}`, state: 'reviewing', materialStage: stage });
    assert.equal(pending.list('s1').find((entry) => entry.callId === `st-${stage}`).materialStage, stage, `${stage} 原样读回`);
  }
  pending.set('s2', { callId: 'miss', state: 'reviewing' });
  assert.equal(pending.list('s2')[0].materialStage, 'unknown', '缺失归 unknown（保守呈现，不冒充排队或已固定）');
  for (const [label, value] of [['非闭集串', 'fixing'], ['数字', 7], ['布尔', true], ['对象', {}]]) {
    pending.set('s3', { callId: `bad-${label}`, state: 'reviewing', materialStage: value });
    assert.equal(pending.list('s3').find((entry) => entry.callId === `bad-${label}`).materialStage, 'unknown', `${label} 归一为 unknown`);
  }
});

test('终态评分投影透传（评分投影来源区分·复审）：与终态记录同键名的合法值原样读回，模型原理由不出现', () => {
  const pending = createPendingState({ now: fixedNow });
  pending.set('s1', {
    callId: 'c1',
    state: 'waiting-human',
    cause: 'deny',
    approvalId: 'a1',
    risk: 'critical',
    auth: 'high',
    reportedOutcome: 'deny',
    riskStatus: 'invalid',
    authStatus: 'missing',
    reasonStatus: 'reported',
    riskSource: 'plugin-default',
    authSource: 'model',
    reasonSource: 'model',
    nonChannelVeto: 'risk-policy-contradiction',
    // 模型原理由原文即使混进写入记录也不得进入状态表（它只在审查记录的安全摘要里可读）。
    modelReason: 'raw-secret-TOKEN-4f1e',
  });
  const [entry] = pending.list('s1');
  assert.equal(entry.risk, 'critical');
  assert.equal(entry.auth, 'high');
  assert.equal(entry.reportedOutcome, 'deny');
  assert.equal(entry.riskStatus, 'invalid');
  assert.equal(entry.authStatus, 'missing');
  assert.equal(entry.reasonStatus, 'reported');
  assert.equal(entry.riskSource, 'plugin-default');
  assert.equal(entry.authSource, 'model');
  assert.equal(entry.reasonSource, 'model');
  assert.equal(entry.nonChannelVeto, 'risk-policy-contradiction');
  assert.equal(Object.prototype.hasOwnProperty.call(entry, 'modelReason'), false, '模型原理由原文不进状态表');
  assert.equal(JSON.stringify(entry).includes('raw-secret-TOKEN-4f1e'), false, '模型原理由原文不随投影进入状态表');
  // 逐字段闭集：全部合法值原样读回（模型原建议只认 allow／deny）。
  for (const value of PENDING_REPORTED_OUTCOMES) {
    pending.set('s2', { callId: `out-${value}`, state: 'waiting-human', reportedOutcome: value });
    assert.equal(pending.list('s2').find((item) => item.callId === `out-${value}`).reportedOutcome, value, `${value} 原样读回`);
  }
  for (const value of PENDING_FIELD_STATUSES) {
    pending.set('s2', { callId: `st-${value}`, state: 'waiting-human', riskStatus: value, authStatus: value });
    const row = pending.list('s2').find((item) => item.callId === `st-${value}`);
    assert.equal(row.riskStatus, value, `riskStatus=${value} 原样读回`);
    assert.equal(row.authStatus, value, `authStatus=${value} 原样读回`);
  }
  for (const value of PENDING_REASON_STATUSES) {
    pending.set('s2', { callId: `rs-${value}`, state: 'waiting-human', reasonStatus: value });
    assert.equal(pending.list('s2').find((item) => item.callId === `rs-${value}`).reasonStatus, value, `reasonStatus=${value} 原样读回`);
  }
  for (const value of PENDING_FIELD_SOURCES) {
    pending.set('s2', { callId: `src-${value}`, state: 'waiting-human', riskSource: value, authSource: value, reasonSource: value });
    const row = pending.list('s2').find((item) => item.callId === `src-${value}`);
    assert.equal(row.riskSource, value, `riskSource=${value} 原样读回`);
    assert.equal(row.authSource, value, `authSource=${value} 原样读回`);
    assert.equal(row.reasonSource, value, `reasonSource=${value} 原样读回`);
  }
  // risk／auth 只认审查器已知闭集（shared risk-policy 常量）：闭集外一律 null，状态表不再
  // 自留任意字符串；已知值原样读回。
  pending.set('s3', { callId: 'free', state: 'waiting-human', risk: 'severe', auth: 'admin' });
  const free = pending.list('s3')[0];
  assert.equal(free.risk, null, '闭集外风险等级归 null');
  assert.equal(free.auth, null, '闭集外授权档位归 null');
  pending.set('s4', { callId: 'known', state: 'waiting-human', risk: 'critical', auth: 'unknown' });
  const known = pending.list('s4')[0];
  assert.equal(known.risk, 'critical', '已知风险等级原样读回');
  assert.equal(known.auth, 'unknown', '已知授权档位原样读回');
  pending.set('s4', { callId: 'veto-unknown', state: 'waiting-human', nonChannelVeto: 'made-up-category' });
  assert.equal(pending.list('s4').find((item) => item.callId === 'veto-unknown').nonChannelVeto, null, '未知非通道分类归 null');
});

test('终态评分投影归一（评分投影来源区分·复审）：非法值与个别缺失归 null／unknown，未携带投影的条目保持旧形状', () => {
  const pending = createPendingState({ now: fixedNow });
  // 值字段非法或空串归 null；状态／来源不在闭集内归 unknown（理由没有 invalid 形态）。
  pending.set('s1', {
    callId: 'bad',
    state: 'waiting-human',
    risk: 7,
    auth: '',
    reportedOutcome: 'maybe',
    riskStatus: 'weird',
    authStatus: null,
    reasonStatus: 'invalid',
    riskSource: 'human',
    authSource: 3,
    reasonSource: '',
    nonChannelVeto: {},
  });
  const bad = pending.list('s1')[0];
  assert.equal(bad.risk, null, '数值风险归 null');
  assert.equal(bad.auth, null, '空串授权归 null');
  assert.equal(bad.reportedOutcome, null, '闭集外的原建议归 null');
  assert.equal(bad.riskStatus, 'unknown');
  assert.equal(bad.authStatus, 'unknown');
  assert.equal(bad.reasonStatus, 'unknown', 'reasonStatus 闭集只有 reported／missing，invalid 归 unknown');
  assert.equal(bad.riskSource, 'unknown');
  assert.equal(bad.authSource, 'unknown');
  assert.equal(bad.reasonSource, 'unknown');
  assert.equal(bad.nonChannelVeto, null, '非字符串否决分类归 null');
  // 投影在场但个别字段缺失：值 null、状态／来源 unknown——不把「未携带」说成模型未提供。
  pending.set('s1', { callId: 'partial', state: 'waiting-human', risk: 'high' });
  const partial = pending.list('s1').find((item) => item.callId === 'partial');
  assert.equal(partial.risk, 'high');
  for (const key of ['auth', 'reportedOutcome', 'nonChannelVeto']) {
    assert.equal(partial[key], null, `缺失的 ${key} 归 null`);
  }
  for (const key of ['riskStatus', 'authStatus', 'reasonStatus', 'riskSource', 'authSource', 'reasonSource']) {
    assert.equal(partial[key], 'unknown', `缺失的 ${key} 归 unknown`);
  }
  // 未携带任何投影键的条目（reviewing 或旧后端的 waiting-human）保持旧形状：不补造 null／unknown。
  pending.set('s1', { callId: 'plain', state: 'reviewing' });
  const plain = pending.list('s1').find((item) => item.callId === 'plain');
  for (const key of ['risk', 'auth', 'reportedOutcome', 'riskStatus', 'authStatus', 'reasonStatus', 'riskSource', 'authSource', 'reasonSource', 'nonChannelVeto']) {
    assert.equal(Object.prototype.hasOwnProperty.call(plain, key), false, `未携带投影时不补造 ${key}`);
  }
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

test('同意生效重投影（design §8.2.1）：有命令卡——命令、两语 escalationReason 与 reason 同一步全遮蔽；同会话其他投递与他会话条目不受影响', () => {
  let clock = 1_700_000_000_000;
  const pending = createPendingState({ now: () => clock });
  // 写入方（gate setPending）在非原文态登记的条目：命令是出口脱敏全文（仍可辨认）、理由是
  // 出口清单脱敏后的可读文本，遮蔽备用形态随卡片一并落。生效 send 同意只经 remaskCommand
  // 刷新——此前理由要等下一次 setPending 才换，空窗内两语理由与卡片理由仍是原值。
  pending.set('s1', {
    callId: 'c1',
    state: 'waiting-evidence',
    approvalId: 'a-cmd',
    toolName: 'pwsh',
    command: 'Set-Content -Path state.txt -Value SYNTH-CMD-PLAIN',
    commandDigest: '[masked]',
    escalationReason: { en: 'Allow escalation: SYNTH-REASON-EN', zh: '允许升权：SYNTH-REASON-ZH' },
    reason: 'verdict reason SYNTH-REASON-FREE',
    cause: 'deny',
  });
  // 同会话另一投递与他会话条目都未经同意：非原文态理由照常保留。
  pending.set('s1', { callId: 'c2', state: 'waiting-evidence', approvalId: 'a-plain', command: 'npm i', commandDigest: '[masked]', escalationReason: 'keep this reason visible' });
  pending.set('s2', { callId: 'c9', state: 'reviewing', approvalId: 'a-other', escalationReason: { en: 'other session reason' } });
  const snapshot = (sessionId, approvalId) => ({ ...pending.list(sessionId).find((row) => row.approvalId === approvalId) });
  const untouched = { plain: snapshot('s1', 'a-plain'), other: snapshot('s2', 'a-other') };
  const revisionBefore = pending.revisionOf('s1');
  const otherRevisionBefore = pending.revisionOf('s2');
  clock += 5;
  assert.equal(pending.remaskCommand('a-cmd'), true, '发生了遮蔽');
  const row = pending.list('s1').find((entry) => entry.approvalId === 'a-cmd');
  assert.equal(row.command, '[masked]', '命令位换遮蔽形态');
  assert.equal(row.commandMasked, true, '命令遮蔽标记随行');
  assert.deepEqual(row.escalationReason, { en: '[masked]', zh: '[masked]' }, '两语升权理由与命令同一步遮蔽');
  assert.equal(row.reason, '[masked]', '卡片理由与命令同一步遮蔽');
  assert.equal(row.updatedAt, clock, '更新时刻随遮蔽刷新');
  assert.equal(row.state, 'waiting-evidence', '结构化字段不变（状态）');
  assert.equal(row.cause, 'deny', '结构化字段不变（原因类别）');
  assert.equal(row.toolName, 'pwsh', '结构化字段不变（工具名）');
  assert.equal(JSON.stringify(row).includes('SYNTH'), false, '条目任何字段不回原文');
  assert.deepEqual(snapshot('s1', 'a-plain'), untouched.plain, '同会话其他投递不受影响（非原文态理由保留）');
  assert.deepEqual(snapshot('s2', 'a-other'), untouched.other, '他会话条目不受影响');
  assert.equal(pending.revisionOf('s1'), revisionBefore + 1, '修订号递增一次（侧栏据此重取）');
  assert.equal(pending.revisionOf('s2'), otherRevisionBefore, '他会话修订号不变');
  // 幂等：已全部遮蔽的条目再投影无变化，不递增修订号、不改更新时刻。
  clock += 5;
  assert.equal(pending.remaskCommand('a-cmd'), false, '已全部遮蔽：无变化返回 false');
  assert.equal(pending.revisionOf('s1'), revisionBefore + 1, '无变化不递增修订号');
  assert.equal(pending.list('s1').find((entry) => entry.approvalId === 'a-cmd').updatedAt, clock - 5, '无变化不改更新时刻');
});

test('同意生效重投影：无命令卡（只有理由、command 为空、没有遮蔽备用形态）同样遮蔽两语理由与 reason', () => {
  const pending = createPendingState({ now: fixedNow });
  // 无命令卡：gate 对空命令不生成遮蔽备用形态（commandDigest 缺席）。旧实现把「无备用形态」
  // 当作「无可切换」直接返回 false——理由原样留在卡片上。
  pending.set('s1', {
    callId: 'c1',
    state: 'waiting-evidence',
    approvalId: 'a-nocmd',
    toolName: 'read_file',
    escalationReason: { en: 'Allow escalation: SYNTH-NOCMD-EN', zh: '允许升权：SYNTH-NOCMD-ZH' },
    reason: 'SYNTH-NOCMD-FREE',
  });
  const [row] = pending.list('s1');
  assert.equal(row.command, '', '无命令卡命令为空');
  assert.equal('commandDigest' in row, false, '无命令卡没有遮蔽备用形态');
  assert.equal(pending.remaskCommand('a-nocmd'), true, '理由遮蔽即发生变化');
  assert.deepEqual(row.escalationReason, { en: '[masked]', zh: '[masked]' }, '两语理由照常遮蔽');
  assert.equal(row.reason, '[masked]', '卡片理由照常遮蔽');
  assert.equal(row.command, '', '空命令不补造');
  assert.equal('commandMasked' in row, false, '没有命令位就不打命令遮蔽标记');
  assert.equal(JSON.stringify(row).includes('SYNTH'), false, '条目任何字段不回原文');
});

test('同意生效重投影：空理由不补造；字符串形态与仅 en／空 zh 分支按在场分支遮蔽、形态不变；无可遮蔽字段、不可寻址与不存在的条目返回 false', () => {
  const pending = createPendingState({ now: fixedNow });
  // 超时等原本无自由文本的理由保持空串（design §8.2.1「不补造」）。
  pending.set('s1', { callId: 'c-empty', state: 'waiting-evidence', approvalId: 'a-empty', cause: 'timeout', escalationReason: '', reason: '' });
  assert.equal(pending.remaskCommand('a-empty'), false, '没有可遮蔽字段：无变化');
  const empty = pending.list('s1')[0];
  assert.equal(empty.escalationReason, '', '空升权理由保持空，不补造遮蔽标记');
  assert.equal(empty.reason, '', '空卡片理由保持空，不补造遮蔽标记');
  // 字符串形态：保持字符串；reason 为空时保持空。
  pending.set('s1', { callId: 'c-str', state: 'waiting-evidence', approvalId: 'a-str', command: 'npm run build', commandDigest: '[masked]', escalationReason: 'SYNTH-STRING', reason: '' });
  assert.equal(pending.remaskCommand('a-str'), true, '命令与字符串理由遮蔽');
  const stringRow = pending.list('s1').find((row) => row.approvalId === 'a-str');
  assert.equal(stringRow.escalationReason, '[masked]', '字符串形态保持字符串');
  assert.equal(stringRow.reason, '', '空 reason 不补造');
  assert.equal(stringRow.command, '[masked]');
  // 仅 en 分支：不凭空补 zh；zh 为空串的合法分支保持空串（design §12.5 空分支是合法值）。
  pending.set('s1', { callId: 'c-en', state: 'waiting-evidence', approvalId: 'a-en', escalationReason: { en: 'SYNTH-EN-ONLY' } });
  pending.set('s1', { callId: 'c-zh-empty', state: 'waiting-evidence', approvalId: 'a-zh-empty', escalationReason: { en: 'SYNTH-EN', zh: '' } });
  assert.equal(pending.remaskCommand('a-en'), true);
  assert.equal(pending.remaskCommand('a-zh-empty'), true);
  assert.deepEqual(pending.list('s1').find((row) => row.approvalId === 'a-en').escalationReason, { en: '[masked]' }, '仅 en 分支不补 zh 键');
  assert.deepEqual(pending.list('s1').find((row) => row.approvalId === 'a-zh-empty').escalationReason, { en: '[masked]', zh: '' }, '空 zh 分支保持空串');
  // 不可寻址与不存在：false、不抛。
  assert.equal(pending.remaskCommand(''), false, '空 approvalId 不寻址');
  assert.equal(pending.remaskCommand('a-missing'), false, '不存在的条目无变化');
  assert.equal(pending.remaskCommand(undefined), false, '非字符串参数不抛');
});
