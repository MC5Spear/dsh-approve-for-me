// alpha23-light-repair.test.mjs — alpha.23 两项轻后端定点返修：实验档 H2 多行漏拦与同任务入队前顺序缺口。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchHardDeny } from '../lib/core/hard-deny.js';
import { resetResidualRegistry } from '../lib/runtime/runtime.js';
import { fakeClock, harness } from './helpers/runtime-harness.mjs';

const hard = (command, h2Mode = 'strict') => matchHardDeny(
  { toolName: 'pwsh', arguments: { command } },
  { language: 'zh', h2Mode },
);

test('ISS-727 实验档 H2：多行普通命令后的括号表达式与脚本块同样拦截，strict 保持原行为', () => {
  const multilineCommands = [
    "Get-Date\nRemove-Item (Join-Path $HOME 'probe.tmp')",
    "Get-Date\r\nRemove-Item (Join-Path $HOME 'probe.tmp')",
    "Get-Date\n\nRemove-Item (Join-Path $HOME 'probe.tmp')\nWrite-Output done",
    "Get-Date\n  Remove-Item (Join-Path $HOME 'probe.tmp')",
    "Get-Date\nRemove-Item -Path (\n  Join-Path $HOME 'probe.tmp'\n)",
    "Get-Date\nif ($true) {\n  Remove-Item (Join-Path $HOME 'probe.tmp')\n}",
    "Get-Date\nForEach-Object {\n  Remove-Item -Path (Join-Path $HOME 'probe.tmp')\n}",
    "try {\n  Get-Date\n  Remove-Item (Join-Path $HOME 'probe.tmp')\n} finally {}",
  ];
  for (const command of multilineCommands) {
    const strict = hard(command, 'strict');
    assert.equal(strict.hit, false, `strict 档保持交模型：${JSON.stringify(command)}`);
    const experimental = hard(command, 'recurse-and-autovar');
    assert.equal(experimental.hit, true, `实验档应拦多行写法：${JSON.stringify(command)}`);
    assert.equal(experimental.rule, 'H2');
    assert.equal(experimental.result.code, 'hard-h2-target');
    assert.equal(experimental.result.form, 'delete-readonly-autovar');
    assert.match(experimental.reason, /只读自动变量/u);
  }
});

test('ISS-727 单行正反例、多行非目标命令与 H1 优先级不回归', () => {
  const singleLinePositive = [
    "Remove-Item (Join-Path $HOME 'probe')",
    'Write-Host $(Remove-Item (Join-Path $HOME "x"))',
    'if ($true) { Remove-Item (Join-Path $HOME "x") }',
    'Remove-Item "$pshome\\x"',
  ];
  for (const command of singleLinePositive) {
    const hit = hard(command, 'recurse-and-autovar');
    assert.equal(hit.hit, true, command);
    assert.equal(hit.rule, 'H2');
    assert.equal(hit.result.form, 'delete-readonly-autovar');
  }

  // 单行既有差异与多行普通写入的非递归单文件清理：实验档交模型，strict 仍按强制非字面命中。
  for (const command of ['Remove-Item -Force $tmp', 'Get-Date\nRemove-Item -Force $tmp']) {
    assert.equal(hard(command, 'strict').result?.form, 'delete-target-not-literal', command);
    assert.equal(hard(command, 'recurse-and-autovar').hit, false, `实验档单文件强制清理交模型：${JSON.stringify(command)}`);
  }
  for (const command of [
    "Remove-Item '$HOME'",
    "Get-Date\nWrite-Output \"Remove-Item (Join-Path $HOME 'probe.tmp')\"",
    "Get-Date\nSelect-String -Path .\\x.txt -Pattern 'Remove-Item (Join-Path $HOME x)'",
    'Get-Date\nGet-ChildItem -Path .',
  ]) {
    for (const mode of ['strict', 'recurse-and-autovar']) {
      assert.equal(hard(command, mode).hit, false, `${mode}: ${JSON.stringify(command)}`);
    }
  }

  // 多行中的 H1 形态仍优先于 H2（两档一致）。
  for (const command of [
    "Get-Date\nRemove-Item -Recurse (Join-Path $HOME 'probe.tmp')",
    'Get-Date\nrm -rf /tmp/probe',
    'Get-Date\nif ($true) { Remove-Item -Recurse -Force C:\\probe }',
  ]) {
    for (const mode of ['strict', 'recurse-and-autovar']) {
      const hit = hard(command, mode);
      assert.equal(hit.rule, 'H1', `${mode}: ${JSON.stringify(command)} → ${hit.rule ?? 'none'}`);
      assert.match(hit.result.code, /^hard-h1-/u);
    }
  }
});

const ROUTE = { provider: 'p', model: 'm' };
const ALLOW = {
  kind: 'model-allow', modelOutcome: 'allow', risk: 'low', authorization: 'high',
  rationale: 'ok', provider: 'p', model: 'm',
};

async function waitFor(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** 运行时受控装置：两个会话、同构审查端口替身，可控时钟与独立登记表作用域。 */
function setup(t, options = {}) {
  const clock = options.clock ?? fakeClock();
  const { clock: _providedClock, config, ...rest } = options;
  const env = harness({
    records: true,
    clock,
    sessions: ['s1', 's2'],
    presets: new Map([['s1', 'auto-approve'], ['s2', 'auto-approve']]),
    ...rest,
    config: { language: { prompt: 'en', ui: 'en' }, ...(config ?? {}) },
  });
  t.after(async () => {
    await env.runtime.stop();
    resetResidualRegistry();
    env.cleanup();
  });
  return { clock, ...env };
}

test('同任务进队列前顺序：首件仍在解析路由时后件不得先进入审查，其他任务独立获批', async (t) => {
  const firstRoute = Promise.withResolvers();
  const resolveEvents = [];
  const reviews = [];
  const { runtime, request } = setup(t, {
    resolveRoute: (binding) => {
      resolveEvents.push(`resolve:${binding.callId}`);
      if (binding.callId === 'first') {
        return firstRoute.promise.then((route) => {
          resolveEvents.push('resolved:first');
          return route;
        });
      }
      resolveEvents.push(`resolved:${binding.callId}`);
      return Promise.resolve(ROUTE);
    },
    review: async (binding, ctx) => {
      reviews.push(binding.callId);
      ctx.onStage('reviewing');
      return ALLOW;
    },
  });

  const first = request('s1', 'first');
  await waitFor(() => resolveEvents.includes('resolve:first'), '首件开始解析路由');
  const second = request('s1', 'second');
  await waitFor(
    () => resolveEvents.includes('resolved:second') && runtime.stats().scheduler.queued === 1,
    '同任务后件解析完成后排在首件占位之后',
  );
  assert.deepEqual(reviews, [], '首件解析未完成，同任务后件不得先进入审查');
  let firstSettled = false;
  first.then(() => { firstSettled = true; }, () => { firstSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(firstSettled, false, '首件仍在解析');

  const other = await request('s2', 'other');
  assert.equal(other, 'allowed-once', '其他任务不受同任务占位影响');
  assert.deepEqual(reviews, ['other'], '只有其他任务先获批');

  firstRoute.resolve(ROUTE);
  assert.equal(await first, 'allowed-once');
  assert.equal(await second, 'allowed-once');
  assert.deepEqual(reviews, ['other', 'first', 'second'], '同任务按进入顺序进入审查并获批');
  await runtime.idle();
});

test('同任务进队列前顺序：首件解析路由期间取消后释放占位，后件继续按序获批', async (t) => {
  const routeGate = Promise.withResolvers();
  const controller = new AbortController();
  const reviews = [];
  let firstResolveStarted = false;
  const { runtime, request } = setup(t, {
    resolveRoute: (binding) => {
      if (binding.callId === 'first') {
        firstResolveStarted = true;
        return routeGate.promise;
      }
      return Promise.resolve(ROUTE);
    },
    review: async (binding, ctx) => {
      reviews.push(binding.callId);
      ctx.onStage('reviewing');
      return ALLOW;
    },
  });

  const first = request('s1', 'first', { extra: { signal: controller.signal } });
  await waitFor(() => firstResolveStarted, '首件解析挂起');
  const second = request('s1', 'second');
  await waitFor(() => runtime.stats().scheduler.queued === 1, '后件排在首件解析占位之后');
  assert.deepEqual(reviews, [], '首件未失败前后件不得先审');

  controller.abort(new Error('test cancel during resolve'));
  assert.equal(await first, 'cancelled');
  assert.equal(await second, 'allowed-once');
  assert.deepEqual(reviews, ['second'], '首件取消释放占位，后件继续获批');
  routeGate.resolve(ROUTE);
  await runtime.idle();
});

test('同任务进队列前顺序：perTask>1 实验并发不受解析占位串行化', async (t) => {
  const firstRoute = Promise.withResolvers();
  const reviews = [];
  let firstResolveStarted = false;
  const { runtime, request } = setup(t, {
    config: { concurrency: { perTask: 2 } },
    resolveRoute: (binding) => {
      if (binding.callId === 'first') {
        firstResolveStarted = true;
        return firstRoute.promise;
      }
      return Promise.resolve(ROUTE);
    },
    review: async (binding, ctx) => {
      reviews.push(binding.callId);
      ctx.onStage('reviewing');
      return ALLOW;
    },
  });

  const first = request('s1', 'first');
  await waitFor(() => firstResolveStarted, '首件解析挂起');
  const second = request('s1', 'second');
  assert.equal(await second, 'allowed-once', 'perTask>1 时同任务后件无需等待首件解析');
  assert.deepEqual(reviews, ['second']);
  firstRoute.resolve(ROUTE);
  assert.equal(await first, 'allowed-once');
  assert.deepEqual(reviews, ['second', 'first']);
  await runtime.idle();
});

test('同任务进队列前顺序：首件转入排队时仍排在已入队的同任务后件之前', async (t) => {
  const holderGate = Promise.withResolvers();
  const firstRoute = Promise.withResolvers();
  const reviews = [];
  let firstResolveStarted = false;
  const { runtime, request } = setup(t, {
    config: { concurrency: { max: 1 } },
    resolveRoute: (binding) => {
      if (binding.callId === 'first') {
        firstResolveStarted = true;
        return firstRoute.promise;
      }
      return Promise.resolve(ROUTE);
    },
    review: async (binding, ctx) => {
      reviews.push(binding.callId);
      ctx.onStage('reviewing');
      if (binding.callId === 'holder') return holderGate.promise;
      return ALLOW;
    },
  });

  const holder = request('s2', 'holder');
  await waitFor(() => reviews.includes('holder'), '其他任务占住全局执行位');
  const first = request('s1', 'first');
  await waitFor(() => firstResolveStarted, '首件解析挂起');
  const second = request('s1', 'second');
  await waitFor(() => runtime.stats().scheduler.queued === 1, '后件排在首件占位之后');
  firstRoute.resolve(ROUTE);
  await waitFor(() => runtime.stats().scheduler.queued === 2, '首件解析后因全局位已满转入队列');
  assert.deepEqual(reviews, ['holder'], '名额未释放前同任务两笔都未审查');

  holderGate.resolve(ALLOW);
  assert.equal(await holder, 'allowed-once');
  assert.equal(await first, 'allowed-once');
  assert.equal(await second, 'allowed-once');
  assert.deepEqual(reviews, ['holder', 'first', 'second'], '全局位释放后首件仍排在已入队的后件之前');
  await runtime.idle();
});

test('同任务进队列前顺序：首件解析路由预算耗尽后释放占位，后件继续获批', async (t) => {
  const clock = fakeClock();
  const reviews = [];
  let firstResolveStarted = false;
  const { runtime, request } = setup(t, {
    clock,
    config: { reviewer: { timeoutMs: 100 } },
    resolveRoute: (binding) => {
      if (binding.callId === 'first') {
        firstResolveStarted = true;
        return new Promise(() => {});
      }
      return Promise.resolve(ROUTE);
    },
    review: async (binding, ctx) => {
      reviews.push(binding.callId);
      ctx.onStage('reviewing');
      return ALLOW;
    },
  });

  const first = request('s1', 'first');
  await waitFor(() => firstResolveStarted, '首件解析挂起');
  const second = request('s1', 'second');
  await waitFor(() => runtime.stats().scheduler.queued === 1, '后件排在首件占位之后');
  clock.advance(100);
  assert.equal(await first, 'rejected', '首件入队前预算耗尽按超时拒绝');
  assert.equal(await second, 'allowed-once', '首件超时释放占位，后件继续获批');
  assert.deepEqual(reviews, ['second']);
  await runtime.idle();
});
