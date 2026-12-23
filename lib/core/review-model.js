/**
 * 审查模型路由（design §6.1、§6.2、§6.3、§9.2）。
 *
 * 五种来源按固定顺序解析（需求 §5.1）：会话选择 → 实际委派根的显式选择 → 执行模型匹配规则
 * （`reviewer.parentModelRules`）→ 全局默认（`reviewer.model`）→ 执行模型。任一更高层选出的目标不可用时
 * 记录原因并直接回退全局默认（不在其余层级间逐层回退）；全局默认已设置但不可用不再换模型；
 * 全局默认为空才跟随执行模型。W6 在请求进入（排队前）时解析一次并把快照绑定到请求，审查
 * 开始时只校验该快照，不重新选择；完成路由绑定后的内部重试不重新解析、不换供应商。
 *
 * 只有 `origin === 'subagent'` 的会话使用根选择，且只继承根会话的**显式**选择及推理强度；根经规则、
 * 全局默认或跟随得到的结果不继承，中间层代理的本会话选择不传给下级。旧 `reviewer.byParentModel`
 * 不读取、不导入（design §6.2、§9.3）。
 *
 * 本模块不发起模型调用；它只返回路由快照、目录窗口信息、推理强度选择、工具能力与降级记录，供
 * W5 的调用循环、W6 的调度与 bridge 的状态服务共用。模型引用归一只有本文件一份实现（design §12.3）。
 *
 * @module dsh-approve-for-me/core/review-model
 */
import { parentModelRuleKey, normalizeRuleProvider } from '../config.js';
import { planWindow } from './context-assembly.js';

/** 显式推理强度无效时的记录标记。 */
export const EFFORT_NONE = 'none';

/** 路由快照的来源层闭集（design §6.1）：记录 `modelSource` 与设置页按此取值。 */
export const ROUTE_LAYERS = Object.freeze(['session', 'root', 'parent-map', 'global', 'follow-parent', 'unavailable']);

/**
 * 归一模型选择：接受 `provider/model` 字符串、`{model, effort}` 对象，或已拆开的 `{provider, model, effort}`
 * （根选择、规则目标、请求头的执行模型；旧会话形态也接受 `kind:'set'`）。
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
 * 取得发起本次审批的执行模型：当前请求头的 config 优先，缺失时退回 agent.options
 * （`Session.requestHeader()`，design §6.1 第 3 项；Session Store 卸载后返回 `undefined`）。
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
 * 执行模型匹配规则查找（design §6.1 第 3 项／§6.2）：先精确匹配 provider+model，再匹配 provider=null 的通用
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
 * 计算推理强度：显式且支持则用；显式不支持时不传并留痕；未指定（自动）时返回 `EFFORT_NONE`，
 * 不代选 `low`，由 DSH 或模型服务按自身默认处理（需求 §5.1、design §6.3）。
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
  return { effort: EFFORT_NONE, unsupported: false };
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
async function validateCandidate({ llm, reviewer, toolSupport, signal, layer, choice, match }) {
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
 * （design §6.1、§6.6：在途请求保持进入时的路由快照）。传入时只重新校验这一条候选（目录、工具能力、
 * 窗口），不再读取会话选择、根选择、规则或全局默认，因此排队期间的模型选择变化只作用于后续请求；候选在
 * 审查时不再可用则按该候选的失败码结束，不换成别的路由。传入 `bound` 但没有可绑定的 provider/model
 * （进入时解析失败）时返回 `fallbackReason` 指定的失败。未传入 `bound` 时按五种来源完整解析。
 * @param {object} input
 * @param {object} input.llm - 宿主 `ctx.llm`。
 * @param {object} input.reviewer - 生效配置的 `reviewer` 分节。
 * @param {unknown} [input.sessionChoice] - 本会话的显式选择（未设置/清除时为 undefined）。
 * @param {unknown} [input.rootChoice] - 实际委派根的显式选择 `{provider, model, effort?}`；只有 `origin === 'subagent'`
 *   的会话由调用方传入，独立会话传 `undefined`。只继承根的显式选择，不继承根经规则/默认/跟随得到的结果。
 * @param {{provider: string, model: string} | undefined} [input.parent] - 执行模型（发起本次调用的代理自己的模型）。
 * @param {{get: Function}} [input.toolSupport] - 进程内工具能力表。
 * @param {AbortSignal} [input.signal]
 * @param {object} [input.bound] - 进入时绑定的路由快照。
 * @returns {Promise<{ok: true, route: object, notes: object[], bound?: boolean} | {ok: false, code: string, detail?: string, notes: object[]}>}
 */
export async function resolveReviewerRoute(input) {
  const { llm, reviewer, sessionChoice, rootChoice, parent, toolSupport, signal, bound } = input;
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

  // 第 1 层：本会话的显式选择。候选不可用或引用不可解析时直退全局默认，不落入根选择或规则层
  // （需求 §5.1／design §6.1：任一层不可用不在其余层级间逐层回退）。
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

  // 第 2 层：实际委派根的显式选择（只对 origin === 'subagent' 的会话由调用方传入）。根选择可用即采用；
  // 不可用时同样只回退全局默认，不试规则层（design §6.1 第 2 项、第 884 行）。
  const fromRoot = normalizeModelChoice(rootChoice);
  if (fromRoot?.kind === 'invalid') {
    notes.push({ layer: 'root', code: 'unparsable-model-reference', detail: fromRoot.reason });
    markFallback('root:unparsable-model-reference');
    return useGlobal();
  }
  if (fromRoot?.kind === 'set') {
    rememberRequested(fromRoot);
    const checked = await validateCandidate({ llm, reviewer, toolSupport, signal, layer: 'root', choice: fromRoot });
    if (checked.ok === true) return { ok: true, route: { ...checked.route, ...snapshotFields() }, notes: [...notes, ...(checked.notes ?? [])] };
    notes.push({ layer: 'root', code: checked.code, detail: checked.detail });
    markFallback(`root:${checked.code}`);
    return useGlobal();
  }

  // 第 3 层：执行模型匹配规则（design §6.1 第 3 项）。命中规则的目标不可用时直接回退全局默认，不试其他映射行。
  const mapped = matchParentModelRules(reviewer?.parentModelRules, parent);
  if (mapped?.error !== undefined) return failureSnapshot('duplicate-parent-rule', mapped.key);
  if (mapped?.choice !== undefined) {
    rememberRequested(mapped.choice);
    const checked = await validateCandidate({ llm, reviewer, toolSupport, signal, layer: 'parent-map', choice: mapped.choice, match: mapped.match, fallbackProvider: parent?.provider });
    if (checked.ok === true) return { ok: true, route: { ...checked.route, ...snapshotFields() }, notes: [...notes, ...(checked.notes ?? [])] };
    notes.push({ layer: 'parent-map', code: checked.code, detail: checked.detail });
    markFallback(`parent-map:${checked.code}`);
    return useGlobal();
  }
  return useGlobal();
}

/** 暂时性工具能力失败（transient）自动重探的间隔（design §9.2 第 5 条）：10 分钟。 */
export const TOOL_SUPPORT_RETRY_MS = 600_000;

/**
 * 进程内工具能力表（design §9.2 第 5 条）：键为完整 provider/model，值 `'supported'` 或 `'unsupported'`；
 * 缺席＝unknown。条目内部保存 `{value, kind, at}`：
 * - `kind = 'definitive'`（模型明确拒绝工具，如 HTTP 400 / 稳定工具拒绝码）：保持到进程重启，不自动恢复；
 * - `kind = 'transient'`（5xx、连接类、未明确的工具调用解析失败）：`TOOL_SUPPORT_RETRY_MS` 后过期，且
 *   `llm/models-updated` 目录刷新时由 `invalidateTransient()` 立即失效，下一次审查重新带工具探测。
 * 过期只在读取时判定并删除，每次失效只探一次；再次失败按新 `kind` 重新记录。
 * `set(provider, model, value, kind)` 保持旧签名兼容：`unsupported` 未给 `kind` 时按 `definitive`。
 * @param {{now?: () => number}} [deps]
 */
export function createToolSupportTable(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const table = new Map();
  const keyOf = (provider, model) => `${provider}\u0000${model}`;
  const liveEntryOf = (key, entry, at = now()) => {
    if (entry === undefined) return undefined;
    if (entry.value === 'unsupported' && entry.kind === 'transient' && at - entry.at >= TOOL_SUPPORT_RETRY_MS) {
      table.delete(key);
      return undefined;
    }
    return entry;
  };
  return {
    get(provider, model) {
      const key = keyOf(provider, model);
      return liveEntryOf(key, table.get(key))?.value;
    },
    set(provider, model, value, kind) {
      if (value !== 'supported' && value !== 'unsupported') return;
      const entryKind = value === 'unsupported' && kind === 'transient' ? 'transient' : 'definitive';
      table.set(keyOf(provider, model), { value, kind: entryKind, at: now() });
    },
    /** `llm/models-updated`：只让 transient 失效重探；definitive 不自动恢复。 */
    invalidateTransient() {
      for (const [key, entry] of [...table.entries()]) {
        if (entry.value === 'unsupported' && entry.kind === 'transient') table.delete(key);
      }
    },
    entries() {
      const at = now();
      return [...table.entries()].flatMap(([key, raw]) => {
        const entry = liveEntryOf(key, raw, at);
        if (entry === undefined) return [];
        const [provider, model] = key.split('\u0000');
        return [{ provider, model, value: entry.value, kind: entry.kind, at: entry.at }];
      });
    },
  };
}

/** 路由明确拒绝调查工具（`tools-unsupported`）时给用户的原因文案；客户端按 `reason` 原样呈现。 */
export const TOOLS_UNSUPPORTED_REASON = '所选模型不支持本次审查需要的调查工具。';

/**
 * 路由失败码到用户可见原因的映射；未列出的码保留原码作为原因，不编造解释。
 * 审批路径（design §6.1）与状态服务共用，保证页面说的原因就是审批实际回退的原因。
 * @param {string} code - `resolveReviewerRoute` 的失败码或 note 码。
 * @returns {string} 原因文案。
 */
export function routeIssueReason(code) {
  switch (code) {
    case 'tools-unsupported':
      return TOOLS_UNSUPPORTED_REASON;
    case 'unknown-provider':
      return '所选模型的供应商未注册。';
    case 'catalog-empty':
      return '模型目录为空或读取失败。';
    case 'login-missing':
      return '所选模型需要登录，当前没有可用凭据。';
    case 'model-unresolved':
      return '模型目录无法解析所选模型。';
    case 'window-cannot-fit':
      return '所选模型的上下文窗口放不下本次审查所需材料。';
    case 'unparsable-model-reference':
      return '候选模型引用不可解析。';
    case 'duplicate-parent-rule':
      return '执行模型匹配规则存在重复匹配条件。';
    case 'reviewer-config-invalid':
      return '全局默认审查模型配置无效。';
    case 'no-llm':
      return '宿主没有可用的模型目录服务。';
    case 'no-model-configured':
      return '没有可用的审查模型：全局默认未设置且执行助手当前模型不可得。';
    case 'global-model-unavailable':
      return '全局默认审查模型不可用。';
    case 'execution-model-unavailable':
      return '执行助手当前模型不可用。';
    case 'session-choice-unreadable':
      return '会话审查模型选择记录无法读取，请重新选择审查模型后再审批。';
    case 'session-choice-damaged':
      return '会话审查模型选择记录已损坏，请重新选择审查模型后再审批。';
    case 'model-unresolved-failure':
    case 'route-unbound':
      return '审查路由未能绑定。';
    default:
      return typeof code === 'string' && code.length > 0 ? code : 'unknown';
  }
}

/**
 * 状态服务的路由解析入口：与审批实际路由**同一函数**（{@link resolveReviewerRoute}），含五种来源、
 * 全局回退与工具能力表。把它的返回折成 `getState` 需要的形状：实际接收方、回退前目标、回退原因与
 * 逐层说明。每次调用现读目录与能力表，目录／执行模型／选择更新后下一次查询即重新解析。
 * @param {object} input - 入参（与 `resolveReviewerRoute` 同名）。
 * @returns {Promise<{ok: boolean, layer: string, provider?: string, model?: string, effort: string,
 *   requestedProvider?: string, requestedModel?: string, fallbackReason?: string,
 *   match?: {provider: string | null, model: string}, reasonCode?: string, reason?: string}>}
 */
export async function resolveStateRoute({ llm, reviewer, sessionChoice, rootChoice, parent, toolSupport }) {
  let result;
  try {
    result = await resolveReviewerRoute({ llm, reviewer, sessionChoice, rootChoice, parent, toolSupport });
  } catch (error) {
    process.stderr?.write?.(`approve-for-me: getState 路由解析失败：${error instanceof Error ? error.message : String(error)}\n`);
    return { ok: false, layer: 'unavailable', effort: 'none', reasonCode: 'resolve-route-failed', reason: `resolve-route-failed: ${String(error?.message ?? error)}` };
  }
  const notes = Array.isArray(result.notes) ? result.notes : [];
  /** 规则层命中规则的条件（设置页按它把说明配到对应行，design §7.2）：通用规则为 `provider:null`。 */
  const matchOf = (value) => (value !== null && typeof value === 'object' && typeof value.model === 'string'
    ? { provider: typeof value.provider === 'string' ? value.provider : null, model: value.model }
    : undefined);
  // 规则层目标被跳过后回退到全局时 `route.match` 不在（route 是全局层）：按同一查找取回命中规则的条件。
  const skippedMatch = notes[0]?.layer === 'parent-map' ? matchOf(matchParentModelRules(reviewer?.parentModelRules, parent)?.match) : undefined;
  if (result.ok !== true) {
    const code = typeof result.code === 'string' && result.code.length > 0 ? result.code : 'unavailable';
    const requested = typeof result.requestedProvider === 'string' ? { requestedProvider: result.requestedProvider, requestedModel: result.requestedModel } : {};
    const fallback = typeof result.fallbackReason === 'string' && result.fallbackReason.length > 0 ? { fallbackReason: result.fallbackReason } : {};
    return { ok: false, layer: 'unavailable', effort: 'none', ...requested, ...fallback, ...(skippedMatch === undefined ? {} : { match: skippedMatch }), reasonCode: code, reason: routeIssueReason(code), notes };
  }
  const route = result.route;
  // 成功结果的 requested/fallbackReason 挂在 route 上（与失败结果挂在 result 本身不同）。
  const requested = typeof route.requestedProvider === 'string' ? { requestedProvider: route.requestedProvider, requestedModel: route.requestedModel } : {};
  const fallback = typeof route.fallbackReason === 'string' && route.fallbackReason.length > 0 ? { fallbackReason: route.fallbackReason } : {};
  const match = matchOf(route.match) ?? skippedMatch;
  return {
    ok: true,
    layer: route.layer,
    provider: route.provider,
    model: route.model,
    effort: route.effort === 'none' ? '' : (route.effort ?? ''),
    ...requested,
    ...fallback,
    ...(match === undefined ? {} : { match }),
    notes,
  };
}

/**
 * 从路由解析的逐层说明里找出回退前目标所在层与失败码（`resolveReviewerRoute` 的 `notes`：
 * `{layer, code, detail}`，第一条被选中层的说明就是回退原因；成功与不可用两种结果都适用）。
 * @param {{fallbackReason?: string, notes?: object[]}} resolution - `resolveStateRoute` 的结果。
 * @returns {{layer: string, code: string} | undefined} 回退说明；没有回退时 `undefined`。
 */
export function fallbackNoteOf(resolution) {
  if (typeof resolution?.fallbackReason !== 'string') return undefined;
  const notes = Array.isArray(resolution.notes) ? resolution.notes : [];
  const note = notes.find((entry) => typeof entry?.layer === 'string' && typeof entry?.code === 'string');
  if (note !== undefined) return { layer: note.layer, code: note.code };
  // 无逐层说明时从 fallbackReason（`<layer>:<code>` 形式）拆出。
  const slash = resolution.fallbackReason.indexOf(':');
  return slash > 0
    ? { layer: resolution.fallbackReason.slice(0, slash), code: resolution.fallbackReason.slice(slash + 1) }
    : { layer: '', code: resolution.fallbackReason };
}

/**
 * 审查模型不可用诊断（design §7.2）：按当前配置与目录惰性求值，逐行推演「该配置目标被选中
 * 且不可用」的直退结果；只呈现可见性，不改变 6.1 的回退语义与解析结果本身。
 *
 * 作用域三类：`global`（全局默认未设置发空默认条目；已设置且不可用发不可用条目）、`rule`
 * （`parentModelRules` 行：空目标与不可解析目标同族原因发条目）、`session`（仅传入会话选择时产生）。
 * 直退终点三态：全局默认已设置且可用 → `global`＋完整引用；已设置但不可用 → `unavailable`＋空串；
 * 未设置 → `follow-parent`（执行模型可用时带其完整引用）。
 * @param {object} options - 入参。
 * @param {object} options.llm - 宿主 `ctx.llm`。
 * @param {object} options.reviewer - 生效配置的 `reviewer` 分节。
 * @param {{kind: string, model?: string, effort?: string} | undefined} options.sessionChoice - 会话级选择。
 * @param {{provider: string, model: string} | undefined} options.parent - 执行模型。
 * @returns {Promise<Array<{scope: string, ruleProvider: string | null, ruleModel: string, configured: string, reason: string, effectiveLayer: string, effectiveModel: string}>>}
 */
export async function collectModelIssues({ llm, reviewer, sessionChoice, parent }) {
  const issues = [];
  const fallbackProvider = parent?.provider;
  const validate = async (ref, effort) => {
    const parsed = parseModelRef(ref, fallbackProvider);
    if (parsed === undefined) return { ok: false, reason: 'unparsable model reference' };
    return validateModelRef(llm, parsed, effort);
  };
  try {
    // 直退终点：全局默认已设置时按它的可用性；未设置时跟随执行模型。
    const globalChoice = normalizeModelChoice(reviewer?.model);
    let mappedChoice;
    let mappedVerdict;
    if (sessionChoice?.kind !== 'set') {
      const mapped = parent === undefined ? undefined : matchParentModelRules(reviewer?.parentModelRules, parent);
      if (mapped?.choice !== undefined) {
        mappedChoice = { model: mapped.choice.model, effort: mapped.choice.effort, provider: mapped.choice.provider };
        mappedVerdict = await validateModelRef(llm, mapped.choice, mapped.choice.effort);
      }
    }
    let fallback;
    let sessionVerdict;
    let globalVerdict;
    if (globalChoice?.kind === 'set') {
      globalVerdict = await validateModelRef(llm, globalChoice, globalChoice.effort);
      const okGlobal = globalVerdict.ok === true;
      const parsedGlobal = parseModelRef(reviewer.model, fallbackProvider);
      fallback = okGlobal && parsedGlobal !== undefined
        ? { effectiveLayer: 'global', effectiveModel: `${parsedGlobal.provider}/${parsedGlobal.model}` }
        : { effectiveLayer: 'unavailable', effectiveModel: '' };
    } else if (parent !== undefined) {
      const parsedParent = parseModelRef(parent.model, parent.provider);
      fallback = parsedParent !== undefined && parent.provider.length > 0
        ? { effectiveLayer: 'follow-parent', effectiveModel: `${parent.provider}/${parent.model}` }
        : { effectiveLayer: 'follow-parent', effectiveModel: '' };
    } else {
      fallback = { effectiveLayer: 'follow-parent', effectiveModel: '' };
    }
    if (globalChoice?.kind !== 'set') {
      issues.push({
        scope: 'global',
        ruleProvider: null,
        ruleModel: '',
        configured: '',
        reason: '',
        effectiveLayer: fallback.effectiveLayer,
        effectiveModel: fallback.effectiveModel,
      });
    } else if (globalVerdict?.ok !== true) {
      issues.push({
        scope: 'global',
        ruleProvider: null,
        ruleModel: '',
        configured: String(reviewer.model),
        reason: globalVerdict?.reason ?? 'unparsable model reference',
        effectiveLayer: 'unavailable',
        effectiveModel: '',
      });
    }
    // 规则行：空目标与不可解析目标同族原因；按行给出不可用原因与直退终点。
    const rows = (Array.isArray(reviewer?.parentModelRules) ? reviewer.parentModelRules : [])
      .map((rule) => {
        const provider = normalizeRuleProvider(rule?.match?.provider);
        const model = typeof rule?.match?.model === 'string' ? rule.match.model.trim() : '';
        if (provider === undefined || model.length === 0) return undefined;
        const target = rule?.target;
        const targetProvider = typeof target?.provider === 'string' ? target.provider.trim() : '';
        const targetModel = typeof target?.model === 'string' ? target.model.trim() : '';
        const choice = targetModel.length === 0 ? undefined : { model: targetProvider.length > 0 ? `${targetProvider}/${targetModel}` : targetModel, effort: typeof rule?.effort === 'string' ? rule.effort.trim() : '' };
        if (choice === undefined) return { provider, model, choice: { model: '', effort: '' }, empty: true };
        return { provider, model, choice };
      })
      .filter((row) => row !== undefined);
    const checked = new Map();
    if (mappedChoice !== undefined && mappedVerdict !== undefined) checked.set(mappedChoice.model, mappedVerdict);
    for (const row of rows) {
      if (row.choice.model.length === 0) {
        issues.push({
          scope: 'rule',
          ruleProvider: row.provider,
          ruleModel: row.model,
          configured: '',
          reason: 'unparsable model reference',
          effectiveLayer: fallback.effectiveLayer,
          effectiveModel: fallback.effectiveModel,
        });
        continue;
      }
      let verdict = checked.get(row.choice.model);
      if (verdict === undefined) {
        verdict = await validate(row.choice.model, row.choice.effort);
        checked.set(row.choice.model, verdict);
      }
      if (verdict.ok !== true) {
        issues.push({
          scope: 'rule',
          ruleProvider: row.provider,
          ruleModel: row.model,
          configured: row.choice.model,
          reason: verdict.reason,
          effectiveLayer: fallback.effectiveLayer,
          effectiveModel: fallback.effectiveModel,
        });
      }
    }
    // 会话作用域：仅有会话选择时产生（会话控件请求）。
    if (sessionChoice?.kind === 'set') {
      const verdict = await validate(sessionChoice.model ?? '', sessionChoice.effort ?? '');
      sessionVerdict = verdict;
      if (verdict.ok !== true) {
        issues.push({
          scope: 'session',
          ruleProvider: null,
          ruleModel: '',
          configured: String(sessionChoice.model ?? ''),
          reason: verdict.reason,
          effectiveLayer: fallback.effectiveLayer,
          effectiveModel: fallback.effectiveModel,
        });
      }
    }
    return issues;
  } catch (error) {
    // 诊断计算失败不产生条目、不伪造原因，只在 stderr 留痕（design §7.2）。
    process.stderr?.write?.(`approve-for-me: modelIssues 计算失败：${error instanceof Error ? error.message : String(error)}\n`);
    return issues;
  }
}

/**
 * 解析 `provider/model` 形式的候选值：按首斜杠切 provider，模型 id 内的斜杠保留。
 * 无有效 provider 段的值整串与 `fallbackProvider` 组合；两者都没有则视为不可用。
 * @param {unknown} value - 配置里的候选值。
 * @param {string | undefined} fallbackProvider - 缺省 provider（执行模型或首个已注册 provider）。
 * @returns {{provider: string, model: string} | undefined} 候选路由。
 */
export function parseModelRef(value, fallbackProvider) {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  const text = value.trim();
  const slash = text.indexOf('/');
  if (slash > 0 && slash < text.length - 1) return { provider: text.slice(0, slash), model: text.slice(slash + 1) };
  if (fallbackProvider === undefined || fallbackProvider.length === 0) return undefined;
  return { provider: fallbackProvider, model: text };
}

/**
 * 校验一个候选路由，并确认期望的档位是否受支持（目录诊断用；不查工具能力表、不做窗口规划）。
 * @param {object} llm - 宿主 `ctx.llm`（`listProviders` / `resolveModelInfo`）。
 * @param {{provider: string, model: string}} candidate - 候选。
 * @param {string | undefined} explicit - 该层显式指定的档位。
 * @returns {Promise<{ok: true, effort: string, degraded: boolean} | {ok: false, reason: string}>} 校验结果。
 */
export async function validateModelRef(llm, candidate, explicit) {
  const providers = llm?.listProviders?.() ?? [];
  if (!providers.some((entry) => entry?.id === candidate.provider)) {
    return { ok: false, reason: `unknown provider ${candidate.provider}` };
  }
  try {
    const info = await llm.resolveModelInfo(candidate.provider, candidate.model);
    const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : [];
    const supports = (id) => efforts.some((entry) => entry?.id === id);
    const effort = typeof explicit === 'string' && explicit.length > 0
      ? (supports(explicit) ? explicit : 'none')
      : 'none';
    const degraded = typeof explicit === 'string' && explicit.length > 0 && !supports(explicit);
    return { ok: true, effort, degraded };
  } catch (error) {
    return { ok: false, reason: `resolveModelInfo failed: ${error instanceof Error ? error.message : String(error)}` };
  }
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
