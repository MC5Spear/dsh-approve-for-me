// runtime-human.test.mjs — 人工卡片通道（design §7.2、§7.3、§7.5；需求 §4.1）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHumanChannel, commandTextOf, commandDigestOf, actionTextOf, actionSummaryOf, COMMAND_GRACE_MS } from '../lib/runtime/human-channel.js';
import { fakeClock, session, harness } from './helpers/runtime-harness.mjs';

const tick = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};
/** 等一个条件成立（真实计时器）；超时即失败，避免测试假过。 */
async function waitFor(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
/** 可阻塞的审查替身：占住执行位直到测试 resolve；请求中止时 reject。 */
function blockingReview() {
  let resolveReview;
  let rejectReview;
  const started = { count: 0 };
  const promise = new Promise((resolve, reject) => {
    resolveReview = resolve;
    rejectReview = reject;
  });
  const review = (binding, ctx) => {
    started.count += 1;
    ctx?.onStage?.('reviewing');
    const onAbort = () => rejectReview(new Error('review aborted'));
    if (ctx?.signal?.aborted === true) onAbort();
    else ctx?.signal?.addEventListener?.('abort', onAbort, { once: true });
    return promise;
  };
  return { review, resolve: resolveReview, started };
}
const base = { approvalId: 'afm-1', sessionId: 's1', binding: { approvalId: 'afm-1', callId: 'c1', toolName: 'pwsh', arguments: { command: 'Remove-Item x' }, justification: '清理' } };

test('审查期间卡片：首次出现即可作答；人工等待固定从转交人工起算；awaitAnswer 只在真实作答时兑现', async () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const openedAtMono = clock.mono();
  const openedAtWall = clock.now();
  assert.equal(human.open({
    ...base,
    t0Mono: openedAtMono,
    timeoutMs: 1000,
    reviewDeadlineMono: openedAtMono + 2000,
    reviewDeadlineAt: openedAtWall + 2000,
  }).kind, 'opened');
  let state = human.pendingState('s1');
  assert.equal(state.entries.length, 1);
  assert.equal(state.entries[0].state, 'reviewing');
  assert.equal(state.entries[0].answerable, true);
  assert.equal(state.entries[0].deadlineKind, 'review', '审查阶段倒计时归属审查预算');
  assert.equal(state.entries[0].remainingMs, 2000, '审查阶段显示审查剩余，不取人工截止（审查中没有人工等待截止）');
  assert.equal(state.entries[0].deadlineAt, openedAtWall + 2000);
  assert.equal(state.entries[0].command, 'Remove-Item x');
  const answer = human.awaitAnswer('afm-1');
  let resolved;
  answer.then((value) => { resolved = value; });
  clock.advance(999);
  const beforeExpiry = human.pendingState('s1').entries[0];
  assert.equal(beforeExpiry.answerable, true, '审查中可随时抢答');
  assert.equal(beforeExpiry.remainingMs, 1001, '审查剩余独立推进');
  clock.advance(1);
  await tick();
  assert.equal(resolved, undefined, '未作答不兑现抢答等待');
  const midReview = human.pendingState('s1').entries[0];
  assert.equal(midReview.answerable, true, '审查阶段没有人工等待截止；人工时限从转交人工起算');
  assert.equal(midReview.remainingMs, 1000);
  // 抢答真实到达才兑现。
  assert.equal(human.answer({ sessionId: 's1', approvalId: 'afm-1', outcome: 'allowed-once', receivedAtMono: clock.mono() }).status, 'answered');
  assert.equal((await answer).kind, 'human-allow');
  assert.equal(human.pendingState('s1').entries.length, 0);
  // 转人工后到点：卡片失效、作答无效、等待按超时兑现。
  const handoff = human.handoff({ ...base, approvalId: 'afm-2', t0Mono: clock.mono(), timeoutMs: 1000, cause: 'deny' });
  assert.equal(handoff.opened, true);
  clock.advance(1000);
  await tick();
  assert.equal(human.pendingState('s1').entries.length, 0, '人工截止到点后卡片失效');
  assert.equal((await human.answer({ sessionId: 's1', approvalId: 'afm-2', outcome: 'rejected' })).status, 'no-pending');
  assert.equal((await handoff.result).kind, 'timeout', '人工等待到点按超时结算');
  // 审查先结算：断开等待、不可答；之后的点击无效。
  human.open({ ...base, approvalId: 'afm-3', t0Mono: clock.mono(), timeoutMs: 5000 });
  const answer3 = human.awaitAnswer('afm-3');
  assert.equal(human.endReviewPhase('afm-3', 'reviewing'), true);
  assert.equal(human.pendingState('s1').entries[0].answerable, false);
  assert.equal((await human.answer({ sessionId: 's1', approvalId: 'afm-3', outcome: 'rejected' })).status, 'not-answerable');
  let resolved3;
  answer3.then((value) => { resolved3 = value; });
  await tick();
  assert.equal(resolved3, undefined, '审查先结算不兑现抢答等待');
  human.stopAll('plugin-stopped');
  assert.equal(clock.pending(), 0);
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

test('迟到答复：转人工后接收时刻晚于人工截止即无效（late），不改判、不兑现', async () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const h = human.handoff({ ...base, t0Mono: clock.mono(), timeoutMs: 1000, cause: 'deny' });
  const deadlineMono = clock.mono() + 1000;
  const late = human.answer({ sessionId: 's1', approvalId: 'afm-1', outcome: 'allowed-once', receivedAtMono: deadlineMono + 1 });
  assert.equal(late.status, 'no-pending');
  assert.equal(late.late, true);
  let resolved;
  h.result.then((value) => { resolved = value; });
  clock.advance(1001);
  await tick();
  assert.equal(resolved.kind, 'timeout', '迟到答复不获得允许，等待到点按超时兑现');
  assert.equal(human.stats().answered, 0);
  assert.equal(human.stats().late, 1);
  human.stopAll('plugin-stopped');
  assert.equal(clock.pending(), 0);
});

test('转人工计时：固定从转交人工起算；旧 timeoutFrom 参数不再改变起算点；到点或 0 立即拒绝且不显示卡片', async () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  // 请求进入后 400ms 才转人工：人工等待仍从转交时刻起算完整 timeoutMs。
  const t0 = clock.mono();
  human.open({ ...base, t0Mono: t0, timeoutMs: 1000 });
  clock.advance(400);
  const h1 = human.handoff({ ...base, t0Mono: t0, timeoutMs: 1000, cause: 'error', reason: 'review failed' });
  assert.equal(h1.opened, true);
  const card = human.pendingState('s1').entries[0];
  assert.equal(card.state, 'waiting-human');
  assert.equal(card.cause, 'error');
  assert.equal(card.reason, 'review failed');
  assert.equal(card.remainingMs, 1000, '人工等待从转交人工起算，不扣审查耗时');
  clock.advance(999);
  assert.equal(human.pendingState('s1').entries[0].answerable, true);
  clock.advance(1);
  const r1 = await h1.result;
  assert.equal(r1.kind, 'timeout');
  assert.equal(r1.failureCategory, 'human-timeout');
  // 旧 timeoutFrom='request' 已退役：即使传入也不从请求进入起算。
  const h2 = human.handoff({ ...base, approvalId: 'afm-2', t0Mono: clock.mono() - 5000, timeoutMs: 1000, timeoutFrom: 'request', cause: 'deny' });
  assert.equal(h2.opened, true, '请求已进入很久仍有完整人工时间');
  assert.equal(human.pendingState('s1').entries[0].remainingMs, 1000);
  clock.advance(999);
  assert.equal(human.pendingState('s1').entries[0].answerable, true);
  clock.advance(1);
  assert.equal((await h2.result).kind, 'timeout');
  // timeoutMs=0：立即拒绝、不显示卡片。
  const h3 = human.handoff({ ...base, approvalId: 'afm-3', t0Mono: clock.mono(), timeoutMs: 0 });
  assert.equal(h3.opened, false);
  assert.equal((await h3.result).kind, 'timeout');
  assert.equal(human.pendingState('s1').entries.some((entry) => entry.approvalId === 'afm-3'), false);
  // open 时 timeoutMs=0：不登记可答卡片。
  assert.equal(human.open({ ...base, approvalId: 'afm-5', t0Mono: clock.mono() - 2000, timeoutMs: 0 }).kind, 'timeout');
  assert.equal(human.pendingState('s1').entries.some((entry) => entry.approvalId === 'afm-5'), false);
  human.stopAll('plugin-stopped');
  assert.equal(clock.pending(), 0);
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
  human.open({ ...base, t0Mono: t0, timeoutMs: 8000 });
  let card = human.pendingState('s1').entries[0];
  assert.equal(card.state, 'reviewing');
  assert.equal(card.deadlineKind, null, '未知审查截止不伪造类别');
  assert.equal(card.remainingMs, undefined, '未知审查剩余不伪造数字');
  assert.equal(card.deadlineAt, null);
  assert.equal(card.answerable, true, '审查中随时可抢答');
  // 取得执行位后运行时写入审查截止：倒计时切到审查预算。
  clock.advance(500);
  assert.equal(human.setReviewDeadline('afm-1', { deadlineMono: clock.mono() + 3000, deadlineAt: clock.now() + 3000 }), true);
  card = human.pendingState('s1').entries[0];
  assert.equal(card.deadlineKind, 'review');
  assert.equal(card.remainingMs, 3000);
  assert.equal(card.deadlineAt, clock.now() + 3000);
  assert.equal(human.setReviewDeadline('missing', { deadlineMono: 1 }), false, '未知审批不创建登记');
  // 转人工：同一登记切到人工时钟，人工等待固定从转交人工时刻起算。
  const handoff = human.handoff({ ...base, t0Mono: t0, timeoutMs: 8000, cause: 'timeout', reason: '审查到点' });
  assert.equal(handoff.opened, true);
  card = human.pendingState('s1').entries[0];
  assert.equal(card.state, 'waiting-human');
  assert.equal(card.deadlineKind, 'human', '转人工后倒计时归属人工等待');
  assert.equal(card.remainingMs, 8000, '人工截止从转交人工时刻起算，不扣此前经过的时间');
  assert.equal(card.answerable, true);
  // 迟到的审查截止更新不改人工倒计时。
  human.setReviewDeadline('afm-1', { deadlineMono: clock.mono() + 100, deadlineAt: clock.now() + 100 });
  card = human.pendingState('s1').entries[0];
  assert.equal(card.deadlineKind, 'human');
  assert.equal(card.remainingMs, 8000);
  human.answer({ sessionId: 's1', approvalId: 'afm-1', outcome: 'rejected' });
  await handoff.result;
});

test('卡片投影：阶段、倒计时、命令预览与摘要、侧栏 actionable 与 revision', () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const full = 'x'.repeat(5000);
  human.open({ ...base, approvalId: 'a', sessionId: 's1', binding: { ...base.binding, arguments: { command: full } }, t0Mono: clock.mono(), timeoutMs: 3000, timeoutFrom: 'handoff' });
  const rev0 = human.revision;
  const card = human.pendingState('s1').entries[0];
  assert.equal(card.deadlineKind, null, 'handoff 模式审查期间没有人工截止');
  assert.equal(card.remainingMs, undefined);
  assert.equal(card.answerable, true);
  assert.ok(Buffer.byteLength(card.command, 'utf8') <= 2049 && card.command.endsWith('…'));
  assert.equal(card.commandDigest, commandDigestOf(full), '摘要标识取自完整文本');
  assert.equal(card.commandBytes, 5000, '字节数是完整文本的 UTF-8 字节数');
  assert.equal(human.pendingSessions(['s1', 's2', 3]).entries.map((entry) => entry.actionable).join(','), 'true,false');
  human.answer({ sessionId: 's1', approvalId: 'a', outcome: 'allowed-once' });
  assert.ok(human.revision > rev0);
  assert.equal(human.pendingState('s1').entries.length, 0, '结算后卡片从下一次轮询投影移除');
  // 动作文本来源按工具：shell 类取顶层 command／cmd，run_code 只取 code 程序体。
  assert.equal(commandTextOf({ cmd: 'dir' }), 'dir');
  assert.equal(commandTextOf(['a']), '');
  assert.equal(commandTextOf({ command: 'Get-ChildItem' }), 'Get-ChildItem');
  assert.equal(commandTextOf({ command: 'Get-ChildItem' }, 'run_code'), '', 'run_code 不把 command 冒充程序体');
  assert.equal(commandTextOf({ code: 'console.log(1)' }, 'run_code'), 'console.log(1)');
  assert.equal(commandTextOf({ path: 'README.md' }, 'read_file'), '', '无 command/cmd/code 无可展示文本');
  assert.equal(human.pendingCommand('s1', 'missing').status, 'not-found', '未知审批取全文返回 not-found');
  human.stopAll('plugin-stopped');
  assert.equal(clock.pending(), 0, '停止后宽限期计时器一并释放');
});

test('pendingCommand：未结算返回完整动作与摘要；只服务同一会话；无文本返回 not-found', () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const full = `${'pwsh -File long-step.ps1 --target workspace\n'.repeat(80)}done`;
  human.open({ ...base, approvalId: 'long', binding: { ...base.binding, arguments: { command: full } }, t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff' });
  human.open({ ...base, approvalId: 'code', binding: { ...base.binding, toolName: 'run_code', arguments: { code: 'const x = 1;' } }, t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff' });
  human.open({ ...base, approvalId: 'notext', binding: { ...base.binding, toolName: 'read_file', arguments: {} }, t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff' });
  const card = human.pendingState('s1').entries.find((entry) => entry.approvalId === 'long');
  assert.ok(card.command.length > 0 && card.command.endsWith('…'), '轮询只带截断预览');
  assert.ok(card.commandBytes > Buffer.byteLength(card.command, 'utf8'), '预览字节数小于完整文本');
  const result = human.pendingCommand('s1', 'long');
  assert.equal(result.status, 'ok');
  assert.equal(result.command, full, '取全文返回完整动作文本，不返回预览');
  assert.equal(result.commandDigest, card.commandDigest, '全文摘要与轮询标识一致');
  assert.equal(result.commandBytes, Buffer.byteLength(full, 'utf8'));
  assert.equal(human.pendingCommand('s1', 'code').command, 'const x = 1;', 'run_code 取 code 程序体');
  assert.equal(human.pendingCommand('s1', 'notext').status, 'not-found', '参数无可展示文本不返回空串冒充全文');
  assert.equal(human.pendingCommand('s1', 'notext').reason, 'no-command-text');
  assert.equal(human.pendingCommand('other', 'long').status, 'not-found', '其他会话不能取全文');
  assert.equal(human.pendingCommand('s1', 'unknown').status, 'not-found', '未知审批返回 not-found');
  assert.equal(human.pendingCommand('', 'long').status, 'not-found');
  assert.equal(human.pendingCommand('s1', '').status, 'not-found');
  assert.equal(human.pendingState('s1').entries.find((entry) => entry.approvalId === 'notext').commandDigest, null, '无文本没有摘要标识（客户端不显示展开）');
  human.stopAll('plugin-stopped');
});

test('ISS-653：动作种类与参数摘要——run_code 只取 code，正文键不默认显示，值原样显示且长度按码点', () => {
  assert.deepEqual(actionTextOf({ command: 'ls' }, 'pwsh'), { kind: 'command', text: 'ls', summary: '' });
  assert.deepEqual(actionTextOf({ command: 'echo', code: 'print(1)' }, 'run_code'), { kind: 'program', text: 'print(1)', summary: '' });
  assert.deepEqual(actionTextOf({ command: 'echo' }, 'run_code'), { kind: 'none', text: '', summary: '' }, 'run_code 不回退到同名 command');
  const args = { path: 'a.txt', content: 'short secret', count: 2 };
  const argument = actionTextOf(args, 'read_file');
  assert.equal(argument.kind, 'arguments');
  assert.match(argument.summary, /^path="a\.txt"$/mu);
  assert.equal(argument.summary.includes('content'), false, '正文键即使很短也不进入默认摘要');
  assert.equal(argument.summary.includes('secret'), false);
  assert.equal(argument.summary.includes('count=2'), true);
  assert.equal(argument.text.includes('short secret'), true, '全文仍可展开');
  assert.deepEqual(actionTextOf({}, 'read_file'), { kind: 'none', text: '', summary: '' });
  const array = actionTextOf(['a', 'b'], 'pwsh');
  assert.equal(array.kind, 'arguments');
  assert.equal(array.summary, '', '数组根没有摘要，只有全文');
  assert.deepEqual(actionTextOf({ raw: 'not json' }, 'read_file', { unparsed: true }), { kind: 'arguments', text: 'not json', summary: '' });
  // design §10.4：字符串值原样显示，不转义反斜杠、引号或 `=`，换行也按真实字符显示。
  assert.equal(actionSummaryOf({ note: 'a=b\nc' }), 'note="a=b\n    c"', '值里的换行原样保留，续行缩进 4 个空格');
  assert.equal(actionSummaryOf({ path: 'C:\\probe\\sample' }), 'path="C:\\probe\\sample"', 'Windows 路径按单反斜杠原样显示');
  assert.equal(actionSummaryOf({ q: 'say "hi"' }), 'q="say "hi""', '引号不转义');
  assert.equal(actionSummaryOf({ tab: 'a\tb' }), 'tab="a\tb"', '制表符按真实字符显示');
  const atLimit = 'x'.repeat(200);
  const overLimit = 'x'.repeat(201);
  assert.match(actionSummaryOf({ atLimit }), /atLimit=/u);
  assert.equal(actionSummaryOf({ overLimit }).includes('overLimit'), false, '201 码点不进入摘要');
  const astral = '😀'.repeat(200);
  assert.match(actionSummaryOf({ astral }), /astral=/u, '按码点而不是 UTF-16 单元计数');
  assert.equal(actionSummaryOf({ content: '短正文' }), '', '只有被排除的键时摘要为空');
  const reason = 'escaped reason';
  assert.equal(actionSummaryOf({ justification: reason }, reason), '', '与申请理由相同的值不重复显示');
});

test('ISS-700：操作参数摘要按原样显示值——续行缩进、单值 4 行与摘要 8 行上限、512 字节、对象数组与不可显示字符不进入（design §10.4）', () => {
  // 单值至多 4 个显示行：第 4 行末尾加省略号，不补收尾引号；其后的键照常加入。
  const four = actionSummaryOf({ note: '1\n2\n3\n4\n5\n6', path: 'C:\\a' });
  assert.equal(four, 'note="1\n    2\n    3\n    4…\npath="C:\\a"', '单值在第 4 行截断并加省略号（丢掉收尾引号），后面的键仍可见');
  // 摘要 8 行按显示后的文本行计：加到会超出的项只保留放得下的整行并在最后一行加省略号，其后键不再加入。
  // 4 行项 + 4 行项正好占满 8 行，此时两项各自若超出 4 行已被单值限长截断；第三项连一行都放不下时跳过。
  const eight = actionSummaryOf({ a: '1\n2\n3\n4', b: '5\n6\n7\n8', c: 'x' });
  assert.equal(eight, 'a="1\n    2\n    3\n    4"\nb="5\n    6\n    7\n    8"', '两项各 4 行占满 8 行，第三项跳过');
  const nine = actionSummaryOf({ a: '1\n2\n3\n4\n5', b: 'x' });
  assert.equal(nine, 'a="1\n    2\n    3\n    4…\nb="x"', '单值被截到 4 行后预算未满，后面的键加入');
  // 预算被前面的项占去一部分时的截断：放不下的这一项只保留放得下的整行，省略号加在最后一个保留行末尾
  // （与字节截断同一个省略号，不单独占一行），丢掉收尾引号；其后的键都不再加入。数值项首行带 `key=`。
  const midStop = actionSummaryOf({ a: '1\n2\n3\n4', b: 'x', c: 'y', d: 'z' });
  assert.equal(midStop, 'a="1\n    2\n    3\n    4"\nb="x"\nc="y"\nd="z"', '8 行预算内的各项依次加入');
  const oneLeft = actionSummaryOf({ a: '1\n2\n3\n4', b: 'x', c: 'y', d: 'z', e: 'w' });
  assert.equal(oneLeft.split('\n').length, 8, '八行占满预算');
  assert.equal(oneLeft, 'a="1\n    2\n    3\n    4"\nb="x"\nc="y"\nd="z"\ne="w"', '八行预算内依次加入至第八行');
  assert.equal(oneLeft.endsWith('\n'), false, '没有只有省略号的行');
  // 首行带 `1=` 前缀、单行的字符串项占满 8 行后再加一项：放不下就跳过且不带省略号行。
  const full8 = actionSummaryOf({ a: '1', b: '2', c: '3', d: '4', e: '5', f: '6', g: '7', h: '8', i: '9' });
  assert.equal(full8.split('\n').length, 8, '八项占满 8 行，第九项跳过');
  assert.equal(full8.includes('i='), false, '第九项不再加入');
  assert.equal(full8.endsWith('…'), false, '完整显示不追加省略号');
  // 剩下的行放不下这一项：保留放得下的整行并按显示行截断。a 项 4 行 + b 项 4 行正好 8 行；
  // 再加一项 c 时连第一行都放不下，直接跳过，不留只有省略号的行，其后的键不再加入。
  const partialItem = actionSummaryOf({ a: '1\n2\n3\n4', b: '5\n6\n7\n8', c: '9', d: '10' });
  assert.equal(partialItem.split('\n').length, 8, '两项 4 行正好 8 行');
  assert.equal(partialItem.includes('c='), false, '放不下首行的项直接跳过');
  // a 为 3 行、b 为 4 行（占 7 行）时 b 完整显示（4 行放得下），c 只剩 1 行放得下。
  const one = actionSummaryOf({ a: '1\n2\n3', b: '4\n5\n6\n7', c: 'x' });
  assert.equal(one, 'a="1\n    2\n    3"\nb="4\n    5\n    6\n    7"\nc="x"', '预算内的项完整加入');
  // 前 6 行已满（6 个单行项）时，g 一项 2 行值正好占满第 7、8 行并完整显示收尾引号。
  const clippedItem = actionSummaryOf({ a: '1', b: '2', c: '3', d: '4', e: '5', f: '6', g: 'x\ny', h: 'z' });
  const clippedLines = clippedItem.split('\n');
  assert.equal(clippedLines.length, 8, '摘要至多 8 个显示行');
  assert.equal(clippedLines[6], 'g="x', '第 7 行是 g 的首行');
  assert.equal(clippedLines[7], '    y"', '第 8 行是 g 的续行并补收尾引号（完整显示）');
  assert.equal(clippedItem.includes('h="z"'), false, '其后键不再加入');
  // 前 6 行已满时，g 一项 3 行值：第 7 行放得下首行、第 8 行放得下续行，第三行放不下 → 保留前两行的整行，
  // 省略号加在第 8 行末尾，丢掉收尾引号；其后的键不再加入。
  const cutItem = actionSummaryOf({ a: '1', b: '2', c: '3', d: '4', e: '5', f: 'z', g: 'x\ny\nw', h: 'z' });
  const cutLines = cutItem.split('\n');
  assert.equal(cutLines.length, 8, '摘要至多 8 个显示行');
  assert.equal(cutLines[6], 'g="x', '第 7 行是 g 的首行');
  assert.equal(cutLines[7], '    y…', '第 8 行是 g 的续行并加省略号，保留行带收尾引号则换掉');
  assert.equal(cutLines[7].endsWith('"'), false, '截断落在值中间时丢掉收尾引号，不补造');
  assert.equal(cutItem.includes('h="z"'), false, '其后键不再加入');
  // 前 7 行已满时，新项连首行都放不下：直接跳过，不留只有省略号的行，其后键不再加入。
  const noRoom = actionSummaryOf({ a: '1', b: '2', c: '3', d: '4', e: '5', f: '6', g: '7', h: '8', i: 'x\ny', j: 'z' });
  assert.equal(noRoom.split('\n').length, 8, '摘要保持 8 行');
  assert.equal(noRoom.includes('i='), false, '放不下首行的项不出现省略号行');
  assert.equal(noRoom.includes('j='), false, '其后键不再加入');
  // 单值已超过 4 行被截到 4 行（末尾省略号，丢掉收尾引号）；其后续行不再有。
  const cut4 = actionSummaryOf({ g: 'x\ny\nz\nw\nv' });
  assert.equal(cut4, 'g="x\n    y\n    z\n    w…', '单值截到 4 行并以省略号收尾，丢掉收尾引号');
  // 未截断字符串项完整保留收尾引号；数字项不加引号。
  assert.equal(actionSummaryOf({ a: 'x' }), 'a="x"');
  assert.equal(actionSummaryOf({ a: 3 }), 'a=3');
  // 单值刚好 4 行且没有超出：保留收尾引号。
  const exactly = actionSummaryOf({ a: '1\n2\n3\n4' });
  assert.equal(exactly, 'a="1\n    2\n    3\n    4"', '恰好 4 行时完整显示并补收尾引号');
  // CRLF 算一行；CR 单独也算一行；续行缩进 4 个空格（显示行按 LF、CR 切分，CRLF 作为一次切分，
  // 值里的换行分隔符按真实字符保留，不换成别的字符）。
  assert.equal(actionSummaryOf({ note: 'a\r\nb' }), 'note="a\r\n    b"', 'CRLF 算一行并保留原分隔符（续行缩进 4 个空格）');
  assert.equal(actionSummaryOf({ note: 'a\rb' }), 'note="a\r    b"', 'CR 算一行并保留，续行缩进');
  assert.equal(actionSummaryOf({ note: 'a\r\nb\r\nc' }).split(/\r\n|\r|\n/u).length, 3, '两个 CRLF 值占 3 个显示行');
  assert.equal(actionSummaryOf({ a: '1\r\n2\r\n3\r\n4', b: 'x' }), 'a="1\r\n    2\r\n    3\r\n    4"\nb="x"', 'CRLF 值按 4 个显示行完整显示，后续键仍加入');
  // 512 字节按最终文本的 UTF-8 字节数：超出时退到完整 UTF-8 边界再加 “…”（省略号本身占 3 字节）。
  const chinese = '中'.repeat(170); // 510 字节，在 200 码点以内
  const clip = actionSummaryOf({ k: chinese });
  assert.ok(Buffer.byteLength(clip, 'utf8') <= 512, '摘要总字节不超过 512');
  assert.ok(clip.endsWith('…'), '超出字节预算时以省略号收尾');
  assert.equal(Buffer.byteLength(clip, 'utf8'), 510, '截到完整字符边界：k=" + 166 个汉字 + …');
  assert.equal(clip.split('\n')[0].length, 172, '不含收尾引号：k=" + 166 个汉字 + …');
  // 对象与数组不进入摘要；展开后的全文里可见（actionTextOf 返回全文）。
  const withObject = actionTextOf({ path: 'x', meta: { a: 1 }, list: [1, 2], flag: false, nothing: null, num: 12 }, 'read_file');
  assert.equal(withObject.summary, 'path="x"\nflag=false\nnothing=null\nnum=12', '对象、数组不进入摘要；数字、布尔与 null 按原值写');
  assert.equal(withObject.text.includes('meta'), true, '对象在展开后的全文里');
  // 其他控制字符、DEL、0x80–0x9F 控制字符（含 U+0085）与 U+2028/U+2029 的字符串值不进入摘要。
  for (const bad of ['a\u0001b', 'a\u0007b', 'a\u001bb', 'a\u007fb', 'a\u0085b', 'a\u2028b', 'a\u2029b']) {
    assert.equal(actionSummaryOf({ a: bad, b: 'x' }), 'b="x"', `不可显示字符不进入摘要：${JSON.stringify(bad)}`);
  }
  assert.equal(actionSummaryOf({ 'k=v': 'x' }), 'k=v="x"', '键名原样');
  // 让 8 行预算落在第二项的中间，且截断处是续行：首项 6 行，第二项多行 → 只保留第 7、8 行的整行，
  // 省略号加在第 8 行末尾，收尾引号丢掉。
  const sixThenMore = actionSummaryOf({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 'x\ny\nz' });
  const sixLines = sixThenMore.split('\n');
  assert.equal(sixLines.length, 8, '摘要至多 8 个显示行');
  assert.equal(sixLines[6], 'g="x', '第 7 行放 g 的首行');
  assert.equal(sixLines[7], '    y…', '第 8 行是续行并加省略号，收尾引号丢掉');
  assert.equal(sixThenMore.includes('g="x"'), false, '截断落在值中间时丢掉收尾引号，不补造');
  // 显式 trailing 的多行：续行缩进对第二行起每一行都生效。
  assert.equal(actionSummaryOf({ note: 'l1\nl2\nl3' }), 'note="l1\n    l2\n    l3"');
});

test('pendingCommand：结算后 30 秒宽限期内可取，之后 not-found 并回收保留项', () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const full = `Remove-Item -Recurse -Force ${'x'.repeat(3000)}`;
  human.open({ ...base, approvalId: 'grace', binding: { ...base.binding, arguments: { command: full } }, t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff' });
  assert.equal(human.answer({ sessionId: 's1', approvalId: 'grace', outcome: 'rejected' }).status, 'answered');
  assert.equal(human.pendingState('s1').entries.length, 0, '结算后卡片不再出现在轮询投影');
  clock.advance(10_000);
  const within = human.pendingCommand('s1', 'grace');
  assert.equal(within.status, 'ok', '结算后 10 秒仍在宽限期内');
  assert.equal(within.command, full, '宽限期取全文仍是完整文本');
  assert.equal(within.commandDigest, commandDigestOf(full));
  assert.equal(human.pendingCommand('other', 'grace').status, 'not-found', '宽限期不扩大接收方会话');
  clock.advance(COMMAND_GRACE_MS);
  assert.equal(human.pendingCommand('s1', 'grace').status, 'not-found', '超过 30 秒宽限期返回 not-found');
  assert.equal(human.pendingCommand('s1', 'grace').reason, 'not-found');
  assert.equal(clock.pending(), 0, '到期后宽限期计时器已释放');
  human.stopAll('plugin-stopped');
  assert.equal(clock.pending(), 0);
});

// ── 自旧 lib/human-channel.js 迁入、仍保护用户结果的反例（ISS-526、ISS-586）──────────

/**
 * 只借 fakeClock 的计时器而不推进它：单调时钟与墙钟分别注入，用来核对截止只按单调时钟判定。
 * @returns {{clock: object, mono: () => number, setMono: (ms: number) => void, wall: () => number, setWall: (ms: number) => void}}
 */
const splitClock = () => {
  const clock = fakeClock();
  let mono = clock.mono();
  let wall = clock.now();
  return { clock, mono: () => mono, setMono: (ms) => { mono = ms; }, wall: () => wall, setWall: (ms) => { wall = ms; } };
};

test('墙钟回拨不恢复作答资格：单调时钟已过人工截止后，答复仍为迟到、不兑现；截止前的答复不受墙钟回拨影响', async () => {
  const sc = splitClock();
  const human = createHumanChannel({ now: sc.mono, wallNow: sc.wall, setTimeout: sc.clock.setTimeout, clearTimeout: sc.clock.clearTimeout });
  // 转人工：人工剩余按单调截止计算。
  const h1 = human.handoff({ ...base, approvalId: 'late-1', t0Mono: sc.mono(), timeoutMs: 1000, timeoutFrom: 'handoff', cause: 'deny' });
  sc.setMono(sc.mono() + 1001); // 单调已过截止，计时器尚未触发
  sc.setWall(sc.wall() - 86_400_000); // 系统墙钟回拨一天
  let card = human.pendingState('s1').entries[0];
  assert.equal(card.answerable, false, '墙钟回拨不恢复作答资格');
  assert.equal(card.remainingMs, 0, '单调剩余为零');
  assert.equal((await human.answer({ sessionId: 's1', approvalId: 'late-1', outcome: 'allowed-once', receivedAtMono: sc.mono() })).late, true, '迟到答复无效');
  sc.setWall(sc.wall() + 86_400_000 + 10); // 墙钟拨回原值附近仍不改变结论
  assert.equal((await human.answer({ sessionId: 's1', approvalId: 'late-1', outcome: 'rejected', receivedAtMono: sc.mono() })).status, 'no-pending');
  // 对照：截止前墙钟回拨不影响兑现。
  const h2 = human.handoff({ ...base, approvalId: 'ok-1', t0Mono: sc.mono(), timeoutMs: 1000, timeoutFrom: 'handoff', cause: 'deny' });
  sc.setMono(sc.mono() + 400);
  sc.setWall(sc.wall() - 3_600_000);
  assert.equal(human.pendingState('s1').entries.find((entry) => entry.approvalId === 'ok-1').answerable, true);
  assert.equal((await human.answer({ sessionId: 's1', approvalId: 'ok-1', outcome: 'allowed-once', receivedAtMono: sc.mono() })).status, 'answered', '截止前照常兑现');
  assert.equal((await h2.result).kind, 'human-allow');
  human.stopAll('plugin-stopped');
  void h1;
});

test('截止毫秒包含在内：接收时刻恰等于人工截止仍可作答并兑现，越过 1ms 才无效', async () => {
  const sc = splitClock();
  const human = createHumanChannel({ now: sc.mono, wallNow: sc.wall, setTimeout: sc.clock.setTimeout, clearTimeout: sc.clock.clearTimeout });
  const deadline = sc.mono() + 1000;
  const before = human.handoff({ ...base, approvalId: 'edge-0', t0Mono: sc.mono(), timeoutMs: 1000, timeoutFrom: 'handoff', cause: 'deny' });
  sc.setMono(deadline - 1);
  const card = human.pendingState('s1').entries[0];
  assert.equal(card.answerable, true, '截止前 1ms 可作答');
  assert.equal(card.remainingMs, 1);
  assert.equal((await human.answer({ sessionId: 's1', approvalId: 'edge-0', outcome: 'allowed-once', receivedAtMono: sc.mono() })).status, 'answered');
  assert.equal((await before.result).kind, 'human-allow');
  // 恰等于截止：第二张卡片从「此刻」起算，接收时刻恰等于它的截止仍有效（拒绝口径为「接收时刻 > 截止」）。
  sc.setMono(deadline);
  const exactDeadline = deadline + 1000;
  const exact = human.handoff({ ...base, approvalId: 'edge-1', timeoutMs: 1000, timeoutFrom: 'handoff', cause: 'deny' });
  assert.equal(human.pendingState('s1').entries[0].remainingMs, 1000);
  assert.equal((await human.answer({ sessionId: 's1', approvalId: 'edge-1', outcome: 'rejected', receivedAtMono: exactDeadline })).status, 'answered', '恰等于截止照常兑现');
  assert.equal((await exact.result).kind, 'human-deny');
  // 越过截止 1ms 到达：无效。
  human.handoff({ ...base, approvalId: 'edge-2', timeoutMs: 1000, timeoutFrom: 'handoff', cause: 'deny' });
  const late = await human.answer({ sessionId: 's1', approvalId: 'edge-2', outcome: 'allowed-once', receivedAtMono: exactDeadline + 1001 });
  assert.equal(late.status, 'no-pending');
  assert.equal(late.late, true, '越过截止毫秒的到达无效');
  assert.equal(human.stats().answered, 2);
  assert.equal(human.stats().late, 1);
  human.stopAll('plugin-stopped');
});

test('单调时钟不可用时 fail-closed：登记立即超时、不显示可答卡片；中途不可读时卡片不可答、剩余按 0、作答 no-pending', async () => {
  const clock = fakeClock();
  const noClock = createHumanChannel({ now: () => { throw new Error('monotonic unavailable'); }, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  assert.equal(noClock.open({ ...base, timeoutMs: 5000 }).kind, 'timeout', '时钟不可读：登记即超时');
  assert.equal(noClock.pendingState('s1').entries.length, 0, '不显示可答卡片');
  const h = noClock.handoff({ ...base, approvalId: 'afm-2', timeoutMs: 5000, timeoutFrom: 'handoff', cause: 'error' });
  assert.equal(h.opened, false);
  assert.equal((await h.result).kind, 'timeout');
  assert.equal(noClock.stats().timedOut, 2);
  // 时钟中途不可读：已登记的卡片不得把过期当有效，也不报告可答。
  const sc = splitClock();
  let broken = false;
  const human = createHumanChannel({ now: () => { if (broken) throw new Error('monotonic unavailable'); return sc.mono(); }, wallNow: sc.wall, setTimeout: sc.clock.setTimeout, clearTimeout: sc.clock.clearTimeout });
  const opened = human.handoff({ ...base, t0Mono: sc.mono(), timeoutMs: 5000, timeoutFrom: 'handoff', cause: 'deny' });
  assert.equal(opened.opened, true);
  broken = true;
  const card = human.pendingState('s1').entries[0];
  assert.equal(card.answerable, false, '时钟不可读不报告可答');
  assert.equal(card.remainingMs, 0, '时钟不可读按已到截止呈现');
  assert.equal((await human.answer({ sessionId: 's1', approvalId: 'afm-1', outcome: 'allowed-once' })).status, 'no-pending', '时钟不可读时拒绝作答');
  human.stopAll('plugin-stopped');
});

// ISS-608／ISS-606 客户端字段契约：卡片带结构化模型结论与本次故障定位事实；没有事实时为 null，不补造。
test('转人工卡片：limit／conclusion／failureCode 原样给出，缺失态都不补造', () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const conclusion = {
    risk: 'high',
    authorization: 'low',
    rationale: 'writes production configuration',
    riskSource: 'model',
    authorizationSource: 'model',
    policyLoaded: true,
  };
  const limit = {
    category: 'review-failed',
    field: 'reviewer.timeoutMs',
    adjustable: 'plugin',
    value: 180000,
    unit: 'ms',
    source: 'unknown',
    usage: null,
    usageUnit: null,
    missing: ['usage'],
  };
  human.handoff({ ...base, approvalId: 'with-facts', t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff', cause: 'deny', reason: '拒绝', conclusion, limit, failureCode: 'review-failed' });
  const withFacts = human.pendingState('s1').entries.find((entry) => entry.approvalId === 'with-facts');
  assert.deepEqual(withFacts.conclusion, conclusion, '卡片带模型实报风险／授权／理由与来源');
  assert.deepEqual(withFacts.limit, limit, '卡片带本次真实字段、当时上限（含单位）、用量与缺失项');
  assert.equal(withFacts.limit.source, 'unknown', '服务端无法区分用户层时来源如实为 unknown');
  assert.equal(withFacts.failureCode, 'review-failed', '端口故障码与记录详情同源同值');
  // 审查期间已登记的卡片在转人工时补上同一批事实，不因先 open 过而丢失。
  human.open({ ...base, approvalId: 'opened-first', t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'request' });
  human.handoff({ ...base, approvalId: 'opened-first', t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff', cause: 'error', limit, conclusion, failureCode: 'review-failed' });
  const updated = human.pendingState('s1').entries.find((entry) => entry.approvalId === 'opened-first');
  assert.deepEqual(updated.limit, limit, '已在审查阶段登记的卡片转人工后仍有故障定位事实');
  assert.deepEqual(updated.conclusion, conclusion, '已在审查阶段登记的卡片转人工后仍有结构化结论');
  assert.equal(updated.failureCode, 'review-failed', '已在审查阶段登记的卡片转人工后仍有故障码');
  human.handoff({ ...base, approvalId: 'without-facts', t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff', cause: 'error' });
  const withoutFacts = human.pendingState('s1').entries.find((entry) => entry.approvalId === 'without-facts');
  assert.equal(withoutFacts.conclusion, null, '没有模型结论时不补造等级');
  assert.equal(withoutFacts.limit, null, '没有可定位故障时不补造字段');
  assert.equal(Object.hasOwn(withoutFacts, 'failureCode'), false, '没有故障码时不带该字段，不补空串');
  human.stopAll('plugin-stopped');
});

test('转人工卡片：复核缺项 unverifiedFact／continueFrom 随 conclusion 给出，未知来源不夸大', () => {
  const clock = fakeClock();
  const human = createHumanChannel({ now: clock.mono, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const conclusion = {
    risk: undefined,
    authorization: undefined,
    riskSource: 'not-provided',
    authorizationSource: 'not-provided',
    unverifiedFact: [
      { role: 'session-material', kind: 'source-unreadable', sourceRole: 'parent', sessionId: 's0', detail: 'EACCES' },
      { role: 'pending-input', kind: 'pending-input-unreadable', sourceRole: 'unknown-role', sessionId: 's1' },
    ],
    continueFrom: [{ sessionId: 's0', sourceRole: 'parent', fromSeq: 7, toSeq: 9 }],
  };
  human.handoff({ ...base, approvalId: 'gap', t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff', cause: 'error', reason: '缺事实', conclusion, failureCode: 'recheck-incomplete' });
  const card = human.pendingState('s1').entries.find((entry) => entry.approvalId === 'gap');
  assert.deepEqual(card.conclusion.unverifiedFact, conclusion.unverifiedFact, '缺事实按端口结构化项原样给出');
  assert.deepEqual(card.conclusion.continueFrom, conclusion.continueFrom, '续核位置按端口结构化项原样给出');
  assert.equal(card.failureCode, 'recheck-incomplete');
  assert.equal(card.conclusion.risk, undefined, '没有模型等级时不补造风险');
  // 没有缺项时不带这两个键，客户端不补造「仍需核对」行。
  human.handoff({ ...base, approvalId: 'no-gap', t0Mono: clock.mono(), timeoutMs: 10000, timeoutFrom: 'handoff', cause: 'deny', reason: '拒绝', conclusion: { risk: 'high', riskSource: 'model' } });
  const quiet = human.pendingState('s1').entries.find((entry) => entry.approvalId === 'no-gap');
  assert.equal(Object.hasOwn(quiet.conclusion, 'unverifiedFact'), false);
  assert.equal(Object.hasOwn(quiet.conclusion, 'continueFrom'), false);
  human.stopAll('plugin-stopped');
});

test('运行时投影：复核缺项与端口故障码进入待答卡片，无缺项不带字段', async (t) => {
  const gap = {
    unverifiedFact: [{ role: 'session-material', kind: 'source-unreadable', sourceRole: 'parent', sessionId: 's0', detail: 'EACCES' }],
    continueFrom: [{ sessionId: 's0', sourceRole: 'parent', fromSeq: 7, toSeq: 9 }],
  };
  const env = harness({
    config: { fallback: 'ask', human: { timeoutMs: 10000, timeoutFrom: 'handoff' } },
    review: async (binding, ctx) => {
      ctx?.onStage?.('reviewing');
      return { kind: 'failure', failureCategory: 'review-failed', reason: '缺事实', failureCode: 'recheck-incomplete', stage: 'reviewing', ...gap };
    },
  });
  t.after(async () => {
    await env.runtime.stop();
    env.cleanup();
  });
  const pending = env.request('s1', 'c-gap');
  await waitFor(() => env.runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '缺事实转人工卡片出现');
  const card = env.runtime.pendingState('s1').entries[0];
  assert.deepEqual(card.conclusion.unverifiedFact, gap.unverifiedFact, '运行时把 verdict.unverifiedFact 投影进 conclusion');
  assert.deepEqual(card.conclusion.continueFrom, gap.continueFrom, '运行时把 verdict.continueFrom 投影进 conclusion');
  assert.equal(card.failureCode, 'recheck-incomplete', '运行时把 verdict.failureCode 投影进 pending entry');
  env.runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected' });
  await pending;

  // 对照：没有缺项与故障码时不带字段，不补造空数组或空串。
  const quietEnv = harness({ config: { fallback: 'ask', human: { timeoutMs: 10000, timeoutFrom: 'handoff' } }, review: async (binding, ctx) => { ctx?.onStage?.('reviewing'); return { kind: 'model-deny', reason: '拒绝', risk: 'high', riskSource: 'model', denyCause: 'risk' }; } });
  t.after(async () => {
    await quietEnv.runtime.stop();
    quietEnv.cleanup();
  });
  const quietPending = quietEnv.request('s1', 'c-quiet');
  await waitFor(() => quietEnv.runtime.pendingState('s1').entries.some((entry) => entry.state === 'waiting-human'), '模型拒绝转人工卡片出现');
  const quietCard = quietEnv.runtime.pendingState('s1').entries[0];
  assert.equal(Object.hasOwn(quietCard.conclusion, 'unverifiedFact'), false);
  assert.equal(Object.hasOwn(quietCard.conclusion, 'continueFrom'), false);
  assert.equal(Object.hasOwn(quietCard, 'failureCode'), false);
  quietEnv.runtime.answerPending({ sessionId: 's1', approvalId: quietCard.approvalId, outcome: 'rejected' });
  await quietPending;
});

test('队列不设长度上限；排队等待固定上限 180 秒，到点按 queue-timeout 转人工并保留真实原因与 limit 事实', async (t) => {
  const clock = fakeClock();
  const sessions = ['s1', 's2', 's3'];
  const presets = new Map(sessions.map((id) => [id, 'auto-approve']));
  const review = blockingReview();
  const env = harness({
    clock,
    sessions,
    presets,
    config: { fallback: 'ask', reviewer: { timeoutMs: 600000 }, human: { timeoutMs: 10000 }, concurrency: { max: 1 } },
    review: review.review,
  });
  t.after(async () => {
    review.resolve({ kind: 'model-allow', modelOutcome: 'allow' });
    await env.runtime.stop();
    env.cleanup();
  });
  // ① 无长度上限：执行位占满后，第二、第三条都进入等待队列（不出现 queue-full 拒绝）。
  const hold = env.request('s1', 'c-hold');
  await waitFor(() => review.started.count === 1, '第一个审查占住执行位');
  const q2 = env.request('s2', 'c-queue-1');
  const q3 = env.request('s3', 'c-queue-2');
  await waitFor(() => env.runtime.pendingState('s2').entries.some((entry) => entry.stage === 'queued'), '第二条请求进入排队');
  await waitFor(() => env.runtime.pendingState('s3').entries.some((entry) => entry.stage === 'queued'), '第三条请求进入排队');
  assert.equal(env.runtime.stats().scheduler.queued, 2, '队列不设长度上限：两条都在队列中');
  assert.equal(env.runtime.pendingState('s2').entries.some((entry) => entry.state === 'waiting-human'), false, '未到 180 秒不提前转人工');
  const queuedCard = env.runtime.pendingState('s2').entries[0];
  assert.equal(queuedCard.deadlineKind, 'queue', '排队中卡片显示排队倒计时');
  assert.equal(queuedCard.remainingMs, 180000, '排队等待上限固定 180 秒');
  // ② 推动固定 180 秒排队上限：不排队到容量（不释放执行位），两条排队请求都按 queue-timeout 转人工。
  clock.advance(180000);
  await waitFor(() => env.runtime.pendingState('s2').entries.some((entry) => entry.state === 'waiting-human' && entry.cause === 'queue-timeout'), '第二条排队到点转人工');
  await waitFor(() => env.runtime.pendingState('s3').entries.some((entry) => entry.state === 'waiting-human' && entry.cause === 'queue-timeout'), '第三条排队到点转人工');
  const waitCard = env.runtime.pendingState('s2').entries[0];
  assert.equal(waitCard.cause, 'queue-timeout', '排队到点保留 queue-timeout 原因');
  assert.equal(waitCard.limit?.category, 'queue-timeout', '排队到点的 limit 类别为 queue-timeout');
  assert.equal(waitCard.limit?.field, null, '排队等待上限没有可调设置字段');
  assert.equal(waitCard.limit?.adjustable, 'none');
  assert.equal(waitCard.limit?.value, 180000, '上限事实为固定 180000 ms');
  assert.equal(waitCard.limit?.unit, 'ms');
  assert.equal(waitCard.limit?.source, null);
  assert.equal(waitCard.limit?.usage, 180000, '用量为本次实际等待时长');
  assert.ok(env.auditLines.some((line) => /phase=handoff/u.test(line) && /reason="queue-timeout"/u.test(line)), '审计原因写 queue-timeout');
  assert.equal(env.auditLines.some((line) => /queue-full/u.test(line)), false, '不再产生 queue-full 记录或文案');
  env.runtime.answerPending({ sessionId: 's2', approvalId: waitCard.approvalId, outcome: 'rejected' });
  const card3 = env.runtime.pendingState('s3').entries[0];
  env.runtime.answerPending({ sessionId: 's3', approvalId: card3.approvalId, outcome: 'rejected' });
  await Promise.all([q2, q3]);
  review.resolve({ kind: 'model-allow', modelOutcome: 'allow' });
  await hold;
});

test('ISS-639 人工通道：审查中有效答复到达即结算并撤卡，不等审查任务返回；未发起模型调用时审批位按非模型工作保留', async (t) => {
  // 挂起的审查替身：中止后不立即返回，模拟端口仍在等模型流退出。
  let resolveReview;
  const started = { count: 0, aborted: 0 };
  const pendingReview = new Promise((resolve) => { resolveReview = resolve; });
  const review = (binding, ctx) => {
    started.count += 1;
    ctx?.onStage?.('reviewing');
    if (ctx?.signal?.aborted === true) started.aborted += 1;
    else ctx?.signal?.addEventListener?.('abort', () => { started.aborted += 1; }, { once: true });
    return pendingReview;
  };
  const env = harness({ review, records: true });
  t.after(async () => {
    resolveReview({ kind: 'failure', reason: 'aborted' });
    await env.runtime.stop();
    env.cleanup();
  });
  const outcome = env.request('s1', 'c-human-first');
  await waitFor(() => started.count === 1 && env.runtime.pendingState('s1').entries.length === 1, '审查中卡片出现');
  const card = env.runtime.pendingState('s1').entries[0];
  assert.equal(card.answerable, true);
  assert.equal(env.runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'allowed-once', note: '可以', receivedAtMono: Date.now() }).status, 'answered');
  // 结算不等审查任务：任务仍挂起，宿主已收到 allowed-once。
  let settled;
  outcome.then((value) => { settled = value; });
  await waitFor(() => settled !== undefined, '人工先答立即结算');
  assert.equal(settled, 'allowed-once');
  assert.equal(started.aborted, 1, '自动审查已中止');
  assert.equal(env.runtime.pendingState('s1').entries.length, 0, '卡片撤回');
  assert.equal(env.runtime.answerPending({ sessionId: 's1', approvalId: card.approvalId, outcome: 'rejected' }).status, 'no-pending', '结算后点击无效，不重复通知');
  assert.equal(env.sent.length, 0, '人工直接作答不因开关额外通知');
  await waitFor(() => env.runtime.stats().scheduler.running === 1, '审查任务未返回：审批位仍按非模型工作保留');
  const hold = env.runtime.residualStreams().find((entry) => entry.reason === 'other-work');
  assert.ok(hold, '未发起模型调用不记模型流等待，保留原因记 other-work');
  assert.equal(hold.slotReleased, false);
  // 审查任务返回：归还位；迟到的模型结论丢弃，不改判、不重复通知。
  resolveReview({ kind: 'model-deny', risk: 'critical' });
  await waitFor(() => env.runtime.stats().scheduler.running === 0, '任务返回后归还位');
  assert.equal(env.runtime.residualStreams().length, 0);
  assert.equal(env.sent.length, 0, '迟到模型拒绝不发送通知');
  const row = (await env.runtime.traceRecords('s1')).records[0];
  assert.equal(row.finalOutcome, 'allowed-once');
  assert.equal(row.decisionSource, 'human');
  assert.equal(row.modelOutcome, null);
});
