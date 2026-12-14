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
  // ISS-591：同一份快照保留选择层给出的目标（回退前）与回退原因，供记录分列 requested / actual。
  assert.equal(result.route.requestedProvider, 'q');
  assert.equal(result.route.requestedModel, 'chosen');
  assert.equal(result.route.fallbackReason, 'session:model-unresolved');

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

test('路由：模型选择归一与父模型读取（请求头优先，agent.options 备用来源）', () => {
  assert.equal(normalizeModelChoice({ model: 'p/m', effort: 'high' }).provider, 'p');
  assert.equal(normalizeModelChoice({ provider: 'p', model: 'm' }).model, 'm');
  assert.equal(normalizeModelChoice({ kind: 'clear' }), undefined);
  assert.equal(normalizeModelChoice(''), undefined);
  assert.equal(normalizeModelChoice('m').kind, 'invalid');
  assert.deepEqual(parentModelOf({ session: { requestHeader: () => ({ config: { provider: 'p', model: 'exec' } }) }, options: { provider: 'q', model: 'other' } }), { provider: 'p', model: 'exec', source: 'request-header' });
  assert.deepEqual(parentModelOf({ session: { requestHeader: () => undefined }, options: { provider: 'q', model: 'other' } }), { provider: 'q', model: 'other', source: 'agent-options' });
  assert.equal(parentModelOf({}), undefined);
});

test('ISS-589 路由归一：已拆开的 provider/model 保留首斜杠之后的完整 model id，不再判为重复 provider', () => {
  // 已拆开的引用：model 内的斜杠属于 id 本身。
  assert.deepEqual(normalizeModelChoice({ provider: 'openrouter', model: 'anthropic/claude-3.5-sonnet', effort: 'high' }), { kind: 'set', provider: 'openrouter', model: 'anthropic/claude-3.5-sonnet', effort: 'high' });
  assert.deepEqual(normalizeModelChoice({ provider: 'openai', model: 'openai/gpt-4o' }), { kind: 'set', provider: 'openai', model: 'openai/gpt-4o', effort: '' }, 'model 恰以 provider 名开头也不是重复 provider 的证据');
  // 字符串引用只按首个斜杠分隔，其余斜杠保留。
  assert.deepEqual(normalizeModelChoice('openrouter/anthropic/claude-3.5-sonnet'), { kind: 'set', provider: 'openrouter', model: 'anthropic/claude-3.5-sonnet', effort: '' });
  assert.deepEqual(normalizeModelChoice({ model: 'openrouter/anthropic/claude-3.5-sonnet', effort: 'low' }), { kind: 'set', provider: 'openrouter', model: 'anthropic/claude-3.5-sonnet', effort: 'low' });
  assert.equal(parentModelOf({ session: { requestHeader: () => ({ config: { provider: 'openrouter', model: 'anthropic/claude-3.5-sonnet' } }) } }).model, 'anthropic/claude-3.5-sonnet');
  // 非法引用反例仍然拒绝：provider 为空、model 为空、缺少斜杠。
  for (const invalid of ['/claude', 'openrouter/', 'claude', { provider: '', model: 'claude' }, { provider: 'openrouter', model: '' }, { model: 'claude' }, { provider: 'openrouter' }, { model: 42 }]) {
    assert.equal(normalizeModelChoice(invalid).kind, 'invalid', JSON.stringify(invalid));
  }
});

test('ISS-589 各选择层：含内部斜杠的 model id 在会话、映射、全局与跟随层都按原 id 选路', async () => {
  const slashed = 'anthropic/claude-3.5-sonnet';
  const llm = fakeLlm({ providers: [{ id: 'p' }, { id: 'q' }, { id: 'openrouter' }] });
  const toolSupport = createToolSupportTable();
  const sessionLayer = await resolveReviewerRoute({ llm, reviewer: reviewerBase, sessionChoice: { provider: 'openrouter', model: slashed, effort: 'high' }, parent, toolSupport });
  assert.equal(sessionLayer.ok, true, JSON.stringify(sessionLayer));
  assert.equal(sessionLayer.route.layer, 'session');
  assert.equal(sessionLayer.route.provider, 'openrouter');
  assert.equal(sessionLayer.route.model, slashed);
  assert.equal(sessionLayer.route.effort, 'high');

  const mappedLayer = await resolveReviewerRoute({
    llm,
    reviewer: { ...reviewerBase, parentModelRules: [{ match: { provider: 'p', model: 'exec' }, target: { provider: 'openrouter', model: slashed } }] },
    parent,
    toolSupport,
  });
  assert.equal(mappedLayer.ok, true, JSON.stringify(mappedLayer));
  assert.equal(mappedLayer.route.layer, 'parent-map');
  assert.equal(mappedLayer.route.provider, 'openrouter');
  assert.equal(mappedLayer.route.model, slashed);

  const globalString = await resolveReviewerRoute({ llm, reviewer: { ...reviewerBase, model: `openrouter/${slashed}` }, parent, toolSupport });
  assert.equal(globalString.ok, true, JSON.stringify(globalString));
  assert.equal(globalString.route.layer, 'global');
  assert.equal(globalString.route.model, slashed);
  const globalObject = await resolveReviewerRoute({ llm, reviewer: { ...reviewerBase, model: { provider: 'openrouter', model: slashed, effort: 'medium' } }, parent, toolSupport });
  assert.equal(globalObject.ok, true, JSON.stringify(globalObject));
  assert.equal(globalObject.route.layer, 'global');
  assert.equal(globalObject.route.model, slashed);
  assert.equal(globalObject.route.effort, 'medium');

  const followLayer = await resolveReviewerRoute({ llm, reviewer: { ...reviewerBase, model: '' }, parent: { provider: 'openrouter', model: slashed }, toolSupport });
  assert.equal(followLayer.ok, true, JSON.stringify(followLayer));
  assert.equal(followLayer.route.layer, 'follow-parent');
  assert.equal(followLayer.route.provider, 'openrouter');
  assert.equal(followLayer.route.model, slashed);

  // 旧字典的值同样保留完整 id。
  assert.equal(lookupLegacyByParentModel({ exec: `openrouter/${slashed}` }, parent).choice.model, slashed);
});

test('ISS-589 非法引用与真实缺失：失败码不写成供应商不支持，detail 保留完整 id', async () => {
  const llm = fakeLlm({ providers: [{ id: 'p' }, { id: 'openrouter' }] });
  const toolSupport = createToolSupportTable();
  // 会话层非法引用：记录 unparsable 后回退全局默认，不是 unknown-provider。
  const session = await resolveReviewerRoute({ llm, reviewer: reviewerBase, sessionChoice: { provider: '', model: 'claude' }, parent, toolSupport });
  assert.equal(session.ok, true);
  assert.equal(session.route.layer, 'global');
  assert.deepEqual(session.notes.map((note) => [note.layer, note.code]), [['session', 'unparsable-model-reference']]);
  // 全局默认非法：配置错误，不是供应商不支持。
  const globalInvalid = await resolveReviewerRoute({ llm, reviewer: { ...reviewerBase, model: { provider: 'openrouter' } }, parent, toolSupport });
  assert.equal(globalInvalid.ok, false);
  assert.equal(globalInvalid.code, 'reviewer-config-invalid');
  assert.equal(globalInvalid.notes.some((note) => note.code === 'unknown-provider' || note.code === 'tools-unsupported'), false);
  // 映射目标非法（model 为空）：记录 unparsable 后回退全局。
  const mapped = await resolveReviewerRoute({ llm, reviewer: { ...reviewerBase, parentModelRules: [{ match: { provider: 'p', model: 'exec' }, target: { provider: 'openrouter', model: '' } }] }, parent, toolSupport });
  assert.equal(mapped.ok, true);
  assert.equal(mapped.route.layer, 'global');
  assert.ok(mapped.notes.some((note) => note.layer === 'parent-map' && note.code === 'unparsable-model-reference'));
  // 真实未注册的提供商才报 unknown-provider，且 detail 保留完整 model id。
  const unknown = await resolveReviewerRoute({ llm, reviewer: { ...reviewerBase, model: 'nope/anthropic/claude' }, parent, toolSupport });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'global-model-unavailable');
  assert.ok(unknown.notes.some((note) => note.code === 'unknown-provider' && note.detail === 'nope/anthropic/claude'));
});

test('ISS-591 路由快照：父映射目标不可用回退全局时保留回退前的目标与原因；会话引用不可解析时 requested 取实际选中目标', async () => {
  const llm = fakeLlm({ unavailable: new Map([['q/mapped', true]]) });
  const toolSupport = createToolSupportTable();
  const mapped = await resolveReviewerRoute({
    llm,
    reviewer: { ...reviewerBase, model: 'p/global', parentModelRules: [{ match: { provider: 'p', model: 'exec' }, target: { provider: 'q', model: 'mapped' } }] },
    parent,
    toolSupport,
  });
  assert.equal(mapped.ok, true, JSON.stringify(mapped));
  assert.equal(mapped.route.layer, 'global');
  assert.equal(mapped.route.model, 'global');
  assert.equal(mapped.route.requestedProvider, 'q', 'requested 记回退前的映射目标');
  assert.equal(mapped.route.requestedModel, 'mapped');
  assert.equal(mapped.route.fallbackReason, 'parent-map:model-unresolved');
  // 会话引用不可解析：没有更高层的可用目标，requested 取实际选中的全局目标，回退原因保留。
  const unparsable = await resolveReviewerRoute({ llm, reviewer: { ...reviewerBase, model: 'p/global' }, sessionChoice: { provider: '', model: 'x' }, parent, toolSupport });
  assert.equal(unparsable.ok, true);
  assert.equal(unparsable.route.layer, 'global');
  assert.equal(unparsable.route.requestedProvider, 'p', '没有回退前目标时 requested 取实际选中的目标');
  assert.equal(unparsable.route.requestedModel, 'global');
  assert.equal(unparsable.route.fallbackReason, 'session:unparsable-model-reference');
  // 全局默认不可用：requested 记全局目标，actual 为空（记录侧 actual 取实际调用）。
  const failed = await resolveReviewerRoute({ llm: fakeLlm({ unavailable: new Map([['q/gone', true]]) }), reviewer: { ...reviewerBase, model: 'q/gone' }, parent, toolSupport });
  assert.equal(failed.ok, false);
  assert.equal(failed.requestedProvider, 'q');
  assert.equal(failed.requestedModel, 'gone');
  assert.equal(failed.fallbackReason, 'global:model-unresolved');
});

test('ISS-591 路由快照：传入进入时绑定的路由只校验该候选，不重读会话选择、映射或全局', async () => {
  const llm = fakeLlm({ providers: [{ id: 'p' }, { id: 'q' }], unavailable: new Map([['q/gone', true]]) });
  const toolSupport = createToolSupportTable();
  // 绑定 q/mapped：即使会话选择指向 q/chosen、全局为 p/global，也只返回 q/mapped。
  const bound = await resolveReviewerRoute({
    llm,
    reviewer: { ...reviewerBase, model: 'p/global', parentModelRules: [{ match: { provider: 'p', model: 'exec' }, target: { provider: 'q', model: 'mapped' } }] },
    sessionChoice: { provider: 'q', model: 'chosen' },
    parent,
    toolSupport,
    bound: { provider: 'q', model: 'mapped', effort: 'low', effortRequested: 'high', layer: 'parent-map', match: { provider: 'p', model: 'exec' } },
  });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  assert.equal(bound.bound, true);
  assert.equal(bound.route.layer, 'parent-map');
  assert.equal(bound.route.provider, 'q');
  assert.equal(bound.route.model, 'mapped');
  assert.equal(bound.route.effort, 'low', '在途请求保持进入快照的推理强度，不因排队期间目录或设置变化重挑');
  assert.equal(bound.route.effortRequested, 'high', '进入时的显式强度要求仍随快照保留');
  assert.deepEqual(bound.route.match, { provider: 'p', model: 'exec' });
  // 在途请求优先保持进入时的强度与窗口规划：目录当前只支持 low、窗口更大，也不在排队后换值。
  const infoLow = (provider, model) => ({ ...baseInfo(provider, model), reasoning: { efforts: [{ id: 'low' }] } });
  const held = await resolveReviewerRoute({
    llm: fakeLlm({ info: infoLow }),
    reviewer: reviewerBase,
    parent,
    toolSupport: createToolSupportTable(),
    bound: {
      provider: 'q', model: 'mapped', effort: 'high', effortRequested: 'high', layer: 'session',
      contextWindow: 4096, defaultMaxTokens: 512, toolSupport: 'supported',
      plan: { contextWindow: 4096, inputBudget: 3000, outputReserve: 512, feasible: true },
    },
  });
  assert.equal(held.ok, true, JSON.stringify(held));
  assert.equal(held.route.effort, 'high', '在途请求保持进入时的推理强度');
  assert.equal(held.route.contextWindow, 4096, '在途请求保持进入时的窗口');
  assert.equal(held.route.plan.inputBudget, 3000, '在途请求保持进入时的窗口规划');
  assert.equal(held.route.toolSupport, 'supported', '工具能力取进入时快照');
  // 绑定的候选在审查时不再可用：按该候选的失败码结束，不换成会话选择或全局默认。
  const gone = await resolveReviewerRoute({ llm, reviewer: reviewerBase, sessionChoice: { provider: 'p', model: 'reviewer' }, parent, toolSupport, bound: { provider: 'q', model: 'gone', layer: 'session' } });
  assert.equal(gone.ok, false);
  assert.equal(gone.code, 'model-unresolved');
  assert.deepEqual(gone.notes.map((note) => [note.layer, note.code]), [['session', 'model-unresolved']]);
  // 进入时解析失败的快照：按进入时的失败码结束，不重新选择。
  const unbound = await resolveReviewerRoute({ llm, reviewer: reviewerBase, sessionChoice: { provider: 'p', model: 'reviewer' }, parent, toolSupport, bound: { fallbackReason: 'duplicate-parent-rule' } });
  assert.equal(unbound.ok, false);
  assert.equal(unbound.code, 'duplicate-parent-rule');
  // 绑定路由被标记为不支持工具：同样不换路由。
  const support = createToolSupportTable();
  support.set('q', 'mapped', 'unsupported');
  const unsupported = await resolveReviewerRoute({ llm, reviewer: reviewerBase, sessionChoice: { provider: 'p', model: 'reviewer' }, parent, toolSupport: support, bound: { provider: 'q', model: 'mapped', layer: 'global' } });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'tools-unsupported');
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
