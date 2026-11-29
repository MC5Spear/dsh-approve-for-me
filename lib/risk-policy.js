/**
 * 模型报告与允许建议的机械矛盾检查（风险规则矛盾否决，design §3.7／§4.6）。
 *
 * 模型的 allow 只是建议；插件完成依据、范围与外部条件检查后才返回本次 `allowed-once`。
 * 模型本次**实际报告**的评分若与它自己的允许建议矛盾，即使其余条件（trusted-original 引文、
 * risk-rule 证明、routine-read 程序路径）都成立也不能兑现：
 *  - 报告 `risk=critical` 且 allow；
 *  - 报告 `risk=high` 且授权为 low／unknown 且 allow（缺失授权被解析器补成 unknown 同属此形）。
 * 这不是「高风险一律拒绝」：`high` 搭配 medium／high 授权仍由既有依据、范围与外部条件检查
 * 决定，低／中风险的 allow 不受影响。检查不引入阈值，不改 H1—H3、拒绝规则或人工备用资格。
 *
 * 本模块只回答「两份自报值是否互相矛盾」与「通知里的授权槽位该按什么来源描述」，不判断
 * 真实危险，也不读取任何材料。
 * @module dsh-approve-for-me/risk-policy
 */

import { agentT } from './agent-texts.js';

/**
 * 稳定原因码（记录 `degraded` 与通知理由共用；协议值，两语文案中原样保留）。
 * 拒绝原因是「模型报告自身矛盾」，不是危险判定，也不是通道故障。
 */
export const RISK_POLICY_CONTRADICTION = 'risk-policy-contradiction';

/**
 * 模型报告的风险等级闭集（与审查器解析 `risk_level` 同源）：状态表等下游面只接受这些
 * 已知值；闭集外的字符串不当作可展示等级，按未知（null）处理。
 */
export const RISK_LEVEL_VALUES = Object.freeze(['low', 'medium', 'high', 'critical']);

/**
 * 模型报告的授权档位闭集（与审查器解析 `user_authorization` 同源；`unknown` 是解析器对
 * 缺失／非法值的补写值，也是合法档位）。状态表只接受这些已知值，闭集外归 null。
 */
export const AUTHORIZATION_LEVEL_VALUES = Object.freeze(['unknown', 'low', 'medium', 'high']);

/** 足以支撑 high 的授权档位；medium/high 之外的实际报告值（含缺失补出的 unknown）均不足。 */
const SUFFICIENT_AUTHORIZATION = new Set(['medium', 'high']);

/**
 * 取 allow 建议与模型自报评分的机械矛盾。
 * @param {{decision?: string, risk?: string, authorization?: string}} [input] - 判定与本次实际报告的评分。
 * @returns {{code: string, outcome: 'allow', risk: string | undefined, authorization: string} | undefined}
 *   矛盾形态；非 allow、未报告 high／critical 或 high 搭配充分授权时 `undefined`。
 */
export function riskPolicyContradictionOf({ decision, risk, authorization } = {}) {
  if (decision !== 'allow') return undefined;
  // 解析器把缺失／非法的授权补成 unknown；门面替身可能根本不带该字段——两条形态都按
  // 「授权不足」处理，不把未报告的高风险授权缺口当充分。
  const auth = typeof authorization === 'string' ? authorization : 'unknown';
  if (risk === 'critical' || (risk === 'high' && SUFFICIENT_AUTHORIZATION.has(auth) !== true)) {
    return { code: RISK_POLICY_CONTRADICTION, outcome: 'allow', risk, authorization: auth };
  }
  return undefined;
}

/**
 * 按模型报告状态渲染通知里的 `{auth}` 槽位（风险规则矛盾否决文案返修）。
 *
 * 审查器解析后 `authorization` 可能是插件按既有规则补出的 `unknown`（缺失）或其他补齐值，
 * 直接把它写进通知会把「未报告／非法」说成模型实报。本函数按 `authStatus`／`authSource`
 * 分派：`reported`（或旧判定只带 `authSource:'model'`）→ 实际报告值；`missing`／`invalid`
 * →对应两语说明；状态字段缺席（旧判定／门面替身）→ 保守的「授权不足」类说明，不冒充实报。
 * @param {{authorization?: unknown, authStatus?: unknown, authSource?: unknown}} [input] - 判定携带的授权值与来源状态。
 * @param {'zh' | 'en'} [lang='en'] - Agent 文案语言。
 * @returns {string} 槽位文本（reported 时即实际值；其余为两语说明）。
 */
export function authorizationReportTextOf({ authorization, authStatus, authSource } = {}, lang = 'en') {
  const value = typeof authorization === 'string' && authorization.length > 0 ? authorization : undefined;
  if (authStatus === 'reported' || (authStatus === undefined && authSource === 'model')) {
    // 状态声称已报告却没有值：不拿补出的值冒充，按未载明处理。
    return value ?? agentT(lang, 'agent.riskPolicy.authUnstated');
  }
  if (authStatus === 'missing') return agentT(lang, 'agent.riskPolicy.authMissing');
  if (authStatus === 'invalid') return agentT(lang, 'agent.riskPolicy.authInvalid');
  // 状态字段缺席（旧判定／替身）：无法区分实报与插件补值，保守按授权不足描述。
  return agentT(lang, 'agent.riskPolicy.authUnstated');
}
