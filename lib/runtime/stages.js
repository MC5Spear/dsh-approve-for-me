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

/** 阶段闭集（design §7.1）；与 `lib/core/constants.js` 同源。 */
export const STAGES = CORE_STAGES;

/** 计入装配耗时的阶段：取得运行位后的材料与路由快照。 */
const ASSEMBLY_STAGES = Object.freeze(['assembling']);

/** 计入模型审查耗时的阶段：模型与工具轮、允许前变化复核。 */
const REVIEW_STAGES = Object.freeze(['reviewing', 'rechecking']);

/** 人工卡片显示的会话状态闭集（design §12.3 pending-state 收窄）。 */
export const PENDING_STATES = Object.freeze(['queued', 'reviewing', 'waiting-human']);

/** 人工卡片原因闭集：拒绝、故障、超时、排队超时、装配超时（design §7.2/§7.5）。 */
export const PENDING_CAUSES = Object.freeze(['deny', 'error', 'timeout', 'queue-timeout', 'assemble-timeout']);

/** 失败类别闭集（design §8.4 `failureCategory`）：失败与拒绝分开记。 */
export const FAILURE_CATEGORIES = Object.freeze([
  'queue-timeout',
  'queue-full',
  'review-budget',
  'assemble-failed',
  'assemble-timeout',
  'review-timeout',
  'review-failed',
  'human-timeout',
  'human-unavailable',
  'plugin-stopped',
  'invalid-verdict',
  'internal-error',
  'unknown',
]);

/** 失败发生的阶段闭集（design §8.4 `failureStage`）。 */
export const FAILURE_STAGES = Object.freeze(['screened', 'queued', 'assembling', 'reviewing', 'rechecking', 'waiting-human', 'error']);

/** 结算来源闭集（design §8.4 `decisionSource`）。 */
export const DECISION_SOURCES = Object.freeze(['rule', 'model', 'human', 'timeout', 'failure', 'unknown']);

/** 判定类别 → 结算来源。与 `lib/core/settlement.js` 的映射同源（gate 的类别名）；另补超时与停止的细分。 */
const SOURCE_OF_KIND = Object.freeze({
  hard: 'rule',
  'deny-pattern': 'rule',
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
