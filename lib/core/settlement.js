/**
 * 结算骨架（design §7.1；INV-4）：一次审批只有一个最终结果。
 *
 * 每个审批持有一枚结算令牌；`claim` 是唯一写入终态的入口，第一次成功后其余调用返回 `false`。
 * 迟到的模型结论、迟到的人工点击、重连和页面关闭都经同一入口，不能改判或重复通知。
 * `cancelled` 只在原始请求确实取消（`req.signal` 中止）时结算；插件停止、超时与故障都结算为
 * `rejected` 并带来源；`unavailable` 只在确实形成不了结果时使用（W1 不产生）。
 *
 * 本模块不接触宿主；通知与审计由调用方在 `claim` 成功后触发一次。
 * @module dsh-approve-for-me/core/settlement
 */
import { OUTCOMES } from './constants.js';

/**
 * 把判定类别映射为宿主终态（闭集 `allowed-once | rejected | cancelled | unavailable`）。
 * @param {{kind: string}} decision - 判定类别（rule/hard/deny-pattern/unknown-subject/ceiling/model-allow/model-deny/timeout/failure/plugin-stopped/cancelled）。
 * @returns {string} 终态。
 */
export function outcomeOf(decision) {
  switch (decision?.kind) {
    case 'model-allow':
    case 'human-allow':
      return 'allowed-once';
    case 'cancelled':
      return 'cancelled';
    case 'unavailable':
      return 'unavailable';
    default:
      return 'rejected';
  }
}

/** 判定类别 → 结算来源（design §8.4 `decisionSource`）。 */
const SOURCE_OF = Object.freeze({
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
 * 建立结算令牌。
 * @param {object} options
 * @param {string} options.approvalId
 * @param {() => number} [options.now]
 * @returns {object} 令牌。
 */
export function createSettlement({ approvalId, now = Date.now } = {}) {
  let record;
  return {
    id: approvalId,
    /** 已结算的终态记录；未结算为 `undefined`。 */
    get settled() {
      return record;
    },
    /**
     * 结算。可重复调用，只有第一次生效。
     * @param {{kind: string, reason?: string, rule?: string, stage?: string}} decision
     * @returns {boolean} 本次调用是否成功写入终态。
     */
    claim(decision) {
      if (record !== undefined) return false;
      const outcome = outcomeOf(decision);
      if (!OUTCOMES.includes(outcome)) return false;
      record = {
        outcome,
        source: SOURCE_OF[decision.kind] ?? 'unknown',
        kind: decision.kind,
        reason: typeof decision.reason === 'string' ? decision.reason : '',
        rule: decision.rule,
        stage: decision.stage,
        at: now(),
      };
      return true;
    },
    /** 当前终态（未结算为 `undefined`）。 */
    outcome: () => record?.outcome,
  };
}
