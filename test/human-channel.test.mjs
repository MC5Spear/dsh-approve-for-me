import assert from 'node:assert/strict';
import test from 'node:test';
import { createHumanChannel } from '../lib/human-channel.js';

/** 排空微任务：让 wait 的登记与 answer 的 resolve 生效。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('wait→answer：兑现命中登记，Promise 按人工结果 resolve 并携带兑现同步段记录的到达时刻（design §12.5／人工截止单调仲裁）', async () => {
  const realNow = Date.now;
  let clock = 1_700_000_000_000;
  Date.now = () => clock;
  try {
    const channel = createHumanChannel();
    const waiting = channel.wait('s1', 'a1');
    clock += 25; // 应答到达：此刻即到达时刻
    assert.equal(channel.answer('s1', 'a1', 'allowed-once'), true, '命中等待中的登记');
    clock += 70; // 兑现之后、gate 观测之前时间照常流逝（事件循环受阻或投影跨截止）
    const arrival = await waiting;
    assert.equal(arrival.outcome, 'allowed-once');
    assert.equal(arrival.arrivedAt, 1_700_000_000_025, '到达时刻＝answer 兑现的同步段记录的 Date.now()，不随观测延后');
  } finally {
    Date.now = realNow;
  }
});

test('answer 未命中：不存在或已释放的登记返回 false（迟到应答＝no-pending）', async () => {
  const channel = createHumanChannel();
  assert.equal(channel.answer('s1', 'a1', 'rejected'), false, '从未登记');
  channel.wait('s1', 'a1');
  channel.release('s1', 'a1');
  assert.equal(channel.answer('s1', 'a1', 'rejected'), false, '已释放后再应答不命中');
});

test('同键 wait 二次登记覆盖：旧等待不再可兑现，只兑现最新登记', async () => {
  const channel = createHumanChannel();
  const first = channel.wait('s1', 'a1');
  const second = channel.wait('s1', 'a1');
  assert.equal(channel.answer('s1', 'a1', 'rejected'), true);
  assert.equal((await second).outcome, 'rejected');
  // 旧登记被覆盖后无人再能兑现它：不悬挂观察者之外的语义（gate 每审批恰登记一次，此为防御形状）。
  let settled = false;
  first.then(() => {
    settled = true;
  });
  await tick();
  assert.equal(settled, false, '覆盖后的旧 Promise 不被兑现');
});

test('两级键空间：会话之间互不可见，approvalId 只在所属会话内寻址', async () => {
  const channel = createHumanChannel();
  const s1 = channel.wait('s1', 'a1');
  const s2 = channel.wait('s2', 'a1');
  // 同名 approvalId 分属两会话：兑现 s2 不影响 s1 的等待。
  assert.equal(channel.answer('s2', 'a1', 'rejected'), true);
  assert.equal((await s2).outcome, 'rejected');
  let s1Settled = false;
  s1.then(() => {
    s1Settled = true;
  });
  await tick();
  assert.equal(s1Settled, false, '兑现在 s2 不误伤 s1 的等待');
  assert.equal(channel.answer('s1', 'a1', 'allowed-once'), true);
  assert.equal((await s1).outcome, 'allowed-once');
});

test('release：删除等待中的登记；重复释放与未登记键无副作用；空桶随释放移除', async () => {
  const channel = createHumanChannel();
  channel.wait('s1', 'a1');
  channel.release('s1', 'a1');
  channel.release('s1', 'a1');
  channel.release('missing', 'a1');
  // 释放后同键再登记照常可兑现（桶复用不受残留影响）。
  const again = channel.wait('s1', 'a1');
  assert.equal(channel.answer('s1', 'a1', 'rejected'), true);
  assert.equal((await again).outcome, 'rejected');
});

test('内存态零残留：全部释放后桶清空（由协调域持有、随域存废，design §12.5／§5.1.1）', () => {
  const channel = createHumanChannel();
  channel.wait('s1', 'a1');
  channel.wait('s1', 'a2');
  channel.wait('s2', 'a3');
  channel.release('s1', 'a1');
  channel.release('s1', 'a2');
  channel.release('s2', 'a3');
  assert.equal(channel.answer('s1', 'a1', 'rejected'), false);
  assert.equal(channel.answer('s1', 'a2', 'rejected'), false);
  assert.equal(channel.answer('s2', 'a3', 'rejected'), false);
});

/**
 * 构造可注入单调与墙钟的通道：`mono` 只按显式推进，墙钟可自由回拨。
 * @param {{mono?: number, wall?: number}} [start] - 初始单调毫秒与墙钟毫秒。
 * @returns {{channel: object, advance: (ms: number) => void, setWall: (ms: number) => void, monoNow: () => number, wallNow: () => number}} 通道与控制句柄。
 */
const channelWithClock = (start = {}) => {
  let mono = start.mono ?? 0;
  let wall = start.wall ?? 1_700_000_000_000;
  const channel = createHumanChannel({ now: () => mono, wallNow: () => wall });
  return {
    channel,
    advance: (ms) => { mono += ms; },
    setWall: (ms) => { wall = ms; },
    monoNow: () => mono,
    wallNow: () => wall,
  };
};

test('单调截止：墙钟回拨不会让已过截止的登记重新可作答或兑现（安全阻断回归）', async () => {
  const clock = channelWithClock();
  const deadline = clock.monoNow() + 50;
  const waiting = clock.channel.wait('s1', 'a1', () => ({ mono: deadline, wall: clock.wallNow() + 50 }));
  let settled = false;
  waiting.then(() => { settled = true; });
  clock.advance(51); // 单调已过截止
  clock.setWall(clock.wallNow() - 86_400_000); // 系统墙钟回拨一天
  assert.equal(clock.channel.answer('s1', 'a1', 'allowed-once'), false, '墙钟回拨不恢复作答资格');
  assert.equal(clock.channel.has('s1', 'a1'), false, '过期登记不再报告可作答');
  assert.equal(clock.channel.remainingOf('s1', 'a1'), 0, '剩余单调毫秒为零');
  await tick();
  assert.equal(settled, false, '被拒的迟到答复不兑现等待');
  // 回拨后把墙钟拨回原值附近仍不改变结论。
  clock.setWall(1_700_000_000_000 + 10);
  assert.equal(clock.channel.answer('s1', 'a1', 'rejected'), false, '墙钟前进/回拨都不再接受');
});

test('截止毫秒包含在内：恰等于截止时 has 仍报可作答、remainingOf 为 0、answer 照常兑现；越过 1ms 才拒绝（design §4.3）', async () => {
  const clock = channelWithClock();
  const deadline = clock.monoNow() + 50;
  clock.channel.wait('s1', 'a1', () => ({ mono: deadline }));
  clock.advance(49);
  assert.equal(clock.channel.has('s1', 'a1'), true, '截止前 1ms 可作答');
  assert.equal(clock.channel.remainingOf('s1', 'a1'), 1, '剩余 1ms');
  clock.advance(1); // 恰等于截止
  assert.equal(clock.channel.has('s1', 'a1'), true, '恰等于截止仍报可作答（截止毫秒包含在内）');
  assert.equal(clock.channel.remainingOf('s1', 'a1'), 0, '恰等于截止剩余为 0');
  assert.equal(clock.channel.answer('s1', 'a1', 'allowed-once'), true, '恰等于截止照常兑现');
  assert.equal(clock.channel.has('s1', 'a1'), false, '应答已消费登记');
  // 对照：越过截止 1ms 到达的答复被拒。
  clock.channel.wait('s2', 'a2', () => ({ mono: deadline }));
  clock.advance(1);
  assert.equal(clock.channel.has('s2', 'a2'), false, '越过截止毫秒不再可作答');
  assert.equal(clock.channel.answer('s2', 'a2', 'rejected'), false, '越过截止毫秒的到达无效');
});

test('单调截止：正常截止前与恰等于截止仍成功，单调推进与墙钟无关', async () => {
  const clock = channelWithClock();
  const deadline = clock.monoNow() + 50;
  const before = clock.channel.wait('s1', 'a1', () => ({ mono: deadline }));
  clock.advance(20);
  clock.setWall(clock.wallNow() - 3_600_000); // 墙钟回拨不影响截止前到达
  assert.equal(clock.channel.answer('s1', 'a1', 'allowed-once'), true, '截止前照常兑现');
  assert.equal((await before).outcome, 'allowed-once');
  assert.equal((await before).arrivedAtMono, 20, '兑现值带出单调到达毫秒');
  assert.equal((await before).arrivedAt, 1_700_000_000_000 - 3_600_000, '墙钟只随兑现值带出供显示');
  // 恰等于截止：仍有效（拒绝口径为「到达 > 截止」）。
  clock.setWall(1_700_000_000_000);
  const edge = clock.channel.wait('s2', 'a2', () => ({ mono: deadline }));
  clock.advance(30);
  assert.equal(clock.channel.answer('s2', 'a2', 'rejected'), true, '恰等于截止仍可作答');
  assert.equal(clock.channel.has('s2', 'a2'), false, '应答已消费登记');
  assert.equal((await edge).outcome, 'rejected');
  // 单调注入：推进的是注入时钟，不是真实 Date.now。
  const wallNow = Date.now;
  Date.now = () => 1;
  try {
    const s3Deadline = clock.monoNow() + 1;
    clock.channel.wait('s3', 'a3', () => ({ mono: s3Deadline }));
    clock.advance(2);
    assert.equal(clock.channel.answer('s3', 'a3', 'rejected'), false, '注入的单调时钟越过截止即拒绝');
  } finally {
    Date.now = wallNow;
  }
});

test('单调基准 fail-closed：旧墙钟数字、无 mono 对象、读取器抛错与时钟不可用都不能把过期当有效', async () => {
  const wallDeadline = 1_700_000_000_050;
  const legacyNumber = createHumanChannel({ now: () => 0, wallNow: () => wallDeadline - 1000 });
  legacyNumber.wait('s1', 'a1', wallDeadline);
  assert.equal(legacyNumber.answer('s1', 'a1', 'allowed-once'), false, '裸墙钟截止无法证明单调基准：按已过期拒绝');
  assert.equal(legacyNumber.has('s1', 'a1'), false, '不报告可作答');

  const wallObject = createHumanChannel({ now: () => 0 });
  wallObject.wait('s1', 'a1', () => ({ wall: wallDeadline }));
  assert.equal(wallObject.answer('s1', 'a1', 'rejected'), false, '无 mono 的截止对象 fail-closed');
  assert.equal(wallObject.has('s1', 'a1'), false);

  const throwingReader = createHumanChannel({ now: () => 0 });
  throwingReader.wait('s1', 'a1', () => { throw new Error('deadline read failed'); });
  assert.equal(throwingReader.answer('s1', 'a1', 'rejected'), false, '读取器故障不得放开截止');
  assert.equal(throwingReader.has('s1', 'a1'), false);

  const noClock = createHumanChannel({ now: () => { throw new Error('monotonic unavailable'); } });
  noClock.wait('s1', 'a1', () => ({ mono: 10 }));
  assert.equal(noClock.answer('s1', 'a1', 'allowed-once'), false, '单调时钟不可用时拒绝作答');
  assert.equal(noClock.has('s1', 'a1'), false, '单调时钟不可用时不报告可作答');
  assert.equal(noClock.remainingOf('s1', 'a1'), 0, '单调时钟不可用时剩余按已到截止呈现');
});

test('数字形截止（旧墙钟约定）同样 fail-closed：不能当作单调毫秒接受', async () => {
  const channel = createHumanChannel({ now: () => 10, wallNow: () => 1_700_000_000_000 });
  const waiting = channel.wait('s1', 'a1', 20);
  assert.equal(channel.answer('s1', 'a1', 'allowed-once'), false);
  let settled = false;
  waiting.then(() => { settled = true; });
  await tick();
  assert.equal(settled, false, '被拒的等待不兑现');
});

test('无人工截止（审查中抢答期）照常兑现；remainingOf 无截止时缺省', async () => {
  const clock = channelWithClock();
  const open = clock.channel.wait('s1', 'a1', () => Number.NaN);
  assert.equal(clock.channel.remainingOf('s1', 'a1'), undefined, '无人工截止不报剩余');
  clock.advance(10_000);
  assert.equal(clock.channel.answer('s1', 'a1', 'allowed-once'), true, '无人工截止时不受限');
  assert.equal((await open).outcome, 'allowed-once');
});
