/**
 * 审查模型路由（design §6.1、§6.2、§6.3、§9.2）。
 *
 * 解析顺序：会话选择 → 父模型映射（结构化规则优先，旧 `byParentModel` 兼容读取）→ 全局默认 →
 * 执行模型。任一层选出的目标不可用时记录原因并直接回退全局默认；全局默认为空才跟随执行模型；
 * 全局默认已设置但不可用不再换模型。W6 在请求进入（排队前）时解析一次并把快照绑定到请求，审查
 * 开始时只校验该快照，不重新选择；完成路由绑定后的内部重试不重新解析、不换供应商。
 *
 * 本模块不发起模型调用；它只返回路由快照、目录窗口信息、推理强度选择、工具能力与降级记录，供
 * W5 的调用循环和 W6 的调度/控件共用。
 *
 * @module dsh-approve-for-me/core/review-model
 */
import { parentModelRuleKey, normalizeRuleProvider } from '../config.js';
import { planWindow } from './context-assembly.js';

/** 显式推理强度无效时的记录标记。 */
export const EFFORT_NONE = 'none';

/**
 * 归一模型选择：接受 `provider/model` 字符串、`{model, effort}` 对象，或已拆开的 `{provider, model, effort}`
 * （父映射目标、请求头的执行模型；旧会话形态也接受 `kind:'set'`）。
 * `kind:'clear'`、空串、`null`、`undefined` 都表示没有会话选择。
 *
 * 引用只按**首个**斜杠分隔：斜杠前是 provider，其余全部是 model id，model 内的后续斜杠原样保留
 * （需求 §5.1）。已拆开的 `{provider, model}` 不再二次拆分，也不因 model 含斜杠判为重复 provider。
 * provider 为空、model 为空或字符串缺少斜杠才是不可解析的引用。
 * @param {unknown} value
 * @returns {{kind: 'set', provider: string, model: string, effort: string} | {kind: 'invalid', reason: string} | undefined}
 */
export function normalizeModelChoice(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length === 0) return undefined;
    const slash = text.indexOf('/');
    if (slash <= 0 || slash === text.length - 1) return { kind: 'invalid', reason: 'model reference must be provider/model' };
    return { kind: 'set', provider: text.slice(0, slash), model: text.slice(slash + 1), effort: '' };
  }
  if (typeof value !== 'object' || Array.isArray(value)) return { kind: 'invalid', reason: 'model choice must be a string or an object' };
  if (value.kind === 'clear') return undefined;
  const effort = typeof value.effort === 'string' ? value.effort.trim() : '';
  if (typeof value.model !== 'string' || value.model.trim().length === 0) return { kind: 'invalid', reason: 'model is missing' };
  const modelText = value.model.trim();
  const slash = modelText.indexOf('/');
  const providerText = typeof value.provider === 'string' ? value.provider.trim() : '';
  // 已拆开的 provider 与 model 原样采用：model 内的斜杠属于 id 本身（如聚合提供商的 `厂商/模型`），不是重复 provider。
  if (providerText.length > 0) return { kind: 'set', provider: providerText, model: modelText, effort };
  if (slash <= 0 || slash === modelText.length - 1) return { kind: 'invalid', reason: 'model reference must be provider/model' };
  return { kind: 'set', provider: modelText.slice(0, slash), model: modelText.slice(slash + 1), effort };
}

/**
 * 取得发起本次审批的执行模型：当前请求头的 config 优先，缺失时退回 agent.options。
 * @param {any} agent - `binding.requester`。
 * @returns {{provider: string, model: string, source: 'request-header' | 'agent-options'} | undefined}
 */
export function parentModelOf(agent) {
  let header;
  try {
    header = agent?.session?.requestHeader?.();
  } catch {
    header = undefined;
  }
  const config = header?.config;
  if (typeof config?.provider === 'string' && config.provider.length > 0 && typeof config?.model === 'string' && config.model.length > 0) {
    return { provider: config.provider, model: config.model, source: 'request-header' };
  }
  const options = agent?.options;
  if (typeof options?.provider === 'string' && options.provider.length > 0 && typeof options?.model === 'string' && options.model.length > 0) {
    return { provider: options.provider, model: options.model, source: 'agent-options' };
  }
  return undefined;
}

/**
 * 结构化父模型映射查找（design §6.1/§6.2）：先精确匹配 provider+model，再匹配 provider=null 的通用
 * model；重复条件不按行顺序猜测，直接报可见配置错误。
 * @param {unknown} rules
 * @param {{provider: string, model: string} | undefined} parent
 * @returns {{choice: {provider: string, model: string, effort: string}, match: object} | {error: 'duplicate-parent-rule', key: string} | undefined}
 */
export function matchParentModelRules(rules, parent) {
  if (!Array.isArray(rules)) return undefined;
  const seen = new Set();
  let duplicateKey;
  for (const rule of rules) {
    const provider = normalizeRuleProvider(rule?.match?.provider);
    if (provider === undefined) continue;
    const model = typeof rule?.match?.model === 'string' ? rule.match.model.trim() : '';
    if (model.length === 0) continue;
    const key = parentModelRuleKey(provider, model);
    if (seen.has(key)) duplicateKey = model;
    seen.add(key);
  }
  if (duplicateKey !== undefined) return { error: 'duplicate-parent-rule', key: duplicateKey };
  if (parent === undefined || typeof parent.model !== 'string' || parent.model.length === 0) return undefined;
  let generic;
  for (const rule of rules) {
    const provider = normalizeRuleProvider(rule?.match?.provider);
    if (provider === undefined) continue;
    const model = typeof rule?.match?.model === 'string' ? rule.match.model.trim() : '';
    if (model !== parent.model) continue;
    const target = {
      provider: typeof rule?.target?.provider === 'string' ? rule.target.provider.trim() : '',
      model: typeof rule?.target?.model === 'string' ? rule.target.model.trim() : '',
      effort: typeof rule?.effort === 'string' ? rule.effort.trim() : '',
    };
    if (provider !== null) {
      if (provider === parent.provider) return { choice: target, match: { provider, model } };
      continue;
    }
    if (generic === undefined) generic = { choice: target, match: { provider: null, model } };
  }
  return generic;
}

/**
 * 旧 `byParentModel` 兼容读取（design §6.2）：纯 model id 键按通用条件；含斜杠的旧键去掉首个 provider
 * 段后按完整 model id 匹配。同一个 model 的多个旧全引用键选择值不一致时按歧义处理，不猜赢家。
 * @param {unknown} table
 * @param {{provider: string, model: string} | undefined} parent
 * @returns {{choice: {provider: string, model: string, effort: string} | undefined, conflict: boolean}}
 */
export function lookupLegacyByParentModel(table, parent) {
  if (table === null || typeof table !== 'object' || parent === undefined || typeof parent.model !== 'string') {
    return { choice: undefined, conflict: false };
  }
  const direct = normalizeModelChoice(table[parent.model]);
  if (direct?.kind === 'set') return { choice: direct, conflict: false };
  let agreed;
  let conflict = false;
  for (const [key, value] of Object.entries(table)) {
    const slash = key.indexOf('/');
    if (slash <= 0 || slash === key.length - 1) continue;
    if (key.slice(slash + 1) !== parent.model) continue;
    const hit = normalizeModelChoice(value);
    if (hit?.kind !== 'set') continue;
    if (agreed === undefined) agreed = hit;
    else if (agreed.provider !== hit.provider || agreed.model !== hit.model || agreed.effort !== hit.effort) conflict = true;
  }
  return { choice: conflict ? undefined : agreed, conflict: conflict && agreed !== undefined };
}

/**
 * 计算推理强度：显式且支持则用；显式不支持时不传并留痕；未指定时支持 low 就用 low，否则不传。
 * @param {object | undefined} modelInfo - `resolveModelInfo` 结果。
 * @param {string} explicit
 * @returns {{effort: string, unsupported: boolean}}
 */
export function pickReasoningEffort(modelInfo, explicit) {
  const efforts = Array.isArray(modelInfo?.reasoning?.efforts) ? modelInfo.reasoning.efforts : [];
  const supports = (id) => efforts.some((entry) => entry?.id === id);
  if (typeof explicit === 'string' && explicit.length > 0) {
    return supports(explicit) ? { effort: explicit, unsupported: false } : { effort: EFFORT_NONE, unsupported: true };
  }
  return supports('low') ? { effort: 'low', unsupported: false } : { effort: EFFORT_NONE, unsupported: false };
}

/** 认证/登录类失败码；用于把目录解析失败区分为“登录缺失”。 */
const AUTH_CODES = new Set([
  'AUTH', 'AUTHENTICATION', 'UNAUTHORIZED', 'FORBIDDEN', 'API_KEY', 'INVALID_API_KEY', 'MISSING_API_KEY',
  'NO_CREDENTIAL', 'NO_CREDENTIALS', 'LOGIN_REQUIRED', 'NOT_LOGGED_IN', 'CREDENTIALS_MISSING',
]);

/** 判断一个模型目录解析错误是否属于登录/凭据缺失。 */
function isAuthFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const failureCode = typeof error?.failure?.code === 'string' ? error.failure.code : '';
  const status = error?.status ?? error?.failure?.status;
  return AUTH_CODES.has(code) || AUTH_CODES.has(failureCode) || status === 401 || status === 403;
}

/** 路由失败结果。 */
function failure(code, detail, notes) {
  return { ok: false, code, ...(detail === undefined ? {} : { detail }), notes };
}

/**
 * 解析并校验一条候选路由。
 * @param {object} input
 * @returns {Promise<object>}
 */
async function validateCandidate({ llm, reviewer, toolSupport, signal, layer, choice, match, fallbackProvider }) {
  const normalized = normalizeModelChoice(choice);
  if (normalized === undefined || normalized.kind !== 'set') return { ok: false, code: 'unparsable-model-reference' };
  const provider = normalized.provider;
  const model = normalized.model;
  if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) {
    return { ok: false, code: 'unparsable-model-reference' };
  }
  if (typeof llm.listProviders === 'function') {
    let providers;
    try {
      providers = llm.listProviders();
    } catch (error) {
      return { ok: false, code: 'catalog-empty', detail: String(error?.message ?? error) };
    }
    if (Array.isArray(providers)) {
      if (providers.length === 0) return { ok: false, code: 'catalog-empty' };
      if (!providers.some((entry) => entry?.id === provider)) return { ok: false, code: 'unknown-provider', detail: `${provider}/${model}` };
    }
  }
  const capability = toolSupport?.get?.(provider, model);
  if (capability === 'unsupported') return { ok: false, code: 'tools-unsupported', detail: `${provider}/${model}` };
  if (typeof llm.resolveModelInfo !== 'function') return { ok: false, code: 'model-unresolved', detail: 'resolveModelInfo unavailable' };
  let modelInfo;
  try {
    modelInfo = await llm.resolveModelInfo(provider, model, signal);
  } catch (error) {
    if (isAuthFailure(error)) return { ok: false, code: 'login-missing', detail: String(error?.message ?? error) };
    return { ok: false, code: 'model-unresolved', detail: String(error?.message ?? error?.code ?? error) };
  }
  if (modelInfo === null || typeof modelInfo !== 'object') return { ok: false, code: 'model-unresolved', detail: `${provider}/${model}` };
  const plan = planWindow({
    contextWindow: modelInfo.context?.contextWindow,
    defaultMaxTokens: modelInfo.defaultMaxTokens,
    maxTokens: reviewer?.maxTokens,
  });
  if (plan.infeasible === true) return { ok: false, code: 'window-cannot-fit', detail: plan.notes.at(-1) };
  const effortPick = pickReasoningEffort(modelInfo, normalized.effort);
  const notes = [];
  if (effortPick.unsupported) notes.push({ layer, code: 'effort-unsupported', detail: choice.effort });
  return {
    ok: true,
    route: {
      layer,
      provider,
      model,
      effort: effortPick.effort,
      effortRequested: typeof normalized.effort === 'string' && normalized.effort.length > 0 ? normalized.effort : undefined,
      followParent: layer === 'follow-parent',
      match,
      modelInfo,
      contextWindow: modelInfo.context?.contextWindow,
      defaultMaxTokens: modelInfo.defaultMaxTokens,
      plan,
      toolSupport: capability ?? 'unknown',
      notes,
    },
    notes,
  };
}

/** 已拆开的引用含 provider 与 model 两个字段；缺一则不是可绑定的路由。 */
function boundRouteOf(bound) {
  if (bound === null || bound === undefined || typeof bound !== 'object') return undefined;
  const provider = typeof bound.provider === 'string' ? bound.provider.trim() : '';
  const model = typeof bound.model === 'string' ? bound.model.trim() : '';
  if (provider.length === 0 || model.length === 0) return undefined;
  // `effortRequested` 是进入时用户显式要求的强度；已挑好的 `effort`（可能是 `none`）不当作显式要求重验。
  const effort = typeof bound.effortRequested === 'string' ? bound.effortRequested.trim() : '';
  return { provider, model, effort, layer: typeof bound.layer === 'string' && bound.layer.length > 0 ? bound.layer : 'bound', match: bound.match };
}

/**
 * 解析本次审查的实际路由（不发起模型调用）。
 *
 * `bound` 是请求进入时（排队前）已绑定的路由快照 `{provider, model, effort, effortRequested, layer, match}`
 * （design §6.6、§9.2：在途请求保持进入时的路由快照）。传入时只重新校验这一条候选（目录、工具能力、
 * 窗口），不再读取会话选择、父映射或全局默认，因此排队期间的模型选择变化只作用于后续请求；候选在
 * 审查时不再可用则按该候选的失败码结束，不换成别的路由。传入 `bound` 但没有可绑定的 provider/model
 * （进入时解析失败）时返回 `fallbackReason` 指定的失败。未传入 `bound` 时按三层选择完整解析。
 * @param {object} input
 * @param {object} input.llm - 宿主 `ctx.llm`。
 * @param {object} input.reviewer - 生效配置的 `reviewer` 分节。
 * @param {unknown} [input.sessionChoice] - 会话级选择（未设置/清除时为 undefined）。
 * @param {{provider: string, model: string} | undefined} [input.parent] - 执行模型。
 * @param {{get: Function}} [input.toolSupport] - 进程内工具能力表。
 * @param {AbortSignal} [input.signal]
 * @param {object} [input.bound] - 进入时绑定的路由快照。
 * @returns {Promise<{ok: true, route: object, notes: object[], bound?: boolean} | {ok: false, code: string, detail?: string, notes: object[]}>}
 */
export async function resolveReviewerRoute(input) {
  const { llm, reviewer, sessionChoice, parent, toolSupport, signal, bound } = input;
  const notes = [];
  // 路由快照的 requested 部分（design §6.1、§8.4）：选择层给出的目标（回退前）与回退原因；
  // 与 actual 同出一份快照，记录不另行解析。
  let requested;
  let fallbackReason;
  const rememberRequested = (choice) => {
    if (requested !== undefined) return;
    const normalized = normalizeModelChoice(choice);
    if (normalized === undefined || normalized.kind !== 'set') return;
    requested = { provider: normalized.provider, model: normalized.model };
  };
  const markFallback = (reason) => {
    if (fallbackReason === undefined && typeof reason === 'string' && reason.length > 0) fallbackReason = reason;
  };
  const snapshotFields = () => ({
    ...(requested === undefined ? {} : { requestedProvider: requested.provider, requestedModel: requested.model }),
    ...(fallbackReason === undefined ? {} : { fallbackReason }),
  });
  const failureSnapshot = (code, detail) => ({ ...failure(code, detail, notes), ...snapshotFields() });
  if (llm === null || llm === undefined) return failureSnapshot('no-llm', undefined);

  if (bound !== null && bound !== undefined && typeof bound === 'object') {
    const fixed = boundRouteOf(bound);
    const boundRequested = typeof bound.requestedProvider === 'string' && typeof bound.requestedModel === 'string'
      ? { provider: bound.requestedProvider, model: bound.requestedModel }
      : undefined;
    if (fixed === undefined) {
      const reason = typeof bound.fallbackReason === 'string' && bound.fallbackReason.length > 0 ? bound.fallbackReason : 'route-unbound';
      return {
        ...failure(reason, bound.fallbackReason, notes),
        ...(boundRequested === undefined ? {} : { requestedProvider: boundRequested.provider, requestedModel: boundRequested.model }),
        fallbackReason: reason,
      };
    }
    const checked = await validateCandidate({ llm, reviewer, toolSupport, signal, layer: fixed.layer, choice: { provider: fixed.provider, model: fixed.model, effort: fixed.effort }, match: fixed.match });
    if (checked.ok === true) {
      const route = { ...checked.route };
      // 在途请求优先保持进入时的快照（design §6.1）：推理强度与窗口规划不因排队期间目录/配置变化而换值。
      if (typeof bound.effort === 'string' && bound.effort.length > 0) route.effort = bound.effort;
      if (typeof bound.effortRequested === 'string') route.effortRequested = bound.effortRequested;
      if (Number.isFinite(bound.contextWindow)) route.contextWindow = bound.contextWindow;
      if (Number.isFinite(bound.defaultMaxTokens)) route.defaultMaxTokens = bound.defaultMaxTokens;
      if (bound.plan !== null && typeof bound.plan === 'object') route.plan = bound.plan;
      if (typeof bound.toolSupport === 'string') route.toolSupport = bound.toolSupport;
      return {
        ok: true,
        route: {
          ...route,
          ...(boundRequested === undefined ? {} : { requestedProvider: boundRequested.provider, requestedModel: boundRequested.model }),
          ...(typeof bound.fallbackReason === 'string' && bound.fallbackReason.length > 0 ? { fallbackReason: bound.fallbackReason } : {}),
        },
        notes: [...notes, ...(checked.notes ?? [])],
        bound: true,
      };
    }
    notes.push({ layer: fixed.layer, code: checked.code, detail: checked.detail });
    return {
      ...failure(checked.code, checked.detail, notes),
      ...(boundRequested === undefined ? {} : { requestedProvider: boundRequested.provider, requestedModel: boundRequested.model }),
      ...(fallbackReason === undefined ? {} : { fallbackReason }),
    };
  }

  const useGlobal = async () => {
    const global = normalizeModelChoice(reviewer?.model);
    if (global?.kind === 'invalid') return failureSnapshot('reviewer-config-invalid', `reviewer.model: ${global.reason}`);
    if (global?.kind === 'set') {
      rememberRequested(global);
      const checked = await validateCandidate({ llm, reviewer, toolSupport, signal, layer: 'global', choice: global });
      if (checked.ok === true) return { ok: true, route: { ...checked.route, ...snapshotFields() }, notes: [...notes, ...(checked.notes ?? [])] };
      notes.push({ layer: 'global', code: checked.code, detail: checked.detail });
      markFallback(`global:${checked.code}`);
      if (checked.code === 'tools-unsupported') return failureSnapshot('tools-unsupported', checked.detail);
      return failureSnapshot('global-model-unavailable', checked.detail ?? checked.code);
    }
    if (parent === undefined) {
      markFallback('no-model-configured');
      return failureSnapshot('no-model-configured', undefined);
    }
    const followed = normalizeModelChoice(parent);
    rememberRequested(followed);
    const checked = await validateCandidate({ llm, reviewer, toolSupport, signal, layer: 'follow-parent', choice: followed, fallbackProvider: parent.provider });
    if (checked.ok === true) return { ok: true, route: { ...checked.route, ...snapshotFields() }, notes: [...notes, ...(checked.notes ?? [])] };
    notes.push({ layer: 'follow-parent', code: checked.code, detail: checked.detail });
    markFallback(`follow-parent:${checked.code}`);
    if (checked.code === 'tools-unsupported') return failureSnapshot('tools-unsupported', checked.detail);
    return failureSnapshot('execution-model-unavailable', checked.detail ?? checked.code);
  };

  const selected = normalizeModelChoice(sessionChoice);
  if (selected?.kind === 'invalid') {
    notes.push({ layer: 'session', code: 'unparsable-model-reference', detail: selected.reason });
    markFallback('session:unparsable-model-reference');
    return useGlobal();
  }
  if (selected?.kind === 'set') {
    rememberRequested(selected);
    const checked = await validateCandidate({ llm, reviewer, toolSupport, signal, layer: 'session', choice: selected });
    if (checked.ok === true) return { ok: true, route: { ...checked.route, ...snapshotFields() }, notes: [...notes, ...(checked.notes ?? [])] };
    notes.push({ layer: 'session', code: checked.code, detail: checked.detail });
    markFallback(`session:${checked.code}`);
    return useGlobal();
  }

  const mapped = matchParentModelRules(reviewer?.parentModelRules, parent);
  if (mapped?.error !== undefined) return failureSnapshot('duplicate-parent-rule', mapped.key);
  let choice = mapped?.choice;
  let match = mapped?.match;
  if (choice === undefined) {
    const legacy = lookupLegacyByParentModel(reviewer?.byParentModel, parent);
    if (legacy.conflict) notes.push({ layer: 'parent-map', code: 'legacy-alias-conflict' });
    if (legacy.choice !== undefined) {
      choice = legacy.choice;
      match = { provider: null, model: parent?.model, legacy: true };
    } else if (legacy.conflict) {
      markFallback('parent-map:legacy-alias-conflict');
    }
  }
  if (choice !== undefined) {
    rememberRequested(choice);
    const checked = await validateCandidate({ llm, reviewer, toolSupport, signal, layer: 'parent-map', choice, match, fallbackProvider: parent?.provider });
    if (checked.ok === true) return { ok: true, route: { ...checked.route, ...snapshotFields() }, notes: [...notes, ...(checked.notes ?? [])] };
    notes.push({ layer: 'parent-map', code: checked.code, detail: checked.detail });
    markFallback(`parent-map:${checked.code}`);
    return useGlobal();
  }
  return useGlobal();
}

/** 进程内工具能力表：键为完整 provider/model，值 `'supported'` 或 `'unsupported'`；缺席＝unknown。 */
export function createToolSupportTable() {
  const table = new Map();
  const keyOf = (provider, model) => `${provider}\u0000${model}`;
  return {
    get(provider, model) {
      return table.get(keyOf(provider, model));
    },
    set(provider, model, value) {
      if (value !== 'supported' && value !== 'unsupported') return;
      table.set(keyOf(provider, model), value);
    },
    entries() {
      return [...table.entries()].map(([key, value]) => {
        const [provider, model] = key.split('\u0000');
        return { provider, model, value };
      });
    },
  };
}

/**
 * 模型路由级并发窗口（design §7.4 的 `concurrency.models` 维度）。未列出的路由无额外限制；`max=0`
 * 表示该路由没有执行位，等待到截止仍无槽位时以超时结束。容量放宽会主动唤醒等待者，收紧不抢占在途。
 *
 * W6 的调度器可在启动审查前使用同一实例完成三维排队；W5 的审查器在未注入共享实例时用它限制
 * 实际模型调用。若 W6 已在启动前取得槽位，应传入 `modelLimiter: false` 或预占用的同一实例，避免
 * 同一路由被重复计数。
 * @param {object} [deps]
 * @param {() => number} [deps.now]
 * @returns {object}
 */
export function createModelLimiter(deps = {}) {
  const now = deps.now ?? Date.now;
  /** @type {{provider: string, model: string, max: number}[]} */
  let rows = [];
  const active = new Map();
  /** @type {Array<{key: string, route: object, resolve: Function, reject: Function, timer?: any, onAbort?: Function, settled: boolean}>} */
  const waiters = [];
  const keyOf = (route) => `${route.provider}\u0000${route.model}`;

  const limitOf = (route) => {
    const row = rows.find((entry) => entry.provider === route.provider && entry.model === route.model);
    return row === undefined ? Number.POSITIVE_INFINITY : row.max;
  };

  const cleanup = (waiter) => {
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    if (waiter.onAbort !== undefined) waiter.signal?.removeEventListener?.('abort', waiter.onAbort);
  };

  const grant = (waiter) => {
    waiter.settled = true;
    cleanup(waiter);
    const key = waiter.key;
    active.set(key, (active.get(key) ?? 0) + 1);
    let released = false;
    waiter.resolve(() => {
      if (released) return;
      released = true;
      active.set(key, Math.max(0, (active.get(key) ?? 1) - 1));
      wake();
    });
  };

  const wake = () => {
    for (let index = 0; index < waiters.length;) {
      const waiter = waiters[index];
      if (waiter.settled) {
        waiters.splice(index, 1);
        continue;
      }
      const limit = limitOf(waiter.route);
      if ((active.get(waiter.key) ?? 0) < limit) {
        waiters.splice(index, 1);
        grant(waiter);
        continue;
      }
      index += 1;
    }
  };

  /**
   * 更新路由容量。`max` 必须是自然数；未列出的路由无限。
   * @param {unknown} models
   */
  function update(models) {
    if (!Array.isArray(models)) {
      rows = [];
      wake();
      return;
    }
    rows = models
      .filter((row) => typeof row?.provider === 'string' && row.provider.length > 0 && typeof row.model === 'string' && row.model.length > 0)
      .map((row) => ({ provider: row.provider, model: row.model, max: Number.isSafeInteger(row.max) && row.max >= 0 ? row.max : 0 }));
    wake();
  }

  /**
   * 等待一个执行位。
   * @param {{provider: string, model: string}} route
   * @param {{signal?: AbortSignal, deadlineAt?: number}} [options]
   * @returns {Promise<() => void>} 释放函数
   */
  function acquire(route, options = {}) {
    const signal = options.signal;
    const deadlineAt = typeof options.deadlineAt === 'number' && Number.isFinite(options.deadlineAt) ? options.deadlineAt : undefined;
    const key = keyOf(route);
    if (signal?.aborted === true) return Promise.reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }));
    if ((active.get(key) ?? 0) < limitOf(route) && waiters.length === 0) {
      active.set(key, (active.get(key) ?? 0) + 1);
      let released = false;
      return Promise.resolve(() => {
        if (released) return;
        released = true;
        active.set(key, Math.max(0, (active.get(key) ?? 1) - 1));
        wake();
      });
    }
    return new Promise((resolve, reject) => {
      const waiter = { key, route: { provider: route.provider, model: route.model }, resolve, reject, settled: false, signal };
      if (deadlineAt !== undefined) {
        const delay = Math.max(0, deadlineAt - now());
        waiter.timer = setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          cleanup(waiter);
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(Object.assign(new Error('model capacity wait timed out'), { code: 'timeout' }));
        }, delay);
        waiter.timer.unref?.();
      }
      waiter.onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        cleanup(waiter);
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(Object.assign(new Error('model capacity wait aborted'), { code: 'cancelled' }));
      };
      signal?.addEventListener?.('abort', waiter.onAbort, { once: true });
      waiters.push(waiter);
      wake();
    });
  }

  return {
    update,
    acquire,
    limitOf,
    state: () => ({
      rows: rows.map((row) => ({ ...row })),
      active: [...active.entries()].map(([key, count]) => ({ key: key.replace('\u0000', '/'), count })),
      queued: waiters.filter((waiter) => waiter.settled !== true).length,
    }),
  };
}
