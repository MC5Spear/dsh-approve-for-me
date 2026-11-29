// runtime-human.test.mjs — 人工卡片通道（design §7.2、§7.3、§7.5；需求 §4.1）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHumanChannel, commandTextOf } from '../lib/runtime/human-channel.js';
import { fakeClock, session } from './helpers/runtime-harness.mjs';

const tick = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};
const base = { approvalId: 'afm-1', sessionId: 's1', binding: { approvalId: 'afm-1', callId: 'c1', toolName: 'pwsh', arguments: { command: 'Remove-Item x' }, justification: '清理' } };

test('审查期间卡片：首次出现即可作答；awaitAnswer 只在真实作答时兑现；到点只让卡片失效不结束审查', async () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const openedAtMono = clock.mono();
  const openedAtWall = clock.now();
  assert.equal(human.open({
    ...base,
    t0Mono: openedAtMono,
    timeoutMs: 1000,
    timeoutFrom: 'request',
    reviewDeadlineMono: openedAtMono + 2000,
    reviewDeadlineAt: openedAtWall + 2000,
  }).kind, 'opened');
  const state = human.pendingState('s1');
  assert.equal(state.entries.length, 1);
  assert.equal(state.entries[0].state, 'reviewing');
  assert.equal(state.entries[0].answerable, true);
  assert.equal(state.entries[0].deadlineKind, 'review', '审查阶段倒计时归属审查预算');
  assert.equal(state.entries[0].remainingMs, 2000, '审查阶段显示审查剩余，不取人工截止');
  assert.equal(state.entries[0].deadlineAt, openedAtWall + 2000);
  assert.equal(state.entries[0].command, 'Remove-Item x');
  const answer = human.awaitAnswer('afm-1');
  let resolved;
  answer.then((value) => { resolved = value; });
  clock.advance(999);
  const beforeExpiry = human.pendingState('s1').entries[0];
  assert.equal(beforeExpiry.answerable, true, '人工截止未到仍可作答');
  assert.equal(beforeExpiry.remainingMs, 1001, '审查剩余独立推进');
  clock.advance(1);
  await tick();
  assert.equal(resolved, undefined, '人工截止到点不兑现抢答等待');
  assert.equal(human.pendingState('s1').entries.length, 0, '到点后卡片失效');
  assert.equal((await human.answer({ sessionId: 's1', approvalId: 'afm-1', outcome: 'allowed-once' })).status, 'no-pending');
  // 审查先结算：断开等待、不可答；之后的点击无效。
  human.open({ ...base, approvalId: 'afm-2', t0Mono: clock.mono(), timeoutMs: 5000 });
  const answer2 = human.awaitAnswer('afm-2');
  assert.equal(human.endReviewPhase('afm-2', 'reviewing'), true);
  assert.equal(human.pendingState('s1').entries[0].answerable, false);
  assert.equal((await human.answer({ sessionId: 's1', approvalId: 'afm-2', outcome: 'rejected' })).status, 'not-answerable');
  let resolved2;
  answer2.then((value) => { resolved2 = value; });
  await tick();
  assert.equal(resolved2, undefined, '审查先结算不兑现抢答等待');
});

test('抢答兑现：接收时刻在截止前有效；作答后登记撤回，重复点击 no-pending', async () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  human.open({ ...base, t0Mono: clock.mono(), timeoutMs: 1000, timeoutFrom: 'request' });
  const answer = human.awaitAnswer('afm-1');
  clock.advance(400);
  const result = human.answer({ sessionId: 's1', approvalId: 'afm-1', outcome: 'allowed-once', note: 'ok', receivedAtMono: clock.mono() });
  assert.equal(result.status, 'answered');
  const value = await answer;
  assert.equal(value.kind, 'human-allow');
  assert.equal(value.note, 'ok');
  assert.equal(value.stage, 'reviewing');
  assert.equal((await human.answer({ sessionId: 's1', approvalId: 'afm-1', outcome: 'rejected' })).status, 'no-pending', '登记已撤回');
  assert.equal(human.stats().late, 0);
});

test('迟到答复：接收时刻晚于截止即无效（late），不改判、不兑现', async () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  human.open({ ...base, t0Mono: clock.mono(), timeoutMs: 1000, timeoutFrom: 'request' });
  const answer = human.awaitAnswer('afm-1');
  const late = human.answer({ sessionId: 's1', approvalId: 'afm-1', outcome: 'allowed-once', receivedAtMono: clock.mono() + 1001 });
  assert.equal(late.status, 'no-pending');
  assert.equal(late.late, true);
  let resolved;
  answer.then((value) => { resolved = value; });
  clock.advance(1001);
  await tick();
  assert.equal(resolved, undefined, '迟到答复不获得允许');
});

test('转人工两种计时：request 用剩余时间；handoff 从转人工起算；到点或 0 立即拒绝且不显示卡片', async () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  // timeoutFrom=request：请求进入后 400ms 转人工，只剩 600ms。
  const t0 = clock.mono();
  human.open({ ...base, t0Mono: t0, timeoutMs: 1000, timeoutFrom: 'request' });
  clock.advance(400);
  const h1 = human.handoff({ ...base, t0Mono: t0, timeoutMs: 1000, timeoutFrom: 'request', cause: 'error', reason: 'review failed' });
  assert.equal(h1.opened, true);
  const card = human.pendingState('s1').entries[0];
  assert.equal(card.state, 'waiting-human');
  assert.equal(card.cause, 'error');
  assert.equal(card.reason, 'review failed');
  assert.equal(card.remainingMs, 600);
  clock.advance(600);
  const r1 = await h1.result;
  assert.equal(r1.kind, 'timeout');
  assert.equal(r1.failureCategory, 'human-timeout');
  // timeoutFrom=handoff：转人工起算 1000ms。
  const h2 = human.handoff({ ...base, approvalId: 'afm-2', t0Mono: clock.mono() - 5000, timeoutMs: 1000, timeoutFrom: 'handoff', cause: 'deny' });
  assert.equal(h2.opened, true, '请求已进入很久仍有完整人工时间');
  assert.equal(human.pendingState('s1').entries[0].remainingMs, 1000);
  clock.advance(999);
  assert.equal(human.pendingState('s1').entries[0].answerable, true);
  // timeoutMs=0：立即拒绝、不显示卡片。
  const h3 = human.handoff({ ...base, approvalId: 'afm-3', t0Mono: clock.mono(), timeoutMs: 0, timeoutFrom: 'handoff' });
  assert.equal(h3.opened, false);
  assert.equal((await h3.result).kind, 'timeout');
  assert.equal(human.pendingState('s1').entries.some((entry) => entry.approvalId === 'afm-3'), false);
  // request 模式下已到点：不显示卡片直接超时。
  const h4 = human.handoff({ ...base, approvalId: 'afm-4', t0Mono: clock.mono() - 2000, timeoutMs: 1000, timeoutFrom: 'request' });
  assert.equal(h4.opened, false);
  assert.equal((await h4.result).kind, 'timeout');
  // open 时已到点同样不登记。
  assert.equal(human.open({ ...base, approvalId: 'afm-5', t0Mono: clock.mono() - 2000, timeoutMs: 1000, timeoutFrom: 'request' }).kind, 'timeout');
  assert.equal(human.pendingState('s1').entries.some((entry) => entry.approvalId === 'afm-5'), false);
});

test('转人工后作答：allow/deny 都兑现；自由文本只作说明；子代理请求无登记返回 no-pending', async () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const h = human.handoff({ ...base, t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff', cause: 'deny' });
  assert.equal(human.answer({ sessionId: 'sub-9', approvalId: 'afm-1', outcome: 'allowed-once' }).status, 'no-pending', '会话不匹配（子代理）没有人工备用');
  assert.equal(human.answer({ sessionId: 's1', approvalId: 'afm-1', outcome: 'maybe' }).status, 'no-pending');
  assert.equal(human.answer({ sessionId: 's1', approvalId: 'afm-1', outcome: 'rejected', note: '不妥' }).status, 'answered');
  const r = await h.result;
  assert.equal(r.kind, 'human-deny');
  assert.equal(r.note, '不妥');
  assert.equal(r.stage, 'waiting-human');
  assert.equal(human.pendingSessions(['s1']).entries[0].actionable, false);
});

test('撤回与停止：结算/取消/插件停止后登记消失，等待以 closed 结束', async () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const h = human.handoff({ ...base, t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff' });
  assert.equal(human.release('afm-1', 'cancelled'), true);
  assert.equal((await h.result).kind, 'closed');
  assert.equal((await h.result).reason, 'cancelled');
  assert.equal(human.release('afm-1', 'cancelled'), false, '重复撤回无副作用');
  const h2 = human.handoff({ ...base, approvalId: 'afm-2', t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff' });
  const h3 = human.handoff({ ...base, approvalId: 'afm-3', t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff' });
  human.stopAll('plugin-stopped');
  assert.equal((await h2.result).reason, 'plugin-stopped');
  assert.equal((await h3.result).reason, 'plugin-stopped');
  assert.equal(human.stats().open, 0);
  assert.equal(clock.pending(), 0);
});

test('分阶段倒计时：审查剩余已知/未知与人工剩余分开；setReviewDeadline 只更新显示，可答性仍按人工截止', async () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const t0 = clock.mono();
  // 排队默认不消耗审查预算：审查截止未知，卡片渲染「正在审查」（无倒计时）。
  human.open({ ...base, t0Mono: t0, timeoutMs: 8000, timeoutFrom: 'request' });
  let card = human.pendingState('s1').entries[0];
  assert.equal(card.state, 'reviewing');
  assert.equal(card.deadlineKind, null, '未知审查截止不伪造类别');
  assert.equal(card.remainingMs, undefined, '未知审查剩余不伪造数字');
  assert.equal(card.deadlineAt, null);
  assert.equal(card.answerable, true, '人工截止来自请求进入时刻，审查中仍可抢答');
  // 取得执行位后运行时写入审查截止：倒计时切到审查预算。
  clock.advance(500);
  assert.equal(human.setReviewDeadline('afm-1', { deadlineMono: clock.mono() + 3000, deadlineAt: clock.now() + 3000 }), true);
  card = human.pendingState('s1').entries[0];
  assert.equal(card.deadlineKind, 'review');
  assert.equal(card.remainingMs, 3000);
  assert.equal(card.deadlineAt, clock.now() + 3000);
  assert.equal(human.setReviewDeadline('missing', { deadlineMono: 1 }), false, '未知审批不创建登记');
  // 转人工：同一登记切到人工时钟，按请求进入起算的剩余时间。
  const handoff = human.handoff({ ...base, t0Mono: t0, timeoutMs: 8000, timeoutFrom: 'request', cause: 'timeout', reason: '审查到点' });
  assert.equal(handoff.opened, true);
  card = human.pendingState('s1').entries[0];
  assert.equal(card.state, 'waiting-human');
  assert.equal(card.deadlineKind, 'human', '转人工后倒计时归属人工等待');
  assert.equal(card.remainingMs, 7500, '人工截止仍是 t0 + human.timeoutMs');
  assert.equal(card.answerable, true);
  // 迟到的审查截止更新不改人工倒计时。
  human.setReviewDeadline('afm-1', { deadlineMono: clock.mono() + 100, deadlineAt: clock.now() + 100 });
  card = human.pendingState('s1').entries[0];
  assert.equal(card.deadlineKind, 'human');
  assert.equal(card.remainingMs, 7500);
  human.answer({ sessionId: 's1', approvalId: 'afm-1', outcome: 'rejected' });
  await handoff.result;
});

test('卡片投影：阶段、倒计时、命令裁剪、侧栏 actionable 与 revision', () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  human.open({ ...base, approvalId: 'a', sessionId: 's1', binding: { ...base.binding, arguments: { command: 'x'.repeat(5000) } }, t0Mono: clock.mono(), timeoutMs: 3000, timeoutFrom: 'handoff' });
  const rev0 = human.revision;
  const card = human.pendingState('s1').entries[0];
  assert.equal(card.deadlineKind, null, 'handoff 模式审查期间没有人工截止');
  assert.equal(card.remainingMs, undefined);
  assert.equal(card.answerable, true);
  assert.ok(Buffer.byteLength(card.command, 'utf8') <= 2049 && card.command.endsWith('…'));
  assert.equal(human.pendingSessions(['s1', 's2', 3]).entries.map((entry) => entry.actionable).join(','), 'true,false');
  human.answer({ sessionId: 's1', approvalId: 'a', outcome: 'allowed-once' });
  assert.ok(human.revision > rev0);
  assert.equal(commandTextOf({ cmd: 'dir' }), 'dir');
  assert.equal(commandTextOf(['a']), '');
});
