/**
 * 运行时的阶段闭集与阶段计时账本（design §7.1、§7.5、§8.4）。
 *
 * 一次被接管的审批按 `intake → screened → queued → assembling → reviewing → (rechecking) →
 * waiting-human → settled` 推进；`passthrough` 表示不接管。规则直拒发生在 `screened`，
 * 不写成到达 `review`（需求 §4.3：不把字面命中冒充模型风险分析）。
 *
 * 计时口径（design §7.5、§8.4）：记请求进入为 `t0`、排队开始为 `q0`、排队结束为 `q1`。
 * - `queueMs = q1 - q0`；
 * - `assembleMs`、`reviewMs` 是各阶段自己的跨度：装配（取得运行位后物化材料与路由快照）与模型审查
 *   （模型、工具轮、变化复核）分别累计，装配耗时不并入排队或审查；
 * - `humanWaitMs` 是人工等待阶段的跨度；
 * - `elapsedMs` 是已消耗的审查时间（预算口径）：默认 `(now - t0) - 排队累计`，即装配计入、排队不计入；
 *   `queueCountsTowardReview=true` 时就是 `now - t0`；
 * - 重叠阶段（例如审查中显示的人工卡片）各记各的跨度，不强行相加。
 *
 * 本模块不依赖宿主、文件系统或配置；阶段闭集直接复用 `lib/core/constants.js` 的 `STAGES`，
 * 避免运行记录与 W1 的审批入口各留一份拼写。
 * @module dsh-approve-for-me/runtime/stages
 */
import { STAGES as CORE_STAGES } from '../core/constants.js';
import { sourceOfPath } from '../config.js';

/** 阶段闭集（design §7.1）；与 `lib/core/constants.js` 同源。 */
export const STAGES = CORE_STAGES;

/** 计入装配耗时的阶段：取得运行位后的材料与路由快照。 */
const ASSEMBLY_STAGES = Object.freeze(['assembling']);

/** 计入模型审查耗时的阶段：模型与工具轮、允许前变化复核。 */
const REVIEW_STAGES = Object.freeze(['reviewing', 'rechecking']);

/** 人工卡片显示的会话状态闭集（design §12.3 pending-state 收窄）。 */
export const PENDING_STATES = Object.freeze(['queued', 'reviewing', 'waiting-human']);

/** 人工卡片原因闭集：拒绝、故障、超时、排队超时、队列已满、装配超时（design §7.2/§7.5）。 */
export const PENDING_CAUSES = Object.freeze(['deny', 'error', 'timeout', 'queue-timeout', 'queue-full', 'assemble-timeout', 'authorization']);

/** 失败类别闭集（design §8.4 `failureCategory`）：失败与拒绝分开记。 */
export const FAILURE_CATEGORIES = Object.freeze([
  'queue-timeout',
  'queue-full',
  'review-budget',
  'assemble-failed',
  'assemble-timeout',
  'review-timeout',
  'review-failed',
  'format-invalid',
  'human-timeout',
  'human-unavailable',
  'plugin-stopped',
  'invalid-verdict',
  'internal-error',
  'unknown',
]);

/** 失败发生的阶段闭集（design §8.4 `failureStage`）。 */
export const FAILURE_STAGES = Object.freeze(['screened', 'queued', 'assembling', 'reviewing', 'rechecking', 'waiting-human', 'error']);

/**
 * 故障定位事实里上限来源的闭集（需求 §6.4.2「设置来源已知」行）：运行时按请求进入时并存的配置层原样
 * （`input.layers`，`readConfigLayers(ctx)` 的结果）判定五个标签；读不到时如实写 `unknown`。
 * `null` 表示没有对应设置字段（模型服务决定的限制不属五值）。
 */
export const LIMIT_SOURCES = Object.freeze(['plugin-default', 'host-config', 'user-setting', 'session-setting', 'unknown']);

/** 上限可在哪里调整：插件设置／由模型服务决定／没有可调项（需求 §6.4.4「原位操作」行）。 */
export const LIMIT_ADJUSTABLE = Object.freeze(['plugin', 'service', 'none']);

/** 无法取得的事实项闭集（需求 §6.4.4「故障处」行的缺失句）；不补 0。 */
export const LIMIT_MISSING = Object.freeze(['limit', 'usage']);

/** 上限单位闭集。 */
export const LIMIT_UNITS = Object.freeze(['ms', 'count', 'tokens']);

/** W5 `reviewer-config-invalid` 可能点名的字段及其单位（温度与模型引用无单位）。 */
const REVIEWER_CONFIG_FIELDS = Object.freeze({
  'reviewer.model': null,
  'reviewer.timeoutMs': 'ms',
  'reviewer.maxTokens': 'tokens',
  'reviewer.temperature': null,
});

const nonNegative = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

/**
 * 故障定位事实（需求 §6.4.4「故障处」「原位操作」两行）：本次真实字段、当时生效的上限（含单位）、
 * 本次用量、来源与明确缺失项。记录行与卡片数据共用这一结构，客户端据此选句并定位设置。
 *
 * 只在失败类别确有对应上限时填 `field`：审查总时限、排队等待时限、队列容量、人工时限取请求进入时的
 * 生效配置快照；模型并发取 `concurrency.models` 里本条路由的行；模型窗口与供应商等待由模型服务决定，
 * 没有插件字段（`adjustable:'service'`）；其余故障没有可调项（`adjustable:'none'`）。取不到的值写 `null`
 * 并列入 `missing`（`limit`／`usage`），不补 0、不猜。插件字段的来源按配置层原样（`input.layers`）逐字段
 * 判定（`plugin-default`／`host-config`／`user-setting`，读不到为 `unknown`）；模型服务决定的限制没有对应
 * 设置字段，`source` 为 `null`。本函数不读磁盘、不改配置、不触发重试。
 * @param {object} input
 * @param {string} [input.category] - `failureCategory`。
 * @param {string} [input.failureCode] - W5 的失败码。
 * @param {string} [input.reason] - 失败理由原文（只用于识别插件自己生成的 `reviewer-config-invalid` 字段名）。
 * @param {object} [input.cfg] - 请求进入时的生效配置快照。
 * @param {{ok: boolean, inherited?: object, override?: object}} [input.layers] - 请求进入时并存的配置层原样（`readConfigLayers`）。
 * @param {{provider?: string, model?: string, contextWindow?: number}} [input.route] - 请求进入时的路由快照。
 * @param {boolean} [input.noQueue] - `queueMax=0`，需要排队时立即超时。
 * @param {number} [input.queueDepth] - 失败时队列中的等待数。
 * @param {number} [input.elapsedMs] - 本次已消耗的审查时间（预算口径）。
 * @param {number} [input.waitedMs] - 本次排队等待时长。
 * @param {number} [input.humanWaitMs] - 本次人工等待时长。
 * @param {number} [input.estimatedInput] - 估算输入 token。
 * @returns {{category: string, field: string|null, fieldRow?: string, adjustable: string, value: number|null, unit: string|null, source: string|null, usage: number|null, usageUnit: string|null, missing: string[]}}
 */
export function limitFactOf(input = {}) {
  const category = FAILURE_CATEGORIES.includes(input.category) ? input.category : 'unknown';
  const code = typeof input.failureCode === 'string' ? input.failureCode : undefined;
  const cfg = input.cfg ?? {};
  const fact = { category, field: null, adjustable: 'none', value: null, unit: null, source: null, usage: null, usageUnit: null, missing: [] };
  // `concurrency.models` 与其它字段的来源判定：`field` 是设置字段路径，`concurrency.models` 行
  // 在 `sourceOfPath` 里按该层数组是否有对应 `provider/model` 行判定；读不到一律 `unknown`。
  const sourceFor = (path) => sourceOfPath(input.layers, path);
  /** 填入一个插件字段的上限；值取不到时记缺失，来源按配置层判定（不自行填 `unknown`）。 */
  const pluginLimit = (field, rawValue, unit, usage, usageUnit, extra = {}, sourcePath = field) => {
    const source = sourceFor(sourcePath);
    Object.assign(fact, { field, adjustable: 'plugin', unit, source, ...extra });
    const value = nonNegative(rawValue);
    if (value === null) fact.missing.push('limit');
    else fact.value = value;
    const used = nonNegative(usage);
    if (used === null) fact.missing.push('usage');
    else {
      fact.usage = used;
      fact.usageUnit = usageUnit;
    }
    return fact;
  };
  const serviceLimit = (value, unit, usage, usageUnit) => {
    fact.adjustable = 'service';
    const limit = nonNegative(value);
    if (limit === null) fact.missing.push('limit');
    else {
      fact.value = limit;
      fact.unit = unit;
    }
    const used = nonNegative(usage);
    if (used === null) fact.missing.push('usage');
    else {
      fact.usage = used;
      fact.usageUnit = usageUnit;
    }
    return fact;
  };
  const reviewer = cfg.reviewer ?? {};
  const concurrency = cfg.concurrency ?? {};
  switch (category) {
    case 'review-budget':
    case 'review-timeout':
    case 'assemble-timeout':
      // 装配计入审查预算：三者的上限都是审查总时限，用量是本次已消耗的预算。
      return pluginLimit('reviewer.timeoutMs', reviewer.timeoutMs, 'ms', input.elapsedMs, 'ms');
    case 'queue-timeout':
      // `queueMax=0` 不建立等待队列：让它立即结束的是队列为零，不是等待时限；没有排队就没有等待时长。
      if (input.noQueue === true) return pluginLimit('concurrency.queueMax', concurrency.queueMax, 'count', null, 'count');
      return pluginLimit('concurrency.queueTimeoutMs', concurrency.queueTimeoutMs, 'ms', input.waitedMs, 'ms');
    case 'queue-full':
      return pluginLimit('concurrency.queueMax', concurrency.queueMax, 'count', input.queueDepth, 'count');
    case 'human-timeout':
      return pluginLimit('human.timeoutMs', cfg.human?.timeoutMs, 'ms', input.humanWaitMs, 'ms');
    default:
      break;
  }
  switch (code) {
    case 'reviewer-config-invalid': {
      // 插件自己生成的理由以「（字段路径）」结尾；只认这些字段，认不出就不猜字段。
      const match = /[（(](reviewer\.(?:model|timeoutMs|maxTokens|temperature))[)）]\s*$/u.exec(typeof input.reason === 'string' ? input.reason : '');
      const field = match === null ? null : match[1];
      const raw = field === 'reviewer.model'
        ? input.cfg?.reviewer?.model
        : field === 'reviewer.timeoutMs'
          ? reviewer.timeoutMs
          : field === 'reviewer.maxTokens' ? reviewer.maxTokens : reviewer.temperature;
      // 配置无效时没有「用量」可言；字段可定位时连同当时写入的值一起记下，值读不出才记上限缺失。
      // 来源只看配置层里该字段路径是否有键（`layers.ok` 为假时为 `unknown`）；字段认不出时来源为 `unknown`。
      Object.assign(fact, { field, adjustable: 'plugin', unit: field === null ? null : REVIEWER_CONFIG_FIELDS[field], source: field === null ? 'unknown' : sourceFor(field), missing: ['usage'] });
      if (field !== null && typeof raw === 'number' && Number.isFinite(raw)) fact.value = raw;
      else fact.missing.unshift('limit');
      return fact;
    }
    case 'model-capacity-wait': {
      const provider = typeof input.route?.provider === 'string' ? input.route.provider : undefined;
      const model = typeof input.route?.model === 'string' ? input.route.model : undefined;
      const rows = Array.isArray(concurrency.models) ? concurrency.models : [];
      const row = provider !== undefined && model !== undefined
        ? rows.find((item) => item?.provider === provider && item?.model === model)
        : undefined;
      if (row === undefined) return serviceLimit(null, 'count', null, 'count');
      // `concurrency.models` 行按 `provider/model` 在该层数组里是否有该行判定来源（design §9.2）。
      return pluginLimit('concurrency.models', row.max, 'count', null, 'count', { fieldRow: `${provider}/${model}` }, `concurrency.models[${provider}/${model}]`);
    }
    case 'window-cannot-fit':
      // 模型窗口由模型服务决定；路由快照带窗口时记下当时生效的窗口与估算输入，都没有就记缺失。
      return serviceLimit(input.route?.contextWindow, 'tokens', input.estimatedInput, 'tokens');
    case 'rate-limit-wait-exceeded':
    case 'provider-wait-unavailable':
      return serviceLimit(null, 'ms', null, 'ms');
    default:
      return fact;
  }
}

/** 结算来源闭集（design §8.4 `decisionSource`）。 */
export const DECISION_SOURCES = Object.freeze(['rule', 'model', 'human', 'timeout', 'failure', 'unknown']);

/** 判定类别 → 结算来源。与 `lib/core/settlement.js` 的映射同源（gate 的类别名）；另补超时与停止的细分。 */
const SOURCE_OF_KIND = Object.freeze({
  hard: 'rule',
  ceiling: 'rule',
  'unknown-subject': 'rule',
  'model-allow': 'model',
  'model-deny': 'model',
  'human-allow': 'human',
  'human-deny': 'human',
  timeout: 'timeout',
  failure: 'failure',
  'plugin-stopped': 'failure',
  cancelled: 'unknown',
  unavailable: 'unknown',
});

/**
 * 判定类别对应的结算来源。
 * @param {string} kind - 判定类别。
 * @returns {string} `DECISION_SOURCES` 之一；未知类别为 `unknown`。
 */
export function decisionSourceOf(kind) {
  return SOURCE_OF_KIND[kind] ?? 'unknown';
}

/**
 * 把判定类别与阶段折成记录用的失败类别（design §8.4）：只在来源为 `timeout`／`failure` 时有值。
 * `review` 端口若自带 `failureCategory` 且在闭集内，优先采用（W5 的路由／解析细分）。
 * @param {{kind: string, failureCategory?: string}} decision
 * @param {string} stage - 结算时到达的阶段。
 * @returns {string|undefined}
 */
export function failureCategoryOf(decision, stage) {
  const source = decisionSourceOf(decision?.kind);
  if (source !== 'timeout' && source !== 'failure') return undefined;
  const claimed = decision?.failureCategory;
  if (typeof claimed === 'string' && FAILURE_CATEGORIES.includes(claimed)) return claimed;
  if (decision.kind === 'plugin-stopped') return 'plugin-stopped';
  if (source === 'timeout') {
    if (stage === 'queued') return 'queue-timeout';
    if (stage === 'assembling') return 'assemble-timeout';
    if (stage === 'waiting-human') return 'human-timeout';
    if (stage === 'reviewing' || stage === 'rechecking') return 'review-timeout';
    return 'review-budget';
  }
  if (stage === 'assembling') return 'assemble-failed';
  if (stage === 'waiting-human') return 'human-unavailable';
  if (stage === 'reviewing' || stage === 'rechecking') return 'review-failed';
  if (stage === 'error') return 'internal-error';
  return 'unknown';
}

/**
 * 阶段计时账本：记录每次阶段进入／离开，按 §7.5 口径折算耗时。
 * 时钟注入（缺省 `Date.now`）；时间单调递增由调用方保证，账本只做减法。
 */
export function createTimeline({ now = Date.now, queueCountsTowardReview = false, t0 } = {}) {
  const startedAt = t0 ?? now();
  /** @type {{stage: string, enteredAt: number, leftAt?: number}[]} */
  const entries = [];
  let current;
  /** 排队累计（毫秒）：可能多次排队（复核后再排队），逐段累加。 */
  let queueMs = 0;
  let humanWaitMs = 0;

  const leaveCurrent = (at) => {
    if (current === undefined) return;
    current.leftAt = at;
    if (current.stage === 'queued') queueMs += Math.max(0, at - current.enteredAt);
    if (current.stage === 'waiting-human') humanWaitMs += Math.max(0, at - current.enteredAt);
  };

  /** 给定阶段集合的累计跨度（含当前尚未离开的阶段）；审查端口重新装配时阶段会反复进出，逐段累加。 */
  const spanOf = (stages) => {
    let total = 0;
    const at = now();
    for (const entry of entries) {
      if (!stages.includes(entry.stage)) continue;
      total += Math.max(0, (entry.leftAt ?? at) - entry.enteredAt);
    }
    return total;
  };

  return {
    get startedAt() {
      return startedAt;
    },
    get stage() {
      // 封账后（settle）保留最后到达的阶段，避免结算行把真实终态阶段写成 intake。
      return current?.stage ?? entries.at(-1)?.stage ?? 'intake';
    },
    get queueMs() {
      return queueMs + (current?.stage === 'queued' ? Math.max(0, now() - current.enteredAt) : 0);
    },
    /** 装配阶段累计耗时（design §7.5/§8.4；取得运行位后的材料装配与路由快照，不含排队）。 */
    get assembleMs() {
      return spanOf(ASSEMBLY_STAGES);
    },
    get humanWaitMs() {
      return humanWaitMs + (current?.stage === 'waiting-human' ? Math.max(0, now() - current.enteredAt) : 0);
    },
    /** 模型审查阶段累计耗时（模型与工具轮、变化复核）；不含排队、装配与人工等待（design §8.4 分列口径）。 */
    get reviewMs() {
      return spanOf(REVIEW_STAGES);
    },
    /** 已消耗的审查时间（design §7.5 预算口径）：默认排队不计、装配计入；开关打开时为 `now - t0`。 */
    get elapsedMs() {
      const at = now();
      if (queueCountsTowardReview) return Math.max(0, at - startedAt);
      const pendingQueue = current?.stage === 'queued' ? Math.max(0, at - current.enteredAt) : 0;
      return Math.max(0, at - startedAt - queueMs - pendingQueue);
    },
    get queueCountsTowardReview() {
      return queueCountsTowardReview;
    },
    /** 当前处于排队中的请求，从进入起到现在已排了多久；不在排队时为 0。 */
    get waitingMs() {
      return current?.stage === 'queued' ? Math.max(0, now() - current.enteredAt) : 0;
    },
    /**
     * 进入阶段；同一阶段重复进入只刷新一次（不记空段）。
     * @param {string} stage
     * @returns {void}
     */
    enter(stage) {
      if (!STAGES.includes(stage)) return;
      const at = now();
      if (current !== undefined && current.stage === stage) return;
      leaveCurrent(at);
      current = { stage, enteredAt: at };
      entries.push(current);
    },
    /** 终态：离开当前阶段并封账。 */
    settle() {
      leaveCurrent(now());
      current = undefined;
    },
    /** 阶段明细快照（design §7.5「阶段记录」）。 */
    snapshot() {
      const at = now();
      return entries.map((entry) => ({ stage: entry.stage, startedAt: entry.enteredAt, endedAt: entry.leftAt ?? at, ms: Math.max(0, (entry.leftAt ?? at) - entry.enteredAt) }));
    },
  };
}
