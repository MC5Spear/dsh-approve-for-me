// DEV-4：真实页面探针（tools/browser-shot.mjs）在目标页没有到达时必须报“未验证”并以非零码退出，
// 不得把浏览器连接错误页上的“步骤”当成通过；步骤失败与未到达目标页的退出码互相区别。
// 只测纯判定与以替身会话驱动的导航／步骤编排，不启动浏览器、不连实例（示例端口是任意回环端口，不指任何实例）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrivalStateOf, navigateToPage, pageArrival, renderTable, summarize, unverifiedResult } from '../tools/browser-shot.mjs';

const TARGET = 'http://127.0.0.1:39400/';
const arrived = { href: TARGET, origin: 'http://127.0.0.1:39400', protocol: 'http:', readyState: 'complete', title: 'DSH' };

test('pageArrival：导航报错、连接错误页、origin 不符都判未到达；仍在加载判可再等；页面到达才通过', () => {
  assert.deepEqual(pageArrival({ errorText: 'net::ERR_CONNECTION_REFUSED' }, arrived, TARGET), { ok: false, reason: 'Page.navigate 报错：net::ERR_CONNECTION_REFUSED' });
  assert.equal(pageArrival({}, arrived, TARGET).ok, true, '无 errorText 且页面已到达');
  assert.match(pageArrival(undefined, { href: 'chrome-error://chromewebdata/', origin: '://', protocol: 'chrome-error:', readyState: 'complete', title: '127.0.0.1 拒绝了我们的连接请求' }, TARGET).reason, /^落在连接错误页：127\.0\.0\.1 拒绝了我们的连接请求$/u);
  assert.match(pageArrival(undefined, { ...arrived, title: "127.0.0.1 can't be reached", href: 'chrome-error://chromewebdata/' }, TARGET).reason, /^落在连接错误页/u);
  assert.match(pageArrival(undefined, { ...arrived, origin: 'http://127.0.0.1:39411', href: 'http://127.0.0.1:39411/' }, TARGET).reason, /^页面 origin 与目标不符：http:\/\/127\.0\.0\.1:39411，预期 http:\/\/127\.0\.0\.1:39400$/u);
  assert.deepEqual(pageArrival(undefined, { ...arrived, readyState: 'loading' }, TARGET), { ok: false, pending: true, reason: '页面仍在加载' });
  assert.equal(pageArrival(undefined, { ...arrived, readyState: 'interactive' }, TARGET).ok, true, 'interactive 也算到达（应用已可交互）');
  assert.deepEqual(pageArrival(undefined, undefined, TARGET), { ok: false, pending: true, reason: '页面状态未知' });
  assert.equal(pageArrival({}, arrived, 'not a url').ok, false, '目标地址无法解析时不能判通过');
});

test('arrivalStateOf：预览版“探索未至之境”欢迎层（#root inert + 继续）也算开始使用提示（DEV-4）', () => {
  const rootInert = { childElementCount: 1, getAttribute: (name) => (name === 'inert' ? '' : null), style: { opacity: '' } };
  const rootReady = { childElementCount: 1, getAttribute: () => null, style: { opacity: '' } };
  const documentOf = (root, buttons = []) => ({
    location: { href: TARGET, origin: 'http://127.0.0.1:39400', protocol: 'http:' },
    readyState: 'complete',
    title: 'DSH',
    getElementById: () => root,
    querySelector: () => null,
    querySelectorAll: (selector) => (selector === 'button' ? buttons : []),
  });
  const welcome = arrivalStateOf(documentOf(rootInert, [{ textContent: '继续' }]));
  assert.equal(welcome.loginPrompt, true, '欢迎层不能被当成应用已到达');
  assert.equal(welcome.welcomeNotice, true);
  assert.equal(welcome.appReady, false, '#root 为 inert 时应用不可用');
  const ready = arrivalStateOf(documentOf(rootReady, [{ textContent: '继续' }]));
  assert.equal(ready.loginPrompt, false, '没有 inert 覆盖层时普通“继续”按钮不误判');
  assert.equal(ready.welcomeNotice, false);
  assert.equal(ready.appReady, true);
});

test('pageArrival：同 origin 的登录／开始使用提示与应用界面未出现都不是到达（DEV-4）', () => {
  assert.deepEqual(pageArrival(undefined, { ...arrived, loginPrompt: true }, TARGET), { ok: false, reason: '页面停在登录／开始使用提示，未进入应用；请先完成登录或跳过提示，再重试' });
  assert.deepEqual(pageArrival(undefined, { ...arrived, loginPrompt: false, appReady: false }, TARGET), { ok: false, pending: true, reason: '应用界面尚未出现' });
  assert.equal(pageArrival(undefined, { ...arrived, loginPrompt: false, appReady: true }, TARGET).ok, true, '应用可见且无登录提示才算到达');
  assert.equal(pageArrival(undefined, { ...arrived, loginPrompt: true, appReady: true }, TARGET).ok, false, '登录提示优先于应用可见判断');
});

/** 会话替身：记录调用；`send('Page.navigate')` 按脚本返回，`evaluate` 按序给出页面状态。 */
function fakeSession({ navigateReplies = [{}], states = [], evaluateHook } = {}) {
  const calls = [];
  let evaluateCount = 0;
  return {
    calls,
    send: async (method, params) => {
      calls.push({ method, params });
      if (method !== 'Page.navigate') return {};
      const reply = navigateReplies[Math.min(calls.filter((call) => call.method === 'Page.navigate').length - 1, navigateReplies.length - 1)];
      if (reply instanceof Error) throw reply;
      return reply;
    },
    evaluate: async (expression) => {
      evaluateCount += 1;
      calls.push({ method: 'evaluate', expression: expression.slice(0, 40) });
      if (evaluateHook !== undefined) return evaluateHook(expression);
      return states[Math.min(evaluateCount - 1, states.length - 1)];
    },
  };
}

const noWait = async () => {};

test('navigateToPage：连接被拒时 Page.navigate 照常返回而页面是错误页——判未到达并带回原因与页面事实', async () => {
  const session = fakeSession({
    states: [{ href: 'chrome-error://chromewebdata/', origin: '://', protocol: 'chrome-error:', readyState: 'complete', title: '127.0.0.1 拒绝了我们的连接请求' }],
  });
  const arrival = await navigateToPage(session, { url: 'http://127.0.0.1:39400', token: '', pause: noWait });
  assert.equal(arrival.ok, false);
  assert.match(arrival.reason, /^落在连接错误页：127\.0\.0\.1 拒绝了我们的连接请求$/u);
  assert.equal(arrival.state.protocol, 'chrome-error:');
  assert.deepEqual(arrival.navigations.map((entry) => entry.url), [TARGET], '导航过一次根地址');
  const row = unverifiedResult(arrival);
  assert.deepEqual(row, { index: -1, step: 'navigate', ok: false, verified: false, reason: arrival.reason, state: { origin: '://', href: 'chrome-error://chromewebdata/', readyState: 'complete', title: '127.0.0.1 拒绝了我们的连接请求' } });
});

test('navigateToPage：Page.navigate 报 errorText 或抛错时不再求值页面；页面先加载后到达时等到到达为止；认证先带 token 再回根路径', async () => {
  const refused = fakeSession({ navigateReplies: [{ errorText: 'net::ERR_CONNECTION_REFUSED' }] });
  const refusedArrival = await navigateToPage(refused, { url: 'http://127.0.0.1:39400', pause: noWait });
  assert.equal(refusedArrival.ok, false);
  assert.match(refusedArrival.reason, /^Page\.navigate 报错：net::ERR_CONNECTION_REFUSED$/u);
  assert.equal(refused.calls.some((call) => call.method === 'evaluate'), false, '导航已报错，不再求值');

  const thrown = fakeSession({ navigateReplies: [new Error('Page.navigate 超时（30000 ms）')] });
  const thrownArrival = await navigateToPage(thrown, { url: 'http://127.0.0.1:39400', pause: noWait });
  assert.equal(thrownArrival.ok, false);
  assert.match(thrownArrival.reason, /^Page\.navigate 失败：Page\.navigate 超时/u);

  const slow = fakeSession({ states: [{ ...arrived, readyState: 'loading' }, { ...arrived, readyState: 'loading' }, arrived] });
  const slowArrival = await navigateToPage(slow, { url: 'http://127.0.0.1:39400', token: 'tok123', pause: noWait });
  assert.equal(slowArrival.ok, true, '加载中的页面在预算内到达');
  assert.deepEqual(slowArrival.navigations.map((entry) => entry.url), ['http://127.0.0.1:39400/?token=tok123', TARGET], '先带 token 访问再回根路径');
  assert.equal(slow.calls.filter((call) => call.method === 'evaluate').length, 3, '每 500 ms 看一次页面状态');

  // 登录／开始使用提示：文档已就绪也不是目标页，立即判未验证并带回原因（DEV-4）。
  const prompt = fakeSession({ states: [{ ...arrived, loginPrompt: true, appReady: false }] });
  const promptArrival = await navigateToPage(prompt, { url: 'http://127.0.0.1:39400', pause: noWait });
  assert.equal(promptArrival.ok, false);
  assert.match(promptArrival.reason, /^页面停在登录／开始使用提示/u);
  assert.equal(prompt.calls.filter((call) => call.method === 'evaluate').length, 1, '看到登录提示后不再等待');

  // 应用界面稍后才挂载：继续等到出现，不把尚未挂载当成登录失败。
  const mounting = fakeSession({ states: [{ ...arrived, appReady: false }, { ...arrived, appReady: false }, { ...arrived, appReady: true }] });
  const mountingArrival = await navigateToPage(mounting, { url: 'http://127.0.0.1:39400', pause: noWait });
  assert.equal(mountingArrival.ok, true);
  assert.equal(mounting.calls.filter((call) => call.method === 'evaluate').length, 3);

  // 页面一直停在加载中：预算用尽后判未到达，不无限等。
  let now = 0;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const stuck = fakeSession({ states: [{ ...arrived, readyState: 'loading' }] });
    const stuckArrival = await navigateToPage(stuck, { url: 'http://127.0.0.1:39400', loadMs: 1000, pause: async () => { now += 600; } });
    assert.equal(stuckArrival.ok, false);
    assert.match(stuckArrival.reason, /^页面在 1000 ms 内未就绪（readyState=loading）$/u);
    // 同 origin 的空白页：应用界面始终不出现，预算用尽后也要在原因里说清，不能只报“未就绪”。
    const noApp = fakeSession({ states: [{ ...arrived, appReady: false }] });
    const noAppArrival = await navigateToPage(noApp, { url: 'http://127.0.0.1:39400', loadMs: 1000, pause: async () => { now += 600; } });
    assert.equal(noAppArrival.ok, false);
    assert.match(noAppArrival.reason, /页面在 1000 ms 内未就绪（readyState=complete，应用界面未出现）$/u);
  } finally {
    Date.now = realNow;
  }
});

test('summarize：全部成功 0、未到达目标页 1、步骤失败 2；没有步骤结果不能算通过；结果表逐行列出原因', () => {
  const pass = summarize([{ index: 0, step: 'wait', ok: true }, { index: 1, step: 'click 插件', ok: true }]);
  assert.equal(pass.status, 'pass');
  assert.equal(pass.line, 'RESULT: PASS — 全部步骤成功');
  assert.equal(pass.exitCode, 0);
  const unverified = summarize([unverifiedResult({ reason: '落在连接错误页：127.0.0.1 拒绝了我们的连接请求' })]);
  assert.equal(unverified.status, 'unverified');
  assert.equal(unverified.exitCode, 1);
  assert.equal(unverified.line, 'RESULT: UNVERIFIED — 目标页未能验证，步骤未执行：落在连接错误页：127.0.0.1 拒绝了我们的连接请求');
  const partial = summarize([{ index: 0, step: 'wait', ok: true }, { index: 1, step: 'click 插件', ok: false, reason: 'not found' }]);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.failed, 1);
  assert.equal(partial.exitCode, 2);
  assert.equal(partial.line, 'RESULT: PARTIAL — 1 步失败');
  assert.equal(summarize([]).exitCode, 1, '空结果按未验证');
  assert.equal(summarize(undefined).exitCode, 1, '没有结果按未验证');
  // 关键交互失败出现在结果表里，原因可见。
  const table = renderTable([{ index: 0, step: 'wait', ok: true }, { index: 1, step: 'click 不存在的按钮', ok: false, reason: 'not found' }, unverifiedResult({ reason: 'x' })]);
  assert.deepEqual(table, [
    '  #0  OK    wait',
    '  #1  FAIL  click 不存在的按钮  — not found',
    '  #-1  FAIL  navigate  — x',
  ]);
});
