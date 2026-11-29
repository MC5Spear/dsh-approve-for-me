import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createModelLimiter,
  createToolSupportTable,
  lookupLegacyByParentModel,
  matchParentModelRules,
  normalizeModelChoice,
  parentModelOf,
  resolveReviewerRoute,
} from '../lib/core/review-model.js';
import { withBoundedWait } from './helpers/bounded-wait.mjs';
import {
  assembleReviewStream,
  classifyStreamFailure,
  failureFactsOf,
  finishTag,
} from '../lib/core/review-stream.js';

const baseInfo = (provider = 'p', model = 'reviewer') => ({
  provider,
  id: model,
  name: model,
  context: { contextWindow: 100000 },
  defaultMaxTokens: 2048,
  reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
});

function fakeLlm({ providers = [{ id: 'p' }, { id: 'q' }], info = baseInfo(), unavailable = new Map(), resolveError = new Map() } = {}) {
  return {
    listProviders: () => providers,
    async resolveModelInfo(provider, model) {
      if (resolveError.has(`${provider}/${model}`)) throw resolveError.get(`${provider}/${model}`);
      if (unavailable.has(`${provider}/${model}`)) throw Object.assign(new Error('model not found'), { code: 'MODEL_NOT_FOUND' });
      return typeof info === 'function' ? info(provider, model) : { ...info, provider, id: model };
    },
  };
}

const reviewerBase = {
  model: 'p/reviewer',
  parentModelRules: [],
  byParentModel: {},
  maxTokens: 0,
};

const parent = { provider: 'p', model: 'exec' };

test('路由：会话选择优先，父映射与全局只在无会话选择时参与', async () => {
  const llm = fakeLlm();
  const session = await resolveReviewerRoute({
    llm,
    reviewer: { ...reviewerBase, parentModelRules: [{ match: { provider: 'p', model: 'exec' }, target: { provider: 'q', model: 'mapped' }, effort: '' }] },
    sessionChoice: { provider: 'q', model: 'chosen', effort: 'high' },
    parent,
    toolSupport: createToolSupportTable(),
  });
  assert.equal(session.ok, true);
  assert.equal(session.route.layer, 'session');
  assert.equal(session.route.provider, 'q');
  assert.equal(session.route.model, 'chosen');
  assert.equal(session.route.effort, 'high');

  const mapped = await resolveReviewerRoute({
    llm,
    reviewer: { ...reviewerBase, parentModelRules: [{ match: { provider: 'p', model: 'exec' }, target: { provider: 'q', model: 'mapped' }, effort: '' }] },
    parent,
    toolSupport: createToolSupportTable(),
  });
  assert.equal(mapped.ok, true);
  assert.equal(mapped.route.layer, 'parent-map');
  assert.equal(mapped.route.provider, 'q');
  assert.equal(mapped.route.model, 'mapped');
});

test('路由：精确匹配优先于通用匹配，未命中走旧字典且新规则优先', async () => {
  const exact = matchParentModelRules([
    { match: { provider: null, model: 'exec' }, target: { provider: 'p', model: 'generic' }, effort: '' },
    { match: { provider: 'p', model: 'exec' }, target: { provider: 'p', model: 'exact' }, effort: '' },
  ], parent);
  assert.equal(exact.choice.model, 'exact');
  const generic = matchParentModelRules([
    { match: { provider: null, model: 'exec' }, target: { provider: 'p', model: 'generic' }, effort: '' },
    { match: { provider: 'q', model: 'exec' }, target: { provider: 'p', model: 'other' }, effort: '' },
  ], parent);
  assert.equal(generic.choice.model, 'generic');
  assert.deepEqual(matchParentModelRules([{ match: { provider: 'p', model: 'exec' }, target: { provider: 'p', model: 'a' }, effort: '' }, { match: { provider: 'p', model: 'exec' }, target: { provider: 'p', model: 'b' }, effort: '' }], parent).error, 'duplicate-parent-rule');
});

test('路由：旧 byParentModel 纯 id 与全引用键兼容，冲突不猜赢家', () => {
  assert.equal(lookupLegacyByParentModel({ exec: 'q/legacy' }, parent).choice.model, 'legacy');
  assert.equal(lookupLegacyByParentModel({ 'old/exec': 'q/legacy' }, parent).choice.model, 'legacy');
  assert.equal(lookupLegacyByParentModel({ 'old/exec': 'q/a', 'older/exec': 'q/b' }, parent).conflict, true);
  assert.equal(lookupLegacyByParentModel({ 'old/exec': 'q/a', 'older/exec': 'q/a' }, parent).choice.model, 'a');
});

test('路由：会话目标不可用直退全局，不落入父映射；全局不可用直接失败', async () => {
  const unavailable = new Map([['q/chosen', true]]);
  const llm = fakeLlm({ unavailable });
  const result = await resolveReviewerRoute({
    llm,
    reviewer: {
      ...reviewerBase,
      model: 'p/global',
      parentModelRules: [{ match: { provider: 'p', model: 'exec' }, target: { provider: 'q', model: 'mapped' }, effort: '' }],
    },
    sessionChoice: { provider: 'q', model: 'chosen' },
    parent,
    toolSupport: createToolSupportTable(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.route.layer, 'global');
  assert.equal(result.route.model, 'global');
  assert.equal(result.notes.some((note) => note.layer === 'session' && note.code === 'model-unresolved'), true);

  const failed = await resolveReviewerRoute({
    llm: fakeLlm({ unavailable: new Map([['q/missing', true]]) }),
    reviewer: { ...reviewerBase, model: 'q/missing' },
    parent,
    toolSupport: createToolSupportTable(),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'global-model-unavailable');
});

test('路由：父映射目标不可用直退全局；全局为空时跟随执行模型', async () => {
  const llm = fakeLlm({ unavailable: new Map([['q/mapped', true]]) });
  const mapped = await resolveReviewerRoute({
    llm,
    reviewer: {
      ...reviewerBase,
      model: 'p/global',
      parentModelRules: [{ match: { provider: 'p', model: 'exec' }, target: { provider: 'q', model: 'mapped' }, effort: '' }],
    },
    parent,
    toolSupport: createToolSupportTable(),
  });
  assert.equal(mapped.ok, true);
  assert.equal(mapped.route.layer, 'global');

  const follow = await resolveReviewerRoute({ llm, reviewer: { ...reviewerBase, model: '' }, parent, toolSupport: createToolSupportTable() });
  assert.equal(follow.ok, true);
  assert.equal(follow.route.layer, 'follow-parent');
  assert.equal(follow.route.provider, 'p');
  assert.equal(follow.route.model, 'exec');

  const missing = await resolveReviewerRoute({ llm, reviewer: { ...reviewerBase, model: '' }, parent: undefined, toolSupport: createToolSupportTable() });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'no-model-configured');
});

test('路由：目录为空、登录缺失、窗口放不下与工具能力不支持', async () => {
  const empty = await resolveReviewerRoute({ llm: fakeLlm({ providers: [] }), reviewer: reviewerBase, parent, toolSupport: createToolSupportTable() });
  assert.equal(empty.code, 'global-model-unavailable');
  assert.equal(empty.notes.some((note) => note.code === 'catalog-empty'), true);
  const authError = Object.assign(new Error('login required'), { code: 'LOGIN_REQUIRED' });
  const auth = await resolveReviewerRoute({ llm: fakeLlm({ resolveError: new Map([['p/reviewer', authError]]) }), reviewer: reviewerBase, parent, toolSupport: createToolSupportTable() });
  assert.equal(auth.code, 'global-model-unavailable');
  assert.equal(auth.notes.some((note) => note.code === 'login-missing'), true);
  const tiny = await resolveReviewerRoute({
    llm: fakeLlm({ info: { ...baseInfo(), context: { contextWindow: 512 }, defaultMaxTokens: 512 } }),
    reviewer: reviewerBase,
    parent,
    toolSupport: createToolSupportTable(),
  });
  assert.equal(tiny.code, 'global-model-unavailable');
  assert.equal(tiny.notes.some((note) => note.code === 'window-cannot-fit'), true);
  const support = createToolSupportTable();
  support.set('p', 'reviewer', 'unsupported');
  const skipped = await resolveReviewerRoute({ llm: fakeLlm(), reviewer: reviewerBase, parent, toolSupport: support });
  assert.equal(skipped.code, 'tools-unsupported');
  assert.equal(skipped.notes.some((note) => note.code === 'tools-unsupported'), true);
});

test('路由：推理强度显式支持/不支持与未指定时 low 优先', async () => {
  const explicit = await resolveReviewerRoute({
    llm: fakeLlm(),
    reviewer: reviewerBase,
    sessionChoice: { provider: 'p', model: 'reviewer', effort: 'high' },
    parent,
    toolSupport: createToolSupportTable(),
  });
  assert.equal(explicit.route.effort, 'high');
  const unsupported = await resolveReviewerRoute({
    llm: fakeLlm(),
    reviewer: reviewerBase,
    sessionChoice: { provider: 'p', model: 'reviewer', effort: 'extreme' },
    parent,
    toolSupport: createToolSupportTable(),
  });
  assert.equal(unsupported.route.effort, 'none');
  assert.equal(unsupported.notes.some((note) => note.code === 'effort-unsupported'), true);
  const automatic = await resolveReviewerRoute({ llm: fakeLlm(), reviewer: reviewerBase, parent, toolSupport: createToolSupportTable() });
  assert.equal(automatic.route.effort, 'low');
  const noLow = await resolveReviewerRoute({
    llm: fakeLlm({ info: { ...baseInfo(), reasoning: { efforts: [{ id: 'high' }] } } }),
    reviewer: reviewerBase,
    parent,
    toolSupport: createToolSupportTable(),
  });
  assert.equal(noLow.route.effort, 'none');
});

test('路由：模型选择归一与父模型读取（请求头优先，agent.options 兜底）', () => {
  assert.equal(normalizeModelChoice({ model: 'p/m', effort: 'high' }).provider, 'p');
  assert.equal(normalizeModelChoice({ provider: 'p', model: 'm' }).model, 'm');
  assert.equal(normalizeModelChoice({ kind: 'clear' }), undefined);
  assert.equal(normalizeModelChoice(''), undefined);
  assert.equal(normalizeModelChoice('m').kind, 'invalid');
  assert.deepEqual(parentModelOf({ session: { requestHeader: () => ({ config: { provider: 'p', model: 'exec' } }) }, options: { provider: 'q', model: 'other' } }), { provider: 'p', model: 'exec', source: 'request-header' });
  assert.deepEqual(parentModelOf({ session: { requestHeader: () => undefined }, options: { provider: 'q', model: 'other' } }), { provider: 'q', model: 'other', source: 'agent-options' });
  assert.equal(parentModelOf({}), undefined);
});

test('模型并发窗口：max 上限生效，释放后唤醒等待者，0 表示无执行位', async () => {
  const limiter = createModelLimiter();
  limiter.update([{ provider: 'p', model: 'm', max: 1 }]);
  const route = { provider: 'p', model: 'm' };
  const release1 = await limiter.acquire(route, { deadlineAt: Date.now() + 1000 });
  let secondDone = false;
  const second = limiter.acquire(route, { deadlineAt: Date.now() + 1000 }).then((release) => {
    secondDone = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(secondDone, false);
  release1();
  const release2 = await second;
  assert.equal(secondDone, true);
  release2();
  limiter.update([{ provider: 'p', model: 'm', max: 0 }]);
  // 执行位等待上限由产品的 unref 计时器兑现；测试持有有界 ref 计时器等待它。
  await withBoundedWait(
    () => assert.rejects(limiter.acquire(route, { deadlineAt: Date.now() + 10 }), (error) => error.code === 'timeout'),
  );
});

test('流组装：文本、推理、工具调用、usage 与 finish', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'think' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'think' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: '{"outcome":' },
    { type: 'text-delta', index: 1, text: '"allow"}' },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
  const result = await assembleReviewStream(chunks);
  assert.equal(result.ok, true);
  assert.equal(result.text, '{"outcome":"allow"}');
  assert.equal(result.reasoning, 'think');
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 2, totalTokens: 12 });
  assert.equal(result.finish.kind, 'stop');
  assert.equal(finishTag(result.finish), 'stop');

  const tool = await assembleReviewStream([
    { type: 'tool-call-delta', index: 0, id: 'c1', name: 'read_file', argumentsDelta: '{"path":' },
    { type: 'tool-call-delta', index: 0, argumentsDelta: '"C:/a.txt"}' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]);
  assert.equal(tool.ok, true);
  assert.deepEqual(tool.toolCalls, [{ id: 'c1', name: 'read_file', arguments: { path: 'C:/a.txt' }, raw: '{"path":"C:/a.txt"}' }]);
});

test('流协议：缺终止段、终止后数据、重复终止、工具参数非法与 stop+工具调用均失败', async () => {
  assert.equal((await assembleReviewStream([{ type: 'text-delta', index: 0, text: 'x' }])).code, 'missing-finish');
  assert.equal((await assembleReviewStream([
    { type: 'text-delta', index: 0, text: 'x' },
    { type: 'finish', reason: { kind: 'stop' } },
    { type: 'text-delta', index: 1, text: 'late' },
  ])).code, 'data-after-finish');
  assert.equal((await assembleReviewStream([
    { type: 'finish', reason: { kind: 'stop' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])).code, 'data-after-finish');
  assert.equal((await assembleReviewStream([
    { type: 'tool-call-delta', index: 0, id: 'c1', name: 'read_file', argumentsDelta: '{bad' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])).code, 'invalid-tool-arguments');
  assert.equal((await assembleReviewStream([
    { type: 'tool-call-delta', index: 0, id: 'c1', name: 'read_file', argumentsDelta: '{}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])).code, 'stream-failure');
  assert.equal((await assembleReviewStream([{ type: 'finish', reason: { kind: 'tool-calls' } }])).code, 'stream-failure');
});

test('失败分类：瞬断重试、认证/截断不重试、限流等待时长、工具拒绝标记', () => {
  const facts = failureFactsOf({ kind: 'error', failure: { code: 'RateLimit', status: 429, providerRetryAfterMs: 12, message: 'slow down' } });
  assert.equal(facts.retryAfterMs, 12);
  const rate = classifyStreamFailure({ assembled: { ok: true, finish: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 12 } } } });
  assert.equal(rate.retryable, true);
  assert.equal(rate.waitMs, 12);
  const noWait = classifyStreamFailure({ assembled: { ok: true, finish: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429 } } } });
  assert.equal(noWait.retryable, false);
  assert.equal(noWait.code, 'provider-wait-unavailable');
  const auth = classifyStreamFailure({ assembled: { ok: true, finish: { kind: 'error', failure: { code: 'AUTH', status: 401 } } } });
  assert.equal(auth.retryable, false);
  const context = classifyStreamFailure({ assembled: { ok: true, finish: { kind: 'error', failure: { code: 'CONTEXT_LENGTH_EXCEEDED' } } } });
  assert.equal(context.retryable, false);
  const truncated = classifyStreamFailure({ assembled: { ok: true, finish: { kind: 'max-tokens' } } });
  assert.equal(truncated.kind, 'truncated');
  assert.equal(truncated.retryable, false);
  const tool = classifyStreamFailure({ assembled: { ok: true, finish: { kind: 'error', failure: { code: 'UNSUPPORTED_TOOLS', message: 'tools are not supported' } } } });
  assert.equal(tool.retryable, false);
  assert.equal(tool.toolRejected, true);
  const thrown = classifyStreamFailure({ thrown: new Error('socket reset') });
  assert.equal(thrown.retryable, true);
});
