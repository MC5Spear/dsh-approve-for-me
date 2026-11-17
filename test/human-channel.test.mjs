import assert from 'node:assert/strict';
import test from 'node:test';
import { createHumanChannel } from '../lib/human-channel.js';

/** 排空微任务：让 wait 的登记与 answer 的 resolve 生效。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('wait→answer：兑现命中登记，Promise 按人工结果 resolve（design §12.5）', async () => {
  const channel = createHumanChannel();
  const waiting = channel.wait('s1', 'a1');
  assert.equal(channel.answer('s1', 'a1', 'allowed-once'), true, '命中等待中的登记');
  assert.equal(await waiting, 'allowed-once');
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
  assert.equal(await second, 'rejected');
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
  assert.equal(await s2, 'rejected');
  let s1Settled = false;
  s1.then(() => {
    s1Settled = true;
  });
  await tick();
  assert.equal(s1Settled, false, '兑现在 s2 不误伤 s1 的等待');
  assert.equal(channel.answer('s1', 'a1', 'allowed-once'), true);
  assert.equal(await s1, 'allowed-once');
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
  assert.equal(await again, 'rejected');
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
